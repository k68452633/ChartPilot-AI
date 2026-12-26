// Pine 自動調參：執行器、AI 工具 tune_inputs、面板。圖表、儲存與時鐘全是假的（不等真實時間）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  TUNE_BACKUP_KEY,
  createTuneRunner,
  isTuneRunning,
  restoreTuneBackup,
  runTuneTool,
} from '../../src/lib/tune/runner.js';
import { PINE_TOOLS, createTurnToolExecutor } from '../../src/lib/tools.js';
import { mountTunePanel } from '../../src/sidepanel/tune-panel.js';

// ───────────────────────── 假圖表 ─────────────────────────

const PINE = `//@version=6
strategy("My Strat", overlay=true)
len = input.int(20, "Length", minval=5, maxval=50, step=5)
plot(ta.sma(close, len))
`;

const LEN = { id: 'len', name: 'Length', type: 'integer', defval: 20, min: 5, max: 50, step: 5 };

/** 勝率：len 越接近 35 越高（兩段一致） */
const honest = (v) => Math.max(0, 1 - Math.abs(v.len - 35) / 30);

/** 40 筆交易，樣本內外各 20 筆（切割時間 3800）；quality(values, isOos) 決定每 10 筆中贏幾筆 */
function tradesFor(values, quality) {
  return Array.from({ length: 40 }, (_, i) => {
    const oos = i >= 20;
    const wins = Math.round(3 + 6 * quality(values, oos));
    const profit = i % 10 < wins ? 100 : -100;
    const time = oos ? 3900 + (i - 20) * 50 : 1000 + i * 100;
    return { side: 'long', entry_time: time, exit_time: time + 20, profit };
  });
}

