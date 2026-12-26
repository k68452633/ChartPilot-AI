/**
 * Pine 本機預檢（src/lib/pine-preflight.js）：解析、上限計數、負載、校正、工具接線、loop back 提示。
 * 全部用合成腳本與假的 chrome。
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const store = {};
let storageBroken = false;
globalThis.chrome = {
  storage: {
    local: {
      async get(key) {
        if (storageBroken) throw new Error('storage down');
        return key in store ? { [key]: structuredClone(store[key]) } : {};
      },
      async set(obj) {
        if (storageBroken) throw new Error('storage down');
        Object.assign(store, structuredClone(obj));
      },
    },
  },
  runtime: {},
};

const P = await import('../../src/lib/pine-preflight.js');
const T = await import('../../src/lib/tools.js');
const L = await import('../../src/lib/pine-loop.js');
const { buildPineSystemPrompt } = await import('../../src/lib/prompts.js');

beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k];
  storageBroken = false;
});

const script = (...lines) => ['//@version=6', 'indicator("t", overlay=true)', ...lines].join('\n');
const bytes = (v) => new TextEncoder().encode(JSON.stringify(v)).length;
const messages = (r) => r.issues.map((x) => x.message).join('\n');

/** 超過 token 上限的合成腳本 */
const huge = (n = 6000) => script('float s = 0.0', ...Array.from({ length: n }, (_, i) => `s += math.max(close, ${i}) * 2`), 'plot(s)');

// ── E1 解析與輸出格式 ────────────────────────────────────

const RICH = script(
  '// comment with plot(close) inside',
  'type Point',
  '    float price = 0.0',
  '    int bar = 0',
  'method bump(Point this, float by) => this.price + by',
  'sq(float x) => x * x',
  'string s = "not a call: plot(close) // nor a comment"',
  'float total = sq(close) +',
  '     sq(open)',
  'float wrapped = math.max(',
  '    close,',
  '    open)',
  'p = Point.new(close, bar_index)',
  'plot(total + wrapped + p.bump(1.0), title = s)'
);

test('E1 result shape', () => {
  const r = P.preflightPine(RICH);
  assert.equal(r.ok, true);
  assert.equal(r.title, 't');
  assert.equal(r.limit, 100256);
  assert.equal(r.verdict, 'ok');
  assert.ok(r.estTokens > 0 && r.pct >= 0 && r.bytes > 0);
  assert.equal(r.plots, 1);
  assert.equal(r.requests, 0);
  assert.ok(r.variables.max >= 4);
  assert.deepEqual(r.top.map((f) => f.name).sort(), ['bump', 'sq']);
  assert.equal(r.top.find((f) => f.name === 'sq').calls, 2);
  assert.equal(r.top.find((f) => f.name === 'sq').line, 8);
  for (const k of ['loops', 'issues', 'hints']) assert.ok(Array.isArray(r[k]), k);
});

test('E1 CRLF, v5 and wrapped lines give the same estimate', () => {
  const lf = P.preflightPine(RICH);
  assert.equal(P.preflightPine(RICH.replace(/\n/g, '\r\n')).estTokens, lf.estTokens);
  assert.equal(P.preflightPine(RICH.replace('version=6', 'version=5')).estTokens, lf.estTokens);
  const oneLine = RICH.replace('sq(close) +\n     sq(open)', 'sq(close) + sq(open)').replace('math.max(\n    close,\n    open)', 'math.max(close, open)');
  assert.equal(P.preflightPine(oneLine).estTokens, lf.estTokens);
});

test('E1 never throws on broken or odd input', () => {
  const odd = [undefined, null, 42, {}, '', '   \n\n', '((((((', 'f( =>\n  x', '"unterminated', 'a = )]}', '    x = 1', 'if\nfor\nwhile\nswitch', 'x(' + '('.repeat(5000)];
  const deep = Array.from({ length: 300 }, (_, i) => `${'    '.repeat(i)}if close > ${i}`).join('\n');
  for (const code of [...odd, deep]) {
    const r = P.preflightPine(code);
    assert.ok(['ok', 'near', 'over'].includes(r.verdict));
    assert.equal(typeof r.estTokens, 'number');
  }
});

