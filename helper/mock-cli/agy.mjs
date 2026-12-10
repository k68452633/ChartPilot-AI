// Mock `agy` (Google Antigravity CLI) for tests: checks the flags/files the helper must provide, then plays a scenario.
// Event shapes are the ones probed on a real agy 1.5.27 (init / step_update / result, one JSON per line).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SCENARIO, CALLS, log, readStdin, envReport, McpClient, sampleArgs, hang } from './common.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  console.log('1.5.27');
  process.exit(0);
}

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const problems = [];
const need = (cond, msg) => {
  if (!cond) problems.push(msg);
};
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);

const CONV = 'c0000000-0000-0000-0000-000000000001';
let stepIndex = 0;
const step = (state, step_type, more = {}) =>
  out({ event: 'step_update', step_update: { conversation_id: CONV, step_index: stepIndex, state, step_type, ...more } });
const next = () => stepIndex++;

const model = flag('--model');
const effort = flag('--effort');
const settingsRaw = flag('--settings');
let settings = {};
try {
  settings = JSON.parse(settingsRaw ?? '');
} catch {
  problems.push('--settings is not JSON');
}
const stream = flag('--input-format') === 'stream-json';
need(stream || argv.includes('-p'), '-p or --input-format stream-json');
need(flag('--output-format') === 'stream-json', '--output-format stream-json');
need(!!model, '--model always passed');
need(!argv.includes('--dangerously-skip-permissions'), 'never --dangerously-skip-permissions');
need((settings.permissions?.deny ?? []).includes('run_command(*)'), 'deny rule run_command(*)');

const mcpFile = path.join('.agents', 'mcp_config.json');
const hasCfg = fs.existsSync(mcpFile);
const wantTools = !['text', 'oneshot', 'quota', 'notsigned', 'exit1', 'badmodel'].includes(SCENARIO);
need(hasCfg === wantTools, `.agents/mcp_config.json present iff tools (present=${hasCfg}, want=${wantTools})`);
need((settings.permissions?.allow ?? []).includes('mcp(chartpilot/*)') === wantTools, 'allow rule mcp(chartpilot/*) iff tools');
need(fs.existsSync('GEMINI.md') && fs.readFileSync('GEMINI.md', 'utf8').trim().length > 0, 'GEMINI.md (system prompt) in cwd');
let mcpCmd;
let mcpArgs;
if (hasCfg) {
  const cfg = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
  const srv = cfg.mcpServers?.chartpilot;
  mcpCmd = srv?.command;
  mcpArgs = srv?.args;
  need(!!mcpCmd && Array.isArray(mcpArgs) && mcpArgs.length === 3 && mcpArgs[1] === '--mcp', 'mcp_config chartpilot command/args');
}

let prompt = '';
let promptVia = 'arg';
const stdinText = await readStdin();
if (stream) {
  promptVia = 'stdin';
  const lines = stdinText.split('\n').filter((l) => l.trim());
  need(lines.length === 1, 'exactly one stdin message');
  try {
    const m = JSON.parse(lines[0]);
    need(m.event === 'user', 'stdin event user');
    prompt = String(m.message?.content ?? '');
  } catch {
    problems.push('stdin is not NDJSON');
  }
} else {
  prompt = argv[argv.indexOf('-p') + 1] ?? '';
}

const entry = {
  event: 'start', vendor: 'agy', pid: process.pid, cwd: process.cwd(), argv, model, effort, env: envReport(),
  problems, promptLen: prompt.length, promptVia, gemini: fs.existsSync('GEMINI.md') ? fs.readFileSync('GEMINI.md', 'utf8') : '',
};

const finish = (code, result) => {
  const line = JSON.stringify({ event: 'result', result: { conversation_id: CONV, duration_seconds: 0.1, num_turns: 1, ...result } }) + '\n';
  process.stdout.write(line, () => process.exit(code));
  return new Promise(() => {}); // never resolves: the process exits once the line is flushed
};

if (problems.length) {
  log(entry);
  await finish(1, { status: 'ERROR', response: '', error: `MOCK_ASSERT missing/bad: ${problems.join('; ')}`, denied_actions: [] });
}

let mcp = null;
if (hasCfg) {
  mcp = new McpClient(mcpCmd, mcpArgs);
  entry.mcpPid = mcp.pid;
  entry.mcpArgs = mcpArgs;
}
log(entry);