function fakeChart({ quality = honest, via = 'api', setCost = 100, inputs = [LEN] } = {}) {
  const clock = { t: 0 };
  const log = [];
  const store = new Map();
  const state = {
    symbol: 'BINANCE:BTCUSDT',
    interval: '60',
    studies: [{ id: 'st1', name: 'My Strat' }],
    values: Object.fromEntries(inputs.map((i) => [i.id, i.defval])),
    editor: PINE,
    compiled: PINE,
  };
  const original = { ...state.values };
  const chart = { clock, log, store, state, original, sets: 0, hook: null };

  const storage = {
    get: async (k) => (store.has(k) ? { [k]: structuredClone(store.get(k)) } : {}),
    set: async (o) => {
      for (const [k, v] of Object.entries(o)) {
        log.push(['storage.set', k]);
        store.set(k, structuredClone(v));
      }
    },
    remove: async (k) => {
      log.push(['storage.remove', k]);
      store.delete(k);
    },
  };

  const ok = (result) => ({ status: 'ok', result });
  const fail = (error) => ({ status: 'error', result: { error } });

  const page = {
    get_symbol_interval: () => ok({ symbol: state.symbol, interval: state.interval }),
    get_studies: () => ok({ studies: state.studies.map((s) => ({ ...s })) }),
    get_study_inputs: (p) => ok({
      study_id: p.study_id,
      name: state.studies.find((s) => s.id === p.study_id)?.name,
      inputs: inputs.map((i) => ({ ...i, value: state.values[i.id] })),
    }),
    set_study_inputs: (p) => {
      chart.sets++;
      clock.t += setCost;
      const previous = Object.fromEntries(Object.keys(p.values).map((k) => [k, state.values[k]]));
      const changed = Object.entries(p.values).some(([k, v]) => state.values[k] !== v);
      if (via === 'none') return ok({ applied: changed ? {} : { ...p.values }, previous, ready: !changed, via });
      Object.assign(state.values, p.values);
      return ok({ applied: { ...p.values }, previous, ready: true, changed: changed || undefined, ms: setCost, via });
    },
    get_strategy_trades: () => {
      const trades = tradesFor(state.values, quality);
      return ok({ strategy: 'My Strat', shape: 'known', total: trades.length, count: trades.length, truncated: false, trades });
    },
    get_ohlcv_bars: () => ok({ bars: [{ time: 4900 }, { time: 5000 }] }),
    pine_read_script: () => ok({ code: state.editor, lines: state.editor.split('\n').length }),
    pine_check: () => ok({ success: true }),
    pine_set_script: (p) => {
      state.editor = p.code;
      return ok(true);
    },
    pine_add_to_chart: () => {
      state.compiled = state.editor;
      const m = /input\.int\((\d+), "Length"/.exec(state.compiled);
      state.values.len = Number(m[1]);
      return ok({ clicked: true });
    },
  };

  chart.page = page;
  chart.ok = ok;
  chart.fail = fail;
  chart.execOnChart = async (name, params = {}) => {
    log.push([name, structuredClone(params)]);
    const forced = await chart.hook?.(name, params, chart);
    if (forced) return forced;
    return page[name] ? page[name](params) : fail(`unknown ${name}`);
  };
  chart.deps = {
    execOnChart: chart.execOnChart,
    storage,
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
  };
  chart.backup = () => store.get(TUNE_BACKUP_KEY);
  chart.count = (name) => log.filter((l) => l[0] === name).length;
  return chart;
}

const run = (chart, opts = {}) => createTuneRunner(chart.deps).run({ studyId: 'st1', maxTrials: 12, ...opts });

function assertRestored(chart, res) {
  assert.equal(res.restored, true, res.restoreError);
  assert.deepEqual(chart.state.values, chart.original);
  assert.equal(chart.backup(), undefined, 'backup deleted');
  const lastSet = chart.log.map((l) => l[0]).lastIndexOf('set_study_inputs');
  assert.ok(chart.log.slice(lastSet + 1).some((l) => l[0] === 'get_study_inputs'), 're-read after restore');
}

// ───────────────────────── S11-A ─────────────────────────

test('S11-A 12-trial run finds the known best and reports IS and OOS', async () => {
  const chart = fakeChart();
  const res = await run(chart);
  assert.equal(res.ok, true, res.error);
  assert.ok(res.trials.length <= 12);
  assert.equal(res.best.values.len, 35);
  assert.equal(res.recommend, true, res.reason);
  for (const rec of [res.baseline, res.best]) {
    for (const seg of [rec.is, rec.oos]) {
      assert.equal(typeof seg.score, 'number');
      assert.equal(typeof seg.n, 'number');
      for (const k of ['pf', 'net', 'dd']) assert.ok(k in seg);
    }
  }
  assert.equal(res.best.is.n, 20);
  assert.equal(res.best.oos.n, 20);
  assert.ok(res.notes.some((n) => n.includes('中位數')), 'fallback normalizer is disclosed');
  assertRestored(chart, res);
});

// ───────────────────────── S11-B ─────────────────────────

test('S11-B backup is written before the first set; a mid-run error restores and deletes it', async () => {
  const chart = fakeChart();
  let seenBackup = null;
  chart.hook = (name, params, c) => {
    if (name !== 'set_study_inputs') return null;
    if (c.sets === 0) seenBackup = c.backup();
    if (c.sets === 2) {
      c.sets++;
      c.state.values.len = 45; // 套用到一半才失敗
      return c.fail('boom');
    }
    return null;
  };
  const res = await run(chart);
  const names = chart.log.map((l) => l[0]);
  assert.ok(names.indexOf('storage.set') < names.indexOf('set_study_inputs'));
  assert.deepEqual(seenBackup.inputs, { len: 20 });
  assert.equal(seenBackup.studyId, 'st1');
  assert.equal(seenBackup.symbol, 'BINANCE:BTCUSDT');
  assert.equal(res.errorCount, 1);
  assert.ok(res.trials.some((t) => t.error === 'boom'));
  assertRestored(chart, res);
});

test('S11-B an unexpected exception from the page mid-run still restores', async () => {
  const chart = fakeChart();
  chart.hook = (name, params, c) => {
    if (name === 'get_strategy_trades' && c.sets >= 2) throw new Error('crash');
    return null;
  };
  const res = await run(chart);
  assert.equal(res.stopReason, 'errors');
  assertRestored(chart, res);
});

// ───────────────────────── S11-C ─────────────────────────

test('S11-C trial budget stops and restores', async () => {
  const chart = fakeChart();
  const res = await run(chart, { maxTrials: 3 });
  assert.equal(res.stopReason, 'trials');
  assert.equal(res.trials.length, 3);
  assertRestored(chart, res);
});

test('S11-C time budget stops and restores', async () => {
  const chart = fakeChart({ setCost: 20000 });
  const res = await run(chart, { maxMinutes: 1, maxTrials: 40 });
  assert.equal(res.stopReason, 'time');
  assert.ok(chart.clock.t <= 90000, `elapsed ${chart.clock.t}`);
  assertRestored(chart, res);
});

test('S11-C S11-I Stop takes effect within one trial and restores', async () => {
  const chart = fakeChart();
  const runner = createTuneRunner(chart.deps);
  chart.hook = (name, params, c) => {
    if (name === 'set_study_inputs' && c.sets === 2) runner.stop();
    return null;
  };
  const res = await runner.run({ studyId: 'st1', maxTrials: 12 });
  assert.equal(res.stopReason, 'stopped');
  assert.equal(chart.sets, 4, 'two trials, the stopped one, then only the restore');
  assertRestored(chart, res);
  assert.equal(isTuneRunning(), false);
});

test('S11-C three consecutive trial errors stop and restore', async () => {
  const chart = fakeChart();
  chart.hook = (name, params, c) => {
    if (name === 'set_study_inputs' && params.values.len !== 20) {
      c.sets++;
      return c.fail('nope');
    }
    return null;
  };
  const res = await run(chart);
  assert.equal(res.stopReason, 'errors');
  assert.equal(res.errorCount, 3);
  assertRestored(chart, res);
});

test('S11-C ready:false counts as a trial error', async () => {
  const chart = fakeChart();
  chart.hook = (name, params, c) => {
    if (name !== 'set_study_inputs' || params.values.len === 20) return null;
    const out = c.page.set_study_inputs(params);
    out.result.ready = false;
    return out;
  };
  const res = await run(chart);
  assert.equal(res.stopReason, 'errors');
  assert.equal(res.recommend, false);
  assertRestored(chart, res);
});

for (const [label, mutate, reason] of [
  ['symbol', (s) => (s.symbol = 'NASDAQ:AAPL'), 'chart_changed'],
  ['interval', (s) => (s.interval = '1D'), 'chart_changed'],
  ['study list', (s) => s.studies.push({ id: 'st2', name: 'RSI' }), 'chart_changed'],
]) {
  test(`S11-C ${label} change stops and restores`, async () => {
    const chart = fakeChart();
    chart.hook = (name, params, c) => {
      if (name === 'set_study_inputs' && c.sets === 2) mutate(c.state);
      return null;
    };
    const res = await run(chart);
    assert.equal(res.stopReason, reason);
    assert.equal(res.trials.length, 3, 'the trial during the change is discarded');
    assertRestored(chart, res);
  });
}

test('S11-C S11-H page disconnect: restore fails, the backup is kept and reported; a later restore works', async () => {
  const chart = fakeChart();
  let down = false;
  chart.hook = (name, params, c) => {
    if (name === 'set_study_inputs' && c.sets === 2) {
      c.page.set_study_inputs(params);
      down = true;
    }
    return down ? c.fail('無法連線') : null;
  };
  const res = await run(chart);
  assert.equal(res.stopReason, 'disconnected');
  assert.equal(res.restored, false);
  assert.match(res.restoreError, /備份已保留/);
  assert.deepEqual(chart.backup().inputs, { len: 20 });
  assert.notEqual(chart.state.values.len, 20);

  // 面板重開：新的作業不得覆蓋備份
  down = false;
  chart.hook = null;
  const again = await run(chart);
  assert.equal(again.ok, false);
  assert.equal(again.hasBackup, true);
  assert.deepEqual(chart.backup().inputs, { len: 20 });

  const back = await restoreTuneBackup(chart.deps);
  assert.equal(back.ok, true, back.error);
  assert.equal(chart.state.values.len, 20);
  assert.equal(chart.backup(), undefined);
});

test('S11-H restore that does not take effect keeps the backup', async () => {
  const chart = fakeChart();
  await chart.deps.storage.set({
    [TUNE_BACKUP_KEY]: { runId: 'old', symbol: 'X', interval: '60', studyId: 'st1', studyName: 'My Strat', inputs: { len: 10 } },
  });
  chart.hook = (name, params, c) => (name === 'set_study_inputs' ? c.ok({ applied: {}, previous: {}, ready: true, via: 'api' }) : null);
  const back = await restoreTuneBackup(chart.deps);
  assert.equal(back.ok, false);
  assert.match(back.error, /備份已保留/);
  assert.equal(chart.backup().runId, 'old');
});

test('S11-H restore refuses a different study under the same id', async () => {
  const chart = fakeChart();
  await chart.deps.storage.set({
    [TUNE_BACKUP_KEY]: { runId: 'old', symbol: 'X', interval: '60', studyId: 'st1', studyName: 'Other', inputs: { len: 10 } },
  });
  const back = await restoreTuneBackup(chart.deps);
  assert.equal(back.ok, false);
  assert.equal(chart.count('set_study_inputs'), 0);
  assert.ok(chart.backup());
});

// ───────────────────────── S11-I ─────────────────────────

test('S11-I the button and the AI tool cannot run at the same time', async () => {
  const chart = fakeChart();
  const first = run(chart);
  const second = runTuneTool({ study_id: 'st1' }, chart.deps);
  const third = restoreTuneBackup(chart.deps);
  assert.equal(isTuneRunning(), true);
  const [a, b, c] = await Promise.all([first, second, third]);
  assert.equal(a.ok, true);
  assert.equal(b.status, 'error');
  assert.match(b.result.error, /執行中/);
  assert.equal(c.ok, false);
  assertRestored(chart, a);
});

// ───────────────────────── S11-J ─────────────────────────

test('S11-J an IS-only winner is not recommended and is flagged as overfit', async () => {
  // 樣本內偏好 len 35，樣本外剛好相反
  const quality = (v, oos) => (oos ? 1 - honest(v) : honest(v));
  const chart = fakeChart({ quality });
  const res = await run(chart);
  assert.equal(res.best.values.len, 35);
  assert.equal(res.recommend, false);
  assert.equal(res.overfit, true);
  assert.match(res.reason, /樣本外/);
  assertRestored(chart, res);
});

test('S11-J nothing beats the original -> keep the original', async () => {
  const chart = fakeChart({ quality: (v) => (v.len === 20 ? 1 : 0.2) });
  const res = await run(chart);
  assert.equal(res.recommend, false);
  assert.match(res.reason, /原始設定/);
});

test('unchanged data: re-read once, flag the trial and leave it out of the selection', async () => {
  const chart = fakeChart({ quality: () => 0.5 });
  chart.hook = (name, params, c) => {
    if (name !== 'set_study_inputs') return null;
    const out = c.page.set_study_inputs(params);
    out.result.changed = false;
    return out;
  };
  const res = await run(chart, { maxTrials: 3 });
  assert.equal(res.trials.filter((t) => t.unchanged).length, 2);
  assert.equal(res.recommend, false);
  assert.equal(res.best, null);
  assert.match(res.reason, /沒有變化/);
});

test('unknown trade shape or unknown rule plot: abort before anything is changed', async () => {
  const chart = fakeChart();
  chart.hook = (name, params, c) =>
    name === 'get_strategy_trades' ? c.ok({ strategy: 'My Strat', shape: 'unknown', trade_keys: ['zz'], trades: [] }) : null;
  const res = await run(chart);
  assert.equal(res.ok, false);
  assert.match(res.error, /zz/);
  assert.equal(chart.count('set_study_inputs'), 0);
  assert.equal(chart.backup(), undefined);
});

// ───────────────────────── signals 模式 ─────────────────────

function signalsChart() {
  const chart = fakeChart();
  const bars = Array.from({ length: 301 }, (_, i) => {
    const close = 100 + 10 * Math.sin(i / 6);
    return { time: 1000 + i * 60, open: close, high: close + 2, low: close - 2, close };
  });
  chart.page.get_ohlcv_bars = () => chart.ok({ bars });
  chart.page.get_study_history = () =>
    chart.ok({
      studies: [{
        id: 'st1',
        plots: [{ id: 'p0', title: 'Osc' }],
        rows: bars.map((b, i) => [b.time, Math.sin((i + chart.state.values.len) / 6)]),
      }],
    });
  return chart;
}

const RULE = { rule: { plot: 'Osc', op: 'cross_above', ref: 0, side: 'long' }, stop: { type: 'pct', value: 3 }, target: { type: 'rr', value: 1.5 } };

test('signals mode scores plot rules in R and restores', async () => {
  const chart = signalsChart();
  const res = await run(chart, { ...RULE, maxTrials: 6 });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.unit, 'R');
  assert.equal(res.mode, 'signals');
  assert.ok(res.baseline.is.n > 0 && res.baseline.oos.n > 0);
  assert.ok(res.trials.some((t) => t.index > 1 && !t.unchanged));
  assertRestored(chart, res);
});