test('E1 3,000 lines finish under 300 ms', () => {
  const lines = [];
  for (let i = 0; i < 300; i++) {
    lines.push(
      `f${i}(float x, int n) =>`,
      '    float acc = 0.0',
      '    for k = 0 to n - 1',
      '        acc += x[k]',
      i ? `    acc + f${i - 1}(x, n)` : '    acc',
      `v${i} = f${i}(close, 10)`,
      `w${i} = v${i} > 0 ? "a" : "b"`,
      `if barstate.islast`,
      `    label.new(bar_index, high, w${i})`,
      `plotchar(na)`
    );
  }
  const code = script(...lines);
  let ms = Infinity; // 取三次最快值：量的是程式本身，不是電腦當下的負載
  let r;
  for (let i = 0; i < 3; i++) {
    const t = performance.now();
    r = P.preflightPine(code);
    ms = Math.min(ms, performance.now() - t);
  }
  assert.equal(r.ok, true);
  assert.ok(r.lines >= 3000);
  assert.ok(ms < 300, `${ms.toFixed(0)} ms`);
});

// ── E2 token 估計 ────────────────────────────────────────

test('E2 code that reaches no output is not counted', () => {
  const small = P.preflightPine(script('x = close', 'plot(x)'));
  const withDead = P.preflightPine(script('type T', '    float a = 1.0', 'dead(float a) =>', '    a * 2 + 3', 'unused = dead(open) + 5', 'x = close', 'plot(x)'));
  assert.equal(withDead.estTokens, small.estTokens);
  assert.deepEqual(withDead.top, []);
});

test('E2 values reaching outputs through arrays, reassignment and params are counted', () => {
  const base = P.preflightPine(script('var a = array.new<float>()', 'plot(array.size(a))')).estTokens;
  const fed = P.preflightPine(script('var a = array.new<float>()', 'add(array<float> arr) =>', '    arr.push(close * 2)', 'add(a)', 'plot(array.size(a))'));
  assert.ok(fed.estTokens > base);
  const re = P.preflightPine(script('float m = 0', 'if close > open', '    m := high - low + 1', 'plot(m)'));
  assert.ok(re.estTokens > P.preflightPine(script('float m = 0', 'plot(m)')).estTokens);
});

test('E2 a function body counts once; each call site adds only the call; call tree is expanded for top', () => {
  const body = ['f(float x) =>', ...Array.from({ length: 40 }, (_, i) => `    v${i} = x * ${i} + 1`), '    v0', 'g(float x) => f(x) + f(x * 2)'];
  const one = P.preflightPine(script(...body, 'plot(g(close))'));
  const many = P.preflightPine(script(...body, 'plot(g(close))', 'plot(g(open))', 'plot(g(high))'));
  assert.ok(many.estTokens - one.estTokens < one.estTokens * 0.2);
  const f = many.top.find((x) => x.name === 'f');
  assert.equal(f.calls, 6);
  assert.ok(Math.abs(f.total - f.own * 6) <= 6);
  assert.equal(many.top[0].name, 'f');
});

test('E2 recursion and mutual recursion are handled', () => {
  const r = P.preflightPine(script('a(int n) => n > 0 ? b(n - 1) : 0', 'b(int n) => a(n)', 'c(int n) => c(n) + 1', 'plot(a(3) + c(1))'));
  assert.equal(r.ok, true);
  assert.ok(r.estTokens > 0 && Number.isFinite(r.top[0].calls));
});

// ── plot／request／變數上限 ──────────────────────────────

