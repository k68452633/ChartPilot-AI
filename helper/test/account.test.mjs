// "Which Claude account is logged in": readClaudeAccount unit tests + the helper 'account' request end to end.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readClaudeAccount } from '../lib/account.mjs';
import { startHelper, mkTmp, rmTmp } from './helpers.mjs';

const FAKE_TOKEN = 'sk-ant-oat01-FAKE-SECRET-TOKEN-1234567890';
const CLI = { command: 'fake-claude', prefixArgs: [], path: 'fake-claude' };

const statusJson = (over = {}) =>
  JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
    email: 'cli.user@example.test',
    orgId: 'org-123',
    orgName: "Cli User's Org",
    subscriptionType: 'pro',
    planTier: 'pro',
    accessToken: FAKE_TOKEN,
    ...over,
  });

const runner = (stdout, extra = {}) => {
  const calls = [];
  const run = async (cli, args, env) => {
    calls.push({ cli, args, env });
    return { ok: true, stdout, timedOut: false, ...extra };
  };
  run.calls = calls;
  return run;
};

function writeConfig(dir, acct, extra = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ primaryApiKey: FAKE_TOKEN, ...extra, oauthAccount: acct }));
}

const fileAcct = (over = {}) => ({
  emailAddress: 'file.user@example.test',
  organizationName: 'File Org',
  organizationType: 'claude_pro',
  accessToken: FAKE_TOKEN,
  refreshToken: FAKE_TOKEN,
  ...over,
});

test('account: parses `claude auth status` output (source cli)', async () => {
  const run = runner(statusJson());
  const r = await readClaudeAccount({ env: {}, home: 'nowhere', cli: CLI, run });
  assert.deepEqual(r, { ok: true, email: 'cli.user@example.test', org: "Cli User's Org", plan: 'pro', source: 'cli' });
  assert.deepEqual(run.calls[0].args, ['auth', 'status', '--json']);
});

test('account: CLI says logged out -> ok:false, no fallback to a stale config file', async () => {
  const home = mkTmp('acc');
  try {
    writeConfig(home, fileAcct());
    const r = await readClaudeAccount({ env: {}, home, cli: CLI, run: runner(JSON.stringify({ loggedIn: false })) });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'NOT_SIGNED_IN');
  } finally {
    rmTmp(home);
  }
});

test('account: CLI timeout -> ok:false TIMEOUT', async () => {
  const r = await readClaudeAccount({ env: {}, home: 'nowhere', cli: CLI, run: runner('', { ok: false, timedOut: true }) });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'TIMEOUT');
});

test('account: unparseable CLI output falls back to <home>/.claude.json', async () => {
  const home = mkTmp('acc');
  try {
    writeConfig(home, fileAcct());
    const r = await readClaudeAccount({ env: {}, home, cli: CLI, run: runner('error: unknown command "auth"\n', { ok: false }) });
    assert.deepEqual(r, { ok: true, email: 'file.user@example.test', org: 'File Org', plan: 'pro', source: 'file' });
  } finally {
    rmTmp(home);
  }
});

test('account: no CLI found -> reads .claude.json', async () => {
  const home = mkTmp('acc');
  try {
    writeConfig(home, fileAcct({ organizationType: 'claude_max' }));
    const r = await readClaudeAccount({ env: {}, home, cli: null });
    assert.equal(r.source, 'file');
    assert.equal(r.plan, 'max');
  } finally {
    rmTmp(home);
  }
});

test('account: CLAUDE_CONFIG_DIR wins over home', async () => {
  const home = mkTmp('acc-home');
  const cfg = mkTmp('acc-cfg');
  try {
    writeConfig(home, fileAcct({ emailAddress: 'home.user@example.test' }));
    writeConfig(cfg, fileAcct({ emailAddress: 'cfgdir.user@example.test' }));
    const r = await readClaudeAccount({ env: { CLAUDE_CONFIG_DIR: cfg }, home, cli: null });
    assert.equal(r.email, 'cfgdir.user@example.test');
    const r2 = await readClaudeAccount({ env: {}, home, cli: null });
    assert.equal(r2.email, 'home.user@example.test');
  } finally {
    rmTmp(home);
    rmTmp(cfg);
  }
});

