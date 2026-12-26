/**
 * Pine 腳本本機預檢：在寫入編輯器「之前」估計 TradingView 的硬性上限與執行負載。
 * 純 JS、無網路、無相依套件；preflightPine() 永遠不丟錯。
 *
 * 重要：這裡不執行 Pine，也不是 TradingView 的編譯器。
 * - token 數是模型估計：只算「輸出（plot／strategy／繪圖…）用得到」的程式碼，再乘上一個由實際
 *   「too many tokens」紀錄擬合的係數 TOKEN_SCALE。
 * - 自訂函式的本體只算一次（不是每個呼叫處各算一次）：實測紀錄中把兩個函式的 10 個呼叫處改成 2 個，
 *   TradingView 的數字只少 82，與「逐處展開」的模型（應少數千）不符。呼叫樹仍會展開，用於 request、迴圈與 top。
 * - 收到 TradingView 的實際數字後（recordTokenCount），同名腳本改用實測比例校正。
 * - 迴圈次數只在上下限是常數或 input 預設值時計算，其餘標為 unknown。
 */

export const PINE_LIMITS = Object.freeze({
  tokens: 100256,
  plots: 64,
  requests: 40,
  requestsUltimate: 64,
  tupleElements: 127,
  variablesPerScope: 1200,
  bytes: 5 * 1024 * 1024,
});

/** 模型權重 → 估計 token 的係數（單一參數；僅由一支大型腳本的兩個完整版本實測值擬合） */
export const TOKEN_SCALE = 4.49;
export const PREFLIGHT_REPORT_MAX_BYTES = 3000;
export const PINE_CALIB_KEY = 'cp_pine_calib';
export const PINE_CALIB_CAP = 30;

const NEAR_RATIO = 0.9;
const HEAVY_ITERATIONS = 5000;
const EXTREME_ITERATIONS = 1000000; // 每根 K 線到這個次數，負載幾乎必定逾時：判為 near
const CALIBRATED_BLOCK = 1.07; // 校正後實測誤差最大約 7%
const CALIB_RATIO = [0.8, 1.25]; // 比例超出這個範圍，多半是舊的錯誤標記對上新程式碼，不採用
const UNCALIBRATED_BLOCK = 1.15; // 未校正的 token 估計誤差可達數 %：超過上限這個倍數才擋寫入
const MAX_INSTANCES = 30000; // 展開呼叫樹的上限（避免指數爆炸）

// ── 詞法分析 ─────────────────────────────────────────────

const TOKEN_RE =
  /(\/\/.*)|("(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?)|(#[0-9a-fA-F]{6,8})|((?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)|(\.?[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*(?:\.[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)*)|(=>|:=|\+=|-=|\*=|\/=|%=|==|!=|>=|<=|[-+*/%<>=?:()[\]{},.])|(\s+)|(.)/g;

function lexLine(text) {
  const out = [];
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(text))) {
    if (m[1]) break;
    if (m[2]) out.push({ k: 's', v: m[2] });
    else if (m[3] || m[4]) out.push({ k: 'n', v: m[3] || m[4] });
    else if (m[5]) out.push({ k: 'i', v: m[5] });
    else if (m[6]) out.push({ k: 'p', v: m[6] });
  }
  return out;
}

const OPEN = new Set(['(', '[', '{']);
const CLOSE = new Set([')', ']', '}']);
const CONTINUES = new Set(['+', '-', '*', '/', '%', '?', ':', ',', 'and', 'or', '==', '!=', '>=', '<=', '<', '>', '=', ':=']);
const depthOf = (toks) => toks.reduce((d, t) => d + (OPEN.has(t.v) ? 1 : CLOSE.has(t.v) ? -1 : 0), 0);

/** 實體行 → 邏輯行（處理括號內換行與非 4 倍數縮排的續行） */
function logicalLines(code) {
  const out = [];
  let cur = null;
  let depth = 0;
  const lines = code.split(/\r\n|\r|\n/);
  for (let n = 0; n < lines.length; n++) {
    const raw = lines[n];
    const toks = lexLine(raw);
    if (!toks.length) continue;
    let indent = 0;
    for (const ch of raw) {
      if (ch === ' ') indent++;
      else if (ch === '\t') indent += 4;
      else break;
    }
    const last = cur?.toks[cur.toks.length - 1]?.v;
    // 括號沒閉合時視為續行；但頂格的新宣告代表原始碼本身括號不成對，不要吞掉整份
    const open = depth > 0 && !(indent === 0 && toks[1]?.v === '=');
    if (cur && (open || indent % 4 !== 0 || (indent > cur.indent && CONTINUES.has(last)))) {
      for (const t of toks) cur.toks.push(t);
      depth += depthOf(toks);
    } else {
      cur = { line: n + 1, indent, toks, children: [] };
      depth = depthOf(toks);
      out.push(cur);
    }
  }
  return { lines: lines.length, logical: out };
}

function buildTree(logical) {
  const root = { indent: -1, children: [] };
  const stack = [root];
  for (const node of logical) {
    while (stack.length > 1 && (node.indent <= stack[stack.length - 1].indent || stack.length > 60)) stack.pop();
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }
  return root.children;
}

// ── 小工具 ───────────────────────────────────────────────

/** 從 toks[i]（左括號）找對應右括號；找不到回傳 toks.length */
function matching(toks, i) {
  let d = 0;
  for (let j = i; j < toks.length; j++) {
    if (OPEN.has(toks[j].v)) d++;
    else if (CLOSE.has(toks[j].v) && --d === 0) return j;
  }
  return toks.length;
}

function splitTop(toks) {
  const parts = [];
  let cur = [];
  let d = 0;
  for (const t of toks) {
    if (OPEN.has(t.v)) d++;
    else if (CLOSE.has(t.v)) d--;
    if (d === 0 && t.v === ',') {
      parts.push(cur);
      cur = [];
    } else cur.push(t);
  }
  if (cur.length) parts.push(cur);
  return parts;
}

const text = (toks) => toks.map((t) => t.v).join(' ');
const rootOf = (name) => name.split('.')[0];

/** 參數列 → {pos:[toks], named:{name:toks}} */
function parseArgs(toks) {
  const pos = [];
  const named = {};
  for (const a of splitTop(toks)) {
    if (a.length > 2 && a[0].k === 'i' && a[1].v === '=') named[a[0].v] = a.slice(2);
    else pos.push(a);
  }
  return { pos, named };
}

const NAMESPACES = new Set(
  ('adjustment alert array backadjustment barmerge barstate box chart color currency dayofweek display dividends earnings extend font format ' +
    'hline input label line linefill location log map math matrix order plot polyline position request runtime scale session settlement_as_close ' +
    'shape size splits strategy str syminfo ta table text ticker timeframe time xloc yloc').split(' ')
);

