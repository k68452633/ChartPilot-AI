// 匯出分析（D4）與「保留 AI 繪圖」純邏輯（D2/D3）。Run: node --test tests/ext/analysis-export.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  extractPineBlocks,
  formatStamp,
  sanitizeSymbolForFile,
  buildExportFilenames,
  buildAnalysisExport,
  dataUrlToBytes,
  EXPORT_FORMAT,
} from '../../src/lib/analysis-export.js';
import {
  sameSymbol,
  isSymbolChange,
  makeAutoLoadKey,
  createAutoLoadGuard,
  isDrawingTool,
  turnTouchedDrawings,
  planTurnSave,
  mergeSavedSpecs,
  specKey,
  didClearDrawings,
  didRemoveDrawings,
  shouldReplaceSaved,
} from '../../src/lib/drawing-keep.js';

// ── extractPineBlocks ───────────────────────────────────────────
test('extractPineBlocks: 0 blocks', () => {
  assert.deepEqual(extractPineBlocks(''), []);
  assert.deepEqual(extractPineBlocks(null), []);
  assert.deepEqual(extractPineBlocks('純文字，沒有程式碼。'), []);
  assert.deepEqual(extractPineBlocks('```js\nconsole.log(1)\n```'), []);
});

test('extractPineBlocks: 1 block', () => {
  const t = '分析如下\n```pine\n//@version=6\nindicator("x")\nplot(close)\n```\n結尾';
  assert.deepEqual(extractPineBlocks(t), ['//@version=6\nindicator("x")\nplot(close)']);
});

test('extractPineBlocks: many blocks keep order, skip non-pine fences', () => {
  const t = [
    '```pine',
    'a = 1',
    '```',
    '```json',
    '{"x":1}',
    '```',
    '```Pine',
    'b = 2',
    '    c = 3',
    '```',
  ].join('\n');
  assert.deepEqual(extractPineBlocks(t), ['a = 1', 'b = 2\n    c = 3']);
});

test('extractPineBlocks: ```pinescript fence and variants', () => {
  assert.deepEqual(extractPineBlocks('```pinescript\nplot(1)\n```'), ['plot(1)']);
  assert.deepEqual(extractPineBlocks('```PineScript\nplot(2)\n```'), ['plot(2)']);
  assert.deepEqual(extractPineBlocks('```pine-script\nplot(3)\n```'), ['plot(3)']);
  assert.deepEqual(extractPineBlocks('```pine v6\nplot(4)\n```'), ['plot(4)']);
  assert.deepEqual(extractPineBlocks('```pinescriptx\nplot(5)\n```'), []);
  assert.deepEqual(extractPineBlocks('```pines\nplot(6)\n```'), []);
});

test('extractPineBlocks: CRLF, empty block, unclosed block, longer fence', () => {
  assert.deepEqual(extractPineBlocks('```pine\r\nplot(1)\r\n```\r\n'), ['plot(1)']);
  assert.deepEqual(extractPineBlocks('```pine\n\n```'), []);
  assert.deepEqual(extractPineBlocks('```pine\nplot(1)\nplot(2)'), ['plot(1)\nplot(2)']);
  // 內層較短的圍欄不會提早結束外層
  assert.deepEqual(extractPineBlocks('````pine\nx\n```\ny\n````'), ['x\n```\ny']);
});

// ── filenames ───────────────────────────────────────────────────
test('formatStamp is yyyyMMdd-HHmm (local time)', () => {
  assert.equal(formatStamp(new Date(2026, 0, 5, 3, 7)), '20260105-0307');
  assert.equal(formatStamp(new Date(2026, 11, 31, 23, 59)), '20261231-2359');
  assert.equal(formatStamp(NaN), '00000000-0000');
});

