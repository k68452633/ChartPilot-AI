// Per-turn log: what was really sent to the CLI, what came back, and which Claude account was used.
// Root: <LOCALAPPDATA>\ChartPilot\logs\<YYYY-MM-DD>\<HHmmss>-<turnId>\
// Logging must never break or slow a turn: every disk access is wrapped, failures are ignored.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LOG_KEEP_DAYS = 14;
export const EVENTS_CAP_BYTES = 12 * 1024 * 1024; // a long Pine rewrite streams ~400 B of JSON per few chars of tool input
export const STDERR_CAP_BYTES = 256 * 1024;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_CONFIG_BYTES = 64 * 1024 * 1024; // .claude.json can be big; never parse something absurd
// The only oauthAccount fields that are ever copied (no ids, no tokens).
const ACCOUNT_FIELDS = ['emailAddress', 'organizationName', 'billingType', 'organizationType', 'subscriptionType', 'planType', 'plan'];

/** Fixed root. LOCALAPPDATA must be absolute; otherwise fall back to the user's home (same rule as learn-store). */
export function logRoot(env = process.env) {
  let base = env.LOCALAPPDATA;
  if (!base || !path.isAbsolute(base)) base = path.join(os.homedir(), 'AppData', 'Local');
  return path.join(path.resolve(base), 'ChartPilot', 'logs');
}

const p2 = (n) => String(n).padStart(2, '0');
export const dayName = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
export const timeName = (d) => `${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;

/**
 * Which Claude account is logged in right now. Read on every call, never cached.
 * Reads only <CLAUDE_CONFIG_DIR or home>\.claude.json and keeps only a few oauthAccount fields.
 * Never opens .credentials.json. Missing or unreadable -> null.
 */
export function readClaudeAccount({ env = process.env, home } = {}) {
  try {
    const dir = env?.CLAUDE_CONFIG_DIR ? String(env.CLAUDE_CONFIG_DIR) : home ?? os.homedir();
    const file = path.join(dir, '.claude.json');
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return null;
    const acc = JSON.parse(fs.readFileSync(file, 'utf8'))?.oauthAccount;
    if (!acc || typeof acc !== 'object') return null;
    const out = {};
    for (const k of ACCOUNT_FIELDS) {
      const v = acc[k];
      if (typeof v === 'string' && v) out[k] = v.slice(0, 200);
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

/**
 * Delete day folders older than keepDays. Only direct children of root that are real folders
 * (not links) named YYYY-MM-DD are touched. Returns the number removed.
 */
export function sweepLogs(root, { now = new Date(), keepDays = LOG_KEEP_DAYS } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  let n = 0;
  for (const e of entries) {
    try {
      const m = DAY_RE.exec(e.name);
      if (!m || !e.isDirectory() || e.isSymbolicLink()) continue;
      const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const t = Date.UTC(y, mo - 1, d);
      const chk = new Date(t);
      if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d) continue; // 2026-02-31
      if ((today - t) / 86_400_000 <= keepDays) continue;
      const p = path.join(root, e.name);
      const rel = path.relative(root, p);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      n++;
    } catch {
      /* ignore */
    }
  }
  return n;
}

export class TurnLog {
  // opts: { env, home, turnId, vendorName, now? }
  constructor({ env = process.env, home, turnId, vendorName, now = new Date() }) {
    this.env = env;
    this.home = home;
    this.turnId = turnId;
    this.vendorName = vendorName;
    this.now = now;
    this.dir = ''; // '' = logging is off for this turn
    this.account = null;
    this.request = {};
    this.fds = { events: null, stderr: null };
    this.bytes = { events: 0, stderr: 0 };
    this.capped = { events: false, stderr: false };
    this.closed = false;
  }

  /** Sweep old days, create this turn's folder, read the account. Returns the folder or ''. */
  open() {
    try {
      const root = logRoot(this.env);
      sweepLogs(root, { now: this.now });
      fs.mkdirSync(root, { recursive: true });
      const st = fs.lstatSync(root);
      if (st.isSymbolicLink() || !st.isDirectory()) return '';
      const dir = path.join(root, dayName(this.now), `${timeName(this.now)}-${this.turnId}`);
      fs.mkdirSync(dir, { recursive: true });
      this.dir = dir;
    } catch {
      this.dir = '';
      return '';
    }
    this.account = this.vendorName === 'claude' ? readClaudeAccount({ env: this.env, home: this.home }) : null;
    return this.dir;
  }

  _write(name, text) {
    if (!this.dir) return;
    try {
      fs.writeFileSync(path.join(this.dir, name), text, 'utf8');
    } catch {
      /* ignore */
    }
  }

  /** system.md / prompt.md: the exact text. */
  text(name, text) {
    this._write(name, String(text ?? ''));
  }

  /** request.json: merges the patch into what is known so far and rewrites the file. */
  setRequest(patch) {
    if (!this.dir) return;
    this.request = { ...this.request, ...patch };
    this._write('request.json', JSON.stringify({ time: this.now.toISOString(), turnId: this.turnId, account: this.account, ...this.request }, null, 2));
  }

  _append(kind, file, text, cap, note) {
    if (!this.dir || this.closed || this.capped[kind]) return;
    try {
      if (this.fds[kind] === null) this.fds[kind] = fs.openSync(path.join(this.dir, file), 'a');
      const buf = Buffer.from(text, 'utf8');
      const room = cap - this.bytes[kind];
      if (buf.length > room) {
        if (room > 0) fs.writeSync(this.fds[kind], buf.subarray(0, room));
        fs.writeSync(this.fds[kind], note);
        this.bytes[kind] = cap;
        this.capped[kind] = true;
        return;
      }
      fs.writeSync(this.fds[kind], buf);
      this.bytes[kind] += buf.length;
    } catch {
      this.capped[kind] = true; // stop trying after a failure
    }
  }

  /** One CLI stdout line, as received. */
  event(line) {
    this._append('events', 'events.jsonl', `${line}\n`, EVENTS_CAP_BYTES, `\n${JSON.stringify({ truncated: true, note: `events.jsonl capped at ${EVENTS_CAP_BYTES / 1024 / 1024} MB` })}\n`);
  }

  /** One stderr chunk. */
  stderr(chunk) {
    this._append('stderr', 'stderr.txt', String(chunk), STDERR_CAP_BYTES, '\n[truncated: stderr.txt capped at 256 KB]\n');
  }

  /** Make sure events.jsonl and stderr.txt exist even when the CLI printed nothing. */
  touchStreams() {
    if (!this.dir || this.closed) return;
    for (const [kind, file] of [['events', 'events.jsonl'], ['stderr', 'stderr.txt']]) {
      try {
        if (this.fds[kind] === null) this.fds[kind] = fs.openSync(path.join(this.dir, file), 'a');
      } catch {
        /* ignore */
      }
    }
  }

  /** result.json: the final message sent to the extension plus timing and exit status. May be called twice (second call adds the exit code). */
  result(obj) {
    this._write('result.json', JSON.stringify({ time: new Date().toISOString(), ...obj }, null, 2));
  }

  close() {
    this.closed = true;
    for (const k of Object.keys(this.fds)) {
      try {
        if (this.fds[k] !== null) fs.closeSync(this.fds[k]);
      } catch {
        /* ignore */
      }
      this.fds[k] = null;
    }
  }
}
