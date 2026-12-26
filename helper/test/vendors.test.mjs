// A4 (classify table) + resolveCli + A9 (test command).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { classify, VENDORS, cleanEnv, getVendor } from '../lib/vendors.mjs';
import { resolveCli } from '../lib/resolve-cli.mjs';
import { startHelper, rmTmp, mkTmp, alive, ROOT } from './helpers.mjs';

test('A4 classify: first match wins', () => {
  const t = (text, status, want) => assert.equal(classify(text, status), want, `${text} / ${status}`);
  t('Claude usage limit reached. Your limit will reset at 5pm', undefined, 'QUOTA');
  t('rate limit exceeded', 429, 'QUOTA');
  t('weekly limit reached', null, 'QUOTA');
  t('x', 429, 'QUOTA');
  t('billing_error: payment required', null, 'QUOTA');
  t("There's an issue with the selected model (x). It may not exist", 404, 'MODEL_UNAVAILABLE');
  t('x', 404, 'MODEL_UNAVAILABLE');
  t("The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account.", undefined, 'MODEL_UNAVAILABLE');
  t('model_not_found', undefined, 'MODEL_UNAVAILABLE');
  t("API Error: 400 Claude Code 2.1.201 does not support this model; version 2.1.280 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.", undefined, 'CLI_OUTDATED');
  t('x', 400, 'CLI_ERROR');
  t('authentication_failed', undefined, 'NOT_SIGNED_IN');
  t('Invalid API key · Please run /login', 401, 'NOT_SIGNED_IN');
  t('Not logged in. Run `codex login`', undefined, 'NOT_SIGNED_IN');
  t('unauthorized', undefined, 'NOT_SIGNED_IN');
  t('something else broke', undefined, 'CLI_ERROR');
  t('', undefined, 'CLI_ERROR');
  t('usage limit and not logged in', undefined, 'QUOTA'); // QUOTA before NOT_SIGNED_IN
  t(
    "API Error: Opus 5.5's safeguards flagged this message (https://www.anthropic.com/legal/aup). It looked like a request for Claude's internal reasoning. Asking for its thinking, a context dump or a session transcript can trigger this.",
    400,
    'SAFEGUARD_FLAGGED',
  );
});

test('vendor table has claude, codex and agy only (no "gemini" vendor name)', () => {
  assert.deepEqual(Object.keys(VENDORS).sort(), ['agy', 'claude', 'codex']);
  assert.equal(getVendor('gemini'), null);
  assert.equal(getVendor('__proto__'), null);
  for (const v of Object.values(VENDORS)) {
    assert.equal(typeof v.buildCommand, 'function');
    assert.equal(typeof v.parseEvent, 'function');
    assert.ok(v.bin && v.npmPkg);
  }
});

