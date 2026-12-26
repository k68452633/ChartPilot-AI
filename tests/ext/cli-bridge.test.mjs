// B4-B8, B10 + testCliConnection, with a mocked chrome.runtime.connectNative. Run: node --test tests/ext/*.test.mjs
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeChrome, tick, endpointOf } from './fake-native.mjs';

const B = await import('../../src/lib/cli-bridge.js');
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const TOOLS = [
  { name: 'get_ohlcv_bars', description: 'bars', parameters: { type: 'object', properties: { n: { type: 'number' } } }, extra: 'dropped' },
  { name: 'draw_hline', description: 'line', parameters: { type: 'object', properties: {} } },
];

function recorder() {
  const ev = [];
  return {
    ev,
    cbs: {
      onPhase: (p) => ev.push(['phase', p]),
      onThinkingDelta: (d) => ev.push(['think', d]),
      onTextDelta: (d) => ev.push(['text', d]),
      onToolStart: (t) => ev.push(['toolStart', t]),
      onToolEnd: (t) => ev.push(['toolEnd', t]),
    },
  };
}

/** run a scripted helper: script(p, startMsg) gets called when the start message arrives */
function scripted(script) {
  return installFakeChrome((p) => {
    p.onSend = (m) => {
      if (m.type === 'start' || m.type === 'test') queueMicrotask(() => script(p, m));
    };
  });
}

test('B4 start message per P2; callbacks in message order; toolResult echoes callId; text == concat of deltas', async () => {
  const ports = scripted(async (p, start) => {
    const t = start.turnId;
    p.emit({ type: 'ready', turnId: t, vendor: 'claude', cliVersion: '2.1.201', cliPath: 'C:/x/claude.exe' });
    p.emit({ type: 'thinkingDelta', turnId: t, text: 'hmm ' });
    p.emit({ type: 'thinkingDelta', turnId: t, text: 'ok' });
    p.emit({ type: 'textDelta', turnId: t, text: '先讀 K 線。' });
    p.emit({ type: 'toolCall', turnId: t, callId: 'call-1', name: 'get_ohlcv_bars', args: { n: 5 } });
    await new Promise((r) => { const prev = p.onSend; p.onSend = (m) => { prev(m); if (m.type === 'toolResult') r(); }; });
    p.emit({ type: 'textDelta', turnId: t, text: '完成。' });
    p.emit({ type: 'done', turnId: t, stopReason: 'end_turn', imageDropped: false, usage: { inputTokens: 1, outputTokens: 2 } });
  });
  const { ev, cbs } = recorder();
  const executed = [];
  const r = await B.runCliToolLoop({
    endpoint: endpointOf({ reasoningEffort: 'xhigh' }),
    systemPrompt: 'SYS',
    history: [{ role: 'user', text: '分析' }],
    tools: TOOLS,
    executeTool: async (name, args) => { executed.push([name, args]); return { status: 'ok', result: { bars: [1, 2] } }; },
    getLabel: (n) => `L:${n}`,
    ...cbs,
  });

  assert.equal(ports.length, 1);
  assert.equal(ports[0].name, 'com.chartpilot.helper');
  const start = ports[0].sent[0];
  assert.deepEqual(Object.keys(start).sort(), ['bypassLocalProxy', 'effort', 'images', 'limits', 'model', 'prompt', 'systemPrompt', 'tools', 'turnId', 'type', 'v', 'vendor']);
  assert.equal(start.v, 1);
  assert.equal(start.type, 'start');
  assert.match(start.turnId, UUID);
  assert.equal(start.vendor, 'claude');
  assert.equal(start.model, 'claude-opus-5-6'); // blank model -> vendor default (D2)
  assert.equal(start.effort, 'xhigh');
  assert.equal(start.systemPrompt, 'SYS');
  assert.equal(start.prompt, '分析');
  assert.deepEqual(start.images, []);
  assert.deepEqual(start.tools, TOOLS.map(({ name, description, parameters }) => ({ name, description, parameters })));
  assert.deepEqual(start.limits, { maxToolCalls: 3000, turnTimeoutMs: 86400000, toolTimeoutMs: 300000 });

  assert.deepEqual(ev, [
    ['phase', '啟動本機 CLI'],
    ['phase', 'AI 思考中'],
    ['think', 'hmm '],
    ['phase', 'AI 深度思考中（已思考 4 字）'], // throttled (700 ms): the 2nd delta emits no phase
    ['think', 'ok'],
    ['text', '先讀 K 線。'],
    ['toolStart', { id: 'call-1', name: 'get_ohlcv_bars', label: 'L:get_ohlcv_bars', args: { n: 5 } }],
    ['phase', 'AI 根據工具結果繼續處理'], // forced right after the tool result
    ['toolEnd', { id: 'call-1', name: 'get_ohlcv_bars', label: 'L:get_ohlcv_bars', status: 'ok', result: { bars: [1, 2] } }],
    ['text', '\n\n'],
    ['text', '完成。'],
  ]);
  assert.deepEqual(executed, [['get_ohlcv_bars', { n: 5 }]]);
  const tr = ports[0].sent[1];
  assert.deepEqual(tr, { type: 'toolResult', turnId: start.turnId, callId: 'call-1', isError: false, result: { bars: [1, 2] } });

  assert.equal(r.text, ev.filter((e) => e[0] === 'text').map((e) => e[1]).join(''));
  assert.equal(r.thinking, 'hmm ok');
  assert.equal(r.stopReason, 'end_turn');
  assert.equal(ports[0].disconnected, true, 'disconnected after done');
});

