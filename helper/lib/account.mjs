// Which Claude account is the subscription CLI logged in to right now?
// Read-only and uncached: every call re-reads. Only email, organization name and plan leave this module;
// tokens / keys are never read (no .credentials.json) and never returned (fields are picked by name, not copied).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { resolveCli } from './resolve-cli.mjs';
import { cleanEnv, getVendor } from './vendors.mjs';

export const ACCOUNT_TIMEOUT_MS = 10_000;

const fail = (code, reason) => ({ ok: false, code, reason });

// Keep a short single-line string, or ''.
function field(v) {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
}

function pickPlan(...vals) {
  for (const v of vals) {
    const s = field(v).replace(/^claude[_-]/i, '').toLowerCase();
    if (s) return s;
  }
  return '';
}

// Default runner: `<cli> <args>` without a shell. Resolves { ok, stdout } (stdout is kept even on a non-zero exit).
export function runCliText(cli, args, env, timeoutMs = ACCOUNT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    try {
      const child = execFile(
        cli.command,
        [...cli.prefixArgs, ...args],
        { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 256 * 1024, shell: false },
        (err, stdout) => resolve({ ok: !err, stdout: String(stdout ?? ''), timedOut: !!(err && (err.killed || err.code === 'ETIMEDOUT')) }),
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end();
    } catch {
      resolve({ ok: false, stdout: '', timedOut: false });
    }
  });
}

// Source 1: `claude auth status` (JSON by default; --json where supported). Returns a result, or null = "could not use it, fall back".
async function fromCli(cli, env, run, timeoutMs) {
  const r = await run(cli, ['auth', 'status', '--json'], cleanEnv(env), timeoutMs);
  if (r.timedOut) return fail('TIMEOUT', '讀取逾時');
  let j;
  try {
    j = JSON.parse(String(r.stdout).trim());
  } catch {
    return null; // old CLI without `auth status`, or not JSON
  }
  if (!j || typeof j !== 'object' || typeof j.loggedIn !== 'boolean') return null;
  if (!j.loggedIn) return fail('NOT_SIGNED_IN', '尚未登入');
  const email = field(j.email);
  if (!email) return null; // e.g. API-key login: nothing to show from the CLI, try the config file
  return { ok: true, email, org: field(j.orgName), plan: pickPlan(j.subscriptionType, j.planTier), source: 'cli' };
}

// Source 2: oauthAccount in <CLAUDE_CONFIG_DIR>/.claude.json, else <home>/.claude.json.
function fromFile(env, home) {
  const dir = typeof env?.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim() ? env.CLAUDE_CONFIG_DIR.trim() : home;
  const file = path.join(dir, '.claude.json');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return fail('NO_CONFIG', '找不到 .claude.json');
  }
  let acct;
  try {
    acct = JSON.parse(raw)?.oauthAccount;
  } catch {
    return fail('BAD_CONFIG', '.claude.json 格式錯誤');
  }
  const email = field(acct?.emailAddress);
  if (!email) return fail('NOT_SIGNED_IN', '尚未登入');
  return { ok: true, email, org: field(acct.organizationName), plan: pickPlan(acct.organizationType, acct.seatTier), source: 'file' };
}

/**
 * @param {object} o
 * @param {object} [o.env]            process env (CLAUDE_CONFIG_DIR, PATH, CHARTPILOT_CLAUDE_CLI ...)
 * @param {string} [o.home]           home folder (default os.homedir())
 * @param {string} [o.vendor]         only 'claude' is supported
 * @param {object} [o.cli]            already resolved CLI ({command, prefixArgs, path}); null = none; default: resolveCli
 * @param {Function} [o.run]          (cli, args, env, timeoutMs) => Promise<{ok, stdout, timedOut}>  (test seam)
 * @param {string} [o.nodePath]
 * @param {number} [o.timeoutMs]
 * @returns {Promise<{ok:true,email:string,org:string,plan:string,source:'cli'|'file'}|{ok:false,code:string,reason:string}>}
 */
export async function readClaudeAccount({ env = process.env, home = os.homedir(), vendor = 'claude', cli, run = runCliText, nodePath, timeoutMs = ACCOUNT_TIMEOUT_MS } = {}) {
  if (vendor !== 'claude') return fail('UNSUPPORTED', '只支援 Claude');
  try {
    const resolved = cli === undefined ? resolveCli(getVendor('claude'), { env, home, nodePath }) : cli;
    if (resolved) {
      const r = await fromCli(resolved, env, run, timeoutMs);
      if (r) return r;
    }
    return fromFile(env, home);
  } catch (e) {
    return fail('ACCOUNT_ERROR', field(e?.message) || '讀取失敗');
  }
}

/**
 * Native-messaging request { type:'account', vendor? } -> exactly one { type:'accountResult', ok, email, org, plan, source, code, reason }.
 * ctx: { send, env?, home?, nodePath?, readAccount? } (readAccount: test seam). Returns a handle like startVersion.
 */
export function startAccount(msg, ctx) {
  const vendor = typeof msg?.vendor === 'string' ? msg.vendor : 'claude';
  const send = (o) => {
    try {
      ctx.send({ type: 'accountResult', ok: false, email: '', org: '', plan: '', source: '', code: '', reason: '', ...o });
    } catch {
      /* host gone */
    }
  };
  const promise = (async () => {
    const r = await (ctx.readAccount ?? readClaudeAccount)({ env: ctx.env ?? process.env, home: ctx.home, nodePath: ctx.nodePath, vendor });
    send(r);
  })().catch((e) => send({ code: 'ACCOUNT_ERROR', reason: field(e?.message) || '讀取失敗' }));
  return { promise, toolResult() {}, cancel() {}, abort() {} };
}
