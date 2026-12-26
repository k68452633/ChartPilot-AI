// Vendor "agy" (Google Antigravity CLI): command line, event mapping, guard, files, and whole turns with mock-cli\agy.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classify, VENDORS, getVendor, MCP_SERVER } from '../lib/vendors.mjs';
import { resolveCli } from '../lib/resolve-cli.mjs';
import { validateStart } from '../lib/turn.mjs';
import { startHelper, startMsg, rmTmp, mkTmp, alive, waitUntil, ROOT } from './helpers.mjs';

const agy = VENDORS.agy;
const HOME = os.homedir();
const schemaDir = path.join(HOME, '.gemini', 'antigravity-cli', 'mcp', 'chartpilot');

async function scenario(sc, { over = {}, hopts = {} } = {}) {
  const h = startHelper({ scenario: sc, ...hopts });
  const msg = startMsg('agy', over);
  try {
    h.send(msg);
    const terminal = await h.terminal();
    const code = await h.close();
    return { h, msg, terminal, code, log: h.log() };
  } finally {
    for (const e of h.log()) for (const p of [e.pid, e.mcpPid]) if (p && alive(p)) process.kill(p);
    rmTmp(h.tmp);
  }
}
const turnDirOf = (h, id) => path.join(h.tmp, 'chartpilot', id);
const cmd = (over = {}) =>
  agy.buildCommand({
    turnDir: 'C:\\t\\x', systemPrompt: 'SYS', prompt: 'hello', hasTools: true, toolNames: ['get_price'],
    model: '', effort: '', images: [], nodePath: 'C:\\node.exe', helperPath: 'C:\\h\\helper.mjs', env: {}, ...over,
  });

// ---------------------------------------------------------------- G1 table, command line
test('G1 vendor agy is accepted by validateStart; "gemini" is still a bad vendor', () => {
  assert.equal(getVendor('agy'), agy);
  assert.equal(validateStart(startMsg('agy')).ok, true);
  assert.equal(validateStart(startMsg('gemini')).ok, false);
  assert.equal(getVendor('gemini'), null);
  for (const f of ['buildCommand', 'parseEvent', 'classify', 'newState']) assert.equal(typeof agy[f], 'function', f);
});

test('G1 buildCommand: -p prompt, stream-json, base model slug by default, effort 1:1, narrow --settings', () => {
  const c = cmd({ effort: 'xhigh' });
  const a = c.args;
  assert.deepEqual(a.slice(0, 2), ['-p', 'hello']);
  assert.equal(a[a.indexOf('--output-format') + 1], 'stream-json');
  assert.equal(a[a.indexOf('--model') + 1], 'gemini-4-hydrogen');
  assert.equal(a[a.indexOf('--effort') + 1], 'xhigh');
  assert.ok(!a.includes('--dangerously-skip-permissions'));
  const s = JSON.parse(a[a.indexOf('--settings') + 1]);
  assert.deepEqual(s.permissions.allow, ['mcp(chartpilot/*)']);
  assert.ok(s.permissions.deny.includes('run_command(*)') && s.permissions.deny.includes('write_to_file(*)'));
  assert.equal(c.stdin, '');
  assert.equal(cmd({ model: 'gemini-4-hydrogen-low' }).args[cmd({ model: 'gemini-4-hydrogen-low' }).args.indexOf('--model') + 1], 'gemini-4-hydrogen-low');
  assert.ok(!cmd().args.includes('--effort'), 'no effort -> no flag');
  assert.equal(cmd({ images: [{ path: 'x.png', mediaType: 'image/png', base64: 'AA==' }] }).imageDropped, true);
  assert.equal(cmd().imageDropped, false);
});

test('G1/G3 buildCommand: no tools -> no allow rule, no mcp_config; GEMINI.md always', () => {
  const c = cmd({ hasTools: false, toolNames: [] });
  const s = JSON.parse(c.args[c.args.indexOf('--settings') + 1]);
  assert.equal(s.permissions.allow, undefined);
  assert.deepEqual(Object.keys(c.files), ['GEMINI.md']);
  assert.equal(c.files['GEMINI.md'], 'SYS');
});

