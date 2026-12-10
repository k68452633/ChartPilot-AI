// impl30: CLI version table, update plan, loopback proxy bypass, version/update requests (mocked spawn, no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import {
  VENDORS,
  parseVersion,
  compareVersions,
  minVersionFor,
  requiredVersionFrom,
  versionStatus,
  isNpmGlobalInstall,
  planUpdate,
  loopbackHost,
  decideProxyBypass,
  readSettingsBaseUrl,
  ANTHROPIC_DIRECT_URL,
} from '../lib/vendors.mjs';
import { startVersion, startUpdate } from '../lib/turn.mjs';
import { resolveNpm } from '../lib/resolve-cli.mjs';
import { mkTmp, rmTmp } from './helpers.mjs';

const NPM_CLAUDE = 'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
const NATIVE_CLAUDE = 'C:\\Users\\u\\.local\\bin\\claude.exe';

test('A1 parseVersion / compareVersions', () => {
  assert.equal(parseVersion('2.1.341 (Claude Code)'), '2.1.341');
  assert.equal(parseVersion('codex-cli 0.40.2\n'), '0.40.2');
  assert.equal(parseVersion('garbage'), '');
  assert.equal(parseVersion(undefined), '');
  assert.equal(compareVersions('2.1.201', '2.1.280'), -1);
  assert.equal(compareVersions('2.1.280', '2.1.280'), 0);
  assert.equal(compareVersions('2.10.0', '2.9.9'), 1);
  assert.equal(compareVersions('', '2.1.280'), null);
});

test('A1 minimum table + server text wins', () => {
  for (const m of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) assert.equal(minVersionFor('claude', m), '2.1.280', m);
  assert.equal(minVersionFor('claude', 'claude-opus-5-5-20260101'), '2.1.280');
  assert.equal(minVersionFor('claude', 'claude-opus-4'), '');
  assert.equal(minVersionFor('codex', 'claude-opus-5-5'), '');
  assert.equal(requiredVersionFrom('does not support this model; version 2.1.300 or newer is required.'), '2.1.300');
  assert.equal(requiredVersionFrom('nothing'), '');
  let s = versionStatus('claude', 'claude-opus-5-5', '2.1.201 (Claude Code)');
  assert.deepEqual(s, { version: '2.1.201', minVersion: '2.1.280', outdated: true });
  s = versionStatus('claude', 'claude-opus-5-5', '2.1.341 (Claude Code)');
  assert.equal(s.outdated, false);
  s = versionStatus('claude', 'claude-opus-5-5', '2.1.341', 'version 2.1.400 or newer is required');
  assert.deepEqual(s, { version: '2.1.341', minVersion: '2.1.400', outdated: true });
  assert.equal(versionStatus('claude', 'unknown-model', '1.0.0').outdated, false); // unknown minimum: never claim outdated
  assert.equal(versionStatus('claude', 'claude-opus-5-5', '').outdated, false);
});

test('A2 update plan: npm-global vs native, codex, agy', () => {
  assert.equal(isNpmGlobalInstall(VENDORS.claude, NPM_CLAUDE), true);
  assert.equal(isNpmGlobalInstall(VENDORS.claude, '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js'), true);
  assert.equal(isNpmGlobalInstall(VENDORS.claude, NATIVE_CLAUDE), false);
  let p = planUpdate(VENDORS.claude, { path: NPM_CLAUDE });
  assert.deepEqual(p, { kind: 'npm', args: ['install', '-g', '@anthropic-ai/claude-code@latest'], display: 'npm install -g @anthropic-ai/claude-code@latest' });
  p = planUpdate(VENDORS.claude, { path: NATIVE_CLAUDE });
  assert.equal(p.kind, 'cli');
  assert.deepEqual(p.args, ['update']);
  p = planUpdate(VENDORS.codex, { path: 'C:\\x\\codex.cmd' });
  assert.deepEqual(p.args, ['install', '-g', '@openai/codex@latest']);
  assert.equal(p.kind, 'npm');
  p = planUpdate(VENDORS.agy, { path: 'C:\\x\\agy.exe' });
  assert.deepEqual([p.kind, p.args], ['cli', ['update']]);
});

test('B1 loopbackHost', () => {
  assert.equal(loopbackHost('http://127.0.0.1:47821'), '127.0.0.1:47821');
  assert.equal(loopbackHost('http://localhost:8080/v1'), 'localhost:8080');
  assert.equal(loopbackHost('http://[::1]:9'), '[::1]:9');
  assert.equal(loopbackHost('https://api.anthropic.com'), '');
  assert.equal(loopbackHost('https://gateway.corp.example/anthropic'), '');
  assert.equal(loopbackHost('http://127.0.0.1.evil.com'), '');
  assert.equal(loopbackHost('not a url'), '');
  assert.equal(loopbackHost(''), '');
});

