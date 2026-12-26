// set_study_inputs：page-bridge.js 在 vm 沙箱 + 假時鐘裡對假 TradingViewApi 執行。
// 假指標改參數 700ms 後才給新數值（欄位版型取自 fixtures/tv-probes.json，資料列是造的）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const T = await import('../../src/lib/tools.js');
const PB = readFileSync(new URL('../../src/content/page-bridge.js', import.meta.url), 'utf8');
const FX = JSON.parse(readFileSync(new URL('./fixtures/tv-probes.json', import.meta.url), 'utf8'));
const [RSI, MACD] = FX.PR1;
const MONITOR = readFileSync(new URL('../../src/lib/monitor.js', import.meta.url), 'utf8');
const timeAt = (i) => RSI.mainLastTime - (299 - i) * 3600;

/**
 * recompute：改參數後多久給新數值（null＝永遠不給）
 * affects：改參數是否改變 plot 數值；loadingFlag：重算期間 isLoading() 是否為 true
 */
function study(clock, fx, { id = fx.study.id, recompute = 700, affects = true, loadingFlag = true, stalled = false, tick = false, setter = true, extraInputs = [], extraValues = [] } = {}) {
  const meta = [...fx.inputsMeta, ...extraInputs];
  const values = new Map([...fx.getInputValues, ...extraValues].map((v) => [v.id, v.value]));
  const calls = [];
  let pending = null;
  let applied = Number(values.get('length') ?? 1);
  const settle = () => {
    if (pending && recompute !== null && clock.t >= pending.at) {
      if (affects) applied = pending.length;
      pending = null;
    }
  };
  const s = {
    id,
    name: fx.study.name,
    calls,
    values,
    getInputValues: () => [...values].map(([k, v]) => ({ id: k, value: v })),
    isLoading: () => { settle(); return stalled || (loadingFlag && !!pending); },
    _study: {
      metaInfo: () => ({ inputs: meta, plots: fx.plots, styles: fx.styles }),
      data: () => ({
        firstIndex: () => (stalled ? null : 0),
        lastIndex: () => { settle(); return stalled ? null : 299; },
        valueAt: (i) => [timeAt(i), i === 299 && tick ? clock.t : i + applied / 100],
      }),
    },
  };
  if (setter) {
    s.setInputValues = (list) => {
      calls.push(JSON.parse(JSON.stringify(list)));
      for (const { id: k, value } of list) values.set(k, value);
      pending = { at: clock.t + (recompute ?? Infinity), length: Number(values.get('length') ?? applied + 1) };
    };
  }
  return s;
}

function makeEnv(make) {
  const clock = { t: 1_000_000 };
  const studies = make(clock);
  const chart = {
    getAllStudies: () => studies.map((s) => ({ id: s.id, name: s.name })),
    getStudyById: (id) => {
      const s = studies.find((x) => x.id === id);
      if (!s) throw new Error('no study ' + id);
      return s;
    },
  };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn, ms) => setImmediate(() => { clock.t += ms || 0; fn(); }),
    clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    Date: class extends Date { static now() { return clock.t; } },
    document: { currentScript: { dataset: {} }, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    navigator: {}, location: { href: 'https://www.tradingview.com/chart/' },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext('var window = globalThis;', ctx);
  const win = vm.runInContext('globalThis', ctx);
  win.TradingViewApi = { activeChart: () => chart };
  const listeners = [];
  const outbox = new Map();
  win.addEventListener = (type, fn) => { if (type === 'message') listeners.push(fn); };
  win.postMessage = (msg) => { if (msg && outbox.has(msg.id)) { outbox.get(msg.id)(msg); outbox.delete(msg.id); } };
  vm.runInContext(PB, ctx, { filename: 'page-bridge.js' });
  let n = 0;
  const run = (action, payload = {}) => new Promise((resolve) => {
    const id = ++n;
    outbox.set(id, resolve);
    for (const l of listeners) l({ source: win, data: { source: 'chartpilot-content', id, action, payload } });
  }).then((m) => { if (m.error) throw new Error(m.error); return JSON.parse(JSON.stringify(m.result)); });
  const set = (values, study_id = studies[0].id) => run('set_study_inputs', { study_id, values });
  return { run, set, clock, studies };
}

const one = (fx, opts) => makeEnv((clock) => [study(clock, fx, opts)]);

test('S6-A applies, waits for the new values, and `previous` restores exactly', async () => {
  const env = one(RSI);
  const r = await env.set({ length: 21 });
  assert.deepEqual(r, { applied: { length: 21 }, previous: { length: 14 }, ready: true, changed: true, ms: r.ms, via: 'api' });
  assert.ok(r.ms >= 700 && r.ms < 1000, `ms ${r.ms}`);
  const back = await env.set(r.previous);
  assert.deepEqual(back.applied, { length: 14 });
  assert.equal(env.studies[0].values.get('length'), 14);
  assert.deepEqual(env.studies[0].calls, [[{ id: 'length', value: 21 }], [{ id: 'length', value: 14 }]]);
});

test('S6-A clamps to min/max and says so', async () => {
  const env = one(MACD);
  const r = await env.set({ 'fast length': 9999, 'signal smoothing': 0 });
  assert.deepEqual(r.applied, { 'fast length': 2000, 'signal smoothing': 1 });
  assert.deepEqual(r.previous, { 'fast length': 12, 'signal smoothing': 9 });
  assert.deepEqual(r.clamped, [
    { id: 'fast length', requested: 9999, applied: 2000, min: 1, max: 2000 },
    { id: 'signal smoothing', requested: 0, applied: 1, min: 1, max: 50 },
  ]);
});