test('signals mode: unknown plot aborts before anything is changed', async () => {
  const chart = signalsChart();
  const res = await run(chart, { ...RULE, rule: { ...RULE.rule, plot: 'Nope' } });
  assert.equal(res.ok, false);
  assert.match(res.error, /Osc/);
  assert.equal(chart.count('set_study_inputs'), 0);
});

// ───────────────────────── proposer ─────────────────────────

test('UI proposer is asked once with in-sample data only and its candidates run first', async () => {
  const chart = fakeChart();
  const asked = [];
  const runner = createTuneRunner({
    ...chart.deps,
    proposer: async (req) => {
      asked.push(req);
      return [{ len: 45 }];
    },
  });
  const res = await runner.run({ studyId: 'st1', maxTrials: 5 });
  assert.equal(asked.length, 1);
  assert.deepEqual(Object.keys(asked[0].table[0]).sort(), ['IS', 'values']);
  assert.ok(!/oos/i.test(JSON.stringify({ ...asked[0], signal: null })));
  assert.equal(res.trials[1].values.len, 45);
});

test('a failing or stopped proposer does not break the run', async () => {
  const chart = fakeChart();
  const bad = createTuneRunner({ ...chart.deps, proposer: async () => Promise.reject(new Error('429')) });
  const res = await bad.run({ studyId: 'st1', maxTrials: 4 });
  assert.equal(res.trials.length, 4);
  assert.ok(res.notes.some((n) => n.includes('429')));

  const chart2 = fakeChart();
  let runner = null;
  runner = createTuneRunner({
    ...chart2.deps,
    proposer: () => {
      runner.stop();
      return new Promise(() => {}); // 永遠不回應
    },
  });
  const res2 = await runner.run({ studyId: 'st1', maxTrials: 4 });
  assert.equal(res2.stopReason, 'stopped');
  assertRestored(chart2, res2);
});

