// fix35: side-panel proxy-bypass note (F1), reachable 「檢查版本」 button (F2), multipoint "text" schema (F3).
// Run: node --test tests/ext/fix35.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SP = readFileSync(new URL('../../src/sidepanel/sidepanel.js', import.meta.url), 'utf8');
const HTML = readFileSync(new URL('../../sidepanel.html', import.meta.url), 'utf8');
const T = await import('../../src/lib/tools.js');

// pull the real function source out of sidepanel.js (it cannot be imported: DOM at module top)
function grab(name) {
  const i = SP.indexOf(`function ${name}(`);
  assert.ok(i >= 0, `${name} missing in sidepanel.js`);
  const j = SP.indexOf('\n}\n', i);
  return SP.slice(i, j + 2);
}
const cliProxyNoteText = new Function(`${grab('cliProxyNoteText')}; return cliProxyNoteText;`)();

test('F1 note text: host string -> exact wording; falsy -> empty', () => {
  assert.equal(cliProxyNoteText('127.0.0.1:47821'), '偵測到本機代理 127.0.0.1:47821，已略過');
  assert.equal(cliProxyNoteText(''), '');
  assert.equal(cliProxyNoteText(undefined), '');
  assert.equal(cliProxyNoteText(null), '');
  assert.equal(cliProxyNoteText(false), '');
});

test('F1 applyCliVersionInfo (version-check path) feeds proxyBypassed into proxyNote', () => {
  const patches = [];
  const fn = new Function('patchCliUpdate', 'cliProxyNoteText', `${grab('applyCliVersionInfo')}; return applyCliVersionInfo;`)(
    (id, p) => patches.push([id, p]), cliProxyNoteText);
  fn('claude', { ok: true, cliVersion: '2.1.201', proxyBypassed: '127.0.0.1:47821' });
  fn('claude', { ok: true, cliVersion: '2.1.201', proxyBypassed: '' });
  assert.equal(patches[0][1].proxyNote, '偵測到本機代理 127.0.0.1:47821，已略過');
  assert.equal(patches[1][1].proxyNote, '');
  assert.ok(!/=== 'applied'/.test(SP), 'old "applied" test must be gone');
});

test('F1 test-connection success path patches proxyNote from res.proxyBypassed', () => {
  assert.match(SP, /patchCliUpdate\(resolveCliVendorId\(ep\.cliVendor\), \{[^}]*proxyNote: cliProxyNoteText\(res\.proxyBypassed\)/);
});

test('F2 「檢查版本」 button is outside the hidden-by-default #cp-cli-update block', () => {
  const start = HTML.indexOf('id="cp-cli-update"');
  const end = HTML.indexOf('id="cp-cli-update-log"');
  assert.ok(start > 0 && end > start);
  const block = HTML.slice(start, end);
  assert.ok(!block.includes('cp-cli-update-check'), 'check button must not live inside #cp-cli-update');
  assert.equal((HTML.match(/id="cp-cli-update-check"/g) || []).length, 1);
  // update button only visible when outdated/busy
  assert.match(SP, /el\.cliUpdateBtn\.hidden = !\(u\.outdated \|\| u\.busy\)/);
});

test('F3 create_multipoint_shape schema has optional string "text" (no $ref/oneOf)', () => {
  const tool = T.COPILOT_TOOLS.find((t) => t.name === 'create_multipoint_shape');
  assert.ok(tool);
  const props = tool.parameters.properties;
  assert.equal(props.text.type, 'string');
  assert.match(props.text.description, /[一-鿿]/);
  assert.ok(!tool.parameters.required.includes('text'));
  const s = JSON.stringify(tool);
  assert.ok(!/\$ref|oneOf/.test(s));
});
