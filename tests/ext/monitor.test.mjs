// Market monitor (src/lib/monitor.js): A1-A12 + M1. Run: node --test tests/ext/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as M from '../../src/lib/monitor.js';
import { createTurnToolExecutor } from '../../src/lib/tools.js';

const T0 = 1_700_000_000_000;
const flush = async () => {
  for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r));
};

/** Fake world: one clock, shared storage, any number of monitors. */
function makeWorld(opts = {}) {
  const w = {
    t: T0,
    intervals: [],
    sleepers: [],
    store: {},
    busy: false,
    chart: { connected: true, symbol: 'BINANCE:BTCUSDT', interval: '60' },
    runMs: opts.runMs ?? 0,
    runs: [], // {startAt, opts}
    inflight: 0,
    maxInflight: 0,
    sessions: [],
    bars: [{ time: 1000, close: 100 }],
    runImpl: null, // async (callIndex, runOpts) => {text}
    execCalls: [],
  };
  const sleep = (ms, signal) =>
    new Promise((resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      if (signal?.aborted) return onAbort();
      if (ms <= 0) return resolve();
      const s = { at: w.t + ms, resolve, signal, onAbort };
      signal?.addEventListener('abort', () => {
        w.sleepers = w.sleepers.filter((x) => x !== s);
        onAbort();
      });
      w.sleepers.push(s);
    });
  w.advance = async (ms) => {
    const end = w.t + ms;
    while (w.t < end) {
      if (w.intervals.length === 0 && w.sleepers.length === 0) {
        w.t = end;
        break;
      }
      w.t = Math.min(end, w.t + 1000);
      for (const s of [...w.sleepers]) {
        if (s.at <= w.t) {
          w.sleepers = w.sleepers.filter((x) => x !== s);
          s.resolve();
        }
      }
      for (const h of [...w.intervals]) h.fn();
      await flush();
    }
    await flush();
  };
  w.depsFor = (owner = 'A') => ({
    now: () => w.t,
    setInterval: (fn, ms) => {
      const h = { fn, ms };
      w.intervals.push(h);
      return h;
    },
    clearInterval: (h) => {
      w.intervals = w.intervals.filter((x) => x !== h);
    },
    storage: {
      get: async (keys) => {
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) if (k in w.store) out[k] = structuredClone(w.store[k]);
        return out;
      },
      set: async (obj) => {
        for (const [k, v] of Object.entries(obj)) w.store[k] = structuredClone(v);
      },
    },
    owner,
    getEndpoint: () => ({ protocol: 'openai', baseUrl: 'https://x', model: 'm', apiKey: 'k' }),
    isEndpointConfigured: () => true,
    isUserBusy: () => w.busy,
    getChart: () => w.chart,
    execOnChart: async (tool, params) => {
      w.execCalls.push(tool);
      if (tool === 'get_ohlcv_bars') return { status: 'ok', result: { bars: w.bars.slice(-1) } };
      return { status: 'ok', result: {} };
    },
    runAgentTurn: async (runOpts) => {
      const idx = w.runs.length;
      w.runs.push({ startAt: w.t, opts: runOpts });
      w.inflight++;
      w.maxInflight = Math.max(w.maxInflight, w.inflight);
      try {
        await sleep(w.runMs, runOpts.signal);
        if (w.runImpl) return await w.runImpl(idx, runOpts);
        return { text: `結論 ${idx + 1}` };
      } finally {
        w.inflight--;
      }
    },
    getSessions: async () => structuredClone(w.sessions),
    upsertSession: async (s) => {
      const i = w.sessions.findIndex((x) => x.id === s.id);
      if (i >= 0) w.sessions[i] = structuredClone(s);
      else w.sessions.unshift(structuredClone(s));
    },
    resolvePrompt: async () => '請分析',
    errorText: (e) => e.message,
    createId: (() => {
      let n = 0;
      return () => `id${++n}`;
    })(),
  });
  return w;
}

