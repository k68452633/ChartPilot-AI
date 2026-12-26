// S7：監控 ↔ 模擬帳戶 ↔ AI 回合。Run: node --test tests/ext/paper-wiring.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeChrome, endpointOf } from './fake-native.mjs';

const cli = { onPort: null };
installFakeChrome((p) => cli.onPort?.(p));

const M = await import('../../src/lib/monitor.js');
const { runAgentTurn } = await import('../../src/lib/agent.js');
const { COPILOT_TOOLS, PINE_TOOLS, createTurnToolExecutor } = await import('../../src/lib/tools.js');
const { createPaperRuntime, PAPER_TOOLS } = await import('../../src/lib/paper/tools.js');

const T0 = 1_700_000_000_000;
const NOW = T0 / 1000;
const HOUR = 3600;
const PAPER_NAMES = PAPER_TOOLS.map((t) => t.name);
const ORDER = { side: 'long', type: 'market', stop_loss: 90, qty: 1, method: 'smc', setup: 'test' };
const bar = (time, close = 100) => ({ time, open: close, high: close + 1, low: close - 1, close, volume: 1 });
const copy = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

function memStorage() {
  const data = {};
  return {
    data,
    onSet: null, // 測試用：寫入途中插入動作
    onGet: null, // 測試用：讀取途中插入動作（模擬 Stop）
    async get(keys) {
      await this.onGet?.();
      const out = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) if (k in data) out[k] = copy(data[k]);
      return out;
    },
    async set(o) {
      await this.onSet?.();
      for (const [k, v] of Object.entries(o)) data[k] = copy(v);
    },
  };
}

/** 監控器 ＋ 真的模擬帳戶執行期；AI 回合由 w.turn 腳本代替。 */
async function world(config = {}) {
  const w = {
    t: T0,
    chart: { symbol: 'X:AAA', interval: '60' },
    bars: [bar(NOW - 2 * HOUR), bar(NOW - HOUR), bar(NOW)],
    log: [],
    runs: [],
    turn: null, // async (opts) => void
    onExec: null, // (tool, params) => 覆寫回覆
  };
  const paperStorage = memStorage();
  w.paperStorage = paperStorage;
  w.paper = createPaperRuntime({ storage: paperStorage, now: () => Math.floor(w.t / 1000) });
  w.synced = [];
  const paperSpy = {
    ...w.paper,
    sync: async (input) => {
      w.log.push('sync');
      w.synced.push(input);
      return w.paper.sync(input);
    },
  };
  w.deps = {
    now: () => w.t,
    setInterval: () => 1,
    clearInterval: () => {},
    storage: memStorage(),
    getEndpoint: () => ({ protocol: 'openai' }),
    isEndpointConfigured: () => true,
    isUserBusy: () => w.busy,
    getChart: () => ({ connected: true, ...w.chart }),
    execOnChart: async (tool, params) => {
      w.log.push(tool === 'get_ohlcv_bars' ? `bars:${params.count}` : tool);
      const over = w.onExec?.(tool, params);
      if (over) return over;
      if (tool === 'get_symbol_interval') return { status: 'ok', result: { ...w.chart } };
      if (tool === 'get_ohlcv_bars') return { status: 'ok', result: { bars: w.bars.slice(-params.count) } };
      if (tool === 'take_screenshot') return { status: 'ok', result: { width: 8, height: 6 }, image: 'data:image/jpeg;base64,QUJD' };
      return { status: 'ok', result: {} };
    },
    runAgentTurn: async (opts) => {
      w.log.push('ai');
      w.runs.push(opts);
      await w.turn?.(opts);
      return { text: '結論' };
    },
    paper: paperSpy,
  };
  w.monitor = M.createMonitor(w.deps);
  const r = await w.monitor.setConfig({ enabled: true, value: 1, unit: 'day', paperAuto: true, ...config });
  assert.equal(r.ok, true);
  w.tick = async () => {
    await w.monitor.runTickNow();
    assert.equal(w.monitor.getStatus().lastError, null);
  };
  w.state = async () => w.paper.getAccount();
  w.open = async () => (await w.state()).orders.filter((o) => o.status === 'open');
  return w;
}

const promptOf = (opts) => opts.conversationHistory[0].text;

