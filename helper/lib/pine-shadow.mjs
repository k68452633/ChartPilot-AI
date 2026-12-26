// Pine Script v5/v6 -> line-preserving Python "shadow" file, so that CodeGraph (which has no Pine parser) can index it.
// The shadow is a skeleton, not a translation: definitions, global declarations and calls to user-defined symbols
// only. Built-in calls, operators and literals are dropped, so the output always parses as Python and symbol N
// stays on line N. Unknown syntax degrades to a blank line.

export const SHADOW_VERSION = 1;

// Names that are Python keywords / builtins (CodeGraph drops call edges to several builtins): renamed in the shadow.
const RESERVED = new Set(
  (
    'False None True and as assert async await break class continue def del elif else except finally for from global ' +
    'if import in is lambda nonlocal not or pass raise return try while with yield match case type _ self cls __debug__ ' +
    'abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex delattr ' +
    'dict dir divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash help hex id input ' +
    'int isinstance issubclass iter len list locals map max memoryview min next object oct open ord pow print property ' +
    'range repr reversed round set setattr slice sorted staticmethod str sum super tuple vars zip'
  ).split(' '),
);

const NAMESPACES = new Set(
  (
    'adjustment alert array backadjustment barmerge barstate box chart chartpoint color currency dayofweek display ' +
    'dividends earnings extend font format hline input label line linefill location log map math matrix order plot ' +
    'polyline position request runtime scale session settlement_as_close shape size splits str strategy syminfo ta ' +
    'table text ticker timeframe xloc yloc'
  ).split(' '),
);

const BLOCK_WORDS = new Set(['if', 'for', 'while', 'switch']);
const OPEN_END = new Set([',', '+', '-', '*', '/', '%', '?', ':', '=', ':=', '+=', '-=', '*=', '/=', '%=', '==', '!=', '<', '>', '<=', '>=', 'and', 'or', 'not']);
const HARD_WORDS = new Set(['type', 'enum', 'method', 'export', 'var', 'varip', 'import', 'if', 'for', 'while', 'switch']);
const HARD_CALLS = new Set(['indicator', 'strategy', 'library', 'plot', 'plotshape', 'plotchar', 'plotarrow', 'plotcandle', 'plotbar', 'hline', 'bgcolor', 'barcolor', 'fill', 'alert', 'alertcondition']);

export const splitLines = (code) => String(code).split(/\r\n|\r|\n/);