test('B4 model: endpoint model wins; codex default model fills blank; effort fallback', async () => {
  const ports = scripted((p, s) => p.emit({ type: 'done', turnId: s.turnId, stopReason: 'end_turn', imageDropped: false }));
  const h = [{ role: 'user', text: 'x' }];
  await B.runCliToolLoop({ endpoint: endpointOf({ cliVendor: 'codex' }), systemPrompt: '', history: h, executeTool: async () => ({}) });
  await B.runCliToolLoop({ endpoint: endpointOf({ cliVendor: 'claude', model: 'opus', reasoningEffort: 'weird' }), systemPrompt: '', history: h, executeTool: async () => ({}) });
  assert.equal(ports[0].sent[0].vendor, 'codex');
  assert.equal(ports[0].sent[0].model, 'gpt-6-luna');
  assert.equal(ports[1].sent[0].model, 'opus');
  assert.equal(ports[1].sent[0].effort, 'high');
  assert.deepEqual(ports[1].sent[0].tools, []);
});

test('B4 tool results: error status -> isError; missing result -> {ok}; >16 MB -> isError; serial execution', async () => {
  const ports = scripted((p, s) => {
    const t = s.turnId;
    p.emit({ type: 'toolCall', turnId: t, callId: 'a', name: 'bad', args: {} });
    p.emit({ type: 'toolCall', turnId: t, callId: 'b', name: 'nores', args: {} });
    p.emit({ type: 'toolCall', turnId: t, callId: 'c', name: 'huge', args: {} });
    p.emit({ type: 'toolCall', turnId: t, callId: 'd', name: 'boom', args: {} });
    const prev = p.onSend;
    let n = 0;
    p.onSend = (m) => { prev(m); if (m.type === 'toolResult' && ++n === 4) p.emit({ type: 'done', turnId: t, stopReason: 'end_turn', imageDropped: false }); };
  });
  const order = [];
  const { cbs } = recorder();
  await B.runCliToolLoop({
    endpoint: endpointOf(), systemPrompt: '', history: [{ role: 'user', text: 'x' }], tools: [],
    onToolStart: (t) => order.push('start:' + t.id), onToolEnd: (t) => order.push(`end:${t.id}:${t.status}`),
    executeTool: async (name) => {
      await tick(name === 'bad' ? 15 : 0);
      if (name === 'bad') return { status: 'error', result: { error: 'nope' } };
      if (name === 'nores') return { status: 'ok' };
      if (name === 'huge') return { status: 'ok', result: { blob: 'x'.repeat(17 * 1024 * 1024) } };
      throw new Error('kaboom');
    },
  });
  assert.deepEqual(order, ['start:a', 'end:a:error', 'start:b', 'end:b:ok', 'start:c', 'end:c:ok', 'start:d', 'end:d:error']);
  const res = Object.fromEntries(ports[0].sent.filter((m) => m.type === 'toolResult').map((m) => [m.callId, m]));
  assert.deepEqual([res.a.isError, res.a.result], [true, { error: 'nope' }]);
  assert.deepEqual([res.b.isError, res.b.result], [false, { ok: true }]);
  assert.equal(res.c.isError, true);
  assert.match(res.c.result.error, /16 MB/);
  assert.deepEqual([res.d.isError, res.d.result], [true, { error: 'kaboom' }]);
  void cbs;
});