// ───────────────────────── S11-D / S11-K ─────────────────────

const tool = (chart, args, signal) =>
  createTurnToolExecutor({ execOnChart: chart.execOnChart, tune: chart.deps, signal })('tune_inputs', args);

test('S11-D tune_inputs is a Pine tool and runs candidates first', async () => {
  const def = PINE_TOOLS.find((t) => t.name === 'tune_inputs');
  assert.ok(def);
  assert.equal(def.parameters.properties.max_trials.maximum, 30);
  const chart = fakeChart();
  const out = await tool(chart, { study_id: 'st1', candidates: [{ len: 50 }, { Length: 5 }], max_trials: 4 });
  assert.equal(out.status, 'ok', out.result.error);
  const sets = chart.log.filter((l) => l[0] === 'set_study_inputs').map((l) => l[1].values.len);
  assert.deepEqual(sets.slice(0, 2), [50, 5]);
});

test('S11-D max_trials <= 30 and <= 3 minutes are enforced whatever the model asks', async () => {
  const wide = [{ ...LEN, min: 1, max: 500, step: 1 }];
  const many = fakeChart({ inputs: wide, quality: (v) => (v.len % 7) / 7 });
  const a = await tool(many, { study_id: 'st1', max_trials: 999, max_minutes: 3, candidates: Array.from({ length: 60 }, (_, i) => ({ len: 100 + i })) });
  assert.equal(a.result.trials, 30);
  assert.deepEqual(many.state.values, many.original);

  const slow = fakeChart({ inputs: wide, setCost: 17000, quality: (v) => (v.len % 7) / 7 });
  const b = await tool(slow, { study_id: 'st1', max_trials: 30, max_minutes: 60 });
  assert.match(b.result.stopped, /時間/);
  assert.ok(slow.clock.t <= 180000, `elapsed ${slow.clock.t}`);
  assert.equal(b.result.chart.settings, 'original');
  assert.deepEqual(slow.state.values, slow.original);
});

test('S11-K without apply the tool leaves the original settings and says so', async () => {
  const chart = fakeChart();
  const out = await tool(chart, { study_id: 'st1' });
  assert.equal(out.result.recommend, 'best');
  assert.equal(out.result.applied, false);
  assert.equal(out.result.chart.settings, 'original');
  assert.deepEqual(out.result.chart.values, { len: 20 });
  assert.deepEqual(chart.state.values, chart.original);
  assert.equal(out.result.best_in_sample.OOS.trades, 20);
  assert.ok(out.result.other_trials_in_sample_only.every((t) => !('OOS' in t)));
  assert.ok(JSON.stringify(out.result).length < 6000);
});

test('S11-K apply:true applies a validated winner and reports it', async () => {
  const chart = fakeChart();
  const out = await tool(chart, { study_id: 'st1', apply: true });
  assert.equal(out.result.applied, true);
  assert.equal(out.result.chart.settings, 'best');
  assert.equal(chart.state.values.len, 35);
  assert.deepEqual(out.result.chart.values, { len: 35 });
  assert.equal(chart.backup(), undefined);
});

test('S11-K apply:true does not apply a winner that fails validation or looks overfit', async () => {
  const fails = fakeChart({ quality: (v, oos) => (oos ? 1 - honest(v) : honest(v)) });
  const a = await tool(fails, { study_id: 'st1', apply: true });
  assert.equal(a.result.applied, false);
  assert.equal(a.result.recommend, 'keep_original');
  assert.deepEqual(fails.state.values, fails.original);

  // 通過 T7（樣本外不比原始差），但樣本外遠低於樣本內
  const weak = fakeChart({ quality: (v, oos) => (oos ? 0.33 : honest(v)) });
  const b = await tool(weak, { study_id: 'st1', apply: true });
  assert.equal(b.result.recommend, 'keep_original', '過度擬合時不可建議套用');
  assert.equal(b.result.overfit, true);
  assert.equal(b.result.applied, false);
  assert.match(b.result.apply_note, /過度擬合/);
  assert.deepEqual(weak.state.values, weak.original);
});

test('S11-K a failed apply goes back to the original', async () => {
  const chart = fakeChart();
  let restored = false;
  chart.hook = (name, params, c) => {
    if (name === 'storage') return null;
    if (name === 'set_study_inputs' && restored && params.values.len === 35) {
      c.state.values.len = 30;
      return c.ok({ applied: { len: 30 }, previous: {}, ready: true, via: 'api' });
    }
    if (name === 'set_study_inputs' && params.values.len === 20 && c.sets > 0) restored = true;
    return null;
  };
  const out = await tool(chart, { study_id: 'st1', apply: true });
  assert.equal(out.result.applied, false);
  assert.equal(out.result.chart.settings, 'original');
  assert.deepEqual(chart.state.values, chart.original);
  assert.equal(chart.backup(), undefined);
});

