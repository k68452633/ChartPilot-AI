// Mock `claude` CLI for tests: checks the flags the helper must pass, then plays a scenario.
import fs from 'node:fs';
import path from 'node:path';
import { SCENARIO, CALLS, log, readStdin, envReport, McpClient, sampleArgs, hang } from './common.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  console.log('2.1.201 (Claude Code)');
  process.exit(0);
}

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const problems = [];
const need = (cond, msg) => {
  if (!cond) problems.push(msg);
};
const has = (f) => argv.includes(f);
const val = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : undefined;
};

need(has('-p'), '-p');
need(val('--output-format') === 'stream-json', '--output-format stream-json');
need(has('--verbose'), '--verbose');
need(has('--include-partial-messages'), '--include-partial-messages');
need(has('--strict-mcp-config'), '--strict-mcp-config');
need(has('--tools') && val('--tools') === '', '--tools ""');
need(has('--no-session-persistence'), '--no-session-persistence');
need(!has('--bare'), 'no --bare');
need(has('--system-prompt') || has('--system-prompt-file'), 'system prompt');
if (has('--effort')) need(['low', 'medium', 'high', 'xhigh', 'max'].includes(val('--effort')), '--effort value');
const wantTools = !['text', 'claude-404', 'quota', 'notsigned', 'exit1', 'oneshot'].includes(SCENARIO);
if (wantTools) {
  need(has('--mcp-config') && fs.existsSync(val('--mcp-config')), '--mcp-config file');
  need(/^mcp__chartpilot__\w+(,mcp__chartpilot__\w+)*$/.test(val('--allowedTools') ?? ''), '--allowedTools');
} else {
  need(!has('--allowedTools'), 'no --allowedTools in one-shot');
}

const prompt = await readStdin();
let mcp = null;
const entry = { event: 'start', vendor: 'claude', pid: process.pid, cwd: process.cwd(), argv, env: envReport(), problems, promptLen: prompt.length };

const init = (status) =>
  out({
    type: 'system',
    subtype: 'init',
    session_id: 's1',
    tools: status === 'connected' ? ['mcp__chartpilot__x'] : [],
    mcp_servers: wantTools ? [{ name: 'chartpilot', status }] : [],
  });
const result = (o) =>
  out({ type: 'result', subtype: 'success', is_error: false, api_error_status: null, result: '', session_id: 's1', usage: { input_tokens: 10, output_tokens: 5 }, ...o });
const delta = (text, kind = 'text') =>
  out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: kind === 'text' ? { type: 'text_delta', text } : { type: 'thinking_delta', thinking: text } } });
const msgStart = () => out({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });

if (problems.length) {
  log(entry);
  result({ is_error: true, result: `MOCK_ASSERT missing/bad: ${problems.join('; ')}` });
  process.exit(1);
}

if (wantTools) {
  const cfg = JSON.parse(fs.readFileSync(val('--mcp-config'), 'utf8')).mcpServers.chartpilot;
  mcp = new McpClient(cfg.command, cfg.args);
  entry.mcpPid = mcp.pid;
  entry.mcpArgs = cfg.args;
}
log(entry);

switch (SCENARIO) {
  case 'claude-404':
    result({ is_error: true, api_error_status: 404, result: "There's an issue with the selected model (nope). It may not exist or you may not have access to it." });
    process.exit(1);
    break;
  case 'quota':
    result({ is_error: true, api_error_status: 429, result: 'Claude usage limit reached. Your limit will reset at 5pm.' });
    process.exit(1);
    break;
  case 'notsigned':
    result({ is_error: true, api_error_status: 401, result: 'Invalid API key · Please run /login' });
    process.exit(1);
    break;
  case 'exit1':
    process.stderr.write('mock: something exploded\n');
    process.exit(1);
    break;
  case 'text':
  case 'oneshot':
    init('connected');
    msgStart();
    delta('thinking...', 'thinking');
    delta('OK');
    delta(` (${path.basename(process.cwd())})`);
    result({ result: 'OK' });
    break;
  case 'bash':
    init('connected');
    out({ type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'dir' } }] } });
    hang();
    break;
  case 'mcpfail':
    init('failed');
    hang();
    break;
  case 'hang': {
    await mcp.handshake();
    init('connected');
    msgStart();
    delta('started');
    hang();
    break;
  }
  default: {
    // 'tools', 'tool151', 'toolslow'
    const { init: ini, tools } = await mcp.handshake();
    entry.protocol = ini.result?.protocolVersion;
    init(ini.result ? 'connected' : 'failed');
    msgStart();
    delta('plan', 'thinking');
    const results = [];
    for (let i = 0; i < CALLS; i++) {
      const r = await mcp.call(tools[0].name, sampleArgs(tools[0], i));
      results.push(r);
      out({ type: 'assistant', message: { id: `m-${i}`, content: [{ type: 'tool_use', id: `t${i}`, name: `mcp__chartpilot__${tools[0].name}`, input: {} }] } });
    }
    const last = results[results.length - 1];
    delta(`done:${results.length}:${last.isError ? 'ERR' : 'ok'}:${last.text}`);
    result({ result: 'done' });
    mcp.proc.stdin.end();
    setTimeout(() => process.exit(0), 100);
  }
}