/** 找出一段 token 裡的所有呼叫（含巢狀），回傳 {name, method, receiver, args, at} */
function findCalls(toks) {
  const calls = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k !== 'i') continue;
    let j = i + 1;
    if (toks[j]?.v === '<' && /\.new$/.test(t.v)) {
      while (j < toks.length && toks[j].v !== '>') j++;
      j++;
    }
    if (toks[j]?.v !== '(') continue;
    const close = matching(toks, j);
    const args = parseArgs(toks.slice(j + 1, close));
    let name = t.v;
    let receiver = '';
    let method = false;
    if (name.startsWith('.')) {
      method = true;
      name = name.slice(name.lastIndexOf('.') + 1);
    } else if (name.includes('.') && !NAMESPACES.has(rootOf(name))) {
      method = true;
      receiver = name.slice(0, name.lastIndexOf('.'));
      name = name.slice(name.lastIndexOf('.') + 1);
    }
    calls.push({ name, method, receiver, args, at: i });
  }
  return calls;
}

const TYPE_WORDS = new Set(['int', 'float', 'bool', 'string', 'color', 'line', 'label', 'box', 'table', 'array', 'matrix', 'map', 'polyline', 'linefill', 'chart.point', 'series', 'simple', 'const', 'input']);
const ASSIGN = new Set([':=', '+=', '-=', '*=', '/=', '%=']);
const BLOCK_WORDS = new Set(['if', 'for', 'while', 'switch']);

/** 一個邏輯行（可能用逗號分成多個敘述）的宣告與再賦值 */
function statementDefs(toks) {
  const decls = [];
  const reassigns = [];
  for (const part of splitTop(toks)) {
    let d = 0;
    for (let i = 0; i < part.length; i++) {
      const v = part[i].v;
      if (OPEN.has(v)) d++;
      else if (CLOSE.has(v)) d--;
      if (d !== 0) continue;
      if (v === '=' && i > 0) {
        const prev = part[i - 1];
        if (prev.v === ']' && part[0].v === '[') {
          for (const p of part.slice(1, i - 1)) if (p.k === 'i') decls.push({ name: p.v, rhs: part.slice(i + 1), mode: part[0].v });
        } else if (prev.k === 'i') {
          decls.push({ name: prev.v, rhs: part.slice(i + 1), mode: part[0].v });
        }
        break;
      }
      if (ASSIGN.has(v) && i > 0) {
        const lhs = part.slice(0, i).find((p) => p.k === 'i');
        if (lhs) reassigns.push({ name: rootOf(lhs.v), rhs: part.slice(i + 1) });
        break;
      }
    }
  }
  return { decls, reassigns };
}

/** 模型權重：識別字、常值、運算子各 1；長字串依長度加重；括號與逗號不計 */
function weigh(toks) {
  let w = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === 's') w += 1 + Math.floor(Math.max(0, t.v.length - 2) / 8);
    else if (t.k === 'n') w += 1;
    else if (t.k === 'i') {
      if (TYPE_WORDS.has(t.v) && toks[i + 1]?.k === 'i') continue; // 型別標註不產生程式碼
      w += 1;
    } else if (!CLOSE.has(t.v) && t.v !== ',' && t.v !== '(') w += 1;
  }
  return w;
}

// ── 常數求值（迴圈次數用） ───────────────────────────────

/** 小型運算式求值：回傳數字或 null（不確定） */
function evalExpr(toks, env, depth = 0) {
  if (depth > 12 || !toks.length || toks.length > 80) return null;
  let i = 0;
  const peek = () => toks[i]?.v;
  const sum = () => {
    let v = product();
    while (peek() === '+' || peek() === '-') {
      const op = toks[i++].v;
      const r = product();
      v = v === null || r === null ? null : op === '+' ? v + r : v - r;
    }
    return v;
  };
  const product = () => {
    let v = unary();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = toks[i++].v;
      const r = unary();
      v = v === null || r === null || (op !== '*' && r === 0) ? null : op === '*' ? v * r : op === '/' ? v / r : v % r;
    }
    return v;
  };
  const unary = () => {
    if (peek() === '-') {
      i++;
      const v = unary();
      return v === null ? null : -v;
    }
    const t = toks[i++];
    if (!t) return null;
    if (t.k === 'n') return Number(t.v);
    if (t.v === '(') {
      const v = sum();
      if (peek() === ')') i++;
      else return null;
      return v;
    }
    if (t.k !== 'i') return null;
    if (peek() !== '(') return env.lookup(t.v, depth + 1);
    const close = matching(toks, i);
    const args = parseArgs(toks.slice(i + 1, close));
    i = close + 1;
    const vals = args.pos.map((a) => evalExpr(a, env, depth + 1));
    const known = vals.filter((v) => v !== null);
    if (t.v === 'math.min') return known.length ? Math.min(...known) : null; // 有一邊已知即為上界
    if (t.v === 'array.size') return args.pos[0]?.length === 1 ? env.size(args.pos[0][0].v) : null;
    if (t.v.endsWith('.size') && !args.pos.length) return env.size(t.v.slice(0, -5));
    if (t.v === 'input' || t.v === 'input.int' || t.v === 'input.float') {
      const def = args.named.defval || args.pos[0];
      return def ? evalExpr(def, env, depth + 1) : null;
    }
    if (known.length !== vals.length || !vals.length) return null;
    if (t.v === 'math.max') return Math.max(...vals);
    if (t.v === 'math.abs') return Math.abs(vals[0]);
    if (t.v === 'math.round' || t.v === 'int') return Math.round(vals[0]);
    if (t.v === 'math.floor') return Math.floor(vals[0]);
    if (t.v === 'math.ceil') return Math.ceil(vals[0]);
    return null;
  };
  const v = sum();
  return i >= toks.length && Number.isFinite(v) ? v : null;
}

// ── 掃描作用域 ───────────────────────────────────────────

const OUTPUT_CALL = /^(plot|plotshape|plotchar|plotarrow|plotbar|plotcandle|hline|fill|bgcolor|barcolor|alertcondition|alert)$|^(strategy|log|runtime|line|label|box|table|polyline|linefill)\./;
const MUTATORS = /(^|\.)(push|unshift|pop|shift|set|insert|remove|clear|put|put_all|sort|reverse|fill|concat|add_row|add_col|remove_row|remove_col)$/;
const GROW = new Set(['push', 'unshift', 'insert']);
const SHRINK = new Set(['pop', 'shift', 'remove', 'clear']);
const SCANS = new Set(['sum', 'avg', 'max', 'min', 'median', 'mode', 'stdev', 'variance', 'sort', 'sort_indices', 'indexof', 'lastindexof', 'includes', 'copy', 'slice', 'join', 'percentrank', 'range', 'percentile_linear_interpolation', 'percentile_nearest_rank']);