test('account: a token in .claude.json / .credentials.json / CLI output never appears in the result', async () => {
  const home = mkTmp('acc');
  try {
    writeConfig(home, fileAcct());
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: FAKE_TOKEN, refreshToken: FAKE_TOKEN } }));
    const viaFile = await readClaudeAccount({ env: {}, home, cli: null });
    assert.equal(viaFile.ok, true);
    assert.ok(!JSON.stringify(viaFile).includes('FAKE-SECRET'), JSON.stringify(viaFile));
    const viaCli = await readClaudeAccount({ env: {}, home, cli: CLI, run: runner(statusJson()) });
    assert.equal(viaCli.ok, true);
    assert.ok(!JSON.stringify(viaCli).includes('FAKE-SECRET'), JSON.stringify(viaCli));
    assert.deepEqual(Object.keys(viaFile).sort(), ['email', 'ok', 'org', 'plan', 'source']);
    assert.deepEqual(Object.keys(viaCli).sort(), ['email', 'ok', 'org', 'plan', 'source']);
  } finally {
    rmTmp(home);
  }
});

test('account: .credentials.json is never opened', async () => {
  const home = mkTmp('acc');
  const orig = fs.readFileSync;
  const opened = [];
  try {
    writeConfig(home, fileAcct());
    fs.writeFileSync(path.join(home, '.credentials.json'), '{}');
    fs.readFileSync = function (p, ...a) {
      opened.push(String(p));
      return orig.call(this, p, ...a);
    };
    await readClaudeAccount({ env: {}, home, cli: null });
  } finally {
    fs.readFileSync = orig;
    rmTmp(home);
  }
  assert.ok(opened.length > 0);
  assert.ok(!opened.some((p) => p.includes('.credentials')), opened.join(','));
});

test('account: no cache - changing the file between two calls changes the result', async () => {
  const home = mkTmp('acc');
  try {
    writeConfig(home, fileAcct({ emailAddress: 'first@example.test' }));
    assert.equal((await readClaudeAccount({ env: {}, home, cli: null })).email, 'first@example.test');
    writeConfig(home, fileAcct({ emailAddress: 'second@example.test', organizationType: 'claude_team' }));
    const r = await readClaudeAccount({ env: {}, home, cli: null });
    assert.equal(r.email, 'second@example.test');
    assert.equal(r.plan, 'team');
    // and the CLI path: a different answer on the next call
    let n = 0;
    const run = async () => ({ ok: true, stdout: statusJson({ email: `u${++n}@example.test` }), timedOut: false });
    assert.equal((await readClaudeAccount({ env: {}, home, cli: CLI, run })).email, 'u1@example.test');
    assert.equal((await readClaudeAccount({ env: {}, home, cli: CLI, run })).email, 'u2@example.test');
  } finally {
    rmTmp(home);
  }
});

test('account: missing / broken / logged-out config -> ok:false', async () => {
  const home = mkTmp('acc');
  try {
    let r = await readClaudeAccount({ env: {}, home, cli: null });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'NO_CONFIG');
    fs.writeFileSync(path.join(home, '.claude.json'), '{not json');
    r = await readClaudeAccount({ env: {}, home, cli: null });
    assert.equal(r.code, 'BAD_CONFIG');
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: {} }));
    r = await readClaudeAccount({ env: {}, home, cli: null });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'NOT_SIGNED_IN');
  } finally {
    rmTmp(home);
  }
});

test('account: other vendors -> ok:false (nothing is run or read)', async () => {
  const run = runner(statusJson());
  for (const vendor of ['codex', 'agy', 'nope']) {
    const r = await readClaudeAccount({ env: {}, home: 'nowhere', vendor, cli: CLI, run });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'UNSUPPORTED');
  }
  assert.equal(run.calls.length, 0);
});

test('account: API-key variables are stripped from the CLI env', async () => {
  const run = runner(statusJson());
  await readClaudeAccount({ env: { ANTHROPIC_API_KEY: FAKE_TOKEN, KEEP: '1' }, home: 'nowhere', cli: CLI, run });
  assert.equal(run.calls[0].env.ANTHROPIC_API_KEY, undefined);
  assert.equal(run.calls[0].env.KEEP, '1');
});

