// Mock `claude` CLI for tests: checks the flags the helper must pass, then plays a scenario.
import fs from 'node:fs';
import path from 'node:path';
import { SCENARIO, CALLS, log, readStdin, lineReader, envReport, McpClient, sampleArgs, hang } from './common.mjs';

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
const wantTools = !['text', 'claude-404', 'quota', 'notsigned', 'exit1', 'oneshot', 'safeguard'].includes(SCENARIO);
if (wantTools) {
  need(has('--mcp-config') && fs.existsSync(val('--mcp-config')), '--mcp-config file');
  need(/^mcp__chartpilot__\w+(,mcp__chartpilot__\w+)*$/.test(val('--allowedTools') ?? ''), '--allowedTools');
} else {
  need(!has('--allowedTools'), 'no --allowedTools in one-shot');
}

// Turns with tools: --replay-user-messages, stdin stays open and each line is echoed once "the model has it".
const replaying = has('--replay-user-messages');
need(replaying === has('--allowedTools'), '--replay-user-messages exactly in turns with tools');
if (replaying) need(val('--input-format') === 'stream-json', '--input-format stream-json with --replay-user-messages');
const lines = replaying ? lineReader() : null;
let prompt = replaying ? await lines.next() : await readStdin();
// --input-format stream-json: a user-message JSON line (text block, then image blocks)
let imageBlocks = 0;
let firstLine = null;
if (val('--input-format') === 'stream-json') {
  try {
    const m = JSON.parse(prompt);
    if (replaying) {
      need(typeof m.uuid === 'string' && m.uuid.length > 0, 'first line has a uuid');
      firstLine = m;
    }
    need(m.type === 'user' && m.message?.role === 'user' && Array.isArray(m.message.content), 'stream-json user message');
    const blocks = m.message?.content ?? [];
    need(blocks[0]?.type === 'text', 'first block is text');
    const imgs = blocks.filter((b) => b.type === 'image');
    need(imgs.every((b) => b.source?.type === 'base64' && /^image\//.test(b.source.media_type) && b.source.data), 'image blocks are base64');
    imageBlocks = imgs.length;
    prompt = String(blocks[0]?.text ?? '');
  } catch {
    need(false, 'stdin is valid JSON under --input-format stream-json');
  }
}
let mcp = null;
const INJECTS = Number(process.env.CHARTPILOT_MOCK_INJECTS || 1);
const entry = { event: 'start', vendor: 'claude', pid: process.pid, cwd: process.cwd(), argv, env: envReport(), problems, promptLen: prompt.length, imageBlocks };

const echo = (line, content = line.message.content) =>
  out({ type: 'user', message: { role: 'user', content }, session_id: 's1', parent_tool_use_id: null, uuid: line.uuid, isReplay: true });
const init = (status) => {
  out({
    type: 'system',
    subtype: 'init',
    session_id: 's1',
    tools: status === 'connected' ? ['mcp__chartpilot__x'] : [],
    mcp_servers: wantTools ? [{ name: 'chartpilot', status }] : [],
  });
  if (firstLine) echo(firstLine);
  firstLine = null;
};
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
  case 'safeguard':
    process.stderr.write('mock: request refused by safeguards\n');
    result({ is_error: true, api_error_status: 400, result: "API Error: Opus 5.5's safeguards flagged this message (https://www.anthropic.com/legal/aup). It looked like a request for Claude's internal reasoning." });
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
  // inject-*: wait for CHARTPILOT_MOCK_INJECTS more input lines, then answer the way the real CLI does.
  case 'inject-tool': // the lines arrive while the tool runs: taken into the same answer
  case 'inject-text': // the lines arrive while the answer streams: result, echo, second answer, second result
  case 'inject-noreplay':
  case 'inject-error':
  case 'inject-crash':
  case 'inject-exit0':
  case 'inject-hang': {
    const { tools } = await mcp.handshake();
    init('connected');
    msgStart();
    if (SCENARIO === 'inject-tool') await mcp.call(tools[0].name, sampleArgs(tools[0], 0));
    else delta('first answer');
    const got = [];
    for (let i = 0; i < INJECTS; i++) got.push(JSON.parse(await lines.next()));
    const textOf = (l) => l.message.content.find((b) => b.type === 'text')?.text ?? '';
    log({
      event: 'injects',
      lines: got.map((l) => ({ uuid: l.uuid, text: textOf(l), images: l.message.content.filter((b) => b.type === 'image').length })),
    });
    const heard = got.map(textOf).join('|');
    if (SCENARIO === 'inject-tool') {
      got.forEach((l) => echo(l));
      delta(`final:${heard}`);
      result({ result: 'done' });
    } else {
      result({ result: 'first answer' });
      if (SCENARIO === 'inject-noreplay') hang();
      else if (SCENARIO === 'inject-exit0') process.exit(0);
      else if (SCENARIO === 'inject-crash') {
        process.stderr.write('mock: crashed after the first result\n');
        process.exit(1);
      } else {
        // like the real CLI: every uuid is echoed; the last echo carries the merged content
        got.slice(0, -1).forEach((l) => echo(l));
        echo(got.at(-1), got.flatMap((l) => l.message.content));
        init('connected');
        msgStart();
        if (SCENARIO === 'inject-hang') {
          delta('second started');
          hang();
        } else if (SCENARIO === 'inject-error') {
          result({ is_error: true, api_error_status: 429, result: 'Claude usage limit reached.' });
        } else {
          delta(`second:${heard}`);
          result({ result: 'second', usage: { input_tokens: 20, output_tokens: 7 } });
        }
      }
    }
    if (SCENARIO !== 'inject-noreplay' && SCENARIO !== 'inject-hang') {
      await lines.next(); // like the real CLI: exits only after stdin ends
      process.exit(0);
    }
    break;
  }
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