test('B5 text, tool, text -> separator (and none when not needed)', async () => {
  async function run(first, second, toolFirst = false) {
    scripted(async (p, s) => {
      const t = s.turnId;
      if (!toolFirst) p.emit({ type: 'textDelta', turnId: t, text: first });
      p.emit({ type: 'toolCall', turnId: t, callId: 'k', name: 'x', args: {} });
      await new Promise((r) => { const prev = p.onSend; p.onSend = (m) => { prev(m); if (m.type === 'toolResult') r(); }; });
      p.emit({ type: 'textDelta', turnId: t, text: second });
      p.emit({ type: 'textDelta', turnId: t, text: '!' });
      p.emit({ type: 'done', turnId: t, stopReason: 'end_turn', imageDropped: false });
    });
    const { ev, cbs } = recorder();
    const r = await B.runCliToolLoop({ endpoint: endpointOf(), systemPrompt: '', history: [{ role: 'user', text: 'x' }], executeTool: async () => ({ status: 'ok', result: {} }), ...cbs });
    assert.equal(r.text, ev.filter((e) => e[0] === 'text').map((e) => e[1]).join(''));
    return r.text;
  }
  assert.equal(await run('A', 'B'), 'A\n\nB!');
  assert.equal(await run('A\n', 'B'), 'A\n\nB!');
  assert.equal(await run('A\n\n', 'B'), 'A\n\nB!');
  assert.equal(await run('', 'B', true), 'B!', 'no separator when nothing was said before the tool');
});

test('B6 error message -> Error with .code/.message/.detail; helper errors pass through', async () => {
  scripted((p, s) => p.emit({ type: 'error', turnId: s.turnId, code: 'NOT_SIGNED_IN', message: '尚未登入 Claude Code', detail: 'stderr: please login' }));
  await assert.rejects(
    B.runCliToolLoop({ endpoint: endpointOf(), systemPrompt: '', history: [{ role: 'user', text: 'x' }], executeTool: async () => ({}) }),
    (e) => e instanceof Error && e.code === 'NOT_SIGNED_IN' && e.message === '尚未登入 Claude Code' && e.detail === 'stderr: please login',
  );
  const ports = scripted((p, s) => p.emit({ type: 'error', turnId: null, code: 'CLI_ERROR', message: 'm', detail: '' }));
  await assert.rejects(B.runCliToolLoop({ endpoint: endpointOf(), systemPrompt: '', history: [{ role: 'user', text: 'x' }], executeTool: async () => ({}) }), (e) => e.code === 'CLI_ERROR');
  assert.equal(ports[0].disconnected, true);
});