test('G3 buildCommand: files .agents/mcp_config.json (node + helper --mcp turnDir) and GEMINI.md (system prompt + read_file/call_mcp_tool note)', () => {
  const c = cmd();
  assert.deepEqual(Object.keys(c.files).sort(), ['.agents/mcp_config.json', 'GEMINI.md']);
  const cfg = JSON.parse(c.files['.agents/mcp_config.json']);
  assert.deepEqual(cfg.mcpServers.chartpilot.command, 'C:\\node.exe');
  assert.deepEqual(cfg.mcpServers.chartpilot.args, ['C:\\h\\helper.mjs', '--mcp', 'C:\\t\\x']);
  assert.ok(c.files['GEMINI.md'].startsWith('SYS'));
  assert.ok(c.files['GEMINI.md'].includes('read_file') && c.files['GEMINI.md'].includes('call_mcp_tool'));
  assert.ok(c.files['GEMINI.md'].includes(schemaDir));
});

test('G3 prompt rule: <= 24000 chars -> -p argument; longer -> --input-format stream-json + one NDJSON line on stdin', () => {
  const edge = cmd({ prompt: 'a'.repeat(24000) });
  assert.equal(edge.args[0], '-p');
  assert.equal(edge.stdin, '');
  const long = 'x'.repeat(24001) + '"\n中';
  const c = cmd({ prompt: long });
  assert.ok(!c.args.includes('-p') && c.args[c.args.indexOf('--input-format') + 1] === 'stream-json');
  assert.ok(c.stdin.endsWith('\n') && c.stdin.indexOf('\n') === c.stdin.length - 1, 'exactly one line');
  assert.deepEqual(JSON.parse(c.stdin), { event: 'user', message: { content: long } });
  assert.equal(cmd({ prompt: '-x' }).args[1], '\n-x', 'a prompt starting with "-" is not taken as a flag');
});

// ---------------------------------------------------------------- G1 events
test('G1 parseEvent: text deltas (empty skipped), no thinking, init ignored, result SUCCESS -> done with usage', () => {
  const st = agy.newState({ hasTools: true, toolNames: ['get_price'] });
  const su = (s) => agy.parseEvent({ event: 'step_update', step_update: s }, st);
  assert.deepEqual(agy.parseEvent({ event: 'init', init: { model: 'm', tools: [] } }, st), []);
  assert.deepEqual(su({ step_index: 0, state: 'DONE', step_type: 'user_input' }), []);
  assert.deepEqual(su({ step_index: 1, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 5 } }), []);
  assert.deepEqual(su({ step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: '42' }), [{ type: 'textDelta', text: '42' }]);
  assert.deepEqual(su({ step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: '\n' }), [{ type: 'textDelta', text: '\n' }]);
  assert.deepEqual(su({ step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: '' }), []);
  assert.deepEqual(su({ step_index: 1, state: 'DONE', step_type: 'error_message' }), []);
  assert.deepEqual(
    agy.parseEvent({ event: 'result', result: { status: 'SUCCESS', response: '42\n', usage: { input_tokens: 17642, output_tokens: 266 }, denied_actions: [] } }, st),
    [{ type: 'done', stopReason: 'end_turn', usage: { inputTokens: 17642, outputTokens: 266 } }],
  );
  assert.deepEqual(agy.parseEvent({ event: 'result', result: { status: 'SUCCESS' } }, st), [{ type: 'done', stopReason: 'end_turn' }]);
  assert.deepEqual(agy.parseEvent(null, st), []);
  assert.deepEqual(agy.parseEvent({ event: 'whatever' }, st), []);
});