test('sanitizeSymbolForFile', () => {
  assert.equal(sanitizeSymbolForFile('TWSE:2330'), 'TWSE-2330');
  assert.equal(sanitizeSymbolForFile('BINANCE:BTCUSDT.P'), 'BINANCE-BTCUSDT.P');
  assert.equal(sanitizeSymbolForFile('CME_MINI:ES1!'), 'CME_MINI-ES1!');
  assert.equal(sanitizeSymbolForFile('a/b\\c:d*e?f"g<h>i|j k'), 'a-b-c-d-e-f-g-h-i-j-k');
  assert.equal(sanitizeSymbolForFile(''), 'chart');
  assert.equal(sanitizeSymbolForFile(undefined), 'chart');
  assert.equal(sanitizeSymbolForFile('::'), 'chart');
  assert.ok(sanitizeSymbolForFile('X'.repeat(200)).length <= 60);
});

test('buildExportFilenames: chartpilot-<symbol>-<stamp>.json / .jpg / .pine', () => {
  const d = new Date(2026, 5, 9, 14, 5);
  const none = buildExportFilenames({ symbol: 'TWSE:2330', date: d });
  assert.equal(none.json, 'chartpilot-TWSE-2330-20260609-1405.json');
  assert.equal(none.jpg, 'chartpilot-TWSE-2330-20260609-1405.jpg');
  assert.deepEqual(none.pine, []);
  const one = buildExportFilenames({ symbol: 'TWSE:2330', date: d, pineCount: 1 });
  assert.deepEqual(one.pine, ['chartpilot-TWSE-2330-20260609-1405.pine']);
  const many = buildExportFilenames({ symbol: 'TWSE:2330', date: d, pineCount: 3 });
  assert.deepEqual(many.pine, [
    'chartpilot-TWSE-2330-20260609-1405-1.pine',
    'chartpilot-TWSE-2330-20260609-1405-2.pine',
    'chartpilot-TWSE-2330-20260609-1405-3.pine',
  ]);
  assert.equal(buildExportFilenames({ date: d }).json, 'chartpilot-chart-20260609-1405.json');
});

// ── buildAnalysisExport ─────────────────────────────────────────
test('buildAnalysisExport: full object', () => {
  const specs = [{ action: 'create_shape', payload: { shape: 'horizontal_line' } }];
  const o = buildAnalysisExport({
    symbol: 'TWSE:2330',
    interval: '60',
    text: '看多\n```pine\nplot(close)\n```',
    drawings: { symbol: 'TWSE:2330', updatedAt: 123, specs },
    screenshot: 'data:image/jpeg;base64,AAAA',
    now: Date.UTC(2026, 5, 9, 6, 5),
    exportedAt: Date.UTC(2026, 5, 10, 0, 0),
  });
  assert.equal(o.format, EXPORT_FORMAT);
  assert.equal(o.symbol, 'TWSE:2330');
  assert.equal(o.timeframe, '60');
  assert.equal(o.createdAt, '2026-06-09T06:05:00.000Z');
  assert.equal(o.exportedAt, '2026-06-10T00:00:00.000Z');
  assert.equal(o.text, '看多\n```pine\nplot(close)\n```');
  assert.deepEqual(o.pineBlocks, ['plot(close)']);
  assert.equal(o.drawings.count, 1);
  assert.equal(o.drawings.updatedAt, 123);
  assert.deepEqual(o.drawings.specs, specs);
  assert.equal(o.screenshot, 'data:image/jpeg;base64,AAAA');
  assert.equal('screenshotNote' in o, false);
  JSON.parse(JSON.stringify(o)); // serialisable
});

test('buildAnalysisExport: no screenshot / no drawings / unknown timeframe', () => {
  const o = buildAnalysisExport({ symbol: 'X', text: 'hi', screenshot: null, screenshotNote: '擷取失敗' });
  assert.equal('timeframe' in o, false);
  assert.equal(o.screenshot, null);
  assert.equal(o.screenshotNote, '擷取失敗');
  assert.deepEqual(o.pineBlocks, []);
  assert.deepEqual(o.drawings, { count: 0, updatedAt: null, specs: [] });
  assert.equal(buildAnalysisExport({ symbol: 'X', text: 'hi', screenshot: 'not-a-data-url' }).screenshot, null);
  assert.equal(buildAnalysisExport({ screenshot: null }).screenshotNote, '沒有截圖');
  assert.equal(buildAnalysisExport({}).text, '');
});

