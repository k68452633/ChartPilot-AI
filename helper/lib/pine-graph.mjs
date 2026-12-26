// 'pineGraph' request: index a Pine script with CodeGraph and answer structure / symbol queries.
// The script is turned into a line-preserving Python shadow (pine-shadow.mjs) in a fixed per-script folder under
// %LOCALAPPDATA%\ChartPilot\pine-graph. The extension never sends a path; nothing is run through a shell.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { analyzePine, splitLines, SHADOW_VERSION } from './pine-shadow.mjs';

export const MAX_SCRIPT_BYTES = 500_000;
export const TOTAL_TIMEOUT_MS = 55_000; // one `init` took up to 37 s on a loaded disk; the extension waits 65 s
export const MAX_REPLY_BYTES = 190_000;
export const INSTALL_URL = 'https://github.com/colbymchenry/codegraph';
const MAX_QUERY_CHARS = 1_000;
const MAX_WORDS = 8;
const MAX_MATCHES = 8;
const MAX_SYMBOLS = 200;
const MAX_LIST = 50;
const MAX_PARALLEL = 4;
// Above this many `callers` calls (about 0.7 s each), read CodeGraph's database once instead.
const BULK_THRESHOLD = 16;
const CALLABLE = new Set(['function', 'method', 'type']);
const NODE_FLAGS = ['--liftoff-only', '--disable-warning=ExperimentalWarning']; // same as CodeGraph's own launcher

class GraphError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const timeoutError = () => new GraphError('TIMEOUT', 'CodeGraph 執行逾時，請再試一次');
const cancelError = () => new GraphError('GRAPH_ERROR', '已取消');

/** Fixed root. LOCALAPPDATA must be absolute; otherwise fall back to the user's home. */
export function pineGraphRoot(env = process.env) {
  let base = env.LOCALAPPDATA;
  if (!base || !path.isAbsolute(base)) base = path.join(os.homedir(), 'AppData', 'Local');
  return path.join(path.resolve(base), 'ChartPilot', 'pine-graph');
}

function lstat(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function plainDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new GraphError('GRAPH_ERROR', '索引資料夾不是一般資料夾');
  return dir;
}

function plainFile(file) {
  const st = lstat(file);
  if (st && (st.isSymbolicLink() || !st.isFile())) throw new GraphError('GRAPH_ERROR', '索引資料夾內有非一般檔案');
  return !!st;
}