test('plot counts follow the TradingView documentation example (56; +2 plotcandle = 70)', () => {
  const candle = 'plotcandle(open, high, low, close, color = isUpColor, wickcolor = isUpColor , bordercolor = isUp ? color.lime : color.maroon)';
  const lines = [
    'bool isUp = close > open',
    'color isUpColor = isUp ? color.green : color.red',
    'bool isDn = not isUp',
    'color isDnColor = isDn ? color.red : color.green',
    'p1 = plot(close, color = color.white)',
    'p2 = plot(open, color = na)',
    'plot(close, color = isUpColor)',
    'plotarrow(close, colorup = color.green, colordown = color.red)',
    'plotarrow(close, colorup = isUpColor)',
    'plotarrow(close - open, colorup = isUpColor, colordown = isDnColor)',
    'plotbar(open, high, low, close, color = color.white)',
    'plotbar(open, high, low, close, color = isUpColor)',
    'plotcandle(open, high, low, close, color = color.white, wickcolor = color.white, bordercolor = color.purple)',
    'plotcandle(open, high, low, close, color = isUpColor, wickcolor = color.white, bordercolor = color.purple)',
    'plotcandle(open, high, low, close, color = isUpColor, wickcolor = isUpColor , bordercolor = color.purple)',
    candle,
    'plotchar(close, color = color.white, text = "|", textcolor = color.white)',
    'plotchar(close, color = isUpColor, text = "-", textcolor = color.white)',
    'plotchar(close, color = isUpColor, text = "O", textcolor = isUp ? color.yellow : color.white)',
    'plotshape(close, color = color.white, textcolor = color.white)',
    'plotshape(close, color = isUpColor, textcolor = color.white)',
    'plotshape(close, color = isUpColor, textcolor = isUp ? color.yellow : color.white)',
    'alertcondition(close > open, "close > open", "Up bar alert")',
    'bgcolor(isUp ? color.yellow : color.white)',
    'fill(p1, p2, color = isUpColor)',
  ];
  assert.equal(P.preflightPine(script(...lines)).plots, 56);
  const over = P.preflightPine(script(...lines, candle, candle));
  assert.equal(over.plots, 70);
  assert.equal(over.verdict, 'over');
  assert.match(messages(over), /plot 數.*超過上限 64/);
});

test('request.*: identical calls count once, per-call-site arguments are distinct, tuple elements add up', () => {
  const r = P.preflightPine(
    script(
      'get(string tf) => request.security(syminfo.tickerid, tf, close)',
      'a = get("60") + get("60") + get("240")',
      '[x, y, z] = request.security(syminfo.tickerid, "D", [open, high, low])',
      'plot(a + x + y + z)'
    )
  );
  assert.equal(r.requests, 3);
  assert.equal(r.tupleElements, 3);
  const many = P.preflightPine(script(...Array.from({ length: 45 }, (_, i) => `v${i} = request.security(syminfo.tickerid, "${i + 1}", close)`), `plot(${Array.from({ length: 45 }, (_, i) => `v${i}`).join(' + ')})`));
  assert.equal(many.requests, 45);
  assert.equal(many.verdict, 'near');
});

test('variables per scope reports the worst scope', () => {
  const r = P.preflightPine(script('f() =>', ...Array.from({ length: 1201 }, (_, i) => `    a${i} = ${i}`), '    a0', 'plot(f())'));
  assert.equal(r.variables.max, 1201);
  assert.equal(r.variables.scope, 'f');
  assert.equal(r.verdict, 'over');
});

// ── E4 迴圈負載 ──────────────────────────────────────────

test('E4 iterations from constants and input defaults; nested loops multiply; otherwise unknown', () => {
  const r = P.preflightPine(
    script(
      'int N = 200',
      'len = input.int(50, "len")',
      'float s = 0',
      'for i = 0 to N - 1',
      '    for j = 1 to len',
      '        s += i * j',
      'for k = 0 to bar_index',
      '    s += 1',
      'plot(s)'
    )
  );
  const at = (line) => r.loops.find((l) => l.line === line);
  assert.equal(at(6).iterations, 200);
  assert.equal(at(7).iterations, 50);
  assert.equal(at(7).total, 10000);
  assert.equal(at(9).iterations, 'unknown');
  assert.equal(at(6).everyBar, true);
  assert.match(messages(r), /每根 K 線都執行的重迴圈（估計最多約 10,000 次）/);
});