test('B1 decideProxyBypass: loopback / remote / off / none; settings.json read-only', () => {
  const rd = (v) => () => v;
  assert.deepEqual(decideProxyBypass({ env: {}, readBaseUrl: rd('http://127.0.0.1:47821') }), { apply: true, host: '127.0.0.1:47821', reason: 'loopback' });
  assert.equal(decideProxyBypass({ env: {}, enabled: false, readBaseUrl: rd('http://127.0.0.1:47821') }).apply, false);
  assert.equal(decideProxyBypass({ env: {}, enabled: false, readBaseUrl: rd('http://127.0.0.1:47821') }).reason, 'off');
  assert.deepEqual(decideProxyBypass({ env: {}, readBaseUrl: rd('https://gw.corp.example') }), { apply: false, host: '', reason: 'remote' });
  assert.equal(decideProxyBypass({ env: {}, readBaseUrl: rd('') }).reason, 'none');
  // process env is the fallback when settings.json has nothing
  assert.equal(decideProxyBypass({ env: { ANTHROPIC_BASE_URL: 'http://localhost:1' }, readBaseUrl: rd('') }).apply, true);
  // real file read from a temp home; only the one key is returned, file untouched
  const home = mkTmp('home');
  try {
    fs.mkdirSync(path.join(home, '.claude'));
    const f = path.join(home, '.claude', 'settings.json');
    const body = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:5', SECRET_TOKEN: 'sk-should-not-leak' }, permissions: { allow: ['x'] } });
    fs.writeFileSync(f, body);
    assert.equal(readSettingsBaseUrl(home), 'http://127.0.0.1:5');
    assert.equal(fs.readFileSync(f, 'utf8'), body);
    const d = decideProxyBypass({ env: {}, home });
    assert.equal(JSON.stringify(d).includes('sk-should-not-leak'), false);
    assert.equal(readSettingsBaseUrl(path.join(home, 'nope')), '');
  } finally {
    rmTmp(home);
  }
});

test('B1 claude buildCommand adds --settings only when bypass applies', () => {
  const turnDir = mkTmp('cmd');
  try {
    const base = { turnDir, systemPrompt: 's', prompt: 'p', hasTools: false, toolNames: [], model: 'claude-opus-5-5', effort: '', nodePath: process.execPath, helperPath: 'h', env: {} };
    const off = VENDORS.claude.buildCommand({ ...base, proxyBypass: { apply: false } });
    assert.equal(off.args.includes('--settings'), false);
    assert.equal('bypass-settings.json' in off.files, false);
    const on = VENDORS.claude.buildCommand({ ...base, proxyBypass: { apply: true, host: '127.0.0.1:1' } });
    const i = on.args.indexOf('--settings');
    assert.ok(i >= 0);
    assert.equal(on.args[i + 1], path.join(turnDir, 'bypass-settings.json'));
    assert.deepEqual(JSON.parse(on.files['bypass-settings.json']), { env: { ANTHROPIC_BASE_URL: ANTHROPIC_DIRECT_URL } });
  } finally {
    rmTmp(turnDir);
  }
});

test('A1 startVersion: outdated claude + proxy note (mocked)', async () => {
  const sent = [];
  const t = startVersion(
    { vendor: 'claude', model: 'claude-opus-5-5' },
    {
      send: (m) => sent.push(m),
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:47821' },
      home: path.join(mkTmp('nohome'), 'x'),
      resolveCli: () => ({ command: NPM_CLAUDE, prefixArgs: [], path: NPM_CLAUDE }),
      getVersion: async () => '2.1.201 (Claude Code)',
    },
  );
  await t.promise;
  assert.equal(sent.length, 1);
  const r = sent[0];
  assert.equal(r.type, 'versionResult');
  assert.equal(r.ok, true);
  assert.equal(r.version, '2.1.201');
  assert.equal(r.minVersion, '2.1.280');
  assert.equal(r.outdated, true);
  assert.equal(r.updateCommand, 'npm install -g @anthropic-ai/claude-code@latest');
  assert.equal(r.proxyBypassed, '127.0.0.1:47821');
});

test('A1 startVersion: missing CLI / bad vendor', async () => {
  const sent = [];
  await startVersion({ vendor: 'claude' }, { send: (m) => sent.push(m), resolveCli: () => null }).promise;
  assert.equal(sent[0].code, 'CLI_MISSING');
  assert.equal(sent[0].ok, false);
  await startVersion({ vendor: 'nope' }, { send: (m) => sent.push(m) }).promise;
  assert.equal(sent[1].code, 'BAD_REQUEST');
});

function fakeSpawn(script) {
  const calls = [];
  const fn = (command, args, opts) => {
    calls.push({ command, args, opts });
    const child = new EventEmitter();
    child.stdout = Readable.from([]);
    child.stderr = Readable.from([]);
    child.stdout.setEncoding = () => {};
    child.stderr.setEncoding = () => {};
    child.pid = 0;
    setImmediate(() => script(child));
    return child;
  };
  fn.calls = calls;
  return fn;
}