test('B6 early disconnect -> HELPER_MISSING / HELPER_FORBIDDEN / HELPER_ERROR (lastError)', async () => {
  const cases = [
    ['Specified native messaging host not found.', 'HELPER_MISSING', '未安裝 helper，請執行 install.ps1'],
    ['Access to the specified native messaging host is forbidden.', 'HELPER_FORBIDDEN', 'ID 未授權，請重跑 install.ps1'],
    ['Native host has exited.', 'HELPER_ERROR', 'helper 未啟動或異常結束'],
    [undefined, 'HELPER_ERROR', 'helper 未啟動或異常結束'],
  ];
  for (const [lastErr, code, message] of cases) {
    installFakeChrome((p) => { p.onSend = () => queueMicrotask(() => p.drop(lastErr)); });
    await assert.rejects(
      B.runCliToolLoop({ endpoint: endpointOf(), systemPrompt: '', history: [{ role: 'user', text: 'x' }], executeTool: async () => ({}) }),
      (e) => e.code === code && e.message === message && (lastErr ? e.detail === lastErr : true),
      String(lastErr),
    );
  }
  // connectNative itself throwing (e.g. missing permission)
  installFakeChrome();
  chrome.runtime.connectNative = () => { throw new Error('Native host not found'); };
  await assert.rejects(B.runCliToolLoop({ endpoint: endpointOf(), systemPrompt: '', history: [{ role: 'user', text: 'x' }], executeTool: async () => ({}) }), (e) => e.code === 'HELPER_MISSING');
});

test('B6 disconnect after done is not an error; disconnect during a running tool rejects at once', async () => {
  const ports = scripted((p, s) => {
    p.emit({ type: 'textDelta', turnId: s.turnId, text: 'hi' });
    p.emit({ type: 'done', turnId: s.turnId, stopReason: 'end_turn', imageDropped: false });
    p.drop('Native host has exited.');
  });
  const r = await B.runCliToolLoop({ endpoint: endpointOf(), systemPrompt: '', history: [{ role: 'user', text: 'x' }], executeTool: async () => ({}) });
  assert.equal(r.text, 'hi');
  void ports;

  let port;
  installFakeChrome((p) => {
    port = p;
    p.onSend = (m) => { if (m.type === 'start') queueMicrotask(() => p.emit({ type: 'toolCall', turnId: m.turnId, callId: 'z', name: 'slow', args: {} })); };
  });
  let release;
  const gate = new Promise((res) => { release = res; });
  const pr = B.runCliToolLoop({ endpoint: endpointOf(), systemPrompt: '', history: [{ role: 'user', text: 'x' }], executeTool: () => gate });
  await flush();
  port.drop('Native host has exited.');
  await assert.rejects(pr, (e) => e.code === 'HELPER_ERROR'); // settles while the tool is still pending
  release({ status: 'ok', result: {} });
  await flush();
  assert.deepEqual(port.sent.map((m) => m.type), ['start'], 'no toolResult posted to a dead port');
});

