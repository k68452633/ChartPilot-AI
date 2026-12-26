// Which models does a subscription CLI offer right now? Asks claude / codex / agy without any model call.
// One request -> exactly one { type:'modelsResult' }. The CLI process tree (our own PID only) is ended on every path.
import os from 'node:os';
import { spawn } from 'node:child_process';
import { resolveCli } from './resolve-cli.mjs';
import { VENDORS, classify, cleanEnv, messageFor } from './vendors.mjs';
import { killTree } from './turn.mjs';

export const MODELS_TIMEOUT_MS = 30_000;
export const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
export const MAX_MODELS = 60;
export const MAX_PAGES = 5;
const ACCOUNT_GRACE_MS = 3000; // codex: how long to wait for account/read after the list is complete
const EXIT_DRAIN_MS = 1000; // 'exit' without 'close' (something else still holds the pipe)

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh'];
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

// Keep a short single-line string, or ''.
function field(v) {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
}

const strings = (list) => [...new Set((Array.isArray(list) ? list : []).map(field).filter(Boolean))].slice(0, 10);

class Failure {
  constructor(code, reason) {
    this.code = code;
    this.reason = reason;
  }
}

function failure(code, vendor) {
  const label = vendor?.label ?? 'CLI';
  switch (code) {
    case 'CLI_MISSING':
    case 'NOT_SIGNED_IN':
    case 'QUOTA':
      return new Failure(code, messageFor(code, vendor));
    case 'CLI_OUTDATED':
      return new Failure(code, `${label} 版本太舊，無法讀取模型清單，請更新後再試。`);
    case 'TIMEOUT':
      return new Failure(code, `讀取 ${label} 模型清單逾時。`);
    case 'CANCELLED':
      return new Failure(code, '已取消讀取模型清單。');
    case 'BAD_OUTPUT':
      return new Failure(code, `無法辨識 ${label} 回傳的模型清單。`);
    default:
      return new Failure('CLI_ERROR', `無法執行 ${label}，讀取模型清單失敗。`);
  }
}

// Error text from the CLI -> failure. The raw text never leaves this module.
function failureFromText(text, vendor, fallback) {
  const code = (vendor.classify ?? classify)(text);
  if (['NOT_SIGNED_IN', 'QUOTA', 'CLI_OUTDATED'].includes(code)) return failure(code, vendor);
  return failure(fallback, vendor);
}

// ---------------------------------------------------------------- parsers

export function claudeModels(list) {
  const byId = new Map();
  for (const m of Array.isArray(list) ? list : []) {
    const value = field(m?.value);
    const resolved = field(m?.resolvedModel) || (value === 'default' ? '' : value);
    const id = resolved.replace(/\[[^\]]*\]$/, '');
    if (!MODEL_ID.test(id)) continue;
    // Which alias names the entry: a plain alias beats a "[1m]" variant, which beats 'default'.
    const rank = value === 'default' ? 0 : id === resolved ? 2 : 1;
    const label = (rank && field(m.displayName)) || id;
    const efforts = strings(m.supportedEffortLevels);
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, { id, label, isDefault: value === 'default', efforts, rank });
      continue;
    }
    if (value === 'default') prev.isDefault = true;
    if (rank > prev.rank) Object.assign(prev, { label, rank, efforts: efforts.length ? efforts : prev.efforts });
  }
  return [...byId.values()].map(({ rank, ...m }) => m).slice(0, MAX_MODELS);
}

export function codexModels(list) {
  const byId = new Map();
  for (const m of list) {
    if (!m || m.hidden) continue;
    const id = field(m.model) || field(m.id);
    if (!MODEL_ID.test(id) || byId.has(id)) continue;
    const efforts = strings((Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : []).map((e) => e?.reasoningEffort));
    byId.set(id, { id, label: field(m.displayName) || id, isDefault: m.isDefault === true, efforts });
  }
  return [...byId.values()].slice(0, MAX_MODELS);
}

