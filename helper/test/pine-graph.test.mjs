import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, mkTmp, rmTmp } from './helpers.mjs';
import { analyzePine, pineToShadow } from '../lib/pine-shadow.mjs';
import { runPineGraph, startPineGraph, findCodegraph, fitReply, pineGraphRoot, projectDir } from '../lib/pine-graph.mjs';

const FAKE = path.join(ROOT, 'mock-cli', 'codegraph.mjs');

const PINE = [
  '//@version=6',
  'indicator("Graph Test")',
  '// average of the source',
  'calcAvg(float src, int len) =>',
  '    ta.sma(src, len)',
  'band(float src) =>',
  '    calcAvg(src, 5) * 2',
  'upper = band(close)',
  'plot(upper)',
  '',
].join('\r\n');

const lineCount = (s) => s.split(/\r\n|\r|\n/).length;
const find = (list, name) => list.find((x) => x.name === name);

// ---------- shadow ----------

const HARD = [
  '//@version=6',
  'library("Kw Lib")',
  'export def(float class, int len = 2) => ta.sma(class, len)',
  'method push(array<float> this, float v) =>',
  '    array.push(this, v)',
  'type Zone',
  '    float top = 0',
  'enum Side',
  '    buy = "Buy"',
  'var float[] buf = array.new<float>()',
  'if close > open',
  '    buf.push(def(close,',
  '         3))',
  's = "def(1) # push(2)"',
  '// def(9) 中文註解',
  'for i = 0 to 2',
  '\tx := def(i)',
  'switch',
  '    close > 1 => def(1)',
  '    => def(2)',
  '[a, b] = def(2)',
  'varip int count = 0',
  '@@@ ??? """',
  'while true',
  '    break',
];

test('shadow keeps line numbers, names and only real calls', () => {
  for (const eol of ['\n', '\r\n']) {
    const code = HARD.join(eol);
    const r = analyzePine(code);
    const out = r.shadow.split('\n');
    assert.equal(out.length, lineCount(code));
    assert.equal(r.title, 'Kw Lib');
    assert.equal(r.names.get('def_'), 'def');
    for (const [name, kind, start, end] of [
      ['def', 'function', 3, 3],
      ['push', 'method', 4, 5],
      ['Zone', 'type', 6, 7],
      ['Side', 'enum', 8, 9],
    ]) {
      const s = find(r.symbols, name);
      assert.deepEqual([s.kind, s.startLine, s.endLine], [kind, start, end], name);
    }
    for (const name of ['buf', 's', 'a', 'b', 'count']) assert.equal(find(r.symbols, name)?.kind, 'variable', name);
    assert.ok(out[2].startsWith('def def_('), out[2]);
    assert.doesNotMatch(r.shadow, /sma|array|中文註解.*def_\(\)/); // built-ins are not user calls
    assert.match(out[11], /push\(\)/); // buf.push -> the user method
    assert.match(out[11], /def_\(\)/);
    assert.doesNotMatch(out[13], /\(\s*\)\s*,|def_|push/); // code inside a string
    for (const i of [16, 18, 19]) assert.match(out[i], /def_\(\)/, `line ${i + 1}`);
  }
});

test('shadow never throws', () => {
  for (const code of ['', '(((', ']]] =>', 'f( =>\n  "', 'method\ntype\nenum\nexport', '=> => =>', '\u0000\ud800', 'x = """\n', null, 42]) {
    const out = pineToShadow(code);
    assert.equal(lineCount(out), lineCount(typeof code === 'string' ? code : ''), JSON.stringify(code));
  }
});

const python = ['python', 'python3'].find((p) => spawnSync(p, ['-c', 'import ast'], { windowsHide: true }).status === 0);

test('shadow parses as Python', { skip: !python && 'python not installed' }, () => {
  const samples = [HARD.join('\n'), PINE, 'f( =>\n  "\n@@\n    x\n  y = 1\nif\n\telse =>\n', 'def = 1\n  lambda = def\nclass() => None'];
  for (const code of samples) {
    const r = spawnSync(python, ['-I', '-c', 'import ast,sys; ast.parse(sys.stdin.buffer.read().decode("utf-8"))'], {
      input: pineToShadow(code),
      windowsHide: true,
    });
    assert.equal(r.status, 0, `${code}\n${r.stderr}`);
  }
});

// ---------- graph logic with the fake CLI ----------

function setup(t, extra = {}) {
  const tmp = mkTmp('pg');
  t.after(() => rmTmp(tmp));
  const logFile = path.join(tmp, 'cg.log');
  const env = { ...process.env, LOCALAPPDATA: tmp, CHARTPILOT_CODEGRAPH: FAKE, FAKE_CG_LOG: logFile, ...extra };
  const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse) : []);
  const runs = () => log().filter((e) => e.event === 'start').map((e) => e.argv[0]);
  const ask = (query = '', code = PINE, ctx = {}) => runPineGraph({ v: 1, type: 'pineGraph', reqId: 'r1', code, query }, { env, ...ctx });
  return { tmp, env, log, runs, ask };
}