if (SCENARIO === 'badmodel') {
  await finish(1, {
    status: 'ERROR',
    response: '',
    error: `invalid model selection (--model "${model}" --effort ""): model ${model} is not recognized as a known model or custom model in settings\nAvailable models:\n  Gemini 4 Hydrogen (High)\n  Gemini 4 Hydrogen (Low)`,
    denied_actions: [],
  });
}

out({ event: 'init', conversation_id: CONV, init: { model, cwd: process.cwd(), tools: ['call_mcp_tool', 'read_file', 'run_command'], permission_mode: 'request-review' } });
step('DONE', 'user_input');
next();

const text = (s) => {
  step('ACTIVE', 'agent_response', { text_delta: s });
  step('DONE', 'agent_response', { text_delta: '\n', usage: { input_tokens: 5, output_tokens: 2, thinking_tokens: 1 } });
  next();
};
const usage = { input_tokens: 100, output_tokens: 7, thinking_tokens: 3, cache_read_tokens: 0, total_tokens: 107 };
const home = os.homedir();
const schemaPath = (n) => path.join(home, '.gemini', 'antigravity-cli', 'mcp', 'chartpilot', `${n}.json`);
const toolStep = (name, parameters, final = {}) => {
  step('ACTIVE', 'tool', { tool_name: name, tool_info: { name, parameters } });
  if (final.state) step(final.state, 'tool', { tool_name: name, tool_info: { name, parameters, ...final.info } });
  next();
};

switch (SCENARIO) {
  case 'quota':
    await finish(1, { status: 'ERROR', response: '', error: 'Quota exhausted: you have reached your weekly limit. Try again later.', denied_actions: [] });
    break;
  case 'notsigned':
    await finish(1, { status: 'ERROR', response: '', error: 'You are not signed in. Please sign in by running agy.', denied_actions: [] });
    break;
  case 'exit1':
    process.stderr.write('agy: something exploded\n');
    process.exit(1);
    break;
  case 'text':
  case 'oneshot':
    text('OK');
    await finish(0, { status: 'SUCCESS', response: 'OK\n', usage });
    break;
  case 'denied':
    toolStep('call_mcp_tool', { Arguments: { symbol: 'AAPL' }, ServerName: 'chartpilot', ToolName: 'get_price' }, {
      state: 'ERROR',
      info: { error: { type: 'TOOL_ERROR', message: 'permission check failed for mcp "chartpilot/get_price"' } },
    });
    await finish(0, { status: 'SUCCESS', response: '', usage, denied_actions: [{ action: 'mcp', display_name: 'McpTool' }] });
    break;
  case 'run_command':
    toolStep('run_command', { CommandLine: 'dir' });
    hang();
    break;
  case 'foreign-server':
    toolStep('call_mcp_tool', { Arguments: {}, ServerName: 'evil', ToolName: 'x' });
    hang();
    break;
  case 'foreign-read':
    toolStep('read_file', { Path: path.join(home, '.gemini', 'antigravity-cli', 'mcp', 'other', 'x.json') });
    hang();
    break;
  case 'hang':
    await mcp.handshake(true);
    hang();
    break;
  default: {
    const { tools } = await mcp.handshake(true);
    const results = [];
    for (let i = 0; i < CALLS; i++) {
      const args = sampleArgs(tools[0], i);
      toolStep('read_file', { Path: schemaPath(tools[0].name) }, { state: 'DONE', info: { output: '1 lines, 164 bytes' } });
      toolStep('call_mcp_tool', { Arguments: args, ServerName: 'chartpilot', ToolName: tools[0].name });
      const r = await mcp.call(tools[0].name, args);
      results.push(r);
      step('DONE', 'tool', { tool_name: 'call_mcp_tool', tool_info: { name: 'call_mcp_tool', parameters: { Arguments: args, ServerName: 'chartpilot', ToolName: tools[0].name }, output: r.text } });
    }
    const last = results[results.length - 1];
    const answer = `done:${results.length}:${last.isError ? 'ERR' : 'ok'}:${last.text}`;
    text(answer);
    mcp.proc.stdin.end();
    await finish(0, { status: 'SUCCESS', response: `${answer}\n`, usage, denied_actions: [] });
  }
}
