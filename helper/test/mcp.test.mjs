// A2: MCP server (`helper.mjs --mcp <dir>`) + pipe bridge.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startBridge, pipeName, newSecret, TOOL_META } from '../lib/mcp-server.mjs';
import { HELPER, TOOLS, mkTmp, rmTmp } from './helpers.mjs';

async function setup(secretForBridge) {
  const dir = mkTmp('mcp');
  const turnId = `m${Math.random().toString(16).slice(2, 10)}`;
  const pipe = pipeName(turnId, dir);
  const secret = newSecret();
  const calls = [];
  const bridge = startBridge({
    pipe,
    secret: secretForBridge ?? secret,
    onCall: async (name, args) => {
      calls.push({ name, args });
      return { isError: false, text: `echo:${JSON.stringify(args)}` };
    },
  });
  await bridge.ready;
  const tools = TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters }));
  fs.writeFileSync(path.join(dir, 'bridge.json'), JSON.stringify({ v: 1, pipe, secret, tools }));
  const proc = spawn(process.execPath, [HELPER, '--mcp', dir], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const waiters = new Map();
  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i)); // throws if stdout carries anything but JSON-RPC lines
      buf = buf.slice(i + 1);
      waiters.get(m.id)?.(m);
    }
  });
  let n = 0;
  const req = (method, params) =>
    new Promise((resolve) => {
      const id = ++n;
      waiters.set(id, resolve);
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const cleanup = async () => {
    proc.stdin.end();
    await new Promise((r) => proc.on('exit', r));
    await bridge.close();
    rmTmp(dir);
  };
  return { dir, pipe, secret, calls, req, cleanup, tools };
}

test('A2 initialize echoes protocolVersion; tools/list = bridge tools; tools/call relays', async () => {
  const s = await setup();
  try {
    const init = await s.req('initialize', { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
    assert.equal(init.result.protocolVersion, '2099-01-01');
    assert.ok(init.result.capabilities.tools);
    const list = await s.req('tools/list', {});
    assert.deepEqual(list.result.tools, s.tools.map((t) => ({ ...t, _meta: TOOL_META })));
    assert.equal(list.result.tools[0]._meta['anthropic/maxResultSizeChars'], 200000); // CLI keeps big results inline
    const call = await s.req('tools/call', { name: 'get_price', arguments: { symbol: 'AAPL' } });
    assert.equal(call.result.isError, false);
    assert.equal(call.result.content[0].text, 'echo:{"symbol":"AAPL"}');
    assert.deepEqual(s.calls, [{ name: 'get_price', args: { symbol: 'AAPL' } }]);
    const disc = await s.req('server/discover', {});
    assert.equal(disc.error.code, -32601); // codex sends this first; must not hang or crash
  } finally {
    await s.cleanup();
  }
});

test('A2 bad secret refused: bridge drops the socket, no call reaches onCall', async () => {
  const s = await setup();
  try {
    const sock = net.connect(s.pipe);
    sock.setEncoding('utf8');
    let data = '';
    sock.on('data', (d) => (data += d));
    await new Promise((r) => sock.on('connect', r));
    sock.write(JSON.stringify({ t: 'hello', secret: 'wrong' }) + '\n');
    sock.write(JSON.stringify({ t: 'call', id: 'x', name: 'get_price', args: {} }) + '\n');
    await new Promise((r) => sock.on('close', r));
    assert.equal(data, '');
    assert.equal(s.calls.length, 0);
  } finally {
    await s.cleanup();
  }
});

test('A2 MCP process with a stale secret returns isError (does not crash)', async () => {
  const s = await setup(newSecret()); // bridge expects another secret than bridge.json carries
  try {
    await s.req('initialize', { protocolVersion: '2025-06-18' });
    const call = await s.req('tools/call', { name: 'get_price', arguments: {} });
    assert.equal(call.result.isError, true);
    assert.equal(s.calls.length, 0);
  } finally {
    await s.cleanup();
  }
});
