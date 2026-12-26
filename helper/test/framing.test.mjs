// A1: native-messaging framing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeFrame, encodeInbound, FrameDecoder, splitText, MAX_DELTA_CHARS, MAX_HOST_FRAME } from '../lib/framing.mjs';
import { startHelper, startMsg, rmTmp } from './helpers.mjs';

test('A1 round-trip incl. non-ASCII', () => {
  const obj = { type: 'textDelta', turnId: 't1', text: '繁體中文 ✓ 😀' };
  const d = new FrameDecoder();
  assert.deepEqual(d.push(encodeFrame(obj)), [obj]);
  assert.equal(d.size, 0);
});

test('A1 partial chunks (byte by byte) and several frames in one chunk', () => {
  const a = { type: 'a', n: 1 };
  const b = { type: 'b', text: 'é'.repeat(50) };
  const all = Buffer.concat([encodeFrame(a), encodeFrame(b)]);
  const d = new FrameDecoder();
  const got = [];
  for (let i = 0; i < all.length; i++) got.push(...d.push(all.subarray(i, i + 1)));
  assert.deepEqual(got, [a, b]);
  assert.deepEqual(new FrameDecoder().push(all), [a, b]);
});

test('A1 > 1 MB: text is split into <= 200,000 char pieces and every frame stays < 1,000,000 bytes', () => {
  const text = '中😀'.repeat(400_000); // 1.2M UTF-16 units, 3+ bytes each
  const parts = splitText(text);
  assert.ok(parts.length >= 6);
  assert.equal(parts.join(''), text);
  for (const p of parts) {
    assert.ok(p.length <= MAX_DELTA_CHARS);
    assert.ok(!/[\ud800-\udbff]$/.test(p), 'no split surrogate pair');
    assert.ok(encodeFrame({ type: 'textDelta', turnId: 't', text: p }).length - 4 <= MAX_HOST_FRAME);
  }
  assert.throws(() => encodeFrame({ text: 'x'.repeat(1_000_001) }), RangeError);
});

test('A1 inbound frame of several MB arrives in odd chunks', () => {
  const obj = { type: 'toolResult', result: 'x'.repeat(5_000_000) };
  const buf = encodeInbound(obj);
  const d = new FrameDecoder();
  let got = [];
  for (let i = 0; i < buf.length; i += 65_537) got.push(...d.push(buf.subarray(i, i + 65_537)));
  assert.equal(got.length, 1);
  assert.equal(got[0].result.length, 5_000_000);
});

test('A1 stdout carries frames only (whole helper run decodes cleanly, nothing left over)', async () => {
  const h = startHelper({ scenario: 'tools' });
  try {
    h.send(startMsg('claude'));
    await h.terminal();
    await h.close();
    assert.equal(h.state.frameError, null);
    assert.equal(h.decoder.size, 0);
    assert.ok(h.messages.length >= 3);
  } finally {
    rmTmp(h.tmp);
  }
});
