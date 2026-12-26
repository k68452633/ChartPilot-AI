// MCP side of a turn.
//  - runMcpServer(turnDir): the `helper.mjs --mcp <dir>` process the CLI spawns. Speaks MCP (newline-delimited
//    JSON-RPC) on stdio, forwards tools/call to the main helper over a named pipe (NDJSON).
//  - startBridge(): the pipe server inside the main helper.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_PROTOCOL = '2025-06-18';
// Claude Code saves MCP results over ~50K chars to a file and shows the model only a ~2 KB preview (the CLI
// session has no Read tool). This per-tool hint raises that limit; other MCP clients ignore unknown _meta keys.
// pine_read_script pages its output anyway; this is the second safety net for other large results.
export const MAX_RESULT_SIZE_CHARS = 200000;
export const TOOL_META = Object.freeze({ 'anthropic/maxResultSizeChars': MAX_RESULT_SIZE_CHARS });

export function pipeName(turnId, turnDir) {
  if (process.platform === 'win32') return `\\\\.\\pipe\\chartpilot-${turnId}`;
  return path.join(turnDir ?? os.tmpdir(), 'bridge.sock');
}

export function newSecret() {
  return crypto.randomBytes(32).toString('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function lineReader(onLine) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
  };
}

// onCall(name, args) -> Promise<{ isError, text }>
export function startBridge({ pipe, secret, onCall }) {
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.setEncoding('utf8');
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    let authed = false;
    const feed = lineReader((line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        sock.destroy();
        return;
      }
      if (!authed) {
        if (m?.t === 'hello' && typeof m.secret === 'string' && safeEqual(m.secret, secret)) authed = true;
        else sock.destroy(); // wrong secret: drop
        return;
      }
      if (m?.t !== 'call') return;
      Promise.resolve()
        .then(() => onCall(String(m.name), m.args && typeof m.args === 'object' ? m.args : {}))
        .catch((e) => ({ isError: true, text: `bridge error: ${e?.message ?? e}` }))
        .then((r) => {
          if (!sock.destroyed) sock.write(JSON.stringify({ t: 'result', id: m.id, isError: !!r.isError, text: String(r.text ?? '') }) + '\n');
        });
    });
    sock.on('data', feed);
  });
  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipe, resolve);
  });
  return {
    ready,
    close() {
      for (const s of sockets) s.destroy();
      return new Promise((r) => server.close(() => r()));
    },
  };
}

// One short-lived connection per call.
export function callBridge({ pipe, secret }, name, args, timeoutMs = 0) {
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    let done = false;
    const sock = net.connect(pipe);
    sock.setEncoding('utf8');
    const finish = (r) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(r);
    };
    if (timeoutMs > 0) setTimeout(() => finish({ isError: true, text: 'ChartPilot bridge timeout' }), timeoutMs).unref();
    sock.on('connect', () => {
      sock.write(JSON.stringify({ t: 'hello', secret }) + '\n');
      sock.write(JSON.stringify({ t: 'call', id, name, args }) + '\n');
    });
    sock.on('data', lineReader((line) => {
      try {
        const m = JSON.parse(line);
        if (m.t === 'result' && m.id === id) finish({ isError: !!m.isError, text: String(m.text ?? '') });
      } catch {
        /* ignore */
      }
    }));
    sock.on('error', (e) => finish({ isError: true, text: `ChartPilot bridge unavailable: ${e.message}` }));
    sock.on('close', () => finish({ isError: true, text: 'ChartPilot bridge closed the connection' }));
  });
}

// stdout carries MCP messages only.
export async function runMcpServer(turnDir, io = {}) {
  const input = io.stdin ?? process.stdin;
  const output = io.stdout ?? process.stdout;
  const bridge = JSON.parse(fs.readFileSync(path.join(turnDir, 'bridge.json'), 'utf8'));
  const send = (o) => output.write(JSON.stringify(o) + '\n');
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
  let pending = 0;
  let ended = false;
  const maybeExit = () => {
    if (ended && pending === 0) io.onExit?.();
  };

  async function handle(m) {
    const { id, method, params } = m;
    const isReq = id !== undefined && id !== null;
    switch (method) {
      case 'initialize':
        reply(id, {
          protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name: 'chartpilot', version: '1.0.0' },
        });
        break;
      case 'ping':
        if (isReq) reply(id, {});
        break;
      case 'tools/list':
        reply(id, {
          tools: bridge.tools.map((t) => ({
            name: t.name,
            description: t.description ?? '',
            inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
            _meta: { ...TOOL_META },
          })),
        });
        break;
      case 'tools/call': {
        const r = await callBridge(bridge, String(params?.name ?? ''), params?.arguments ?? {});
        reply(id, { content: [{ type: 'text', text: r.text }], isError: r.isError });
        break;
      }
      default:
        if (isReq) fail(id, -32601, `method not found: ${method}`); // notifications are ignored
    }
  }

  input.setEncoding?.('utf8');
  input.on(
    'data',
    lineReader((line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      pending++;
      handle(m)
        .catch((e) => {
          if (m.id !== undefined) fail(m.id, -32603, String(e?.message ?? e));
        })
        .finally(() => {
          pending--;
          maybeExit();
        });
    }),
  );
  input.on('end', () => {
    ended = true;
    maybeExit();
  });
}
