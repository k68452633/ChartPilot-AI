// pine_read_script paging: page-bridge.js runs in a vm sandbox with a fake Monaco editor,
// called through the real message dispatch (same harness style as tv-cloud-save.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { PINE_TOOLS } from '../../src/lib/tools.js';

const PB = readFileSync(new URL('../../src/content/page-bridge.js', import.meta.url), 'utf8');
const LIMIT = 20000; // PINE_READ_MAX_BYTES in page-bridge.js

function makeEnv(initialCode) {
  let code = initialCode;
  const editor = {
    getValue: () => code,
    setValue: (v) => { code = v; },
    getModel: () => null,
    getDomNode: () => null,
  };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    Promise, JSON, Math, Number, String, Object, Array, Map, Set, Error, Date,
    document: {
      currentScript: { dataset: {} },
      getElementById: () => null,
      // ensurePineOpen: the editor counts as already open
      querySelector: (sel) => (String(sel).includes('monaco-mouse-cursor-text') ? {} : null),
      querySelectorAll: () => [],
    },
    navigator: {}, location: { href: 'https://www.tradingview.com/chart/' },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext('var window = globalThis;', ctx);
  const win = vm.runInContext('globalThis', ctx);
  win.monaco = { editor: { getEditors: () => [editor], getModelMarkers: () => [] } };
  const listeners = [];
  const outbox = new Map();
  win.addEventListener = (type, fn) => { if (type === 'message') listeners.push(fn); };
  win.postMessage = (msg) => { if (msg && outbox.has(msg.id)) { outbox.get(msg.id)(msg); outbox.delete(msg.id); } };
  vm.runInContext(PB, ctx, { filename: 'page-bridge.js' });
  let n = 0;
  const raw = (action, payload = {}) => new Promise((resolve) => {
    const id = ++n;
    outbox.set(id, resolve);
    for (const l of listeners) l({ source: win, data: { source: 'chartpilot-content', id, action, payload } });
  });
  const run = (action, payload) => raw(action, payload).then((m) => { if (m.error) throw new Error(m.error); return m.result; });
  return { run, raw, getCode: () => code };
}

// ~60 KB script: 1500 numbered lines of ~40 chars
function bigScript(nLines = 1500, eol = '\n') {
  const lines = ['//@version=6', 'indicator("big", overlay=true)'];
  for (let i = 3; i <= nLines; i++) lines.push(`plot_${i} = ta.sma(close, ${i % 50 + 1}) // line ${i}`);
  return lines.join(eol);
}

const wire = (r) => JSON.stringify(r).length;

test('R4-1 small script: whole code, original shape, no paging fields', async () => {
  const src = '//@version=6\nindicator("x")\nplot(close)';
  const e = makeEnv(src);
  const r = await e.run('pine_read_script', {});
  assert.equal(r.code, src);
  assert.equal(r.lines, 3);
  assert.ok(r.state && typeof r.state === 'object');
  assert.equal(r.truncated, undefined);
  assert.equal(r.next_start_line, undefined);
});

test('R4-2 large script: first chunk only, under the limit, whole lines, zh-TW note', async () => {
  const src = bigScript();
  assert.ok(src.length > 55000);
  const e = makeEnv(src);
  const r = await e.run('pine_read_script', {});
  const all = src.split('\n');
  assert.equal(r.truncated, true);
  assert.equal(r.total_lines, all.length);
  assert.equal(r.lines, all.length);
  assert.equal(r.returned.start, 1);
  assert.equal(r.next_start_line, r.returned.end + 1);
  assert.equal(r.code, all.slice(0, r.returned.end).join('\n'), 'chunk is exactly whole source lines');
  assert.ok(wire(r) < LIMIT + 1500, `wire size ${wire(r)}`);
  assert.ok(JSON.stringify(r.code).length <= LIMIT);
  assert.match(r.note, /start_line=\d+/);
  assert.match(r.note, /請再呼叫 pine_read_script/);
  assert.ok(r.state);
});

test('R4-3 paging through next_start_line reassembles the exact script', async () => {
  const src = bigScript();
  const e = makeEnv(src);
  const parts = [];
  let start;
  let calls = 0;
  for (;;) {
    const r = await e.run('pine_read_script', start ? { start_line: start } : {});
    calls++;
    parts.push(r.code);
    assert.ok(JSON.stringify(r.code).length <= LIMIT);
    if (!r.truncated) { assert.equal(r.next_start_line, null); assert.equal(r.returned.end, r.total_lines); break; }
    start = r.next_start_line;
    assert.ok(calls < 20);
  }
  assert.ok(calls >= 3, `calls=${calls}`);
  assert.equal(parts.join('\n'), src);
});

