// B9 (+ agent.js CLI branch): runAgentTurn with a cli endpoint, mocked connectNative and a stubbed execOnChart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeChrome, endpointOf } from './fake-native.mjs';

const { runAgentTurn } = await import('../../src/lib/agent.js');
const { streamChatTurn, testEndpointConnection } = await import('../../src/lib/llm.js');

const PINE_BAD = '```pine\n//@version=6\nindicator("x")\nplot(clse)\n```';
const PINE_FIXED = '```pine\n//@version=6\nindicator("x")\nplot(close)\n```';

test('B9 pine + cli: auto-verify uses the pine_check stub and streamCliTurn (one-shot, tools [])', async () => {
  const ports = installFakeChrome((p, idx) => {
    p.onSend = (m) => {
      if (m.type !== 'start') return;
      const t = m.turnId;
      queueMicrotask(async () => {
        p.emit({ type: 'ready', turnId: t, vendor: 'claude', cliVersion: '2.1.201', cliPath: 'c' });
        if (idx === 0) {
          // main turn: one tool call, then the script with a typo that static checks cannot see
          p.emit({ type: 'toolCall', turnId: t, callId: 'c1', name: 'get_studies', args: {} });
          await new Promise((r) => { const prev = p.onSend; p.onSend = (x) => { prev(x); if (x.type === 'toolResult') r(); }; });
          p.emit({ type: 'textDelta', turnId: t, text: '這是腳本：\n' + PINE_BAD });
        } else {
          p.emit({ type: 'textDelta', turnId: t, text: PINE_FIXED });
        }
        p.emit({ type: 'done', turnId: t, stopReason: 'end_turn', imageDropped: false });
      });
    };
  });

  const chartCalls = [];
  let checks = 0;
  const execOnChart = async (name, args) => {
    chartCalls.push(name);
    if (name === 'pine_check') {
      checks++;
      return checks === 1
        ? { status: 'ok', result: { success: false, errors: [{ message: 'Syntax error at input ")"', start: { line: 3 } }] } }
        : { status: 'ok', result: { success: true } };
    }
    return { status: 'ok', result: { studies: [] } };
  };
  const phases = [];
  const toolEvents = [];
  let replaced = null;
  const out = await runAgentTurn({
    endpoint: endpointOf(),
    mode: 'pine',
    conversationHistory: [{ role: 'user', text: '寫一個指標' }],
    confirmDestructive: false,
    autoVerifyPine: true,
    execOnChart,
    onPhase: (p) => phases.push(p),
    onToolStart: (t) => toolEvents.push(['start', t.name]),
    onToolEnd: (t) => toolEvents.push(['end', t.name, t.status]),
    onReplaceText: (t) => { replaced = t; },
    onTextDelta: () => {},
  });

  assert.equal(ports.length, 2, 'main CLI turn + one-shot fix turn; no summary turn');
  assert.ok(ports[0].sent[0].tools.length > 0, 'main turn carries the pine tool list');
  assert.deepEqual(ports[1].sent[0].tools, [], 'fix turn is one-shot (streamCliTurn, no tools)');
  assert.match(ports[1].sent[0].prompt, /Syntax error at input/);
  assert.deepEqual(chartCalls, ['get_studies', 'pine_check', 'pine_check']);
  assert.deepEqual(toolEvents, [
    ['start', 'get_studies'], ['end', 'get_studies', 'ok'],
    ['start', 'pine_check'], ['end', 'pine_check', 'error'],
    ['start', 'pine_check'], ['end', 'pine_check', 'ok'],
  ]);
  assert.ok(out.text.includes('```pine-verified\n//@version=6\nindicator("x")\nplot(close)\n```'), out.text);
  assert.equal(replaced, out.text);
  assert.ok(phases.includes('啟動本機 CLI') && phases.includes('完成'));
});

test('agent cli branch: blank reply -> describeEmptyTurn notice; thinking returned; no summary turn', async () => {
  const ports = installFakeChrome((p) => {
    p.onSend = (m) => {
      if (m.type === 'start') queueMicrotask(() => {
        p.emit({ type: 'thinkingDelta', turnId: m.turnId, text: 'T' });
        p.emit({ type: 'done', turnId: m.turnId, stopReason: 'end_turn', imageDropped: false });
      });
    };
  });
  const deltas = [];
  const out = await runAgentTurn({
    endpoint: endpointOf(), mode: 'copilot', conversationHistory: [{ role: 'user', text: 'hi' }],
    execOnChart: async () => ({ status: 'ok', result: {} }), onTextDelta: (d) => deltas.push(d),
  });
  assert.equal(ports.length, 1);
  assert.match(out.text, /模型這一輪沒有回傳任何文字或工具呼叫/);
  assert.equal(deltas.join(''), out.text);
  assert.equal(out.thinking, 'T');
});

test('llm.js routing: streamChatTurn / testEndpointConnection with protocol cli go to the bridge, never fetch', async () => {
  const ports = installFakeChrome((p) => {
    p.onSend = (m) => {
      if (m.type === 'start') queueMicrotask(() => { p.emit({ type: 'textDelta', turnId: m.turnId, text: 'x' }); p.emit({ type: 'done', turnId: m.turnId, stopReason: 'end_turn', imageDropped: false }); });
      if (m.type === 'test') queueMicrotask(() => p.emit({ type: 'testResult', ok: true, code: 'OK', message: 'OK', vendor: m.vendor, cliPath: 'c', cliVersion: '9.9', reply: 'OK', latencyMs: 7 }));
    };
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('fetch must not be called for cli'); };
  try {
    const r = await streamChatTurn({ endpoint: endpointOf(), systemPrompt: 's', history: [{ role: 'user', text: 'q' }], tools: [] });
    assert.deepEqual([r.text, r.toolCalls], ['x', []]);
    const t = await testEndpointConnection(endpointOf());
    assert.deepEqual([t.ok, t.cliVersion, t.latencyMs], [true, '9.9', 7]);
    assert.equal(ports.length, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('old providers still use fetch (llm.js unchanged path): openai endpoint hits fetch, not connectNative', async () => {
  const ports = installFakeChrome();
  let called = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { called++; return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }); };
  try {
    await streamChatTurn({ endpoint: { protocol: 'openai', baseUrl: 'https://x.example/v1', apiKey: 'k', model: 'm', temperature: 0.2, reasoningEffort: 'high' }, systemPrompt: 's', history: [{ role: 'user', text: 'q' }], tools: [] }).catch(() => {});
    assert.equal(called, 1);
    assert.equal(ports.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});
