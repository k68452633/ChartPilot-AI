// 指標歷史／參數讀取、策略成交、截圖：page-bridge.js 在 vm 沙箱裡對假 TradingViewApi 執行。
// 假指標的欄位版型取自 fixtures/tv-probes.json；資料列是依實機看過的格式 [秒, plot0, ...] 造的，不是實機數值。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const T = await import('../../src/lib/tools.js');
const PB = readFileSync(new URL('../../src/content/page-bridge.js', import.meta.url), 'utf8');
const SP = readFileSync(new URL('../../src/sidepanel/sidepanel.js', import.meta.url), 'utf8');
const FX = JSON.parse(readFileSync(new URL('./fixtures/tv-probes.json', import.meta.url), 'utf8'));
const [RSI, MACD] = FX.PR1;
const LAST_TIME = RSI.mainLastTime;
const timeAt = (i) => LAST_TIME - (299 - i) * 3600;

function study(fx, { id = fx.study.id, name = fx.study.name, plots = fx.plots, styles = fx.styles, row, stalled = false } = {}) {
  const make = row || ((i) => [timeAt(i), ...plots.map((_, k) => 48.580272507570136 + i / 10 + k)]);
  return {
    id,
    name,
    getInputValues: () => fx.getInputValues.map((v) => ({ ...v })),
    isLoading: () => stalled,
    _study: {
      metaInfo: () => ({ inputs: fx.inputsMeta, plots, styles }),
      data: () => ({
        firstIndex: () => (stalled ? null : 0),
        lastIndex: () => (stalled ? null : 299),
        valueAt: (i) => (stalled || i < 0 || i > 299 ? null : make(i)),
      }),
    },
  };
}

function makeEnv({ studies = [], api = {}, strategySource = null, canvas = null } = {}) {
  const clock = { t: 1_000_000 };
  const chart = {
    getAllStudies: () => studies.map((s) => ({ id: s.id, name: s.name })),
    getStudyById: (id) => {
      const s = studies.find((x) => x.id === id);
      if (!s) throw new Error('no study ' + id);
      return s;
    },
  };
  const drawn = [];
  const scaled = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn, ms) => setImmediate(() => { clock.t += ms || 0; fn(); }),
    clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    Date: class extends Date { static now() { return clock.t; } },
    document: {
      currentScript: { dataset: {} }, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
      createElement: () => {
        const c = { width: 0, height: 0, getContext: () => ({ drawImage: (...a) => drawn.push(a.slice(1)) }), toDataURL: () => `data:image/jpeg;base64,SCALED${c.width}x${c.height}` };
        scaled.push(c);
        return c;
      },
    },
    navigator: {}, location: { href: 'https://www.tradingview.com/chart/' },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext('var window = globalThis;', ctx);
  const win = vm.runInContext('globalThis', ctx);
  win.TradingViewApi = {
    activeChart: () => chart,
    _chartWidgetCollection: { activeChartWidget: { _value: { model: () => ({ model: () => ({ activeStrategySource: () => ({ value: () => strategySource }) }) }) } } },
    ...(canvas ? { takeClientScreenshot: async () => canvas } : {}),
    ...api,
  };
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
  }).then((m) => { if (m.error) throw new Error(m.error); return JSON.parse(JSON.stringify(m.result)); }); // 轉回本 realm 才能 deepEqual
  return { run, clock, drawn, scaled };
}

test('S2-B rows match plots by position; NaN/missing -> null; titles from styles; colour and shape plots left out', async () => {
  const plots = [
    { id: 'plot_0', type: 'line' },
    { id: 'plot_1', type: 'colorer' },
    { id: 'plot_2', type: 'line' },
    { id: 'plot_3', type: 'shapes' },
    { id: 'plot_4', type: 'bg_colorer' },
    { id: 'plot_5', type: 'line' },
  ];
  const styles = { plot_0: { title: 'Fast' }, plot_2: { title: 'Slow' }, plot_1: { title: 'c' } };
  // 最後一列短一格（plot_5 缺值）
  const row = (i) => (i === 299 ? [timeAt(i), NaN, 7, 3.25, 1, 2] : [timeAt(i), 1.5, 7, 2.5, 1, 2, 9]);
  const env = makeEnv({ studies: [study(RSI, { plots, styles, row })] });
  const r = await env.run('get_study_history', { count: 2 });
  assert.deepEqual(r.studies[0].plots, [{ id: 'plot_0', title: 'Fast' }, { id: 'plot_2', title: 'Slow' }, { id: 'plot_5', title: 'plot_5' }]);
  assert.deepEqual(r.studies[0].rows, [[timeAt(298), 1.5, 2.5, 9], [timeAt(299), null, 3.25, null]]);
  assert.deepEqual(r.studies[0].inputs, [{ id: 'length', name: 'Length', value: 14 }, { id: 'source', name: 'Source', value: 'close' }]);
  assert.equal(r.truncated, false);
});

