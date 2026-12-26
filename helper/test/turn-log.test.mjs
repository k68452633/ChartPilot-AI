// L1-L5: the per-turn log (helper/lib/turn-log.mjs) through real Turn runs with the mock CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startHelper, startMsg, mkTmp, rmTmp, HELPER, MOCK_CLAUDE } from './helpers.mjs';
import { Turn, validateStart } from '../lib/turn.mjs';
import { TurnLog, logRoot, sweepLogs, readClaudeAccount, EVENTS_CAP_BYTES, STDERR_CAP_BYTES } from '../lib/turn-log.mjs';

const FILES = ['request.json', 'system.md', 'prompt.md', 'events.jsonl', 'stderr.txt', 'result.json'];
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

// Runs one claude turn (mock CLI) in-process. Returns what the extension would have received.
async function runTurn({ scenario = 'text', over = {}, env: extraEnv = {}, home, local } = {}) {
  const tmp = mkTmp('tl');
  const env = {
    ...process.env,
    TEMP: tmp,
    TMP: tmp,
    LOCALAPPDATA: local ?? path.join(tmp, 'local'),
    CHARTPILOT_CLAUDE_CLI: MOCK_CLAUDE,
    CHARTPILOT_MOCK_SCENARIO: scenario,
    ...extraEnv,
  };
  delete env.CLAUDE_CONFIG_DIR;
  Object.assign(env, extraEnv);
  const msg = startMsg('claude', { tools: [], ...over });
  const v = validateStart(msg);
  assert.equal(v.ok, true);
  const sent = [];
  const turn = new Turn(v.req, { send: (m) => sent.push(m), helperPath: HELPER, env, home: home ?? path.join(tmp, 'home') });
  await turn.run();
  return { tmp, env, msg, sent, turn, dir: turn.log?.dir ?? '', terminal: sent.find((m) => m.type === 'done' || m.type === 'error') };
}

test('L1 a turn writes the six log files; prompt.md is the prompt sent; ready and result carry the folder', async () => {
  const prompt = '<history>\n[user] 你好 ✓\n</history>\n\n分析 2330 日線';
  const r = await runTurn({ over: { prompt, systemPrompt: 'SYS-LINE', model: 'claude-test-1', effort: 'high' } });
  try {
    assert.equal(r.terminal.type, 'done', JSON.stringify(r.sent).slice(0, 500));
    assert.ok(r.dir.startsWith(path.join(r.tmp, 'local', 'ChartPilot', 'logs')), r.dir);
    assert.match(path.basename(path.dirname(r.dir)), /^\d{4}-\d{2}-\d{2}$/);
    assert.match(path.basename(r.dir), new RegExp(`^\\d{6}-${r.msg.turnId}$`));
    assert.deepEqual(fs.readdirSync(r.dir).sort(), [...FILES].sort());
    assert.equal(fs.readFileSync(path.join(r.dir, 'prompt.md'), 'utf8'), prompt);
    assert.equal(fs.readFileSync(path.join(r.dir, 'system.md'), 'utf8'), 'SYS-LINE');
    const ev = fs.readFileSync(path.join(r.dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(ev.some((e) => e.type === 'result'), 'raw CLI stdout lines are kept');
    const req = readJson(path.join(r.dir, 'request.json'));
    assert.equal(req.vendor, 'claude');
    assert.equal(req.model, 'claude-test-1');
    assert.equal(req.effort, 'high');
    assert.equal(req.turnId, r.msg.turnId);
    assert.equal(req.promptChars, prompt.length);
    assert.equal(req.systemChars, 'SYS-LINE'.length);
    assert.ok(Array.isArray(req.args) && req.args.includes('--output-format'));
    assert.equal(req.args[req.args.indexOf('--model') + 1], 'claude-test-1');
    assert.match(String(req.cliVersion), /2\.1\.201/);
    assert.equal(req.cli.path.endsWith('claude.mjs'), true);
    assert.equal(req.account, null, 'no .claude.json in the fake home');
    assert.equal('env' in req, false, 'no environment values in request.json');
    const res = readJson(path.join(r.dir, 'result.json'));
    assert.equal(res.type, 'done');
    assert.equal(res.exitCode, 0);
    assert.ok(res.durationMs >= 0);
    const ready = r.sent.find((m) => m.type === 'ready');
    assert.equal(ready.logDir, r.dir);
  } finally {
    rmTmp(r.tmp);
  }
});

test('L1 image: request.json records type and byte size, never the base64', async () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const r = await runTurn({ over: { images: [{ mediaType: 'image/png', base64: PNG }] } });
  try {
    const req = readJson(path.join(r.dir, 'request.json'));
    assert.deepEqual(req.images, [{ mediaType: 'image/png', bytes: Buffer.from(PNG, 'base64').length }]);
    for (const f of fs.readdirSync(r.dir)) assert.ok(!fs.readFileSync(path.join(r.dir, f), 'utf8').includes(PNG.slice(0, 40)), f);
  } finally {
    rmTmp(r.tmp);
  }
});

test('L2 SAFEGUARD_FLAGGED through the real helper: result.json, stderr.txt, and logDir in the error message', async () => {
  const fakeHome = mkTmp('home');
  const h = startHelper({ scenario: 'safeguard', env: { USERPROFILE: fakeHome, HOME: fakeHome } });
  try {
    const msg = startMsg('claude', { tools: [], prompt: 'the exact prompt' });
    h.send(msg);
    const terminal = await h.terminal();
    assert.equal(terminal.type, 'error');
    assert.equal(terminal.code, 'SAFEGUARD_FLAGGED');
    assert.ok(terminal.logDir && terminal.logDir.startsWith(path.join(h.tmp, 'localappdata', 'ChartPilot', 'logs')), terminal.logDir);
    await h.close();
    const res = readJson(path.join(terminal.logDir, 'result.json'));
    assert.equal(res.code, 'SAFEGUARD_FLAGGED');
    assert.equal(res.type, 'error');
    assert.match(res.detail, /safeguards flagged/);
    assert.equal(res.logDir, terminal.logDir);
    assert.equal(res.exitCode, 1);
    assert.match(fs.readFileSync(path.join(terminal.logDir, 'stderr.txt'), 'utf8'), /request refused by safeguards/);
    assert.equal(fs.readFileSync(path.join(terminal.logDir, 'prompt.md'), 'utf8'), 'the exact prompt');
    assert.match(fs.readFileSync(path.join(terminal.logDir, 'events.jsonl'), 'utf8'), /safeguards flagged this message/);
  } finally {
    rmTmp(h.tmp);
    rmTmp(fakeHome);
  }
});

function writeAccountFile(dir, email, org) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.claude.json'),
    JSON.stringify({
      primaryApiKey: 'SECRET-PRIMARY-KEY',
      oauthAccount: { accountUuid: 'SECRET-UUID', emailAddress: email, organizationName: org, billingType: 'stripe_subscription', accessToken: 'SECRET-ACCESS-TOKEN', refreshToken: 'SECRET-REFRESH' },
    }),
  );
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'SECRET-CRED-TOKEN' } }));
}