test('E4 barstate.islast guard silences the warning, also through a function call', () => {
  const r = P.preflightPine(script('heavy() =>', '    float s = 0', '    for i = 0 to 99999', '        s += i', '    s', 'if barstate.islast', '    label.new(bar_index, high, str.tostring(heavy()))'));
  assert.equal(r.loops[0].everyBar, false);
  assert.doesNotMatch(messages(r), /重迴圈/);
});

test('E4 call arguments give loop bounds; request.* and ta.* in loops are reported', () => {
  const r = P.preflightPine(
    script(
      'f(int n) =>',
      '    float s = 0',
      '    for i = 1 to n',
      '        s += ta.sma(close, i)',
      '        s += request.security(syminfo.tickerid, "D", close)',
      '    s',
      'plot(f(9000))'
    )
  );
  assert.equal(r.loops[0].iterations, 9000);
  assert.match(messages(r), /迴圈內呼叫 request/);
  assert.match(messages(r), /迴圈內呼叫 ta/);
});

test('E4 growing var array scanned every bar; bounded or per-bar arrays are not flagged', () => {
  const scan = ['float s = 0', 'for v in a', '    s += v', 'plot(s)'];
  const grow = P.preflightPine(script('var a = array.new<float>()', 'a.push(close)', ...scan));
  assert.match(messages(grow), /陣列 a 只增不減/);
  const bounded = P.preflightPine(script('var a = array.new<float>()', 'a.push(close)', 'if a.size() > 100', '    a.shift()', ...scan));
  assert.doesNotMatch(messages(bounded), /只增不減/);
  const local = P.preflightPine(script('a = array.new<float>()', 'a.push(close)', ...scan));
  assert.doesNotMatch(messages(local), /只增不減/);
});

// ── E3 自我校正 ──────────────────────────────────────────

const err = (n) => [{ line: 1, message: `Compiled code contains too many tokens: ${n}. The limit is 100256` }];

test('E3 a real token count calibrates later estimates of the same title only', async () => {
  const code = script('x = close * 2', 'plot(x)');
  const raw = P.preflightPine(code);
  const real = Math.round(raw.estTokens * 1.2);
  const rec = await P.recordTokenCount(code, err(real));
  assert.equal(rec.calibrated, true);
  assert.equal(rec.estTokens, real);
  const later = await P.preflightCalibrated(script('x = close * 2', 'y = x + 1', 'plot(y)'));
  assert.equal(later.calibrated, true);
  assert.ok(later.estTokens > rec.estTokens);
  const other = await P.preflightCalibrated(code.replace('indicator("t"', 'indicator("other"'));
  assert.equal(other.calibrated, false);
  assert.equal(store[P.PINE_CALIB_KEY].length, 1);
});

test('E3 at most 30 entries, newest kept; storage failures are ignored', async () => {
  const small = P.preflightPine(script('plot(close)')).estTokens;
  for (let i = 0; i < 35; i++) await P.recordTokenCount(script('plot(close)').replace('indicator("t"', `indicator("s${i}"`), err(small));
  assert.equal(store[P.PINE_CALIB_KEY].length, 30);
  assert.equal(store[P.PINE_CALIB_KEY][0].title, 's34');
  storageBroken = true;
  const r = await P.recordTokenCount(script('plot(close)'), err(small));
  assert.equal(r.calibrated, true);
  assert.equal((await P.preflightCalibrated(script('plot(close)'))).calibrated, false);
});

test('E3 token count parsing', () => {
  assert.equal(P.tokenCountFromErrors(err(100901)), 100901);
  assert.equal(P.tokenCountFromErrors([{ message: 'too many tokens: 101,226' }]), 101226);
  assert.equal(P.tokenCountFromErrors([{ message: 'Undeclared identifier' }]), 0);
  assert.equal(P.tokenCountFromErrors(undefined), 0);
});

// ── E5 工具 ──────────────────────────────────────────────