test('S2-B fixture studies: RSI and MACD titles, default 100 rows, plots filter', async () => {
  const env = makeEnv({ studies: [study(RSI), study(MACD)] });
  const one = await env.run('get_study_history', { study_id: RSI.study.id });
  assert.equal(one.studies.length, 1);
  assert.deepEqual(one.studies[0].plots, [{ id: 'RelativeStrengthIndex', title: 'RSI' }]);
  assert.equal(one.studies[0].rows.length, 100);
  assert.deepEqual(one.studies[0].rows.at(-1), [LAST_TIME, 78.480273]);
  const sig = await env.run('get_study_history', { study_id: MACD.study.id, plots: ['Signal'], count: 3 });
  assert.deepEqual(sig.studies[0].plots, [{ id: 'signal', title: 'Signal' }]);
  assert.equal(sig.studies[0].rows[0].length, 2);
  await assert.rejects(env.run('get_study_history', { plots: ['nope'] }), /RSI、Histogram、MACD、Signal/);
  await assert.rejects(env.run('get_study_history', { study_id: 'zzz' }), /zzz.*ISNWlV.*WNTUfN/s);
});

test('S2-C 5 studies x 500 bars stays <= 6000 chars by dropping the oldest rows', async () => {
  const studies = [1, 2, 3, 4, 5].map((n) => study(MACD, { id: 'S' + n }));
  const env = makeEnv({ studies });
  const r = await env.run('get_study_history', { count: 500 });
  const len = JSON.stringify(r).length;
  assert.ok(len <= 6000 && len > 5000, `length ${len}`);
  assert.equal(r.truncated, true);
  assert.equal(r.studies.length, 5);
  for (const s of r.studies) {
    assert.equal(s.truncated, true);
    assert.ok(s.rows.length > 3);
    assert.equal(s.rows.at(-1)[0], LAST_TIME);
    assert.equal(s.rows[0][0], timeAt(300 - s.rows.length));
  }
  const full = await env.run('get_study_history', { count: 500, max_chars: 1e6 });
  assert.equal(full.studies[0].rows.length, 300);
});

test('S2-C the model cannot raise the cap: the executor drops max_chars', async () => {
  const seen = [];
  const exec = T.createTurnToolExecutor({ execOnChart: async (tool, params) => { seen.push([tool, params]); return { status: 'ok', result: {} }; } });
  await exec('get_study_history', { study_id: 'a', count: 500, max_chars: 1e9 });
  assert.deepEqual(Object.keys(seen[0][1]).sort(), ['count', 'plots', 'study_id']);
});

test('stalled / still-loading study gives a clear error and does not hang', async () => {
  const env = makeEnv({ studies: [study(RSI, { stalled: true })] });
  const t0 = env.clock.t;
  await assert.rejects(env.run('get_study_history'), /載入中/);
  assert.ok(env.clock.t - t0 <= 6000);
  const mixed = makeEnv({ studies: [study(RSI, { stalled: true }), study(MACD)] });
  const r = await mixed.run('get_study_history', { count: 2 });
  assert.match(r.studies[0].error, /載入中/);
  assert.equal(r.studies[1].rows.length, 2);
});

test('get_study_inputs lists user inputs only and needs a right id', async () => {
  const fx = { ...MACD, inputsMeta: [...MACD.inputsMeta, { id: 'text', type: 'text', isHidden: true }, { id: 'pineId', type: 'text' }] };
  const env = makeEnv({ studies: [study(fx)] });
  const r = await env.run('get_study_inputs', { study_id: MACD.study.id });
  assert.equal(r.study_id, MACD.study.id);
  assert.deepEqual(r.inputs.map((i) => i.id), MACD.inputsMeta.map((i) => i.id));
  assert.deepEqual(r.inputs[0], { id: 'fast length', name: 'Fast length', type: 'integer', value: 12, defval: 12, min: 1, max: 2000 });
  await assert.rejects(env.run('get_study_inputs', {}), /study_id.*WNTUfN（MACD）/s);
  await assert.rejects(env.run('get_study_inputs', { study_id: 'x' }), /WNTUfN/);
});

const TRADE = (i) => ({ e: { c: 'L', tm: (LAST_TIME - 7200 + i) * 1000, tp: i % 2 ? 'se' : 'le', p: 100 + i }, x: { c: 'x', tm: (LAST_TIME - 3600 + i) * 1000, p: 110 + i }, q: 2, tp: { v: 20, p: 0.1 } });
const source = (rep) => ({ reportData: () => rep, metaInfo: () => ({ shortDescription: 'S1' }) });