/** guard 條件：只在最後一根／第一根執行 */
function isGuard(cond) {
  const s = text(cond);
  return /barstate\.(islast|isfirst|islastconfirmedhistory)\b/.test(s) && !/(\bnot\b|\bor\b)/.test(s);
}

/**
 * 掃描一個作用域（函式本體或一個全域敘述群），收集：權重、呼叫（含迴圈／guard 脈絡）、迴圈、
 * 定義與使用的名稱、各區塊宣告數。
 */
function scanScope(nodes, scopeName, out, ctx) {
  let declCount = 0;
  let firstDeclLine = 0;
  for (const node of nodes) {
    const t = node.toks;
    out.weight += weigh(t);
    const { decls, reassigns } = statementDefs(t);
    for (const d of decls) {
      declCount++;
      firstDeclLine = firstDeclLine || node.line;
      out.defs.add(d.name);
      out.decls.push({ ...d, line: node.line });
    }
    for (const r of reassigns) {
      out.defs.add(r.name);
      out.reassigned.add(r.name);
    }
    for (const tk of t) {
      if (tk.k === 'i' && !tk.v.startsWith('.')) out.uses.add(rootOf(tk.v));
    }

    // 迴圈與條件
    const once = t[0].v === 'var' || t[0].v === 'varip'; // var 的初始化只執行一次
    let inner = ctx;
    const kwAt = t.findIndex((tk) => BLOCK_WORDS.has(tk.v));
    const kw = kwAt >= 0 ? t[kwAt].v : t[0].v === 'else' ? 'else' : '';
    if (kw === 'for' || kw === 'while') {
      const loop = { line: node.line, kind: kw, scope: scopeName, parents: ctx.loops, guard: ctx.guard || once };
      const head = t.slice(kwAt + 1);
      const to = head.findIndex((x) => x.v === 'to');
      const inAt = head.findIndex((x) => x.v === 'in');
      if (kw === 'for' && to >= 0) {
        const eq = head.findIndex((x) => x.v === '=');
        const by = head.findIndex((x) => x.v === 'by');
        loop.variable = head[0]?.v;
        loop.from = head.slice(eq + 1, to);
        loop.to = head.slice(to + 1, by > to ? by : head.length);
        loop.step = by > to ? head.slice(by + 1) : null;
        out.defs.add(loop.variable);
      } else if (kw === 'for' && inAt >= 0) {
        loop.over = head.slice(inAt + 1);
        for (const x of head.slice(0, inAt)) if (x.k === 'i') out.defs.add(x.v);
      }
      out.loops.push(loop);
      inner = { ...ctx, loops: [...ctx.loops, loop] };
    } else if (kw === 'if' && isGuard(t.slice(kwAt + 1))) {
      inner = { ...ctx, guard: true };
    }

    for (const c of findCalls(t)) {
      const inHeader = kw === 'for' || kw === 'while';
      const site = { ...c, line: node.line, loops: inHeader ? ctx.loops : inner.loops, guard: ctx.guard || once };
      out.calls.push(site);
      // 會改動引數內容的呼叫 → 視為定義了那個名稱
      if (MUTATORS.test(c.receiver ? `${c.receiver}.${c.name}` : c.name)) {
        const target = c.receiver || (c.args.pos[0]?.[0]?.k === 'i' ? c.args.pos[0][0].v : '');
        if (target) {
          const id = rootOf(target);
          out.defs.add(id);
          out.mutations.push({ target: id, op: c.name.slice(c.name.lastIndexOf('.') + 1) });
        }
      }
    }
    if (node.children.length) scanScope(node.children, scopeName, out, once ? { ...inner, guard: true } : inner);
  }
  if (declCount > out.maxVars.count) out.maxVars = { count: declCount, line: firstDeclLine, scope: scopeName };
}

function newScan() {
  return {
    weight: 0,
    defs: new Set(),
    uses: new Set(),
    reassigned: new Set(),
    decls: [],
    calls: [],
    loops: [],
    mutations: [],
    maxVars: { count: 0, line: 0, scope: '' },
  };
}

function scan(nodes, scopeName) {
  const out = newScan();
  scanScope(nodes, scopeName, out, { loops: [], guard: false });
  return out;
}

// ── 解析整份腳本 ─────────────────────────────────────────

/** `[export] [method] name(params) =>` 的函式定義；不是就回傳 null */
function parseFunction(node) {
  const t = node.toks;
  let i = 0;
  let exported = false;
  let isMethod = false;
  if (t[i]?.v === 'export') (exported = true), i++;
  if (t[i]?.v === 'method') (isMethod = true), i++;
  const name = t[i];
  if (name?.k !== 'i' || t[i + 1]?.v !== '(' || BLOCK_WORDS.has(name.v)) return null;
  const close = matching(t, i + 1);
  if (t[close + 1]?.v !== '=>') return null;
  const params = splitTop(t.slice(i + 2, close)).map((p) => {
    const eq = p.findIndex((x) => x.v === '=');
    const head = eq >= 0 ? p.slice(0, eq) : p;
    return { name: head[head.length - 1]?.v || '', def: eq >= 0 ? p.slice(eq + 1) : null };
  });
  const rest = t.slice(close + 2);
  const body = rest.length ? [{ line: node.line, indent: node.indent + 4, toks: rest, children: [] }, ...node.children] : node.children;
  return { name: name.v, line: node.line, params, isMethod, exported, body };
}

function parseScript(code) {
  const { lines, logical } = logicalLines(code);
  const functions = [];
  const groups = [];
  for (const node of buildTree(logical)) {
    const first = node.toks[0].v;
    const second = node.toks[1]?.v;
    if (first === 'import' || ((first === 'type' || first === 'enum') && node.toks[1]?.k === 'i') || ((second === 'type' || second === 'enum') && first === 'export')) continue;
    const fn = parseFunction(node);
    if (fn) functions.push(fn);
    else if (first === 'else' && groups.length) groups[groups.length - 1].push(node);
    else groups.push([node]);
  }
  return { lines, functions, groups };
}

/** 呼叫點對應到哪個自訂函式（多載：挑參數個數相容者） */
function resolve(call, byName) {
  const list = byName.get(call.name);
  if (!list) return null;
  if (!call.method && call.name.includes('.')) return null;
  const candidates = call.method ? list.filter((f) => f.isMethod) : list;
  const argc = call.args.pos.length + Object.keys(call.args.named).length + (call.method ? 1 : 0);
  return (
    candidates.find((f) => argc <= f.params.length && argc >= f.params.filter((p) => !p.def).length) || candidates[0] || null
  );
}

