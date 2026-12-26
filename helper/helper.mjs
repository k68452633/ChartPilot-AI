#!/usr/bin/env node
// ChartPilot helper. Two modes:
//   helper.mjs                 Chrome Native Messaging host (stdin/stdout frames only).
//   helper.mjs --mcp <turnDir> MCP stdio server spawned by the CLI for one turn.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FrameDecoder, encodeFrame } from './lib/framing.mjs';
import { runMcpServer } from './lib/mcp-server.mjs';
import { Turn, validateStart, startTest, startVersion, startUpdate, sweepOld, tmpBase } from './lib/turn.mjs';
import { makeError, clip } from './lib/vendors.mjs';
import { handleLearn } from './lib/learn-store.mjs';
import { startAccount } from './lib/account.mjs';
import { startModels } from './lib/models.mjs';
import { startPineGraph } from './lib/pine-graph.mjs';

const helperPath = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);

// stdout belongs to the protocol: nothing else may print there.
console.log = (...a) => console.error(...a);
console.info = console.log;
console.debug = console.log;

if (argv[0] === '--mcp') {
  const dir = argv[1];
  if (!dir) {
    console.error('usage: helper.mjs --mcp <turnDir>');
    process.exit(2);
  }
  runMcpServer(path.resolve(dir), { onExit: () => process.exit(0) }).catch((e) => {
    console.error(`mcp server failed: ${e?.message ?? e}`);
    process.exit(1);
  });
} else {
  runHost();
}

function runHost() {
  const out = process.stdout;
  out.on('error', () => {});
  const send = (o) => {
    let buf;
    try {
      buf = encodeFrame(o);
    } catch {
      if (o.type !== 'error') return;
      buf = encodeFrame({ ...o, detail: clip(o.detail, 200) });
    }
    out.write(buf);
  };
  const sendError = (turnId, code, extra) => send({ ...makeError(code, null, extra, extra), turnId });

  try {
    sweepOld(tmpBase());
  } catch {
    /* ignore */
  }

  let active = null;
  let graceTimer = null;
  const decoder = new FrameDecoder();
  const ctx = { send, helperPath };

  function track(handle) {
    active = handle;
    clearTimeout(graceTimer);
    handle.promise.then(() => {
      if (active === handle) active = null;
      // B normally disconnects after the terminal message; do not linger if it does not.
      graceTimer = setTimeout(() => process.exit(0), 10_000);
    });
  }

  function onMessage(m) {
    switch (m?.type) {
      case 'start': {
        if (active) return sendError(String(m.turnId ?? '') || null, 'BAD_REQUEST', 'a turn is already running');
        const v = validateStart(m);
        if (!v.ok) {
          const id = typeof m.turnId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(m.turnId) ? m.turnId : null;
          return sendError(id, 'BAD_REQUEST', v.message);
        }
        track(wrap(new Turn(v.req, ctx)));
        return undefined;
      }
      case 'test':
        if (active) return sendError(null, 'BAD_REQUEST', 'a turn is already running');
        track(startTest(m, ctx));
        return undefined;
      case 'version':
        // Quick CLI version check (no model call). One request at a time, like a test.
        if (active) return sendError(null, 'BAD_REQUEST', 'a turn is already running');
        track(startVersion(m, ctx));
        return undefined;
      case 'account':
        // Which Claude account is the CLI logged in to (email / org / plan only, never tokens). Replies once, like 'version'.
        if (active) return sendError(null, 'BAD_REQUEST', 'a turn is already running');
        track(startAccount(m, ctx));
        return undefined;
      case 'models':
        // Which models does this CLI offer (no model call). Replies once, like 'version'.
        if (active) return sendError(null, 'BAD_REQUEST', 'a turn is already running');
        track(startModels(m, ctx));
        return undefined;
      case 'pineGraph':
        // CodeGraph lookup in one Pine script (local index, no model call). Replies once, like 'version'.
        if (active) return sendError(null, 'BAD_REQUEST', 'a turn is already running');
        track(startPineGraph(m, ctx));
        return undefined;
      case 'update':
        // Whitelisted CLI update (fixed commands per vendor, see vendors.planUpdate). Only one job at a time.
        if (active) return sendError(null, 'BAD_REQUEST', 'a turn or update is already running');
        track(startUpdate(m, ctx));
        return undefined;
      case 'learn': {
        // Self-learning data folder (fixed root, whitelisted file names). Works with or without an active turn.
        const reqId = typeof m.reqId === 'string' ? m.reqId.slice(0, 80) : null;
        const r = handleLearn(m);
        send({ type: 'learnResult', reqId, ...r });
        return undefined;
      }
      case 'toolResult':
        return active?.toolResult(m);
      case 'inject': // only a running turn takes it; anything else is ignored (no error: it would end the panel's turn)
        if (active && m.turnId === active.turnId) active.inject?.(m);
        return undefined;
      case 'cancel':
        if (active && (!m.turnId || m.turnId === active.turnId)) active.cancel();
        return undefined;
      default:
        return sendError(null, 'BAD_REQUEST', `unknown message type ${String(m?.type).slice(0, 40)}`);
    }
  }

  function wrap(turn) {
    return {
      turnId: turn.turnId,
      promise: turn.run(),
      toolResult: (m) => turn.toolResult(m),
      inject: (m) => turn.inject(m),
      cancel: () => turn.cancel(),
      abort: () => turn.abort(),
    };
  }

  async function shutdown(code) {
    try {
      await active?.abort();
    } catch {
      /* ignore */
    }
    process.exit(code);
  }

  process.stdin.on('data', (chunk) => {
    let msgs;
    try {
      msgs = decoder.push(chunk);
    } catch (e) {
      sendError(null, 'BAD_REQUEST', `bad frame: ${e.message}`);
      return void shutdown(1);
    }
    for (const m of msgs) onMessage(m);
  });
  process.stdin.on('end', () => void shutdown(0)); // B disconnected (or Chrome died): kill CLI, clean up, exit
  process.on('uncaughtException', (e) => {
    console.error(e?.stack ?? e);
    void shutdown(1);
  });
}