test('R4-4 explicit start/end range returns exactly those lines', async () => {
  const src = bigScript();
  const all = src.split('\n');
  const e = makeEnv(src);
  const r = await e.run('pine_read_script', { start_line: 1490, end_line: 1495 });
  assert.equal(r.code, all.slice(1489, 1495).join('\n'));
  assert.deepEqual({ ...r.returned }, { start: 1490, end: 1495 });
  assert.equal(r.truncated, false);
  assert.equal(r.next_start_line, null);
  assert.equal(r.note, undefined);
  // end beyond the script is clamped; start only
  const tail = await e.run('pine_read_script', { start_line: 1499, end_line: 99999 });
  assert.equal(tail.code, all.slice(1498).join('\n'));
  assert.equal(tail.returned.end, 1500);
  // a small script with a range is also answered in paged shape
  const s = makeEnv('a\nb\nc');
  const one = await s.run('pine_read_script', { start_line: 2, end_line: 2 });
  assert.equal(one.code, 'b');
  assert.equal(one.total_lines, 3);
});

test('R4-5 out-of-range and invalid ranges give zh-TW errors', async () => {
  const e = makeEnv('a\nb\nc');
  await assert.rejects(e.run('pine_read_script', { start_line: 4 }), /start_line 4 超出範圍：腳本共 3 行/);
  await assert.rejects(e.run('pine_read_script', { start_line: 3, end_line: 2 }), /end_line 2 小於 start_line 3/);
  await assert.rejects(e.run('pine_read_script', { start_line: 'abc' }), /必須是整數/);
  // start_line below 1 is clamped to 1
  const r = await e.run('pine_read_script', { start_line: 0 });
  assert.equal(r.code, 'a\nb\nc');
  assert.equal(r.returned.start, 1);
});

test('R4-6 CRLF script: lines split on CRLF, chunks have no stray \\r, paging still reassembles', async () => {
  const src = bigScript(1500, '\r\n');
  const e = makeEnv(src);
  const parts = [];
  let r = await e.run('pine_read_script', {});
  assert.equal(r.total_lines, 1500);
  for (;;) {
    assert.ok(!r.code.includes('\r'));
    parts.push(r.code);
    if (!r.truncated) break;
    r = await e.run('pine_read_script', { start_line: r.next_start_line });
  }
  assert.equal(parts.join('\n'), src.replace(/\r\n/g, '\n'));
  // a small CRLF script fits whole: returned as-is (unchanged behavior)
  const s = makeEnv('a\r\nb');
  assert.equal((await s.run('pine_read_script', {})).code, 'a\r\nb');
});

test('R4-7 CJK-heavy lines are budgeted by UTF-8 bytes (token-safe)', async () => {
  const lines = ['//@version=6'];
  for (let i = 0; i < 2000; i++) lines.push(`// 中文註解第${i}行：這是一段很長的說明文字用來測試`);
  const src = lines.join('\n');
  const e = makeEnv(src);
  const r = await e.run('pine_read_script', {});
  assert.equal(r.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(r.code), 'utf8') <= LIMIT);
  assert.ok(r.code.length < 8000, `chars=${r.code.length}`);
});

test('R4-8 a single line longer than the limit is still returned (progress guaranteed)', async () => {
  const long = 'x'.repeat(LIMIT + 500);
  const e = makeEnv(`a\n${long}\nb`);
  const r1 = await e.run('pine_read_script', {});
  assert.equal(r1.code, 'a');
  assert.equal(r1.next_start_line, 2);
  const r2 = await e.run('pine_read_script', { start_line: 2 });
  assert.equal(r2.code, long);
  assert.equal(r2.next_start_line, 3);
});

test('R4-9 edit after paging: copied chunk text works as old_text', async () => {
  const src = bigScript();
  const e = makeEnv(src);
  const r = await e.run('pine_read_script', { start_line: 1400, end_line: 1400 });
  const res = await e.run('pine_edit_script', { old_text: r.code, new_text: 'plot_1400 = close // edited' });
  assert.equal(res.edited, true);
  assert.ok(e.getCode().includes('plot_1400 = close // edited'));
});

test('R2 tool schema: pine_read_script has optional integer start_line/end_line', () => {
  const t = PINE_TOOLS.find((x) => x.name === 'pine_read_script');
  assert.equal(t.parameters.properties.start_line.type, 'integer');
  assert.equal(t.parameters.properties.end_line.type, 'integer');
  assert.equal(t.parameters.required, undefined);
  assert.match(t.description, /next_start_line/);
});
