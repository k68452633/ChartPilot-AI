// A3-A8, A10: whole turns through the real helper.mjs with the mock CLIs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startHelper, startMsg, rmTmp, alive, waitUntil, ROOT, HELPER } from './helpers.mjs';
import { Turn, validateStart } from '../lib/turn.mjs';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

// Runs one scenario to its terminal message. Always cleans up helper + any mock PID it logged.
async function scenario(vendor, sc, { over = {}, hopts = {}, after } = {}) {
  const h = startHelper({ scenario: sc, ...hopts });
  const msg = startMsg(vendor, over);
  try {
    h.send(msg);
    const terminal = await h.terminal();
    if (after) await after(h, msg, terminal);
    const code = await h.close();
    return { h, msg, terminal, code, log: h.log() };
  } finally {
    for (const e of h.log()) for (const p of [e.pid, e.mcpPid]) if (p && alive(p)) process.kill(p);
    rmTmp(h.tmp);
  }
}

const turnDirOf = (h, id) => path.join(h.tmp, 'chartpilot', id);

for (const vendor of ['claude', 'codex']) {
  test(`A3 ${vendor}: ready, deltas, toolCall -> toolResult, done; CLI got the P4 flags`, async () => {
    const seen = [];
    const { h, msg, terminal, log } = await scenario(vendor, 'tools', {
      over: { model: vendor === 'claude' ? 'claude-test-1' : '', effort: 'high' },
      hopts: { onToolCall: (m) => (seen.push(m), { isError: false, result: { price: 42 } }) },
    });
    assert.equal(terminal.type, 'done', JSON.stringify(h.messages).slice(0, 800));
    assert.equal(terminal.stopReason, 'end_turn');
    assert.equal(terminal.imageDropped, false);
    assert.equal(terminal.turnId, msg.turnId);
    assert.ok(terminal.usage.inputTokens > 0);
    const types = h.types();
    assert.equal(types[0], 'ready');
    assert.ok(types.indexOf('toolCall') > 0 && types.indexOf('toolCall') < types.indexOf('textDelta'));
    assert.equal(types.at(-1), 'done');
    assert.equal(types.filter((t) => t === 'done' || t === 'error').length, 1);
    const ready = h.messages[0];
    assert.match(ready.cliVersion, vendor === 'claude' ? /2\.1\.201/ : /0\.175\.0/);
    assert.ok(ready.cliPath.endsWith(`${vendor}.mjs`));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].name, 'get_price'); // bare name, not mcp__chartpilot__get_price
    assert.deepEqual(seen[0].args, { symbol: 'v0' });
    const text = h.messages.filter((m) => m.type === 'textDelta').map((m) => m.text).join('');
    assert.ok(text.includes('{"price":42}'), `tool result reached the CLI as JSON text: ${text}`);
    if (vendor === 'claude') assert.equal(h.messages.filter((m) => m.type === 'thinkingDelta').length, 1);

    const e = log[0];
    assert.deepEqual(e.problems, []);
    assert.equal(e.cwd.toLowerCase().includes(path.join('chartpilot', msg.turnId).toLowerCase()), true, 'cwd = turnDir');
    assert.equal(e.promptLen, 'hello'.length, 'prompt arrives on stdin');
    assert.equal(fs.existsSync(turnDirOf(h, msg.turnId)), false, 'turnDir removed after done');
    assert.equal(e.mcpArgs.at(-2), '--mcp');
    if (vendor === 'claude') {
      assert.ok(e.argv.includes('--allowedTools') && e.argv.includes('mcp__chartpilot__get_price'));
      assert.equal(e.argv[e.argv.indexOf('--model') + 1], 'claude-test-1');
      assert.equal(e.argv[e.argv.indexOf('--effort') + 1], 'high');
      assert.ok(!e.argv.includes('--bare'));
    } else {
      assert.equal(e.model, 'gpt-5.6-luna', 'codex: -m always passed');
      const cs = e.argv.filter((_, i) => e.argv[i - 1] === '-c');
      assert.ok(cs.every((c) => !c.replace(/"[^"]*"/g, (q) => q.replace(/\//g, '')).includes('\\')), 'no backslash in -c values');
      assert.ok(cs.some((c) => c.startsWith('model_instructions_file="') && c.endsWith('system.md"')));
      assert.ok(e.argv.includes('--disable') && e.argv.includes('shell_tool'));
    }
  });

  test(`A3 ${vendor}: one-shot (tools: []) starts no MCP server`, async () => {
    const { h, terminal, log } = await scenario(vendor, 'oneshot', { over: { tools: [] } });
    assert.equal(terminal.type, 'done');
    assert.deepEqual(log[0].problems, []);
    assert.equal(log[0].mcpPid, undefined);
    assert.equal(h.types().includes('toolCall'), false);
  });
}