test('get_strategy_trades: normalized trades, newest `count`', async () => {
  const env = makeEnv({ strategySource: source({ currency: 'USD', trades: [0, 1, 2].map(TRADE) }) });
  const r = await env.run('get_strategy_trades', { count: 2 });
  assert.deepEqual([r.strategy, r.currency, r.shape, r.total, r.count, r.truncated], ['S1', 'USD', 'known', 3, 2, true]);
  assert.deepEqual(r.trades[0], { side: 'short', entry_time: LAST_TIME - 7199, entry_price: 101, exit_time: LAST_TIME - 3599, exit_price: 111, qty: 2, profit: 20, profit_pct: 0.1 });
});

test('get_strategy_trades: unknown shape reports key names; no strategy is an error; a hung api falls back', async () => {
  const env = makeEnv({ strategySource: source({ trades: [{ foo: 1, bar: { baz: 2 } }] }) });
  const r = await env.run('get_strategy_trades');
  assert.equal(r.shape, 'unknown');
  assert.deepEqual(r.trade_keys, ['foo', 'bar.baz']);
  assert.deepEqual(r.trades, []);
  await assert.rejects(makeEnv().run('get_strategy_trades'), /沒有掛載策略/);
  const hung = makeEnv({ api: { backtestingStrategyApi: () => new Promise(() => {}) }, strategySource: source({ trades: [TRADE(0)] }) });
  assert.equal((await hung.run('get_strategy_trades')).shape, 'known');
});

test('take_screenshot: unchanged without max_edge; max_edge scales down only', async () => {
  const canvas = { width: 2392, height: 1820, toDataURL: () => 'data:image/jpeg;base64,FULL' };
  const env = makeEnv({ canvas });
  assert.deepEqual(await env.run('take_screenshot'), { image: 'data:image/jpeg;base64,FULL', width: 2392, height: 1820 });
  assert.deepEqual(await env.run('take_screenshot', { max_edge: 1280 }), { image: 'data:image/jpeg;base64,SCALED1280x974', width: 1280, height: 974 });
  assert.deepEqual(JSON.parse(JSON.stringify(env.drawn)), [[0, 0, 1280, 974]]);
  assert.equal((await env.run('take_screenshot', { max_edge: 4000 })).width, 2392);
  assert.equal(env.scaled.length, 1);
});

// 真的 sidepanel.js execOnChart + 真的 executor + 真的 page-bridge
function realExecOnChart(sendMessage) {
  const start = SP.indexOf('async function execOnChart(');
  const end = SP.indexOf('\n}\n', start) + 3;
  return new Function('chrome', `${SP.slice(start, end)}\nreturn execOnChart;`)({ runtime: { sendMessage } });
}

test('S2-E get_chart_screenshot through the real execOnChart: image is returned beside a base64-free result', async () => {
  const env = makeEnv({ canvas: { width: 1196, height: 910, toDataURL: () => 'data:image/jpeg;base64,AAAA' } });
  const calls = [];
  const execOnChart = realExecOnChart(async (m) => {
    calls.push([m.tool, m.params]);
    return { ok: true, status: 'ok', result: await env.run(m.tool, m.params) };
  });
  const out = await T.createTurnToolExecutor({ execOnChart })('get_chart_screenshot');
  assert.deepEqual(calls, [['take_screenshot', { max_edge: 1280 }]]);
  assert.deepEqual(out, { status: 'ok', result: { ok: true, width: 1196, height: 910 }, image: 'data:image/jpeg;base64,AAAA' });
  assert.ok(!JSON.stringify(out.result).includes('base64'));
});

test('S2-E2 the real execOnChart also keeps a top-level image; S2-E a failure is a normal error', async () => {
  const top = realExecOnChart(async () => ({ ok: true, status: 'ok', result: {}, image: 'data:x' }));
  assert.equal((await top('take_screenshot')).image, 'data:x');
  const bad = realExecOnChart(async () => ({ ok: false, status: 'error', result: { error: '截圖失敗' } }));
  const out = await T.createTurnToolExecutor({ execOnChart: bad })('get_chart_screenshot');
  assert.deepEqual(out, { status: 'error', result: { error: '截圖失敗' } });
});

