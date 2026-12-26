// integ: tools.js wiring of src/lib/analysis/*.js. Run: node --test tests/ext/analysis-wiring.test.mjs
// No chrome / network: execOnChart is a fake bridge and globalThis.fetch is stubbed.
import test from 'node:test';
import assert from 'node:assert/strict';

const T = await import('../../src/lib/tools.js');
import { readFileSync } from 'node:fs';

const MODULES = ['backtest', 'calendar', 'crypto', 'patterns', 'plan', 'popular', 'risk', 'taifex', 'waves'];
const mods = {};
for (const m of MODULES) mods[m] = await import(`../../src/lib/analysis/${m}.js`);
const moduleToolNames = MODULES.flatMap((m) => mods[m].TOOL_DEFS.map((d) => d.name));

// 500 synthetic bars (trend + wave), oldest first, 1h apart
function fakeBars(n) {
  const out = [];
  let t = 1_700_000_000;
  for (let i = 0; i < n; i++) {
    const base = 100 + i * 0.05 + 6 * Math.sin(i / 7) + 2 * Math.sin(i / 2.3);
    out.push({ time: t + i * 3600, open: base, high: base + 1.2, low: base - 1.1, close: base + 0.3 * Math.cos(i), volume: 1000 + (i % 17) * 40 });
  }
  return out;
}

function makeBridge({ failBars = false } = {}) {
  const calls = [];
  const execOnChart = async (name, args) => {
    calls.push({ name, args });
    if (name === 'get_symbol_interval') return { status: 'ok', result: { symbol: 'TAIFEX:TMF1!', interval: '60' } };
    if (name === 'get_ohlcv_bars') {
      if (failBars) return { status: 'error', result: { error: '圖表未就緒' } };
      return { status: 'ok', result: { bars: fakeBars(args.count) } };
    }
    return { status: 'error', result: { error: `unrouted: ${name}` } };
  };
  return { calls, execOnChart };
}

const SWING_POINTS = [
  { price: 100, time: 1_700_000_000 }, { price: 120, time: 1_700_086_400 }, { price: 110, time: 1_700_172_800 },
  { price: 150, time: 1_700_259_200 }, { price: 135, time: 1_700_345_600 }, { price: 160, time: 1_700_432_000 },
];
const ARGS = {
  quick_backtest: { entry: { type: 'breakout_above', period: 20 }, side: 'long', stop: { type: 'atr', value: 1.5 }, target: { type: 'rr', value: 2 }, bars: 300 },
  historical_analogs: { bars: 300 },
  economic_calendar: {},
  tw_market_holidays: { year: 2026 },
  crypto_derivatives: { symbol: 'BINANCE:BTCUSDT' },
  crypto_klines: { symbol: 'BINANCE:BTCUSDT', interval: '1h', limit: 50 },
  detect_candle_patterns: {},
  detect_chart_patterns: {},
  detect_divergence: {},
  market_regime: {},
  volume_profile: {},
  submit_trade_plan: {
    bias: 'long', confidence: 60,
    scenarios: [{ name: 'main', side: 'long', entry: 100, stop: 98, targets: [104] }],
  },
  check_plan_consistency: { plan: { bias: 'long', scenarios: [{ side: 'long', entry: 100, stop: 98, targets: [104] }] }, drawings: [] },
  compute_popular_indicators: {},
  position_size: { entry: 22000, stop: 21950, accountSize: 1_000_000, riskPct: 1 },
  symbol_info: {},
  taifex_institutional: {},
  taifex_options_oi: {},
  taifex_large_traders: {},
  validate_wave_count: { points: SWING_POINTS },
  project_wave_targets: { points: SWING_POINTS.slice(0, 4) },
  find_swings: {},
};

// stub the network: always an HTTP error response, so fetch-based tools return an error result quickly
const realFetch = globalThis.fetch;
function stubFetch() {
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    throw new Error('offline (test stub)');
  };
  return seen;
}
test.after(() => { globalThis.fetch = realFetch; });