test('G1 parseEvent: result ERROR is classified (probed bad-model text; quota / sign-in are fixtures, wording ASSUMED)', () => {
  const st = agy.newState({ hasTools: false });
  const r = (error) => agy.parseEvent({ event: 'result', result: { status: 'ERROR', response: '', error } }, st)[0];
  const bad = r('invalid model selection (--model "does-not-exist" --effort ""): model does-not-exist is not recognized as a known model or custom model in settings\nAvailable models:\n  Gemini 4 Hydrogen (High)');
  assert.equal(bad.type, 'error');
  assert.equal(bad.code, 'MODEL_UNAVAILABLE');
  assert.match(bad.detail, /invalid model selection/);
  assert.equal(r('Quota exhausted: weekly limit reached').code, 'QUOTA');
  assert.equal(r('You have exhausted your allowance').code, 'QUOTA');
  assert.equal(r('Please sign in to continue').code, 'NOT_SIGNED_IN');
  assert.equal(r('unauthenticated').code, 'NOT_SIGNED_IN');
  assert.equal(r('boom').code, 'CLI_ERROR');
  assert.equal(agy.classify('usage limit and sign in'), 'QUOTA');
  // the shared classifier is unchanged (agy words are agy-only)
  assert.equal(classify('please sign in'), 'CLI_ERROR');
  assert.equal(classify('invalid model selection'), 'CLI_ERROR');
});

test('G1 parseEvent: non-empty denied_actions -> CLI_ERROR with the actions in detail', () => {
  const st = agy.newState({ hasTools: true, toolNames: ['get_price'] });
  const o = agy.parseEvent({ event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'mcp', display_name: 'McpTool' }] } }, st);
  assert.equal(o.length, 1);
  assert.equal(o[0].type, 'error');
  assert.equal(o[0].code, 'CLI_ERROR');
  assert.match(o[0].detail, /denied_actions/);
  assert.match(o[0].detail, /McpTool/);
  assert.match(o[0].message, /McpTool/);
});

// ---------------------------------------------------------------- G2 guard
test('G2 guard: allowed read_file / call_mcp_tool pass; every other built-in or foreign target is BUILTIN_TOOL_BLOCKED + kill', () => {
  const st = agy.newState({ hasTools: true, toolNames: ['get_price'] });
  const tool = (name, parameters, state = 'ACTIVE') =>
    agy.parseEvent({ event: 'step_update', step_update: { step_type: 'tool', state, tool_name: name, tool_info: { name, parameters } } }, st);
  const blocked = (o) => {
    assert.equal(o.length, 1, JSON.stringify(o));
    assert.equal(o[0].code, 'BUILTIN_TOOL_BLOCKED');
    assert.equal(o[0].kill, true);
  };
  // allowed
  assert.deepEqual(tool('read_file', { Path: path.join(schemaDir, 'get_price.json') }), []);
  assert.deepEqual(tool('read_file', { Path: path.join(schemaDir, 'get_price.json') }, 'DONE'), []);
  assert.deepEqual(tool('call_mcp_tool', { ServerName: 'chartpilot', ToolName: 'get_price', Arguments: { symbol: 'A' } }), []);
  // blocked
  blocked(tool('run_command', { CommandLine: 'dir' }));
  blocked(tool('write_to_file', { TargetFile: 'x' }));
  blocked(tool('search_web', {}));
  blocked(tool('list_dir', { Path: schemaDir }));
  blocked(tool('call_mcp_tool', { ServerName: 'evil', ToolName: 'x' }));
  blocked(tool('call_mcp_tool', { ToolName: 'x' }));
  blocked(tool('read_file', { Path: path.join(HOME, '.gemini', 'antigravity-cli', 'mcp', 'other', 'x.json') }));
  blocked(tool('read_file', { Path: path.join(HOME, '.gemini', 'oauth_creds.json') }));
  blocked(tool('read_file', { Path: path.join(schemaDir, '..', '..', '..', 'oauth_creds.json') }), 'traversal');
  blocked(tool('read_file', { Path: schemaDir }), 'the directory itself');
  blocked(tool('read_file', { Path: 'get_price.json' }), 'relative path');
  blocked(tool('read_file', {}));
  blocked(tool('', {}));
  // a tool step without tools being offered: nothing is allowed
  const none = agy.newState({ hasTools: false });
  blocked(agy.parseEvent({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: path.join(schemaDir, 'a.json') } } } }, none));
  // name only in tool_name (no tool_info) is still checked
  blocked(agy.parseEvent({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command' } }, st));
});

// ---------------------------------------------------------------- resolveCli
test('G1 resolveCli agy: env override > agy.exe on PATH > %LOCALAPPDATA%\\agy\\bin\\agy.exe (not on PATH)', () => {
  const tmp = mkTmp('agyres');
  try {
    const local = path.join(tmp, 'local');
    const binDir = path.join(local, 'agy', 'bin');
    const pathDir = path.join(tmp, 'onpath');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(pathDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'agy.exe'), '');
    const base = { platform: 'win32', home: path.join(tmp, 'home'), nodePath: 'node' };
    const r = resolveCli(agy, { ...base, env: { PATH: '', LOCALAPPDATA: local } });
    assert.equal(r.path, path.join(binDir, 'agy.exe'));
    assert.deepEqual(r.prefixArgs, []);
    fs.writeFileSync(path.join(pathDir, 'agy.exe'), '');
    assert.equal(resolveCli(agy, { ...base, env: { PATH: pathDir, LOCALAPPDATA: local } }).path, path.join(pathDir, 'agy.exe'));
    const mock = path.join(ROOT, 'mock-cli', 'agy.mjs');
    assert.equal(resolveCli(agy, { ...base, env: { PATH: pathDir, LOCALAPPDATA: local, CHARTPILOT_AGY_CLI: mock } }).path, mock);
    assert.equal(resolveCli(agy, { ...base, env: { PATH: '', LOCALAPPDATA: path.join(tmp, 'nothing') } }), null);
    // other vendors do not look into the agy folder
    assert.equal(resolveCli(VENDORS.claude, { ...base, env: { PATH: '', LOCALAPPDATA: local } }), null);
  } finally {
    rmTmp(tmp);
  }
});