test('A3 codex: explicit model is passed; image goes via -i, claude gets it as a stream-json image block', async () => {
  const cx = await scenario('codex', 'tools', { over: { model: 'gpt-6-luna', images: [{ mediaType: 'image/png', base64: PNG }] } });
  assert.equal(cx.log[0].model, 'gpt-6-luna');
  assert.ok(cx.log[0].image.endsWith('img0.png'));
  assert.equal(cx.terminal.imageDropped, false);
  assert.deepEqual(cx.log[0].problems, []);
  const cl = await scenario('claude', 'tools', { over: { images: [{ mediaType: 'image/png', base64: PNG }] } });
  assert.equal(cl.terminal.type, 'done');
  assert.equal(cl.terminal.imageDropped, false);
  assert.equal(cl.log[0].imageBlocks, 1);
  assert.deepEqual(cl.log[0].problems, []);
});

// ---------------------------------------------------------------- A4
const CASES = [
  ['claude', 'claude-404', 'MODEL_UNAVAILABLE'],
  ['codex', 'codex-unsupported', 'MODEL_UNAVAILABLE'],
  ['claude', 'quota', 'QUOTA'],
  ['codex', 'quota', 'QUOTA'],
  ['claude', 'notsigned', 'NOT_SIGNED_IN'],
  ['codex', 'notsigned', 'NOT_SIGNED_IN'],
  ['claude', 'mcpfail', 'CLI_ERROR'],
];
for (const [vendor, sc, code] of CASES) {
  test(`A4 ${vendor}/${sc} -> ${code}`, async () => {
    const { terminal, h } = await scenario(vendor, sc, { over: { tools: sc === 'mcpfail' ? undefined : [] } });
    assert.equal(terminal.type, 'error', JSON.stringify(h.messages).slice(0, 600));
    assert.equal(terminal.code, code);
    assert.ok(terminal.message.length > 0 && /[一-鿿]/.test(terminal.message), 'zh-TW message');
    assert.ok(terminal.detail.length <= 2000);
    assert.equal(h.messages.filter((m) => m.type === 'error' || m.type === 'done').length, 1);
  });
}

test('A4 CLI_MISSING (resolve fails, no ready)', async () => {
  for (const vendor of ['claude', 'codex']) {
    const bad = path.join(ROOT, 'nope', `${vendor}.mjs`);
    const { terminal, h } = await scenario(vendor, 'tools', {
      hopts: { env: { [`CHARTPILOT_${vendor.toUpperCase()}_CLI`]: bad } },
    });
    assert.equal(terminal.code, 'CLI_MISSING');
    assert.equal(h.types().includes('ready'), false);
  }
});

test('A4 exit 1 without a parsable error -> CLI_ERROR with detail (stderr tail + exit code)', async () => {
  const { terminal } = await scenario('claude', 'exit1', { over: { tools: [] } });
  assert.equal(terminal.code, 'CLI_ERROR');
  assert.match(terminal.detail, /exit 1/);
  assert.match(terminal.detail, /something exploded/);
  const cx = await scenario('codex', 'exit1', { over: { tools: [] } });
  assert.equal(cx.terminal.code, 'CLI_ERROR');
  assert.match(cx.terminal.detail, /exit 1/);
});

test('A4 codex stderr approval warning alone is not an error', async () => {
  const { h, terminal } = await scenario('codex', 'oneshot', { over: { tools: [] } });
  assert.equal(terminal.type, 'done');
  assert.equal(h.messages.some((m) => m.type === 'error'), false);
});