const TOKEN_RE = /\s+|(\/\/.*)|("""|''')|("(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?)|([A-Za-z_]\w*)|(\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+)|(#[0-9A-Fa-f]+)|(=>|:=|==|!=|<=|>=|\+=|-=|\*=|\/=|%=)|([\s\S])/y;

// One physical line -> { toks, comment }. `state.triple` carries an open """ string to the next line.
function lexLine(line, no, state) {
  const toks = [];
  let comment = null;
  let pos = 0;
  if (state.triple) {
    const end = line.indexOf(state.triple);
    if (end < 0) return { toks, comment };
    pos = end + 3;
    state.triple = '';
    toks.push({ t: 'str', v: '', line: no });
  }
  while (pos < line.length) {
    TOKEN_RE.lastIndex = pos;
    const m = TOKEN_RE.exec(line);
    if (!m) break;
    pos = TOKEN_RE.lastIndex;
    if (m[1] !== undefined) comment = m[1].slice(2);
    else if (m[2]) {
      const end = line.indexOf(m[2], pos);
      toks.push({ t: 'str', v: end < 0 ? line.slice(pos) : line.slice(pos, end), line: no });
      if (end < 0) {
        state.triple = m[2];
        break;
      }
      pos = end + 3;
    } else if (m[3] !== undefined) {
      const q = m[3];
      toks.push({ t: 'str', v: q.slice(1, q.length > 1 && q.endsWith(q[0]) ? -1 : undefined), line: no });
    } else if (m[4]) toks.push({ t: 'id', v: m[4], line: no });
    else if (m[5] || m[6]) toks.push({ t: 'num', v: m[5] || m[6], line: no });
    else if (m[7] || m[8]) toks.push({ t: 'op', v: m[7] || m[8], line: no });
  }
  return { toks, comment };
}

function indentOf(line) {
  let n = 0;
  for (const c of line) {
    if (c === ' ') n += 1;
    else if (c === '\t') n += 4;
    else if (c !== '\uFEFF') break;
  }
  return n;
}

const isOpen = (v) => v === '(' || v === '[' || v === '{';
const isClose = (v) => v === ')' || v === ']' || v === '}';

// A column-0 line that cannot be inside brackets: used to recover from an unbalanced bracket.
function hardStart(toks) {
  const [a, b] = toks;
  if (a.t !== 'id') return false;
  if (HARD_WORDS.has(a.v)) return !b || b.v !== '=';
  if (b?.v === ':=') return true;
  if (b?.v !== '(') return false;
  return HARD_CALLS.has(a.v) || toks.at(-1).v === '=>';
}

// Join physical lines into statements (wrapped argument lists and expressions).
function statements(lexed, lines) {
  const out = [];
  let cur = null;
  let depth = 0;
  for (let i = 0; i < lexed.length; i += 1) {
    const { toks } = lexed[i];
    if (!toks.length) continue;
    const indent = indentOf(lines[i]);
    const hard = indent === 0 && hardStart(toks);
    const cont = cur && ((depth > 0 && !hard) || (!hard && (indent % 4 !== 0 || OPEN_END.has(cur.toks.at(-1).v))));
    if (!cont) {
      cur = { indent, toks: [], start: i, end: i };
      out.push(cur);
      depth = 0;
    }
    for (const tk of toks) {
      cur.toks.push(tk);
      if (tk.t !== 'op') continue;
      if (isOpen(tk.v)) depth += 1;
      else if (isClose(tk.v) && depth > 0) depth -= 1;
    }
    cur.end = i;
  }
  return out;
}

// Index of the bracket closing toks[at], or -1.
function matching(toks, at) {
  let d = 0;
  for (let i = at; i < toks.length; i += 1) {
    if (toks[i].t !== 'op') continue;
    if (isOpen(toks[i].v)) d += 1;
    else if (isClose(toks[i].v)) {
      d -= 1;
      if (d === 0) return i;
    }
  }
  return -1;
}

// Top-level '=' of a declaration -> { at, names } or null (reassignments ':=' are not declarations).
function declaration(toks) {
  if (toks[0].t === 'id' && (BLOCK_WORDS.has(toks[0].v) || toks[0].v === 'else')) return null;
  let d = 0;
  for (let i = 0; i < toks.length; i += 1) {
    const { t, v } = toks[i];
    if (t !== 'op') continue;
    if (isOpen(v)) d += 1;
    else if (isClose(v)) d -= 1;
    else if (v === '=>') return null;
    else if (v === '=' && d === 0) {
      if (i === 0) return null;
      const lhs = toks.slice(0, i);
      if (lhs.some((x) => x.t !== 'id' && !['<', '>', ',', '[', ']', '.'].includes(x.v))) return null;
      let names;
      if (lhs[0].v === '[') names = lhs.filter((x) => x.t === 'id').map((x) => x.v);
      else {
        const last = lhs.at(-1);
        names = last.t === 'id' && lhs.at(-2)?.v !== '.' ? [last.v] : [];
      }
      return names.length ? { at: i, names } : null;
    }
  }
  return null;
}

// [export] [method] name(params) => [body]
function functionHeader(toks) {
  let i = 0;
  if (toks[i]?.v === 'export') i += 1;
  let method = false;
  if (toks[i]?.v === 'method' && toks[i + 1]?.t === 'id') {
    method = true;
    i += 1;
  }
  const name = toks[i];
  if (name?.t !== 'id' || BLOCK_WORDS.has(name.v) || toks[i + 1]?.v !== '(') return null;
  const close = matching(toks, i + 1);
  if (close < 0 || toks[close + 1]?.v !== '=>') return null;
  const params = [];
  let seg = [];
  let d = 0;
  let angle = 0;
  const flush = () => {
    const eq = seg.findIndex((x) => x.v === '=');
    const id = (eq < 0 ? seg : seg.slice(0, eq)).filter((x) => x.t === 'id').at(-1);
    if (id) params.push(id.v);
    seg = [];
  };
  for (let k = i + 2; k < close; k += 1) {
    const v = toks[k].t === 'op' ? toks[k].v : '';
    if (isOpen(v)) d += 1;
    else if (isClose(v)) d -= 1;
    else if (v === '<' && ['array', 'matrix', 'map'].includes(toks[k - 1].v)) angle += 1;
    else if (v === '>' && angle > 0) angle -= 1;
    if (v === ',' && d === 0 && angle === 0) flush();
    else seg.push(toks[k]);
  }
  flush();
  return { method, name: name.v, params: [...new Set(params)], body: close + 2 };
}

function typeHeader(toks) {
  const i = toks[0]?.v === 'export' ? 1 : 0;
  const kind = toks[i]?.v;
  if ((kind !== 'type' && kind !== 'enum') || toks[i + 1]?.t !== 'id' || toks.length !== i + 2) return null;
  return { kind, name: toks[i + 1].v };
}

function importAlias(toks) {
  if (toks[0]?.v !== 'import') return '';
  const as = toks.findIndex((x) => x.v === 'as');
  if (as > 0) return toks[as + 1]?.v ?? '';
  return toks[2]?.v === '/' && toks[3]?.t === 'id' ? toks[3].v : '';
}

function scriptTitle(stmts) {
  for (const s of stmts) {
    const [a, b] = s.toks;
    if (s.indent || !['indicator', 'strategy', 'library'].includes(a.v) || b?.v !== '(') continue;
    const named = s.toks.findIndex((x, i) => x.v === 'title' && s.toks[i + 1]?.v === '=');
    const str = named > 0 ? s.toks[named + 2] : s.toks[2];
    if (str?.t === 'str') return str.v.slice(0, 200);
  }
  return '';
}

// Names declared inside a function body (parameters excluded).
function localNames(body) {
  const names = [];
  for (const s of body) {
    const toks = s.toks;
    if (toks[0].v === 'for') {
      for (let i = 1; i < toks.length && toks[i].v !== '=' && toks[i].v !== 'in'; i += 1) if (toks[i].t === 'id') names.push(toks[i].v);
    } else {
      const d = declaration(toks);
      if (d) names.push(...d.names);
    }
  }
  return names;
}

function analyze(code) {
  const lines = splitLines(code);
  const state = { triple: '' };
  const lexed = lines.map((l, i) => lexLine(l, i, state));
  const stmts = statements(lexed, lines);

  // Pass 1: every top-level definition.
  const funcs = new Set();
  const methods = new Set();
  const types = new Set();
  const enums = new Set();
  const globals = new Set();
  const aliases = new Set();
  const symbols = [];
  const units = [];
  const pyNames = new Map();
  const used = new Set();
  for (const s of stmts) for (const tk of s.toks) if (tk.t === 'id') used.add(tk.v);
  const py = (name) => {
    let p = pyNames.get(name);
    if (p === undefined) {
      p = name;
      if (RESERVED.has(name)) {
        do p += '_';
        while (used.has(p) || RESERVED.has(p));
      }
      pyNames.set(name, p);
    }
    return p;
  };
  const addSymbol = (name, kind, start, end) => symbols.push({ name, py: py(name), kind, startLine: start + 1, endLine: end + 1 });

  for (let i = 0; i < stmts.length; ) {
    const s = stmts[i];
    let j = i + 1;
    while (j < stmts.length && stmts[j].indent > 0) j += 1;
    const body = () => stmts.slice(i + 1, j);
    const end = () => stmts[j - 1].end;
    const top = s.indent === 0;
    const alias = top ? importAlias(s.toks) : '';
    const th = top && !alias ? typeHeader(s.toks) : null;
    const fh = top && !alias && !th ? functionHeader(s.toks) : null;
    if (alias) {
      aliases.add(alias);
      i += 1;
    } else if (th) {
      (th.kind === 'type' ? types : enums).add(th.name);
      addSymbol(th.name, th.kind, s.start, end());
      units.push({ u: 'class', s, name: th.name, body: body() });
      i = j;
    } else if (fh) {
      (fh.method ? methods : funcs).add(fh.name);
      addSymbol(fh.name, fh.method ? 'method' : 'function', s.start, end());
      units.push({ u: 'def', s, fh, body: body() });
      i = j;
    } else {
      const d = top ? declaration(s.toks) : null;
      if (!d) {
        units.push({ u: 'expr', s });
        i += 1;
        continue;
      }
      let k = i + 1;
      const head = s.toks[d.at + 1]?.v;
      if (BLOCK_WORDS.has(head)) {
        while (k < stmts.length && (stmts[k].indent > 0 || (head === 'if' && stmts[k].toks[0].v === 'else'))) k += 1;
      }
      const group = stmts.slice(i, k);
      for (const n of d.names) {
        globals.add(n);
        addSymbol(n, 'variable', s.start, group.at(-1).end);
      }
      units.push({ u: 'decl', s, names: d.names, group });
      i = k;
    }
  }

  // Pass 2: emit.
  const out = lines.map((_, i) => {
    const c = lexed[i].comment;
    if (c === null || lexed[i].toks.length) return '';
    // eslint-disable-next-line no-control-regex
    const clean = c.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, ' ');
    // A "coding:" comment on the first two lines would be read as a Python encoding declaration.
    return `#${i < 2 ? clean.replace(/coding/g, 'cod_ing') : clean}`;
  });

  // Calls to user symbols per physical line of a statement.
  // `self` is the enclosing function: Pine has no recursion, so `this.push(l)` inside `method push` is the built-in.
  const collect = (toks, scope, into, self = '') => {
    for (let i = 0; i < toks.length; i += 1) {
      const tk = toks[i];
      if (tk.t !== 'id') continue;
      const dotted = toks[i - 1]?.v === '.';
      // Method on an expression result: foo().bar(), a[0].bar()
      const onResult = dotted && (toks[i - 2]?.v === ')' || toks[i - 2]?.v === ']');
      if (dotted && !onResult) continue;
      const chain = [tk.v];
      let k = i + 1;
      while (toks[k]?.v === '.' && toks[k + 1]?.t === 'id') {
        chain.push(toks[k + 1].v);
        k += 2;
      }
      if (toks[k]?.v !== '(') continue;
      const last = chain.at(-1);
      let callee = '';
      if (onResult) callee = methods.has(last) ? last : '';
      else if (chain.length === 1) callee = funcs.has(last) || methods.has(last) ? last : '';
      else {
        const [head] = chain;
        const isVar = scope.has(head) || globals.has(head);
        if (aliases.has(head) && !isVar) callee = '';
        else if (chain.length === 2 && last === 'new' && types.has(head)) callee = head;
        else if (NAMESPACES.has(head) && !isVar) callee = '';
        else if (methods.has(last)) callee = last;
      }
      if (callee && callee !== self) {
        const at = toks[k - 1].line;
        if (!into.has(at)) into.set(at, new Set());
        into.get(at).add(`${py(callee)}(),`);
      }
    }
    return into;
  };

  // Write `prefix(items...)` over lines a..b.
  const emit = (a, b, indent, prefix, items) => {
    const text = (i) => [...(items.get(i) ?? [])].join(' ');
    if (a === b) {
      out[a] = `${indent}${prefix}(${text(a)})`;
      return;
    }
    out[a] = `${indent}${prefix}(${text(a)}`;
    for (let i = a + 1; i < b; i += 1) if (items.has(i)) out[i] = `${indent}${text(i)}`;
    out[b] = `${indent}${text(b)})`;
  };
  const clear = (a, b) => {
    for (let i = a; i <= b; i += 1) if (lexed[i].toks.length) out[i] = '';
  };

  const noLocals = new Set();
  for (const unit of units) {
    const { s } = unit;
    if (unit.u === 'class') {
      clear(s.start, s.end);
      const header = `class ${py(unit.name)}:`;
      if (!unit.body.length) out[s.start] = `${header} pass`;
      else {
        out[s.start] = header;
        for (const f of unit.body) {
          const eq = f.toks.findIndex((x) => x.v === '=');
          const id = (eq < 0 ? f.toks : f.toks.slice(0, eq)).filter((x) => x.t === 'id').at(-1);
          const items = collect(f.toks, noLocals, new Map());
          if (id) emit(f.start, f.end, '    ', `${py(id.v)} = `, items);
          else emit(f.start, f.end, '    ', '', items);
        }
      }
    } else if (unit.u === 'def') {
      const { fh, body } = unit;
      const scope = new Set([...fh.params, ...localNames(body)]);
      const header = `def ${py(fh.name)}(${fh.params.map(py).join(', ')}):`;
      clear(s.start, s.end);
      const inline = s.toks.slice(fh.body);
      if (inline.length) {
        const items = collect(inline, scope, new Map(), fh.name);
        for (const b of body) collect(b.toks, scope, items, fh.name);
        emit(s.start, body.length ? body.at(-1).end : s.end, '', `${header} return `, items);
      } else {
        out[s.start] = header;
        let statementsOut = 0;
        for (const b of body) {
          const items = collect(b.toks, scope, new Map(), fh.name);
          if (!items.size) continue;
          emit(b.start, b.end, '    ', '', items);
          statementsOut += 1;
        }
        if (!statementsOut) {
          if (body.length) out[body[0].start] = '    pass';
          else out[s.start] = `${header} pass`;
        }
      }
    } else if (unit.u === 'decl') {
      const items = new Map();
      for (const g of unit.group) collect(g.toks, noLocals, items);
      const rest = unit.names.slice(1).map((n) => `${py(n)} = (); `).join('');
      emit(s.start, unit.group.at(-1).end, '', `${rest}${py(unit.names[0])} = `, items);
    } else {
      const items = collect(s.toks, noLocals, new Map());
      if (items.size) emit(s.start, s.end, '', '', items);
    }
  }

  const names = new Map();
  for (const [pine, p] of pyNames) names.set(p, pine);
  return { shadow: out.join('\n'), title: scriptTitle(stmts), totalLines: lines.length, symbols, names };
}

/**
 * @returns {{shadow:string, title:string, totalLines:number,
 *   symbols:{name:string, py:string, kind:'function'|'method'|'type'|'enum'|'variable', startLine:number, endLine:number}[],
 *   names:Map<string,string>}} names maps a shadow name back to the Pine name. Never throws.
 */
export function analyzePine(code) {
  const src = typeof code === 'string' ? code : '';
  try {
    return analyze(src);
  } catch {
    const lines = splitLines(src);
    return { shadow: lines.map(() => '').join('\n'), title: '', totalLines: lines.length, symbols: [], names: new Map() };
  }
}

export const pineToShadow = (code) => analyzePine(code).shadow;