test('S11-I a guard that disables tune_inputs by name stops the tool before it touches anything', async () => {
  const chart = fakeChart();
  chart.hook = (name, params, c) => (name === 'tune_inputs' ? c.fail('自動監控期間停用 tune_inputs（不可調整指標與策略參數）') : null);
  const out = await tool(chart, { study_id: 'st1', apply: true });
  assert.equal(out.status, 'error');
  assert.match(out.result.error, /停用 tune_inputs/);
  assert.deepEqual(chart.log.map((l) => l[0]), ['tune_inputs']);
  assert.equal(chart.backup(), undefined);
});

test('S11-K an aborted turn does not start; aborting mid-run restores', async () => {
  const ctl = new AbortController();
  const chart = fakeChart();
  chart.hook = (name, params, c) => {
    if (name === 'set_study_inputs' && c.sets === 1) ctl.abort();
    return null;
  };
  const out = await tool(chart, { study_id: 'st1', apply: true }, ctl.signal);
  assert.equal(out.result.applied, false);
  assert.equal(out.result.chart.settings, 'original');
  assert.deepEqual(chart.state.values, chart.original);

  const n = chart.log.length;
  const again = await tool(chart, { study_id: 'st1' }, ctl.signal);
  assert.equal(again.status, 'error');
  assert.equal(chart.log.length, n);
});

// ───────────────────────── S11-F ─────────────────────────

test('S11-F via:none rewrites the script defaults, at most 15 trials, then restores the code', async () => {
  const chart = fakeChart({ via: 'none', inputs: [{ ...LEN, min: 1, max: 500, step: 1 }], quality: (v) => (v.len % 7) / 7 });
  const candidates = Array.from({ length: 30 }, (_, i) => ({ len: 100 + i }));
  const res = await run(chart, { maxTrials: 40, candidates });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.target.d6, true);
  assert.equal(res.stopReason, 'trials');
  assert.equal(res.trials.length, 15);
  assert.equal(res.errorCount, 0);
  assert.ok(chart.count('pine_check') <= 15 && chart.count('pine_check') > 0);
  assert.equal(chart.state.editor, PINE);
  assert.equal(chart.state.compiled, PINE);
  assert.equal(chart.state.values.len, 20);
  assert.equal(res.restored, true, res.restoreError);
  assert.equal(chart.backup(), undefined);
});

test('S11-F apply through the fallback writes the new default', async () => {
  const chart = fakeChart({ via: 'none' });
  const runner = createTuneRunner(chart.deps);
  const res = await runner.run({ studyId: 'st1', maxTrials: 12 });
  assert.equal(res.recommend, true, res.reason);
  const out = await runner.apply(res.target, res.best.values);
  assert.equal(out.ok, true, out.error);
  assert.equal(chart.state.values.len, 35);
  const back = await runner.apply(res.target, res.baseline.values);
  assert.equal(back.ok, true, back.error);
  assert.equal(chart.state.editor, PINE);
  assert.equal(chart.backup(), undefined);
});

test('S11-F the fallback is not used when the page can set inputs', async () => {
  const chart = fakeChart();
  await run(chart);
  for (const name of ['pine_read_script', 'pine_check', 'pine_set_script', 'pine_add_to_chart']) {
    assert.equal(chart.count(name), 0, name);
  }
});

test('S11-F the fallback never writes when the editor holds another script', async () => {
  const chart = fakeChart({ via: 'none' });
  chart.state.editor = PINE.replace('My Strat', 'Something Else');
  const res = await run(chart);
  assert.equal(res.stopReason, 'unsupported');
  assert.equal(chart.count('pine_set_script'), 0);
  assert.equal(res.restored, true, res.restoreError);
});

// ───────────────────────── S11-E 面板（假 DOM） ──────────────

class El {
  constructor(tag, doc) {
    Object.assign(this, { tagName: tag, ownerDocument: doc, children: [], listeners: {}, attrs: {}, textContent: '', value: '', hidden: false, disabled: false, checked: false });
  }
  append(...kids) { this.children.push(...kids); }
  replaceChildren(...kids) { this.children = kids; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  setAttribute(k, v) { this.attrs[k] = v; }
  fire(type) { for (const fn of this.listeners[type] || []) fn({}); }
  /** 停用中的按鈕不會觸發 */
  click() { if (!this.disabled) this.fire('click'); }
  get text() { return [this.textContent, ...this.children.map((c) => c.text ?? '')].join(' '); }
}

async function panel(chart, extra = {}) {
  const doc = { createElement: (tag) => new El(tag, doc) };
  const asked = [];
  const answers = { confirm: true };
  const host = new El('div', doc);
  chart.page.get_study_history = () => chart.ok({ studies: [{ id: 'st1', plots: [{ id: 'p0', title: 'Osc' }], rows: [] }] });
  const ui = mountTunePanel(host, {
    ...chart.deps,
    confirm: (t) => {
      asked.push(t);
      return answers.confirm;
    },
    ...extra,
  });
  ui.body.open = true; // 使用者展開面板
  await ui.setMode('pine');
  await ui.idle();
  const press = async (name) => {
    ui.controls[name].click();
    await ui.idle();
  };
  return { ui, asked, answers, press };
}

const OLD_BACKUP = { runId: 'old', symbol: 'BINANCE:BTCUSDT', interval: '60', studyId: 'st1', studyName: 'My Strat', inputs: { len: 10 } };

test('S11-E panel: pick study/inputs, live trial table, Apply best, then revert', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  assert.equal(p.ui.body.hidden, false);
  assert.equal(p.ui.controls.study.value, 'st1');
  assert.deepEqual(p.ui.checkboxes().map((b) => [b.id, b.box.checked]), [['len', true]]);

  let rowsMidRun = 0;
  chart.hook = (name, params, c) => {
    if (name === 'set_study_inputs' && c.sets === 3) rowsMidRun = p.ui.parts.tbody.children.length;
    return null;
  };
  await p.press('btnStart');
  chart.hook = null;
  assert.ok(rowsMidRun >= 2, 'rows appear while the run is going');
  assert.ok(p.ui.parts.tbody.children.length > 3);
  const text = p.ui.parts.summary.text;
  for (const part of ['樣本內', '樣本外', '20 筆', '原始設定', '建議套用最佳組合']) assert.ok(text.includes(part), part);
  assert.equal(chart.state.values.len, 20);
  assert.equal(p.ui.parts.choices.hidden, false);
  assert.equal(p.ui.controls.btnStop.hidden, true);
  assert.equal(p.ui.banner.hidden, true);

  await p.press('btnApply');
  assert.equal(chart.state.values.len, 35);
  assert.equal(p.asked.length, 0);
  assert.equal(p.ui.parts.applied.hidden, false);
  await p.press('btnRevert');
  assert.equal(chart.state.values.len, 20);
  assert.equal(chart.backup(), undefined);
});