// ---------------------------------------------------------------- A5
for (const vendor of ['claude', 'codex']) {
  for (const how of ['cancel', 'eof']) {
    test(`A5 ${vendor}: ${how} kills the CLI tree, removes turnDir, helper exits <= 5 s`, async () => {
      const h = startHelper({ scenario: 'hang' });
      const msg = startMsg(vendor);
      try {
        h.send(msg);
        await h.waitFor((m) => m.type === 'ready');
        assert.ok(await waitUntil(() => h.log().some((e) => e.mcpPid), 8000), 'mock started');
        await new Promise((r) => setTimeout(r, 500));
        const { pid, mcpPid } = h.log()[0];
        assert.ok(alive(pid) && alive(mcpPid));
        assert.ok(fs.existsSync(turnDirOf(h, msg.turnId)));
        const t0 = Date.now();
        if (how === 'cancel') {
          h.send({ type: 'cancel', turnId: msg.turnId });
          const done = await h.terminal();
          assert.equal(done.type, 'done');
          assert.equal(done.stopReason, 'cancelled');
        }
        const code = await h.close();
        assert.equal(code, 0);
        assert.ok(Date.now() - t0 <= 5000, `took ${Date.now() - t0} ms`);
        assert.equal(alive(pid), false, 'CLI pid gone');
        assert.equal(alive(mcpPid), false, 'MCP pid gone');
        assert.equal(fs.existsSync(turnDirOf(h, msg.turnId)), false, 'turnDir gone');
        if (how === 'eof') assert.equal(h.messages.some((m) => m.type === 'done' || m.type === 'error'), false);
      } finally {
        for (const e of h.log()) for (const p of [e.pid, e.mcpPid]) if (p && alive(p)) process.kill(p);
        rmTmp(h.tmp);
      }
    });
  }
}

// ---------------------------------------------------------------- A6
test('A6 call 151 -> isError (not forwarded), done max_tool_calls', async () => {
  const calls = [];
  const { h, terminal } = await scenario('claude', 'tools', {
    over: { limits: { maxToolCalls: 150, turnTimeoutMs: 60000, toolTimeoutMs: 300000 } }, // explicit cap: the default is now 3000
    hopts: { calls: 151, onToolCall: (m) => (calls.push(m), { isError: false, result: 'ok' }) },
  });
  assert.equal(terminal.type, 'done', JSON.stringify(terminal));
  assert.equal(terminal.stopReason, 'max_tool_calls');
  assert.equal(calls.length, 150, 'only 150 calls forwarded to B');
  assert.equal(h.messages.filter((m) => m.type === 'toolCall').length, 150);
});

test('A6 toolTimeoutMs: unanswered toolCall becomes isError for the CLI, turn continues', async () => {
  const { h, terminal } = await scenario('codex', 'tools', {
    over: { limits: { maxToolCalls: 150, turnTimeoutMs: 60000, toolTimeoutMs: 400 } },
    hopts: { onToolCall: () => null },
  });
  assert.equal(terminal.type, 'done');
  const text = h.messages.filter((m) => m.type === 'textDelta').map((m) => m.text).join('');
  assert.match(text, /:ERR:tool timed out after 400 ms/);
});

test('A6 toolResult isError is relayed as MCP isError', async () => {
  const { h } = await scenario('claude', 'tools', { hopts: { onToolCall: () => ({ isError: true, result: 'boom' }) } });
  const text = h.messages.filter((m) => m.type === 'textDelta').map((m) => m.text).join('');
  assert.match(text, /:ERR:boom/);
});

for (const vendor of ['claude', 'codex']) {
  test(`A6 ${vendor}: turnTimeoutMs -> TIMEOUT and tree killed`, async () => {
    const { h, terminal, log } = await scenario(vendor, 'hang', {
      over: { limits: { maxToolCalls: 150, turnTimeoutMs: 2500, toolTimeoutMs: 300000 } },
    });
    assert.equal(terminal.type, 'error');
    assert.equal(terminal.code, 'TIMEOUT');
    assert.ok(await waitUntil(() => !alive(log[0].pid) && !alive(log[0].mcpPid), 5000));
  });
}

test('A6 args > 900 KB are refused as isError and never forwarded', async () => {
  const sent = [];
  const v = validateStart(startMsg('claude'));
  const turn = new Turn(v.req, { send: (m) => sent.push(m), helperPath: HELPER });
  const r = await turn._onCall('get_price', { symbol: 'x'.repeat(950_000) });
  assert.equal(r.isError, true);
  assert.match(r.text, /too large/);
  assert.deepEqual(sent, []);
  const unknown = await turn._onCall('rm_rf', {});
  assert.equal(unknown.isError, true);
});