function writeAtomic(file, text) {
  plainFile(file);
  const tmp = `${file}.tmp`;
  plainFile(tmp);
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

export function projectDir(env, title) {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'script';
  const hash = crypto.createHash('sha256').update(title).digest('hex').slice(0, 12);
  return path.join(pineGraphRoot(env), `${slug}-${hash}`);
}

// ---------- locating CodeGraph ----------

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// A CodeGraph bundle folder: its own node + lib/dist/bin/codegraph.js.
function bundle(dir, platform) {
  const node = path.join(dir, platform === 'win32' ? 'node.exe' : 'node');
  const js = path.join(dir, 'lib', 'dist', 'bin', 'codegraph.js');
  return isFile(node) && isFile(js) ? { command: node, prefixArgs: [...NODE_FLAGS, js] } : null;
}

// codegraph.cmd cannot run without a shell: find the bundle behind it (standalone install or npm global).
function fromShim(dir, platform) {
  const own = bundle(path.dirname(dir), platform);
  if (own) return own;
  const pkg = `codegraph-${platform}-${process.arch}`;
  const scope = path.join(dir, 'node_modules', '@colbymchenry');
  return (
    bundle(path.join(scope, 'codegraph', 'node_modules', '@colbymchenry', pkg), platform) ?? bundle(path.join(scope, pkg), platform)
  );
}

/** env CHARTPILOT_CODEGRAPH, else PATH, else %LOCALAPPDATA%\codegraph\current. -> { command, prefixArgs } | null */
export function findCodegraph({ env = process.env, nodePath = process.execPath, platform = process.platform } = {}) {
  const override = env.CHARTPILOT_CODEGRAPH;
  if (override) {
    if (!isFile(override)) return null;
    if (/\.(mjs|cjs|js)$/i.test(override)) return { command: nodePath, prefixArgs: ['--liftoff-only', override] };
    if (platform !== 'win32' || /\.exe$/i.test(override)) return { command: override, prefixArgs: [] };
    return fromShim(path.dirname(override), platform);
  }
  for (const raw of String(env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    const dir = raw.replace(/^"|"$/g, '');
    if (!path.isAbsolute(dir)) continue;
    if (platform === 'win32') {
      const exe = path.join(dir, 'codegraph.exe');
      if (isFile(exe)) return { command: exe, prefixArgs: [] };
      const r = isFile(path.join(dir, 'codegraph.cmd')) ? fromShim(dir, platform) : null;
      if (r) return r;
    } else if (isFile(path.join(dir, 'codegraph'))) return { command: path.join(dir, 'codegraph'), prefixArgs: [] };
  }
  const local = env.LOCALAPPDATA;
  return local && path.isAbsolute(local) ? bundle(path.join(local, 'codegraph', 'current'), platform) : null;
}

// ---------- running it ----------

function makeRunner(cli, env, cwd, deadline, signal) {
  const childEnv = {
    ...env,
    CODEGRAPH_NO_DAEMON: '1',
    CODEGRAPH_NO_WATCH: '1',
    CODEGRAPH_NO_UPDATE_CHECK: '1',
    CODEGRAPH_TELEMETRY: '0',
    DO_NOT_TRACK: '1',
    NO_COLOR: '1',
  };
  delete childEnv.CODEGRAPH_DIR; // the index must stay in <dir>/.codegraph
  return (args) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) return reject(cancelError());
      const left = deadline - Date.now();
      if (left <= 0) return reject(timeoutError());
      const child = execFile(
        cli.command,
        [...cli.prefixArgs, ...args],
        { env: childEnv, cwd, windowsHide: true, shell: false, timeout: left, killSignal: 'SIGKILL', signal, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout) => {
          if (!err) return resolve(String(stdout));
          if (signal.aborted) return reject(cancelError());
          if (Date.now() >= deadline) return reject(timeoutError());
          return reject(new GraphError('GRAPH_ERROR', `codegraph ${args[0]} 失敗（${err.code ?? err.signal ?? 'error'}）`));
        },
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end();
      return undefined;
    });
}

// Run fn over items, at most MAX_PARALLEL at once. Waits for every started call, then throws the first error.
async function pool(items, fn) {
  let next = 0;
  let failure = null;
  const worker = async () => {
    while (!failure && next < items.length) {
      const item = items[next];
      next += 1;
      try {
        await fn(item);
      } catch (e) {
        failure ??= e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, items.length) }, worker));
  if (failure) throw failure;
}

// ---------- lock (every request is its own helper process) ----------

function staleLock(file) {
  const st = lstat(file);
  if (!st) return false;
  const age = Date.now() - st.mtimeMs;
  if (age > 60_000) return true;
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return age > 2_000;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return e.code === 'ESRCH';
  }
}

async function acquireLock(dir, deadline, signal) {
  const file = path.join(dir, 'lock');
  for (;;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      return () => {
        try {
          fs.unlinkSync(file);
        } catch {
          /* already gone */
        }
      };
    } catch (e) {
      if (e.code !== 'EEXIST' && e.code !== 'EPERM') throw e;
    }
    if (staleLock(file)) {
      try {
        fs.unlinkSync(file);
      } catch {
        /* someone else removed it */
      }
    }
    if (signal.aborted) throw cancelError();
    if (Date.now() >= deadline) throw timeoutError();
    await new Promise((r) => setTimeout(r, 100));
  }
}

// ---------- index ----------

function readState(file) {
  if (!plainFile(file)) return null;
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && typeof s.hash === 'string' ? s : null;
  } catch {
    return null;
  }
}