// ---------------------------------------------------------------- G4 whole turns
test('G4 agy success: ready, read_file + call_mcp_tool relayed once, text, done; flags and files as probed', async () => {
  const seen = [];
  const { h, msg, terminal, log } = await scenario('tools', {
    over: { model: 'gemini-4-hydrogen-high', effort: 'high' },
    hopts: { onToolCall: (m) => (seen.push(m), { isError: false, result: { price: 42 } }) },
  });
  assert.equal(terminal.type, 'done', JSON.stringify(h.messages).slice(0, 800));
  assert.equal(terminal.stopReason, 'end_turn');
  assert.equal(terminal.imageDropped, false);
  assert.ok(terminal.usage.inputTokens > 0);
  const types = h.types();
  assert.equal(types[0], 'ready');
  assert.equal(h.messages[0].vendor, 'agy');
  assert.match(h.messages[0].cliVersion, /1\.5\.27/);
  assert.ok(h.messages[0].cliPath.endsWith('agy.mjs'));
  assert.ok(types.indexOf('toolCall') > 0 && types.indexOf('toolCall') < types.indexOf('textDelta'));
  assert.equal(types.filter((t) => t === 'done' || t === 'error').length, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, 'get_price');
  assert.deepEqual(seen[0].args, { symbol: 'v0' });
  const text = h.messages.filter((m) => m.type === 'textDelta').map((m) => m.text).join('');
  assert.ok(text.includes('{"price":42}'), text);
  assert.equal(h.messages.filter((m) => m.type === 'thinkingDelta').length, 0);
  const e = log[0];
  assert.deepEqual(e.problems, []);
  assert.equal(e.cwd.toLowerCase().includes(path.join('chartpilot', msg.turnId).toLowerCase()), true, 'cwd = turnDir');
  assert.equal(e.argv[0], '-p');
  assert.equal(e.promptVia, 'arg');
  assert.equal(e.promptLen, 'hello'.length);
  assert.equal(e.model, 'gemini-4-hydrogen-high');
  assert.equal(e.effort, 'high');
  assert.match(e.gemini, /^You are a test\./);
  assert.equal(e.mcpArgs.at(-2), '--mcp');
  assert.equal(fs.existsSync(turnDirOf(h, msg.turnId)), false, 'turnDir (with .agents and GEMINI.md) removed after done');
});

