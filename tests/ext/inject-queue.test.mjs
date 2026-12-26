// 執行中補充指令：佇列模組（I2）、API 路徑插入（I3）、CLI 路徑插入（I4）、歷史順序（I5）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeChrome } from './fake-native.mjs';

const {
  createInjectQueue,
  combineItems,
  frameInjected,
  appendInjectedText,
  mergeInjectedIntoHistory,
  INJECT_FRAME,
} = await import('../../src/lib/inject-queue.js');
const { toOpenAiMessages, toAnthropicMessages, toGeminiContents } = await import('../../src/lib/llm.js');
const { withInjectedText } = await import('../../src/lib/cli-bridge.js');
const { runAgentTurn } = await import('../../src/lib/agent.js');
const { isSupportedImageDataUrl, totalImageBase64Bytes, MAX_TOTAL_IMAGE_BYTES } = await import('../../src/lib/msg-images.js');

const img = (n) => `data:image/png;base64,${'A'.repeat(n)}`;

// ── I2 佇列 ──────────────────────────────────────────────
test('I2 push / remove / drainText / takeRest', () => {
  let n = 0;
  const q = createInjectQueue({ idFn: () => `id${++n}` });
  assert.equal(q.push({ text: '   ' }), null, 'empty item is rejected');
  const a = q.push({ text: ' 改用 4 小時 ' });
  const b = q.push({ text: '看這張', images: [img(4)] });
  const c = q.push({ text: '也畫支撐' });
  assert.deepEqual(a, { id: 'id1', text: '改用 4 小時', images: [] });
  assert.equal(q.size, 3);

  assert.equal(q.remove('id3'), true);
  assert.equal(q.remove('id3'), false, 'second remove is a no-op');
  assert.equal(c.id, 'id3');

  const drained = q.drainText();
  assert.deepEqual(drained.map((x) => x.id), ['id1'], 'only text-only items are drained');
  assert.deepEqual(q.drainText(), [], 'drained items are consumed');
  assert.deepEqual(q.list().map((x) => x.id), ['id2'], 'image item stays queued');

  const rest = q.takeRest();
  assert.equal(rest.length, 1);
  assert.equal(rest[0].images.length, 1);
  assert.equal(q.size, 0);
  assert.equal(b.id, 'id2');
});

test('I2 combineItems joins text and caps images at 20', () => {
  const items = [
    { id: '1', text: 'A', images: Array.from({ length: 15 }, () => img(4)) },
    { id: '2', text: '', images: Array.from({ length: 10 }, () => img(4)) },
    { id: '3', text: 'B', images: [] },
  ];
  const out = combineItems(items);
  assert.equal(out.text, 'A\n\nB');
  assert.equal(out.images.length, 20);
  assert.equal(out.droppedImages, 5);
});

// ── I3 三家供應商：tool_results 之後接一則 user 訊息 ─────────────
function historyWithInjection() {
  return [
    { role: 'user', text: '分析 BTC' },
    { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'get_studies', args: {} }] },
    { role: 'tool_results', results: [{ id: 'c1', name: 'get_studies', result: { studies: [] } }] },
    { role: 'user', text: frameInjected('改看 ETH'), injected: true },
  ];
}

test('I3 OpenAI: tool message followed by a user message', () => {
  const msgs = toOpenAiMessages('sys', historyWithInjection());
  const roles = msgs.map((m) => m.role);
  assert.deepEqual(roles, ['system', 'user', 'assistant', 'tool', 'user']);
  const last = msgs[msgs.length - 1];
  const text = typeof last.content === 'string' ? last.content : last.content.map((p) => p.text || '').join('');
  assert.ok(text.includes('改看 ETH') && text.includes(INJECT_FRAME));
});

test('I3 Anthropic: injected text merged into the tool_result user turn (roles alternate)', () => {
  const msgs = toAnthropicMessages(historyWithInjection());
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'user']);
  const last = msgs[2].content;
  assert.equal(last[0].type, 'tool_result', 'tool_result block stays first');
  assert.ok(last.some((b) => b.type === 'text' && b.text.includes('改看 ETH')));
  for (let i = 1; i < msgs.length; i++) assert.notEqual(msgs[i].role, msgs[i - 1].role);
});