// ── 主分析 ───────────────────────────────────────────────

function analyze(code) {
  const { lines, functions, groups } = parseScript(code);
  const byName = new Map();
  for (const f of functions) {
    f.scan = scan(f.body, f.name);
    if (!byName.has(f.name)) byName.set(f.name, []);
    byName.get(f.name).push(f);
  }
  for (const f of functions) {
    const locals = new Set([...f.params.map((p) => p.name), ...f.scan.decls.map((d) => d.name)]);
    f.locals = locals;
    f.callees = f.scan.calls.map((c) => ({ call: c, fn: resolve(c, byName) })).filter((x) => x.fn);
    f.effect = f.scan.calls.some((c) => !c.method && OUTPUT_CALL.test(c.name));
    f.globalUses = new Set([...f.scan.uses].filter((u) => !locals.has(u)));
    f.globalDefs = new Set([...f.scan.defs].filter((u) => !locals.has(u)));
    f.mutatesParam = f.scan.mutations.some((m) => f.params.some((p) => p.name === m.target));
  }
  // 函式的副作用與全域引用要沿呼叫鏈傳遞
  for (let changed = true, round = 0; changed && round < 50; round++) {
    changed = false;
    for (const f of functions) {
      for (const { fn } of f.callees) {
        const size = f.globalUses.size + f.globalDefs.size;
        const eff = f.effect;
        for (const u of fn.globalUses) if (!f.locals.has(u)) f.globalUses.add(u);
        for (const u of fn.globalDefs) if (!f.locals.has(u)) f.globalDefs.add(u);
        f.effect = f.effect || fn.effect;
        if (size !== f.globalUses.size + f.globalDefs.size || eff !== f.effect) changed = true;
      }
    }
  }

  // ── 全域敘述的存活分析：從輸出往回追 ──
  const stmts = groups.map((nodes) => {
    const s = scan(nodes, '全域');
    const callees = s.calls.map((c) => ({ call: c, fn: resolve(c, byName) })).filter((x) => x.fn);
    let effect = s.calls.some((c) => !c.method && OUTPUT_CALL.test(c.name));
    for (const { call, fn } of callees) {
      effect = effect || fn.effect;
      for (const u of fn.globalUses) s.uses.add(u);
      for (const u of fn.globalDefs) s.defs.add(u);
      if (fn.mutatesParam) {
        if (call.receiver) s.defs.add(rootOf(call.receiver));
        for (const a of call.args.pos) if (a.length === 1 && a[0].k === 'i') s.defs.add(rootOf(a[0].v));
      }
    }
    return { nodes, line: nodes[0].line, s, callees, effect, live: false };
  });
  const definers = new Map();
  for (const st of stmts) {
    for (const d of st.s.defs) {
      if (!definers.has(d)) definers.set(d, []);
      definers.get(d).push(st);
    }
  }
  const queue = stmts.filter((st) => st.effect);
  const exported = functions.filter((f) => f.exported);
  // 沒有任何輸出（片段、未完成、library）時全部視為有效
  if (!queue.length) queue.push(...stmts);
  for (const st of queue) st.live = true;
  for (let i = 0; i < queue.length; i++) {
    for (const u of queue[i].s.uses) {
      for (const d of definers.get(u) || []) {
        if (!d.live) {
          d.live = true;
          queue.push(d);
        }
      }
    }
  }
  const live = stmts.filter((st) => st.live);

  // 每個函式被展開幾次（拓撲順序累加）
  const order = [];
  const seen = new Set();
  const visit = (f, d) => {
    if (seen.has(f) || d > 200) return;
    seen.add(f);
    for (const { fn } of f.callees) visit(fn, d + 1);
    order.push(f);
  };
  const instances = new Map();
  const bump = (f, n) => instances.set(f, Math.min(1e9, (instances.get(f) || 0) + n));
  for (const st of live) for (const { fn } of st.callees) visit(fn, 0), bump(fn, 1);
  for (const f of exported) visit(f, 0), bump(f, 1);
  for (let i = order.length - 1; i >= 0; i--) {
    const f = order[i];
    for (const { fn } of f.callees) if (fn !== f) bump(fn, instances.get(f) || 0);
  }

  // ── 編譯大小：有效的全域敘述＋用得到的函式本體各一次 ──
  let weight = live.reduce((n, st) => n + st.s.weight, 0);
  for (const f of instances.keys()) weight += f.scan.weight + 2 * f.params.length;

  // ── 全域常數、input 預設值、series 判定 ──
  const globals = new Map();
  const reassigned = new Set();
  const arrays = new Map(); // 名稱 → 固定初始大小
  const grows = new Set();
  const shrinks = new Set();
  for (const [s, locals] of [...stmts.map((x) => [x.s, null]), ...functions.map((f) => [f.scan, f.locals])]) {
    for (const r of s.reassigned) if (!locals?.has(r)) reassigned.add(r); // 函式內的同名區域變數不影響全域
    for (const m of s.mutations) {
      if (GROW.has(m.op)) grows.add(m.target);
      if (SHRINK.has(m.op)) shrinks.add(m.target);
    }
  }
  for (const st of stmts) for (const d of st.s.decls) if (!globals.has(d.name) && st.nodes[0].toks.some((t) => t.v === d.name)) globals.set(d.name, d);
  for (const [name, d] of globals) {
    const c = findCalls(d.rhs)[0];
    if (c && c.at === 0 && /^array\.(new(_\w+)?|from)$/.test(c.name)) arrays.set(name, c);
  }
  const evalCache = new Map();
  const env = {
    lookup(name, depth) {
      if (evalCache.has(name)) return evalCache.get(name);
      const d = globals.get(name);
      if (!d || reassigned.has(name)) return null;
      evalCache.set(name, null); // 防循環
      const v = evalExpr(d.rhs, env, depth);
      evalCache.set(name, v);
      return v;
    },
    size(name) {
      const c = arrays.get(name);
      if (!c || grows.has(name)) return null;
      if (c.name === 'array.from') return c.args.pos.length;
      return c.args.pos[0] ? evalExpr(c.args.pos[0], env) : 0;
    },
  };

  const SERIES = /^(open|high|low|close|volume|hl2|hlc3|ohlc4|hlcc4|bar_index|last_bar_index|time|time_close|timenow|year|month|dayofmonth|dayofweek|hour|minute|ask|bid)$|^(ta|request|barstate)\.|^strategy\.(position|equity|opentrades|closedtrades|netprofit|openprofit)/;
  const series = new Set([...reassigned]);
  const isSeries = (toks, locals) =>
    toks.some((t, i) => {
      if (t.k !== 'i') return false;
      if (toks[i + 1]?.v === '(' && byName.has(t.v)) return byName.get(t.v).some((f) => f.series);
      return SERIES.test(t.v) || (!locals?.has(rootOf(t.v)) && series.has(rootOf(t.v)));
    });
  for (const f of functions) if ([...f.scan.reassigned].some((r) => f.locals.has(r))) f.series = true;
  for (let round = 0, changed = true; changed && round < 30; round++) {
    changed = false;
    for (const [name, d] of globals) if (!series.has(name) && isSeries(d.rhs)) series.add(name), (changed = true);
    for (const f of functions) {
      if (!f.series && f.body.length && (f.scan.decls.some((d) => isSeries(d.rhs, f.locals)) || isSeries(flatten(f.body), f.locals))) f.series = true, (changed = true);
    }
  }

  // ── plot 數 ──
  let plots = 0;
  for (const st of stmts) {
    for (const c of st.s.calls) {
      if (c.method) continue;
      const colored = (name, index) => {
        const a = c.args.named[name] || (index >= 0 ? c.args.pos[index] : null);
        return a && isSeries(a) ? 1 : 0;
      };
      if (c.name === 'plot') plots += 1 + colored('color', 2);
      else if (c.name === 'plotshape') plots += 1 + colored('color', 4) + colored('textcolor', 7);
      else if (c.name === 'plotchar') plots += 1 + colored('color', 4) + colored('textcolor', 7);
      else if (c.name === 'plotarrow') plots += 1 + colored('colorup', 2) + colored('colordown', 3);
      else if (c.name === 'plotbar') plots += 4 + colored('color', 5);
      else if (c.name === 'plotcandle') plots += 4 + colored('color', 5) + colored('wickcolor', 6) + colored('bordercolor', 9);
      else if (c.name === 'alertcondition' || c.name === 'bgcolor' || c.name === 'barcolor') plots += 1;
      else if (c.name === 'fill') plots += c.args.named.color ? colored('color', -1) : colored('color', 2);
    }
  }

  // ── 走訪展開後的呼叫樹：request、迴圈負載 ──
  const requests = new Map(); // 簽章 → {line, tuple}
  const loops = new Map(); // 行號 → 最差情況
  const inLoop = { request: new Set(), ta: new Set() };
  const scanned = new Map(); // 會成長的陣列 → 行號（每根 K 線都掃描）
  // 只有 var／varip 陣列會跨 K 線累積；一般區域陣列每根重建
  const persistent = new Set();
  for (const sc of [...stmts.map((x) => x.s), ...functions.map((f) => f.scan)]) {
    for (const d of sc.decls) if (d.mode === 'var' || d.mode === 'varip') persistent.add(d.name);
  }
  const growing = (name) => persistent.has(name) && grows.has(name) && !shrinks.has(name);
  let budget = MAX_INSTANCES;

  const tupleSize = (toks) => {
    if (!toks?.length) return 1;
    if (toks[0].v === '[') return splitTop(toks.slice(1, matching(toks, 0))).length;
    const c = findCalls(toks)[0];
    const f = c && c.at === 0 ? resolve(c, byName) : null;
    const last = f?.body[f.body.length - 1];
    return last?.toks[0].v === '[' && !last.toks.some((t) => t.v === '=') ? tupleSize(last.toks) : 1;
  };

  const walk = (s, callees, frame) => {
    const local = {
      lookup(name, depth) {
        if (frame.values.has(name)) return frame.values.get(name);
        if (frame.fn?.locals.has(name)) {
          const d = s.decls.find((x) => x.name === name);
          return d && !s.reassigned.has(name) && depth < 8 ? evalExpr(d.rhs, local, depth) : null;
        }
        return env.lookup(name, depth);
      },
      size: (name) => env.size(frame.alias.get(name) || name),
    };
    const own = new Map();
    for (const loop of s.loops) {
      let n = null;
      let over = '';
      if (loop.to) {
        const a = evalExpr(loop.from, local);
        const b = evalExpr(loop.to, local);
        const step = loop.step ? evalExpr(loop.step, local) : 1;
        if (a !== null && b !== null && step) n = Math.floor(Math.abs(b - a) / Math.abs(step)) + 1;
        const size = findCalls(loop.to).find((c) => c.name === 'array.size' || c.name === 'size');
        if (size) over = size.receiver || size.args.pos[0]?.[0]?.v || '';
      } else if (loop.over) {
        over = loop.over.length === 1 ? loop.over[0].v : '';
        n = over ? local.size(over) : null;
      }
      own.set(loop, { n, over: frame.alias.get(over) || over });
    }
    const chain = (list) => list.reduce((t, l) => (t === null || own.get(l)?.n == null ? null : t * own.get(l).n), frame.mult);
    for (const loop of s.loops) {
      const total = chain([...loop.parents, loop]);
      const rec = {
        line: loop.line,
        kind: loop.kind,
        iterations: own.get(loop).n,
        total,
        everyBar: !frame.guard && !loop.guard,
        over: own.get(loop).over,
      };
      const prev = loops.get(rec.line);
      const weightOf = (r) => (r.everyBar ? 2 : 1) * (r.total === null ? 1e7 : r.total);
      if (!prev || weightOf(rec) > weightOf(prev)) loops.set(rec.line, rec);
      if (rec.everyBar && rec.over) scanned.set(rec.over, rec.line);
    }
    // 透過函式參數做的 push／shift 要算到實際傳入的陣列上
    for (const m of s.mutations) {
      const id = frame.alias.get(m.target);
      if (id && GROW.has(m.op)) grows.add(id);
      if (id && SHRINK.has(m.op)) shrinks.add(id);
    }
    for (const c of s.calls) {
      const guarded = frame.guard || c.guard;
      const looping = frame.inLoop || c.loops.length > 0;
      if (!c.method && c.name.startsWith('request.')) {
        const sig = `${c.name}(${[...c.args.pos, ...Object.entries(c.args.named).map(([k, v]) => [{ v: `${k}=` }, ...v])]
          .map((a) => a.map((t) => frame.text.get(t.v) || t.v).join(' '))
          .join(',')})`;
        const expr = c.args.named.expression || (c.name === 'request.security' || c.name === 'request.security_lower_tf' ? c.args.pos[2] : null);
        if (!requests.has(sig)) requests.set(sig, { line: c.line, tuple: tupleSize(expr) });
        if (looping) inLoop.request.add(c.line);
      }
      if (!c.method && c.name.startsWith('ta.') && looping) inLoop.ta.add(c.line);
      if (!guarded) {
        const name = c.name.slice(c.name.lastIndexOf('.') + 1);
        if (SCANS.has(name) && (c.name.startsWith('array.') || c.method)) {
          const target = c.receiver || c.args.pos[0]?.[0]?.v || '';
          const id = frame.alias.get(target) || target;
          scanned.set(id, c.line);
        }
      }
    }
    for (const { call, fn } of callees) {
      if (frame.stack.has(fn) || frame.stack.size > 40 || --budget < 0) continue;
      const values = new Map();
      const alias = new Map();
      const textMap = new Map();
      const args = call.method && call.receiver ? [[{ k: 'i', v: call.receiver }], ...call.args.pos] : call.args.pos;
      fn.params.forEach((p, i) => {
        const a = call.args.named[p.name] || args[i] || p.def;
        if (!a) return;
        values.set(p.name, evalExpr(a, local));
        textMap.set(p.name, a.map((t) => frame.text.get(t.v) || t.v).join(' '));
        if (a.length === 1 && a[0].k === 'i') alias.set(p.name, frame.alias.get(a[0].v) || a[0].v);
      });
      walk(fn.scan, fn.callees, {
        fn,
        values,
        alias,
        text: textMap,
        mult: chain(call.loops),
        inLoop: frame.inLoop || call.loops.length > 0,
        guard: frame.guard || call.guard,
        stack: new Set([...frame.stack, fn]),
      });
    }
  };
  const rootFrame = () => ({ fn: null, values: new Map(), alias: new Map(), text: new Map(), mult: 1, inLoop: false, guard: false, stack: new Set() });
  for (const st of live) walk(st.s, st.callees, rootFrame());
  for (const f of exported) walk(f.scan, f.callees, { ...rootFrame(), fn: f, stack: new Set([f]) });

  // ── 變數數量 ──
  let variables = { max: 0, line: 0, scope: '全域' };
  const globalDecls = stmts.reduce((n, st) => n + statementDefs(st.nodes[0].toks).decls.length, 0);
  variables.max = globalDecls;
  for (const s of [...stmts.map((x) => x.s), ...functions.map((f) => f.scan)]) {
    const v = s.maxVars;
    if (v.count > variables.max) variables = { max: v.count, line: v.line, scope: v.scope };
  }

  const titleOf = () => {
    for (const st of stmts) {
      const c = st.s.calls.find((x) => /^(indicator|strategy|library)$/.test(x.name) && !x.method);
      if (!c) continue;
      const a = c.args.named.title || c.args.pos[0];
      return { kind: c.name, title: a?.[0]?.k === 's' ? a[0].v.slice(1, -1) : '' };
    }
    return { kind: '', title: '' };
  };

  const top = [...instances]
    .map(([f, calls]) => {
      const own = f.scan.weight + 2 * f.params.length;
      return { name: f.name, line: f.line, calls, own, total: own * calls };
    })
    .sort((a, b) => b.total - a.total);

  return {
    lines,
    weight,
    ...titleOf(),
    plots,
    requests: requests.size,
    tupleElements: [...requests.values()].reduce((n, r) => n + (r.tuple > 1 ? r.tuple : 0), 0),
    variables,
    loops: [...loops.values()],
    inLoop,
    scanned: [...scanned].filter(([name]) => growing(name)),
    top,
    unused: functions.filter((f) => !instances.has(f) && !f.exported).length,
  };
}

