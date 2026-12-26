// Test harness: runs the real helper.mjs as a child process and talks to it like Chrome does.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FrameDecoder, encodeInbound } from '../lib/framing.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HELPER = path.join(ROOT, 'helper.mjs');
export const MOCK_CLAUDE = path.join(ROOT, 'mock-cli', 'claude.mjs');
export const MOCK_CODEX = path.join(ROOT, 'mock-cli', 'codex.mjs');
export const MOCK_AGY = path.join(ROOT, 'mock-cli', 'agy.mjs');

export const TOOLS = [
  {
    name: 'get_price',
    description: 'Get a price',
    parameters: { type: 'object', properties: { symbol: { type: 'string' } } },
  },
];

export function mkTmp(label = 't') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cp-helper-${label}-`));
}

export function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* ignore */
  }
}

export function startMsg(vendor, over = {}) {
  return {
    v: 1,
    type: 'start',
    turnId: `t${Math.random().toString(16).slice(2, 10)}`,
    vendor,
    model: '',
    effort: 'medium',
    systemPrompt: 'You are a test.',
    prompt: 'hello',
    images: [],
    tools: TOOLS,
    limits: { maxToolCalls: 3000, turnTimeoutMs: 86_400_000, toolTimeoutMs: 300_000 },
    ...over,
  };
}

export function readLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitUntil(fn, ms = 5000, step = 50) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return !!(await fn());
}

// opts: { scenario, calls, tmp, env, onToolCall(m) -> {isError,result} | null }
export function startHelper(opts = {}) {
  const tmp = opts.tmp ?? mkTmp('h');
  const logFile = path.join(tmp, 'mock.log');
  const env = {
    ...process.env,
    TEMP: tmp,
    TMP: tmp,
    LOCALAPPDATA: path.join(tmp, 'localappdata'), // turn logs go here, never into the real %LOCALAPPDATA%
    CHARTPILOT_CLAUDE_CLI: MOCK_CLAUDE,
    CHARTPILOT_CODEX_CLI: MOCK_CODEX,
    CHARTPILOT_AGY_CLI: MOCK_AGY,
    CHARTPILOT_MOCK_LOG: logFile,
    CHARTPILOT_MOCK_SCENARIO: opts.scenario ?? 'tools',
    CHARTPILOT_MOCK_CALLS: String(opts.calls ?? 1),
    ...opts.env,
  };
  const proc = spawn(process.execPath, [HELPER, 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/'], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const onTool = opts.onToolCall ?? (() => ({ isError: false, result: '42' }));
  const decoder = new FrameDecoder();
  const messages = [];
  const state = { frameError: null, stderr: '' };
  proc.stdout.on('data', (d) => {
    try {
      for (const m of decoder.push(d)) {
        messages.push(m);
        if (m.type === 'toolCall') {
          const r = onTool(m);
          if (r) h.send({ type: 'toolResult', turnId: m.turnId, callId: m.callId, ...r });
        }
      }
    } catch (e) {
      state.frameError = e;
    }
  });
  proc.stderr.on('data', (d) => (state.stderr += d));
  const exited = new Promise((resolve) => proc.on('exit', (code) => resolve(code)));
  const h = {
    proc,
    tmp,
    env,
    logFile,
    messages,
    state,
    decoder,
    exited,
    send(m) {
      proc.stdin.write(encodeInbound(m));
    },
    sendRaw(buf) {
      proc.stdin.write(buf);
    },
    log: () => readLog(logFile),
    async waitFor(pred, ms = 15000) {
      const ok = await waitUntil(() => messages.some(pred), ms, 20);
      if (!ok) throw new Error(`timeout waiting; got: ${JSON.stringify(messages).slice(0, 1500)} stderr=${state.stderr.slice(0, 500)}`);
      return messages.find(pred);
    },
    terminal: () => h.waitFor((m) => ['done', 'error', 'testResult'].includes(m.type)),
    types: () => messages.map((m) => m.type),
    async close() {
      try {
        proc.stdin.end();
      } catch {
        /* ignore */
      }
      const t = setTimeout(() => proc.kill(), 8000); // only our own child
      const code = await exited;
      clearTimeout(t);
      return code;
    },
  };
  return h;
}