/** 假的圖表端：分頁 pine_read_script，記錄呼叫 */
function fakeChart(initial, { pageLines = 1e9, errors = [], readFails = false } = {}) {
  const chart = { code: initial, calls: [] };
  chart.exec = async (tool, params = {}) => {
    chart.calls.push([tool, params]);
    if (tool === 'pine_read_script') {
      if (readFails) return { status: 'error', result: { error: 'no editor' } };
      const lines = chart.code.split('\n');
      const start = params.start_line || 1;
      const end = Math.min(lines.length, start + pageLines - 1);
      return { status: 'ok', result: { code: lines.slice(start - 1, end).join('\n'), truncated: end < lines.length, next_start_line: end < lines.length ? end + 1 : null } };
    }
    if (tool === 'pine_set_script') chart.code = params.code;
    if (tool === 'pine_edit_script') chart.code = chart.code.replace(params.old_text, params.new_text);
    if (tool === 'pine_get_errors') return { status: 'ok', result: { errors, warnings: [] } };
    return { status: 'ok', result: { success: true } };
  };
  chart.run = T.createTurnToolExecutor({ execOnChart: chart.exec });
  chart.count = (tool) => chart.calls.filter(([t]) => t === tool).length;
  return chart;
}

test('E5 tool definitions, labels and prompt', () => {
  const tool = T.PINE_TOOLS.find((t) => t.name === 'pine_preflight');
  assert.ok(tool && !tool.parameters.required);
  assert.ok(!T.COPILOT_TOOLS.some((t) => t.name === 'pine_preflight'));
  assert.ok(T.TOOL_LABELS_ZH.pine_preflight);
  assert.match(T.PINE_TOOLS.find((t) => t.name === 'pine_check').description, /只涵蓋語法/);
  assert.ok(T.PINE_TOOLS.find((t) => t.name === 'pine_set_script').parameters.properties.force);
  assert.match(buildPineSystemPrompt({}), /pine_preflight/);
});

test('E5 pine_preflight reads the whole editor script across pages; source overrides', async () => {
  const code = script(...Array.from({ length: 50 }, (_, i) => `v${i} = close + ${i}`), 'plot(v49)', 'plot(v0)');
  const chart = fakeChart(code, { pageLines: 7 });
  const out = await chart.run('pine_preflight', {});
  assert.equal(out.status, 'ok');
  assert.equal(out.result.plots, 2);
  assert.equal(out.result.estTokens, P.preflightPine(code).estTokens);
  assert.ok(chart.count('pine_read_script') > 3);
  chart.calls.length = 0;
  const own = await chart.run('pine_preflight', { source: script('plot(close)') });
  assert.equal(own.result.plots, 1);
  assert.equal(chart.calls.length, 0);
  const failed = await fakeChart('', { readFails: true }).run('pine_preflight', {});
  assert.equal(failed.status, 'error');
});

test('未校正的 token 估計只略超過上限：照寫但附報告；校正過或可數的上限才擋', async () => {
  const slight = Array.from({ length: 60 }, (_, i) => huge(3000 + i * 50)).find((c) => {
    const r = P.preflightPine(c);
    return r.verdict === 'over' && r.estTokens < r.limit * 1.1;
  });
  assert.ok(slight);
  const out = await fakeChart('').run('pine_set_script', { code: slight });
  assert.equal(out.status, 'ok');
  assert.equal(out.result.preflight.verdict, 'over');
  assert.equal(P.shouldBlockWrite(P.preflightPine(slight, { ratio: 1.1 })), true);
  assert.equal(P.shouldBlockWrite(P.preflightPine(script(...Array.from({ length: 70 }, (_, i) => `plot(close + ${i})`)))), true);
  assert.equal(P.shouldBlockWrite(null), false);
});

test('每根 K 線的百萬次迴圈判為 near', () => {
  const r = P.preflightPine(script('float s = 0.0', 'for i = 0 to 5000', '    for j = 0 to 5000', '        s += i * j', 'plot(s)'));
  assert.equal(r.verdict, 'near');
});

