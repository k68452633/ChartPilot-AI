// pine_graph: fake chrome.runtime.connectNative (the helper side of the 'pineGraph' message) + fake execOnChart.
// No real helper, no CodeGraph, no model: API mode uses a stubbed fetch, CLI mode a scripted native port.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeChrome, endpointOf } from './fake-native.mjs';

const G = await import('../../src/lib/pine-graph.js');
const T = await import('../../src/lib/tools.js');
const { runAgentTurn } = await import('../../src/lib/agent.js');
const { buildPineSystemPrompt } = await import('../../src/lib/prompts.js');

const SCRIPT = '//@version=6\nindicator("demo")\nf(x) => x * 2\nplot(f(close))';

/** execOnChart stub serving `pages` the way page-bridge pages pine_read_script. */
function chart(pages = [SCRIPT]) {
  const calls = [];
  const starts = [];
  let line = 1;
  for (const p of pages) { starts.push(line); line += p.split('\n').length; }
  const exec = async (tool, params = {}) => {
    calls.push({ tool, params });
    assert.equal(tool, 'pine_read_script');
    const i = params.start_line ? starts.indexOf(params.start_line) : 0;
    if (pages.length === 1) return { status: 'ok', result: { code: pages[0], lines: line - 1, state: {} } };
    const more = i < pages.length - 1;
    return { status: 'ok', result: { code: pages[i], truncated: more, next_start_line: more ? starts[i + 1] : null } };
  };
  return { exec, calls };
}

/** Helper side: answer each pineGraph request with `reply(msg, port)`. */
function helper(reply) {
  return installFakeChrome((p) => {
    p.onSend = (m) => queueMicrotask(() => reply(m, p));
  });
}
const result = (m, extra) => ({
  type: 'pineGraphResult', reqId: m.reqId, ok: true, title: 'demo', totalLines: 4, indexed: 'init', ms: 12,
  symbols: [], matches: [], truncated: false, code_: '', reason: '', ...extra,
});
const bytes = (v) => new TextEncoder().encode(JSON.stringify(v)).length;
const run = (args, exec, opts) => G.runPineGraph(args, exec, opts);

test('tool is in PINE_TOOLS with label and optional query, absent from COPILOT_TOOLS', () => {
  const t = T.PINE_TOOLS.find((x) => x.name === 'pine_graph');
  assert.ok(t);
  assert.equal(t.parameters.properties.query.type, 'string');
  assert.equal(t.parameters.required, undefined);
  assert.ok(!T.COPILOT_TOOLS.some((x) => x.name === 'pine_graph'));
  assert.notEqual(T.getToolLabel('pine_graph'), 'pine_graph');
});

test('prompt and pine_read_script description agree on the long-script flow', () => {
  const prompt = buildPineSystemPrompt({});
  assert.match(prompt, /300 行以上.*pine_graph/);
  assert.match(prompt, /called_by/);
  assert.match(prompt, /next_start_line/);
  assert.match(T.PINE_TOOLS.find((x) => x.name === 'pine_read_script').description, /pine_graph/);
});

test('paging: follows next_start_line and sends the whole script on one new port', async () => {
  const pages = ['l1\nl2', 'l3\nl4', 'l5'];
  const c = chart(pages);
  const ports = helper((m, p) => p.emit(result(m)));
  const out = await run({}, c.exec);
  assert.equal(out.status, 'ok');
  assert.deepEqual(c.calls.map((x) => x.params), [{}, { start_line: 3 }, { start_line: 5 }]);
  assert.equal(ports.length, 1);
  assert.equal(ports[0].name, 'com.chartpilot.helper');
  const sent = ports[0].sent[0];
  assert.equal(sent.v, 1);
  assert.equal(sent.type, 'pineGraph');
  assert.ok(sent.reqId);
  assert.equal(sent.code, pages.join('\n'));
  assert.equal(sent.query, '');
  assert.equal(ports[0].disconnected, true);
});

test('paging that does not advance fails instead of indexing a partial script', async () => {
  const exec = async () => ({ status: 'ok', result: { code: 'x', truncated: true, next_start_line: 1 } });
  const ports = helper(() => {});
  const out = await run({}, exec);
  assert.equal(out.status, 'error');
  assert.equal(out.result.fallback, 'pine_read_script');
  assert.equal(ports.length, 0);
});

test('overview: compact symbols, empty fields dropped', async () => {
  helper((m, p) => p.emit(result(m, {
    symbols: [
      { name: 'f', kind: 'function', startLine: 3, endLine: 3, calls: [], calledBy: ['g'] },
      { name: 'len', kind: 'variable', startLine: 2, endLine: 2, calls: [], calledBy: [] },
    ],
  })));
  const out = await run({ query: '   ' }, chart().exec);
  assert.deepEqual(out, {
    status: 'ok',
    result: {
      title: 'demo', total_lines: 4, indexed: 'init',
      symbols: [
        { name: 'f', kind: 'function', start_line: 3, end_line: 3, called_by: ['g'] },
        { name: 'len', kind: 'variable', start_line: 2, end_line: 2 },
      ],
    },
  });
});