test('S7-B each tick syncs before the gate, even when the gate skips or the user is busy', async () => {
  const w = await world({ gate: 'newBar' });
  await w.tick();
  assert.equal(w.runs.length, 1);
  assert.ok(w.log.indexOf('sync') < w.log.indexOf('ai'));
  assert.deepEqual(w.log.slice(0, 4), ['get_symbol_interval', 'bars:2', 'get_symbol_interval', 'sync']);
  w.log.length = 0;
  w.t += 2 * HOUR * 1000; // 游標 closedDone = NOW-HOUR → 3 根 + 2
  await w.tick();
  assert.equal(w.runs.length, 1, 'gate skipped');
  assert.match(w.monitor.getStatus().skipReason, /新 K 線/);
  assert.deepEqual(w.log, ['get_symbol_interval', 'bars:5', 'get_symbol_interval', 'sync'], 'gate reuses the synced bars');
  w.busy = true;
  await w.tick();
  assert.equal(w.synced.length, 3);
  assert.equal(w.runs.length, 1);
});

test('S7-B bar count = since cursor + 2, capped at 500', () => {
  const ms = NOW * 1000;
  assert.equal(M.paperBarCount(undefined, '60', ms), 2);
  assert.equal(M.paperBarCount({ openDone: NOW, closedDone: NOW - HOUR }, '60', ms), 3);
  assert.equal(M.paperBarCount({ openDone: NOW - 3 * HOUR, closedDone: 0 }, '60', ms), 5);
  assert.equal(M.paperBarCount({ closedDone: NOW - 10_000 * HOUR }, '60', ms), 500);
  assert.equal(M.paperBarCount({ closedDone: NOW - HOUR }, '100R', ms), 500);
});

test('S7-C prompt and tools carry paper only when paper auto is on', async () => {
  const on = await world();
  await on.tick();
  const p = promptOf(on.runs[0]);
  assert.match(p, /【模擬交易帳戶 paper/);
  assert.match(p, /X:AAA 60/);
  assert.match(p, /stop_loss/);
  assert.match(p, /最多 3 次/);
  assert.match(p, /method 與 setup/);
  assert.match(p, /尚未收盤/);
  assert.deepEqual(on.runs[0].paper.tools.map((t) => t.name), PAPER_NAMES);

  const off = await world({ paperAuto: false });
  await off.tick();
  assert.equal(off.synced.length, 1, 'still synced');
  assert.equal('paper' in off.runs[0], false);
  assert.equal(
    promptOf(off.runs[0]),
    M.buildTickPrompt({ basePrompt: '', mode: 'replace', symbol: 'X:AAA', interval: '60', n: 1, lastConclusion: '' }),
  );
  assert.equal(M.defaultConfig().paperAuto, false);
});

test('the chart changes between the reads: nothing is booked, no paper tools, the prompt says so', async () => {
  const w = await world();
  w.onExec = (tool) => {
    if (tool !== 'get_ohlcv_bars') return null;
    w.chart = { symbol: 'X:BBB', interval: '60' };
    return null;
  };
  await w.tick();
  assert.equal(w.synced.length, 0);
  assert.equal(w.runs.length, 1);
  assert.equal('paper' in w.runs[0], false);
  assert.match(promptOf(w.runs[0]), /無法更新模擬帳戶.*圖表切換/);
  assert.match(w.monitor.getStatus().paperError.text, /切換/);
  assert.deepEqual((await w.state()).cursor, {});
});

test('a failed sync never stops the monitor: recorded, analysis goes on without paper tools', async () => {
  for (const break_ of [
    (w) => (w.deps.paper.sync = async () => ({ ok: false, error: '帳戶損毀' })),
    (w) => (w.deps.paper.sync = async () => Promise.reject(new Error('帳戶損毀'))),
    (w) => (w.deps.paper.getAccount = async () => Promise.reject(new Error('帳戶損毀'))),
    (w) => (w.onExec = (tool) => (tool === 'get_ohlcv_bars' ? { status: 'error', result: { error: '帳戶損毀' } } : null)),
    (w) => (w.deps.paper.turnContext = async () => Promise.reject(new Error('帳戶損毀'))),
  ]) {
    const w = await world();
    break_(w);
    for (let i = 0; i < 4; i++) await w.tick();
    assert.equal(w.runs.length, 4);
    assert.equal(w.monitor.getStatus().enabled, true);
    assert.equal('paper' in w.runs[3], false);
    assert.match(promptOf(w.runs[3]), /無法更新模擬帳戶（帳戶損毀）.*沒有 paper 工具/);
    assert.equal(w.monitor.getStatus().paperError.text, '帳戶損毀');
  }
});