test('E5 pine_set_script: over is not written unless force', async () => {
  const chart = fakeChart('');
  const blocked = await chart.run('pine_set_script', { code: huge() });
  assert.equal(blocked.status, 'error');
  assert.equal(blocked.result.written, false);
  assert.equal(blocked.result.preflight.verdict, 'over');
  assert.equal(chart.count('pine_set_script'), 0);
  assert.equal(L.turnWroteCode([{ name: 'pine_set_script', status: blocked.status }]), false);
  const forced = await chart.run('pine_set_script', { code: huge(), force: true });
  assert.equal(forced.status, 'ok');
  assert.equal(chart.count('pine_set_script'), 1);
  assert.deepEqual(Object.keys(chart.calls.at(-1)[1]), ['code']);
  const fine = await chart.run('pine_set_script', { code: script('plot(close)') });
  assert.equal(fine.result.preflight.verdict, 'ok');
});

test('E5 pine_edit_script is always written and reports the token change', async () => {
  const chart = fakeChart(script('x = close', 'plot(x)'));
  const out = await chart.run('pine_edit_script', { old_text: 'x = close', new_text: 'x = close * 2 + open' });
  assert.equal(out.status, 'ok');
  assert.ok(out.result.preflight.tokenChange > 0);
  const over = await chart.run('pine_edit_script', { old_text: 'plot(x)', new_text: huge().split('\n').slice(2).join('\n') + '\nplot(x)' });
  assert.equal(over.status, 'ok');
  assert.equal(over.result.preflight.verdict, 'over');
  assert.equal(chart.count('pine_edit_script'), 2);
});

test('E5 a preflight failure never blocks a write', async () => {
  storageBroken = true;
  const chart = fakeChart('x', { readFails: true });
  const edit = await chart.run('pine_edit_script', { old_text: 'x', new_text: 'y' });
  assert.equal(edit.status, 'ok');
  assert.equal(edit.result.preflight, undefined);
  assert.equal(chart.code, 'y');
  const set = await chart.run('pine_set_script', { code: script('plot(close)') });
  assert.equal(set.status, 'ok');
  const odd = await chart.run('pine_set_script', {});
  assert.equal(chart.count('pine_set_script'), 2);
  assert.ok(odd);
});

test('E5 pine_check carries the preflight; compact reports stay near 3 KB', async () => {
  const chart = fakeChart('');
  const out = await chart.run('pine_check', { source: huge() });
  assert.equal(out.result.success, true);
  assert.equal(out.result.preflight.verdict, 'over');
  const noisy = script(
    ...Array.from({ length: 60 }, (_, i) => `a_rather_long_function_name_number_${i}(float x) =>\n    s = x\n    while s < 100\n        s += ta.sma(close, 3)\n    s`),
    ...Array.from({ length: 60 }, (_, i) => `plot(a_rather_long_function_name_number_${i}(close) + a_rather_long_function_name_number_${i}(open), color = close > 0 ? color.red : color.green)`)
  );
  const compact = P.compactPreflight(P.preflightPine(noisy));
  assert.ok(bytes(compact) <= P.PREFLIGHT_REPORT_MAX_BYTES, `${bytes(compact)} bytes`);
});

test('E3/E5 pine_get_errors records the real count, but not from markers that may predate a write', async () => {
  const code = script('x = close', 'plot(x)');
  const real = Math.round(P.preflightPine(code).estTokens * 1.1);
  const chart = fakeChart(code, { errors: err(real) });
  const out = await chart.run('pine_get_errors', {});
  assert.equal(out.result.preflight.calibrated, true);
  assert.equal(out.result.preflight.estTokens, real);
  assert.equal(store[P.PINE_CALIB_KEY][0].real, real);

  delete store[P.PINE_CALIB_KEY];
  const stale = fakeChart(code, { errors: err(real) });
  await stale.run('pine_edit_script', { old_text: 'x = close', new_text: 'x = open' });
  const after = await stale.run('pine_get_errors', {});
  assert.equal(after.result.preflight, undefined);
  assert.equal(store[P.PINE_CALIB_KEY], undefined);
});

// ── E6 loop back ─────────────────────────────────────────