test('B7 abort -> cancel sent, AbortError, disconnected (after helper done, or after 3 s)', async () => {
  // (a) helper answers the cancel with done(cancelled): port closed right away
  let port;
  installFakeChrome((p) => {
    port = p;
    p.onSend = (m) => {
      if (m.type === 'start') queueMicrotask(() => p.emit({ type: 'ready', turnId: m.turnId, vendor: 'claude', cliVersion: '1', cliPath: 'c' }));
      if (m.type === 'cancel') queueMicrotask(() => p.emit({ type: 'done', turnId: m.turnId, stopReason: 'cancelled', imageDropped: false }));
    };
  });
  const ctl = new AbortController();
  const pr = B.runCliToolLoop({ endpoint: endpointOf(), systemPrompt: '', history: [{ role: 'user', text: 'x' }], signal: ctl.signal, executeTool: async () => ({}) });
  await flush();
  ctl.abort();
  await assert.rejects(pr, (e) => e.name === 'AbortError');
  const turnId = port.sent[0].turnId;
  assert.deepEqual(port.sent[1], { type: 'cancel', turnId });
  await flush();
  assert.equal(port.disconnected, true);

  // (b) helper silent: forced disconnect after 3 s
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    installFakeChrome((p) => { port = p; });
    const ctl2 = new AbortController();
    const pr2 = B.runCliToolLoop({ endpoint: endpointOf(), systemPrompt: '', history: [{ role: 'user', text: 'x' }], signal: ctl2.signal, executeTool: async () => ({}) });
    ctl2.abort();
    await assert.rejects(pr2, (e) => e.name === 'AbortError');
    assert.equal(port.sent.at(-1).type, 'cancel');
    assert.equal(port.disconnected, false, 'still open during the 3 s grace');
    mock.timers.tick(2999);
    assert.equal(port.disconnected, false);
    mock.timers.tick(1);
    assert.equal(port.disconnected, true);
  } finally {
    mock.timers.reset();
  }

  // (c) already aborted: never connects
  const ports = installFakeChrome();
  const c3 = new AbortController();
  c3.abort();
  await assert.rejects(B.runCliToolLoop({ endpoint: endpointOf(), systemPrompt: '', history: [], signal: c3.signal, executeTool: async () => ({}) }), (e) => e.name === 'AbortError');
  assert.equal(ports.length, 0);
});

test('B7 abort while a tool is running: no toolResult posted after cancel', async () => {
  let port;
  installFakeChrome((p) => {
    port = p;
    p.onSend = (m) => { if (m.type === 'start') queueMicrotask(() => p.emit({ type: 'toolCall', turnId: m.turnId, callId: 'q', name: 'slow', args: {} })); };
  });
  let release;
  const gate = new Promise((r) => { release = r; });
  const ctl = new AbortController();
  const pr = B.runCliToolLoop({ endpoint: endpointOf(), systemPrompt: '', history: [{ role: 'user', text: 'x' }], signal: ctl.signal, executeTool: () => gate });
  await flush();
  ctl.abort();
  await assert.rejects(pr, (e) => e.name === 'AbortError');
  release({ status: 'ok', result: {} });
  await flush();
  assert.deepEqual(port.sent.map((m) => m.type), ['start', 'cancel']);
});

test('B8 buildCliPrompt: one message / many messages / images / non-chat items', () => {
  assert.deepEqual(B.buildCliPrompt([{ role: 'user', text: 'hello' }]), { prompt: 'hello', images: [] });
  assert.deepEqual(B.buildCliPrompt([]), { prompt: '', images: [] });
  const many = B.buildCliPrompt([
    { role: 'user', text: 'q1' },
    { role: 'assistant', text: 'a1', toolCalls: [{ id: 1, name: 'x', args: {} }] },
    { role: 'tool_results', results: [{ id: 1, name: 'x', result: {} }] },
    { role: 'assistant', text: '' },
    { role: 'user', text: 'q2' },
  ]);
  assert.equal(many.prompt, '<history>\n[user] q1\n[assistant] a1\n</history>\n\nq2');
  assert.deepEqual(many.images, []);

  const img = 'data:image/png;base64,QUJD';
  const withImg = B.buildCliPrompt([
    { role: 'user', text: 'old chart', image: 'data:image/jpeg;base64,SUdH' },
    { role: 'assistant', text: 'seen' },
    { role: 'user', text: 'new chart', image: img },
  ]);
  assert.equal(withImg.prompt, '<history>\n[user] old chart [image]\n[assistant] seen\n</history>\n\nnew chart');
  assert.deepEqual(withImg.images, [{ mediaType: 'image/png', base64: 'QUJD' }]);

  const single = B.buildCliPrompt([{ role: 'user', text: 'solo', image: img }]);
  assert.equal(single.prompt, 'solo');
  assert.deepEqual(single.images, [{ mediaType: 'image/png', base64: 'QUJD' }]);
});

