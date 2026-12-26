// Mock `codex` CLI for tests: checks the flags the helper must pass, then plays a scenario.
import fs from 'node:fs';
import { SCENARIO, CALLS, log, readStdin, envReport, McpClient, sampleArgs, hang } from './common.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  console.log('codex-cli 0.175.0');
  process.exit(0);
}

// codex always prints an approval warning on stderr: the helper must not treat it as an error.
process.stderr.write('Reading additional input from stdin...\nWARNING: This thread is configured to ask a human for approval.\n');

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const problems = [];
const need = (cond, msg) => {
  if (!cond) problems.push(msg);
};

const cfg = {};
let model;
const images = [];
const flags = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-c') {
    const kv = argv[++i];
    const eq = kv.indexOf('=');
    cfg[kv.slice(0, eq)] = kv.slice(eq + 1);
  } else if (a === '-m') model = argv[++i];
  else if (a === '-i') images.push(argv[++i]);
  else if (a === '--disable') flags.push(`disable:${argv[++i]}`);
  else flags.push(a);
}
const parseStr = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    problems.push(`not a TOML/JSON string: ${s}`);
    return '';
  }
};

need(argv[0] === 'exec', 'exec');
for (const f of ['--json', '--skip-git-repo-check', '--ephemeral', 'disable:shell_tool']) need(flags.includes(f), f);
need(!!model, '-m always passed');
const sysFile = cfg.model_instructions_file ? parseStr(cfg.model_instructions_file) : '';
need(sysFile && !sysFile.includes('\\') && fs.existsSync(sysFile), 'model_instructions_file forward slashes + exists');
const wantTools = !['text', 'codex-unsupported', 'quota', 'notsigned', 'exit1', 'oneshot'].includes(SCENARIO);
let mcpCmd;
let mcpArgs;
if (wantTools) {
  mcpCmd = parseStr(cfg['mcp_servers.chartpilot.command'] ?? '');
  mcpArgs = parseStr(cfg['mcp_servers.chartpilot.args'] ?? '[]');
  need(!!mcpCmd && !mcpCmd.includes('\\'), 'mcp command forward slashes');
  need(Array.isArray(mcpArgs) && mcpArgs.length === 3 && mcpArgs[1] === '--mcp' && mcpArgs.every((x) => !x.includes('\\')), 'mcp args forward slashes');
  need(cfg['mcp_servers.chartpilot.default_tools_approval_mode'] === '"approve"', 'approval mode');
} else {
  need(!('mcp_servers.chartpilot.command' in cfg), 'no mcp server in one-shot');
}
for (const im of images) need(fs.existsSync(im), '-i file exists');

const prompt = await readStdin();
const entry = { event: 'start', vendor: 'codex', pid: process.pid, cwd: process.cwd(), argv, model, env: envReport(), problems, promptLen: prompt.length, image: images[0] ?? null, images };

if (problems.length) {
  log(entry);
  out({ type: 'error', message: `MOCK_ASSERT missing/bad: ${problems.join('; ')}` });
  out({ type: 'turn.failed', error: { message: `MOCK_ASSERT missing/bad: ${problems.join('; ')}` } });
  process.exit(1);
}

let mcp = null;
if (wantTools) {
  mcp = new McpClient(mcpCmd, mcpArgs);
  entry.mcpPid = mcp.pid;
  entry.mcpArgs = mcpArgs;
}
log(entry);

out({ type: 'thread.started', thread_id: 't1' });
out({ type: 'turn.started' });
out({ type: 'item.completed', item: { id: 'w', type: 'error', message: 'Model metadata for `x` not found. Defaulting to fallback metadata.' } });

const fail = (message, code = 1) => {
  out({ type: 'error', message });
  out({ type: 'turn.failed', error: { message } });
  process.exit(code);
};

switch (SCENARIO) {
  case 'codex-unsupported':
    fail("The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account.");
    break;
  case 'quota':
    fail('You have hit your usage limit. Try again later.');
    break;
  case 'notsigned':
    fail('Not logged in. Run `codex login` first.');
    break;
  case 'exit1':
    process.exit(1);
    break;
  case 'text':
  case 'oneshot':
    out({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'OK' } });
    out({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } });
    process.exit(0);
    break;
  case 'command':
    out({ type: 'item.started', item: { id: 'c0', type: 'command_execution', command: 'dir', status: 'in_progress' } });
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
      out({ type: 'item.started', item: { id: `i${i}`, type: 'mcp_tool_call', server: 'chartpilot', tool: tools[0].name, arguments: args, result: null, error: null, status: 'in_progress' } });
      const r = await mcp.call(tools[0].name, args);
      results.push(r);
      out({ type: 'item.completed', item: { id: `i${i}`, type: 'mcp_tool_call', server: 'chartpilot', tool: tools[0].name, arguments: args, result: { content: [{ type: 'text', text: r.text }] }, error: null, status: 'completed' } });
    }
    const last = results[results.length - 1];
    out({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: `done:${results.length}:${last.isError ? 'ERR' : 'ok'}:${last.text}` } });
    out({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 7 } });
    mcp.proc.stdin.end();
    setTimeout(() => process.exit(0), 100);
  }
}
