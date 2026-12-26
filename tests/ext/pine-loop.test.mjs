// Pine loop back（P1-P6）：純邏輯、版本紀錄、page-bridge 加到圖表、側邊欄接線
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// storage.js 需要 chrome.storage.local：用記憶體假物件
const mem = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (k) => {
        const keys = Array.isArray(k) ? k : [k];
        const out = {};
        for (const key of keys) if (key in mem) out[key] = structuredClone(mem[key]);
        return out;
      },
      set: async (obj) => {
        for (const [k, v] of Object.entries(obj)) mem[k] = structuredClone(v);
      },
      remove: async (keys) => {
        for (const k of [].concat(keys)) delete mem[k];
      },
    },
  },
  runtime: { id: 'a'.repeat(32) },
};

const L = await import('../../src/lib/pine-loop.js');
const S = await import('../../src/lib/storage.js');

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const ok = (name) => ({ name, status: 'ok' });
const base = (over = {}) => ({ outcome: 'ok', enabled: true, mode: 'pine', symbol: 'BINANCE:BTCUSDT', wroteCode: true, text: '', ...over });

// ── P1：純邏輯 ─────────────────────────────────────────────
test('P1: pine-loop.js has no DOM / chrome access', () => {
  const src = read('../../src/lib/pine-loop.js');
  assert.equal(/\bdocument\./.test(src), false);
  assert.equal(/\bwindow\./.test(src), false);
  assert.equal(/\bchrome\./.test(src), false);
  assert.equal(L.PINE_LOOP_MAX_ROUNDS, 10);
  assert.equal(L.PINE_VERSIONS_KEY, 'cp_pine_versions');
  assert.equal(L.PINE_VERSIONS_CAP, 50);
});

test('P1: turnWroteCode only counts successful pine_set_script / pine_edit_script', () => {
  assert.equal(L.turnWroteCode([ok('pine_set_script')]), true);
  assert.equal(L.turnWroteCode([ok('pine_read_script'), ok('pine_edit_script')]), true);
  assert.equal(L.turnWroteCode([{ name: 'pine_set_script', status: 'error' }]), false);
  assert.equal(L.turnWroteCode([ok('pine_read_script'), ok('pine_get_errors'), ok('pine_check')]), false);
  assert.equal(L.turnWroteCode(undefined), false);
});

test('P1: shouldStartLoop needs toggle on + pine mode + ok turn + code written', () => {
  const on = { enabled: true, mode: 'pine', outcome: 'ok', wroteCode: true };
  assert.equal(L.shouldStartLoop(on), true);
  assert.equal(L.shouldStartLoop({ ...on, enabled: false }), false); // unticked = no loop at all
  assert.equal(L.shouldStartLoop({ ...on, mode: 'copilot' }), false);
  assert.equal(L.shouldStartLoop({ ...on, outcome: 'abort' }), false);
  assert.equal(L.shouldStartLoop({ ...on, wroteCode: false }), false);
});

test('P1: [PINE_OK] marker parse (line start only, markdown tolerated)', () => {
  assert.equal(L.hasPineOkMarker('[PINE_OK]\n看起來正確'), true);
  assert.equal(L.hasPineOkMarker('  **[PINE_OK]** 結果符合'), true);
  assert.equal(L.hasPineOkMarker('說明…\n[pine_ok] 第二行'), false); // L2: only the first non-empty line counts
  assert.equal(L.hasPineOkMarker('我不會回覆 [PINE_OK]，因為還有錯'), false);
  assert.equal(L.hasPineOkMarker('PINE_OK'), false);
  assert.equal(L.hasPineOkMarker(''), false);
  assert.equal(L.hasPineOkMarker(null), false);
});

test('P1: errorsKey is order independent; repeated errors detected', () => {
  const a = [{ line: 3, message: 'x  undeclared' }, { line: 9, message: 'y', column: 2 }];
  const b = [{ line: 9, message: 'y' }, { line: 3, message: 'x undeclared' }];
  assert.equal(L.errorsKey(a), L.errorsKey(b));
  assert.equal(L.errorsKey([]), '');
  assert.equal(L.isRepeatedErrors(L.errorsKey(a), b), true);
  assert.equal(L.isRepeatedErrors(L.errorsKey(a), [{ line: 3, message: 'other' }]), false);
  assert.equal(L.isRepeatedErrors('', b), false);
  assert.equal(L.isRepeatedErrors(L.errorsKey(a), []), false);
});

test('P1: createLoopState / nextRoundState', () => {
  const st = L.createLoopState({ originalRequest: '  畫一條 20 日均線  ', symbol: 'A:X' });
  assert.equal(st.round, 0);
  assert.equal(st.maxRounds, 10);
  assert.equal(st.originalRequest, '畫一條 20 日均線');
  assert.match(st.id, /^pl_/);
  const n = L.nextRoundState(st);
  assert.equal(n.round, 1);
  assert.equal(st.round, 0); // pure
  assert.equal(L.createLoopState({ originalRequest: 'x'.repeat(5000) }).originalRequest.length, L.ORIGINAL_REQUEST_MAX);
});

test('P1: decideAfterTurn — user turn starts a check only when code was written', () => {
  const st = L.createLoopState({ symbol: 'BINANCE:BTCUSDT' });
  assert.deepEqual(L.decideAfterTurn(st, base()), { action: 'check', reason: 'start' });
  assert.deepEqual(L.decideAfterTurn(st, base({ wroteCode: false })), { action: 'none', reason: 'no-code-written' });
  assert.deepEqual(L.decideAfterTurn(null, base()), { action: 'none', reason: 'no-loop' });
});

test('P1: decideAfterTurn — every stop reason', () => {
  const st = { ...L.createLoopState({ symbol: 'BINANCE:BTCUSDT' }), round: 2 };
  const reason = (over) => L.decideAfterTurn(st, base(over));
  assert.deepEqual(reason({ outcome: 'abort' }), { action: 'stop', reason: 'stopped' }); // user pressed stop
  assert.deepEqual(reason({ outcome: 'error' }), { action: 'stop', reason: 'error' });
  assert.deepEqual(reason({ userInterrupted: true }), { action: 'stop', reason: 'user-message' });
  assert.deepEqual(reason({ enabled: false }), { action: 'stop', reason: 'disabled' });
  assert.deepEqual(reason({ mode: 'copilot' }), { action: 'stop', reason: 'mode-changed' });
  assert.deepEqual(reason({ symbol: 'NASDAQ:AAPL' }), { action: 'stop', reason: 'symbol-changed' });
  assert.deepEqual(reason({ wroteCode: false, text: '[PINE_OK]\n正確' }), { action: 'stop', reason: 'passed' });
  assert.deepEqual(reason({ wroteCode: false, text: '看起來還行' }), { action: 'stop', reason: 'no-code' });
  // wrote code again (even with the marker) → re-check the new code
  assert.deepEqual(reason({ wroteCode: true, text: '[PINE_OK]' }), { action: 'check', reason: 'code-changed' });
  assert.deepEqual(reason({ wroteCode: true }), { action: 'check', reason: 'code-changed' });
  // symbol unreadable for a moment is not a symbol change
  assert.deepEqual(reason({ symbol: '' }), { action: 'check', reason: 'code-changed' });
});

test('P1: decideAfterCheck — fix errors, judge, same errors twice, max rounds', () => {
  const st0 = L.createLoopState({ symbol: 'A:X' });
  const E = [{ line: 4, message: 'Undeclared identifier "foo"' }];
  const d1 = L.decideAfterCheck(st0, { errors: E });
  assert.equal(d1.action, 'fix-errors');
  assert.equal(d1.state.lastErrorsKey, L.errorsKey(E));
  assert.equal(st0.lastErrorsKey, ''); // pure
  // next round, the same errors again → stop
  const st1 = L.nextRoundState(d1.state);
  assert.deepEqual(
    { action: L.decideAfterCheck(st1, { errors: [...E] }).action, reason: L.decideAfterCheck(st1, { errors: E }).reason },
    { action: 'stop', reason: 'same-errors' }
  );
  // different errors → fix again; no errors → judge (and the error memory resets)
  assert.equal(L.decideAfterCheck(st1, { errors: [{ line: 1, message: 'other' }] }).action, 'fix-errors');
  const j = L.decideAfterCheck(st1, { errors: [] });
  assert.equal(j.action, 'judge');
  assert.equal(j.state.lastErrorsKey, '');
  // after the 10th automatic round (L1): clean code → one final judge-only turn; errors → stop max-rounds
  const st5 = { ...st0, round: 10 };
  assert.deepEqual(
    (({ action, reason }) => ({ action, reason }))(L.decideAfterCheck(st5, { errors: [] })),
    { action: 'judge', reason: 'final-judge' }
  );
  assert.equal(L.decideAfterCheck(st5, { errors: [] }).state.finalJudge, true);
  assert.equal(L.decideAfterCheck(st5, { errors: E }).reason, 'max-rounds');
  assert.equal(L.decideAfterCheck({ ...st0, round: 9 }, { errors: [] }).action, 'judge');
});