test('claude parseEvent: text/thinking deltas, no duplicate text from the assistant event, error result', () => {
  const v = VENDORS.claude;
  const st = v.newState({ hasTools: true, toolNames: ['a'] });
  const ev = (event) => v.parseEvent({ type: 'stream_event', event }, st);
  ev({ type: 'message_start', message: { id: 'm1' } });
  assert.deepEqual(ev({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } }), [{ type: 'textDelta', text: 'hi' }]);
  assert.deepEqual(ev({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hm' } }), [{ type: 'thinkingDelta', text: 'hm' }]);
  assert.deepEqual(v.parseEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'hi' }] } }, st), []);
  assert.equal(v.parseEvent({ type: 'assistant', message: { id: 'm9', content: [{ type: 'text', text: 'late' }] } }, st)[0].text, 'late');
  assert.equal(v.parseEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__chartpilot__a' }] } }, st).length, 0);
  assert.equal(v.parseEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__chartpilot__zzz' }] } }, st)[0].code, 'BUILTIN_TOOL_BLOCKED');
  assert.equal(v.parseEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__other__a' }] } }, st)[0].code, 'BUILTIN_TOOL_BLOCKED');
  // result "success" with is_error true (real 404 shape) is an error
  const r = v.parseEvent({ type: 'result', subtype: 'success', is_error: true, api_error_status: 404, result: 'bad model' }, st)[0];
  assert.equal(r.code, 'MODEL_UNAVAILABLE');
  assert.equal(v.parseEvent({ type: 'result', subtype: 'error_max_turns', is_error: true }, st)[0].stopReason, 'max_turns');
  const init = v.parseEvent({ type: 'system', subtype: 'init', tools: [], mcp_servers: [{ name: 'chartpilot', status: 'failed' }] }, st);
  assert.equal(init[0].code, 'CLI_ERROR');
});

test('codex parseEvent: non-fatal error item ignored, foreign MCP server and web_search blocked, usage mapped', () => {
  const v = VENDORS.codex;
  const st = v.newState();
  assert.deepEqual(v.parseEvent({ type: 'item.completed', item: { type: 'error', message: 'metadata' } }, st), []);
  assert.equal(v.parseEvent({ type: 'item.started', item: { type: 'mcp_tool_call', server: 'evil', tool: 'x' } }, st)[0].code, 'BUILTIN_TOOL_BLOCKED');
  assert.equal(v.parseEvent({ type: 'item.completed', item: { type: 'web_search' } }, st)[0].code, 'BUILTIN_TOOL_BLOCKED');
  assert.equal(v.parseEvent({ type: 'item.completed', item: { type: 'file_change' } }, st)[0].code, 'BUILTIN_TOOL_BLOCKED');
  assert.deepEqual(v.parseEvent({ type: 'item.completed', item: { type: 'mcp_tool_call', server: 'chartpilot', tool: 'x' } }, st), []);
  assert.deepEqual(
    v.parseEvent({ type: 'turn.completed', usage: { input_tokens: 3, output_tokens: 4 } }, st),
    [{ type: 'done', stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 4 } }],
  );
});

test('cleanEnv drops exactly the API-key/base-url variables', () => {
  const e = cleanEnv({ ANTHROPIC_API_KEY: 'a', OPENAI_BASE_URL: 'b', CODEX_AUTH_TOKEN: 'c', PATH: 'p', ANTHROPIC_MODEL: 'keep' });
  assert.deepEqual(Object.keys(e).sort(), ['ANTHROPIC_MODEL', 'NO_COLOR', 'PATH']);
});

test('resolveCli: env override (.mjs via node) > .exe in PATH > .cmd shim -> node_modules entry', () => {
  const tmp = mkTmp('rc');
  try {
    const bin = path.join(tmp, 'bin');
    const home = path.join(tmp, 'home');
    fs.mkdirSync(bin, { recursive: true });
    const nodePath = 'C:/node/node.exe';
    const base = { PATH: bin, APPDATA: path.join(tmp, 'appdata'), LOCALAPPDATA: path.join(tmp, 'local') };
    const opts = (env) => ({ env: { ...base, ...env }, home, nodePath, platform: 'win32' });
    // nothing there
    assert.equal(resolveCli(VENDORS.codex, opts({})), null);
    // .cmd shim in %APPDATA%\npm with a node_modules entry
    const npm = path.join(base.APPDATA, 'npm');
    const pkgDir = path.join(npm, 'node_modules', '@openai', 'codex');
    fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(npm, 'codex.cmd'), '@echo off');
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ bin: { codex: 'bin/codex.js' } }));
    fs.writeFileSync(path.join(pkgDir, 'bin', 'codex.js'), '');
    const viaCmd = resolveCli(VENDORS.codex, opts({}));
    assert.equal(viaCmd.command, nodePath);
    assert.deepEqual(viaCmd.prefixArgs, [path.join(pkgDir, 'bin', 'codex.js')]);
    // .exe in PATH wins over the shim
    fs.writeFileSync(path.join(bin, 'codex.exe'), '');
    const viaExe = resolveCli(VENDORS.codex, opts({}));
    assert.equal(viaExe.command, path.join(bin, 'codex.exe'));
    assert.deepEqual(viaExe.prefixArgs, []);
    // ~\.local\bin
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(home, '.local', 'bin', 'claude.exe'), '');
    assert.equal(resolveCli(VENDORS.claude, opts({})).command, path.join(home, '.local', 'bin', 'claude.exe'));
    // env override: a .mjs goes through node; a missing override is null (no silent fallback)
    const mock = path.join(ROOT, 'mock-cli', 'claude.mjs');
    const ov = resolveCli(VENDORS.claude, opts({ CHARTPILOT_CLAUDE_CLI: mock }));
    assert.equal(ov.command, nodePath);
    assert.deepEqual(ov.prefixArgs, [mock]);
    assert.equal(resolveCli(VENDORS.claude, opts({ CHARTPILOT_CLAUDE_CLI: path.join(tmp, 'missing.mjs') })), null);
  } finally {
    rmTmp(tmp);
  }
});

