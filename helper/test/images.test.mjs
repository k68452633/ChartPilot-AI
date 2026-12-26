// Up to 20 images per turn: validateStart limits, per-image files, claude stream-json stdin, codex -i per image.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { VENDORS } from '../lib/vendors.mjs';
import { validateStart, MAX_IMAGES, MAX_IMAGES_BASE64_BYTES } from '../lib/turn.mjs';
import { startHelper, startMsg, rmTmp } from './helpers.mjs';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const many = (n) => Array.from({ length: n }, () => ({ mediaType: 'image/png', base64: PNG }));

test('H1 validateStart: 0..20 images ok, 21 rejected, each image still checked, total size capped', () => {
  assert.equal(MAX_IMAGES, 20);
  assert.equal(validateStart(startMsg('claude', { images: [] })).ok, true);
  assert.equal(validateStart(startMsg('claude', { images: many(1) })).ok, true);
  const v20 = validateStart(startMsg('claude', { images: many(20) }));
  assert.equal(v20.ok, true);
  assert.equal(v20.req.images.length, 20);
  const v21 = validateStart(startMsg('claude', { images: many(21) }));
  assert.equal(v21.ok, false);
  assert.match(v21.message, /at most 20 images/);
  assert.equal(validateStart(startMsg('claude', { images: [{ mediaType: 'image/bmp', base64: PNG }] })).ok, false);
  assert.equal(validateStart(startMsg('claude', { images: [{ mediaType: 'image/png', base64: 5 }] })).ok, false);
  assert.equal(validateStart(startMsg('claude', { images: [null] })).ok, false);
  const big = 'A'.repeat(MAX_IMAGES_BASE64_BYTES / 2 + 1);
  const tooBig = validateStart(startMsg('claude', { images: [1, 2].map(() => ({ mediaType: 'image/png', base64: big })) }));
  assert.equal(tooBig.ok, false);
  assert.match(tooBig.message, /too large/);
});

const imgs = (n) => Array.from({ length: n }, (_, i) => ({ path: `C:\\t\\img${i}.png`, mediaType: 'image/png', base64: PNG }));
const claudeCmd = (over = {}) =>
  VENDORS.claude.buildCommand({
    turnDir: 'C:\\t', systemPrompt: 'SYS', prompt: 'look at these', hasTools: false, toolNames: [],
    model: '', effort: '', images: [], nodePath: 'C:\\node.exe', helperPath: 'C:\\h\\helper.mjs', env: {}, ...over,
  });

test('H3 claude buildCommand: 2 images -> --input-format stream-json and one JSON user line (1 text + 2 image blocks)', () => {
  const c = claudeCmd({ images: imgs(2) });
  const i = c.args.indexOf('--input-format');
  assert.ok(i >= 0 && c.args[i + 1] === 'stream-json');
  assert.equal(c.imageDropped, false);
  assert.ok(c.stdin.endsWith('\n') && c.stdin.trim().split('\n').length === 1, 'exactly one line');
  const m = JSON.parse(c.stdin);
  assert.equal(m.type, 'user');
  assert.equal(m.message.role, 'user');
  assert.deepEqual(m.message.content[0], { type: 'text', text: 'look at these' });
  assert.equal(m.message.content.length, 3);
  for (const b of m.message.content.slice(1)) {
    assert.deepEqual(b, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } });
  }
});

test('H3 claude buildCommand: no images -> plain prompt on stdin, no --input-format', () => {
  const c = claudeCmd();
  assert.equal(c.stdin, 'look at these');
  assert.ok(!c.args.includes('--input-format'));
  assert.equal(c.imageDropped, false);
});

test('H4 codex buildCommand: one -i per image, imageDropped false; none -> no -i', () => {
  const o = {
    turnDir: 'C:\\t', systemPrompt: 'SYS', prompt: 'p', hasTools: false, toolNames: [], model: '', effort: '',
    nodePath: 'C:\\node.exe', helperPath: 'C:\\h\\helper.mjs', env: {},
  };
  const c = VENDORS.codex.buildCommand({ ...o, images: imgs(2) });
  const at = c.args.map((a, i) => (a === '-i' ? c.args[i + 1] : null)).filter(Boolean);
  assert.deepEqual(at, ['C:\\t\\img0.png', 'C:\\t\\img1.png']);
  assert.equal(c.args.filter((a) => a === '-i').length, 2);
  assert.equal(c.imageDropped, false);
  assert.ok(!VENDORS.codex.buildCommand({ ...o, images: [] }).args.includes('-i'));
});

test('H5 agy buildCommand: images are still dropped', () => {
  const c = VENDORS.agy.buildCommand({
    turnDir: 'C:\\t', systemPrompt: 'SYS', prompt: 'p', hasTools: false, toolNames: [], model: '', effort: '',
    images: imgs(3), nodePath: 'C:\\node.exe', helperPath: 'C:\\h\\helper.mjs', env: {},
  });
  assert.equal(c.imageDropped, true);
  assert.ok(!c.args.includes('-i'));
});

test('H2 whole turn: 20 images -> img0..img19 in the turn dir; claude mock got 20 image blocks; codex mock got 20 -i', async () => {
  for (const vendor of ['claude', 'codex']) {
    const h = startHelper({ scenario: 'tools' });
    const msg = startMsg(vendor, { images: many(20) });
    try {
      h.send(msg);
      const terminal = await h.terminal();
      assert.equal(terminal.type, 'done', JSON.stringify(terminal));
      assert.equal(terminal.imageDropped, false);
      const dir = path.join(h.tmp, 'chartpilot', msg.turnId);
      for (let i = 0; i < 20; i++) assert.ok(fs.existsSync(path.join(dir, `img${i}.png`)), `img${i}.png`);
      assert.ok(!fs.existsSync(path.join(dir, 'img20.png')));
      const start = h.log().find((e) => e.event === 'start');
      assert.deepEqual(start.problems, []);
      if (vendor === 'claude') assert.equal(start.imageBlocks, 20);
      else assert.equal(start.images.length, 20);
    } finally {
      await h.close();
      rmTmp(h.tmp);
    }
  }
});

test('H1 whole turn: 21 images -> BAD_REQUEST error, nothing spawned', async () => {
  const h = startHelper({ scenario: 'text' });
  try {
    h.send(startMsg('claude', { images: many(21) }));
    const terminal = await h.terminal();
    assert.equal(terminal.type, 'error');
    assert.equal(terminal.code, 'BAD_REQUEST');
    assert.match(String(terminal.message), /at most 20/);
  } finally {
    await h.close();
    rmTmp(h.tmp);
  }
});