test('E6 token error adds excess, biggest functions and ways to cut to the fix prompt', async () => {
  const code = script('big(float x) =>', ...Array.from({ length: 30 }, (_, i) => `    v${i} = x + ${i}`), '    v0', 'plot(big(close))');
  const errors = err(100901);
  const preflight = await P.recordTokenCount(code, errors);
  const prompt = L.buildCompileFixPrompt({ originalRequest: 'r', round: 2, errors, preflight });
  assert.match(prompt, /至少要減少 645/);
  assert.match(prompt, /第 3 行 big：本體約 \d+ token、呼叫 1 次/);
  assert.match(prompt, /迴圈/);
  assert.match(prompt, /固定字串改短/);
  assert.match(prompt, /刪除沒用到的程式碼沒有幫助/);
  assert.match(prompt, /pine_preflight/);
  assert.match(L.buildCompileFixPrompt({ round: 1, errors }), /至少要減少 645/);
  assert.doesNotMatch(L.buildCompileFixPrompt({ round: 1, errors: [{ line: 3, message: 'Undeclared identifier' }] }), /pine_preflight/);
});

// ── 驗收後的修正 ─────────────────────────────────────────

test('stale token markers never calibrate: out-of-range ratio, or the same count after the code changed', async () => {
  delete store[P.PINE_CALIB_KEY];
  const code = script('x = close * 2', 'plot(x)');
  const est = P.preflightPine(code).estTokens;
  assert.equal((await P.recordTokenCount(code, err(Math.round(est * 1.53)))).calibrated, false);
  assert.equal(store[P.PINE_CALIB_KEY], undefined);

  const long = script(...Array.from({ length: 40 }, (_, i) => `x${i} = close * ${i} + open`), `plot(${Array.from({ length: 40 }, (_, i) => 'x' + i).join('+')})`);
  const real = Math.round(P.preflightPine(long).estTokens * 1.05);
  await P.recordTokenCount(long, err(real));
  const saved = structuredClone(store[P.PINE_CALIB_KEY]);
  const cut = long.replace('x39 = close * 39 + open', 'x39 = close');
  assert.ok(P.preflightPine(cut).estTokens < P.preflightPine(long).estTokens);
  const after = await P.recordTokenCount(cut, err(real));
  assert.deepEqual(store[P.PINE_CALIB_KEY], saved);
  assert.ok(after.estTokens < real);
});

test('a function-local name does not turn a global constant of the same name into a series', () => {
  const plots = Array.from({ length: 40 }, (_, i) => `plot(close + ${i}, "p${i}", col)`);
  const code = script('col = color.red', 'f(x) =>', '    col = 0.0', '    if x > 0', '        col := x', '    col', ...plots, 'plot(f(close))');
  assert.equal(P.preflightPine(code).plots, 41);
  const real = script('col = color.red', 'if close > open', '    col := color.green', ...plots).replace('col = color.red', 'var col = color.red');
  assert.equal(P.preflightPine(real).plots, 80);
  // 區域變數有重新指派的函式，回傳值仍視為 series
  const fn = script('c(x) =>', '    k = color.red', '    if x > 0', '        k := color.green', '    k', 'plot(close, "a", c(close - open))');
  assert.equal(P.preflightPine(fn).plots, 2);
});

test('a calibration never refuses a script whose own estimate is under the limit', () => {
  const under = Array.from({ length: 80 }, (_, i) => huge(2000 + i * 50)).find((c) => {
    const r = P.preflightPine(c);
    return r.estTokens > r.limit * 0.9 && r.estTokens < r.limit * 0.97;
  });
  assert.ok(under);
  const r = P.preflightPine(under, { ratio: 1.22 });
  assert.equal(r.verdict, 'over');
  assert.equal(P.shouldBlockWrite(r), false);
});

test('panel-only actions called by the model never reach the page; read-only get_studies still does', async () => {
  const chart = fakeChart('plot(close)');
  for (const name of ['pine_save', 'pine_add_to_chart', 'load_pine', 'save_ai_drawings_to_tv_cloud', 'restore_ai_drawings']) {
    const r = await chart.run(name, {});
    assert.equal(r.status, 'error', name);
    assert.match(r.result.error, new RegExp(name));
    assert.equal(chart.calls.some(([t]) => t === name), false);
  }
  await chart.run('get_studies', {});
  assert.equal(chart.calls.some(([t]) => t === 'get_studies'), true);
});
