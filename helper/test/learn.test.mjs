// Self-learning data folder (A8, S1): append/read round trip under a temp LOCALAPPDATA, name whitelist, no path escape.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { handleLearn, learnRoot, LEARN_FILES, READ_CHUNK_BYTES } from '../lib/learn-store.mjs';
import { startHelper, startMsg, rmTmp, mkTmp, alive, ROOT } from './helpers.mjs';

const mkEnv = () => {
  const tmp = mkTmp('learn');
  return { tmp, env: { LOCALAPPDATA: tmp, CHARTPILOT_LEARN_NO_OPEN: '1' } };
};

test('S1 root is %LOCALAPPDATA%\\ChartPilot\\learning and files are whitelisted', () => {
  const { tmp, env } = mkEnv();
  try {
    assert.equal(learnRoot(env), path.join(tmp, 'ChartPilot', 'learning'));
    assert.deepEqual(Object.keys(LEARN_FILES).sort(), ['forecasts.jsonl', 'lessons.json', 'outcomes.jsonl']);
    // relative LOCALAPPDATA is ignored (falls back to the home folder, never the cwd)
    assert.ok(path.isAbsolute(learnRoot({ LOCALAPPDATA: 'relative\\dir' })));
  } finally {
    rmTmp(tmp);
  }
});

test('A8 append/read round trip, last-line order, chunked read', () => {
  const { tmp, env } = mkEnv();
  try {
    const r1 = handleLearn({ op: 'append', file: 'forecasts.jsonl', lines: [{ id: 'a', t: '中文' }, { id: 'b' }] }, { env });
    assert.equal(r1.ok, true);
    assert.equal(r1.appended, 2);
    handleLearn({ op: 'append', file: 'forecasts.jsonl', lines: [{ id: 'c' }] }, { env });
    const rd = handleLearn({ op: 'read', file: 'forecasts.jsonl' }, { env });
    assert.equal(rd.ok, true);
    assert.equal(rd.eof, true);
    assert.deepEqual(rd.text.trim().split('\n').map((l) => JSON.parse(l).id), ['a', 'b', 'c']);
    assert.equal(JSON.parse(rd.text.split('\n')[0]).t, '中文');
    // file really is under the fixed root
    assert.ok(fs.existsSync(path.join(tmp, 'ChartPilot', 'learning', 'forecasts.jsonl')));
    // missing file reads as empty
    assert.deepEqual(handleLearn({ op: 'read', file: 'outcomes.jsonl' }, { env }), { ok: true, text: '', next: 0, eof: true, size: 0 });

    // chunked read: many lines, every chunk ends on a line boundary, concatenation equals the file
    const big = 'x'.repeat(10_000);
    for (let i = 0; i < 5; i++) {
      handleLearn({ op: 'append', file: 'outcomes.jsonl', lines: Array.from({ length: 20 }, (_, k) => ({ i: i * 20 + k, big })) }, { env });
    }
    let off = 0;
    let all = '';
    let chunks = 0;
    for (;;) {
      const r = handleLearn({ op: 'read', file: 'outcomes.jsonl', offset: off }, { env });
      assert.equal(r.ok, true);
      assert.ok(Buffer.byteLength(r.text) <= READ_CHUNK_BYTES);
      assert.ok(r.text === '' || r.text.endsWith('\n'));
      all += r.text;
      chunks++;
      if (r.eof) break;
      off = r.next;
    }
    assert.ok(chunks >= 4);
    assert.equal(all.trim().split('\n').length, 100);
    assert.equal(all, fs.readFileSync(path.join(tmp, 'ChartPilot', 'learning', 'outcomes.jsonl'), 'utf8'));
  } finally {
    rmTmp(tmp);
  }
});

test('S1/A8 path traversal and non-whitelisted names are rejected; nothing is written outside the root', () => {
  const { tmp, env } = mkEnv();
  try {
    const bad = ['..\\evil.jsonl', '../evil.jsonl', 'C:\\evil.jsonl', 'sub/forecasts.jsonl', 'forecasts.jsonl\0.txt', 'forecasts.jsonl ', 'FORECASTS.JSONL', '__proto__', 'constructor', '', null, 5, {}];
    for (const file of bad) {
      for (const op of ['append', 'read', 'write']) {
        const r = handleLearn({ op, file, lines: [{ a: 1 }], text: '{}' }, { env });
        assert.equal(r.ok, false, `${op} ${JSON.stringify(file)}`);
        assert.equal(r.code, 'BAD_NAME');
      }
    }
    // append is not allowed on lessons.json, invalid JSON is not allowed there either
    assert.equal(handleLearn({ op: 'append', file: 'lessons.json', lines: [{}] }, { env }).code, 'BAD_NAME');
    assert.equal(handleLearn({ op: 'write', file: 'lessons.json', text: 'not json' }, { env }).code, 'BAD_REQUEST');
    assert.equal(handleLearn({ op: 'bogus' }, { env }).code, 'BAD_REQUEST');
    assert.equal(handleLearn({ op: 'append', file: 'forecasts.jsonl', lines: [] }, { env }).code, 'BAD_REQUEST');
    assert.equal(handleLearn({ op: 'append', file: 'forecasts.jsonl', lines: [{ s: 'y'.repeat(30_000) }] }, { env }).code, 'TOO_BIG');
    // the whole temp tree contains only ChartPilot\learning
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [path.join(d, e.name), ...walk(path.join(d, e.name))] : [path.join(d, e.name)]));
    for (const p of walk(tmp)) assert.ok(p.startsWith(path.join(tmp, 'ChartPilot')), p);
    assert.equal(fs.existsSync(path.join(tmp, '..', 'evil.jsonl')), false);
  } finally {
    rmTmp(tmp);
  }
});