test('B8 buildCliPrompt: 300,000-char cap drops the oldest history first', () => {
  const h = [];
  for (let i = 0; i < 12; i++) {
    h.push({ role: 'user', text: `U${i}:` + 'u'.repeat(50000) });
    h.push({ role: 'assistant', text: `A${i}:` + 'a'.repeat(50000) });
  }
  h.push({ role: 'user', text: 'LAST QUESTION' });
  const { prompt } = B.buildCliPrompt(h);
  assert.ok(prompt.length <= 300000, `len ${prompt.length}`);
  assert.ok(prompt.endsWith('</history>\n\nLAST QUESTION'));
  assert.ok(prompt.includes('A11:'), 'newest history kept');
  assert.ok(!prompt.includes('U0:'), 'oldest history dropped');
  // a single huge last message is truncated to the cap
  const big = B.buildCliPrompt([{ role: 'user', text: 'z'.repeat(400000) }]);
  assert.equal(big.prompt.length, 300000);
});

test('B10 imageDropped / limit notices', async () => {
  async function run(done) {
    scripted((p, s) => { p.emit({ type: 'textDelta', turnId: s.turnId, text: 'T' }); p.emit({ type: 'done', turnId: s.turnId, ...done }); });
    const { ev, cbs } = recorder();
    const r = await B.runCliToolLoop({ endpoint: endpointOf(), systemPrompt: '', history: [{ role: 'user', text: 'x' }], executeTool: async () => ({}), ...cbs });
    assert.equal(r.text, ev.filter((e) => e[0] === 'text').map((e) => e[1]).join(''));
    return r;
  }
  assert.equal((await run({ stopReason: 'end_turn', imageDropped: true })).text, 'T\n\n（已略過附圖）');
  assert.equal((await run({ stopReason: 'max_turns', imageDropped: false })).text, 'T\n\n（已達上限，可輸入「繼續」）');
  const both = await run({ stopReason: 'max_tool_calls', imageDropped: true });
  assert.equal(both.text, 'T\n\n（已略過附圖）\n\n（已達上限，可輸入「繼續」）');
  assert.equal(both.stopReason, 'max_tool_calls');
  assert.equal((await run({ stopReason: 'end_turn', imageDropped: false })).text, 'T');
});

test('streamCliTurn: one-shot, tools [] in start, returns {text,thinking,toolCalls:[]}', async () => {
  const ports = scripted((p, s) => {
    p.emit({ type: 'thinkingDelta', turnId: s.turnId, text: 'th' });
    p.emit({ type: 'textDelta', turnId: s.turnId, text: 'out' });
    p.emit({ type: 'done', turnId: s.turnId, stopReason: 'end_turn', imageDropped: false });
  });
  const deltas = [];
  const r = await B.streamCliTurn({ endpoint: endpointOf(), systemPrompt: 'S', history: [{ role: 'user', text: 'hi' }], onTextDelta: (d) => deltas.push(d) });
  assert.deepEqual(r, { text: 'out', thinking: 'th', toolCalls: [], stopReason: 'end_turn' });
  assert.deepEqual(deltas, ['out']);
  assert.deepEqual(ports[0].sent[0].tools, []);
});