test('I3 Gemini: injected text merged after functionResponse (roles alternate)', () => {
  const contents = toGeminiContents(historyWithInjection());
  assert.deepEqual(contents.map((c) => c.role), ['user', 'model', 'user']);
  const parts = contents[2].parts;
  assert.ok(parts[0].functionResponse, 'functionResponse stays first');
  assert.ok(parts.some((p) => typeof p.text === 'string' && p.text.includes('改看 ETH')));
});

test('I3 plain user after user (no tool_result) is unchanged for Anthropic', () => {
  const msgs = toAnthropicMessages([
    { role: 'user', text: 'a' },
    { role: 'assistant', text: 'b' },
    { role: 'user', text: 'c' },
  ]);
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'user']);
});

test('I3 runAgentTurn (OpenAI API): text pushed during the tool call reaches the next request', async () => {
  installFakeChrome(() => {});
  const realFetch = globalThis.fetch;
  const bodies = [];
  let pushedDuringTool = false;
  const q = createInjectQueue();
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const message =
      bodies.length === 1
        ? { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_studies', arguments: '{}' } }] }
        : { role: 'assistant', content: '好的，改看 ETH。' };
    return new Response(JSON.stringify({ choices: [{ message, finish_reason: bodies.length === 1 ? 'tool_calls' : 'stop' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const out = await runAgentTurn({
      endpoint: { id: 'e1', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'gpt-test' },
      mode: 'copilot',
      conversationHistory: [{ role: 'user', text: '分析 BTC' }],
      confirmDestructive: false,
      autoVerifyPine: false,
      execOnChart: async () => {
        q.push({ text: '改看 ETH' });
        pushedDuringTool = true;
        return { status: 'ok', result: { studies: [] } };
      },
      onTextDelta: () => {},
      takeInjected: () => q.drainText().map((it) => it.text).join('\n\n'),
    });
    assert.ok(pushedDuringTool);
    assert.equal(bodies.length, 2);
    const msgs = bodies[1].messages;
    const roles = msgs.map((m) => m.role);
    assert.deepEqual(roles.slice(-3), ['assistant', 'tool', 'user']);
    const lastText = JSON.stringify(msgs[msgs.length - 1].content);
    assert.ok(lastText.includes('改看 ETH') && lastText.includes(INJECT_FRAME));
    assert.ok(!JSON.stringify(bodies[0].messages).includes('改看 ETH'), 'first request had no injection');
    assert.equal(q.size, 0);
    assert.ok(String(out.text).includes('ETH'));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('I3 runAgentTurn: no takeInjected → requests unchanged (no extra user message)', async () => {
  installFakeChrome(() => {});
  const realFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const message =
      bodies.length === 1
        ? { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_studies', arguments: '{}' } }] }
        : { role: 'assistant', content: 'done' };
    return new Response(JSON.stringify({ choices: [{ message }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    await runAgentTurn({
      endpoint: { id: 'e1', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'gpt-test' },
      mode: 'copilot',
      conversationHistory: [{ role: 'user', text: 'x' }],
      confirmDestructive: false,
      autoVerifyPine: false,
      execOnChart: async () => ({ status: 'ok', result: { studies: [] } }),
      onTextDelta: () => {},
    });
    assert.deepEqual(bodies[1].messages.map((m) => m.role).slice(-2), ['assistant', 'tool']);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ── I4 CLI：工具結果文字附上補充指令 ─────────────────────────────
test('I4 withInjectedText appends framed text to the wire result', () => {
  const wire = { status: 'ok', studies: [] };
  assert.equal(withInjectedText(wire, () => ''), wire, 'nothing queued → wire unchanged');
  assert.equal(withInjectedText(wire, undefined), wire);
  const out = withInjectedText(wire, () => '改看 ETH');
  assert.equal(typeof out, 'string');
  assert.ok(out.startsWith(JSON.stringify(wire)));
  assert.ok(out.endsWith(frameInjected('改看 ETH')));
  assert.ok(withInjectedText('plain', () => 'x').startsWith('plain\n\n'));
  assert.equal(withInjectedText(wire, () => { throw new Error('boom'); }), wire, 'callback error → unchanged');
});

// ── I5 歷史順序 ───────────────────────────────────────────────
test('I5 mergeInjectedIntoHistory: user1 + injected, then assistant; no two consecutive users', () => {
  const user1 = { role: 'user', text: '分析 BTC' };
  const history = [{ role: 'user', text: 'old' }, { role: 'assistant', text: 'old answer' }, user1, { role: 'assistant', text: '好的，改看 ETH。' }];
  const out = mergeInjectedIntoHistory(history, user1, ['改看 ETH', '也畫支撐']);
  assert.deepEqual(out.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(out[2].text, appendInjectedText('分析 BTC', '改看 ETH\n\n也畫支撐'));
  assert.ok(out[2].text.indexOf('分析 BTC') < out[2].text.indexOf('改看 ETH'));
  assert.ok(out[2].text.indexOf('改看 ETH') < out[2].text.indexOf('也畫支撐'));
  assert.equal(history[2].text, '分析 BTC', 'input is not mutated');
  for (let i = 1; i < out.length; i++) assert.notEqual(out[i].role, out[i - 1].role);
});

test('I5 mergeInjectedIntoHistory: missing entry or empty texts → unchanged', () => {
  const h = [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }];
  assert.deepEqual(mergeInjectedIntoHistory(h, { role: 'user', text: 'gone' }, ['x']), h);
  assert.deepEqual(mergeInjectedIntoHistory(h, h[0], ['  ']), h);
});

// ── I8 圖片檢查 ───────────────────────────────────────────────
test('I8 supported image types and 40 MiB total', () => {
  assert.equal(isSupportedImageDataUrl('data:image/jpeg;base64,AAAA'), true);
  assert.equal(isSupportedImageDataUrl('data:image/webp;base64,AAAA'), true);
  assert.equal(isSupportedImageDataUrl('data:image/heic;base64,AAAA'), false);
  assert.equal(isSupportedImageDataUrl('data:image/tiff;base64,AAAA'), false);
  assert.equal(isSupportedImageDataUrl(null), false);
  assert.equal(MAX_TOTAL_IMAGE_BYTES, 40 * 1024 * 1024);
  assert.equal(totalImageBase64Bytes([img(10), img(6)]), 16);
});

test('I4 runAgentTurn (CLI): text stays queued, toolResult is not modified', async () => {
  const { endpointOf } = await import('./fake-native.mjs');
  const q = createInjectQueue();
  const toolResults = [];
  installFakeChrome((p) => {
    p.onSend = (m) => {
      if (m.type === 'toolResult') {
        toolResults.push(m);
        return;
      }
      if (m.type !== 'start') return;
      const t = m.turnId;
      queueMicrotask(async () => {
        p.emit({ type: 'ready', turnId: t, vendor: 'claude', cliVersion: '2.1.201', cliPath: 'c' });
        p.emit({ type: 'toolCall', turnId: t, callId: 'c1', name: 'get_studies', args: {} });
        await new Promise((r) => {
          const prev = p.onSend;
          p.onSend = (x) => { prev(x); if (x.type === 'toolResult') r(); };
        });
        p.emit({ type: 'textDelta', turnId: t, text: '好的，改看 ETH。' });
        p.emit({ type: 'done', turnId: t, stopReason: 'end_turn', imageDropped: false });
      });
    };
  });
  const out = await runAgentTurn({
    endpoint: endpointOf(),
    mode: 'copilot',
    conversationHistory: [{ role: 'user', text: '分析 BTC' }],
    confirmDestructive: false,
    autoVerifyPine: false,
    execOnChart: async () => {
      q.push({ text: '改看 ETH' });
      return { status: 'ok', result: { studies: [] } };
    },
    onTextDelta: () => {},
    takeInjected: () => q.drainText().map((it) => it.text).join('\n\n'),
  });
  assert.equal(toolResults.length, 1);
  assert.ok(!JSON.stringify(toolResults[0].result).includes('改看 ETH'), 'CLI path must not inject into tool results');
  assert.equal(q.size, 1, 'item stays queued for the follow-up send');
  assert.ok(String(out.text).length > 0);
});