function flatten(nodes, out = [], depth = 0) {
  for (const n of nodes) {
    for (const t of n.toks) out.push(t);
    if (depth < 60) flatten(n.children, out, depth + 1);
  }
  return out;
}

const fmt = (n) => Math.round(n).toLocaleString('en-US');

/**
 * 本機預檢。永遠不丟錯。
 * @param {string} code
 * @param {{ratio?: number}} [opts] ratio＝同名腳本的實測校正比例
 */
export function preflightPine(code, opts = {}) {
  const src = typeof code === 'string' ? code : '';
  const ratio = Number(opts?.ratio);
  const calibrated = Number.isFinite(ratio) && ratio > 0;
  const base = {
    ok: false,
    title: '',
    kind: '',
    bytes: 0,
    lines: 0,
    estTokens: 0,
    limit: PINE_LIMITS.tokens,
    pct: 0,
    verdict: 'ok',
    calibrated,
    plots: 0,
    requests: 0,
    tupleElements: 0,
    variables: { max: 0, line: 0, scope: '全域' },
    loops: [],
    top: [],
    issues: [],
    hints: [],
  };
  try {
    base.bytes = new TextEncoder().encode(src).length;
    if (!src.trim()) return { ...base, ok: true };
    if (base.bytes > PINE_LIMITS.bytes) {
      return {
        ...base,
        ok: true,
        verdict: 'over',
        issues: [{ level: 'error', line: 0, message: `原始碼 ${fmt(base.bytes)} bytes，超過編譯請求上限 5MB` }],
      };
    }
    const a = analyze(src);
    const scale = TOKEN_SCALE * (calibrated ? ratio : 1);
    // 先取整再乘校正比例，校正後的同一份腳本會剛好等於實測值
    const estTokens = Math.round(Math.round(a.weight * TOKEN_SCALE) * (calibrated ? ratio : 1));
    const issues = [];
    const hints = [];
    let verdict = 'ok';
    const rank = { ok: 0, near: 1, over: 2 };
    const raise = (v) => {
      if (rank[v] > rank[verdict]) verdict = v;
    };
    const limitCheck = (value, limit, line, label, near = NEAR_RATIO) => {
      if (value > limit) {
        raise('over');
        issues.push({ level: 'error', line, message: `${label} ${fmt(value)}，超過上限 ${fmt(limit)}` });
      } else if (value >= limit * near) {
        raise('near');
        issues.push({ level: 'warn', line, message: `${label} ${fmt(value)}，接近上限 ${fmt(limit)}` });
      }
    };
    const biggest = [...a.top].sort((x, y) => y.own - x.own);
    limitCheck(estTokens, PINE_LIMITS.tokens, biggest[0]?.line || 0, `編譯 token（${calibrated ? '已用實測校正的' : '未校正的'}估計）`);
    limitCheck(a.plots, PINE_LIMITS.plots, 0, 'plot 數（含序列顏色）');
    limitCheck(a.tupleElements, PINE_LIMITS.tupleElements, 0, 'request.* tuple 元素');
    limitCheck(a.variables.max, PINE_LIMITS.variablesPerScope, a.variables.line, `單一作用域（${a.variables.scope}）變數`);
    if (a.requests > PINE_LIMITS.requestsUltimate) {
      limitCheck(a.requests, PINE_LIMITS.requestsUltimate, 0, '不重複的 request.* 呼叫');
    } else if (a.requests > PINE_LIMITS.requests) {
      raise('near');
      issues.push({ level: 'warn', line: 0, message: `不重複的 request.* 呼叫 ${a.requests}，超過 40（僅 Ultimate 方案可到 64）` });
    }

    // 負載（估計）
    const size = (l) => (l.total === null ? 1e7 : l.total);
    const heavy = a.loops.filter((l) => l.everyBar && (l.total === null ? l.kind === 'while' : l.total >= HEAVY_ITERATIONS)).sort((x, y) => size(y) - size(x));
    if (heavy.some((l) => l.total >= EXTREME_ITERATIONS)) raise('near');
    for (const l of heavy.slice(0, 4)) {
      issues.push({
        level: 'warn',
        line: l.line,
        message:
          `每根 K 線都執行的重迴圈（估計${l.total === null ? '次數未知' : `最多約 ${fmt(l.total)} 次`}）：` +
          '可能超過單一迴圈 500ms 或總執行時間，考慮加 barstate.islast 或限制範圍',
      });
    }
    if (a.inLoop.request.size) {
      issues.push({ level: 'warn', line: [...a.inLoop.request][0], message: `迴圈內呼叫 request.*（${a.inLoop.request.size} 處）：負載高且容易超過呼叫上限` });
    }
    if (a.inLoop.ta.size) {
      issues.push({ level: 'warn', line: [...a.inLoop.ta][0], message: `迴圈內呼叫 ta.*（${a.inLoop.ta.size} 處）：負載高且歷史值可能不一致，改在迴圈外先算好` });
    }
    for (const [name, line] of a.scanned.slice(0, 3)) {
      issues.push({ level: 'warn', line, message: `陣列 ${name} 只增不減，且每根 K 線都整個掃描：加上 shift/pop 限制長度` });
    }

    const pct = Math.round((estTokens / PINE_LIMITS.tokens) * 1000) / 10;
    if (estTokens >= PINE_LIMITS.tokens * NEAR_RATIO) {
      for (const f of biggest.slice(0, 3)) hints.push(`第 ${f.line} 行 ${f.name}（本體約 ${fmt(f.own * scale)} token）：精簡本體、合併重複分支`);
      hints.push('把重複的敘述改成函式或迴圈、縮短固定的長字串、移除不需要的輸出（plot／表格／標籤）');
      hints.push('只減少同一函式的呼叫次數通常省得很少；刪除沒用到的程式碼不會減少 token');
    }
    if (a.plots >= PINE_LIMITS.plots * NEAR_RATIO) hints.push('plot 超量時：序列顏色改成固定顏色可少一個 plot 數，或改用 line/label/box 繪圖');

    return {
      ...base,
      ok: true,
      title: a.title,
      kind: a.kind,
      lines: a.lines,
      estTokens,
      rawTokens: Math.round(a.weight * TOKEN_SCALE), // 未校正的估計
      pct,
      verdict,
      plots: a.plots,
      requests: a.requests,
      tupleElements: a.tupleElements,
      variables: a.variables,
      loops: a.loops
        .sort((x, y) => size(y) - size(x))
        .slice(0, 10)
        .map((l) => ({ line: l.line, iterations: l.iterations ?? 'unknown', total: l.total ?? 'unknown', everyBar: l.everyBar })),
      // total＝本體 × 展開後的呼叫次數（依此排序）；own 才是對編譯大小的估計貢獻
      top: a.top.slice(0, 8).map((f) => ({
        name: f.name,
        line: f.line,
        calls: f.calls,
        own: Math.round(f.own * scale),
        total: Math.round(f.total * scale),
      })),
      issues,
      hints,
    };
  } catch (err) {
    return { ...base, issues: [{ level: 'warn', line: 0, message: `預檢無法分析這份腳本：${String(err?.message || err).slice(0, 120)}` }] };
  }
}