test('testCliConnection: ok / failure / helper missing / timeout', async () => {
  const ports = scripted((p, s) => p.emit({ type: 'testResult', ok: true, code: 'OK', message: 'OK', vendor: s.vendor, cliPath: 'c', cliVersion: '2.1.201', reply: 'OK', latencyMs: 1234 }));
  const ok = await B.testCliConnection(endpointOf({ cliVendor: 'codex' }));
  assert.deepEqual(ports[0].sent[0], { v: 1, type: 'test', vendor: 'codex', model: 'gpt-6-luna', bypassLocalProxy: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 'OK');
  assert.equal(ok.cliVersion, '2.1.201');
  assert.equal(ok.latencyMs, 1234);
  assert.equal(ok.reply, 'OK');
  assert.equal(ok.resolvedUrl, '');
  assert.equal(ports[0].disconnected, true);

  scripted((p, s) => p.emit({ type: 'testResult', ok: false, code: 'NOT_SIGNED_IN', message: '尚未登入', vendor: s.vendor, cliPath: 'c', cliVersion: '1', reply: '', latencyMs: 5 }));
  const bad = await B.testCliConnection(endpointOf());
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'NOT_SIGNED_IN');
  assert.equal(bad.error, '尚未登入');

  installFakeChrome((p) => { p.onSend = () => queueMicrotask(() => p.drop('Specified native messaging host not found.')); });
  const miss = await B.testCliConnection(endpointOf());
  assert.equal(miss.ok, false);
  assert.equal(miss.code, 'HELPER_MISSING');
  assert.equal(miss.error, '未安裝 helper，請執行 install.ps1');

  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let port;
    installFakeChrome((p) => { port = p; });
    const pr = B.testCliConnection(endpointOf());
    mock.timers.tick(89999);
    assert.equal(port.disconnected, false);
    mock.timers.tick(1);
    const t = await pr;
    assert.equal(t.ok, false);
    assert.equal(t.code, 'TIMEOUT');
    assert.equal(port.disconnected, true);
  } finally {
    mock.timers.reset();
  }
});

// ---- A/B: version check + one-click update + CLI_OUTDATED -------------------------------------------------

test('A3 checkCliVersion: sends version msg with bypass flag; maps versionResult; helper missing -> HELPER_MISSING', async () => {
  let port;
  installFakeChrome((p) => {
    port = p;
    p.onSend = (m) => {
      if (m.type === 'version') {
        queueMicrotask(() => p.emit({ type: 'versionResult', ok: true, vendor: m.vendor, cliVersion: '2.1.201', version: '2.1.201', minVersion: '2.1.280', outdated: true, updateCommand: 'npm install -g @anthropic-ai/claude-code@latest', proxyBypassed: 'applied', proxyHost: '127.0.0.1:47821', proxyReason: 'loopback' }));
      }
    };
  });
  const r = await B.checkCliVersion(endpointOf({ bypassLocalProxy: false }));
  assert.deepEqual(port.sent[0], { v: 1, type: 'version', vendor: 'claude', model: 'claude-opus-5-6', bypassLocalProxy: false });
  assert.equal(r.ok, true);
  assert.equal(r.outdated, true);
  assert.equal(r.minVersion, '2.1.280');
  assert.equal(r.updateCommand, 'npm install -g @anthropic-ai/claude-code@latest');
  assert.equal(port.disconnected, true);

  installFakeChrome((p) => { p.onSend = () => queueMicrotask(() => p.drop('Specified native messaging host not found.')); });
  const miss = await B.checkCliVersion(endpointOf());
  assert.equal(miss.ok, false);
  assert.equal(miss.code, 'HELPER_MISSING');
});