test('init, cached, sync, and init again after a failed sync', async (t) => {
  const s = setup(t);
  const first = await s.ask();
  assert.equal(first.ok, true, first.reason);
  assert.deepEqual([first.type, first.reqId, first.title, first.indexed, first.totalLines], ['pineGraphResult', 'r1', 'Graph Test', 'init', 10]);
  const dir = projectDir(s.env, 'Graph Test');
  assert.equal(path.dirname(dir), pineGraphRoot(s.env));
  assert.match(path.basename(dir), /^graph-test-[0-9a-f]{12}$/);
  assert.ok(s.log().every((e) => e.noDaemon === '1'));

  const before = s.runs().length;
  assert.equal((await s.ask()).indexed, 'cached');
  assert.equal(s.runs().length, before, 'a cached overview runs nothing');

  const changed = PINE.replace('* 2', '* 3');
  assert.equal((await s.ask('', changed)).indexed, 'sync');
  s.env.FAKE_CG_FAIL = 'sync';
  const rebuilt = await s.ask('', PINE);
  assert.deepEqual([rebuilt.ok, rebuilt.indexed], [true, 'init']);
  assert.deepEqual(s.runs().filter((c) => c === 'init' || c === 'sync'), ['init', 'sync', 'sync', 'init']);
  assert.equal(fs.existsSync(path.join(dir, 'lock')), false);
});

test('overview and matches use Pine names and exact slices', async (t) => {
  const s = setup(t);
  const all = await s.ask();
  assert.deepEqual(all.symbols.map((x) => x.name), ['calcAvg', 'band', 'upper']);
  assert.deepEqual(find(all.symbols, 'calcAvg').calledBy, ['band']);
  assert.deepEqual(find(all.symbols, 'band').calls, ['calcAvg']);
  assert.deepEqual(find(all.symbols, 'band').calledBy, ['upper']);

  const hit = await s.ask('band calcavg');
  assert.deepEqual(hit.matches.map((m) => m.name), ['band', 'calcAvg']);
  assert.equal(hit.matches[0].code, 'band(float src) =>\r\n    calcAvg(src, 5) * 2');
  assert.deepEqual(hit.matches[0].calls, [{ name: 'calcAvg', line: 7 }]);
  assert.deepEqual(hit.matches[0].calledBy, [{ name: 'upper', line: 8 }]);

  assert.deepEqual((await s.ask('average')).matches.map((m) => m.name), ['calcAvg'], 'comment text');

  const none = await s.ask('zzz_nothing');
  assert.deepEqual([none.ok, none.matches.length, none.symbols.length], [true, 0, 3]);
});

test('query text is only ever a value, never an option', async (t) => {
  const s = setup(t);
  const r = await s.ask('--help -p "x; rm" & $(y) zz');
  assert.equal(r.ok, true, r.reason);
  const queries = s.log().filter((e) => e.event === 'start' && e.argv[0] === 'query');
  assert.ok(queries.length > 0);
  for (const { argv } of queries) {
    assert.equal(argv.at(-2), '--');
    assert.match(argv.at(-1), /^[\p{L}\p{N}_]+$/u);
  }
});

test('at most 4 CLI queries at once; two requests for one script do not overlap their index runs', async (t) => {
  const s = setup(t, { FAKE_CG_DELAY_MS: '150' });
  const code = ['indicator("Many")', ...Array.from({ length: 9 }, (_, i) => `f${i}() => ${i}`)].join('\n');
  const [a, b] = await Promise.all([s.ask('', code), s.ask('', code)]);
  assert.equal(a.ok && b.ok, true, a.reason + b.reason);
  assert.deepEqual([a.indexed, b.indexed].sort(), ['cached', 'init']);
  assert.deepEqual(a.symbols, b.symbols);
  let running = 0;
  let max = 0;
  for (const e of s.log()) {
    running += e.event === 'start' ? 1 : -1;
    max = Math.max(max, running);
  }
  assert.ok(max >= 2 && max <= 4, `max parallel ${max}`);
  assert.equal(s.runs().filter((c) => c === 'init').length, 1);
});