test('bars older than what the account already processed (replay): no paper tools', async () => {
  const w = await world();
  await w.tick();
  w.bars = [bar(NOW - 50 * HOUR), bar(NOW - 49 * HOUR)];
  await w.tick();
  assert.equal('paper' in w.runs[1], false);
  assert.match(promptOf(w.runs[1]), /回放/);
});

test('order limit counts per tick', async () => {
  const w = await world();
  const results = [];
  w.turn = async (o) => {
    for (let i = 0; i < 4; i++) results.push(await o.paper.exec('paper_place_order', ORDER));
  };
  await w.tick();
  assert.deepEqual(results.map((r) => r.status), ['ok', 'ok', 'ok', 'error']);
  assert.match(results[3].result.error, /maxOrdersPerTurn=3/);
  results.length = 0;
  w.turn = async (o) => {
    for (const x of await w.open()) results.push(await o.paper.exec('paper_cancel_order', { id: x.id }));
  };
  await w.tick();
  assert.deepEqual(results.map((r) => r.status), ['ok', 'ok', 'ok'], 'a new tick has a new budget');
});

test('S7-D set_study_inputs and tune_inputs are blocked; the message fits every blocked tool', async () => {
  const w = await world();
  await w.tick();
  const o = w.runs[0];
  const exec = createTurnToolExecutor({ execOnChart: o.execOnChart });
  w.log.length = 0;
  for (const tool of ['set_study_inputs', 'tune_inputs', 'change_symbol', 'set_resolution']) {
    for (const r of [await o.execOnChart(tool, {}), ...(tool === 'change_symbol' ? [] : [await exec(tool, {})])]) {
      assert.equal(r.status, 'error', tool);
      assert.ok(r.result.error.includes(tool));
      assert.match(r.result.error, /指標與策略參數/);
    }
  }
  assert.deepEqual(w.log, []);
});

test('S7-E paused: place and modify return an error; cancel and close stay allowed (engine rule)', async () => {
  const w = await world();
  let placed;
  w.turn = async (o) => (placed = await o.paper.exec('paper_place_order', { ...ORDER, type: 'limit', price: 95 }));
  await w.tick();
  await w.paper.setPaused(true);
  const out = {};
  w.turn = async (o) => {
    const id = placed.result.order.id;
    out.place = await o.paper.exec('paper_place_order', ORDER);
    out.modify = await o.paper.exec('paper_modify', { id, price: 94 });
    out.cancel = await o.paper.exec('paper_cancel_order', { id });
  };
  await w.tick();
  assert.match(out.place.result.error, /paused/);
  assert.match(out.modify.result.error, /paused/);
  assert.equal(out.cancel.status, 'ok');
  assert.match(promptOf(w.runs[1]), /已暫停/);
});

test('Stop during a tick: no order after the abort', async () => {
  const w = await world();
  let r;
  w.turn = async (o) => {
    await w.monitor.setConfig({ enabled: false });
    r = await o.paper.exec('paper_place_order', ORDER);
  };
  await w.tick();
  assert.equal(r.status, 'error');
  assert.equal((await w.state()).orders.length, 0);
});

test('Stop while the chart check before an order is pending: not placed', async () => {
  const w = await world();
  let r;
  w.turn = async (o) => {
    w.onExec = (tool) => {
      if (tool === 'get_symbol_interval') void w.monitor.setConfig({ enabled: false });
      return null;
    };
    r = await o.paper.exec('paper_place_order', ORDER);
  };
  await w.tick();
  assert.equal(r.status, 'error');
  assert.equal((await w.state()).orders.length, 0);
});

test('Stop before the write starts: nothing is written', async () => {
  const w = await world();
  let r;
  w.turn = async (o) => {
    w.paperStorage.onGet = () => {
      w.paperStorage.onGet = null;
      void w.monitor.setConfig({ enabled: false });
    };
    r = await o.paper.exec('paper_place_order', ORDER);
  };
  await w.tick();
  assert.equal(r.status, 'error');
  assert.deepEqual((await w.state()).orders, []);
});

