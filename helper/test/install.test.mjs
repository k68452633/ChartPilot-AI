// A11: install.ps1 -DryRun (never touches the registry or writes files).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './helpers.mjs';

const skip = process.platform !== 'win32';
const GOOD = 'abcdefghijklmnopabcdefghijklmnop';
const KEY = 'HKCU:\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.chartpilot.helper';

function ps(script, args) {
  return spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, script), ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
}
function keyExists() {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', `Test-Path '${KEY}'`], { encoding: 'utf8', windowsHide: true });
  return r.stdout.trim() === 'True';
}
const generated = () => ['com.chartpilot.helper.json', 'chartpilot-helper.cmd'].filter((f) => fs.existsSync(path.join(ROOT, f)));

test('A11 install.ps1 -DryRun with a bad extension ID fails (exit 1, message, nothing written)', { skip }, () => {
  const before = { reg: keyExists(), files: generated() };
  for (const bad of ['BADID', 'abcdefghijklmnopabcdefghijklmnoz', 'ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP', GOOD + 'a']) {
    const r = ps('install.ps1', ['-ExtensionId', bad, '-DryRun']);
    assert.equal(r.status, 1, `${bad}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout + r.stderr, /Invalid extension ID/);
  }
  assert.deepEqual({ reg: keyExists(), files: generated() }, before);
});

test('A11 install.ps1 -DryRun with a good ID prints the plan only', { skip }, () => {
  const before = { reg: keyExists(), files: generated() };
  const r = ps('install.ps1', ['-ExtensionId', GOOD, '-DryRun']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\[DryRun\]/);
  assert.match(r.stdout, /would set\s+: HKCU:\\Software\\Google\\Chrome\\NativeMessagingHosts\\com\.chartpilot\.helper/);
  const json = r.stdout.slice(r.stdout.indexOf('{'), r.stdout.lastIndexOf('}') + 1);
  const m = JSON.parse(json);
  assert.equal(m.name, 'com.chartpilot.helper');
  assert.equal(m.type, 'stdio');
  assert.deepEqual(m.allowed_origins, [`chrome-extension://${GOOD}/`]);
  assert.equal(m.path, path.join(ROOT, 'chartpilot-helper.cmd'));
  assert.match(r.stdout, /@".*node\.exe" "%~dp0helper\.mjs" %\*/);
  assert.equal('key' in m, false, 'no "key" in the manifest');
  assert.deepEqual({ reg: keyExists(), files: generated() }, before, 'dry run changed nothing');
});

test('A11 uninstall.ps1 -DryRun changes nothing', { skip }, () => {
  const before = { reg: keyExists(), files: generated() };
  const r = ps('uninstall.ps1', ['-DryRun']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual({ reg: keyExists(), files: generated() }, before);
});