function removeIndex(dir) {
  const target = path.join(dir, '.codegraph');
  const st = lstat(target);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory()) throw new GraphError('GRAPH_ERROR', '索引資料夾不是一般資料夾');
  fs.rmSync(target, { recursive: true, force: true });
}

// -> { indexed: 'init'|'sync'|'cached', state }
async function ensureIndex(dir, code, shadow, run) {
  const stateFile = path.join(dir, 'state.json');
  const db = path.join(dir, '.codegraph', 'codegraph.db');
  const hash = crypto.createHash('sha256').update(`${SHADOW_VERSION}\0${code}`).digest('hex');
  const old = readState(stateFile);
  if (old?.hash === hash && lstat(db)) return { indexed: 'cached', state: old };
  // state.json exists only while the index is complete: a killed run leads to a fresh init next time.
  if (old) fs.unlinkSync(stateFile);
  writeAtomic(path.join(dir, 'script.py'), shadow);
  let indexed = old && lstat(db) ? 'sync' : 'init';
  if (indexed === 'sync') {
    try {
      await run(['sync', dir]);
    } catch (e) {
      if (e.code !== 'GRAPH_ERROR') throw e;
      indexed = 'init'; // damaged or incompatible index: rebuild
    }
  }
  if (indexed === 'init') {
    removeIndex(dir);
    await run(['init', dir]);
  }
  if (!lstat(db)) throw new GraphError('GRAPH_ERROR', 'CodeGraph 沒有建立索引');
  const state = { hash, full: null, in: {}, out: {} };
  writeAtomic(stateFile, JSON.stringify(state));
  return { indexed, state };
}

// ---------- edges: [fromShadowName ('' = global code), toShadowName, line] ----------

function parseJson(stdout) {
  const s = stdout.trim();
  if (s.startsWith('{') || s.startsWith('[')) {
    try {
      return JSON.parse(s);
    } catch {
      /* fall through */
    }
  }
  if (/not found|no results|no \w+ found/i.test(s)) return null;
  throw new GraphError('GRAPH_ERROR', 'CodeGraph 輸出格式無法辨識');
}

const DEF_KINDS = new Set(['function', 'method', 'class', 'variable', 'constant']);

// `codegraph callers|callees --json` -> edges with the call-site line.
function parseRelation(stdout, name, direction) {
  const out = [];
  for (const d of parseJson(stdout)?.definitions ?? []) {
    if (d.definition?.name !== name || !DEF_KINDS.has(d.definition.kind)) continue;
    const others = new Map((d[direction] ?? []).map((n) => [n.id, n]));
    for (const e of d.edges ?? []) {
      if (e.kind !== 'calls' && e.kind !== 'instantiates') continue;
      const other = others.get(direction === 'callers' ? e.source : e.target);
      if (!other) continue;
      const otherName = other.kind === 'file' ? '' : other.name;
      out.push(direction === 'callers' ? [otherName, name, e.line] : [name, otherName, e.line]);
    }
  }
  return out;
}

async function readDbEdges(db) {
  try {
    const { DatabaseSync } = await import('node:sqlite'); // Node >= 22.13; older: CLI queries only
    const handle = new DatabaseSync(db, { readOnly: true });
    try {
      const rows = handle
        .prepare(
          "SELECT s.name AS source, s.kind AS kind, t.name AS target, e.line AS line FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target WHERE e.kind IN ('calls', 'instantiates')",
        )
        .all();
      return rows.map((r) => [r.kind === 'file' ? '' : r.source, r.target, r.line]);
    } finally {
      handle.close();
    }
  } catch {
    return null;
  }
}

class Edges {
  constructor(dir, state, run) {
    Object.assign(this, { dir, state, run });
    this.dirty = false;
  }