test('dataUrlToBytes', () => {
  const r = dataUrlToBytes('data:image/jpeg;base64,/9j/4AAQ');
  assert.equal(r.mime, 'image/jpeg');
  assert.deepEqual([...r.bytes], [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  assert.equal(dataUrlToBytes('nope'), null);
  assert.equal(dataUrlToBytes(''), null);
  assert.equal(dataUrlToBytes('data:image/jpeg;base64,***'), null);
  assert.equal(new TextDecoder().decode(dataUrlToBytes('data:text/plain,a%20b').bytes), 'a b');
});

// ── D3 guard ────────────────────────────────────────────────────
test('sameSymbol / isSymbolChange', () => {
  assert.equal(sameSymbol('BINANCE:BTCUSDT', 'binance:btcusdt'), true);
  assert.equal(sameSymbol('BATS_DLY:AAPL', 'NASDAQ:AAPL'), true);
  assert.equal(sameSymbol('NASDAQ:AAPL', 'NASDAQ:MSFT'), false);
  assert.equal(sameSymbol('', 'NASDAQ:AAPL'), false);
  assert.equal(isSymbolChange('', 'A'), true);
  assert.equal(isSymbolChange('A', 'A'), false);
  assert.equal(isSymbolChange('A', 'B'), true);
  assert.equal(isSymbolChange('A', ''), false); // disconnected is not a switch
});

test('G3: A->B->A->B->A restores on each return (guard sequence)', () => {
  // 模擬 refreshChartContext + maybeAutoLoadLocalDrawings 的邏輯
  const guard = createAutoLoadGuard();
  const session = 'sess1';
  let last = '';
  const restores = [];
  const poll = (sym, onChartCount) => {
    if (isSymbolChange(last, sym)) guard.resetSymbol(sym);
    last = sym;
    const key = makeAutoLoadKey(session, sym);
    if (guard.has(key)) return; // once per key
    guard.add(key);
    if (onChartCount > 0) return; // already drawn → no duplicate
    restores.push(sym);
  };
  poll('NASDAQ:AAPL', 0); // first visit A → restore
  poll('NASDAQ:AAPL', 3); // next poll same symbol → nothing
  poll('NASDAQ:MSFT', 0); // → B
  poll('NASDAQ:AAPL', 0); // back to A → restore again
  poll('NASDAQ:AAPL', 2); // polls while on A → nothing
  poll('NASDAQ:MSFT', 0); // B again → restore again
  poll('NASDAQ:AAPL', 0); // A again → restore again
  assert.deepEqual(restores, [
    'NASDAQ:AAPL', 'NASDAQ:MSFT', 'NASDAQ:AAPL', 'NASDAQ:MSFT', 'NASDAQ:AAPL',
  ]);
});

test('G3: without reset the second return is blocked (the old bug)', () => {
  const guard = createAutoLoadGuard();
  const key = makeAutoLoadKey('s', 'A:X');
  guard.add(key);
  assert.equal(guard.has(key), true);
  assert.equal(guard.resetSymbol('B:Y'), 0);
  assert.equal(guard.has(key), true);
  assert.equal(guard.resetSymbol('OTHER:X'), 1); // same ticker, different prefix
  assert.equal(guard.has(key), false);
  assert.equal(guard.size, 0);
});

test('guard: reset only touches the switched-to symbol, across sessions', () => {
  const guard = createAutoLoadGuard();
  guard.add(makeAutoLoadKey('s1', 'A:X'));
  guard.add(makeAutoLoadKey('s2', 'A:X'));
  guard.add(makeAutoLoadKey('s1', 'A:Z'));
  assert.equal(guard.resetSymbol('A:X'), 2);
  assert.equal(guard.size, 1);
  assert.equal(guard.has(makeAutoLoadKey('s1', 'A:Z')), true);
  assert.equal(makeAutoLoadKey(undefined, ' a:x '), 'na|A:X');
});

// ── D2 plan ─────────────────────────────────────────────────────
const ok = (name) => ({ name, status: 'ok' });

test('isDrawingTool / turnTouchedDrawings', () => {
  for (const n of ['draw_batch', 'draw_hline', 'draw_fib', 'draw_position', 'create_shape', 'create_multipoint_shape']) {
    assert.equal(isDrawingTool(n), true, n);
  }
  for (const n of ['get_ohlcv_bars', 'clear_ai_drawings', 'remove_drawing', 'pine_set_script', '', undefined]) {
    assert.equal(isDrawingTool(n), false, String(n));
  }
  assert.equal(turnTouchedDrawings([ok('get_ohlcv_bars')]), false);
  assert.equal(turnTouchedDrawings([{ name: 'draw_batch', status: 'error' }]), false);
  assert.equal(turnTouchedDrawings([ok('draw_batch')]), true);
  assert.equal(turnTouchedDrawings([ok('clear_ai_drawings')]), true);
  assert.equal(turnTouchedDrawings(undefined), false);
});

test('G2: planTurnSave saves once when drew and symbol unchanged', () => {
  const p = planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [ok('get_ohlcv_bars'), ok('draw_batch')], specsCount: 4 });
  assert.deepEqual(p, { save: true, reason: 'drew' });
  assert.equal(planTurnSave({ startSymbol: 'A:X', endSymbol: 'B:X', tools: [ok('create_shape')], specsCount: 1 }).save, true); // same ticker
});