// ---------------------------------------------------------------- A7
test('A7 claude Bash tool_use -> BUILTIN_TOOL_BLOCKED and CLI killed', async () => {
  const { terminal, log } = await scenario('claude', 'bash');
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.code, 'BUILTIN_TOOL_BLOCKED');
  assert.ok(await waitUntil(() => !alive(log[0].pid), 5000));
});

test('A7 codex command_execution -> BUILTIN_TOOL_BLOCKED and CLI killed', async () => {
  const { terminal, log } = await scenario('codex', 'command');
  assert.equal(terminal.code, 'BUILTIN_TOOL_BLOCKED');
  assert.ok(await waitUntil(() => !alive(log[0].pid), 5000));
});

// ---------------------------------------------------------------- A8
test('A8 API-key variables are stripped from the CLI environment; NO_COLOR=1', async () => {
  const env = {
    ANTHROPIC_API_KEY: 'k1', ANTHROPIC_AUTH_TOKEN: 'k2', ANTHROPIC_BASE_URL: 'http://x',
    OPENAI_API_KEY: 'k3', OPENAI_BASE_URL: 'http://y', CODEX_API_KEY: 'k4',
  };
  for (const vendor of ['claude', 'codex']) {
    const { terminal, log } = await scenario(vendor, 'oneshot', { over: { tools: [] }, hopts: { env } });
    assert.equal(terminal.type, 'done');
    for (const k of Object.keys(env)) assert.equal(log[0].env[k], null, `${vendor}: ${k} must be absent`);
    assert.equal(log[0].env.NO_COLOR, '1');
  }
});

test('A8 no shell:true anywhere, no TCP/HTTP code', () => {
  const files = [path.join(ROOT, 'helper.mjs'), ...fs.readdirSync(path.join(ROOT, 'lib')).map((f) => path.join(ROOT, 'lib', f))];
  const src = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  assert.equal(/shell\s*:\s*true/.test(src), false);
  assert.equal(/node:(http|https|dgram|http2|tls)|\bfetch\(/.test(src), false);
  assert.equal(/\.listen\(\s*\d|net\.connect\(\s*\d|port\s*:/.test(src), false);
});

test('A8 at runtime the helper and CLI tree hold no TCP sockets', { skip: process.platform !== 'win32' }, async () => {
  const h = startHelper({ scenario: 'hang' });
  try {
    h.send(startMsg('claude'));
    await h.waitFor((m) => m.type === 'ready');
    assert.ok(await waitUntil(() => h.log().some((e) => e.mcpPid), 8000));
    await new Promise((r) => setTimeout(r, 500));
    const pids = new Set([h.proc.pid, h.log()[0].pid, h.log()[0].mcpPid].map(String));
    const lines = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' }).split(/\r?\n/);
    const mine = lines.filter((l) => pids.has(l.trim().split(/\s+/).at(-1)));
    assert.deepEqual(mine, []);
    await h.close();
  } finally {
    for (const e of h.log()) for (const p of [e.pid, e.mcpPid]) if (p && alive(p)) process.kill(p);
    rmTmp(h.tmp);
  }
});

// ---------------------------------------------------------------- A10
test('A10 vendor gemini -> BAD_REQUEST (start), turnId echoed', async () => {
  const { terminal, msg } = await scenario('gemini', 'tools');
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.code, 'BAD_REQUEST');
  assert.equal(terminal.turnId, msg.turnId);
});

test('A10 malformed requests -> BAD_REQUEST', async () => {
  const h = startHelper();
  try {
    h.send({ type: 'start', turnId: '../evil', vendor: 'claude', prompt: 'x' });
    h.send({ type: 'nonsense' });
    await h.waitFor((m) => m.type === 'error' && m.detail.includes('unknown message'));
    const errs = h.messages.filter((m) => m.type === 'error');
    assert.ok(errs.every((e) => e.code === 'BAD_REQUEST' && e.turnId === null));
    assert.equal(errs.length, 2);
  } finally {
    await h.close();
    rmTmp(h.tmp);
  }
});