test('S11-E S11-J panel: Keep original leaves the chart alone; an overfit winner needs confirm', async () => {
  const chart = fakeChart({ quality: (v, oos) => (oos ? 0.33 : honest(v)) });
  const p = await panel(chart);
  await p.press('btnStart');
  assert.match(p.ui.parts.summary.text, /過度擬合警訊/);

  p.answers.confirm = false;
  await p.press('btnApply');
  assert.equal(p.asked.length, 1);
  assert.equal(chart.state.values.len, 20);

  const sets = chart.sets;
  await p.press('btnKeep');
  assert.equal(chart.sets, sets);
  assert.equal(p.ui.parts.choices.hidden, true);
});

test('S11-E S11-I panel: Stop works during a run; a busy chat turn blocks Start', async () => {
  const chart = fakeChart();
  let busy = false;
  const p = await panel(chart, { isBusy: () => busy });
  chart.hook = (name, params, c) => {
    if (name === 'set_study_inputs' && c.sets === 1) {
      assert.equal(p.ui.controls.btnStop.hidden, false);
      p.ui.setMode('chat');
      assert.equal(p.ui.body.hidden, false, 'Stop stays reachable');
      p.ui.controls.btnStop.click();
    }
    return null;
  };
  await p.press('btnStart');
  assert.equal(chart.state.values.len, 20);
  assert.equal(p.ui.body.hidden, true);
  assert.match(p.ui.parts.summary.text, /已停止/);

  busy = true;
  const n = chart.log.length;
  await p.press('btnStart');
  assert.equal(chart.log.length, n);
  assert.match(p.ui.parts.status.textContent, /AI 回覆進行中/);
});

test('S11-E S11-H panel: the restore banner shows in any mode and restores', async () => {
  const chart = fakeChart();
  await chart.deps.storage.set({ [TUNE_BACKUP_KEY]: OLD_BACKUP });
  const p = await panel(chart);
  await p.ui.setMode('chat');
  assert.equal(p.ui.body.hidden, true);
  assert.equal(p.ui.banner.hidden, false);
  assert.match(p.ui.parts.bannerText.textContent, /My Strat/);

  // 有備份時不開始新的調參，也不覆蓋
  await p.ui.setMode('pine');
  await p.press('btnStart');
  assert.equal(chart.sets, 0);
  assert.deepEqual(chart.backup().inputs, { len: 10 });

  await p.press('btnRestore');
  assert.equal(chart.state.values.len, 10);
  assert.equal(p.ui.banner.hidden, true);
});

test('S11-H panel: discarding the backup needs confirm', async () => {
  const chart = fakeChart();
  await chart.deps.storage.set({ [TUNE_BACKUP_KEY]: OLD_BACKUP });
  const p = await panel(chart);
  p.answers.confirm = false;
  await p.press('btnDiscard');
  assert.ok(chart.backup());
  p.answers.confirm = true;
  await p.press('btnDiscard');
  assert.equal(chart.backup(), undefined);
  assert.equal(p.ui.banner.hidden, true);
  assert.equal(chart.sets, 0);
});

test('S11-E panel: signals mode loads plots and passes the rule', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  p.ui.controls.mode.value = 'signals';
  p.ui.controls.mode.fire('change');
  await p.ui.idle();
  assert.equal(p.ui.parts.signals.hidden, false);
  assert.equal(p.ui.controls.plot.value, 'Osc');
});

test('S11-E panel: the AI proposer gets in-sample data only and can be switched off', async () => {
  const chart = fakeChart();
  const requests = [];
  const streamFn = async (req) => {
    requests.push(req);
    return { text: '```json\n[{"len": 45}]\n```' };
  };
  const p = await panel(chart, { getEndpoint: () => ({ protocol: 'openai' }), streamFn });
  await p.press('btnStart');
  assert.equal(requests.length, 1);
  assert.ok(!/oos/i.test(requests[0].history[0].text));
  assert.match(p.ui.parts.tbody.children[1].text, /AI 建議 len|AI 建議 Length=45/);

  p.ui.controls.useAi.checked = false;
  await p.press('btnStart');
  assert.equal(requests.length, 1);
});