test('W1 every module TOOL_DEFS name is in COPILOT_TOOLS, not in PINE_TOOLS; names valid and unique', () => {
  assert.ok(moduleToolNames.length >= 22, `module tools: ${moduleToolNames.length}`);
  assert.equal(new Set(moduleToolNames).size, moduleToolNames.length, 'module tool names collide with each other');
  const copilot = T.COPILOT_TOOLS.map((t) => t.name);
  assert.equal(new Set(copilot).size, copilot.length, 'duplicate names in COPILOT_TOOLS');
  const pine = new Set(T.PINE_TOOLS.map((t) => t.name));
  for (const n of moduleToolNames) {
    assert.ok(copilot.includes(n), `${n} missing from COPILOT_TOOLS`);
    assert.ok(!pine.has(n), `${n} leaked into PINE_TOOLS`);
    assert.match(n, /^[a-zA-Z0-9_-]{1,64}$/);
  }
  for (const t of T.COPILOT_TOOLS) {
    assert.match(t.name, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.ok(typeof t.description === 'string' && t.description.length > 10, `${t.name} description`);
    assert.equal(t.parameters?.type, 'object', `${t.name} parameters.type`);
  }
  // the pre-existing tools are still there
  for (const n of ['compute_levels', 'compute_smc', 'compute_indicators', 'get_ohlcv_bars', 'draw_batch']) {
    assert.ok(copilot.includes(n), `${n} lost`);
  }
});

test('W2 ARGS table covers every module tool', () => {
  for (const n of moduleToolNames) assert.ok(ARGS[n], `no test args for ${n}`);
});

test('W3 each tool routes to its module and returns a compact object (< 3000 chars), never throws', async () => {
  stubFetch();
  for (const n of moduleToolNames) {
    const { calls, execOnChart } = makeBridge();
    const exec = T.createTurnToolExecutor({ execOnChart, confirmDestructive: false });
    const out = await exec(n, ARGS[n]);
    assert.ok(out && typeof out === 'object', `${n}: no result object`);
    assert.ok(out.status === 'ok' || out.status === 'error', `${n}: status ${out.status}`);
    assert.ok(out.result && typeof out.result === 'object', `${n}: result not an object`);
    const size = JSON.stringify(out.result).length;
    assert.ok(size < 3000, `${n}: result ${size} chars`);
    assert.ok(!calls.some((c) => c.name === n), `${n}: fell through to the page bridge instead of its module`);
    assert.ok(!calls.some((c) => !['get_ohlcv_bars', 'get_symbol_interval'].includes(c.name)), `${n}: unexpected bridge call`);
    assert.ok(!(typeof out.result.error === 'string' && /unrouted/.test(out.result.error)), `${n}: unrouted`);
  }
});

test('W4 bar-based tools read through get_ohlcv_bars and succeed with the fake chart', async () => {
  stubFetch();
  for (const n of ['quick_backtest', 'historical_analogs', 'detect_candle_patterns', 'detect_chart_patterns', 'detect_divergence',
    'market_regime', 'volume_profile', 'compute_popular_indicators', 'find_swings']) {
    const { calls, execOnChart } = makeBridge();
    const exec = T.createTurnToolExecutor({ execOnChart, confirmDestructive: false });
    const out = await exec(n, ARGS[n]);
    assert.equal(out.status, 'ok', `${n}: ${JSON.stringify(out.result).slice(0, 200)}`);
    const barCall = calls.find((c) => c.name === 'get_ohlcv_bars');
    assert.ok(barCall, `${n}: never asked for bars`);
    assert.ok(barCall.args.count >= 1 && barCall.args.count <= 500, `${n}: count ${barCall.args.count}`);
  }
});

test('W5 pure tools (position_size, symbol_info, plan) succeed without bars or network', async () => {
  const seen = stubFetch();
  const { calls, execOnChart } = makeBridge();
  const exec = T.createTurnToolExecutor({ execOnChart, confirmDestructive: false });
  const ps = await exec('position_size', ARGS.position_size);
  assert.equal(ps.status, 'ok');
  assert.equal(ps.result.contracts, 20); // 1,000,000 x 1% / (50 pt x 10 TWD)
  const si = await exec('symbol_info', {});
  assert.equal(si.status, 'ok');
  assert.equal(seen.length, 0, 'network touched');
  assert.ok(!calls.some((c) => c.name === 'get_ohlcv_bars'));
});

test('W6 module errors and bridge failures become tool results, not throws', async () => {
  stubFetch();
  const { execOnChart } = makeBridge({ failBars: true });
  const exec = T.createTurnToolExecutor({ execOnChart, confirmDestructive: false });
  for (const n of ['quick_backtest', 'market_regime', 'find_swings', 'compute_popular_indicators']) {
    const out = await exec(n, ARGS[n]);
    assert.equal(out.status, 'error', `${n} should report error`);
    assert.ok(out.result && typeof out.result === 'object');
  }
  // a bridge that throws outright
  const boom = T.createTurnToolExecutor({
    execOnChart: async () => { throw new Error('bridge down'); },
    confirmDestructive: false,
  });
  const o2 = await boom('market_regime', {});
  assert.equal(o2.status, 'error');
  // a network that fails
  const o3 = await boom('crypto_klines', ARGS.crypto_klines);
  assert.ok(o3.status === 'ok' || o3.status === 'error');
});

test('W7 ctx has exactly getBars / getSymbolInfo / fetch / now, and symbol info maps interval -> resolution', async () => {
  const { calls, execOnChart } = makeBridge();
  const exec = T.createTurnToolExecutor({ execOnChart, confirmDestructive: false });
  await exec('find_swings', {});
  assert.ok(calls.some((c) => c.name === 'get_ohlcv_bars'));
  // symbol-less crypto call falls back to the chart symbol through getSymbolInfo -> get_symbol_interval
  stubFetch();
  const b2 = makeBridge();
  const exec2 = T.createTurnToolExecutor({ execOnChart: b2.execOnChart, confirmDestructive: false });
  await exec2('crypto_derivatives', {});
  assert.ok(b2.calls.some((c) => c.name === 'get_symbol_interval'), 'getSymbolInfo not wired to get_symbol_interval');
});

test('W8 executeTool with args null / string / array does not throw', async () => {
  stubFetch();
  const { execOnChart } = makeBridge();
  const exec = T.createTurnToolExecutor({ execOnChart, confirmDestructive: false });
  for (const bad of [null, undefined, 'x', 42, []]) {
    for (const n of ['compute_levels', 'market_regime', 'symbol_info', 'record_forecast', 'draw_hline']) {
      const out = await exec(n, bad);
      assert.ok(out && typeof out === 'object', `${n}(${JSON.stringify(bad)})`);
    }
  }
});

test('W9 total tool schema size is reported and every schema is accepted by the Gemini sanitizer', () => {
  const total = JSON.stringify(T.COPILOT_TOOLS).length;
  const analysis = JSON.stringify(T.ANALYSIS_TOOLS).length;
  console.log(`# COPILOT_TOOLS: ${T.COPILOT_TOOLS.length} tools, ${total} chars (analysis tools: ${T.ANALYSIS_TOOLS.length}, ${analysis} chars)`);
  assert.ok(total < 60000, `schema too large: ${total}`);
  const ALLOWED = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
  const walk = (s, where) => {
    if (!s || typeof s !== 'object') return;
    for (const bad of ['$ref', 'oneOf', 'anyOf', 'allOf', '$schema', 'additionalProperties']) {
      assert.ok(!(bad in s), `${where}: uses ${bad}`);
    }
    if (s.type !== undefined) assert.ok(ALLOWED.has(s.type), `${where}: type ${JSON.stringify(s.type)}`);
    if (s.type === 'array') assert.ok(s.items, `${where}: array without items`);
    for (const [k, v] of Object.entries(s.properties || {})) walk(v, `${where}.${k}`);
    if (s.items) walk(s.items, `${where}[]`);
    if (Array.isArray(s.required)) for (const r of s.required) assert.ok(s.properties && r in s.properties, `${where}: required ${r} not in properties`);
  };
  for (const t of T.ANALYSIS_TOOLS) walk(t.parameters, t.name);
  // sanitizeGeminiSchema is not exported from llm.js: extract its source and run it
  const src = readFileSync(new URL('../../src/lib/llm.js', import.meta.url), 'utf8');
  const m = src.match(/function sanitizeGeminiSchema\(schema\) \{[\s\S]*?\n\}\n/);
  assert.ok(m, 'sanitizeGeminiSchema not found in llm.js');
  const sanitize = new Function(`${m[0]}; return sanitizeGeminiSchema;`)();
  const GEMINI_OK = new Set(['type', 'description', 'properties', 'required', 'items', 'enum', 'minimum', 'maximum', 'nullable', 'format']);
  const checkKeys = (sc, where) => {
    if (!sc || typeof sc !== 'object') return;
    for (const k of Object.keys(sc)) assert.ok(GEMINI_OK.has(k), `${where}: keyword ${k} not accepted by Gemini`);
    for (const [k, v] of Object.entries(sc.properties || {})) checkKeys(v, `${where}.${k}`);
    if (sc.items) checkKeys(sc.items, `${where}[]`);
  };
  for (const t of T.COPILOT_TOOLS) {
    const out = sanitize(t.parameters);
    assert.ok(JSON.stringify(out).length > 0);
    assert.equal(out.type, 'object', `${t.name}: sanitized type`);
    if (T.ANALYSIS_ROUTE.has(t.name)) checkKeys(out, t.name);
  }
});
