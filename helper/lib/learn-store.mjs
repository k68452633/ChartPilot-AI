// Local data folder for ChartPilot self-learning: %LOCALAPPDATA%\ChartPilot\learning
// Security model: the extension never sends a path. It sends one of three whitelisted file names;
// this module maps it to a fixed folder, refuses links, caps sizes, and never spawns a shell.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const LEARN_FILES = Object.freeze({
  'forecasts.jsonl': 'jsonl',
  'outcomes.jsonl': 'jsonl',
  'lessons.json': 'json',
});
export const READ_CHUNK_BYTES = 250_000; // one frame to Chrome is capped at 1,000,000 bytes
export const MAX_APPEND_LINES = 500;
export const MAX_LINE_BYTES = 20_000;
export const MAX_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_WRITE_BYTES = 4 * 1024 * 1024;

class LearnError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Fixed root. LOCALAPPDATA must be absolute; otherwise fall back to the user's home. */
export function learnRoot(env = process.env) {
  let base = env.LOCALAPPDATA;
  if (!base || !path.isAbsolute(base)) base = path.join(os.homedir(), 'AppData', 'Local');
  return path.join(path.resolve(base), 'ChartPilot', 'learning');
}

function ensureRoot(env) {
  const root = learnRoot(env);
  fs.mkdirSync(root, { recursive: true });
  const st = fs.lstatSync(root);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new LearnError('UNSAFE_PATH', 'learning folder is not a plain folder');
  return root;
}

function resolveFile(root, name) {
  if (typeof name !== 'string' || !Object.hasOwn(LEARN_FILES, name)) throw new LearnError('BAD_NAME', 'file name not allowed');
  const full = path.join(root, name);
  if (path.dirname(full) !== root) throw new LearnError('BAD_NAME', 'file name not allowed');
  let st = null;
  try {
    st = fs.lstatSync(full);
  } catch {
    /* does not exist yet */
  }
  if (st && (st.isSymbolicLink() || !st.isFile())) throw new LearnError('UNSAFE_PATH', 'target is not a plain file');
  return { full, size: st ? st.size : 0, exists: !!st };
}

function opStatus(env) {
  const root = ensureRoot(env);
  const files = {};
  for (const name of Object.keys(LEARN_FILES)) {
    const f = resolveFile(root, name);
    files[name] = f.exists ? f.size : null;
  }
  return { root, files };
}

function opAppend(m, env) {
  const root = ensureRoot(env);
  const f = resolveFile(root, m.file);
  if (LEARN_FILES[m.file] !== 'jsonl') throw new LearnError('BAD_NAME', 'append only works on .jsonl files');
  if (!Array.isArray(m.lines) || m.lines.length === 0 || m.lines.length > MAX_APPEND_LINES) {
    throw new LearnError('BAD_REQUEST', `lines must be 1-${MAX_APPEND_LINES} items`);
  }
  let out = '';
  for (const item of m.lines) {
    const s = JSON.stringify(item);
    if (typeof s !== 'string' || Buffer.byteLength(s) > MAX_LINE_BYTES) throw new LearnError('TOO_BIG', 'a line is too large');
    out += `${s}\n`;
  }
  if (f.size + Buffer.byteLength(out) > MAX_FILE_BYTES) throw new LearnError('TOO_BIG', 'file would exceed the size cap; compact it with write');
  fs.appendFileSync(f.full, out, 'utf8');
  return { size: f.size + Buffer.byteLength(out), appended: m.lines.length };
}

function opRead(m, env) {
  const root = ensureRoot(env);
  const f = resolveFile(root, m.file);
  if (!f.exists) return { text: '', next: 0, eof: true, size: 0 };
  const offset = Number.isInteger(m.offset) && m.offset >= 0 ? m.offset : 0;
  if (offset >= f.size) return { text: '', next: f.size, eof: true, size: f.size };
  const want = Math.min(READ_CHUNK_BYTES, f.size - offset);
  const buf = Buffer.alloc(want);
  const fd = fs.openSync(f.full, 'r');
  let got = 0;
  try {
    got = fs.readSync(fd, buf, 0, want, offset);
  } finally {
    fs.closeSync(fd);
  }
  let end = got;
  const reachesEof = offset + got >= f.size;
  if (!reachesEof) {
    // cut at the last newline so the chunk holds whole lines (0x0A never occurs inside a UTF-8 sequence)
    const nl = buf.subarray(0, got).lastIndexOf(0x0a);
    if (nl < 0) throw new LearnError('TOO_BIG', 'a single line is longer than the read chunk');
    end = nl + 1;
  } else if (LEARN_FILES[m.file] === 'json' && offset === 0 && got < f.size) {
    throw new LearnError('TOO_BIG', 'file is larger than one read chunk');
  }
  return {
    text: buf.subarray(0, end).toString('utf8'),
    next: offset + end,
    eof: offset + end >= f.size,
    size: f.size,
  };
}

function opWrite(m, env) {
  const root = ensureRoot(env);
  const f = resolveFile(root, m.file);
  if (typeof m.text !== 'string') throw new LearnError('BAD_REQUEST', 'text must be a string');
  if (Buffer.byteLength(m.text) > MAX_WRITE_BYTES) throw new LearnError('TOO_BIG', 'text is too large');
  if (LEARN_FILES[m.file] === 'json') {
    try {
      JSON.parse(m.text);
    } catch {
      throw new LearnError('BAD_REQUEST', 'text is not valid JSON');
    }
  }
  const tmp = path.join(root, `${m.file}.tmp`);
  // A leftover or planted .tmp (possibly a link) is removed, not followed; 'wx' refuses any existing entry.
  try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw new LearnError('UNSAFE_PATH', 'cannot clear temp file'); }
  try {
    fs.writeFileSync(tmp, m.text, { encoding: 'utf8', flag: 'wx' });
  } catch {
    throw new LearnError('UNSAFE_PATH', 'temp file is not safe to write');
  }
  fs.renameSync(tmp, f.full);
  return { size: Buffer.byteLength(m.text) };
}

function opOpen(env, opts) {
  const root = ensureRoot(env);
  if (opts.noOpen || env.CHARTPILOT_LEARN_NO_OPEN === '1' || process.platform !== 'win32') return { root, opened: false };
  // fixed program + fixed folder, no shell
  const child = spawn('explorer.exe', [root], { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => {});
  child.unref();
  return { root, opened: true };
}

/** Handle one `learn` message. Never throws: always returns { ok, ... }. */
export function handleLearn(m, { env = process.env, noOpen = false } = {}) {
  try {
    let r;
    switch (m?.op) {
      case 'status':
        r = opStatus(env);
        break;
      case 'append':
        r = opAppend(m, env);
        break;
      case 'read':
        r = opRead(m, env);
        break;
      case 'write':
        r = opWrite(m, env);
        break;
      case 'open':
        r = opOpen(env, { noOpen });
        break;
      default:
        throw new LearnError('BAD_REQUEST', `unknown learn op ${String(m?.op).slice(0, 20)}`);
    }
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, code: e?.code && /^[A-Z_]+$/.test(e.code) ? e.code : 'IO_ERROR', message: String(e?.message ?? e).slice(0, 200) };
  }
}