test('L3 account: read fresh every turn, CLAUDE_CONFIG_DIR honoured, no token or id ever logged', async () => {
  const tmp = mkTmp('acc');
  const home = path.join(tmp, 'home');
  const cfg = path.join(tmp, 'cfg');
  const local = path.join(tmp, 'local');
  const runs = [];
  try {
    writeAccountFile(home, 'a@example.com', 'Org A');
    const r1 = await runTurn({ home, local });
    runs.push(r1);
    const a1 = readJson(path.join(r1.dir, 'request.json')).account;
    assert.deepEqual(a1, { emailAddress: 'a@example.com', organizationName: 'Org A', billingType: 'stripe_subscription' });

    writeAccountFile(home, 'b@example.com', 'Org B'); // the user ran claude /login with another account
    const r2 = await runTurn({ home, local });
    runs.push(r2);
    assert.equal(readJson(path.join(r2.dir, 'request.json')).account.emailAddress, 'b@example.com');
    assert.notEqual(r1.dir, r2.dir);

    writeAccountFile(cfg, 'c@example.com', 'Org C');
    const r3 = await runTurn({ home, local, env: { CLAUDE_CONFIG_DIR: cfg } });
    runs.push(r3);
    assert.equal(readJson(path.join(r3.dir, 'request.json')).account.emailAddress, 'c@example.com', 'CLAUDE_CONFIG_DIR wins over home');

    for (const r of runs) {
      for (const f of fs.readdirSync(r.dir)) assert.ok(!/SECRET/.test(fs.readFileSync(path.join(r.dir, f), 'utf8')), `${f} holds a secret`);
    }
    // unreadable / missing -> null, and only claude has an account
    fs.writeFileSync(path.join(home, '.claude.json'), '{not json');
    assert.equal(readClaudeAccount({ env: {}, home }), null);
    assert.equal(readClaudeAccount({ env: {}, home: path.join(tmp, 'nowhere') }), null);
    const log = new TurnLog({ env: { LOCALAPPDATA: local }, home: cfg, turnId: 'x1', vendorName: 'codex' });
    log.open();
    assert.equal(log.account, null);
    log.close();
  } finally {
    rmTmp(tmp);
  }
});

