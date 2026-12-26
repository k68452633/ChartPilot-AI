// "存到 TV 雲端" must never lose drawings. Run: node --test tests/ext/tv-cloud-save.test.mjs
// page-bridge.js runs in a vm sandbox against a minimal fake TradingView chart (15m, partial history loaded).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const PB = readFileSync(new URL('../../src/content/page-bridge.js', import.meta.url), 'utf8');
const SP = readFileSync(new URL('../../src/sidepanel/sidepanel.js', import.meta.url), 'utf8');

const SPEED = 20; // timers run 20x faster
const SEC = 900;
const T0 = 1_699_999_200; // multiple of 900
const N = 4000;
const ALL = Array.from({ length: N }, (_, i) => ({ t: T0 + i * SEC, o: 100, h: 101, l: 99, c: 100 }));
const LAST = ALL[N - 1].t;

function makeEnv() {
  const ctl = { cur: '15', loadedStart: N - 400, shapes: [], fail: null };
  const loaded = () => ALL.slice(ctl.loadedStart);
  const bars = () => {
    const a = loaded();
    return { firstIndex: () => 0, lastIndex: () => a.length - 1, size: () => a.length,
      valueAt: (i) => (a[i] ? [a[i].t, a[i].o, a[i].h, a[i].l, a[i].c, 1] : null) };
  };
  const widget = {
    setResolution(r) { ctl.cur = String(r); },
    getResolution: () => ctl.cur,
    model: () => ({ mainSeries: () => ({ bars, symbolInfo: () => ({ pricescale: 1, minmov: 1 }) }) }),
  };
  const bindTime = (t) => {
    const a = loaded();
    if (t < a[0].t) return a[0].t; // TradingView squeezes points outside loaded history onto the first bar
    if (t > a[a.length - 1].t) return t;
    return a[Math.floor((t - a[0].t) / SEC)].t;
  };
  let seq = 0;
  const mk = (pts, o) => {
    const id = 'id' + (++seq);
    const storedT = pts.map((p) => bindTime(Number(p.time)));
    ctl.shapes.push({ id, opts: o, storedT, prices: pts.map((p) => p.price) });
    return id;
  };
  const maybeFail = (o) => {
    if (ctl.fail && o.disableSave === false && ctl.fail.shape === o.shape) {
      return ctl.fail.mode === 'throw' ? Promise.reject(new Error('TV refused')) : Promise.resolve(null);
    }
    return null;
  };
  const chart = {
    symbol: () => 'TAIFEX:TMF1!', resolution: () => ctl.cur,
    getVisibleRange: () => ({ from: loaded()[0].t, to: LAST }),
    setVisibleRange(r) {
      const idx = Math.max(0, Math.floor((r.from - T0) / SEC));
      setTimeout(() => { if (idx < ctl.loadedStart) ctl.loadedStart = idx; }, 5);
      return Promise.resolve();
    },
    createShape(pt, o) { return maybeFail(o) || Promise.resolve(mk([pt], o)); },
    createMultipointShape(pts, o) { return maybeFail(o) || Promise.resolve(mk(pts, o)); },
    getShapeById(id) {
      const rec = ctl.shapes.find((s) => s.id === id);
      if (!rec) throw new Error('no such shape ' + id);
      return { setProperties() {}, getProperties: () => ({}), getPoints: () => rec.storedT.map((time, i) => ({ time, price: rec.prices[i] })) };
    },
    removeEntity(id) { const r = ctl.shapes.find((s) => s.id === id); if (r) r.removed = true; },
    getAllShapes: () => ctl.shapes.filter((s) => !s.removed).map((s) => ({ id: s.id, name: s.opts.shape })),
  };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn, ms, ...a) => setTimeout(fn, Math.ceil((ms || 0) / SPEED), ...a),
    clearTimeout, setInterval: () => 0, clearInterval() {},
    Promise, JSON, Math, Number, String, Object, Array, Map, Set, Error, Float64Array, Date,
    document: { currentScript: { dataset: {} }, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    navigator: {}, location: { href: 'https://www.tradingview.com/chart/' },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext('var window = globalThis;', ctx);
  const win = vm.runInContext('globalThis', ctx);
  win.TradingViewApi = { activeChart: () => chart, _chartWidgetCollection: { activeChartWidget: { _value: widget } } };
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
  }).then((m) => { if (m.error) throw new Error(m.error); return m.result; });
  const live = () => ctl.shapes.filter((s) => !s.removed);
  return { ctl, run, live };
}

const OLD = ALL[1000].t; // far older than the 400 loaded bars
async function drawThree(e) {
  await e.run('create_shape', { shape: 'text', text: 'W1', point: { time: ALL[N - 50].t, price: 100 } });
  await e.run('create_multipoint_shape', { shape: 'trend_line', points: [{ time: OLD, price: 99 }, { time: LAST, price: 101 }] });
  await e.run('create_multipoint_shape', { shape: 'path', text: 'proj', points: [{ time: ALL[N - 30].t, price: 100 }, { time: LAST + 86400 * 14, price: 102 }] });
}