  async lookup(direction, name) {
    const cache = direction === 'callers' ? this.state.in : this.state.out;
    if (Object.hasOwn(cache, name)) return;
    const stdout = await this.run([direction, '-p', this.dir, '-l', '1000', '--json', '--', name]);
    cache[name] = parseRelation(stdout, name, direction);
    this.dirty = true;
  }

  // Make sure callers of `callers` and callees of `callees` are known.
  async load(callers, callees) {
    const s = this.state;
    if (s.full) return;
    const needIn = callers.filter((n) => !Object.hasOwn(s.in, n));
    // Callees follow from callers once every callable's callers are known.
    const jobs = [...needIn.map((n) => ['callers', n]), ...callees.filter((n) => !Object.hasOwn(s.out, n)).map((n) => ['callees', n])];
    if (jobs.length > BULK_THRESHOLD) {
      s.full = await readDbEdges(path.join(this.dir, '.codegraph', 'codegraph.db'));
      if (s.full) {
        this.dirty = true;
        return;
      }
    }
    await pool(jobs, ([direction, name]) => this.lookup(direction, name));
  }

  calledBy(name) {
    return this.state.full ? this.state.full.filter((e) => e[1] === name) : (this.state.in[name] ?? []);
  }

  calls(name) {
    const s = this.state;
    if (s.full) return s.full.filter((e) => e[0] === name);
    return s.out[name] ?? Object.values(s.in).flat().filter((e) => e[0] === name);
  }
}

// ---------- answers ----------

const uniqueSorted = (edges) => {
  const seen = new Map();
  for (const [name, line] of [...edges].sort((a, b) => a[1] - b[1])) seen.set(`${name}:${line}`, { name, line });
  return [...seen.values()];
};

// Relations of one symbol, in Pine names, with call-site lines.
function relations(sym, edges, names) {
  const pine = (n) => (n ? (names.get(n) ?? n) : '(global)');
  const inRange = (e) => e[2] >= sym.startLine && e[2] <= sym.endLine;
  return {
    calls: uniqueSorted(edges.calls(sym.py).filter(inRange).map((e) => [pine(e[1]), e[2]])),
    calledBy: CALLABLE.has(sym.kind) ? uniqueSorted(edges.calledBy(sym.py).map((e) => [pine(e[0]), e[2]])) : [],
  };
}

async function overview(info, edges) {
  const ordered = [...info.symbols.filter((s) => s.kind !== 'variable'), ...info.symbols.filter((s) => s.kind === 'variable')];
  const shown = ordered.slice(0, MAX_SYMBOLS);
  // Every call edge ends in a callable, so the callers of all callables give the whole graph.
  await edges.load([...new Set(info.symbols.filter((s) => CALLABLE.has(s.kind)).map((s) => s.py))], []);
  let truncated = ordered.length > shown.length;
  const list = (items) => {
    const all = [...new Set(items.map((x) => x.name))];
    if (all.length > MAX_LIST) truncated = true;
    return all.slice(0, MAX_LIST);
  };
  const symbols = shown.map((s) => {
    const r = relations(s, edges, info.names);
    return { name: s.name, kind: s.kind, startLine: s.startLine, endLine: s.endLine, calls: list(r.calls), calledBy: list(r.calledBy) };
  });
  return { symbols, truncated };
}