test('S2-D tool lists and labels', () => {
  const names = (l) => l.map((t) => t.name);
  for (const n of ['get_study_history', 'get_chart_screenshot']) {
    assert.ok(names(T.COPILOT_TOOLS).includes(n), n);
    assert.ok(names(T.PINE_TOOLS).includes(n), n);
  }
  for (const n of ['get_study_inputs', 'get_strategy_trades', 'set_study_inputs']) {
    assert.ok(names(T.PINE_TOOLS).includes(n), n);
    assert.ok(!names(T.COPILOT_TOOLS).includes(n), n);
  }
  for (const n of ['get_study_history', 'get_chart_screenshot', 'get_study_inputs', 'get_strategy_trades', 'set_study_inputs']) {
    assert.ok(T.TOOL_LABELS_ZH[n], n);
  }
  for (const l of [T.COPILOT_TOOLS, T.PINE_TOOLS]) assert.equal(new Set(names(l)).size, l.length);
  assert.ok(!names([...T.COPILOT_TOOLS, ...T.PINE_TOOLS]).includes('take_screenshot'));
});

test('S2-F get_all_study_values output is as before (NaN still dropped)', async () => {
  const env = makeEnv({ studies: [study(MACD, { row: (i) => [timeAt(i), NaN, 1.234567, 2] })] });
  assert.deepEqual(await env.run('get_all_study_values'), { studies: [{ id: 'WNTUfN', name: 'MACD', values: [1.2346, 2] }], count: 1 });
});

test('S2 get_strategy_trades: the AI gets the newest trades within 6000 characters', async () => {
  const { createTurnToolExecutor } = await import('../../src/lib/tools.js');
  const all = Array.from({ length: 200 }, (_, i) => ({ side: 'long', entry_time: 1798275600 + i, entry_price: 100.5, exit_time: 1798275700 + i, exit_price: 101.5, qty: 1, profit: 1, profit_pct: 0.01 }));
  const page = (trades) => async () => ({ status: 'ok', result: { strategy: 'S', shape: 'known', total: trades.length, count: trades.length, truncated: false, trades } });
  const big = await createTurnToolExecutor({ execOnChart: page(all) })('get_strategy_trades', {});
  assert.ok(JSON.stringify(big.result).length <= 6000);
  assert.equal(big.result.truncated, true);
  assert.equal(big.result.total, 200);
  assert.equal(big.result.count, big.result.trades.length);
  assert.deepEqual(big.result.trades.at(-1), all.at(-1));
  assert.ok(big.result.count > 20);
  const small = await createTurnToolExecutor({ execOnChart: page(all.slice(0, 3)) })('get_strategy_trades', {});
  assert.equal(small.result.trades.length, 3);
  assert.equal(small.result.truncated, false);
});

test('paper sync reads no bars while the chart is loading; symbol and interval come with the bars', async () => {
  // 實測：換商品後約 0.2 秒，symbol() 已是新商品，K 線仍是舊的，isLoading() 為 true
  const make = (loadingReads) => {
    let left = loadingReads;
    const price = () => (left > 0 ? 49055 : 1567);
    const env = makeEnv({
      api: {
        activeChart: () => ({ symbol: () => 'BINANCE:ETHUSDT', resolution: () => '60' }),
        _chartWidgetCollection: { activeChartWidget: { _value: { model: () => ({ mainSeries: () => ({
          isLoading: () => left > 0 && left-- > 0,
          bars: () => ({ firstIndex: () => 0, lastIndex: () => 1, valueAt: (i) => [1798275600 + i * 3600, price(), price(), price(), price(), 1] }),
        }) }) } } },
      },
    });
    return env;
  };
  const r = await make(3).run('get_ohlcv_bars', { count: 2, for_sync: true });
  assert.deepEqual([r.symbol, r.interval, r.bars.map((b) => b.close)], ['BINANCE:ETHUSDT', '60', [1567, 1567]]);
  await assert.rejects(make(Infinity).run('get_ohlcv_bars', { count: 2, for_sync: true }), /仍在載入/);
});

test('a plot drawn with an offset keeps its value on the calculation bar and reports the offset', async () => {
  const s = study(RSI);
  s._study.offset = () => -5;
  const r = await makeEnv({ studies: [s] }).run('get_study_history', { count: 2 });
  assert.equal(r.studies[0].plots[0].offset, -5);
  assert.equal(r.studies[0].rows.at(-1)[0], timeAt(299));
});

test('get_strategy_trades: the newest trade still open does not hide the rest; only open trades are labelled', async () => {
  const closed = { e: { tm: 1798275600000, p: 100 }, x: { tm: 1798279200000, p: 110 } };
  const open = { e: { tm: 1798282800000, p: 105 } };
  const env = (trades) => makeEnv({ api: { backtestingStrategyApi: async () => ({ activeStrategyReportData: { value: () => ({ trades }) } }) } });
  const one = await env([closed, open]).run('get_strategy_trades', { count: 1 });
  assert.deepEqual([one.shape, one.total, one.trades.length, one.trades[0].exit_time], ['known', 2, 1, null]);
  const only = await env([open]).run('get_strategy_trades', {});
  assert.deepEqual([only.shape, only.trades.length], ['open_only', 1]);
});