/** 給工具結果用的精簡版（JSON 不超過約 3 KB） */
export function compactPreflight(r) {
  const out = {
    verdict: r.verdict,
    estTokens: r.estTokens,
    limit: r.limit,
    pct: r.pct,
    calibrated: r.calibrated,
    plots: r.plots,
    requests: r.requests,
    variables: r.variables.max,
    bytes: r.bytes,
    top: r.top.slice(0, 5),
    loops: r.loops.slice(0, 4),
    issues: r.issues.slice(0, 8).map((x) => `第 ${x.line} 行：${x.message}`.replace('第 0 行：', '')),
    hints: r.hints.slice(0, 5),
    note: r.calibrated ? '本機估計（已用此腳本的實測值校正），非 TradingView 結果；迴圈負載未實際執行。' : '本機估計（未校正，誤差可能很大），非 TradingView 結果；迴圈負載未實際執行。',
  };
  const size = () => new TextEncoder().encode(JSON.stringify(out)).length;
  for (const key of ['loops', 'hints', 'top', 'issues']) {
    while (out[key].length > 1 && size() > PREFLIGHT_REPORT_MAX_BYTES) out[key].pop();
  }
  return out;
}

// ── 實測值自我校正 ───────────────────────────────────────

const TOKEN_ERROR_RE = /too many tokens:?\s*([\d,]+)/i;