test('S6-A refuses unknown, hidden, code and mistyped inputs; nothing is applied', async () => {
  const extraInputs = [
    { id: 'text', type: 'text' }, { id: 'pineId', type: 'text' }, { id: 'pineVersion', type: 'text' }, { id: 'pineFeatures', type: 'text' },
    { id: 'secret', type: 'integer', isHidden: true }, { id: 'label', type: 'text' }, { id: 'ma', type: 'text', options: ['SMA', 'EMA'] },
  ];
  const extraValues = extraInputs.map((d) => ({ id: d.id, value: d.id === 'ma' ? 'SMA' : 'v' }));
  const env = one(MACD, { extraInputs, extraValues });
  const bad = [
    { nope: 1 }, { text: 'x' }, { pineId: 'x' }, { pineVersion: '2' }, { pineFeatures: 'x' }, { secret: 1 }, { label: 'x' },
    { 'fast length': 1.5 }, { 'fast length': '5' }, { 'fast length': null }, { source: 'volume' }, { ma: 'WMA' },
    { 'simple ma(oscillator)': 'true' }, { 'fast length': 5, nope: 1 },
  ];
  for (const values of bad) await assert.rejects(env.set(values), /參數未修改/, JSON.stringify(values));
  await assert.rejects(env.run('set_study_inputs', { study_id: 'WNTUfN' }), /values/);
  await assert.rejects(env.set({}), /values/);
  assert.equal(env.studies[0].calls.length, 0);
  const ok = await env.set({ source: 'hl2', ma: 'EMA', 'simple ma(oscillator)': true });
  assert.deepEqual(ok.applied, { source: 'hl2', ma: 'EMA', 'simple ma(oscillator)': true });
});

test('S6-B an unchanged value returns at once without touching the study', async () => {
  const env = one(RSI);
  const r = await env.set({ length: 14 });
  assert.deepEqual(r, { applied: { length: 14 }, previous: { length: 14 }, ready: true, ms: 0, via: 'api' });
  assert.equal(env.studies[0].calls.length, 0);
});

test('S6-B loading finished without a value change is ready, far below 15 s', async () => {
  const flagged = await one(RSI, { affects: false }).set({ length: 21 });
  assert.equal(flagged.ready, true);
  assert.ok(flagged.ms < 1500, `ms ${flagged.ms}`);
  const silent = await one(RSI, { affects: false, loadingFlag: false }).set({ length: 21 });
  assert.equal(silent.ready, true);
  assert.ok(silent.ms >= 4000 && silent.ms < 4500, `ms ${silent.ms}`);
});

test('S6-B values changing while isLoading stays true still count', async () => {
  const env = one(RSI);
  env.studies[0].isLoading = () => true;
  const r = await env.set({ length: 21 });
  assert.equal(r.ready, true);
  assert.ok(r.ms < 2500, `ms ${r.ms}`);
});

test('S6-B stalled or never recomputed: ready:false after 15 s, live ticks do not count', async () => {
  for (const opts of [{ stalled: true, recompute: null }, { recompute: null }, { recompute: null, tick: true }]) {
    const r = await one(RSI, opts).set({ length: 21 });
    assert.equal(r.ready, false, JSON.stringify(opts));
    assert.ok(r.ms >= 15000 && r.ms < 15500, `ms ${r.ms}`);
    assert.deepEqual(r.previous, { length: 14 });
  }
});

test('no setInputValues on the page -> via:none, nothing applied', async () => {
  const r = await one(RSI, { setter: false }).set({ length: 21 });
  assert.deepEqual(r, { applied: {}, previous: { length: 14 }, ready: false, ms: 0, via: 'none' });
});

test('S6-D only the given study is touched; missing or wrong id lists the studies', async () => {
  const env = makeEnv((clock) => [study(clock, RSI, { id: 'A' }), study(clock, RSI, { id: 'B' })]);
  await env.set({ length: 30 }, 'B');
  assert.equal(env.studies[0].calls.length, 0);
  assert.equal(env.studies[0].values.get('length'), 14);
  assert.equal(env.studies[1].calls.length, 1);
  for (const study_id of [undefined, '', 'C']) {
    await assert.rejects(env.run('set_study_inputs', { study_id, values: { length: 5 } }), /A（.*B（/s, String(study_id));
  }
  assert.equal(env.studies[0].calls.length + env.studies[1].calls.length, 1);
});

test('S6-C only Pine mode has set_study_inputs and the monitor blocks it', () => {
  assert.ok(T.PINE_TOOLS.some((t) => t.name === 'set_study_inputs'));
  assert.ok(!T.COPILOT_TOOLS.some((t) => t.name === 'set_study_inputs'));
  assert.match(MONITOR, /const BLOCKED_TOOLS = new Set\(\[[^\]]*'set_study_inputs'[^\]]*\]\)/);
});

test('a throw after the values changed restores them and names the originals', async () => {
  const env = one(RSI);
  const real = env.studies[0].setInputValues;
  let n = 0;
  env.studies[0].setInputValues = (v) => { real(v); if (++n === 1) throw new Error('boom'); };
  await assert.rejects(env.set({ length: 21 }), /boom.*仍是原值.*"length":14/);
  assert.equal(env.studies[0].values.get('length'), 14);
});