test('P1: full simulated loop never sends more than 10 fix rounds + 1 judge-only turn', () => {
  let st = L.createLoopState({ symbol: 'A:X' });
  let sent = 0;
  let finals = 0;
  let d = L.decideAfterTurn(st, base({ symbol: 'A:X' }));
  for (let guard = 0; guard < 20 && d.action === 'check'; guard++) {
    const c = L.decideAfterCheck(st, { errors: [] }); // never [PINE_OK]: AI keeps changing code
    st = c.state;
    if (c.action === 'stop') break;
    const kind = c.reason === 'final-judge' ? 'final' : 'judge';
    st = L.autoSendState(st, kind);
    if (kind === 'final') finals++;
    else sent++;
    d = L.decideAfterTurn(st, base({ symbol: 'A:X', wroteCode: true }));
  }
  assert.equal(sent, 10);
  assert.equal(finals, 1);
  assert.equal(st.round, 10);
  assert.deepEqual(d, { action: 'stop', reason: 'unverified' });
});

test('P1: compile-fix prompt (zh-TW) carries the request, round n/5 and the errors', () => {
  const p = L.buildCompileFixPrompt({
    originalRequest: '幫我把均線改成 EMA 50',
    round: 2,
    maxRounds: 5,
    errors: [{ line: 12, message: 'Mismatched input' }],
    warnings: [{ line: 3, message: 'shadowed' }],
  });
  assert.match(p, /自動檢查 2\/5/);
  assert.match(p, /幫我把均線改成 EMA 50/);
  assert.match(p, /第 12 行：Mismatched input/);
  assert.match(p, /pine_edit_script/);
  assert.match(p, /警告/);
  assert.match(p, /不要回覆 \[PINE_OK\]/);
});

test('P1: screenshot-judge prompt asks for [PINE_OK] and flags a chart that may not be updated', () => {
  const p = L.buildScreenshotJudgePrompt({
    originalRequest: '在 RSI 低於 30 時畫綠色箭頭',
    round: 3,
    maxRounds: 5,
    addToChart: { clicked: true, label: 'Add to chart' },
    studyValues: '{"RSI":28.1}',
  });
  assert.match(p, /自動檢查 3\/5/);
  assert.match(p, /在 RSI 低於 30 時畫綠色箭頭/);
  assert.match(p, /第一行只寫 \[PINE_OK\]/);
  assert.match(p, /附圖/);
  assert.match(p, /RSI":28\.1/);
  assert.equal(/可能尚未更新/.test(p), false);
  const q = L.buildScreenshotJudgePrompt({ originalRequest: 'x', round: 1, addToChart: { clicked: false, reason: '找不到按鈕' }, screenshotOk: false });
  assert.match(q, /圖表可能尚未更新/);
  assert.match(q, /找不到按鈕/);
  assert.match(q, /無法擷取圖表截圖/);
  assert.match(L.buildAutoTurnLabel('fix', 2, 5), /^🔁 自動檢查 2\/5/);
  assert.match(L.buildAutoTurnLabel('judge', 4, 5), /^🔁 自動檢查 4\/5・截圖比對/);
});

test('P1: result line texts (zh-TW) for every stop reason', () => {
  assert.equal(L.loopResultText('passed', 2, 5), '🔁 Pine 自動檢查：第 2 輪通過 ✅');
  assert.match(L.loopResultText('max-rounds', 5, 5), /已達 5 輪仍未通過，請確認/);
  for (const r of ['same-errors', 'no-code', 'stopped', 'user-message', 'mode-changed', 'symbol-changed', 'disabled', 'error']) {
    assert.ok(L.STOP_REASON_TEXT[r], r);
    assert.equal(L.loopResultText(r, 1, 5).includes('{'), false, r);
  }
  assert.match(L.loopResultText('error', 1, 5, 'boom'), /boom$/);
  assert.match(L.loopResultText('unknown-reason', 1, 5), /錯誤/);
});

test('P1: summarizeStudyValues truncates', () => {
  assert.equal(L.summarizeStudyValues(null), '');
  assert.equal(L.summarizeStudyValues({ a: 1 }), '{"a":1}');
  assert.equal(L.summarizeStudyValues({ s: 'x'.repeat(5000) }, 100).length, 101);
});

test('P4: loopSleep resolves, and abort cancels a pending wait at once', async () => {
  await L.loopSleep(5);
  const ac = new AbortController();
  const t0 = Date.now();
  const p = L.loopSleep(5000, ac.signal);
  setTimeout(() => ac.abort(), 10);
  await assert.rejects(p, (e) => e.name === 'AbortError');
  assert.ok(Date.now() - t0 < 2000);
  const ac2 = new AbortController();
  ac2.abort();
  await assert.rejects(L.loopSleep(10, ac2.signal), (e) => e.name === 'AbortError');
});

// ── P2：版本紀錄 ───────────────────────────────────────────
test('P2: makeVersionEntry has the required fields', () => {
  const v = L.makeVersionEntry({ code: '//@version=6\nindicator("x")', symbol: 'A:X', round: 2, errors: [{ line: 1, message: 'm', column: 3 }], status: 'compile-error', loopId: 'pl_1', now: 1700000000000 });
  for (const k of ['id', 'createdAt', 'symbol', 'round', 'code', 'errors', 'status']) assert.ok(k in v, k);
  assert.equal(v.createdAt, 1700000000000);
  assert.equal(v.round, 2);
  assert.deepEqual(v.errors, [{ line: 1, message: 'm' }]);
  assert.equal(v.loopId, 'pl_1');
  const big = L.makeVersionEntry({ code: 'x'.repeat(L.PINE_VERSION_CODE_MAX + 5) });
  assert.equal(big.code.length, L.PINE_VERSION_CODE_MAX);
  assert.equal(big.truncated, true);
});

test('P2: addVersion caps at 50 and drops the oldest', () => {
  let list = [];
  for (let i = 0; i < 53; i++) list = L.addVersion(list, { id: `v${i}`, createdAt: i });
  assert.equal(list.length, 50);
  assert.equal(list[0].id, 'v3');
  assert.equal(list[49].id, 'v52');
  const frozen = Object.freeze([{ id: 'a' }]);
  assert.equal(L.addVersion(frozen, { id: 'b' }).length, 2); // input not mutated
});

test('P2: finalizeVersions updates the loop\'s last version or adds a new one', () => {
  const v1 = { id: 'v1', loopId: 'L', code: 'A', status: 'checking' };
  const other = { id: 'o', loopId: 'M', code: 'Z', status: 'checking' };
  const same = L.finalizeVersions([v1, other], { loopId: 'L', status: 'passed', code: 'A' });
  assert.equal(same.length, 2);
  assert.equal(same[0].status, 'passed');
  assert.equal(v1.status, 'checking'); // pure
  const noCode = L.finalizeVersions([v1], { loopId: 'L', status: 'symbol-changed' });
  assert.equal(noCode[0].status, 'symbol-changed');
  const changed = L.finalizeVersions([v1], { loopId: 'L', status: 'stopped', code: 'B', symbol: 'A:X', round: 3 });
  assert.equal(changed.length, 2);
  assert.equal(changed[1].code, 'B');
  assert.equal(changed[1].status, 'stopped');
  assert.equal(L.finalizeVersions([], { loopId: 'L', status: 'stopped' }).length, 0);
});

test('P2: download filename', () => {
  const name = L.pineVersionFilename({ symbol: 'BINANCE:BTCUSDT', round: 3, createdAt: new Date(2026, 0, 2, 3, 4).getTime() });
  assert.equal(name, 'pine_BINANCE_BTCUSDT_20260102-0304_r3.pine');
  assert.match(L.pineVersionFilename({}), /^pine_chart_\d{8}-\d{4}_r0\.pine$/);
});

test('P2: storage helpers write chrome.storage.local cp_pine_versions with cap 50', async () => {
  for (const k of Object.keys(mem)) delete mem[k];
  assert.equal(S.STORAGE_KEYS.PINE_VERSIONS, 'cp_pine_versions');
  assert.deepEqual(await S.getPineVersions(), []);
  for (let i = 0; i < 52; i++) {
    await S.addPineVersion(L.makeVersionEntry({ code: `c${i}`, symbol: 'A:X', round: i % 6, status: 'checking', loopId: 'L', now: 1000 + i }));
  }
  const list = await S.getPineVersions();
  assert.equal(list.length, 50);
  assert.equal(list[0].code, 'c2');
  assert.ok(Array.isArray(mem.cp_pine_versions));
  await S.finalizePineLoopVersions({ loopId: 'L', status: 'passed', code: 'c51' });
  const after = await S.getPineVersions();
  assert.equal(after.length, 50);
  assert.equal(after[49].status, 'passed');
});

test('P5: pineLoopBack pref defaults ON and persists OFF', async () => {
  for (const k of Object.keys(mem)) delete mem[k];
  assert.equal((await S.getPreferences()).pineLoopBack, true);
  const saved = await S.savePreferences({ pineLoopBack: false });
  assert.equal(saved.pineLoopBack, false);
  assert.equal((await S.getPreferences()).pineLoopBack, false);
  // other prefs untouched (autoVerifyPine behaviour unchanged)
  assert.equal((await S.getPreferences()).autoVerifyPine, true);
  await S.savePreferences({ pineLoopBack: true });
  assert.equal((await S.getPreferences()).pineLoopBack, true);
});

// ── P3：page-bridge pine_add_to_chart（以假 DOM 執行真實原始碼）──────────
const bridgeSrc = read('../../src/content/page-bridge.js');

function loadAddToChart() {
  const start = bridgeSrc.indexOf('  const RE_ADD_TO_CHART');
  const end = bridgeSrc.indexOf('  async function pineRestoreBackup()');
  assert.ok(start > 0 && end > start);
  const pineSel = /const PINE_CONTAINER_SELECTORS =\s*'([^']+)'/.exec(bridgeSrc)[1];
  return { body: bridgeSrc.slice(start, end), pineSel };
}