test('S11 wiring: the panel is mounted, follows the mode, and the chart is never shared', () => {
  const sp = readFileSync(new URL('../../src/sidepanel/sidepanel.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const body = (name) => sp.slice(sp.indexOf(`function ${name}(`)).split('\n}\n')[0];
  assert.match(sp, /mountTunePanel\(host, \{/);
  assert.match(body('renderWelcomeAndMode'), /tunePanel\?\.setMode\(activeMode\)/);
  assert.match(sp, /isUserBusy: \(\) => isGenerating \|\| isTuneRunning\(\)/);
  assert.match(sp, /isBusy: \(\) => isGenerating \|\| !!pineLoop \|\| !!monitor\?\.isBusy\(\)/);
  for (const fn of ['sendUserMessage', 'executeTemplate', 'regenerateFromUserMessage']) assert.match(body(fn), /chartHeldNotice\(\)/, fn);
  const regen = body('regenerateFromUserMessage');
  assert.ok(regen.indexOf('chartHeldNotice') < regen.indexOf('uiMessages.findIndex'), 'checked before the chat is cut');
  assert.match(body('sendQueuedFollowUp'), /isTuneRunning\(\)/);
});

test('S11-J an overfit winner is never presented as recommended', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.match(read('../../src/sidepanel/tune-panel.js'), /res\.recommend && !res\.overfit \? '建議套用最佳組合'/);
  assert.match(read('../../src/lib/tune/runner.js'), /recommend: res\.recommend && !res\.overfit \? 'best'/);
});

// ── 驗收後的修正：分頁、窗格、途中改動、無法還原的備援、沒有樣本 ──
const tuned = (chart, exec = chart.deps.execOnChart) => createTuneRunner({ ...chart.deps, execOnChart: exec });

/** 兩個分頁：沒指定 tabId 就用「目前」的分頁，和背景程式相同 */
function twoTabs() {
  const a = fakeChart();
  const b = fakeChart();
  const tabs = { active: 1, open: { 1: a, 2: b } };
  const exec = async (name, params, { tabId } = {}) => {
    const id = tabId ?? tabs.active;
    if (!tabs.open[id]) return { status: 'error', tabGone: true, result: { error: '原本的 TradingView 圖表分頁已關閉。' } };
    return { ...(await tabs.open[id].execOnChart(name, params)), tabId: id };
  };
  return { a, b, tabs, exec };
}

test('switching browser tabs mid-run keeps every trial and the restore on the first tab', async () => {
  const { a, b, tabs, exec } = twoTabs();
  a.hook = (name) => { if (name === 'set_study_inputs') tabs.active = 2; };
  const res = await tuned(a, exec).run({ studyId: 'st1', maxTrials: 6 });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.restored, true);
  assert.deepEqual(a.state.values, a.original);
  assert.equal(b.sets, 0);
  assert.equal(res.target.tabId, 1);
  const done = await tuned(a, exec).apply(res.target, res.best.values);
  assert.equal(done.ok, true, done.error);
  assert.equal(b.sets, 0);
});

test('closing the tuned tab keeps the backup; a later restore uses the current tab', async () => {
  const { a, b, tabs, exec } = twoTabs();
  a.hook = (name) => {
    if (name === 'set_study_inputs' && a.sets === 2) { tabs.active = 2; delete tabs.open[1]; }
  };
  const res = await tuned(a, exec).run({ studyId: 'st1', maxTrials: 6 });
  assert.equal(res.restored, false);
  assert.equal(res.recommend, false);
  assert.equal(b.sets, 0);
  b.state.values.len = 33;
  const back = await tuned(a, exec).restore();
  assert.equal(back.ok, true, back.error);
  assert.deepEqual(b.state.values, a.original);
});

test('another pane picked mid-run: the study is found, restored, and the pane choice kept', async () => {
  const chart = fakeChart();
  const mine = chart.state.studies;
  const other = [{ id: 'zz9', name: 'Other' }];
  let pane = 0;
  const show = (i) => { pane = i; chart.state.studies = i === 0 ? mine : other; };
  chart.page.get_all_charts = () => chart.ok({ charts: [{}, {}], count: 2, activeIndex: pane });
  chart.page.set_active_chart = (p) => { show(p.index); return chart.ok({ activeIndex: p.index }); };
  chart.hook = (name) => { if (name === 'get_strategy_trades' && chart.sets === 2) show(1); };
  const res = await tuned(chart).run({ studyId: 'st1', maxTrials: 8 });
  assert.equal(res.stopReason, 'chart_changed');
  assert.equal(res.restored, true, res.restoreError);
  assert.deepEqual(chart.state.values, chart.original);
  assert.equal(pane, 1);
  assert.equal(res.aborted, true);
  assert.equal(res.recommend, false);
  assert.match(res.reason, /中途中止/);
});

test('an input that is not tuned changes mid-run: the run aborts and gives no advice', async () => {
  const chart = fakeChart({ inputs: [LEN, { id: 'fee', name: 'Fee', type: 'integer', defval: 1, min: 0, max: 9, step: 1 }] });
  chart.hook = (name) => { if (name === 'get_strategy_trades' && chart.sets === 2) chart.state.values.fee = 5; };
  const res = await tuned(chart).run({ studyId: 'st1', inputs: ['len'], maxTrials: 8 });
  assert.equal(res.stopReason, 'chart_changed');
  assert.match(res.stopDetail, /其他參數/);
  assert.equal(res.recommend, false);
  assert.equal(chart.state.values.len, chart.original.len);
  assert.equal(chart.state.values.fee, 5);
});

test('the code fallback refuses a value set by hand, since it could not be put back', async () => {
  const chart = fakeChart({ via: 'none' });
  chart.state.values.len = chart.original.len + 6;
  const res = await tuned(chart).run({ studyId: 'st1', maxTrials: 4 });
  assert.equal(res.stopReason, 'unsupported');
  assert.match(res.stopDetail, /無法還原/);
  assert.equal(res.restored, true);
  assert.equal(chart.state.editor, PINE);
  assert.equal(chart.log.some(([n]) => n === 'pine_set_script'), false);
});

test('no trades at the original settings: nothing is tried', async () => {
  const chart = fakeChart();
  chart.page.get_strategy_trades = () => chart.ok({ strategy: 'My Strat', shape: 'known', total: 0, count: 0, truncated: false, trades: [] });
  const res = await tuned(chart).run({ studyId: 'st1', maxTrials: 5 });
  assert.equal(res.ok, false);
  assert.equal(chart.sets, 0);
  assert.equal(chart.store.size, 0);
});

test('side panel: opening an old chat or picking a pane is refused while tuning', async () => {
  const { readFileSync: read } = await import('node:fs');
  const sp = read(new URL('../../src/sidepanel/sidepanel.js', import.meta.url), 'utf8');
  assert.match(sp, /data-load-ses="\$\{s\.id\}"\]`\)\.addEventListener\('click', async \(\) => \{\s*(\/\/.*\s*)?if \(isTuneRunning\(\)\) return/);
  assert.match(sp, /if \(isTuneRunning\(\)\) return[^\n]*\n\s*await execOnChart\('set_active_chart'/);
});

test('a value changed while the baseline trades are read: nothing is tried', async () => {
  const chart = fakeChart();
  chart.hook = (name, p) => { if (name === 'get_strategy_trades' && p.count > 1) chart.state.values.len = 45; };
  const res = await tuned(chart).run({ studyId: 'st1', maxTrials: 5 });
  assert.equal(res.ok, false);
  assert.match(res.error, /參數被改動/);
  assert.equal(chart.sets, 0);
  assert.equal(chart.state.values.len, 45);
});

for (const via of ['api', 'none']) {
  test(`a value changed while the AI is proposing is kept, not overwritten (${via})`, async () => {
    const chart = fakeChart({ via });
    const runner = createTuneRunner({ ...chart.deps, proposer: async () => { chart.state.values.len = 45; return []; } });
    const res = await runner.run({ studyId: 'st1', maxTrials: 5 });
    assert.equal(res.stopReason, 'chart_changed');
    assert.equal(res.restored, true);
    assert.equal(res.recommend, false);
    assert.equal(chart.sets, 0);
    assert.equal(chart.state.values.len, 45);
    assert.equal(chart.state.editor, PINE);
    assert.equal(chart.store.size, 0);
  });
}

test('the code fallback refuses when the editor has another default for an input that is not tuned', async () => {
  const chart = fakeChart({ via: 'none', inputs: [LEN, { id: 'fee', name: 'Fee', type: 'integer', defval: 5, min: 0, max: 9, step: 1 }] });
  chart.state.editor = `${PINE}\nfee = input.int(1, "Fee")\n`;
  const before = chart.state.editor;
  const res = await tuned(chart).run({ studyId: 'st1', inputs: ['len'], maxTrials: 4 });
  assert.equal(res.stopReason, 'unsupported');
  assert.match(res.stopDetail, /Fee/);
  assert.equal(res.restored, true);
  assert.equal(chart.state.editor, before);
});

test('banner restore after the tab closed refuses a chart with another symbol and keeps the backup', async () => {
  const { a, b, tabs, exec } = twoTabs();
  a.hook = (name) => { if (name === 'set_study_inputs' && a.sets === 2) { tabs.active = 2; delete tabs.open[1]; } };
  await tuned(a, exec).run({ studyId: 'st1', maxTrials: 6 });
  b.state.symbol = 'BINANCE:ETHUSDT';
  const back = await tuned(a, exec).restore();
  assert.equal(back.ok, false);
  assert.match(back.error, /BTCUSDT/);
  assert.equal(b.sets, 0);
  assert.equal(a.store.size, 1);
});

for (const [label, line] of [['plain input()', 'fee = input(1, "Fee")'], ['a duplicate title', 'fee = input.int(5, "Fee")\nfee2 = input.int(1, "Fee")'], ['a variable named like the title', 'Fee = input.int(5, "Other")\nx = input.int(1, "Fee")']]) {
  test(`the code fallback refuses ${label}, which cannot be checked`, async () => {
    const chart = fakeChart({ via: 'none', inputs: [LEN, { id: 'fee', name: 'Fee', type: 'integer', defval: 5, min: 0, max: 9, step: 1 }] });
    chart.state.editor = `${PINE}\n${line}\n`;
    const res = await tuned(chart).run({ studyId: 'st1', inputs: ['len'], maxTrials: 4 });
    assert.equal(res.stopReason, 'unsupported');
    assert.equal(chart.log.some(([n]) => n === 'pine_set_script'), false);
  });
}

test('applying through the code fallback is refused when an untuned default differs', async () => {
  const chart = fakeChart({ via: 'none', inputs: [LEN, { id: 'fee', name: 'Fee', type: 'integer', defval: 3, min: 0, max: 9, step: 1 }] });
  chart.state.editor = `${PINE}\nfee = input.int(5, "Fee")\n`;
  const target = { symbol: chart.state.symbol, interval: '60', studyId: 'st1', studyName: 'My Strat', labels: { len: 'Length' }, d6: true, originalCode: chart.state.editor };
  const res = await tuned(chart).apply(target, { len: 25 });
  assert.equal(res.ok, false);
  assert.equal(chart.log.some(([n]) => n === 'pine_set_script'), false);
  assert.equal(chart.store.size, 0);
});

test('banner restore on another tab checks the pane that holds the study, then returns to the picked pane', async () => {
  const { a, b, tabs, exec } = twoTabs();
  a.hook = (name) => { if (name === 'set_study_inputs' && a.sets === 2) { tabs.active = 2; delete tabs.open[1]; } };
  await tuned(a, exec).run({ studyId: 'st1', maxTrials: 6 });
  const panes = [{ symbol: b.state.symbol, interval: '60', studies: [] }, { symbol: 'Y', interval: '15', studies: b.state.studies }];
  let pane = 0;
  let failOnce = false;
  const show = (i) => { pane = i; Object.assign(b.state, panes[i]); };
  show(0);
  b.page.get_all_charts = () => b.ok({ charts: panes, count: 2, activeIndex: pane });
  b.page.set_active_chart = (p) => {
    if (p.index === 0 && failOnce) { failOnce = false; return b.fail('busy'); }
    show(p.index);
    return b.ok({ activeIndex: p.index });
  };
  const no = await tuned(a, exec).restore();
  assert.equal(no.ok, false);
  assert.match(no.error, /BTCUSDT/);
  assert.equal(b.sets, 0);
  assert.equal(pane, 0);
  Object.assign(panes[1], { symbol: panes[0].symbol, interval: '60' });
  failOnce = true;
  const yes = await tuned(a, exec).restore();
  assert.equal(yes.ok, true, yes.error);
  assert.equal(pane, 0);
});