// The comment lines right above a symbol.
function docOf(lines, sym) {
  let doc = '';
  for (let i = sym.startLine - 2; i >= 0 && /^\s*\/\//.test(lines[i]); i -= 1) doc = `${lines[i]}\n${doc}`;
  return doc.toLowerCase();
}

// Symbols matching the query words: by name, else by CodeGraph search / comment text.
async function findMatches(query, info, lines, dir, run) {
  const words = [...new Set(query.match(/[\p{L}\p{N}_]+/gu) ?? [])].slice(0, MAX_WORDS);
  const hits = words.map((w) => {
    const low = w.toLowerCase();
    for (const test of [(s) => s.name === w, (s) => s.name.toLowerCase() === low, (s) => w.length >= 3 && s.name.toLowerCase().includes(low)]) {
      const found = info.symbols.filter(test);
      if (found.length) return found;
    }
    return [];
  });
  const missing = words.map((w, i) => i).filter((i) => !hits[i].length && words[i].length >= 2);
  await pool(missing, async (i) => {
    const low = words[i].toLowerCase();
    // words hold only letters, digits and '_', and follow '--': they can never be read as options.
    const found = parseJson(await run(['query', '-p', dir, '-l', String(MAX_MATCHES), '--json', '--', words[i]])) ?? [];
    for (const { node } of found) {
      if (!`${node?.name}\n${node?.docstring ?? ''}`.toLowerCase().includes(low)) continue;
      const sym = info.symbols.find((s) => s.py === node.name && s.startLine === node.startLine);
      if (sym) hits[i].push(sym);
    }
    if (!hits[i].length) hits[i] = info.symbols.filter((s) => docOf(lines, s).includes(low));
  });
  // Take turns, so that every word gets a match before any word gets a second one.
  const picked = new Set();
  let truncated = false;
  for (let n = 0; hits.some((h) => n < h.length); n += 1) {
    for (const h of hits) {
      if (!h[n] || picked.has(h[n])) continue;
      if (picked.size < MAX_MATCHES) picked.add(h[n]);
      else truncated = true;
    }
  }
  return { found: [...picked], truncated };
}

// Exact slice of the original script, lines start..end (1-based) with their own line endings.
function slicer(code) {
  const starts = [0];
  const ends = [];
  for (const m of code.matchAll(/\r\n|\r|\n/g)) {
    ends.push(m.index);
    starts.push(m.index + m[0].length);
  }
  ends.push(code.length);
  return (a, b) => code.slice(starts[a - 1], ends[b - 1]);
}

async function answerQuery(query, info, code, edges, dir, run) {
  const { found, truncated: more } = await findMatches(query, info, splitLines(code), dir, run);
  if (!found.length) return { matches: [], ...(await overview(info, edges)) };
  const names = (kinds) => [...new Set(found.filter((s) => kinds.has(s.kind)).map((s) => s.py))];
  await edges.load(names(CALLABLE), names(new Set(['function', 'method', 'variable'])));
  let truncated = more;
  const slice = slicer(code);
  const matches = found.map((s) => {
    const r = relations(s, edges, info.names);
    if (r.calls.length > MAX_LIST || r.calledBy.length > MAX_LIST) truncated = true;
    return {
      name: s.name,
      kind: s.kind,
      startLine: s.startLine,
      endLine: s.endLine,
      code: slice(s.startLine, s.endLine),
      calls: r.calls.slice(0, MAX_LIST),
      calledBy: r.calledBy.slice(0, MAX_LIST),
    };
  });
  return { matches, symbols: [], truncated };
}

// Keep the reply under MAX_REPLY_BYTES: shorten code blocks (at line ends), then relation lists, then the symbol list.
export function fitReply(reply, limit = MAX_REPLY_BYTES) {
  const size = () => Buffer.byteLength(JSON.stringify(reply));
  let budget = limit;
  while (size() > limit && budget > 500 && reply.matches.some((m) => m.code)) {
    reply.truncated = true;
    budget = Math.floor(budget * 0.7);
    let left = budget;
    const bySize = [...reply.matches].sort((a, b) => a.code.length - b.code.length);
    bySize.forEach((m, i) => {
      const share = Math.floor(left / (bySize.length - i));
      if (m.code.length > share) m.code = m.code.slice(0, Math.max(0, m.code.lastIndexOf('\n', share))).replace(/\r$/, '');
      left -= m.code.length;
    });
  }
  for (const max of [10, 0]) {
    if (size() <= limit) return reply;
    reply.truncated = true;
    for (const s of [...reply.matches, ...reply.symbols]) {
      s.calls = s.calls.slice(0, max);
      s.calledBy = s.calledBy.slice(0, max);
    }
  }
  while (size() > limit && reply.symbols.length) {
    reply.truncated = true;
    reply.symbols.length = Math.floor(reply.symbols.length * 0.8);
  }
  return reply;
}

const emptyReply = (msg) => ({
  type: 'pineGraphResult',
  reqId: typeof msg?.reqId === 'string' ? msg.reqId.slice(0, 80) : null,
  ok: false,
  title: '',
  totalLines: 0,
  indexed: '',
  ms: 0,
  symbols: [],
  matches: [],
  truncated: false,
  code_: '',
  reason: '',
});

/**
 * ctx: { env?, nodePath?, codegraph? ({command, prefixArgs} | null, test seam), timeoutMs? }. Never rejects.
 */
export async function runPineGraph(msg, ctx = {}, signal = new AbortController().signal) {
  const started = Date.now();
  const reply = emptyReply(msg);
  let release = null;
  let save = null;
  try {
    const { code, query = '' } = msg ?? {};
    if (typeof code !== 'string' || !code.trim() || typeof query !== 'string' || (msg.v !== undefined && msg.v !== 1)) {
      throw new GraphError('BAD_REQUEST', '請求格式錯誤');
    }
    if (query.length > MAX_QUERY_CHARS) throw new GraphError('BAD_REQUEST', '查詢字串太長');
    if (Buffer.byteLength(code) > MAX_SCRIPT_BYTES) throw new GraphError('TOO_LARGE', '腳本超過 500 KB，無法建立索引');
    const env = ctx.env ?? process.env;
    const deadline = started + (ctx.timeoutMs ?? TOTAL_TIMEOUT_MS);
    const cli = ctx.codegraph === undefined ? findCodegraph({ env, nodePath: ctx.nodePath }) : ctx.codegraph;
    if (!cli) {
      throw new GraphError('NO_CODEGRAPH', `找不到 CodeGraph。請先安裝：${INSTALL_URL}（或用環境變數 CHARTPILOT_CODEGRAPH 指定執行檔）`);
    }

    const info = analyzePine(code);
    reply.title = info.title;
    reply.totalLines = info.totalLines;
    plainDir(pineGraphRoot(env));
    const dir = plainDir(projectDir(env, info.title));
    release = await acquireLock(dir, deadline, signal);
    const run = makeRunner(cli, env, dir, deadline, signal);
    const { indexed, state } = await ensureIndex(dir, code, info.shadow, run);
    reply.indexed = indexed;
    const edges = new Edges(dir, state, run);
    // Partial results are kept too, so a retry after TIMEOUT continues where this run stopped.
    save = () => edges.dirty && writeAtomic(path.join(dir, 'state.json'), JSON.stringify(state));
    const q = query.trim();
    Object.assign(reply, q ? await answerQuery(q, info, code, edges, dir, run) : await overview(info, edges));
    reply.ok = true;
  } catch (e) {
    reply.code_ = e instanceof GraphError ? e.code : 'GRAPH_ERROR';
    reply.reason = e instanceof GraphError ? e.message : `索引失敗（${e?.code ?? e?.name ?? 'error'}）`;
  } finally {
    try {
      save?.();
    } catch {
      /* cache only */
    }
    release?.();
  }
  reply.ms = Date.now() - started;
  return fitReply(reply);
}

/**
 * Native-messaging request { v:1, type:'pineGraph', reqId, code, query } -> exactly one { type:'pineGraphResult', ... }.
 * ctx: { send, env?, nodePath?, codegraph?, timeoutMs? }. Returns a handle like startAccount; cancel kills codegraph.
 */
export function startPineGraph(msg, ctx) {
  const abort = new AbortController();
  const promise = runPineGraph(msg, ctx, abort.signal).then((reply) => {
    try {
      ctx.send(reply);
    } catch {
      /* host gone */
    }
  });
  const cancel = () => abort.abort();
  return {
    promise,
    toolResult() {},
    cancel,
    abort: () => {
      cancel();
      return promise;
    },
  };
}