test('G2: no save when the symbol changed mid-turn', () => {
  assert.deepEqual(
    planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:Y', tools: [ok('draw_hline')], specsCount: 2 }),
    { save: false, reason: 'symbol-changed' }
  );
  assert.equal(
    planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [ok('change_symbol'), ok('draw_hline')], specsCount: 2 }).save,
    false
  );
  assert.equal(planTurnSave({ startSymbol: '', endSymbol: 'A:X', tools: [ok('draw_hline')], specsCount: 2 }).save, false);
  assert.equal(planTurnSave({ startSymbol: 'A:X', endSymbol: '', tools: [ok('draw_hline')], specsCount: 2 }).save, false);
});

test('G2: no save without a drawing tool, or when drawing failed', () => {
  assert.deepEqual(
    planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [ok('get_ohlcv_bars')], specsCount: 5 }),
    { save: false, reason: 'no-drawing-tool' }
  );
  assert.equal(
    planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [{ name: 'draw_batch', status: 'error' }], specsCount: 5 }).save,
    false
  );
  assert.equal(planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [], specsCount: 5 }).save, false);
  assert.equal(planTurnSave({}).save, false);
  // drew but nothing is on the chart (all failed / ghosts): keep the previous save
  assert.deepEqual(
    planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [ok('draw_batch')], specsCount: 0 }),
    { save: false, reason: 'nothing-on-chart' }
  );
});

test('G2: clear_ai_drawings leaving zero saves an empty list', () => {
  assert.deepEqual(
    planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [ok('clear_ai_drawings')], specsCount: 0 }),
    { save: true, reason: 'cleared' }
  );
  // clear failed to remove anything → do not overwrite
  assert.equal(planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [ok('clear_ai_drawings')], specsCount: 3 }).save, false);
  // clear then redraw → saves the new set
  assert.equal(
    planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [ok('clear_ai_drawings'), ok('draw_batch')], specsCount: 3 }).save,
    true
  );
});

// ── X1：自動保留不縮小存檔（mergeSavedSpecs） ─────────────────
const S1 = { action: 'draw_hline', payload: { price: 100 }, resolution: '15' };
const S2 = { action: 'draw_hline', payload: { price: 200 }, resolution: '15' };
const S3 = { action: 'draw_fib', payload: { a: 1, b: 2 } };