test('G4 agy one-shot (tools: []) and default model; no MCP server started', async () => {
  const { h, terminal, log } = await scenario('oneshot', { over: { tools: [] } });
  assert.equal(terminal.type, 'done');
  assert.deepEqual(log[0].problems, []);
  assert.equal(log[0].model, 'gemini-4-hydrogen');
  assert.equal(log[0].mcpPid, undefined);
  assert.equal(h.types().includes('toolCall'), false);
});

test('G4 agy bad model -> MODEL_UNAVAILABLE (exit 1, result ERROR), zh-TW message', async () => {
  const { terminal, h } = await scenario('badmodel', { over: { tools: [], model: 'does-not-exist' } });
  assert.equal(terminal.type, 'error', JSON.stringify(h.messages).slice(0, 600));
  assert.equal(terminal.code, 'MODEL_UNAVAILABLE');
  assert.match(terminal.message, /[\u4e00-\u9fff]/);
  assert.match(terminal.detail, /does-not-exist/);
  assert.equal(h.messages.filter((m) => m.type === 'error' || m.type === 'done').length, 1);
});

for (const [sc, code] of [['quota', 'QUOTA'], ['notsigned', 'NOT_SIGNED_IN']]) {
  test(`G4 agy ${sc} fixture -> ${code}`, async () => {
    const { terminal, h } = await scenario(sc, { over: { tools: [] } });
    assert.equal(terminal.type, 'error', JSON.stringify(h.messages).slice(0, 600));
    assert.equal(terminal.code, code);
    assert.match(terminal.message, /Antigravity/);
    assert.match(terminal.message, /[\u4e00-\u9fff]/);
  });
}

test('G4 agy exit 1 without a result event -> CLI_ERROR with exit code and stderr tail', async () => {
  const { terminal } = await scenario('exit1', { over: { tools: [] } });
  assert.equal(terminal.code, 'CLI_ERROR');
  assert.match(terminal.detail, /exit 1/);
  assert.match(terminal.detail, /something exploded/);
});

test('G4 agy denied action (exit 0, result SUCCESS + denied_actions) -> CLI_ERROR with detail', async () => {
  const { terminal, h } = await scenario('denied');
  assert.equal(terminal.type, 'error', JSON.stringify(h.messages).slice(0, 600));
  assert.equal(terminal.code, 'CLI_ERROR');
  assert.match(terminal.detail, /denied_actions/);
  assert.match(terminal.detail, /McpTool/);
});

for (const [sc, what] of [['run_command', 'run_command'], ['foreign-server', 'evil/x'], ['foreign-read', 'read_file']]) {
  test(`G4 agy guard: ${sc} -> BUILTIN_TOOL_BLOCKED and CLI killed`, async () => {
    const { terminal, log, h } = await scenario(sc);
    assert.equal(terminal.type, 'error', JSON.stringify(h.messages).slice(0, 600));
    assert.equal(terminal.code, 'BUILTIN_TOOL_BLOCKED');
    assert.ok(terminal.detail.includes(what), terminal.detail);
    assert.ok(await waitUntil(() => !alive(log[0].pid), 5000), 'CLI pid gone');
    assert.ok(await waitUntil(() => !alive(log[0].mcpPid), 5000), 'MCP pid gone');
  });
}

test('G4 agy long prompt (> 24000 chars, quotes, newlines, non-ASCII) arrives on stdin as one stream-json message', async () => {
  const long = ('長提示 "quoted"\nline ' + 'y'.repeat(100)).repeat(250);
  assert.ok(long.length > 24000);
  const { terminal, log, h } = await scenario('tools', { over: { prompt: long } });
  assert.equal(terminal.type, 'done', JSON.stringify(h.messages).slice(0, 600));
  const e = log[0];
  assert.deepEqual(e.problems, []);
  assert.equal(e.promptVia, 'stdin');
  assert.equal(e.promptLen, long.length);
  assert.ok(!e.argv.includes('-p'));
  assert.equal(e.argv[e.argv.indexOf('--input-format') + 1], 'stream-json');
});