test('Stop while the order is being written: the order is cancelled and never fills', async () => {
  const w = await world();
  let r;
  w.turn = async (o) => {
    w.paperStorage.onSet = () => {
      w.paperStorage.onSet = null;
      void w.monitor.setConfig({ enabled: false });
    };
    r = await o.paper.exec('paper_place_order', ORDER);
  };
  await w.tick();
  assert.equal(r.status, 'error');
  assert.match(r.result.error, /撤銷/);
  await w.paper.sync({ ...w.chart, bars: [bar(NOW), bar(NOW + HOUR), bar(NOW + 2 * HOUR)], nowSec: NOW + 3 * HOUR });
  const s = await w.state();
  assert.deepEqual([s.positions.length, s.fills.length], [0, 0]);
  assert.deepEqual(s.orders.map((o) => o.status), ['cancelled']);
});

test('chart switched during the AI turn, paper auto switched off, or the tick is over: no write', async () => {
  const w = await world();
  const got = [];
  let late;
  w.turn = async (o) => {
    late = o.paper;
    w.chart = { symbol: 'X:BBB', interval: '60' };
    got.push(await o.paper.exec('paper_place_order', ORDER));
    w.chart = { symbol: 'X:AAA', interval: '60' };
    got.push(await o.paper.exec('paper_place_order', ORDER)); // 換回來也不放行
    got.push(await o.paper.exec('paper_get_account', {}));
  };
  await w.tick();
  assert.deepEqual(got.map((x) => x.status), ['error', 'error', 'ok']);
  assert.match(got[0].result.error, /X:AAA 60/);
  w.turn = async (o) => {
    await w.monitor.setConfig({ paperAuto: false });
    got.push(await o.paper.exec('paper_place_order', ORDER));
  };
  await w.tick();
  assert.equal(got[3].status, 'error');
  assert.equal((await late.exec('paper_place_order', ORDER)).status, 'error');
  assert.equal((await w.state()).orders.length, 0);
});

test('the prompt and orders use the synced chart, not a stale side panel state', async () => {
  const w = await world();
  w.deps.getChart = () => ({ connected: true, symbol: 'X:OLD', interval: '5' });
  await w.tick();
  assert.match(promptOf(w.runs[0]), /X:AAA 60/);
  assert.deepEqual(w.runs[0].chartContext, { symbol: 'X:AAA', interval: '60' });
});

test('S7-F attachShot puts exactly one screenshot on the tick user message', async () => {
  const on = await world({ attachShot: true });
  await on.tick();
  assert.equal(on.runs[0].conversationHistory.length, 1);
  assert.deepEqual(on.runs[0].conversationHistory[0].images, ['data:image/jpeg;base64,QUJD']);
  const off = await world();
  await off.tick();
  assert.equal('images' in off.runs[0].conversationHistory[0], false);
  assert.equal(off.log.includes('take_screenshot'), false);
  const bad = await world({ attachShot: true });
  bad.onExec = (tool) => (tool === 'take_screenshot' ? { status: 'error', result: { error: 'x' } } : null);
  await bad.tick();
  assert.equal('images' in bad.runs[0].conversationHistory[0], false);
});

// ── runAgentTurn（API 與 CLI 路徑）──

function fakePaper() {
  const calls = [];
  return {
    calls,
    tools: PAPER_TOOLS,
    exec: async (name, args) => {
      calls.push([name, args]);
      return { status: 'ok', result: { order: { id: 'o1' } } };
    },
  };
}