test('A2 runCliUpdate: sends only {type:update, vendor}; progress lines forwarded; result mapped; failure keeps code', async () => {
  let port;
  installFakeChrome((p) => {
    port = p;
    p.onSend = (m) => {
      if (m.type === 'update') {
        queueMicrotask(() => {
          p.emit({ type: 'updateProgress', line: 'added 1 package' });
          p.emit({ type: 'updateResult', ok: true, vendor: m.vendor, command: 'npm install -g x', oldVersion: '2.1.201', newVersion: '2.1.341', unchanged: false });
        });
      }
    };
  });
  const lines = [];
  const r = await B.runCliUpdate({ vendor: 'claude', onProgress: (l) => lines.push(l) });
  assert.deepEqual(port.sent[0], { v: 1, type: 'update', vendor: 'claude' });
  assert.deepEqual(lines, ['added 1 package']);
  assert.equal(r.ok, true);
  assert.equal(r.oldVersion, '2.1.201');
  assert.equal(r.newVersion, '2.1.341');
  assert.equal(r.unchanged, false);

  installFakeChrome((p) => {
    p.onSend = (m) => {
      if (m.type === 'update') queueMicrotask(() => p.emit({ type: 'updateResult', ok: false, code: 'NPM_MISSING', error: 'npm 不在 PATH', command: 'npm install -g x' }));
    };
  });
  const bad = await B.runCliUpdate({ vendor: 'claude' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'NPM_MISSING');
});

test('A2 runCliUpdate: abort -> cancel sent + CANCELLED', async () => {
  let port;
  installFakeChrome((p) => { port = p; });
  const ac = new AbortController();
  const pr = B.runCliUpdate({ vendor: 'claude', signal: ac.signal });
  ac.abort();
  const r = await pr;
  assert.equal(r.ok, false);
  assert.equal(r.code, 'CANCELLED');
  assert.ok(port.sent.some((m) => m.type === 'cancel'));
  assert.equal(port.disconnected, true);
});

test('A1 CLI_OUTDATED start error carries version fields; cliErrorText has zh-TW text', async () => {
  scripted((p, s) => p.emit({ type: 'error', turnId: s.turnId, code: 'CLI_OUTDATED', message: 'old', vendor: 'claude', cliVersion: '2.1.201', requiredVersion: '2.1.280', updateCommand: 'npm install -g @anthropic-ai/claude-code@latest' }));
  await assert.rejects(
    B.streamCliTurn({ endpoint: endpointOf(), systemPrompt: 'S', history: [{ role: 'user', text: 'hi' }] }),
    (e) => e.code === 'CLI_OUTDATED' && e.cliVersion === '2.1.201' && e.requiredVersion === '2.1.280' && e.updateCommand.startsWith('npm install -g'),
  );
  assert.match(B.cliErrorText('CLI_OUTDATED', 'claude', 'm', 'x'), /版本太舊/);
});

test('L6 an error with logDir shows "紀錄：<path>" at the end; without logDir the text is unchanged', async () => {
  const dir = 'C:\\Users\\x\\AppData\\Local\\ChartPilot\\logs\\2026-12-12\\101500-t1';
  scripted((p, s) => p.emit({ type: 'error', turnId: s.turnId, code: 'SAFEGUARD_FLAGGED', message: 'blocked', detail: 'd', logDir: dir }));
  let err;
  await assert.rejects(
    B.streamCliTurn({ endpoint: endpointOf(), systemPrompt: 'S', history: [{ role: 'user', text: 'hi' }] }),
    (e) => ((err = e), e.code === 'SAFEGUARD_FLAGGED' && e.logDir === dir),
  );
  const shown = B.cliErrorText(err.code, 'claude', 'm', err.message, err.logDir);
  assert.ok(shown.endsWith(`\n紀錄：${dir}`), shown);
  assert.equal(shown, `${B.cliErrorText('SAFEGUARD_FLAGGED', 'claude', 'm', 'blocked')}\n紀錄：${dir}`);
  // unknown code: the fallback text gets the line too
  assert.equal(B.cliErrorText('WEIRD_CODE', 'claude', '', 'raw english', dir), `raw english\n紀錄：${dir}`);
  // no logDir (or an empty one): unchanged
  assert.equal(B.cliErrorText('SAFEGUARD_FLAGGED', 'claude', 'm', 'blocked', ''), B.cliErrorText('SAFEGUARD_FLAGGED', 'claude', 'm', 'blocked'));
  assert.equal(B.cliErrorText('WEIRD_CODE', 'claude', '', 'raw english', undefined), 'raw english');
  assert.equal(B.cliErrorText('', 'claude', '', ''), '');

  scripted((p, s) => p.emit({ type: 'error', turnId: s.turnId, code: 'QUOTA', message: 'q' }));
  await assert.rejects(
    B.streamCliTurn({ endpoint: endpointOf(), systemPrompt: 'S', history: [{ role: 'user', text: 'hi' }] }),
    (e) => e.code === 'QUOTA' && e.logDir === undefined,
  );
});