test('C1: create_multipoint_shape throws a zh-TW error when TradingView returns no id', async () => {
  const e = makeEnv();
  e.ctl.fail = { shape: 'trend_line', mode: 'null' };
  await assert.rejects(
    e.run('create_multipoint_shape', { shape: 'trend_line', disableSave: false, points: [{ time: ALL[N - 9].t, price: 1 }, { time: LAST, price: 2 }] }),
    /TradingView 無法建立圖形 "trend_line"/
  );
  assert.equal((await e.run('get_ai_drawings')).count, 0);
});

for (const mode of ['null', 'throw']) {
  test(`C2/C3: a failed shape (${mode}) stays on the chart and tracked; the others are saved`, async () => {
    const e = makeEnv();
    await drawThree(e);
    assert.equal(e.live().length, 3);
    e.ctl.fail = { shape: 'path', mode };
    const r = await e.run('save_ai_drawings_to_tv_cloud');
    assert.equal(r.savedCount, 2);
    assert.equal(r.failedCount, 1);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0].index, 2);
    assert.equal(r.errors[0].shape, 'path');
    assert.ok(r.errors[0].error);
    const live = e.live();
    assert.equal(live.length, 3, 'two saved copies + the kept temp path');
    const path = live.filter((s) => s.opts.shape === 'path');
    assert.equal(path.length, 1);
    assert.notEqual(path[0].opts.disableSave, false, 'kept path is still the temp one');
    const ai = await e.run('get_ai_drawings');
    assert.equal(ai.count, 1);
    assert.equal(ai.specs[0].payload.shape, 'path');
    // a second save retries the kept one
    e.ctl.fail = null;
    const r2 = await e.run('save_ai_drawings_to_tv_cloud');
    assert.equal(r2.savedCount, 1);
    assert.equal(r2.failedCount, 0);
    assert.equal((await e.run('get_ai_drawings')).count, 0);
    assert.equal(e.live().length, 3);
    assert.ok(e.live().every((s) => s.opts.disableSave === false));
  });
}

test('C5: on 15m, old anchors are drawn and saved at the same bar (history loaded before drawing)', async () => {
  const e = makeEnv();
  await drawThree(e);
  const tl = e.live().find((s) => s.opts.shape === 'trend_line');
  assert.equal(tl.storedT[0], OLD, 'old point not squeezed onto the first loaded bar');
  const sig = (s) => `${s.opts.shape}|${s.storedT.join(',')}|${s.prices.join(',')}|${s.opts.text || ''}`;
  const before = e.live().map(sig).sort();
  const r = await e.run('save_ai_drawings_to_tv_cloud');
  assert.equal(r.savedCount, 3);
  assert.equal(r.failedCount, 0);
  const after = e.live();
  assert.ok(after.every((s) => s.opts.disableSave === false));
  assert.deepEqual(after.map(sig).sort(), before, 'no shape moved');
});

test('C6: create_multipoint_shape text is recorded and replayed', async () => {
  const e = makeEnv();
  await drawThree(e);
  const ai = await e.run('get_ai_drawings');
  const spec = ai.specs.find((s) => s.payload.shape === 'path');
  assert.equal(spec.payload.text, 'proj');
  await e.run('save_ai_drawings_to_tv_cloud');
  const saved = e.live().find((s) => s.opts.shape === 'path');
  assert.equal(saved.opts.disableSave, false);
  assert.equal(saved.opts.text, 'proj');
});

// C4: run the real handleSaveToTvCloud source with stubbed sidepanel helpers
function sidepanelSave(result) {
  const start = SP.indexOf('async function handleSaveToTvCloud()');
  const end = SP.indexOf('\nasync function ', start + 10);
  assert.ok(start >= 0 && end > start);
  const toasts = [];
  const fn = new Function('runDrawAction', 'execOnChart', 'showDrawToast', 'el',
    `${SP.slice(start, end)}\nreturn handleSaveToTvCloud;`)(
    async (_btn, f) => f(),
    async () => ({ status: 'ok', result }),
    (msg, kind) => toasts.push({ msg, kind }),
    { saveTvBtn: {} });
  return fn().then(() => toasts);
}

test('C4: sidepanel shows a warning when some shapes failed, success otherwise', async () => {
  const warn = await sidepanelSave({ savedCount: 84, failedCount: 41, cloudSaved: true, note: 'ok',
    errors: [{ index: 40, shape: 'polyline', error: 'TV refused' }] });
  assert.equal(warn.length, 1);
  assert.equal(warn[0].kind, 'warn');
  assert.match(warn[0].msg, /1 個圖形未能存入雲端（仍保留為暫存）/);
  assert.match(warn[0].msg, /TV refused/);
  const ok = await sidepanelSave({ savedCount: 3, failedCount: 0, cloudSaved: true, note: '已儲存', errors: [] });
  assert.deepEqual(ok, [{ msg: '✓ 已儲存', kind: 'ok' }]);
});