/** 從錯誤清單（[{message}] 或字串）取出 TradingView 回報的實際 token 數；沒有回傳 0 */
export function tokenCountFromErrors(errors) {
  for (const e of Array.isArray(errors) ? errors : [errors]) {
    const m = TOKEN_ERROR_RE.exec(String(e?.message ?? e ?? ''));
    if (m) return Number(m[1].replace(/,/g, '')) || 0;
  }
  return 0;
}

async function loadCalib() {
  const got = await chrome.storage.local.get(PINE_CALIB_KEY);
  const list = got?.[PINE_CALIB_KEY];
  return Array.isArray(list) ? list.filter((x) => x && typeof x.title === 'string') : [];
}

/** 預檢並套用同名腳本的校正比例（儲存空間失敗就當沒有） */
export async function preflightCalibrated(code) {
  const raw = preflightPine(code);
  try {
    if (!raw.title) return raw;
    const hit = (await loadCalib()).find((x) => x.title === raw.title);
    return hit ? preflightPine(code, { ratio: hit.ratio }) : raw;
  } catch (_) {
    return raw;
  }
}

/**
 * 收到實際 token 數時記下「實際／估計」比例，再回傳校正後的預檢結果。
 * errors 裡沒有 token 錯誤就只做一般（已校正）預檢。任何儲存錯誤都忽略。
 */