test('errors: request, size, missing CLI, failure, timeout, cancel', async (t) => {
  const s = setup(t);
  assert.equal((await s.ask('', '')).code_, 'BAD_REQUEST');
  assert.equal((await s.ask(42)).code_, 'BAD_REQUEST');
  assert.equal((await s.ask('', `x = 1\n// ${'a'.repeat(500_001)}`)).code_, 'TOO_LARGE');

  s.env.CHARTPILOT_CODEGRAPH = path.join(s.tmp, 'missing.exe');
  const missing = await s.ask();
  assert.equal(missing.code_, 'NO_CODEGRAPH');
  assert.match(missing.reason, /github\.com\/colbymchenry\/codegraph/);

  s.env.CHARTPILOT_CODEGRAPH = FAKE;
  s.env.FAKE_CG_FAIL = 'init';
  assert.equal((await s.ask()).code_, 'GRAPH_ERROR');

  delete s.env.FAKE_CG_FAIL;
  s.env.FAKE_CG_DELAY_MS = '5000';
  const slow = await s.ask('', PINE, { timeoutMs: 400 });
  assert.equal(slow.code_, 'TIMEOUT');
  assert.ok(slow.ms < 3000, `ms ${slow.ms}`);

  const sent = [];
  const handle = startPineGraph({ v: 1, type: 'pineGraph', reqId: 'c', code: PINE, query: '' }, { env: s.env, send: (m) => sent.push(m) });
  setTimeout(() => handle.cancel(), 200);
  await handle.promise;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ok, false);
  assert.ok(sent[0].ms < 3000, `ms ${sent[0].ms}`);
  assert.equal(fs.existsSync(path.join(projectDir(s.env, 'Graph Test'), 'lock')), false);
});

test('a big reply is cut to under 200 KB', async (t) => {
  const s = setup(t);
  const body = Array.from({ length: 4000 }, (_, i) => `    x${i} = "${'中'.repeat(20)}"`);
  const code = ['indicator("Huge")', 'big() =>', ...body, '    1'].join('\n');
  const r = await s.ask('big', code);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(r)) < 200_000);
  assert.ok(code.includes(r.matches[0].code) && r.matches[0].code.length > 1000);
  const small = { matches: [], symbols: [], truncated: false };
  assert.equal(fitReply(small).truncated, false);
});

test('findCodegraph: PATH and bundle folder, never a relative entry', (t) => {
  const tmp = mkTmp('pgfind');
  t.after(() => rmTmp(tmp));
  const current = path.join(tmp, 'codegraph', 'current');
  fs.mkdirSync(path.join(current, 'lib', 'dist', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(current, 'bin'));
  for (const f of [['node.exe'], ['lib', 'dist', 'bin', 'codegraph.js'], ['bin', 'codegraph.cmd']]) fs.writeFileSync(path.join(current, ...f), '');
  const js = path.join(current, 'lib', 'dist', 'bin', 'codegraph.js');
  for (const env of [{ PATH: path.join(current, 'bin') }, { PATH: '.', LOCALAPPDATA: tmp }]) {
    const cli = findCodegraph({ env, platform: 'win32' });
    assert.equal(cli.command, path.join(current, 'node.exe'));
    assert.equal(cli.prefixArgs.at(-1), js);
    assert.ok(cli.prefixArgs.includes('--liftoff-only'));
  }
  assert.equal(findCodegraph({ env: { PATH: '.' }, platform: 'win32' }), null);
});

// ---------- real CodeGraph ----------

const real = findCodegraph({ env: { ...process.env, CHARTPILOT_CODEGRAPH: '' } });

test('real CodeGraph: init, symbols, callers, sync', { skip: !real && 'codegraph not installed', timeout: 300_000 }, async (t) => {
  const s = setup(t, { CHARTPILOT_CODEGRAPH: '' });
  // Correctness only: on a loaded disk one `init` has taken over 30 s, so the production limit is lifted here.
  const ask = (query, code = PINE) => s.ask(query, code, { codegraph: real, timeoutMs: 90_000 });
  const first = await ask('');
  assert.equal(first.ok, true, first.reason);
  assert.equal(first.indexed, 'init');
  assert.deepEqual(find(first.symbols, 'band').calls, ['calcAvg']);
  assert.deepEqual(find(first.symbols, 'calcAvg').calledBy, ['band']);
  const q = await ask('band');
  assert.equal(q.indexed, 'cached');
  assert.deepEqual(q.matches[0].calledBy, [{ name: 'upper', line: 8 }]);
  const next = await ask('helper', `${PINE}helper() => band(open)\r\n`);
  assert.equal(next.indexed, 'sync', next.reason);
  assert.deepEqual(next.matches[0].calls, [{ name: 'band', line: 10 }]);

  // More than 16 callables: edges come from CodeGraph's database (node:sqlite) or from parallel CLI calls.
  const many = ['indicator("Chain")', 'f0() => 1', ...Array.from({ length: 20 }, (_, i) => `f${i + 1}() => f${i}()`)].join('\n');
  const chain = await ask('', many);
  assert.equal(chain.ok, true, chain.reason);
  assert.deepEqual(find(chain.symbols, 'f7').calls, ['f6']);
  assert.deepEqual(find(chain.symbols, 'f7').calledBy, ['f8']);
});