/** 模型第一輪呼叫 call，第二輪回文字；回傳送出的工具清單與圖表指令。 */
async function apiTurn({ call = 'paper_get_account', ...opts }) {
  const bodies = [];
  const chartCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const message =
      bodies.length === 1
        ? { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: call, arguments: '{"side":"long"}' } }] }
        : { role: 'assistant', content: '完成' };
    return new Response(JSON.stringify({ choices: [{ message, finish_reason: 'stop' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    await runAgentTurn({
      endpoint: { id: 'e1', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm' },
      conversationHistory: [{ role: 'user', text: 'hi' }],
      autoVerifyPine: false,
      execOnChart: async (tool) => {
        chartCalls.push(tool);
        return { status: 'ok', result: {} };
      },
      ...opts,
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  return { tools: bodies[0].tools.map((t) => t.function.name), chartCalls };
}

test('S7-A runAgentTurn: paper tools are added and routed to paper.exec; without paper nothing changes', async () => {
  const paper = fakePaper();
  const on = await apiTurn({ paper, call: 'paper_place_order' });
  const chat = await apiTurn({});
  assert.deepEqual(on.tools, [...chat.tools, ...PAPER_NAMES]);
  assert.deepEqual(paper.calls, [['paper_place_order', { side: 'long' }]]);
  assert.deepEqual(on.chartCalls.filter((t) => t.startsWith('paper_')), []);

  // 沒有 paper：與原本相同（Copilot 工具＋自我學習工具）
  assert.deepEqual(chat.tools, [...COPILOT_TOOLS.map((t) => t.name), 'record_forecast']);

  const pine = await apiTurn({ paper: fakePaper(), mode: 'pine' });
  assert.deepEqual(pine.tools, PINE_TOOLS.map((t) => t.name));
});

test('aborted turn: the executor does not reach paper.exec', async () => {
  const paper = fakePaper();
  const exec = createTurnToolExecutor({ execOnChart: async () => ({}), paper, signal: AbortSignal.abort() });
  assert.equal((await exec('paper_place_order', {})).status, 'error');
  assert.equal(paper.calls.length, 0);
});

test('CLI mode: paper tools are sent to the helper and executed by paper.exec', async () => {
  const paper = fakePaper();
  let start;
  let reply;
  cli.onPort = (p) => {
    p.onSend = (m) => {
      if (m.type === 'start') {
        start = m;
        queueMicrotask(() => p.emit({ type: 'toolCall', turnId: m.turnId, callId: 'c1', name: 'paper_place_order', args: ORDER }));
      } else if (m.type === 'toolResult') {
        reply = m;
        queueMicrotask(() => {
          p.emit({ type: 'textDelta', turnId: m.turnId, text: '完成' });
          p.emit({ type: 'done', turnId: m.turnId, stopReason: 'end_turn' });
        });
      }
    };
  };
  const out = await runAgentTurn({
    endpoint: endpointOf(),
    conversationHistory: [{ role: 'user', text: 'tick', images: ['data:image/jpeg;base64,QUJD'] }],
    execOnChart: async () => ({ status: 'ok', result: {} }),
    paper,
  });
  cli.onPort = null;
  assert.equal(out.text, '完成');
  for (const name of PAPER_NAMES) assert.ok(start.tools.some((t) => t.name === name), name);
  assert.equal(start.images.length, 1);
  assert.deepEqual(paper.calls, [['paper_place_order', ORDER]]);
  assert.equal(reply.isError, false);
  assert.deepEqual(reply.result, { order: { id: 'o1' } });
});

test('bars that belong to another symbol or interval are never booked', async () => {
  for (const own of [{ symbol: 'X:BBB', interval: '60' }, { symbol: 'X:AAA', interval: '15' }]) {
    const w = await world();
    let asked;
    w.onExec = (tool, params) => {
      if (tool !== 'get_ohlcv_bars') return null;
      asked = params.for_sync;
      return { status: 'ok', result: { bars: w.bars, ...own } };
    };
    await w.tick();
    assert.equal(asked, true);
    assert.deepEqual(w.synced, []);
    assert.match(w.monitor.getStatus().paperError.text, /切換/);
  }
});

// ── 兩個視窗共用同一份儲存空間 ──
async function twoWindows() {
  const { createMonitor: create } = await import('../../src/lib/monitor.js');
  const { createPaperRuntime: runtime } = await import('../../src/lib/paper/tools.js');
  const data = {};
  const listeners = new Set();
  const w = { ms: 6_000_000, data, events: true, beforePaperWrite: null };
  const storage = {
    async get(keys) {
      return structuredClone(Object.fromEntries([].concat(keys).filter((k) => k in data).map((k) => [k, data[k]])));
    },
    async set(o) {
      if ('cp_paper_account' in o && w.beforePaperWrite) {
        const hook = w.beforePaperWrite;
        w.beforePaperWrite = null;
        await hook();
      }
      Object.assign(data, structuredClone(o));
      if (w.events) for (const fn of [...listeners]) fn(Object.fromEntries(Object.keys(o).map((k) => [k, { newValue: o[k] }])));
    },
    onChanged: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
  };
  const bars = () => Array.from({ length: 5 }, (_, i) => ({ time: Math.floor(w.ms / 60000) * 60 - 60 * (4 - i), open: 100, high: 101, low: 99, close: 100 }));
  w.open = (owner) => {
    const win = { ai: async () => ({ text: 'ok' }), turns: [] };
    win.paper = runtime({ storage, now: () => Math.ceil(w.ms / 1000) });
    win.m = create({
      storage, owner, now: () => w.ms, setInterval: (fn) => ((win.beat = fn), 1), clearInterval: () => {},
      getEndpoint: () => ({ id: 1 }), getChart: () => ({ connected: true, symbol: 'A', interval: '1' }),
      execOnChart: async (t) => ({ status: 'ok', result: t === 'get_ohlcv_bars' ? { bars: bars(), symbol: 'A', interval: '1' } : { symbol: 'A', interval: '1' } }),
      paper: win.paper, runAgentTurn: async (req) => (win.turns.push(req), win.ai(req)),
      getSessions: async () => [], upsertSession: async () => {}, resolvePrompt: async () => 'p', errorText: String,
    });
    return win;
  };
  return w;
}
const settle = () => new Promise((r) => setTimeout(r, 20));
const MARKET = { side: 'long', type: 'market', qty: 1, stop_loss: 90, method: 'sr' };

for (const patch of [{ enabled: false }, { paperAuto: false }]) {
  for (const during of ['turn', 'write']) {
    for (const events of [true, false]) {
      test(`two windows: ${JSON.stringify(patch)} in B during A's ${during} leaves no live order (events ${events})`, async () => {
        const w = await twoWindows();
        w.events = events;
        const a = w.open('A');
        const b = w.open('B');
        await a.m.init();
        await b.m.init();
        await a.m.setConfig({ paperAuto: true, enabled: true });
        await settle();
        let out;
        a.ai = async (req) => {
          if (during === 'turn') await b.m.setConfig(patch);
          else w.beforePaperWrite = () => b.m.setConfig(patch);
          out = await req.paper.exec('paper_place_order', MARKET);
          return { text: 'ok' };
        };
        await a.m.runTickNow();
        assert.equal(out.status, 'error');
        const state = await a.paper.getAccount();
        assert.deepEqual(state.orders.filter((o) => o.status === 'open' && !o.pending?.cancel), []);
      });
    }
  }
}

test('two windows: a stale window never brings back settings changed elsewhere', async () => {
  const w = await twoWindows();
  w.events = false; // 連通知都沒收到的最壞情況
  const a = w.open('A');
  const b = w.open('B');
  await a.m.setConfig({ paperAuto: true });
  await a.m.init();
  await b.m.init();
  await a.m.setConfig({ paperAuto: false });
  await b.m.setConfig({ enabled: true });
  assert.equal(w.data.cp_monitor.paperAuto, false);
  assert.equal(b.m.getConfig().paperAuto, false);
});

test('two windows: B shows changes at once, stands by, and does not take the lease from A', async () => {
  const w = await twoWindows();
  const a = w.open('A');
  const b = w.open('B');
  await a.m.init();
  await b.m.init();
  await a.m.setConfig({ enabled: true, paperAuto: true });
  a.beat();
  await settle();
  assert.equal(b.m.getConfig().paperAuto, true);
  assert.equal(b.m.getStatus().blocked, true);
  w.ms += 6000;
  a.beat();
  b.beat();
  await settle();
  assert.equal(w.data.cp_monitor_state.lease.owner, 'A');
  assert.equal(b.m.getStatus().blocked, true);
  await a.m.setConfig({ enabled: false });
  await settle();
  assert.equal(b.m.isActive(), false);
  assert.equal(b.m.getConfig().enabled, false);
});

test('two windows: an edit in A at the same instant as Stop in B loses neither', { skip: !globalThis.navigator?.locks?.request }, async () => {
  for (let i = 0; i < 20; i++) {
    const w = await twoWindows();
    const a = w.open('A');
    const b = w.open('B');
    await a.m.init();
    await b.m.init();
    await a.m.setConfig({ enabled: true, paperAuto: true });
    await Promise.all(i % 2 ? [a.m.setConfig({ value: 7 }), b.m.setConfig({ enabled: false })] : [b.m.setConfig({ enabled: false }), a.m.setConfig({ value: 7 })]);
    assert.equal(w.data.cp_monitor.enabled, false);
    assert.equal(w.data.cp_monitor.value, 7);
  }
});