// `agy models`: a header line, then "<id><tab or spaces><label>". The effort is a suffix of the id.
export function agyModels(text) {
  const byId = new Map();
  for (const line of String(text).replace(ANSI, '').split(/\r?\n/)) {
    const m = /^\s*([a-z0-9][a-z0-9._:/-]*)(\t+| +)(\S.*?)\s*$/.exec(line);
    if (!m) continue;
    const [, full, gap, rawLabel] = m;
    const suffix = /^(.+)-(low|medium|high|xhigh)$/.exec(full);
    if (!suffix && gap === ' ') continue; // ordinary prose ("re-run agy ..."), not a table row
    const id = suffix ? suffix[1] : full;
    if (!MODEL_ID.test(id)) continue;
    let entry = byId.get(id);
    if (!entry) {
      const label = field(suffix ? rawLabel.replace(/\s*\((?:low|medium|high|x-?high)\)$/i, '') : rawLabel) || id;
      entry = { id, label, isDefault: false, efforts: [] };
      byId.set(id, entry);
    }
    if (suffix && !entry.efforts.includes(suffix[2])) entry.efforts.push(suffix[2]);
  }
  for (const e of byId.values()) e.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  return [...byId.values()].slice(0, MAX_MODELS);
}

// ---------------------------------------------------------------- protocols
// Each driver: { args, start(), line(text), end(exitCode, stderr) }. They call io.send / io.done(models) / io.fail(failure).

function claudeDriver(vendor, io) {
  let noise = '';
  return {
    args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config'],
    start() {
      // Only the control handshake: no user message, so no model call.
      io.send({ type: 'control_request', request_id: '1', request: { subtype: 'initialize' } });
    },
    line(text) {
      let j;
      try {
        j = JSON.parse(text);
      } catch {
        noise = `${noise}\n${text}`.slice(-4096);
        return;
      }
      if (j?.type === 'result' && j.is_error) noise = `${noise}\n${String(j.result ?? '')}`.slice(-4096);
      if (j?.type !== 'control_response' || j.response?.request_id !== '1') return;
      if (j.response.subtype === 'error') return io.fail(failureFromText(j.response.error, vendor, 'CLI_ERROR'));
      const r = j.response.response;
      // Signed out, the CLI still lists its built-in models; only the account block tells.
      const a = r?.account;
      if (a?.tokenSource === 'none' && !a.email && (a.apiKeySource ?? 'none') === 'none' && (a.apiProvider ?? 'firstParty') === 'firstParty') {
        return io.fail(failure('NOT_SIGNED_IN', vendor));
      }
      io.done(claudeModels(r?.models));
    },
    end(code, stderr) {
      io.fail(failureFromText(`${stderr}\n${noise}`, vendor, code === 0 ? 'BAD_OUTPUT' : 'CLI_ERROR'));
    },
  };
}

function codexDriver(vendor, io) {
  const ACCOUNT_ID = 90;
  const rows = [];
  let noise = '';
  let page = 0;
  let wanted = 0; // id of the model/list request in flight
  let listed = false;
  let accountSeen = false;
  let graceTimer = null;

  const finish = () => io.done(codexModels(rows));
  const askPage = (cursor) => {
    page += 1;
    wanted = page + 1; // 2, 3, ...
    io.send({ id: wanted, method: 'model/list', params: cursor ? { cursor } : {} });
  };

  return {
    args: ['app-server'],
    start() {
      io.send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'chartpilot', version: '1.0.0' } } });
    },
    line(text) {
      let j;
      try {
        j = JSON.parse(text);
      } catch {
        noise = `${noise}\n${text}`.slice(-4096);
        return;
      }
      if (!j || typeof j !== 'object' || j.method) return; // notifications / server requests
      if (j.id === ACCOUNT_ID) {
        // Signed out, model/list still answers with a built-in list, so ask who is signed in.
        accountSeen = true;
        if (j.result && j.result.account === null && j.result.requiresOpenaiAuth === true) return io.fail(failure('NOT_SIGNED_IN', vendor));
        if (listed) finish(); // an error here (older CLI) does not block the list
        return;
      }
      if (j.id !== 1 && j.id !== wanted) return;
      if (j.error) return io.fail(failureFromText(j.error.message, vendor, 'CLI_ERROR'));
      if (j.id === 1) {
        io.send({ method: 'initialized' });
        io.send({ id: ACCOUNT_ID, method: 'account/read', params: {} });
        askPage();
        return;
      }
      if (!Array.isArray(j.result?.data)) return io.fail(failure('BAD_OUTPUT', vendor));
      rows.push(...j.result.data);
      if (j.result.nextCursor && page < MAX_PAGES) return askPage(j.result.nextCursor);
      wanted = 0;
      listed = true;
      if (accountSeen) finish();
      else graceTimer = setTimeout(finish, ACCOUNT_GRACE_MS);
    },
    end(code, stderr) {
      if (listed) return finish();
      io.fail(failureFromText(`${stderr}\n${noise}`, vendor, code === 0 ? 'BAD_OUTPUT' : 'CLI_ERROR'));
    },
    dispose() {
      clearTimeout(graceTimer);
    },
  };
}