test('query: original code plus callers and callees with lines', async () => {
  const code = 'f(x) =>\n    x * 2';
  let sent;
  helper((m, p) => {
    sent = m;
    p.emit(result(m, { matches: [{ name: 'f', kind: 'function', startLine: 3, endLine: 4, code, calls: [], calledBy: [{ name: 'g', line: 9 }] }] }));
  });
  const out = await run({ query: ' f ' }, chart().exec);
  assert.equal(sent.query, 'f');
  assert.equal(out.status, 'ok');
  assert.deepEqual(out.result.matches, [{ name: 'f', kind: 'function', start_line: 3, end_line: 4, called_by: ['g:9'], code }]);
  assert.ok(!('symbols' in out.result));
});

test('query without matches says so', async () => {
  helper((m, p) => p.emit(result(m)));
  const out = await run({ query: 'nope' }, chart().exec);
  assert.equal(out.status, 'ok');
  assert.deepEqual(out.result.matches, []);
  assert.ok(out.result.note);
});

test('large overview stays under the cap and keeps every name when dropping relations is enough', async () => {
  const refs = Array.from({ length: 30 }, (_, i) => `callee_number_${i}`);
  const symbols = Array.from({ length: 200 }, (_, i) => ({ name: `fn_${i}`, kind: 'function', startLine: i, endLine: i, calls: refs, calledBy: refs }));
  helper((m, p) => p.emit(result(m, { symbols })));
  const out = await run({}, chart().exec);
  assert.ok(bytes(out.result) <= G.PINE_GRAPH_MAX_RESULT_BYTES);
  assert.equal(out.result.symbols.length, 200);
  assert.ok(!('calls' in out.result.symbols[0]));
  assert.ok(out.result.note);

  const long = symbols.map((s) => ({ ...s, name: s.name + '_'.repeat(200) }));
  helper((m, p) => p.emit(result(m, { symbols: long })));
  const cut = await run({}, chart().exec);
  assert.ok(bytes(cut.result) <= G.PINE_GRAPH_MAX_RESULT_BYTES);
  assert.equal(cut.result.truncated, true);
  assert.equal(cut.result.symbols.length + cut.result.omitted_symbols, 200);
});

test('large matches: code is whole or omitted, never cut', async () => {
  const big = 'x'.repeat(30000);
  const small = 'g() => 1';
  const calledBy = Array.from({ length: 500 }, (_, i) => ({ name: `caller_${i}`, line: i + 1 }));
  helper((m, p) => p.emit(result(m, {
    matches: [
      { name: 'huge', kind: 'function', startLine: 1, endLine: 900, code: big, calls: [], calledBy },
      { name: 'g', kind: 'function', startLine: 901, endLine: 901, code: small, calls: [], calledBy: [] },
    ],
  })));
  const out = await run({ query: 'huge g' }, chart().exec);
  const [a, b] = out.result.matches;
  assert.ok(bytes(out.result) <= G.PINE_GRAPH_MAX_RESULT_BYTES);
  assert.equal(a.code, undefined);
  assert.equal(a.code_omitted, true);
  assert.equal(a.called_by.length + a.called_by_omitted, 500);
  assert.equal(b.code, small);
  assert.match(out.result.note, /code_omitted/);
});

function assertFailure(out, code, reasonRe) {
  assert.equal(out.status, 'error');
  assert.equal(out.result.code, code);
  assert.equal(out.result.fallback, 'pine_read_script');
  assert.match(out.result.error, /pine_read_script/);
  if (reasonRe) assert.match(out.result.error, reasonRe);
}

test('failure: old helper (type error BAD_REQUEST) asks to update', async () => {
  const ports = helper((m, p) => p.emit({ type: 'error', turnId: null, code: 'BAD_REQUEST', message: 'unknown message type pineGraph' }));
  assertFailure(await run({}, chart().exec), 'HELPER_OUTDATED', /版本太舊/);
  assert.equal(ports[0].disconnected, true);
});

test('failure: helper not installed / forbidden / crashed', async () => {
  for (const [last, code, re] of [
    ['Specified native messaging host not found.', 'HELPER_MISSING', /install\.ps1/],
    ['Access to the specified native messaging host is forbidden.', 'HELPER_FORBIDDEN', /授權/],
    ['Native host has exited.', 'HELPER_ERROR', /helper/],
  ]) {
    helper((m, p) => p.drop(last));
    assertFailure(await run({}, chart().exec), code, re);
  }
});