// ---------------------------------------------------------------- A2: the real helper.mjs process answers 'account'
const FAKE_CLI_SRC = `
import fs from 'node:fs';
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('2.1.341 (Claude Code)'); process.exit(0); }
if (argv[0] === 'auth' && argv[1] === 'status' && process.env.FAKE_AUTH_STATUS) {
  console.log(fs.readFileSync(process.env.FAKE_AUTH_STATUS, 'utf8'));
  process.exit(0);
}
console.error('error: unknown command');
process.exit(1);
`;

async function askHelper(extraEnv, tmp) {
  const h = startHelper({ tmp, env: { ...extraEnv } });
  try {
    h.send({ v: 1, type: 'account', vendor: 'claude' });
    const m = await h.waitFor((x) => x.type === 'accountResult');
    return m;
  } finally {
    await h.close();
  }
}

test('A2 helper: account request -> one accountResult from the CLI (e2e, real helper.mjs)', async () => {
  const tmp = mkTmp('acc-e2e');
  try {
    const cliFile = path.join(tmp, 'fake-claude.mjs');
    fs.writeFileSync(cliFile, FAKE_CLI_SRC);
    const status = path.join(tmp, 'status.json');
    fs.writeFileSync(status, statusJson());
    const env = { CHARTPILOT_CLAUDE_CLI: cliFile, FAKE_AUTH_STATUS: status, USERPROFILE: tmp, HOME: tmp, CLAUDE_CONFIG_DIR: path.join(tmp, 'nocfg') };
    const m = await askHelper(env, tmp);
    assert.equal(m.ok, true, JSON.stringify(m));
    assert.equal(m.email, 'cli.user@example.test');
    assert.equal(m.org, "Cli User's Org");
    assert.equal(m.plan, 'pro');
    assert.equal(m.source, 'cli');
    assert.ok(!JSON.stringify(m).includes('FAKE-SECRET'));
    // changing the login between two requests (new helper process each time, like the extension) changes the answer
    fs.writeFileSync(status, statusJson({ email: 'other.user@example.test', subscriptionType: 'max' }));
    const m2 = await askHelper(env, tmp);
    assert.equal(m2.email, 'other.user@example.test');
    assert.equal(m2.plan, 'max');
  } finally {
    rmTmp(tmp);
  }
});

test('A2 helper: CLI without `auth status` -> falls back to CLAUDE_CONFIG_DIR/.claude.json', async () => {
  const tmp = mkTmp('acc-e2e');
  try {
    const cliFile = path.join(tmp, 'fake-claude.mjs');
    fs.writeFileSync(cliFile, FAKE_CLI_SRC);
    const cfg = path.join(tmp, 'cfg');
    writeConfig(cfg, fileAcct());
    const m = await askHelper({ CHARTPILOT_CLAUDE_CLI: cliFile, USERPROFILE: tmp, HOME: tmp, CLAUDE_CONFIG_DIR: cfg }, tmp);
    assert.equal(m.ok, true, JSON.stringify(m));
    assert.equal(m.source, 'file');
    assert.equal(m.email, 'file.user@example.test');
    assert.ok(!JSON.stringify(m).includes('FAKE-SECRET'));
  } finally {
    rmTmp(tmp);
  }
});

test('A2 helper: nothing to read -> accountResult ok:false with a reason; other vendor -> ok:false', async () => {
  const tmp = mkTmp('acc-e2e');
  try {
    const env = { CHARTPILOT_CLAUDE_CLI: path.join(tmp, 'missing.mjs'), USERPROFILE: tmp, HOME: tmp, CLAUDE_CONFIG_DIR: path.join(tmp, 'nocfg') };
    const m = await askHelper(env, tmp);
    assert.equal(m.ok, false);
    assert.equal(m.code, 'NO_CONFIG');
    assert.ok(m.reason);
    assert.equal(m.email, '');

    const h = startHelper({ tmp, env });
    try {
      h.send({ v: 1, type: 'account', vendor: 'codex' });
      const x = await h.waitFor((y) => y.type === 'accountResult');
      assert.equal(x.ok, false);
      assert.equal(x.code, 'UNSUPPORTED');
    } finally {
      await h.close();
    }
  } finally {
    rmTmp(tmp);
  }
});