function agyDriver(vendor, io) {
  let out = '';
  return {
    args: ['models'],
    start() {
      io.closeInput();
    },
    line(text) {
      out += `${text}\n`;
    },
    end(code, stderr) {
      const models = code === 0 ? agyModels(out) : [];
      if (models.length) return io.done(models);
      io.fail(failureFromText(`${stderr}\n${out}`, vendor, code === 0 ? 'BAD_OUTPUT' : 'CLI_ERROR'));
    },
  };
}

const DRIVERS = { claude: claudeDriver, codex: codexDriver, agy: agyDriver };

// ---------------------------------------------------------------- request

/**
 * Native-messaging request { type:'models', vendor } -> exactly one
 * { type:'modelsResult', ok, vendor, models:[{id,label,isDefault,efforts}], code, reason }.
 * ctx: { send, env?, home?, nodePath?, resolveCli?, spawn?, timeoutMs? } (the last three: test seams).
 * Returns a handle like startAccount; cancel() / abort() end the CLI and resolve once it is gone.
 */
export function startModels(msg, ctx) {
  const name = field(msg?.vendor).slice(0, 40);
  let child = null;
  let driver = null;
  let timer = null;
  let drainTimer = null;
  let settled = false;
  let resolveDone;
  const promise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const settle = async (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(drainTimer);
    driver?.dispose?.();
    try {
      if (child) {
        await killTree(child); // while it is alive, so that its children go with it
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
    } catch {
      /* already gone */
    }
    const failed = result instanceof Failure;
    try {
      ctx.send({
        type: 'modelsResult',
        ok: !failed,
        vendor: name,
        models: failed ? [] : result,
        code: failed ? result.code : '',
        reason: failed ? result.reason : '',
      });
    } catch {
      /* host gone */
    }
    resolveDone();
  };

  const run = () => {
    if (!Object.hasOwn(DRIVERS, name)) return settle(new Failure('BAD_REQUEST', messageFor('BAD_REQUEST', null, '不支援的 vendor')));
    const vendor = VENDORS[name];
    const env = ctx.env ?? process.env;
    const cli = (ctx.resolveCli ?? resolveCli)(vendor, { env, home: ctx.home, nodePath: ctx.nodePath });
    if (!cli) return settle(failure('CLI_MISSING', vendor));

    const io = {
      send: (o) => {
        if (!settled) child.stdin.write(`${JSON.stringify(o)}\n`);
      },
      closeInput: () => child.stdin.end(),
      done: (models) => void settle(models.length ? models : failure('BAD_OUTPUT', vendor)),
      fail: (f) => void settle(f),
    };
    driver = DRIVERS[name](vendor, io);

    const spawnFailed = (e) => void settle(failure(e?.code === 'ENOENT' ? 'CLI_MISSING' : 'CLI_ERROR', vendor));
    try {
      child = (ctx.spawn ?? spawn)(cli.command, [...cli.prefixArgs, ...driver.args], {
        cwd: os.tmpdir(),
        env: cleanEnv(env),
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      return spawnFailed(e);
    }
    child.on('error', spawnFailed);
    child.stdin?.on('error', () => {});

    let size = 0;
    let buf = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d) => {
      if (settled) return;
      size += Buffer.byteLength(d);
      if (size > MAX_STDOUT_BYTES) return void settle(failure('BAD_OUTPUT', vendor));
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (settled) return;
        if (line.trim()) driver.line(line.replace(/\r$/, ''));
      }
    });
    child.stderr?.on('data', (d) => {
      stderr = (stderr + d).slice(-4096);
    });

    const ended = (code) => {
      if (settled) return;
      if (buf.trim()) driver.line(buf.replace(/\r$/, ''));
      buf = '';
      if (!settled) driver.end(code, stderr);
    };
    child.on('close', ended);
    child.on('exit', (code) => {
      if (!settled) drainTimer = setTimeout(() => ended(code), EXIT_DRAIN_MS);
    });

    timer = setTimeout(() => void settle(failure('TIMEOUT', vendor)), ctx.timeoutMs ?? MODELS_TIMEOUT_MS);
    driver.start();
  };

  try {
    run();
  } catch {
    void settle(failure('CLI_ERROR', VENDORS[name]));
  }

  const stop = () => {
    void settle(failure('CANCELLED', VENDORS[name]));
    return promise;
  };
  return { promise, toolResult() {}, cancel: stop, abort: stop };
}