export async function recordTokenCount(code, errors) {
  const real = tokenCountFromErrors(errors);
  const raw = preflightPine(code);
  if (!real || !raw.estTokens) return preflightCalibrated(code);
  const ratio = real / raw.estTokens;
  if (ratio < CALIB_RATIO[0] || ratio > CALIB_RATIO[1]) return preflightCalibrated(code);
  if (raw.title) {
    try {
      const all = await loadCalib();
      // 程式碼變了、回報的數字卻一模一樣：是上一版留下的舊標記，不採用
      const old = all.find((x) => x.title === raw.title);
      if (old && old.real === real && old.est !== raw.estTokens) return preflightPine(code, { ratio: old.ratio });
      const rest = all.filter((x) => x.title !== raw.title);
      rest.unshift({ title: raw.title, ratio, real, est: raw.estTokens, at: Date.now() });
      await chrome.storage.local.set({ [PINE_CALIB_KEY]: rest.slice(0, PINE_CALIB_CAP) });
    } catch (_) {
      /* 儲存失敗不影響本次結果 */
    }
  }
  return preflightPine(code, { ratio });
}

// ── 工具（供 tools.js 的回合執行器使用） ─────────────────

const MAX_PAGES = 200;

/**
 * 經 pine_read_script 分頁讀完整份腳本。分頁方式同 pine-graph.js 的 readWholeScript（該函式未匯出）。
 * 讀不完整就丟錯：寧可沒有預檢，也不要用半份腳本下結論。
 */
export async function readEditorScript(execOnChart) {
  const parts = [];
  let params = {};
  let from = 1;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await execOnChart('pine_read_script', params);
    if (!res || res.status === 'error' || typeof res.result?.code !== 'string') {
      throw new Error(res?.result?.error || '無法讀取 Pine 編輯器程式碼');
    }
    parts.push(res.result.code);
    if (!res.result.truncated) return parts.join('\n');
    const next = Number(res.result.next_start_line);
    if (!(next > from)) break;
    from = next;
    params = { start_line: next };
  }
  throw new Error('無法完整讀取 Pine 腳本');
}

/** 任何失敗都回傳 null：預檢本身絕不能擋住寫入 */
async function tryReport(code) {
  try {
    const r = await preflightCalibrated(code);
    return r.ok && r.lines ? r : null;
  } catch (_) {
    return null;
  }
}

async function tryRead(execOnChart) {
  try {
    return await readEditorScript(execOnChart);
  } catch (_) {
    return null;
  }
}

/** 把精簡預檢附到工具結果上（結果不是物件時原樣回傳） */
function attach(out, preflight) {
  if (!preflight || !out || !out.result || typeof out.result !== 'object' || Array.isArray(out.result)) return out;
  return { ...out, result: { ...out.result, preflight } };
}

/** pine_preflight 工具 */
export async function runPinePreflight(args, execOnChart) {
  try {
    let code = typeof args?.source === 'string' ? args.source : '';
    if (!code.trim()) code = await readEditorScript(execOnChart);
    if (!code.trim()) return { status: 'error', result: { error: 'Pine 編輯器裡沒有程式碼' } };
    return { status: 'ok', result: compactPreflight(await preflightCalibrated(code)) };
  } catch (err) {
    return { status: 'error', result: { error: `本機預檢失敗：${err?.message || err}` } };
  }
}

/** pine_check：TradingView 語法檢查結果＋本機預檢 */
export async function runPineCheck(args, execOnChart) {
  const out = await execOnChart('pine_check', args);
  const report = await tryReport(args?.source);
  return report ? attach(out, compactPreflight(report)) : out;
}

/** 是否擋下寫入：plot、變數等可數的上限一律擋；token 是估計值，超過誤差範圍才擋 */
export function shouldBlockWrite(r) {
  if (r?.verdict !== 'over') return false;
  // 校正比例可能來自舊的錯誤標記：未校正的估計也超過上限時才擋
  if (r.rawTokens > r.limit && r.estTokens > r.limit * (r.calibrated ? CALIBRATED_BLOCK : UNCALIBRATED_BLOCK)) return true;
  return r.plots > PINE_LIMITS.plots || r.requests > PINE_LIMITS.requestsUltimate || r.tupleElements > PINE_LIMITS.tupleElements
    || r.variables.max > PINE_LIMITS.variablesPerScope || r.bytes > PINE_LIMITS.bytes;
}

/** pine_set_script：預檢判定超過上限就不寫入（force: true 例外） */
export async function runPineSetScript(args, execOnChart) {
  const { force, ...params } = args || {};
  const report = typeof params.code === 'string' ? await tryReport(params.code) : null;
  if (shouldBlockWrite(report) && force !== true && force !== 'true') {
    return {
      status: 'error',
      result: {
        written: false,
        error:
          '本機預檢判定超過 TradingView 上限，程式碼「沒有寫入」編輯器。請依報告精簡後，用 pine_preflight 比較估計值再寫入；' +
          '若確定要照原樣寫入（估計可能有誤差），帶 force: true。',
        preflight: compactPreflight(report),
      },
    };
  }
  const out = await execOnChart('pine_set_script', params);
  return report && out?.status === 'ok' ? attach(out, compactPreflight(report)) : out;
}

/** pine_edit_script：一定寫入，結果附精簡報告與 token 變化 */
export async function runPineEditScript(args, execOnChart) {
  const before = await tryRead(execOnChart);
  const out = await execOnChart('pine_edit_script', args);
  if (out?.status !== 'ok') return out;
  const after = await tryRead(execOnChart);
  const report = after === null ? null : await tryReport(after);
  if (!report) return out;
  const prev = before === null ? null : await tryReport(before);
  const full = compactPreflight(report);
  return attach(out, {
    verdict: full.verdict,
    estTokens: full.estTokens,
    tokenChange: prev ? report.estTokens - prev.estTokens : undefined,
    pct: full.pct,
    calibrated: full.calibrated,
    plots: full.plots,
    requests: full.requests,
    issues: full.issues.slice(0, 3),
  });
}

/**
 * pine_get_errors：出現「too many tokens: N」時記下實測比例並附上預檢。
 * @param {boolean} stale 本回合已寫入過程式碼：錯誤標記可能是舊版的，不拿來校正
 */
export async function runPineGetErrors(args, execOnChart, stale = false) {
  const out = await execOnChart('pine_get_errors', args);
  if (stale || out?.status !== 'ok' || !tokenCountFromErrors(out.result?.errors || [])) return out;
  const code = await tryRead(execOnChart);
  if (code === null) return out;
  try {
    return attach(out, compactPreflight(await recordTokenCount(code, out.result.errors)));
  } catch (_) {
    return out;
  }
}