test('failure: no connectNative, connectNative throws, postMessage throws', async () => {
  globalThis.chrome = { runtime: {} };
  assertFailure(await run({}, chart().exec), 'EXT_RELOAD_NEEDED');
  delete globalThis.chrome;
  assertFailure(await run({}, chart().exec), 'EXT_RELOAD_NEEDED');
  globalThis.chrome = { runtime: { connectNative() { throw new Error('Specified native messaging host not found.'); } } };
  assertFailure(await run({}, chart().exec), 'HELPER_MISSING');
  installFakeChrome((p) => { p.port.postMessage = () => { throw new Error('closed'); }; });
  assertFailure(await run({}, chart().exec), 'HELPER_ERROR');
});

test('failure: every code_ from the helper gives a zh-TW reason', async () => {
  for (const code of ['NO_CODEGRAPH', 'TOO_LARGE', 'BAD_REQUEST', 'TIMEOUT', 'GRAPH_ERROR']) {
    helper((m, p) => p.emit(result(m, { ok: false, code_: code, reason: '' })));
    const out = await run({}, chart().exec);
    assertFailure(out, code, /[一-鿿]/);
    if (code === 'NO_CODEGRAPH') assert.match(out.result.error, /CodeGraph.*請不要再呼叫 pine_graph/);
  }
});

test('failure: client timeout; a reply for another reqId is ignored', async () => {
  const ports = helper((m, p) => p.emit(result(m, { reqId: 'someone-else' })));
  assertFailure(await run({}, chart().exec, { timeoutMs: 20 }), 'TIMEOUT', /逾時/);
  assert.equal(ports[0].disconnected, true);
  assert.equal(G.PINE_GRAPH_TIMEOUT_MS, 65000);
});

test('failure: editor cannot be read, execOnChart throws, empty script', async () => {
  const ports = helper(() => {});
  assertFailure(await run({}, async () => ({ status: 'error', result: { error: '無法開啟 Pine 編輯器' } })), 'READ_FAILED', /無法開啟/);
  assertFailure(await run({}, async () => { throw new Error('tab gone'); }), 'READ_FAILED', /tab gone/);
  assertFailure(await run({}, chart(['  ']).exec), 'EMPTY_SCRIPT');
  assert.equal(ports.length, 0);
});

test('API mode: llm.js tool loop runs pine_graph and returns its result to the model', async () => {
  const ports = helper((m, p) => p.emit(result(m, { symbols: [{ name: 'f', kind: 'function', startLine: 3, endLine: 3 }] })));
  const bodies = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    const message = bodies.length === 1
      ? { content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'pine_graph', arguments: '{}' } }] }
      : { content: '完成' };
    return new Response(JSON.stringify({ choices: [{ message }] }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    const ended = [];
    const out = await runAgentTurn({
      endpoint: { protocol: 'openai', providerId: 'openai', baseUrl: 'https://api.example.test/v1', apiKey: 'k', model: 'm' },
      mode: 'pine', chartContext: {}, conversationHistory: [{ role: 'user', text: '改指標' }],
      execOnChart: chart().exec, onToolEnd: (t) => ended.push(t),
    });
    assert.match(out.text, /完成/);
    assert.ok(bodies[0].tools.some((t) => t.function.name === 'pine_graph'));
    assert.equal(ended[0].status, 'ok');
    assert.match(bodies[1].messages.find((m) => m.role === 'tool').content, /"symbols"/);
    assert.equal(ports[0].sent[0].type, 'pineGraph');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('CLI mode: toolCall during a running turn uses a second native port', async () => {
  let turnId;
  let toolResult;
  const ports = installFakeChrome((p) => {
    p.onSend = (m) => queueMicrotask(() => {
      if (m.type === 'start') {
        turnId = m.turnId;
        p.emit({ type: 'ready', turnId, vendor: 'claude' });
        p.emit({ type: 'toolCall', turnId, callId: 'c1', name: 'pine_graph', args: { query: 'f' } });
      } else if (m.type === 'pineGraph') {
        assert.equal(ports[0].disconnected, false, 'turn port is still open');
        p.emit(result(m, { matches: [{ name: 'f', kind: 'function', startLine: 3, endLine: 3, code: 'f(x) => x * 2' }] }));
      } else if (m.type === 'toolResult') {
        toolResult = m;
        p.emit({ type: 'textDelta', turnId, text: '完成' });
        p.emit({ type: 'done', turnId, stopReason: 'end_turn' });
      }
    });
  });
  const out = await runAgentTurn({
    endpoint: endpointOf(), mode: 'pine', chartContext: {},
    conversationHistory: [{ role: 'user', text: '改指標' }], execOnChart: chart().exec,
  });
  assert.match(out.text, /完成/);
  assert.equal(ports.length, 2);
  assert.ok(ports[0].sent[0].tools.some((t) => t.name === 'pine_graph'));
  assert.equal(ports[1].sent[0].type, 'pineGraph');
  assert.equal(toolResult.isError, false);
  assert.equal(toolResult.result.matches[0].code, 'f(x) => x * 2');
});