// 極簡選擇器比對：#id、.class、[a="v"]、[a*="v" i]、tag、逗號清單；後代選擇器只比最後一段
function matchesSimple(el, sel) {
  return sel.split(',').some((part) => {
    const last = part.trim().split(/\s+/).pop();
    const re = /(^[a-z]+)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(\*?)="([^"]*)"(\s+i)?\]/gi;
    let m;
    let any = false;
    while ((m = re.exec(last))) {
      any = true;
      if (m[1] && el.tag !== m[1].toLowerCase()) return false;
      if (m[2] && el.attrs.id !== m[2]) return false;
      if (m[3] && !(el.attrs.class || '').split(/\s+/).includes(m[3])) return false;
      if (m[4]) {
        const v = el.attrs[m[4]];
        if (v == null) return false;
        const a = m[7] ? String(v).toLowerCase() : String(v);
        const b = m[7] ? m[6].toLowerCase() : m[6];
        if (m[5] ? !a.includes(b) : a !== b) return false;
      }
    }
    return any;
  });
}

function fakeDom() {
  const all = [];
  const mk = (tag, attrs = {}, text = '', { visible = true, disabled = false, parent = null } = {}) => {
    const el = {
      tag,
      attrs,
      textContent: text,
      offsetParent: visible ? {} : null,
      disabled,
      parentElement: parent,
      clicked: 0,
      getAttribute: (n) => (n in attrs ? attrs[n] : null),
      click() {
        this.clicked++;
      },
      closest(sel) {
        for (let p = el; p; p = p.parentElement) if (matchesSimple(p, sel.replace(/\[role="button"\]/, '[role="button"]'))) return p;
        return null;
      },
      querySelectorAll(sel) {
        return all.filter((x) => x !== el && isDesc(x, el) && matchesSimple(x, sel));
      },
    };
    all.push(el);
    return el;
  };
  const isDesc = (x, anc) => {
    for (let p = x.parentElement; p; p = p.parentElement) if (p === anc) return true;
    return false;
  };
  const body = mk('body');
  const document = {
    body,
    documentElement: null,
    querySelectorAll: (sel) => all.filter((x) => matchesSimple(x, sel)),
    querySelector: (sel) => all.find((x) => matchesSimple(x, sel)) || null,
  };
  return { mk, body, document };
}

async function runAdd(build, { opened = true } = {}) {
  const { body, pineSel } = loadAddToChart();
  const dom = fakeDom();
  const ctx = build(dom);
  const itemText = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim();
  const fn = new Function(
    'document',
    'itemText',
    'ensurePineOpen',
    'sleep',
    'PINE_CONTAINER_SELECTORS',
    `${body}\nreturn pineAddToChart;`
  );
  const pineAddToChart = fn(dom.document, itemText, async () => ({ opened }), async () => {}, pineSel);
  return { res: await pineAddToChart(), ...ctx };
}

test('P3: clicks the button found by data-qa-id', async () => {
  const { res, btn } = await runAdd(({ mk, body }) => {
    const dlg = mk('div', { 'data-name': 'pine-dialog' }, '', { parent: body });
    const btn = mk('button', { 'data-qa-id': 'add-script-to-chart' }, 'Add to chart', { parent: dlg });
    return { btn };
  });
  assert.equal(res.clicked, true);
  assert.equal(res.via, 'selector');
  assert.equal(btn.clicked, 1);
});

test('P3: finds the button by text / aria-label in English, Traditional and Simplified Chinese', async () => {
  for (const [attrs, text] of [
    [{}, '加到圖表'],
    [{}, '添加到图表'],
    [{ 'aria-label': 'Update on chart' }, ''],
    [{ title: '在圖表上更新' }, ''],
  ]) {
    const { res, btn } = await runAdd(({ mk, body }) => {
      const dlg = mk('div', { id: 'pine-editor-bottom' }, '', { parent: body });
      mk('button', {}, 'Save', { parent: dlg });
      const btn = mk('button', attrs, text, { parent: dlg });
      return { btn };
    });
    assert.equal(res.clicked, true, JSON.stringify(attrs) + text);
    assert.equal(res.via, 'label');
    assert.equal(btn.clicked, 1);
    assert.ok(res.label);
  }
});

test('P3: finds the toolbar near the Monaco editor when no known container matches', async () => {
  const { res, btn } = await runAdd(({ mk, body }) => {
    const wrap = mk('div', { class: 'newLayout' }, '', { parent: body });
    const bar = mk('div', {}, '', { parent: wrap });
    const btn = mk('div', { role: 'button' }, 'Add to chart', { parent: bar });
    const host = mk('div', {}, '', { parent: wrap });
    mk('div', { class: 'monaco-editor' }, '', { parent: host });
    return { btn };
  });
  assert.equal(res.clicked, true);
  assert.equal(btn.clicked, 1);
});

test('P3: never clicks remove / hidden / disabled buttons; reports a reason', async () => {
  const { res, btns } = await runAdd(({ mk, body }) => {
    const dlg = mk('div', { 'data-name': 'pine-dialog' }, '', { parent: body });
    const btns = [
      mk('button', {}, 'Remove from chart', { parent: dlg }),
      mk('button', {}, 'Add to chart', { parent: dlg, visible: false }),
      mk('button', {}, '加到圖表', { parent: dlg, disabled: true }),
      mk('button', { 'aria-disabled': 'true' }, 'Update on chart', { parent: dlg }),
    ];
    return { btns };
  });
  assert.equal(res.clicked, false);
  assert.match(res.reason, /找不到/);
  assert.equal(btns.reduce((n, b) => n + b.clicked, 0), 0);
  const closed = await runAdd(() => ({}), { opened: false });
  assert.deepEqual(closed.res, { clicked: false, reason: 'Pine 編輯器未開啟' });
});

