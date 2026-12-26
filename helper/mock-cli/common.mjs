// Shared bits of the mock claude / codex CLIs (tests only; they never talk to a network).
import fs from 'node:fs';
import { spawn } from 'node:child_process';

export const SCENARIO = process.env.CHARTPILOT_MOCK_SCENARIO || 'tools';
export const CALLS = Number(process.env.CHARTPILOT_MOCK_CALLS || 1);
export const STRIPPED = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY',
];

export function log(entry) {
  const f = process.env.CHARTPILOT_MOCK_LOG;
  if (f) fs.appendFileSync(f, JSON.stringify(entry) + '\n');
}

export function readStdin() {
  return new Promise((resolve) => {
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (s += d));
    process.stdin.on('end', () => resolve(s));
  });
}

// Open stdin (--replay-user-messages): one input line at a time; next() resolves null once stdin ended.
export function lineReader() {
  const lines = [];
  let buf = '';
  let ended = false;
  let waiter = null;
  const wake = () => {
    if (!waiter || (!lines.length && !ended)) return;
    const w = waiter;
    waiter = null;
    w(lines.length ? lines.shift() : null);
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      lines.push(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
    wake();
  });
  process.stdin.on('end', () => {
    ended = true;
    wake();
  });
  return {
    next: () =>
      new Promise((resolve) => {
        waiter = resolve;
        wake();
      }),
  };
}

export function envReport() {
  const e = {};
  for (const k of STRIPPED) e[k] = process.env[k] ?? null;
  e.NO_COLOR = process.env.NO_COLOR ?? null;
  e.MCP_TOOL_TIMEOUT = process.env.MCP_TOOL_TIMEOUT ?? null;
  return e;
}

export class McpClient {
  constructor(command, args) {
    this.proc = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, shell: false });
    this.pid = this.proc.pid;
    this.nextId = 1;
    this.waiters = new Map();
    let buf = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        const w = this.waiters.get(m.id);
        if (w) {
          this.waiters.delete(m.id);
          w(m);
        }
      }
    });
    this.proc.on('error', () => {});
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.waiters.set(id, resolve);
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method, params) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async handshake(discover = false) {
    if (discover) await this.request("server/discover", {});
    const init = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'mock-cli', version: '0' },
    });
    this.notify('notifications/initialized', {});
    const list = await this.request('tools/list', {});
    return { init, tools: list.result?.tools ?? [] };
  }

  async call(name, args) {
    const r = await this.request('tools/call', { name, arguments: args });
    const text = r.result?.content?.map((c) => c.text).join('') ?? '';
    return { isError: !!r.result?.isError, text };
  }
}

// Valid sample arguments for a tool (object with each declared property set to a string).
export function sampleArgs(tool, i) {
  const props = Object.keys(tool.inputSchema?.properties ?? {});
  const a = {};
  for (const p of props) a[p] = `v${i}`;
  return a;
}

export function hang() {
  setInterval(() => {}, 1000);
}
