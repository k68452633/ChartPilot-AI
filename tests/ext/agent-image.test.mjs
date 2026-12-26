// 圖表截圖送進模型：影像以 user 訊息的圖片傳送，不以 base64 文字出現在工具結果
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeChrome, endpointOf } from './fake-native.mjs';

installFakeChrome(() => {});

const { runAgentTurn } = await import('../../src/lib/agent.js');
const { COPILOT_TOOLS } = await import('../../src/lib/tools.js');

const SHOT = 'get_chart_screenshot';
const B64 = 'U0hPVEJBU0U2NA==';
const IMAGE = `data:image/jpeg;base64,${B64}`;

// 各協定的假回應（非串流 JSON）與請求中的訊息欄位
const PROTOCOLS = {
  openai: {
    key: 'messages',
    reply: (text, calls) => ({
      choices: [
        {
          message: {
            role: 'assistant',
            content: text,
            ...(calls.length
              ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: '{}' } })) }
              : {}),
          },
          finish_reason: calls.length ? 'tool_calls' : 'stop',
        },
      ],
    }),
  },
  anthropic: {
    key: 'messages',
    reply: (text, calls) => ({
      content: [
        ...(text ? [{ type: 'text', text }] : []),
        ...calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: {} })),
      ],
      stop_reason: calls.length ? 'tool_use' : 'end_turn',
    }),
  },
  gemini: {
    key: 'contents',
    reply: (text, calls) => ({
      candidates: [
        { content: { role: 'model', parts: [...(text ? [{ text }] : []), ...calls.map((c) => ({ functionCall: { name: c.name, args: {} } }))] } },
      ],
    }),
  },
};