test('A2 startUpdate: npm install ok, version before/after, fixed args, no shell', async () => {
  const sent = [];
  let ver = '2.1.201 (Claude Code)';
  const spawn = fakeSpawn((c) => {
    c.stdout.emit('data', 'added 1 package\n');
    ver = '2.1.341 (Claude Code)';
    c.emit('close', 0, null);
  });
  const u = startUpdate(
    { vendor: 'claude', command: 'calc.exe && evil', args: ['x'] }, // extra fields must be ignored
    {
      send: (m) => sent.push(m),
      env: {},
      spawn,
      resolveCli: () => ({ command: NPM_CLAUDE, prefixArgs: [], path: NPM_CLAUDE }),
      resolveNpm: () => ({ command: 'node', prefixArgs: ['npm-cli.js'], path: 'npm-cli.js' }),
      getVersion: async () => ver,
    },
  );
  await u.promise;
  assert.equal(spawn.calls.length, 1);
  assert.equal(spawn.calls[0].command, 'node');
  assert.deepEqual(spawn.calls[0].args, ['npm-cli.js', 'install', '-g', '@anthropic-ai/claude-code@latest']);
  assert.equal(spawn.calls[0].opts.shell, false);
  const fin = sent.at(-1);
  assert.equal(fin.type, 'updateResult');
  assert.equal(fin.ok, true);
  assert.equal(fin.oldVersion, '2.1.201');
  assert.equal(fin.newVersion, '2.1.341');
  assert.equal(fin.unchanged, false);
  assert.ok(sent.some((m) => m.type === 'updateProgress' && m.line === 'added 1 package'));
});

test('A2 startUpdate: native claude runs `claude update`; failure gives manual command', async () => {
  const sent = [];
  const spawn = fakeSpawn((c) => c.emit('close', 1, null));
  await startUpdate(
    { vendor: 'claude' },
    { send: (m) => sent.push(m), env: {}, spawn, resolveCli: () => ({ command: NATIVE_CLAUDE, prefixArgs: [], path: NATIVE_CLAUDE }), getVersion: async () => '2.1.201' },
  ).promise;
  assert.deepEqual(spawn.calls[0].args, ['update']);
  assert.equal(spawn.calls[0].command, NATIVE_CLAUDE);
  const fin = sent.at(-1);
  assert.equal(fin.ok, false);
  assert.equal(fin.code, 'UPDATE_FAILED');
  assert.ok(fin.error.includes('claude update'));
});

test('A2 startUpdate: npm missing -> NPM_MISSING with manual command; no spawn', async () => {
  const sent = [];
  const spawn = fakeSpawn(() => {});
  await startUpdate(
    { vendor: 'codex' },
    { send: (m) => sent.push(m), env: {}, spawn, resolveCli: () => ({ command: 'codex', prefixArgs: [], path: 'codex' }), resolveNpm: () => null, getVersion: async () => '0.40.0' },
  ).promise;
  assert.equal(spawn.calls.length, 0);
  assert.equal(sent.at(-1).code, 'NPM_MISSING');
  assert.ok(sent.at(-1).error.includes('npm install -g @openai/codex@latest'));
});

test('A2 startUpdate: timeout and unknown vendor', async () => {
  const sent = [];
  const spawn = fakeSpawn(() => {}); // never closes
  await startUpdate(
    { vendor: 'agy' },
    { send: (m) => sent.push(m), env: {}, spawn, updateTimeoutMs: 30, resolveCli: () => ({ command: 'agy', prefixArgs: [], path: 'agy' }), getVersion: async () => '1.0.0' },
  ).promise;
  assert.equal(sent.at(-1).code, 'TIMEOUT');
  assert.deepEqual(spawn.calls[0].args, ['update']);
  await startUpdate({ vendor: 'zzz' }, { send: (m) => sent.push(m) }).promise;
  assert.equal(sent.at(-1).code, 'BAD_REQUEST');
});

test('A2 resolveNpm: finds npm-cli.js next to npm.cmd (win32), null when absent', () => {
  const dir = mkTmp('npm');
  try {
    assert.equal(resolveNpm({ env: { PATH: dir }, home: dir, nodePath: path.join(dir, 'node.exe'), platform: 'win32' }), null);
    fs.writeFileSync(path.join(dir, 'npm.cmd'), '');
    fs.mkdirSync(path.join(dir, 'node_modules', 'npm', 'bin'), { recursive: true });
    const cliJs = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    fs.writeFileSync(cliJs, '');
    const r = resolveNpm({ env: { PATH: dir }, home: dir, nodePath: path.join(dir, 'node.exe'), platform: 'win32' });
    assert.deepEqual(r, { command: path.join(dir, 'node.exe'), prefixArgs: [cliJs], path: cliJs });
  } finally {
    rmTmp(dir);
  }
});
