// E7: multi-image messages (up to 20). Run: node --test tests/ext/multi-image.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeChrome } from './fake-native.mjs';

installFakeChrome();
const L = await import('../../src/lib/llm.js');
const B = await import('../../src/lib/cli-bridge.js');
const M = await import('../../src/lib/msg-images.js');

const img = (n) => `data:image/png;base64,${Buffer.from(`img${n}`).toString('base64')}`;
const imgs = (from, count) => Array.from({ length: count }, (_, i) => img(from + i));

test('E1 msgImages: images array, legacy image field, empty', () => {
  assert.deepEqual(M.msgImages({ role: 'user', images: [img(1), img(2)] }), [img(1), img(2)]);
  assert.deepEqual(M.msgImages({ role: 'user', image: img(9) }), [img(9)]);
  assert.deepEqual(M.msgImages({ role: 'user', text: 'x' }), []);
  assert.deepEqual(M.msgImages(null), []);
  assert.equal(M.MAX_IMAGES_PER_MESSAGE, 20);
});

test('E4 OpenAI: 3 images -> 3 image_url parts', () => {
  const out = L.toOpenAiMessages('sys', [{ role: 'user', text: 'look', images: imgs(1, 3) }]);
  const user = out.find((m) => m.role === 'user');
  assert.equal(user.content.filter((p) => p.type === 'image_url').length, 3);
  assert.equal(user.content[0].text, 'look');
});

test('E4 Anthropic: 3 images -> 3 image blocks', () => {
  const out = L.toAnthropicMessages([{ role: 'user', text: 'look', images: imgs(1, 3) }]);
  const blocks = out[0].content;
  assert.equal(blocks.filter((b) => b.type === 'image').length, 3);
  assert.equal(blocks.find((b) => b.type === 'image').source.media_type, 'image/png');
});

test('E4 Gemini: 3 images -> 3 inlineData parts', () => {
  const out = L.toGeminiContents([{ role: 'user', text: 'look', images: imgs(1, 3) }]);
  assert.equal(out[0].parts.filter((p) => p.inlineData).length, 3);
});

test('E4 legacy single image still sent by every provider', () => {
  const h = [{ role: 'user', text: 'old', image: img(1) }];
  assert.equal(L.toOpenAiMessages('s', h).find((m) => m.role === 'user').content.filter((p) => p.type === 'image_url').length, 1);
  assert.equal(L.toAnthropicMessages(h)[0].content.filter((b) => b.type === 'image').length, 1);
  assert.equal(L.toGeminiContents(h)[0].parts.filter((p) => p.inlineData).length, 1);
});

test('E4 budget: 25 images across history -> exactly 20 sent, oldest become [image] with text kept', () => {
  const history = [
    { role: 'user', text: 'first', images: imgs(1, 10) },
    { role: 'assistant', text: 'ok' },
    { role: 'user', text: 'second', images: imgs(11, 10) },
    { role: 'assistant', text: 'ok2' },
    { role: 'user', text: 'third', images: imgs(21, 5) },
  ];
  const count = (parts) => parts.filter((p) => p.type === 'image_url').length;
  const oa = L.toOpenAiMessages('s', history).filter((m) => m.role === 'user');
  const total = oa.reduce((n, m) => n + (Array.isArray(m.content) ? count(m.content) : 0), 0);
  assert.equal(total, 20);
  // newest (5) and second (10) kept whole; first keeps its 5 newest-by-position slots
  const textOf = (m) => (Array.isArray(m.content) ? m.content[0].text : m.content);
  assert.match(textOf(oa[0]), /^first/);
  assert.match(textOf(oa[0]), /\[image\]/);
  assert.equal(textOf(oa[2]), 'third');

  const an = L.toAnthropicMessages(history);
  assert.equal(an.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'image').length, 20);
  const ge = L.toGeminiContents(history);
  assert.equal(ge.flatMap((c) => c.parts).filter((p) => p.inlineData).length, 20);

  // input history is not mutated
  assert.equal(history[0].images.length, 10);
  assert.equal(history[0].text, 'first');
});

test('E4 applyImageBudget: no overflow returns same objects', () => {
  const h = [{ role: 'user', text: 'a', images: imgs(1, 2) }];
  assert.equal(M.applyImageBudget(h)[0], h[0]);
});

test('E5 buildCliPrompt: last user message with 3 images -> 3 images; older images are [image] each', () => {
  const r = B.buildCliPrompt([
    { role: 'user', text: 'old', images: imgs(1, 2) },
    { role: 'assistant', text: 'seen' },
    { role: 'user', text: 'new', images: imgs(10, 3) },
  ]);
  assert.equal(r.images.length, 3);
  assert.deepEqual(r.images[0], { mediaType: 'image/png', base64: Buffer.from('img10').toString('base64') });
  assert.equal(r.prompt, '<history>\n[user] old [image] [image]\n[assistant] seen\n</history>\n\nnew');
});

test('E5 buildCliPrompt: image-only last message and legacy image field', () => {
  const r = B.buildCliPrompt([{ role: 'user', text: '', images: imgs(1, 2) }]);
  assert.equal(r.images.length, 2);
  const legacy = B.buildCliPrompt([{ role: 'user', text: 'solo', image: img(5) }]);
  assert.equal(legacy.images.length, 1);
});