test('X1: cleared → replace saved with current (even empty)', () => {
  assert.deepEqual(mergeSavedSpecs({ saved: [S1, S2], current: [S3], cleared: true }), [S3]);
  assert.deepEqual(mergeSavedSpecs({ saved: [S1, S2], current: [], cleared: true }), []);
});

test('X1: not cleared → union of saved and current, saved first (saved set never shrinks)', () => {
  assert.deepEqual(mergeSavedSpecs({ saved: [S1, S2], current: [S3], cleared: false }), [S1, S2, S3]);
  assert.deepEqual(mergeSavedSpecs({ saved: [S1, S2], current: [], cleared: false }), [S1, S2]);
});

test('X1: dedupes shapes already restored/tracked (key order and volatile ids ignored)', () => {
  const restored = { resolution: '15', payload: { price: 100 }, action: 'draw_hline', entityId: 'zzz' };
  const out = mergeSavedSpecs({ saved: [S1, S2], current: [restored, S3] });
  assert.deepEqual(out, [S1, S2, S3]);
  assert.equal(specKey({ a: 1, b: { y: 2, x: 3 } }), specKey({ b: { x: 3, y: 2 }, a: 1 }));
  assert.notEqual(specKey(S1), specKey(S2));
  // dupes inside saved itself collapse too
  assert.deepEqual(mergeSavedSpecs({ saved: [S1, S1], current: [] }), [S1]);
});

test('X1: empty / missing saved set → current as is; inputs not mutated', () => {
  assert.deepEqual(mergeSavedSpecs({ saved: [], current: [S1, S2] }), [S1, S2]);
  assert.deepEqual(mergeSavedSpecs({ saved: null, current: [S1] }), [S1]);
  assert.deepEqual(mergeSavedSpecs({ saved: undefined, current: undefined }), []);
  assert.deepEqual(mergeSavedSpecs(), []);
  const saved = [S1]; const cur = [S2];
  const out = mergeSavedSpecs({ saved, current: cur });
  assert.notEqual(out, saved); assert.notEqual(out, cur);
  assert.deepEqual(saved, [S1]); assert.deepEqual(cur, [S2]);
});

test('X1: didClearDrawings / remove_all_drawings counts as a clear', () => {
  assert.equal(didClearDrawings([ok('clear_ai_drawings')]), true);
  assert.equal(didClearDrawings([ok('remove_all_drawings')]), true);
  assert.equal(didClearDrawings([{ name: 'clear_ai_drawings', status: 'error' }]), false);
  assert.equal(didClearDrawings([ok('draw_hline')]), false);
  assert.equal(
    planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [ok('remove_all_drawings')], specsCount: 0 }).save,
    true
  );
});