test('L4 retention: only old YYYY-MM-DD folders directly under the root are deleted', () => {
  const tmp = mkTmp('ret');
  try {
    const root = logRoot({ LOCALAPPDATA: tmp });
    const mk = (n, withFile = true) => {
      fs.mkdirSync(path.join(root, n), { recursive: true });
      if (withFile) fs.writeFileSync(path.join(root, n, 'f.txt'), 'x');
    };
    mk('2020-01-01');
    mk('2026-11-27'); // 15 days before the fixed "now": deleted
    mk('2026-11-28'); // 14 days: kept
    mk('2026-12-12'); // today: kept
    mk('keep-me'); // not a date name
    mk('2020-13-45'); // date-shaped but not a date
    mk('20200101');
    fs.mkdirSync(path.join(root, '2020-01-01', '2019-01-01'), { recursive: true }); // nested: goes with its parent
    fs.writeFileSync(path.join(root, '2019-05-05'), 'a file named like a day'); // a file, not a folder
    fs.writeFileSync(path.join(root, 'notes.txt'), 'x');
    const removed = sweepLogs(root, { now: new Date(2026, 11, 12, 10, 0, 0) });
    assert.equal(removed, 2);
    assert.deepEqual(fs.readdirSync(root).sort(), ['2019-05-05', '2020-13-45', '20200101', '2026-11-28', '2026-12-12', 'keep-me', 'notes.txt'].sort());
    assert.equal(fs.readFileSync(path.join(root, '2020-13-45', 'f.txt'), 'utf8'), 'x');
    assert.equal(sweepLogs(path.join(tmp, 'does-not-exist')), 0);
  } finally {
    rmTmp(tmp);
  }
});

test('L4 a new turn sweeps old days but leaves everything else (and its own folder) alone', async () => {
  const tmp = mkTmp('ret2');
  const local = path.join(tmp, 'local');
  const root = logRoot({ LOCALAPPDATA: local });
  fs.mkdirSync(path.join(root, '2020-01-01'), { recursive: true });
  fs.mkdirSync(path.join(root, 'other'), { recursive: true });
  fs.writeFileSync(path.join(root, 'readme.txt'), 'x');
  try {
    const r = await runTurn({ local });
    assert.equal(r.terminal.type, 'done');
    assert.equal(fs.existsSync(path.join(root, '2020-01-01')), false);
    assert.equal(fs.existsSync(path.join(root, 'other')), true);
    assert.equal(fs.existsSync(path.join(root, 'readme.txt')), true);
    assert.equal(fs.existsSync(r.dir), true);
  } finally {
    rmTmp(tmp);
  }
});

test('L5 the log root is a file: the turn still completes normally, with no logDir', async () => {
  const tmp = mkTmp('bad');
  const local = path.join(tmp, 'local');
  fs.mkdirSync(path.join(local, 'ChartPilot'), { recursive: true });
  fs.writeFileSync(path.join(local, 'ChartPilot', 'logs'), 'I am a file, not a folder');
  try {
    const ok = await runTurn({ local });
    assert.equal(ok.terminal.type, 'done');
    assert.equal(ok.dir, '');
    assert.equal(ok.sent.find((m) => m.type === 'ready').logDir, '');
    assert.ok(ok.sent.some((m) => m.type === 'textDelta'));
    const bad = await runTurn({ local, scenario: 'safeguard' });
    assert.equal(bad.terminal.type, 'error');
    assert.equal(bad.terminal.code, 'SAFEGUARD_FLAGGED');
    assert.equal('logDir' in bad.terminal, false);
    assert.equal(fs.readFileSync(path.join(local, 'ChartPilot', 'logs'), 'utf8'), 'I am a file, not a folder');
  } finally {
    rmTmp(tmp);
  }
});

test('events.jsonl is capped at EVENTS_CAP_BYTES and stderr.txt at 256 KB, each with a truncation marker', () => {
  const tmp = mkTmp('cap');
  try {
    const log = new TurnLog({ env: { LOCALAPPDATA: tmp }, turnId: 'cap1', vendorName: 'claude', home: tmp });
    assert.ok(log.open());
    const line = JSON.stringify({ type: 'x', pad: 'p'.repeat(1000) });
    for (let i = 0, n = Math.ceil(EVENTS_CAP_BYTES / 1000) + 300; i < n; i++) log.event(line);
    for (let i = 0; i < 300; i++) log.stderr('e'.repeat(1000));
    log.close();
    const ev = fs.readFileSync(path.join(log.dir, 'events.jsonl'));
    assert.ok(ev.length > EVENTS_CAP_BYTES - 10 && ev.length < EVENTS_CAP_BYTES + 200, String(ev.length));
    assert.match(ev.toString('utf8').trim().split('\n').at(-1), /"truncated":true/);
    const er = fs.readFileSync(path.join(log.dir, 'stderr.txt'));
    assert.ok(er.length > STDERR_CAP_BYTES - 10 && er.length < STDERR_CAP_BYTES + 200, String(er.length));
    assert.match(er.toString('utf8'), /truncated: stderr\.txt capped/);
  } finally {
    rmTmp(tmp);
  }
});