for (const how of ['cancel', 'eof']) {
  test(`G4 agy ${how}: kills the CLI tree, .agents\\mcp_config.json and GEMINI.md exist during the run and are removed with turnDir`, async () => {
    const h = startHelper({ scenario: 'hang' });
    const msg = startMsg('agy');
    try {
      h.send(msg);
      await h.waitFor((m) => m.type === 'ready');
      assert.ok(await waitUntil(() => h.log().some((e) => e.mcpPid), 8000), 'mock started');
      await new Promise((r) => setTimeout(r, 500));
      const { pid, mcpPid } = h.log()[0];
      assert.ok(alive(pid) && alive(mcpPid));
      const dir = turnDirOf(h, msg.turnId);
      assert.ok(fs.existsSync(path.join(dir, '.agents', 'mcp_config.json')));
      assert.ok(fs.existsSync(path.join(dir, 'GEMINI.md')));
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
      assert.equal(fs.existsSync(dir), false, 'turnDir gone');
    } finally {
      for (const e of h.log()) for (const p of [e.pid, e.mcpPid]) if (p && alive(p)) process.kill(p);
      rmTmp(h.tmp);
    }
  });
}

test('G1 test command with vendor agy -> testResult OK; API-key variables stripped as for the other vendors', async () => {
  const h = startHelper({ scenario: 'oneshot', env: { ANTHROPIC_API_KEY: 'k1', OPENAI_API_KEY: 'k2' } });
  try {
    h.send({ v: 1, type: 'test', vendor: 'agy', model: '' });
    const r = await h.terminal();
    await h.close();
    assert.equal(r.type, 'testResult');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.vendor, 'agy');
    assert.match(r.reply, /OK/);
    assert.match(r.cliVersion, /1\.5\.27/);
    assert.deepEqual(h.log()[0].problems, []);
    assert.equal(h.log()[0].env.ANTHROPIC_API_KEY, null);
    assert.equal(h.log()[0].env.NO_COLOR, '1');
  } finally {
    for (const e of h.log()) for (const p of [e.pid, e.mcpPid]) if (p && alive(p)) process.kill(p);
    rmTmp(h.tmp);
  }
});

test('G1 agy CLI_MISSING', async () => {
  const { terminal, h } = await scenario('tools', { hopts: { env: { CHARTPILOT_AGY_CLI: path.join(ROOT, 'nope', 'agy.mjs') } } });
  assert.equal(terminal.code, 'CLI_MISSING');
  assert.equal(h.types().includes('ready'), false);
});

// ---------------------------------------------------------------- G5 install.ps1 / README
const winOnly = process.platform !== 'win32';
test('G5 install.ps1 -DryRun mentions Antigravity (agy), still has no "key" and changes no registry', { skip: winOnly }, async () => {
  const { spawnSync } = await import('node:child_process');
  const KEY = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.chartpilot.helper';
  const keyExists = () =>
    spawnSync('powershell.exe', ['-NoProfile', '-Command', `Test-Path '${KEY}'`], { encoding: 'utf8', windowsHide: true }).stdout.trim() === 'True';
  const before = keyExists();
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'install.ps1'), '-ExtensionId', 'abcdefghijklmnopabcdefghijklmnop', '-DryRun'],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Antigravity/);
  assert.match(r.stdout, /agy/);
  assert.match(r.stdout, /LOCALAPPDATA%\\agy\\bin/);
  const json = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'), r.stdout.lastIndexOf('}') + 1));
  assert.equal('key' in json, false);
  assert.equal(keyExists(), before, 'registry unchanged');
});

test('G5 README (zh-TW) documents agy: path, sign-in, env override', () => {
  const md = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  for (const s of ['Antigravity', '%LOCALAPPDATA%\\agy\\bin\\agy.exe', 'CHARTPILOT_AGY_CLI', '執行一次 `agy`']) assert.ok(md.includes(s), s);
  assert.match(md, /[一-鿿]/);
});