test('X1/X2/X3: sidepanel wiring (merge in autosave, manual clear deletes save, no undefined badge call)', () => {
  const sp = readFileSync(new URL('../../src/sidepanel/sidepanel.js', import.meta.url), 'utf8');
  const auto = sp.slice(sp.indexOf('async function autoSaveAiDrawingsAfterTurn'), sp.indexOf('// ── D4'));
  assert.match(auto, /mergeSavedSpecs\(/);
  // P8：取代判斷改由 shouldReplaceSaved（內含 didClearDrawings + remove_drawing + 範本先清舊圖）
  assert.match(auto, /shouldReplaceSaved\(ran, \{ preCleared \}\)/);
  const clr = sp.slice(sp.indexOf('async function handleClearAiDrawings'), sp.indexOf('// ── 3. API'));
  assert.match(clr, /deleteLocalDrawingsForSymbol\(/);
  assert.match(clr, /本機存檔/);
  assert.equal(sp.includes('refreshLocalSavedDrawingsBadge'), false);
});

// ── wiring (static): the code that calls these helpers is really there ──
test('wiring: page-bridge prunes ghosts in get_ai_drawings and the TV-cloud save path', () => {
  const src = readFileSync(new URL('../../src/content/page-bridge.js', import.meta.url), 'utf8');
  assert.match(src, /function pruneGhostAiDrawings\(\)/);
  const getFn = /function getAiDrawings\(\) \{[\s\S]*?\n  \}/.exec(src)?.[0] || '';
  assert.match(getFn, /pruneGhostAiDrawings\(\)/);
  const saveFn = /async function saveAiDrawingsToTvCloudLocked\(\) \{[\s\S]*?const matched/.exec(src)?.[0] || '';
  assert.match(saveFn, /pruneGhostAiDrawings\(\)/);
});

test('wiring: sidepanel resets the guard on symbol change, auto-saves after a turn, exports', () => {
  const src = readFileSync(new URL('../../src/sidepanel/sidepanel.js', import.meta.url), 'utf8');
  assert.match(src, /isSymbolChange\(lastSeenChartSymbol, chartState\.symbol\)[\s\S]{0,80}autoLoadGuard\.resetSymbol/);
  assert.equal((src.match(/await autoSaveAiDrawingsAfterTurn\(/g) || []).length, 1);
  assert.match(src, /data-export-analysis/);
  assert.match(src, /type: 'CAPTURE_CHART'/);
});

// ── G1: run the real pruneGhostAiDrawings / getAiDrawings source against a fake chart ──
test('G1: ghost tracked drawings are dropped, not counted or saved', () => {
  const src = readFileSync(new URL('../../src/content/page-bridge.js', import.meta.url), 'utf8');
  const pick = (re) => {
    const m = re.exec(src);
    assert.ok(m, `missing ${re}`);
    return m[0];
  };
  const body = `
    const trackedAiDrawings = []; const BRIDGE_SESSION_ID = 's';
    let live = new Set(); let sym = 'A:X'; let ready = true;
    const chart = { getShapeById: (id) => { if (!live.has(id)) throw new Error('no such shape'); return { id }; } };
    function getActiveChart() { return ready ? chart : null; }
    function currentSymbolKey() { return sym; }
    ${pick(/function sameTicker\([\s\S]*?\n  \}\n/)}
    ${pick(/function pruneGhostAiDrawings\(\) \{[\s\S]*?\n  \}\n/)}
    ${pick(/function getAiDrawings\(\) \{[\s\S]*?\n  \}\n/)}
    return {
      add(ids, symbol) { trackedAiDrawings.push({ entityIds: ids, symbol, spec: { ids: ids.join() } }); ids.forEach((i) => live.add(i)); },
      kill(id) { live.delete(id); },
      killAll() { live = new Set(); },
      setSym(s) { sym = s; }, setReady(v) { ready = v; },
      get: getAiDrawings, tracked: trackedAiDrawings,
    };`;
  const h = new Function(body)();
  h.add(['1'], 'A:X');
  h.add(['2', '3'], 'A:X');
  assert.equal(h.get().count, 2);

  h.kill('3'); // one of two ids gone: entry stays, id list shrinks
  assert.equal(h.get().count, 2);
  assert.deepEqual(h.tracked[1].entityIds, ['2']);

  h.setReady(false); // chart not ready: never prune
  h.killAll();
  assert.equal(h.get().count, 2);
  h.setReady(true);

  h.setSym('B:Y'); // other symbol: A's entries cannot be verified here, kept but not counted
  const onB = h.get();
  assert.equal(onB.count, 0);
  assert.deepEqual(onB.specs, []);
  assert.equal(onB.totalTracked, 2);

  h.setSym('A:X'); // back on A: shapes are gone → ghosts dropped
  const backOnA = h.get();
  assert.equal(backOnA.count, 0);
  assert.deepEqual(backOnA.specs, []);
  assert.equal(h.tracked.length, 0);

  h.add(['9'], 'A:X'); // fresh drawings are counted again
  assert.equal(h.get().count, 1);
});

// ── P8 D1：remove_drawing 的回合以取代存檔，被刪的圖不會復活 ──────────
test('P8 D1: remove_drawing turn saves by replace (removed shape not resurrected)', () => {
  assert.equal(didRemoveDrawings([ok('remove_drawing')]), true);
  assert.equal(didRemoveDrawings([{ name: 'remove_drawing', status: 'error' }]), false);
  assert.equal(didRemoveDrawings([ok('draw_hline')]), false);
  assert.equal(turnTouchedDrawings([ok('remove_drawing')]), true);
  // remove + draw in the same turn: saved [S1,S2], user had AI remove S1 and draw S3 → chart [S2,S3]
  const tools = [ok('remove_drawing'), ok('draw_fib')];
  assert.deepEqual(planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools, specsCount: 2 }), { save: true, reason: 'drew' });
  const replace = shouldReplaceSaved(tools);
  assert.equal(replace, true);
  const out = mergeSavedSpecs({ saved: [S1, S2], current: [S2, S3], cleared: replace });
  assert.deepEqual(out, [S2, S3]);
  assert.equal(out.some((x) => specKey(x) === specKey(S1)), false);
  // remove only (no draw): still saves the remaining set, even when nothing is left
  assert.deepEqual(
    planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [ok('remove_drawing')], specsCount: 1 }),
    { save: true, reason: 'removed' }
  );
  assert.equal(planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [ok('remove_drawing')], specsCount: 0 }).save, true);
  // failed remove changes nothing; symbol change still blocks the save
  assert.equal(planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [{ name: 'remove_drawing', status: 'error' }], specsCount: 1 }).save, false);
  assert.equal(planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:Y', tools: [ok('remove_drawing')], specsCount: 1 }).save, false);
  // a plain draw turn still merges (X1 unchanged)
  assert.equal(shouldReplaceSaved([ok('draw_hline')]), false);
});