async function boot(w, patch = {}, owner = 'A') {
  const m = M.createMonitor(w.depsFor(owner));
  await m.init();
  if (patch) {
    const r = await m.setConfig({ enabled: true, value: 60, unit: 'sec', ...patch });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  return m;
}

test('A1 default off; with no click 10 fake hours => 0 runs, no timer', async () => {
  const w = makeWorld();
  const m = M.createMonitor(w.depsFor());
  const st = await m.init();
  assert.equal(st.config.enabled, false);
  assert.equal(M.defaultConfig().enabled, false);
  assert.equal(st.active, false);
  assert.equal(w.intervals.length, 0);
  await w.advance(10 * 3600 * 1000);
  assert.equal(w.runs.length, 0);
  assert.equal(w.execCalls.length, 0);
});

test('A2 on, 60 s => first run at +60 s, next at end+60 s', async () => {
  const w = makeWorld({ runMs: 10_000 });
  const m = await boot(w, { value: 60, unit: 'sec' });
  await w.advance(59_000);
  assert.equal(w.runs.length, 0);
  await w.advance(1_000);
  assert.equal(w.runs.length, 1);
  assert.equal(w.runs[0].startAt, T0 + 60_000);
  await w.advance(200_000);
  assert.deepEqual(w.runs.slice(0, 3).map((r) => r.startAt - T0), [60_000, 130_000, 200_000]);
  assert.equal(m.getStatus().runCount >= 3, true);
});

test('A3 interval validation: 10 s, 10 days, 1e9 s ok; 0, NaN, negative, empty, <1 s rejected; no cap', async () => {
  assert.deepEqual(M.parseInterval(10, 'sec'), { ok: true, ms: 10_000 });
  assert.deepEqual(M.parseInterval(10, 'day'), { ok: true, ms: 10 * 86_400_000 });
  assert.deepEqual(M.parseInterval(1e9, 'sec'), { ok: true, ms: 1e12 });
  assert.equal(M.parseInterval(1e9, 'day').ok, true);
  assert.equal(M.parseInterval('2.5', 'hr').ms, 9_000_000);
  for (const bad of [0, NaN, -5, '', '  ', 'abc', Infinity, null, undefined, true, 0.5]) {
    assert.equal(M.parseInterval(bad, 'sec').ok, false, `value ${String(bad)}`);
  }
  assert.equal(M.parseInterval(1, 'sec').ok, true);
  assert.equal(M.parseInterval(10, 'week').ok, false);
  assert.equal(M.parseInterval(1e305, 'day').ok, false); // overflows to Infinity ms

  const w = makeWorld();
  const m = await boot(w, null);
  for (const [value, unit, ok] of [[10, 'sec', true], [10, 'day', true], [1e9, 'sec', true], [0, 'sec', false], [NaN, 'min', false], [-1, 'hr', false]]) {
    const r = await m.setConfig({ enabled: true, value, unit });
    assert.equal(r.ok, ok, `${value}${unit}`);
    if (ok) await m.setConfig({ enabled: false });
  }
  assert.equal(m.getStatus().config.enabled, false);
  assert.equal(w.intervals.length, 0);
  // warnings
  assert.equal(M.intervalWarnings(59_000).length >= 1, true);
  assert.equal(M.intervalWarnings(20_000).length, 2);
  assert.equal(M.intervalWarnings(60_000).length, 0);
});

test('A4 interval shorter than the run: never two concurrent runs', async () => {
  const w = makeWorld({ runMs: 5_000 });
  await boot(w, { value: 1, unit: 'sec' });
  await w.advance(60_000);
  assert.ok(w.runs.length >= 5, `runs=${w.runs.length}`);
  assert.equal(w.maxInflight, 1);
  // fixed delay: starts are >= 6 s apart (5 s run + 1 s interval)
  for (let i = 1; i < w.runs.length; i++) assert.ok(w.runs[i].startAt - w.runs[i - 1].startAt >= 6_000);
});

test('A5 user generating / busy at due time: no run, retry in 5 s, runCount unchanged', async () => {
  const w = makeWorld();
  const m = await boot(w, { value: 60, unit: 'sec' });
  w.busy = true;
  await w.advance(60_000);
  assert.equal(w.runs.length, 0);
  assert.equal(m.getStatus().runCount, 0);
  assert.equal(m.getStatus().skipReason, '你正在對話中');
  await w.advance(4_000);
  assert.equal(w.runs.length, 0);
  w.busy = false;
  await w.advance(1_000);
  assert.equal(w.runs.length, 1);
  assert.equal(w.runs[0].startAt - T0, 65_000);
  assert.equal(m.getStatus().runCount, 1);
});

test('A6 off: heartbeat cleared, in-flight aborted (not an error), no more ticks', async () => {
  const w = makeWorld({ runMs: 100_000 });
  const m = await boot(w, { value: 10, unit: 'sec' });
  await w.advance(15_000);
  assert.equal(w.runs.length, 1);
  assert.equal(m.isBusy(), true);
  const sig = w.runs[0].opts.signal;
  await m.setConfig({ enabled: false });
  await flush();
  assert.equal(sig.aborted, true);
  assert.equal(w.intervals.length, 0);
  assert.equal(m.isBusy(), false);
  assert.equal(m.getStatus().lastError, null);
  assert.equal(m.getStatus().runCount, 0);
  assert.equal(w.store[M.MONITOR_CONFIG_KEY].enabled, false);
  await w.advance(3600_000);
  assert.equal(w.runs.length, 1);
});

test('A7 gates: newBar skips same bar time; move 0.5% skips 0.3%, runs 0.6%', async () => {
  const w = makeWorld();
  const m = await boot(w, { value: 10, unit: 'sec', gate: 'newBar' });
  w.bars = [{ time: 1000, close: 100 }];
  await w.advance(10_000);
  assert.equal(m.getStatus().runCount, 1);
  await w.advance(10_000);
  await w.advance(10_000);
  assert.equal(m.getStatus().runCount, 1, 'same bar time => skipped');
  assert.match(m.getStatus().skipReason, /新 K 線/);
  w.bars = [{ time: 1060, close: 100 }];
  await w.advance(10_000);
  assert.equal(m.getStatus().runCount, 2, 'new bar time => runs');

  const w2 = makeWorld();
  const m2 = await boot(w2, { value: 10, unit: 'sec', gate: 'move', movePct: 0.5 });
  w2.bars = [{ time: 1, close: 100 }];
  await w2.advance(10_000);
  assert.equal(m2.getStatus().runCount, 1);
  w2.bars = [{ time: 2, close: 100.3 }];
  await w2.advance(10_000);
  assert.equal(m2.getStatus().runCount, 1, '0.3% skipped');
  w2.bars = [{ time: 3, close: 100.6 }];
  await w2.advance(10_000);
  assert.equal(m2.getStatus().runCount, 2, '0.6% runs');
  // gate 'always' never probes
  const w3 = makeWorld();
  await boot(w3, { value: 10, unit: 'sec', gate: 'always' });
  await w3.advance(10_000);
  assert.equal(w3.execCalls.includes('get_ohlcv_bars'), false);
});

test('A8 fatal errors switch off; transient errors need 3 in a row', async () => {
  for (const mk of [
    () => Object.assign(new Error('額度用完'), { code: 'QUOTA' }),
    () => new Error('API 請求失敗 (HTTP 429)：too many'),
    () => Object.assign(new Error('x'), { code: 'HELPER_MISSING' }),
  ]) {
    const w = makeWorld();
    const m = await boot(w, { value: 10, unit: 'sec' });
    w.runImpl = async () => {
      throw mk();
    };
    await w.advance(10_000);
    const st = m.getStatus();
    assert.equal(st.config.enabled, false);
    assert.equal(st.active, false);
    assert.ok(st.lastError?.text);
    assert.equal(w.store[M.MONITOR_CONFIG_KEY].enabled, false);
    assert.equal(w.intervals.length, 0);
  }

  const w = makeWorld();
  const m = await boot(w, { value: 10, unit: 'sec' });
  const seq = ['T', 'T', 'OK', 'T', 'T', 'T'];
  w.runImpl = async (i) => {
    if (seq[i] === 'T') throw Object.assign(new Error('逾時'), { code: 'TIMEOUT' });
    return { text: 'ok' };
  };
  await w.advance(10_000 * 2);
  assert.equal(m.getStatus().config.enabled, true, 'two TIMEOUTs: still on');
  await w.advance(10_000); // success resets the counter
  assert.equal(m.getStatus().runCount, 1);
  assert.equal(m.getStatus().lastError, null);
  await w.advance(10_000 * 2);
  assert.equal(m.getStatus().config.enabled, true, 'two more after reset: still on');
  await w.advance(10_000);
  assert.equal(m.getStatus().config.enabled, false, 'third in a row: off');
  assert.match(m.getStatus().lastError.text, /連續 3 次/);
});

test('A9 chart disconnected: skipped as 未連線, not an error', async () => {
  const w = makeWorld();
  const m = await boot(w, { value: 10, unit: 'sec' });
  w.chart = { connected: false, symbol: '', interval: '' };
  await w.advance(60_000);
  const st = m.getStatus();
  assert.equal(w.runs.length, 0);
  assert.equal(st.skipReason, '未連線');
  assert.equal(st.lastError, null);
  assert.equal(st.runCount, 0);
  assert.equal(st.config.enabled, true);
  w.chart = { connected: true, symbol: 'X', interval: '5' };
  await w.advance(10_000);
  assert.equal(w.runs.length, 1);
});

test('A10 tick history = one private prompt; destructive tools auto-denied; symbol/timeframe switching blocked', async () => {
  const w = makeWorld();
  await boot(w, { value: 10, unit: 'sec' });
  await w.advance(10_000);
  assert.equal(w.runs.length, 1);
  const o = w.runs[0].opts;
  assert.equal(o.mode, 'copilot');
  assert.equal(o.confirmDestructive, true);
  assert.equal('onRequestConfirm' in o, false);
  assert.equal(o.conversationHistory.length, 1);
  assert.equal(o.conversationHistory[0].role, 'user');
  assert.match(o.conversationHistory[0].text, /請分析/);
  assert.match(o.conversationHistory[0].text, /clear_ai_drawings/);
  assert.equal(o.conversationHistory.filter((m) => m.role === 'assistant').length, 0);
  assert.deepEqual(o.chartContext, { symbol: 'BINANCE:BTCUSDT', interval: '60' });
  const exec = createTurnToolExecutor({ execOnChart: o.execOnChart, confirmDestructive: o.confirmDestructive, onRequestConfirm: o.onRequestConfirm });
  for (const tool of ['clear_chart', 'remove_all_drawings', 'remove_all_studies']) {
    const r = await exec(tool, {});
    assert.equal(r.status, 'error', tool);
    assert.match(r.result.error, /取消/);
  }
  assert.equal(w.execCalls.includes('clear_chart'), false);
  const sw = await o.execOnChart('change_symbol', { symbol: 'X' });
  assert.equal(sw.status, 'error');
  assert.equal((await o.execOnChart('set_resolution', { resolution: '5' })).status, 'error');
  assert.equal(w.execCalls.includes('change_symbol'), false);
  assert.equal((await o.execOnChart('clear_ai_drawings', {})).status, 'ok');
  // second tick carries the previous conclusion in the same single message
  await w.advance(10_000);
  const h2 = w.runs[1].opts.conversationHistory;
  assert.equal(h2.length, 1);
  assert.match(h2[0].text, /結論 1/);
});

test('A11 session cp_monitor keeps <= 20 msgs; user chat sessions untouched', async () => {
  const w = makeWorld();
  const userSession = {
    id: 'user1',
    title: '我的對話',
    mode: 'copilot',
    lastSymbol: 'X',
    updatedAt: 5,
    uiMessages: [{ id: 'u', role: 'user', text: 'hi' }, { id: 'a', role: 'ai', text: 'yo' }],
    llmHistory: [{ role: 'user', text: 'hi' }],
  };
  w.sessions.push(structuredClone(userSession));
  const m = await boot(w, { value: 1, unit: 'sec' });
  await w.advance(40_000);
  assert.ok(m.getStatus().runCount >= 25, `runCount=${m.getStatus().runCount}`);
  const mon = w.sessions.find((s) => s.id === 'cp_monitor');
  assert.ok(mon);
  assert.equal(mon.uiMessages.length, 20);
  assert.ok(mon.uiMessages.every((x) => x.role === 'ai'));
  assert.match(mon.uiMessages[19].text, new RegExp(`#${m.getStatus().runCount} `));
  assert.deepEqual(w.sessions.find((s) => s.id === 'user1'), userSession);
  assert.equal(w.sessions.length, 2);
});

test('A12 restart with enabled=true: no run until now+interval; resumed flag; manifest unchanged', async () => {
  const w = makeWorld();
  w.store[M.MONITOR_CONFIG_KEY] = { enabled: true, value: 10, unit: 'min', source: 'template', templateId: '', text: '', gate: 'always', movePct: 0.5, mode: 'replace' };
  w.store[M.MONITOR_STATE_KEY] = { nextRunAt: T0 - 5000, lastRunAt: T0 - 600_000, runCount: 3, lease: { owner: 'dead', beat: T0 - 100_000 } };
  const m = M.createMonitor(w.depsFor('B'));
  const st = await m.init();
  assert.equal(st.active, true);
  assert.equal(st.resumed, true);
  assert.equal(st.nextRunAt, T0 + 600_000, 'no catch-up run');
  assert.equal(w.runs.length, 0);
  await w.advance(9 * 60_000);
  assert.equal(w.runs.length, 0);
  await w.advance(60_000);
  assert.equal(w.runs.length, 1);
  assert.equal(m.getStatus().runCount, 4);
  assert.equal(m.getStatus().resumed, false);
  // manifest not touched by this feature
  const mf = JSON.parse(fs.readFileSync(new URL('../../manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(mf.permissions, ['storage', 'activeTab', 'clipboardWrite', 'sidePanel', 'nativeMessaging', 'unlimitedStorage']);
});

test('M1 onMonitorTick: called after each successful run with {symbol, resolution}; not for skips; errors swallowed', async () => {
  const w = makeWorld();
  const seen = [];
  const off1 = M.onMonitorTick((info) => seen.push({ symbol: info.symbol, resolution: info.resolution }));
  const off2 = M.onMonitorTick(() => {
    throw new Error('boom');
  });
  const m = await boot(w, { value: 10, unit: 'sec' });
  w.chart = { connected: false, symbol: '', interval: '' };
  await w.advance(10_000);
  assert.equal(seen.length, 0, 'skip does not fire');
  w.chart = { connected: true, symbol: 'BINANCE:ETHUSDT', interval: '15' };
  await w.advance(10_000);
  assert.deepEqual(seen, [{ symbol: 'BINANCE:ETHUSDT', resolution: '15' }]);
  assert.equal(m.getStatus().runCount, 1, 'throwing listener does not break the monitor');
  await w.advance(10_000);
  assert.equal(seen.length, 2);
  off1();
  off2();
  await w.advance(10_000);
  assert.equal(seen.length, 2, 'unsubscribed');
  assert.equal(m.getStatus().runCount, 3);
  assert.equal(typeof M.onMonitorTick, 'function');
});

test('multi-window lease: second panel does not tick; takes over after the first closes; off elsewhere stops it', async () => {
  const w = makeWorld();
  const a = await boot(w, { value: 10, unit: 'sec' }, 'A');
  const b = M.createMonitor(w.depsFor('B'));
  await b.init(); // enabled in storage -> resumes
  await w.advance(60_000);
  const blockedOnes = [a, b].filter((x) => x.getStatus().blocked);
  assert.equal(blockedOnes.length, 1, 'exactly one panel is blocked');
  const other = blockedOnes[0];
  const holder = other === a ? b : a;
  assert.equal(other.getStatus().runCount, 0);
  assert.ok(holder.getStatus().runCount >= 1);
  assert.equal(w.runs.length, holder.getStatus().runCount, 'no duplicate run from the blocked panel');
  const before = w.runs.length;
  await holder.dispose();
  await w.advance(30_000);
  assert.ok(w.runs.length > before, 'the other panel took over');
  assert.equal(other.getStatus().blocked, false);
  assert.ok(other.getStatus().runCount >= 1);
  // turning off in B (storage) stops a third panel's heartbeat within one sync
  const c = M.createMonitor(w.depsFor('C'));
  await c.init();
  await other.setConfig({ enabled: false });
  await w.advance(10_000);
  assert.equal(c.getStatus().active, false);
});

test('buildTickPrompt / formatCountdown / classifyError / normalizeConfig', () => {
  const rep = M.buildTickPrompt({ basePrompt: 'P', mode: 'replace', symbol: 'S', interval: '5', n: 3, lastConclusion: 'x'.repeat(2000) });
  assert.match(rep, /第 3 次/);
  assert.match(rep, /先呼叫 clear_ai_drawings/);
  assert.ok(rep.length < 1700);
  const add = M.buildTickPrompt({ basePrompt: '', mode: 'add', symbol: '', interval: '', n: 1, lastConclusion: '' });
  assert.match(add, /保留圖上既有/);
  assert.doesNotMatch(add, /先呼叫 clear_ai_drawings/);
  assert.match(add, /請對目前圖表做一次精簡的盤面更新/);
  assert.equal(M.formatCountdown(42_000), '00:42');
  assert.equal(M.formatCountdown(3_661_000), '01:01:01');
  assert.equal(M.formatCountdown(2 * 86_400_000 + 1000), '2天 00:00:01');
  assert.equal(M.classifyError(Object.assign(new Error('a'), { name: 'AbortError' })), 'abort');
  assert.equal(M.classifyError(Object.assign(new Error('a'), { code: 'NOT_SIGNED_IN' })), 'fatal');
  assert.equal(M.classifyError(Object.assign(new Error('a'), { code: 'HELPER_ERROR' })), 'fatal');
  assert.equal(M.classifyError(new Error('API 請求失敗 (HTTP 401)')), 'fatal');
  assert.equal(M.classifyError(new Error('API 請求失敗 (HTTP 500)')), 'transient');
  assert.equal(M.classifyError(Object.assign(new Error('a'), { code: 'TIMEOUT' })), 'transient');
  const c = M.normalizeConfig({ enabled: 'yes', value: -3, unit: 'zzz', gate: 'x', movePct: -1, mode: 'q' });
  assert.deepEqual(c, M.defaultConfig());
});

test('S7-B deps.paper: every tick reads bars and syncs before the gate, also when the gate skips', async () => {
  const w = makeWorld();
  const log = [];
  const deps = {
    ...w.depsFor('A'),
    execOnChart: async (tool, params) => {
      log.push(tool === 'get_ohlcv_bars' ? `bars:${params.count}` : tool);
      if (tool === 'get_symbol_interval') return { status: 'ok', result: { symbol: 'BINANCE:BTCUSDT', interval: '60' } };
      return { status: 'ok', result: { bars: w.bars } };
    },
    paper: {
      getAccount: async () => ({ cursor: {} }),
      sync: async ({ symbol, interval, bars }) => {
        log.push('sync');
        return { ok: true, newest: { symbol, interval, barTime: bars[bars.length - 1].time } };
      },
      turnContext: async () => assert.fail('paper auto is off'),
    },
  };
  const m = M.createMonitor(deps);
  await m.init();
  await m.setConfig({ enabled: true, value: 10, unit: 'sec', gate: 'newBar' });
  await w.advance(10_000);
  assert.equal(w.runs.length, 1);
  log.length = 0;
  await w.advance(10_000);
  assert.equal(w.runs.length, 1, 'same bar: gate skips the AI call');
  assert.deepEqual(log, ['get_symbol_interval', 'bars:2', 'get_symbol_interval', 'sync']);
});