// ---------------------------------------------------------------- A9
async function runTest(vendor, sc, hopts = {}) {
  const h = startHelper({ scenario: sc, ...hopts });
  try {
    h.send({ v: 1, type: 'test', vendor, model: '' });
    const r = await h.terminal();
    await h.close();
    return { r, h, log: h.log() };
  } finally {
    for (const e of h.log()) for (const p of [e.pid, e.mcpPid]) if (p && alive(p)) process.kill(p);
    rmTmp(h.tmp);
  }
}

for (const vendor of ['claude', 'codex']) {
  test(`A9 ${vendor}: test -> OK with reply, version, path, latency`, async () => {
    const { r, h, log } = await runTest(vendor, 'oneshot');
    assert.equal(r.type, 'testResult');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.code, 'OK');
    assert.equal(r.vendor, vendor);
    assert.match(r.reply, /OK/);
    assert.ok(r.cliVersion && r.cliPath.endsWith(`${vendor}.mjs`));
    assert.equal(typeof r.latencyMs, 'number');
    assert.ok(r.message.length > 0);
    assert.equal(h.messages.filter((m) => m.type === 'testResult').length, 1);
    assert.deepEqual(log[0].problems, []);
  });
  test(`A9 ${vendor}: test -> CLI_MISSING`, async () => {
    const { r } = await runTest(vendor, 'oneshot', { env: { [`CHARTPILOT_${vendor.toUpperCase()}_CLI`]: path.join(ROOT, 'nope.mjs') } });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'CLI_MISSING');
  });
  test(`A9 ${vendor}: test -> NOT_SIGNED_IN`, async () => {
    const { r } = await runTest(vendor, 'notsigned');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'NOT_SIGNED_IN');
    assert.match(r.message, /[\u4e00-\u9fff]/);
  });
}

test('A10 test with vendor gemini -> testResult BAD_REQUEST', async () => {
  const { r } = await runTest('gemini', 'oneshot');
  assert.equal(r.type, 'testResult');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'BAD_REQUEST');
});

test('claude parseEvent: progress for thinking start and tool input streaming', () => {
  const v = VENDORS.claude;
  const st = v.newState({ hasTools: true, toolNames: ['pine_set_script'] });
  const ev = (event) => v.parseEvent({ type: 'stream_event', event }, st);
  ev({ type: 'message_start', message: { id: 'm1' } });
  assert.deepEqual(ev({ type: 'content_block_start', content_block: { type: 'thinking' } }), [{ type: 'progress', stage: 'thinking' }]);
  assert.deepEqual(
    ev({ type: 'content_block_start', content_block: { type: 'tool_use', name: 'mcp__chartpilot__pine_set_script' } }),
    [{ type: 'progress', stage: 'tool_input', name: 'pine_set_script', chars: 0 }]
  );
  assert.deepEqual(
    ev({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"code":"//@v' } }),
    [{ type: 'progress', stage: 'tool_input', name: 'pine_set_script', chars: 13 }]
  );
  assert.deepEqual(
    ev({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '6"}' } }),
    [{ type: 'progress', stage: 'tool_input', name: 'pine_set_script', chars: 16 }]
  );
});