test('P3: wired in the bridge dispatch table, not in the AI tool list, no Ctrl+S', () => {
  assert.match(bridgeSrc, /pine_add_to_chart: \(\) => pineAddToChart\(\),/);
  const { body } = loadAddToChart();
  assert.equal(/KeyS|ctrlKey|metaKey|'s'/.test(body), false);
  const tools = read('../../src/lib/tools.js'); // 只能出現在封鎖清單，不能宣告成 AI 工具
  assert.equal(/name: ['"]pine_add_to_chart/.test(tools), false);
  assert.match(tools, /PANEL_ONLY_ACTIONS = new Set\(\[[^\]]*'pine_add_to_chart'/);
  const agent = read('../../src/lib/agent.js');
  assert.equal(agent.includes('pine_add_to_chart'), false);
});

// ── P4／P5：側邊欄接線（原始碼檢查）──────────────────────────
const sp = read('../../src/sidepanel/sidepanel.js');
const html = read('../../sidepanel.html');
const fnBody = (name) => {
  const i = sp.indexOf(name);
  assert.ok(i >= 0, name);
  const j = sp.indexOf('\n}\n', i);
  return sp.slice(i, j);
};

test('P4: sendUserMessage starts / continues the loop at the end of every turn, inside try/catch', () => {
  const send = fnBody('async function sendUserMessage(');
  assert.match(send, /const isAutoLoop = Boolean\(options\?\.pineLoopAuto\)/);
  assert.match(send, /if \(!isAutoLoop && pineLoop\) endPineLoop\('user-message'\)/);
  assert.match(send, /await continuePineLoopAfterTurn\(\{/);
  assert.match(send, /userInterrupted: isAutoLoop && injectedTexts\.length > 0/);
  assert.match(send, /userMsg\.text = String\(options\.displayText\)/);
  assert.match(send, /userMsg\.llmText = actualPromptForLlm/);
  const cont = fnBody('async function continuePineLoopAfterTurn(');
  assert.match(cont, /shouldStartLoop\(/);
  assert.match(cont, /decideAfterTurn\(/);
  assert.match(cont, /\} catch \(err\) \{[\s\S]*endPineLoop\('error'/);
});

test('P4: check step saves a version, reads errors, adds to chart, waits (abortable), screenshots', () => {
  const chk = fnBody('async function runPineLoopCheck(');
  const order = ['readFullPineCode()', "'pine_get_errors'", 'decideAfterCheck(', 'addPineVersion(', "'pine_add_to_chart'", 'loopSleep(', 'lateErrors.length', 'autoSavePineScript(', 'captureJudgeShots(', "'get_all_study_values'", 'buildScreenshotJudgePrompt('];
  let at = -1;
  for (const s of order) {
    const k = chk.indexOf(s);
    assert.ok(k > at, `${s} in order`);
    at = k;
  }
  assert.match(chk, /loopSleep\(addInfo\.clicked \? 2500 : 600, ac\.signal\)/);
  assert.match(chk, /buildCompileFixPrompt\(/);
  assert.equal(/Ctrl\+S|KeyS|ctrlKey/.test(chk), false);
  const turn = fnBody('async function sendPineLoopTurn(');
  assert.match(turn, /await sendUserMessage\(prompt, \{/);
  assert.match(turn, /pineLoopAuto: true/);
  assert.match(turn, /displayText: buildAutoTurnLabel\(/);
  assert.match(turn, /endPineLoop\('error'/);
});

test('P4: stop cancels pending waits; mode change, new chat and session load end the loop', () => {
  const stop = fnBody('function stopGeneration(');
  assert.match(stop, /if \(pineLoop && !isGenerating\) endPineLoop\('stopped'\)/);
  const end = fnBody('function endPineLoop(');
  assert.match(end, /pineLoopAbort\.abort\(\)/);
  assert.match(end, /showDrawToast\(text/);
  assert.match(end, /saveFinalPineVersion\(st, reason\)/);
  assert.match(sp, /if \(isGenerating \|\| pineLoop\) stopGeneration\(\);/);
  assert.match(sp, /el\.stopBtn\.hidden = !\(isGenerating \|\| pineLoopBusy\)/);
  assert.match(fnBody('function renderWelcomeAndMode('), /if \(!isPine && pineLoop\) endPineLoop\('mode-changed'\)/);
  assert.match(fnBody('function startNewChat('), /if \(pineLoop\) endPineLoop\('stopped'\)/);
});

test('P5: visible tick box in Pine mode next to the composer + same pref in settings, kept in sync', () => {
  const bar = /<div id="cp-pine-loop-bar"[\s\S]*?<\/div>/.exec(html)?.[0] || '';
  assert.match(bar, /<input type="checkbox" id="cp-pine-loop-check" class="cp-checkbox" checked \/>/);
  assert.match(bar, /🔁 自動檢查迴圈 \(最多 10 輪\)/);
  assert.match(bar, /id="cp-pine-versions-btn"[^>]*>版本紀錄</);
  // inside the composer footer, before the input row
  const footer = html.slice(html.indexOf('<footer class="cp-composer">'), html.indexOf('</footer>'));
  assert.ok(footer.indexOf('id="cp-pine-loop-bar"') >= 0 && footer.indexOf('id="cp-pine-loop-bar"') < footer.indexOf('class="cp-input-row"'));
  // settings: right after #cp-pref-verify-pine
  const iV = html.indexOf('id="cp-pref-verify-pine"');
  const iL = html.indexOf('id="cp-pref-pine-loop"');
  assert.ok(iV > 0 && iL > iV && iL - iV < 900);
  assert.match(fnBody('function renderWelcomeAndMode('), /el\.pineLoopBar\.hidden = !isPine/);
  const apply = fnBody('function applyPineLoopPref(');
  assert.match(apply, /el\.pineLoopCheck\.checked = on/);
  assert.match(apply, /el\.prefPineLoop\.checked = on/);
  assert.match(apply, /endPineLoop\('disabled'\)/);
  assert.match(sp, /pineLoopBack: el\.prefPineLoop\.checked/);
  assert.match(sp, /el\.pineLoopCheck\?\.addEventListener\('change', \(\) => void setPineLoopPref\(el\.pineLoopCheck\.checked\)\)/);
  assert.match(fnBody('async function setPineLoopPref('), /savePreferences\(\{ pineLoopBack: Boolean\(on\) \}\)/);
  assert.match(sp, /pineLoopBack: true,/); // in-memory default ON
});

test('P5: version list escapes text; restore via pine_set_script; download .pine via Blob', () => {
  const r = fnBody('async function renderPineVersions(');
  assert.match(r, /escapeHtml\(time\)/);
  assert.match(r, /escapeHtml\(shortSymbol\(v\.symbol\)/);
  assert.match(r, /escapeHtml\(status\)/);
  assert.match(r, /data-ver-restore="\$\{id\}"/);
  assert.match(r, /const id = escapeHtml\(v\.id\)/);
  assert.match(r, />還原</);
  assert.match(r, />下載 \.pine</);
  assert.equal(/\$\{v\.(symbol|status|code|id)\}/.test(r), false); // no raw user text in HTML
  assert.match(fnBody('async function restorePineVersion('), /execOnChart\('pine_set_script', \{ code:/);
  const dl = fnBody('function downloadPineVersion(');
  assert.match(dl, /new Blob\(/);
  assert.match(dl, /pineVersionFilename\(v\)/);
  assert.match(fnBody('function downloadBlobFile('), /a\.download = filename/);
  assert.match(html, /id="cp-pine-versions-modal"/);
  assert.match(html, /id="cp-pine-versions-list"/);
});

// ── 修正：最後一輪也判斷（L1）、[PINE_OK] 只看第一行（L2）、重新生成自動回合不開新迴圈（L3）──

const round10 = () => ({ ...L.createLoopState({ symbol: 'A:X' }), round: 10 }); // after the 5th fix turn wrote code

test('L1: round 10 clean → judge-only turn (no round increment) → [PINE_OK] → passed', () => {
  const c = L.decideAfterCheck(round10(), { errors: [] });
  assert.equal(c.action, 'judge');
  assert.equal(c.reason, 'final-judge');
  const sent = L.autoSendState(c.state, 'final');
  assert.equal(sent.round, 10); // still 10/10, not a 11th round
  assert.equal(sent.finalJudge, true);
  const d = L.decideAfterTurn(sent, base({ symbol: 'A:X', wroteCode: false, text: '**[PINE_OK]**\n箭頭位置正確' }));
  assert.deepEqual(d, { action: 'stop', reason: 'passed' });
  assert.equal(L.loopResultText(d.reason, sent.round, sent.maxRounds), '🔁 Pine 自動檢查：第 10 輪通過 ✅');
});

test('L1: round 10 judge not OK → stop max-rounds with the judgement in the result line', () => {
  const st = L.autoSendState(L.decideAfterCheck(round10(), { errors: [] }).state, 'final');
  const d = L.decideAfterTurn(st, base({ symbol: 'A:X', wroteCode: false, text: '\n**箭頭畫在 RSI 高於 70 的地方，方向相反**\n細節…' }));
  assert.deepEqual(d, { action: 'stop', reason: 'max-rounds', detail: '箭頭畫在 RSI 高於 70 的地方，方向相反' });
  const line = L.loopResultText(d.reason, st.round, st.maxRounds, d.detail);
  assert.match(line, /已達 10 輪仍未通過，請確認：箭頭畫在 RSI 高於 70 的地方，方向相反$/);
  // [PINE_OK] only on line 2 of the final judgement is not a pass either
  assert.equal(L.decideAfterTurn(st, base({ symbol: 'A:X', wroteCode: false, text: '看起來\n[PINE_OK]' })).reason, 'max-rounds');
});

test('L1: judge-only turn that writes code anyway → stop "unverified" (code saved as a version)', () => {
  const st = L.autoSendState(L.decideAfterCheck(round10(), { errors: [] }).state, 'final');
  const d = L.decideAfterTurn(st, base({ symbol: 'A:X', wroteCode: true, text: '[PINE_OK]' }));
  assert.deepEqual(d, { action: 'stop', reason: 'unverified' });
  assert.match(L.loopResultText('unverified', 10, 10), /^🔁 Pine 自動檢查：已達 10 輪/);
  assert.ok(L.VERSION_STATUS_TEXT.unverified);
  // finalize: the new editor code differs from the loop's last version → a new entry with status unverified
  const prev = [L.makeVersionEntry({ code: 'v10', round: 10, status: 'checking', loopId: st.id, now: 1 })];
  const out = L.finalizeVersions(prev, { loopId: st.id, status: d.reason, code: 'v10-changed', round: st.round, now: 2 });
  assert.equal(out.length, 2);
  assert.equal(out[1].status, 'unverified');
  assert.equal(out[1].code, 'v10-changed');
  // and never another check / fix send after it (a stray check on a final state stops too)
  assert.equal(L.decideAfterCheck(st, { errors: [] }).action, 'stop');
});

test('L1: round 10 with compile errors → no judge turn, stop max-rounds with the errors', () => {
  const c = L.decideAfterCheck(round10(), { errors: [{ line: 7, message: 'Undeclared identifier "x"' }] });
  assert.equal(c.action, 'stop');
  assert.equal(c.reason, 'max-rounds');
  assert.equal(c.detail, '第 7 行：Undeclared identifier "x"');
  assert.match(L.loopResultText(c.reason, 10, 10, c.detail), /請確認：第 7 行：Undeclared identifier "x"$/);
  const many = Array.from({ length: 5 }, (_, i) => ({ line: i + 1, message: 'e' }));
  assert.equal(L.errorsDetail(many), '第 1 行：e；第 2 行：e；第 3 行：e；…另有 2 個');
});

test('L1: never a 11th fix send — every path after round 10 ends within one judge-only turn', () => {
  for (const judgeTurn of [
    { wroteCode: false, text: '[PINE_OK]' },
    { wroteCode: false, text: '不對' },
    { wroteCode: true, text: '' },
  ]) {
    let st = L.createLoopState({ symbol: 'A:X' });
    let fixSends = 0;
    let judgeOnly = 0;
    let d = L.decideAfterTurn(st, base({ symbol: 'A:X' }));
    for (let guard = 0; guard < 20 && d.action === 'check'; guard++) {
      const c = L.decideAfterCheck(st, { errors: [] });
      st = c.state;
      if (c.action === 'stop') break;
      const kind = c.reason === 'final-judge' ? 'final' : 'judge';
      st = L.autoSendState(st, kind);
      if (kind === 'final') judgeOnly++;
      else fixSends++;
      d = L.decideAfterTurn(st, base({ symbol: 'A:X', ...(kind === 'final' ? judgeTurn : { wroteCode: true }) }));
    }
    assert.equal(fixSends, 10, judgeTurn.text);
    assert.equal(judgeOnly, 1, judgeTurn.text);
    assert.equal(d.action, 'stop', judgeTurn.text);
  }
});

test('L1: final judge prompt / label tell the model not to change the code', () => {
  const p = L.buildScreenshotJudgePrompt({ originalRequest: 'EMA 50', round: 10, maxRounds: 10, addToChart: { clicked: true }, final: true });
  assert.match(p, /自動檢查 10\/10：最終確認/);
  assert.match(p, /不要修改程式碼/);
  assert.match(p, /第一行只寫 \[PINE_OK\]/);
  assert.equal(/直接用 pine_read_script \/ pine_edit_script 修正/.test(p), false);
  assert.match(L.buildAutoTurnLabel('final', 10, 10), /^🔁 自動檢查 10\/10・最終確認/);
  const chk = fnBody('async function runPineLoopCheck(');
  assert.match(chk, /const final = Boolean\(st\.finalJudge\)/);
  assert.match(chk, /round: final \? st\.round : st\.round \+ 1/);
  assert.match(chk, /sendPineLoopTurn\(final \? 'final' : 'judge'/);
  assert.match(chk, /endPineLoop\(dec\.reason, dec\.detail \|\| ''\)/);
  assert.match(fnBody('async function sendPineLoopTurn('), /pineLoop = autoSendState\(pineLoop, kind\)/);
  assert.match(fnBody('async function continuePineLoopAfterTurn('), /endPineLoop\(d\.reason, d\.detail \|\| ''\)/);
});

test('L2: [PINE_OK] only counts on the first non-empty line', () => {
  assert.equal(L.hasPineOkMarker('[PINE_OK]\n正確'), true); // line 1
  assert.equal(L.hasPineOkMarker('\n\n  \r\n[PINE_OK] 正確'), true); // leading blank lines ok
  assert.equal(L.hasPineOkMarker('**[PINE_OK]**'), true); // leading markdown tolerated
  assert.equal(L.hasPineOkMarker('> [pine_ok]'), true);
  assert.equal(L.hasPineOkMarker('結果如下\n[PINE_OK]'), false); // line 2 rejected
  assert.equal(L.hasPineOkMarker('讓我先讀程式碼。\n\n[PINE_OK]\n正確'), false);
  assert.equal(L.hasPineOkMarker('正確 [PINE_OK]'), false); // not at line start
  assert.equal(L.hasPineOkMarker('   '), false);
});

test('L3: regenerating an auto-check turn resends it as a plain turn and never starts a loop', () => {
  const ok = { enabled: true, mode: 'pine', outcome: 'ok', wroteCode: true };
  assert.equal(L.shouldStartLoop(ok), true);
  assert.equal(L.shouldStartLoop({ ...ok, autoReplay: true }), false);
  const regen = fnBody('async function regenerateFromUserMessage(');
  assert.match(regen, /if \(target\.autoLoop\) \{[\s\S]*retryOpts\.autoLoopReplay = true;[\s\S]*retryOpts\.displayText = target\.text/);
  const send = fnBody('async function sendUserMessage(');
  assert.match(send, /const isAutoReplay = !isAutoLoop && Boolean\(options\?\.autoLoopReplay\)/);
  assert.match(send, /if \(\(isAutoLoop \|\| isAutoReplay\) && options\?\.displayText\) \{/); // bubble keeps the short label
  assert.match(send, /autoReplay: isAutoReplay,/);
  const cont = fnBody('async function continuePineLoopAfterTurn(');
  assert.match(cont, /\{ aiMsg, turnOutcome, auto, autoReplay, startText, userInterrupted \}/);
  assert.match(cont, /shouldStartLoop\(\{[\s\S]*autoReplay,[\s\S]*\}\)/);
  // the start check comes before createLoopState, so a replay returns before any loop is created
  assert.ok(cont.indexOf('shouldStartLoop(') < cont.indexOf('createLoopState('));
});

// ── 自動儲存（每個無編譯錯的輪次）＋ 多時框截圖 ──

test('S1: save runs exactly on zero-error rounds (decideAfterCheck.save), never on an error round', () => {
  const st = L.createLoopState({ symbol: 'A:X' });
  const E = [{ line: 1, message: 'bad' }];
  const clean = L.decideAfterCheck({ ...st, round: 2 }, { errors: [] });
  assert.equal(clean.action, 'judge');
  assert.equal(clean.save, true);
  assert.equal(L.decideAfterCheck({ ...st, round: L.PINE_LOOP_MAX_ROUNDS }, { errors: [] }).save, true); // final judge round too
  const bad = L.decideAfterCheck({ ...st, round: 2 }, { errors: E });
  assert.equal(bad.action, 'fix-errors');
  assert.notEqual(bad.save, true);
  assert.notEqual(L.decideAfterCheck({ ...st, round: L.PINE_LOOP_MAX_ROUNDS }, { errors: E }).save, true); // max-rounds stop
  assert.equal(L.shouldAutoSave([]), true);
  assert.equal(L.shouldAutoSave(E), false);
});

test('S2: a failed save is non-fatal and reported in the judge prompt', () => {
  const failed = L.buildScreenshotJudgePrompt({ originalRequest: 'EMA', round: 2, save: { saved: false, reason: '找不到「儲存」按鈕' }, addToChart: { clicked: true } });
  assert.match(failed, /自動儲存/);
  assert.match(failed, /找不到「儲存」按鈕/);
  assert.match(failed, /\[PINE_OK\]/); // the judge still asks for a verdict
  const ok = L.buildScreenshotJudgePrompt({ originalRequest: 'EMA', round: 2, save: { saved: true, name: 'ChartPilot-X' }, addToChart: { clicked: true } });
  assert.match(ok, /自動儲存/);
  assert.match(ok, /ChartPilot-X/);
  assert.match(L.describeSaveResult(null), /未執行/);
  assert.match(L.autoScriptName('BINANCE:BTCUSDT', Date.UTC(2026, 0, 2, 3, 4)), /^ChartPilot-BTCUSDT-/);
  const v = L.makeVersionEntry({ code: 'x', round: 1, saved: true });
  assert.equal(v.saved, true);
  assert.equal('saved' in L.makeVersionEntry({ code: 'x', round: 1 }), false);
});

test('T1: parseLoopTimeframes — none, 1-3 valid, >3 truncated, duplicates, junk, lowercase', () => {
  assert.deepEqual(L.parseLoopTimeframes(''), []);
  assert.deepEqual(L.parseLoopTimeframes(null), []);
  assert.deepEqual(L.parseLoopTimeframes('沒有指定時框'), []);
  assert.deepEqual(L.parseLoopTimeframes('好\nTIMEFRAMES: 15'), ['15']);
  assert.deepEqual(L.parseLoopTimeframes('TIMEFRAMES: 15, 60, 240'), ['15', '60', '240']);
  assert.deepEqual(L.parseLoopTimeframes('TIMEFRAMES: 1,5,15,60,240'), ['1', '5', '15']);
  assert.deepEqual(L.parseLoopTimeframes('TIMEFRAMES: 15, 15, 60, 15'), ['15', '60']);
  assert.deepEqual(L.parseLoopTimeframes('TIMEFRAMES: 1d, junk, 60'), ['1D', '60']);
  assert.deepEqual(L.parseLoopTimeframes('TIMEFRAMES: foo, bar'), []);
  assert.deepEqual(L.parseLoopTimeframes('TIMEFRAMES：1w'), ['1W']);
  assert.equal(L.PINE_LOOP_MAX_TIMEFRAMES, 3);
});

test('T2: decideAfterTurn carries the AI-chosen timeframes; planScreenshotTimeframes puts the current one first', () => {
  const st = L.createLoopState({ symbol: 'A:X' });
  const d = L.decideAfterTurn(st, { outcome: 'ok', enabled: true, mode: 'pine', symbol: 'A:X', wroteCode: true, text: '改好了\nTIMEFRAMES: 15, 1D' });
  assert.deepEqual(d, { action: 'check', reason: 'start', timeframes: ['15', '1D'] });
  assert.deepEqual(L.planScreenshotTimeframes([], '60'), []);
  assert.deepEqual(L.planScreenshotTimeframes(['15', '60', '1D'], '60'), [
    { tf: '60', current: true },
    { tf: '15', current: false },
    { tf: '1D', current: false },
  ]);
});

test('T3: prompts mention TIMEFRAMES and auto-save; judge prompt labels the screenshots per timeframe', () => {
  const fix = L.buildCompileFixPrompt({ originalRequest: 'EMA', round: 1, errors: [{ line: 1, message: 'x' }] });
  assert.match(fix, /TIMEFRAMES:/);
  assert.match(fix, /自動.{0,6}儲存/);
  const judge = L.buildScreenshotJudgePrompt({ originalRequest: 'EMA', round: 1, addToChart: { clicked: true }, shots: [{ tf: '60', ok: true }, { tf: '15', ok: true }, { tf: '1D', ok: false }] });
  assert.match(judge, /TIMEFRAMES:/);
  assert.match(judge, /第 1 張：.*60/);
  assert.match(judge, /第 2 張：.*15/);
  assert.match(judge, /共 2 張/);
  assert.match(judge, /未能截圖/);
});

test('T4: sidepanel wiring — pine_save only when opted in; multi-TF capture restores the timeframe in finally', () => {
  const sp = readFileSync(new URL('../../src/sidepanel/sidepanel.js', import.meta.url), 'utf8');
  const body = (name) => {
    const i = sp.indexOf(name);
    assert.ok(i >= 0, name);
    return sp.slice(i, i + 3500);
  };
  assert.match(body('async function autoSavePineScript('), /execOnChart\('pine_save'/);
  const cap = body('async function captureJudgeShots(');
  assert.match(cap, /return await captureTimeframeShots\(\{[\s\S]*origTf[\s\S]*switchTo: \(tf\) => execOnChart\('set_resolution'/);
  assert.match(cap, /slice\(0, PINE_LOOP_MAX_TIMEFRAMES\)/);
  assert.equal(/finally\s*\{/.test(cap.split('\nasync function ')[0]), false); // 切回邏輯只在 captureTimeframeShots（pure，下方測試）
  // 存檔閘門一定經過 maybeAutoSave(dec, …)；sidepanel 不能直接呼叫 autoSavePineScript（除了那個閘門）
  assert.match(sp, /prefs\.pineAutoSave === true && addInfo\.clicked && lateOk \? await maybeAutoSave\(dec, \(\) => autoSavePineScript\(st\)\) : null/);
  assert.equal((sp.match(/autoSavePineScript\(/g) || []).length, 2); // 函式定義 + 閘門
  assert.equal(/if \(dec\.save\)/.test(sp), false);
  const bridge = readFileSync(new URL('../../src/content/page-bridge.js', import.meta.url), 'utf8');
  assert.match(bridge, /pine_save: \(p\) => pineSave\(p\)/);
  const toolsSrc = readFileSync(new URL('../../src/lib/tools.js', import.meta.url), 'utf8');
  assert.equal(/name: ['"]pine_save/.test(toolsSrc), false); // not an AI tool
  assert.match(toolsSrc, /PANEL_ONLY_ACTIONS = new Set\(\[[^\]]*'pine_save'/);
});

// ── 修正：D1 時框切換未 settled、D2 儲存對話框、D3 名稱覆蓋、F4 閘門 ──────────

const okSwitch = { status: 'ok', result: { settled: true } };
const unsettled = { status: 'ok', result: { settled: false } };

test('F1: resolutionsMatch — "1D" vs "D", "60" vs "60", invalid never matches', () => {
  assert.equal(L.resolutionsMatch('1D', 'D'), true);
  assert.equal(L.resolutionsMatch('d', '1D'), true);
  assert.equal(L.resolutionsMatch('1W', 'W'), true);
  assert.equal(L.resolutionsMatch('60', '60'), true);
  assert.equal(L.resolutionsMatch('4H', '240'), true);
  assert.equal(L.resolutionsMatch('60', '240'), false);
  assert.equal(L.resolutionsMatch('foo', 'foo'), false); // invalid: no match, not even with itself
  assert.equal(L.resolutionsMatch('', ''), false);
  assert.equal(L.resolutionsMatch(null, '15'), false);
});

test('F1: bridge tfKey/sameResolution (page-bridge.js, loaded from source) agree with resolutionsMatch', () => {
  const a = bridgeSrc.indexOf('// PURE-TF-BEGIN');
  const b = bridgeSrc.indexOf('// PURE-TF-END');
  assert.ok(a > 0 && b > a);
  const { tfKey, sameResolution } = new Function(`${bridgeSrc.slice(a, b)}\nreturn { tfKey, sameResolution };`)();
  const pairs = [['1D', 'D'], ['1W', 'W'], ['d', '1D'], ['60', '60'], ['4H', '240'], ['60', '240'], ['foo', 'foo'], ['', ''], [15, '15'], ['1M', 'M'], ['5S', '5s']];
  for (const [x, y] of pairs) assert.equal(sameResolution(x, y), L.resolutionsMatch(x, y), `${x} vs ${y}`);
  assert.equal(tfKey('foo'), '');
  assert.match(bridgeSrc, /const resOk = sameResolution\(widget\.getResolution\(\), target\)/);
  assert.equal(/String\(widget\.getResolution\(\)\) === target/.test(bridgeSrc), false);
});

test('F1: isSwitchSettled / shotEntry — only settled:true counts, an unsettled shot is never labelled captured', () => {
  assert.equal(L.isSwitchSettled(okSwitch), true);
  assert.equal(L.isSwitchSettled(unsettled), false);
  assert.equal(L.isSwitchSettled({ status: 'ok', result: {} }), false);
  assert.equal(L.isSwitchSettled({ status: 'error', result: { settled: true } }), false);
  assert.equal(L.isSwitchSettled(null), false);
  assert.deepEqual(L.shotEntry('60', { switchOk: false, captured: true }), { tf: '60', ok: false });
  assert.deepEqual(L.shotEntry('60', { captured: true }), { tf: '60', ok: true });
  assert.deepEqual(L.shotEntry('60', { captured: false }), { tf: '60', ok: false });
});

function fakeChart({ origTf = '15', results = {}, captureFails = false, throwOnCapture = false } = {}) {
  const calls = [];
  let n = 0;
  return {
    calls,
    switchTo: async (tf) => {
      calls.push(tf);
      return results[tf] || okSwitch;
    },
    capture: async () => {
      if (throwOnCapture) throw new Error('boom');
      return captureFails ? null : `img${++n}`;
    },
    origTf,
  };
}

test('F1/F4: captureTimeframeShots — unsettled switch is dropped + labelled ok:false; judge prompt does not claim that TF', async () => {
  const c = fakeChart({ results: { '60': unsettled } });
  const plan = L.planScreenshotTimeframes(['15', '60', '1D'], '15');
  const out = await L.captureTimeframeShots({ plan, origTf: c.origTf, switchTo: c.switchTo, capture: c.capture });
  assert.deepEqual(out.shots, [{ tf: '15', ok: true }, { tf: '60', ok: false }, { tf: '1D', ok: true }]);
  assert.equal(out.images.length, 2); // no screenshot taken for the unsettled TF
  assert.deepEqual(c.calls, ['60', '1D', '15']); // 15 is live → no switch; restore at the end
  const prompt = L.buildScreenshotJudgePrompt({ originalRequest: 'x', round: 1, addToChart: { clicked: true }, screenshotOk: true, shots: out.shots, save: { saved: true } });
  assert.match(prompt, /共 2 張/);
  assert.match(prompt, /第 1 張：.*15/);
  assert.match(prompt, /第 2 張：.*日/);
  assert.doesNotMatch(prompt, /第 \d 張：[^\n]*60/);
  assert.match(prompt, /60.*未能截圖/);
});

test('F1: after an unsettled switch the chart TF is unknown → next item switches again, even back to the original TF', async () => {
  const c = fakeChart({ results: { '60': unsettled } });
  const out = await L.captureTimeframeShots({ plan: [{ tf: '60' }, { tf: '15' }], origTf: '15', switchTo: c.switchTo, capture: c.capture });
  assert.deepEqual(c.calls, ['60', '15', '15']); // switch to 60 (fail), switch to 15 (explicit), restore
  assert.deepEqual(out.shots, [{ tf: '60', ok: false }, { tf: '15', ok: true }]);
});

test('F4: captureTimeframeShots — restores the original TF in finally (error, abort, retry); no switch → no restore', async () => {
  // capture throws after a switch → still restored
  let c = fakeChart({ throwOnCapture: true });
  await assert.rejects(L.captureTimeframeShots({ plan: [{ tf: '60' }], origTf: '15', switchTo: c.switchTo, capture: c.capture }), /boom/);
  assert.deepEqual(c.calls, ['60', '15']);
  // aborted right after the switch → still restored
  c = fakeChart();
  let alive = true;
  const out = await L.captureTimeframeShots({
    plan: [{ tf: '60' }, { tf: '1D' }],
    origTf: '15',
    switchTo: async (tf) => {
      c.calls.push(tf);
      if (tf === '60') alive = false;
      return okSwitch;
    },
    capture: c.capture,
    alive: () => alive,
  });
  assert.deepEqual(c.calls, ['60', '15']);
  assert.deepEqual(out.shots, []);
  // restore fails once → one retry; fails twice → onRestoreFail called
  const seq = [];
  let fails = 0;
  await L.captureTimeframeShots({
    plan: [{ tf: '60' }], origTf: '15', capture: async () => 'i',
    switchTo: async (tf) => { seq.push(tf); if (tf === '15') { fails++; return { status: 'error' }; } return okSwitch; },
    onRestoreFail: (tf) => seq.push(`fail:${tf}`),
  });
  assert.deepEqual(seq, ['60', '15', '15', 'fail:15']);
  assert.equal(fails, 2);
  // current TF only → never switches, never restores
  c = fakeChart();
  const only = await L.captureTimeframeShots({ plan: [{ tf: '15' }], origTf: '15', switchTo: c.switchTo, capture: c.capture });
  assert.deepEqual(c.calls, []);
  assert.deepEqual(only.shots, [{ tf: '15', ok: true }]);
});

test('F4: maybeAutoSave — saves only when decideAfterCheck says save; compile-error round never saves', async () => {
  let saves = 0;
  const saveFn = async () => { saves++; return { saved: true }; };
  const st = L.createLoopState({ originalRequest: 'x' });
  const clean = L.decideAfterCheck(st, { errors: [] });
  assert.equal(clean.save, true);
  assert.deepEqual(await L.maybeAutoSave(clean, saveFn), { saved: true });
  assert.equal(saves, 1);
  const dirty = L.decideAfterCheck(L.createLoopState({ originalRequest: 'x' }), { errors: [{ line: 1, message: 'bad' }] });
  assert.equal(await L.maybeAutoSave(dirty, saveFn), null);
  assert.equal(await L.maybeAutoSave(undefined, saveFn), null);
  assert.equal(await L.maybeAutoSave({ save: 'yes' }, saveFn), null);
  assert.equal(saves, 1);
});

function loadSaveHelpers() {
  const a = bridgeSrc.indexOf('// PURE-HELPERS-BEGIN');
  const b = bridgeSrc.indexOf('// PURE-HELPERS-END');
  assert.ok(a > 0 && b > a);
  const re = /const RE_DEFAULT_NAME = [^;]+;/.exec(bridgeSrc)[0];
  return new Function(`${re}\n${bridgeSrc.slice(a, b)}\nreturn { isSaveDialogText, shouldFillName, isPreexistingDialog, RE_DEFAULT_NAME };`)();
}

test('F3: shouldFillName — only empty or a whole-value default name is overwritten', () => {
  const { shouldFillName } = loadSaveHelpers();
  for (const v of ['', '   ', 'Untitled', 'untitled 2', 'Untitled2', 'My script', 'My script 12', '我的腳本', '我的腳本 3', '未命名', '我的指標', '我的策略 2', null, undefined]) {
    assert.equal(shouldFillName(v, 'ChartPilot-BTC'), true, JSON.stringify(v));
  }
  for (const v of ['My script for gold', 'BTC strat', 'Untitled strategy v2', 'my script copy', '我的腳本黃金', 'ChartPilot-ETH-2024', 'My script 2 final']) {
    assert.equal(shouldFillName(v, 'ChartPilot-BTC'), false, v);
  }
  assert.equal(shouldFillName('', ''), false); // nothing to fill with
  assert.equal(shouldFillName('Untitled', '  '), false);
  assert.match(bridgeSrc, /if \(shouldFillName\(cur, name\)\) setNativeValue\(input, name\)/);
});

test('F2: isSaveDialogText — save/name dialogs qualify, alert & other dialogs do not', () => {
  const { isSaveDialogText } = loadSaveHelpers();
  for (const t of ['Save Script Script name Save Cancel', '儲存腳本 腳本名稱', '保存脚本 名称', '存檔 名稱 儲存 取消', 'Script name']) {
    assert.equal(isSaveDialogText(t), true, t);
  }
  for (const t of ['Create alert Alert name Create', '建立警報 名稱 建立', 'Save as template Template name', 'Add symbol to watchlist Name', 'Save chart layout Name', '設定 時框 確定', '', null]) {
    assert.equal(isSaveDialogText(t), false, String(t));
  }
});

test('F2: isPreexistingDialog — same node, ancestor or descendant of a pre-open dialog is skipped; a new one is not', () => {
  const { isPreexistingDialog } = loadSaveHelpers();
  const mk = (kids = []) => ({ kids, contains(x) { return this.kids.includes(x) || this.kids.some((k) => k.contains && k.contains(x)); } });
  const inner = mk();
  const alertDlg = mk([inner]);
  const fresh = mk();
  assert.equal(isPreexistingDialog(alertDlg, [alertDlg]), true);
  assert.equal(isPreexistingDialog(inner, new Set([alertDlg])), true);
  assert.equal(isPreexistingDialog(mk([alertDlg]), [alertDlg]), true);
  assert.equal(isPreexistingDialog(fresh, new Set([alertDlg])), false);
  assert.equal(isPreexistingDialog(fresh, undefined), false);
});

test('F2: page-bridge pineSave snapshots dialogs before clicking and never fills a rejected dialog', () => {
  const i = bridgeSrc.indexOf('async function pineSave(');
  const body = bridgeSrc.slice(i, i + 2600);
  const snap = body.indexOf('preexisting: visibleDialogs()');
  const click = body.indexOf('found.btn.click()');
  assert.ok(snap > 0 && click > snap, 'snapshot must come before the click');
  assert.ok(body.indexOf('sendCtrlS()') > snap);
  assert.match(bridgeSrc, /findSaveDialog\(state\.preexisting\)/);
  const w = bridgeSrc.slice(bridgeSrc.indexOf('async function waitSaveEvidence('), bridgeSrc.indexOf('async function pineSave('));
  // the rejected branch returns before confirmSaveDialog is reached
  assert.ok(w.indexOf('!dlg.qualifies') > 0 && w.indexOf('!dlg.qualifies') < w.indexOf('confirmSaveDialog('));
  assert.equal((body.match(/if \(r\.rejected\) return fail\(r\.reason, via\)/g) || []).length, 2);
});

test('F2: findSaveDialog (page-bridge source, fake DOM) skips dialogs open before the save, rejects non-save dialogs', () => {
  const a = bridgeSrc.indexOf('// PURE-HELPERS-BEGIN');
  const b = bridgeSrc.indexOf('function setNativeValue(');
  const re = /const RE_DEFAULT_NAME = [^;]+;/.exec(bridgeSrc)[0];
  const mkInput = () => ({ offsetParent: {}, value: '', getAttribute: () => null });
  const mkDlg = (text, attrs = {}) => {
    const input = mkInput();
    return {
      input,
      offsetParent: {},
      textContent: text,
      getAttribute: (k) => attrs[k] ?? null,
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === 'input' ? [input] : []),
      contains: () => false,
    };
  };
  const run = (dialogs, pre) => {
    const document = { querySelectorAll: () => dialogs };
    const fn = new Function('document', 'SAVE_DIALOG_SELECTORS', `${re}\n${bridgeSrc.slice(a, b)}\nreturn { findSaveDialog, visibleDialogs };`);
    return fn(document, '[role="dialog"]');
  };
  const alertDlg = mkDlg('Create alert Alert name Create'); // open before the save was triggered
  const saveDlg = mkDlg('Save Script Script name Save Cancel');
  const otherNew = mkDlg('Create alert Alert name Create');
  // 1) alert dialog open before the save: snapshot it → ignored, nothing returned
  let h = run([alertDlg]);
  const pre = h.visibleDialogs();
  assert.equal(pre.length, 1);
  assert.equal(h.findSaveDialog(pre), null);
  // 2) a save dialog appears next to it → that one is returned (qualifies)
  h = run([alertDlg, saveDlg]);
  const f = h.findSaveDialog(pre);
  assert.ok(f && f.qualifies && f.dlg === saveDlg);
  // 3) without the snapshot the old alert dialog would be rejected by the text check (qualifies:false) — never filled
  h = run([alertDlg]);
  const g = h.findSaveDialog([]);
  assert.ok(g && g.qualifies === false);
  // 4) a NEW dialog that does not look like a save dialog → rejected, not qualifying
  h = run([alertDlg, otherNew]);
  const r = h.findSaveDialog(pre);
  assert.ok(r && r.qualifies === false && r.dlg === otherNew);
  // 5) nothing visible → null
  assert.equal(run([]).findSaveDialog([]), null);
});

// ── 驗收後的修正：自動儲存不覆蓋別的腳本、儲存鈕範圍、加入圖表後的錯誤 ──

function saveBridge(start, name = '') {
  const cut = (a, b) => {
    const i = bridgeSrc.indexOf(a);
    const j = bridgeSrc.indexOf(b, i);
    assert.ok(i >= 0 && j > i, a);
    return bridgeSrc.slice(i, j);
  };
  const st = { value: start, name, scopes: [], page: {}, keys: 0 };
  const ta = { dispatchEvent: (e) => { if (e.type === 'keydown') st.keys++; } };
  const ed = { getValue: () => st.value, setValue: (v) => { st.value = v; }, focus() {}, getDomNode: () => ({ querySelector: () => ta }) };
  const document = { querySelectorAll: (s) => st.page[s] || [], querySelector: () => null, body: {}, activeElement: null };
  const fns = new Function(
    'window', 'document', 'ensurePineOpen', 'pineEditorState', 'pineEditor', 'itemText', 'addToChartScopes', 'sleep', 'KeyboardEvent', 'Event',
    cut('  // ── 自動儲存的防覆寫追蹤', '  function applyEdits(') + cut('  // ── pine_save：', '  async function pineSave(') +
      cut('  async function pineSave(', '\n  }\n') + '\n  }\nreturn { writeIntoEditor, pineSave, findSaveButton, autoSaveBlockReason, trackSaved };'
  )({}, document, async () => ({ opened: true }), () => ({ script_name: st.name }), () => ed, (e) => e.text || '', () => st.scopes, async () => {},
    class { constructor(type, init) { Object.assign(this, init, { type }); } }, class {});
  return { st, ed, ...fns, write: (code, edit) => fns.writeIntoEditor(ed, code, edit), reason: () => fns.autoSaveBlockReason(st.value) };
}
const pine = (title, ...body) => ['//@version=6', `indicator("${title}")`, ...body, 'a = 1', 'b = 2', 'c = 3', 'plot(close)'].join('\n');

test('autosave refuses when the AI replaced another open script, and sends no click or key', async () => {
  for (const name of ['', 'My Great Indicator']) {
    const b = saveBridge(pine('My Great Indicator'), name);
    b.write(pine('RSI'));
    const r = await b.pineSave({ name: 'ChartPilot-X' });
    assert.equal(r.saved, false);
    assert.match(r.reason, /My Great Indicator/);
    assert.equal(b.st.keys, 0);
    // 之後 AI 或使用者再修改，仍然不能存
    b.write(pine('RSI', 'd = 4'), true);
    assert.notEqual(b.reason(), '');
    b.st.value = pine('RSI', 'e = 5');
    b.write(pine('RSI', 'f = 6'));
    assert.notEqual(b.reason(), '', name);
  }
});

test('autosave is allowed for the same script, an edited title and a blank new script', async () => {
  const same = saveBridge(pine('SMC'));
  same.write(pine('SMC', 'd = 4'));
  assert.equal(same.reason(), '');
  await same.pineSave({ name: 'n' });
  assert.equal(same.st.keys > 0, true);
  const edit = saveBridge(pine('SMC v1'));
  edit.write(pine('SMC v2'), true);
  assert.equal(edit.reason(), '');
  for (const blank of ['', '//@version=6\nindicator("My script")\nplot(close)']) {
    const b = saveBridge(blank);
    b.write(pine('RSI'));
    b.write(pine('RSI 2'));
    assert.equal(b.reason(), '');
    // 存過之後就是一支真正的腳本：下一個不同的腳本不能存到它上面
    b.st.scopes = [];
    b.trackSaved(b.st.value);
    b.write(pine('MACD'));
    assert.match(b.reason(), /RSI 2/);
  }
});

test('autosave refuses when the tracking is missing or the user opened another script since', () => {
  const b = saveBridge(pine('SMC'));
  assert.notEqual(b.reason(), '');
  b.write(pine('SMC', 'd = 4'));
  b.st.value = pine('Other');
  assert.notEqual(b.reason(), '');
});

test('the chart-layout Save button is never used; one inside the Pine editor is', () => {
  const btn = (attrs, text = 'Save', toolbar = false) => {
    const el = { offsetParent: {}, disabled: false, text, getAttribute: (n) => attrs[n] ?? null, closest: (s) => (/header-toolbar/.test(s) ? (toolbar ? el : null) : el) };
    return el;
  };
  const scope = (el) => ({ querySelectorAll: () => [el] });
  const b = saveBridge(pine('SMC'));
  const layout = btn({ 'data-name': 'save' });
  b.st.page = { '[data-name="save"]': [layout], '[data-qa-id="save"]': [layout] };
  assert.equal(b.findSaveButton(), null);
  b.st.scopes = [scope(btn({ 'data-name': 'save', 'aria-label': 'Save layout' }))];
  assert.equal(b.findSaveButton(), null);
  b.st.scopes = [scope(btn({ 'data-name': 'save' }, 'Save', true))];
  assert.equal(b.findSaveButton(), null);
  const good = btn({ 'data-name': 'save' });
  b.st.scopes = [scope(good)];
  assert.equal(b.findSaveButton().btn, good);
});

test('the loop re-reads errors after add-to-chart and still recognises repeated ones', () => {
  const sp = readFileSync(new URL('../../src/sidepanel/sidepanel.js', import.meta.url), 'utf8');
  const i = sp.indexOf('async function runPineLoopCheck(');
  const body = sp.slice(i, sp.indexOf('async function autoSavePineScript(', i));
  const add = body.indexOf("'pine_add_to_chart'");
  const late = body.indexOf("'pine_get_errors'", add);
  assert.ok(add > 0 && late > add && body.indexOf('captureJudgeShots(', late) > late);
  assert.match(body, /decideAfterCheck\(before, \{ errors: lateErrors \}\)/);
  const E = [{ line: 1, message: 'Compiled code contains too many tokens: 101000. The limit is 100256' }];
  const s0 = L.createLoopState({ symbol: 'A:X' });
  const first = L.decideAfterCheck(s0, { errors: E });
  assert.equal(first.action, 'fix-errors');
  assert.equal(L.decideAfterCheck(first.state, { errors: E }).reason, 'same-errors');
});

test('autosave: a shared default title is no proof of the same script; a whole-text edit counts as a replacement', () => {
  const body = Array.from({ length: 20 }, (_, i) => `x${i} = close + ${i}`);
  const generic = saveBridge(pine('My script', ...body));
  generic.write(pine('My script', 'z = 9'));
  assert.notEqual(generic.reason(), '');
  const swap = saveBridge(pine('SMC', ...body));
  swap.write(['//@version=6', 'strategy("MACD")', 'm = ta.macd(close, 12, 26, 9)', 'plot(m)'].join('\n'), true);
  assert.match(swap.reason(), /SMC/);
});

test('autosave to TradingView is opt-in: default OFF, only an explicit true turns it on', async () => {
  assert.equal((await S.getPreferences()).pineAutoSave, false);
  assert.equal((await S.savePreferences({ pineAutoSave: true })).pineAutoSave, true);
  assert.equal((await S.savePreferences({ pineLoopBack: true })).pineAutoSave, true);
  assert.equal((await S.savePreferences({ pineAutoSave: 'yes' })).pineAutoSave, false);
  const html = readFileSync(new URL('../../sidepanel.html', import.meta.url), 'utf8');
  assert.match(html, /id="cp-pref-pine-autosave" class="cp-checkbox" \/>/);
});