test('write is atomic replace (lessons.json) and status/open report the fixed root', () => {
  const { tmp, env } = mkEnv();
  try {
    assert.equal(handleLearn({ op: 'write', file: 'lessons.json', text: '[{"id":"l1"}]' }, { env }).ok, true);
    assert.equal(handleLearn({ op: 'write', file: 'lessons.json', text: '[]' }, { env }).ok, true);
    assert.equal(handleLearn({ op: 'read', file: 'lessons.json' }, { env }).text, '[]');
    assert.equal(fs.existsSync(path.join(tmp, 'ChartPilot', 'learning', 'lessons.json.tmp')), false);
    const st = handleLearn({ op: 'status' }, { env });
    assert.equal(st.ok, true);
    assert.equal(st.root, path.join(tmp, 'ChartPilot', 'learning'));
    assert.equal(st.files['lessons.json'], 2);
    assert.equal(st.files['forecasts.jsonl'], null);
    const op = handleLearn({ op: 'open' }, { env });
    assert.deepEqual(op, { ok: true, root: st.root, opened: false });
  } finally {
    rmTmp(tmp);
  }
});

test('S1 a link standing in for the learning folder or a file is refused', { skip: process.platform !== 'win32' }, () => {
  const { tmp, env } = mkEnv();
  try {
    const root = path.join(tmp, 'ChartPilot', 'learning');
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.mkdirSync(path.dirname(root), { recursive: true });
    try {
      fs.symlinkSync(elsewhere, root, 'junction');
    } catch {
      return; // cannot create a junction here: nothing to test
    }
    const r = handleLearn({ op: 'append', file: 'forecasts.jsonl', lines: [{ a: 1 }] }, { env });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'UNSAFE_PATH');
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  } finally {
    rmTmp(tmp);
  }
});

test('A8 over the real helper process, also while a turn is active', async () => {
  const { tmp, env } = mkEnv();
  const h = startHelper({ scenario: 'hang', env: { LOCALAPPDATA: env.LOCALAPPDATA, CHARTPILOT_LEARN_NO_OPEN: '1' } });
  try {
    h.send({ type: 'learn', reqId: 'r0', op: 'append', file: 'forecasts.jsonl', lines: [{ id: 'f1' }] });
    const r0 = await h.waitFor((m) => m.type === 'learnResult' && m.reqId === 'r0');
    assert.equal(r0.ok, true);
    // start a turn that hangs, then talk to the learning store while it runs
    h.send(startMsg('claude'));
    await h.waitFor((m) => m.type === 'ready');
    h.send({ type: 'learn', reqId: 'r1', op: 'append', file: 'forecasts.jsonl', lines: [{ id: 'f2' }] });
    h.send({ type: 'learn', reqId: 'r2', op: 'read', file: 'forecasts.jsonl' });
    h.send({ type: 'learn', reqId: 'r3', op: 'read', file: '..\\..\\x.jsonl' });
    const r2 = await h.waitFor((m) => m.type === 'learnResult' && m.reqId === 'r2');
    assert.deepEqual(r2.text.trim().split('\n').map((l) => JSON.parse(l).id), ['f1', 'f2']);
    const r3 = await h.waitFor((m) => m.type === 'learnResult' && m.reqId === 'r3');
    assert.equal(r3.ok, false);
    assert.equal(r3.code, 'BAD_NAME');
    assert.equal(h.messages.some((m) => m.type === 'error'), false, 'a learn message must not end or break the turn');
    await h.close();
  } finally {
    for (const e of h.log()) for (const p of [e.pid, e.mcpPid]) if (p && alive(p)) process.kill(p);
    rmTmp(h.tmp);
    rmTmp(tmp);
  }
});

test('S1 learn-store has no shell, network or path-from-message code', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'learn-store.mjs'), 'utf8');
  assert.equal(/shell\s*:\s*true/.test(src), false);
  assert.equal(/node:(http|https|net|dgram|http2|tls)|\bfetch\(/.test(src), false);
  assert.equal(/\bexec(Sync)?\(/.test(src), false);
  assert.equal(/m\.(path|dir|folder)\b/.test(src), false);
});