/** rounds：每一輪模型要呼叫的工具名稱；用完後回覆純文字 */
async function run(protocol, rounds, { inject, chart } = {}) {
  const proto = PROTOCOLS[protocol];
  const bodies = [];
  const chartCalls = [];
  const ended = [];
  let seq = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const names = rounds[bodies.length - 1] || [];
    const calls = names.map((name) => ({ id: `c${++seq}`, name }));
    return new Response(JSON.stringify(proto.reply(calls.length ? '' : '完成', calls)), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  let pending = inject || '';
  try {
    await runAgentTurn({
      endpoint: { id: 'e1', protocol, baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'test-model' },
      mode: 'copilot',
      conversationHistory: [{ role: 'user', text: '看一下圖' }],
      confirmDestructive: false,
      autoVerifyPine: false,
      execOnChart: async (tool) => {
        // executor 把 get_chart_screenshot 轉成頁面動作 take_screenshot
        const name = tool === 'take_screenshot' ? SHOT : tool;
        chartCalls.push(name);
        if (chart) return chart(name);
        return name === SHOT
          ? { status: 'ok', result: { ok: true, width: 800, height: 600 }, image: IMAGE }
          : { status: 'ok', result: { studies: [] } };
      },
      onToolEnd: (info) => ended.push(info),
      takeInjected: () => {
        const t = pending;
        pending = '';
        return t;
      },
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  return { bodies, chartCalls, ended, history: bodies.map((b) => b[proto.key]) };
}

const shotCount = (calls) => calls.filter((n) => n === SHOT).length;

test('S3-A OpenAI: image follows all tool replies, then the injected text', async () => {
  const { history } = await run('openai', [[SHOT, 'get_all_study_values']], { inject: '改看 ETH' });
  const msgs = history[1];
  assert.deepEqual(msgs.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'tool', 'user', 'user']);
  assert.deepEqual(msgs.slice(3, 5).map((m) => m.tool_call_id), ['c1', 'c2']);
  assert.deepEqual(msgs[5].content, [
    { type: 'text', text: '[圖表截圖]' },
    { type: 'image_url', image_url: { url: IMAGE, detail: 'high' } },
  ]);
  assert.ok(msgs[6].content.includes('改看 ETH'));
});

test('S3-A Anthropic: tool_result first, image and injected text merged into the same user turn', async () => {
  const { history } = await run('anthropic', [[SHOT, 'get_all_study_values']], { inject: '改看 ETH' });
  const msgs = history[1];
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'user']);
  const blocks = msgs[2].content;
  assert.deepEqual(blocks.map((b) => b.type), ['tool_result', 'tool_result', 'image', 'text', 'text']);
  assert.deepEqual(blocks[2].source, { type: 'base64', media_type: 'image/jpeg', data: B64 });
  assert.equal(blocks[3].text, '[圖表截圖]');
  assert.ok(blocks[4].text.includes('改看 ETH'));
});

test('S3-A Gemini: functionResponse first, inlineData and injected text merged into the same user content', async () => {
  const { history } = await run('gemini', [[SHOT, 'get_all_study_values']], { inject: '改看 ETH' });
  const contents = history[1];
  assert.deepEqual(contents.map((c) => c.role), ['user', 'model', 'user']);
  const parts = contents[2].parts;
  assert.deepEqual(parts.map((p) => Object.keys(p)[0]), ['functionResponse', 'functionResponse', 'inlineData', 'text', 'text']);
  assert.deepEqual(parts[2].inlineData, { mimeType: 'image/jpeg', data: B64 });
  assert.equal(parts[3].text, '[圖表截圖]');
  assert.ok(parts[4].text.includes('改看 ETH'));
});

test('S3-B CLI: get_chart_screenshot is not offered', async () => {
  const added = !COPILOT_TOOLS.some((t) => t.name === SHOT);
  if (added) COPILOT_TOOLS.push({ name: SHOT, description: 'x', parameters: { type: 'object', properties: {} } });
  let offered = null;
  installFakeChrome((p) => {
    p.onSend = (m) => {
      if (m.type !== 'start') return;
      offered = m.tools.map((t) => t.name);
      queueMicrotask(() => {
        p.emit({ type: 'ready', turnId: m.turnId, vendor: 'claude', cliVersion: '2.1.201', cliPath: 'c' });
        p.emit({ type: 'textDelta', turnId: m.turnId, text: '好' });
        p.emit({ type: 'done', turnId: m.turnId, stopReason: 'end_turn', imageDropped: false });
      });
    };
  });
  try {
    await runAgentTurn({
      endpoint: endpointOf(),
      mode: 'copilot',
      conversationHistory: [{ role: 'user', text: '看一下圖' }],
      autoVerifyPine: false,
      execOnChart: async () => ({ status: 'ok', result: {} }),
    });
  } finally {
    if (added) COPILOT_TOOLS.pop();
    installFakeChrome(() => {});
  }
  assert.ok(offered.includes('get_all_study_values'));
  assert.ok(!offered.includes(SHOT));
});

for (const protocol of Object.keys(PROTOCOLS)) {
  test(`S3-C ${protocol}: base64 never reaches tool results or onToolEnd`, async () => {
    const { history, ended } = await run(protocol, [[SHOT]]);
    const toolReplies =
      protocol === 'openai'
        ? history[1].filter((m) => m.role === 'tool')
        : protocol === 'anthropic'
          ? history[1].flatMap((m) => m.content).filter((b) => b.type === 'tool_result')
          : history[1].flatMap((m) => m.parts).filter((p) => p.functionResponse);
    assert.equal(toolReplies.length, 1);
    assert.ok(!JSON.stringify(toolReplies).includes(B64));
    assert.equal(ended.length, 1);
    assert.deepEqual(ended[0].result, { ok: true, width: 800, height: 600 });
    assert.ok(!JSON.stringify(ended).includes(B64));
    assert.equal(JSON.stringify(history[1]).split(B64).length - 1, 1, 'sent exactly once, as an image');
  });
}

test('S3-D: third screenshot in a turn is refused without touching the chart; the next turn starts over', async () => {
  const first = await run('openai', [[SHOT, SHOT], [SHOT]]);
  assert.equal(shotCount(first.chartCalls), 2);
  assert.deepEqual(first.ended.map((e) => e.status), ['ok', 'ok', 'error']);
  const last = first.history[2];
  assert.deepEqual(last.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'tool', 'user', 'assistant', 'tool']);
  assert.equal(last[5].content.filter((p) => p.type === 'image_url').length, 2);
  assert.ok(JSON.parse(last[7].content).error.includes('上限'));

  const second = await run('openai', [[SHOT]]);
  assert.equal(shotCount(second.chartCalls), 1);
});

test('S3-E: without a screenshot the request history has no added messages', async () => {
  const { history } = await run('openai', [['get_all_study_values']]);
  assert.deepEqual(history[1].slice(1), [
    { role: 'user', content: '看一下圖' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_all_study_values', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '{"studies":[]}' },
  ]);
});

test('S3-A: a failed screenshot (no image) adds no user message', async () => {
  const { history } = await run('openai', [[SHOT]], { chart: () => ({ status: 'error', result: { error: '截圖失敗' } }) });
  assert.deepEqual(history[1].map((m) => m.role), ['system', 'user', 'assistant', 'tool']);
});