// ── P8 D2：範本「先清舊圖」在回合工具清單外，以 preCleared 旗標改為取代 ─────
test('P8 D2: template pre-clear (preCleared) makes the autosave replace instead of merge', () => {
  assert.equal(shouldReplaceSaved([ok('draw_hline')], { preCleared: true }), true);
  assert.equal(shouldReplaceSaved([], { preCleared: false }), false);
  const plan = planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [ok('draw_batch')], specsCount: 1, preCleared: true });
  assert.equal(plan.save, true);
  // old saved [S1,S2] must not be unioned back in
  assert.deepEqual(mergeSavedSpecs({ saved: [S1, S2], current: [S3], cleared: shouldReplaceSaved([ok('draw_batch')], { preCleared: true }) }), [S3]);
  // pre-cleared and the AI drew nothing → empty save (same as clear_ai_drawings to zero)
  assert.deepEqual(planTurnSave({ startSymbol: 'A:X', endSymbol: 'A:X', tools: [], specsCount: 0, preCleared: true }), { save: true, reason: 'cleared' });
  // without the flag the same turn is a merge (old behaviour)
  assert.equal(shouldReplaceSaved([ok('draw_batch')]), false);
});

test('P8 D2: sidepanel passes the pre-clear flag from executeTemplate to the autosave', () => {
  const sp = readFileSync(new URL('../../src/sidepanel/sidepanel.js', import.meta.url), 'utf8');
  const tplFn = sp.slice(sp.indexOf('async function executeTemplate'), sp.indexOf('// F4：'));
  assert.match(tplFn, /drawingsPreCleared = clr\?\.status === 'ok'/);
  assert.match(tplFn, /sendOpts\.drawingsPreCleared = true/);
  assert.match(sp, /await autoSaveAiDrawingsAfterTurn\(aiMsg\.tools, turnStartSymbol, \{\s*preCleared: Boolean\(options\?\.drawingsPreCleared\)/);
  const auto = sp.slice(sp.indexOf('async function autoSaveAiDrawingsAfterTurn'), sp.indexOf('// ── D4'));
  assert.match(auto, /if \(!preCleared && !turnTouchedDrawings\(ran\)\) return;/);
  assert.match(auto, /planTurnSave\(\{[^}]*preCleared \}\)/);
});
