// S9：「模擬交易」分頁（paper-panel.js）。假 DOM、假儲存，真的 paper runtime 與真的 monitor。
// Run: node --test tests/ext/paper-panel.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const P = await import('../../src/lib/paper/tools.js');
const S = await import('../../src/lib/paper/store.js');
const E = await import('../../src/lib/paper/engine.js');
const M = await import('../../src/lib/monitor.js');
const U = await import('../../src/sidepanel/paper-panel.js');

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const STEP = 3600;
const T0 = 1_700_000_000;
const bt = (i) => T0 + i * STEP;
const mk = (rows) => rows.map(([open, high, low, close], i) => ({ time: bt(i), open, high, low, close }));
const FLAT = [100, 101, 99, 100];
const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function fakeStorage() {
  const data = {};
  const listeners = new Set();
  return {
    data,
    onChanged: { addListener: (f) => listeners.add(f), removeListener: (f) => listeners.delete(f) },
    async get(key) {
      return key in data ? { [key]: copy(data[key]) } : {};
    },
    async set(o) {
      for (const [k, v] of Object.entries(o)) {
        data[k] = copy(v);
        for (const f of listeners) f({ [k]: { newValue: copy(v) } }, 'local');
      }
    },
  };
}

// ── 假 DOM ──
class El {
  constructor(tag, doc) {
    Object.assign(this, { tagName: tag, ownerDocument: doc, parentElement: null, children: [], listeners: {}, attrs: {}, className: '', textContent: '', value: '', checked: false, disabled: false, hidden: false });
  }
  set innerHTML(_) {
    throw new Error('innerHTML is not allowed');
  }
  get classList() {
    const list = () => this.className.split(' ').filter(Boolean);
    return {
      contains: (c) => list().includes(c),
      add: (c) => (this.className = [...new Set([...list(), c])].join(' ')),
      remove: (c) => (this.className = list().filter((x) => x !== c).join(' ')),
    };
  }
  append(...kids) {
    for (const k of kids) k.parentElement = this;
    this.children.push(...kids);
  }
  replaceChildren(...kids) {
    this.children = [];
    this.append(...kids);
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  addEventListener(type, f) {
    (this.listeners[type] ||= []).push(f);
  }
  fire(type) {
    for (let n = this; n; n = type === 'click' ? n.parentElement : null) {
      for (const f of n.listeners[type] || []) f({ type, target: this });
    }
  }
  click() {
    this.fire('click');
  }
}

const walk = (e) => [e, ...e.children.flatMap(walk)];
const textOf = (e) => (e.hidden ? '' : [e.textContent, ...e.children.map(textOf)].filter(Boolean).join('\n'));

function fakeDoc() {
  const doc = { activeElement: null, createElement: (tag) => new El(tag, doc) };
  const root = new El('body', doc);
  const make = (tag, id, className = '') => Object.assign(new El(tag, doc), { id, className });
  const tabs = make('div', 'cp-settings-tabs');
  for (const s of ['api', 'personal']) tabs.append(make('button', `cp-stab-${s}`, 'cp-settings-tab'));
  const bodyEl = make('div', 'body');
  bodyEl.append(make('div', 'cp-settings-pane-api', 'cp-settings-pane'), make('div', 'cp-settings-pane-personal', 'cp-settings-pane'));
  root.append(tabs, bodyEl, make('button', 'cp-test-api-btn'));
  doc.getElementById = (id) => walk(root).find((e) => e.id === id) || null;
  return doc;
}

// ── 組裝 ──
function makeRig() {
  const storage = fakeStorage();
  const clock = { t: bt(0) };
  const rt = P.createPaperRuntime({ storage, now: () => clock.t });
  const sync = (rows, symbol = 'X') => {
    clock.t = bt(rows.length - 1) + 10;
    return rt.sync({ symbol, interval: '60', bars: mk(rows), nowSec: clock.t });
  };
  const place = async (extra = {}) => {
    const args = { side: 'long', type: 'market', qty: 1, stop_loss: 90, take_profit: 130, method: 'sr', setup: 'test', ...extra };
    const out = await (await rt.turnContext()).exec('paper_place_order', args);
    assert.equal(out.status, 'ok', out.result.error);
  };
  return { storage, clock, rt, sync, place };
}

/** X：一筆停損交易 + 一個持倉；Y：持倉；Z：掛單 */
async function richRig() {
  const rig = makeRig();
  const { sync, place } = rig;
  const rows = [FLAT, FLAT, FLAT];
  await sync(rows);
  await place();
  await sync([...rows, FLAT]);
  await sync([...rows, FLAT, [100, 101, 85, 95], FLAT]);
  await place({ setup: '<img src=x onerror=alert(1)>' });
  await sync([...rows, FLAT, [100, 101, 85, 95], FLAT, FLAT]);
  await sync(rows, 'Y');
  await place();
  await sync([...rows, FLAT], 'Y');
  await sync(rows, 'Z');
  await place({ type: 'limit', price: 95 });
  const s = await rig.rt.getAccount();
  assert.deepEqual([s.trades.length, s.positions.length, s.orders.filter((o) => o.status === 'open').length], [1, 2, 1]);
  return rig;
}

async function mount(rig, { bar = { symbol: 'X', interval: '60', time: bt(9), close: 111 }, answers = true } = {}) {
  const doc = fakeDoc();
  const calls = [];
  const confirms = [];
  const execOnChart = async (tool, params) => {
    calls.push([tool, params]);
    if (!bar) return { status: 'error', result: { error: 'no chart' } };
    const { symbol, interval, ...rest } = bar;
    return { status: 'ok', result: { symbol, interval, bars: [rest] } };
  };
  const monitor = M.createMonitor({ storage: fakeStorage(), paper: rig.rt, execOnChart });
  const panel = U.initPaperPanel({
    runtime: rig.rt,
    monitor,
    execOnChart,
    doc,
    confirm: (text) => {
      confirms.push(text);
      return typeof answers === 'function' ? answers(text) : answers;
    },
  });
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await panel.idle();
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  await settle();
  const press = async (el) => {
    el.click();
    await settle();
  };
  const change = async (el, value) => {
    if (typeof value === 'boolean') el.checked = value;
    else {
      el.value = value;
      el.fire('input');
    }
    el.fire('change');
    await settle();
  };
  return { doc, panel, ui: panel.ui, monitor, calls, confirms, settle, press, change };
}

test('S9-A: balance, equity, positions, orders, fills, trades and stats are shown', async () => {
  const rig = await richRig();
  const { panel, ui } = await mount(rig);
  const s = await rig.rt.getAccount();
  assert.ok(textOf(ui.summary).includes(U.money(s.balance)));
  assert.ok(textOf(ui.summary).includes(U.money(E.getEquity(s))));
  assert.match(textOf(ui.positions), /停損 90 · 停利 130/);
  assert.match(textOf(ui.positions), /未實現 [+-]?\d+\.\d\d/);
  assert.match(textOf(ui.orders), /Z 60 · 多 · 限價單/);
  assert.match(textOf(ui.fills), /出場/);
  assert.match(textOf(ui.trades), /停損[\s\S]*損益 -\d+\.\d\d · -\d+\.\d\dR/);
  assert.match(textOf(ui.stats), /全部[\s\S]*1 筆 · 勝率 0%[\s\S]*支撐壓力/);
  assert.equal(panel.pane.parentElement.id, 'body');
});

test('S9-A: unrealized uses the engine formula; only the last 50 fills and trades, newest first', async () => {
  const s = E.createAccount({ now: T0, settings: { pointValue: { ES: 50 } } });
  s.positions.push({ symbol: 'ES', interval: '60', side: 'short', qty: 2, entry: 100, mark: 98, fees: 3, stopLoss: 110, takeProfit: null });
  assert.equal(U.positionRows(s)[0].value, '未實現 +197.00');
  s.fills = Array.from({ length: 60 }, (_, i) => ({ symbol: `F${i}`, interval: '1', side: 'long', role: 'entry', qty: 1, price: 1, fee: 0, time: T0 + i }));
  s.trades = Array.from({ length: 60 }, (_, i) => ({ symbol: `T${i}`, interval: '1', side: 'long', pnl: 1, r: 1, method: 'sr', reason: 'target', exitTime: T0 + i }));
  assert.equal(U.fillRows(s).length, 50);
  assert.match(U.fillRows(s)[0].title, /^F59 /);
  assert.equal(U.tradeRows(s).length, 50);
  assert.match(U.tradeRows(s)[0].title, /^T59 /);
});

test('S9-A: the panel refreshes by itself when the stored account changes', async () => {
  const rig = makeRig();
  const { ui, settle } = await mount(rig);
  assert.match(textOf(ui.positions), /目前沒有持倉/);
  await rig.sync([FLAT, FLAT, FLAT]);
  await rig.place();
  await rig.sync([FLAT, FLAT, FLAT, FLAT]);
  await settle();
  assert.match(textOf(ui.positions), /X 60 · 多 1/);
});

test('S9-B: auto-trading and screenshot switches go to the monitor config, both off by default', async () => {
  const { ui, monitor, change } = await mount(makeRig());
  assert.deepEqual([ui.auto.checked, ui.shot.checked], [false, false]);
  await change(ui.auto, true);
  await change(ui.shot, true);
  assert.deepEqual([monitor.getConfig().paperAuto, monitor.getConfig().attachShot], [true, true]);
  await change(ui.auto, false);
  assert.equal(monitor.getConfig().paperAuto, false);
});

test('S9-B: pause and resume; flatten and reset ask first and do nothing when refused', async () => {
  const rig = await richRig();
  let yes = false;
  const { ui, press, confirms } = await mount(rig, { answers: () => yes });
  await press(ui.pause);
  assert.equal((await rig.rt.getAccount()).paused, true);
  assert.equal(ui.pause.textContent, '恢復交易');
  await press(ui.pause);
  assert.equal((await rig.rt.getAccount()).paused, false);
  assert.equal(ui.pause.textContent, '暫停交易');

  const before = copy(await rig.rt.getAccount());
  await press(ui.flatten);
  await press(ui.reset);
  assert.equal(confirms.length, 2);
  assert.deepEqual(await rig.rt.getAccount(), before);

  yes = true;
  await press(ui.flatten);
  const flat = await rig.rt.getAccount();
  assert.deepEqual([flat.positions.length, flat.paused, flat.userPaused], [0, true, true]); // 先暫停，AI 不能立刻又下單
  await press(ui.pause);
  await press(ui.reset);
  assert.equal((await rig.rt.getAccount()).trades.length, 0);
  assert.equal(ui.msg.textContent, '模擬帳戶已重置。');
});

test('S9-B: settings go through updateSettings; initial balance applies only on reset', async () => {
  const rig = makeRig();
  const { ui, change, press } = await mount(rig);
  for (const [key, value] of [['feePct', '0'], ['slippagePct', '0.1'], ['maxRiskPct', '1.5'], ['autoPauseDdPct', '15']]) {
    await change(ui.inputs[key], value);
    assert.equal((await rig.rt.getAccount()).settings[key], Number(value), key);
    assert.equal(ui.inputs[key].value, value, key);
  }
  await change(ui.inputs.initialBalance, '5000');
  assert.equal((await rig.rt.getAccount()).initialBalance, 10000);
  await press(ui.reset);
  const s = await rig.rt.getAccount();
  assert.deepEqual([s.initialBalance, s.balance, s.settings.maxRiskPct], [5000, 5000, 1.5]);
  assert.equal(ui.inputs.initialBalance.value, '5000');
});

test('S9-C: one runtime, given to createMonitor and the panel only; export/import is mounted', async () => {
  const src = read('src/sidepanel/sidepanel.js');
  assert.equal(src.split('createPaperRuntime()').length - 1, 1);
  const monitorCall = src.slice(src.indexOf('monitor = createMonitor({'), src.indexOf('monitor.subscribe(renderMonitorStatus)'));
  assert.match(monitorCall, /paper: paperRuntime,/);
  assert.match(src, /initPaperPanel\(\{ runtime: paperRuntime, monitor, execOnChart \}\)/);
  assert.equal(src.split('paperRuntime').length - 1, 3, 'declaration, createMonitor, panel: chat turns never see it');
  assert.doesNotMatch(src, /\bpaper:(?! paperRuntime)|paperRuntime\.sync/);
  assert.doesNotMatch(read('src/sidepanel/paper-panel.js'), /\.sync\(\{/);

  const { panel } = await mount(makeRig());
  const labels = walk(panel.pane).map((e) => e.textContent);
  assert.ok(labels.includes('匯出帳戶') && labels.includes('匯入帳戶'));
});

test('S9-F: says so when auto-trading is on while the monitor is off; simulated money is stated', async () => {
  const { ui, panel, change, press } = await mount(makeRig());
  await press(panel.tab);
  assert.equal(ui.autoNote.hidden, true);
  await change(ui.auto, true);
  assert.equal(ui.autoNote.hidden, false);
  assert.match(ui.autoNote.textContent, /市場監控目前關閉/);
  await change(ui.auto, false);
  assert.equal(ui.autoNote.hidden, true);
  assert.equal(U.autoNote({ config: { paperAuto: true }, enabled: true }, { paused: false }), '');

  assert.match(textOf(panel.pane), /模擬資金，不是真實下單/);
  const state = E.createAccount({ now: T0 });
  assert.match(U.flattenConfirmText(state, null), /模擬資金，不會送出任何真實訂單/);
  assert.match(U.resetConfirmText(1000, false), /模擬資金/);
});

test('S9-F: monitor paperError is shown', () => {
  const doc = fakeDoc();
  let listener;
  const status = { enabled: true, config: { paperAuto: true }, paperError: null };
  const monitor = { getStatus: () => status, subscribe: (f) => (listener = f), setConfig: async () => ({ ok: true }) };
  const panel = U.initPaperPanel({ runtime: makeRig().rt, monitor, doc });
  assert.equal(panel.ui.paperError.hidden, true);
  listener({ ...status, paperError: { text: '圖表切換了', at: T0 * 1000 } });
  assert.equal(panel.ui.paperError.hidden, false);
  assert.match(panel.ui.paperError.textContent, /同步失敗.*圖表切換了/);
});

test('S9-G: flatten prices only the chart symbol live; the confirm text names the others', async () => {
  const rig = await richRig();
  const { ui, press, confirms, calls } = await mount(rig);
  await press(ui.flatten);
  assert.deepEqual(calls[0], ['get_ohlcv_bars', { count: 1, for_sync: true }]);
  assert.match(confirms[0], /以圖表目前價格平倉：X@111/);
  assert.match(confirms[0], /最後已知價格平倉（不是現在的市價）：Y@100/);
  assert.match(confirms[0], /取消 1 張掛單/);
  const s = await rig.rt.getAccount();
  const exit = (sym) => s.trades.filter((t) => t.symbol === sym).at(-1).exit;
  assert.ok(Math.abs(exit('X') - 111) < 0.1, `X ${exit('X')}`);
  assert.ok(Math.abs(exit('Y') - 100) < 0.1, `Y ${exit('Y')}`);
  assert.match(ui.msg.textContent, /沒有即時價.*Y@100/);
});

test('S9-G: a replayed (older) chart bar or an unreadable chart is not used as the live price', async () => {
  for (const bar of [{ symbol: 'X', interval: '60', time: bt(1), close: 55 }, { symbol: 'X', interval: '15', time: bt(1), close: 55 }, null]) {
    const rig = await richRig();
    const { ui, press, confirms } = await mount(rig, { bar });
    await press(ui.flatten);
    assert.doesNotMatch(confirms[0], /圖表目前價格/);
    assert.match(confirms[0], /X@100、Y@100/);
    assert.equal((await rig.rt.getAccount()).positions.length, 0);
  }
});

test('S9-H: after an automatic pause the resume button says the drawdown restarts', async () => {
  const rig = makeRig();
  await rig.rt.updateSettings({ autoPauseDdPct: 0.05 });
  const rows = [FLAT, FLAT, FLAT];
  await rig.sync(rows);
  await rig.place();
  await rig.sync([...rows, FLAT]);
  await rig.sync([...rows, FLAT, [100, 101, 85, 95], FLAT]);
  assert.equal((await rig.rt.getAccount()).autoPaused, true);
  const { ui, press } = await mount(rig);
  assert.equal(ui.pause.textContent, '恢復交易（回撤重新起算）');
  assert.match(ui.status.textContent, /已自動暫停/);
  await press(ui.pause);
  assert.equal((await rig.rt.getAccount()).paused, false);
  assert.match(ui.msg.textContent, /回撤從目前權益重新起算/);
});

test('S9-H: a damaged account shows why, shows no numbers, offers reset and then the runtime message', async () => {
  const rig = makeRig();
  rig.storage.data[S.STORE_KEY] = { schema: 'chartpilot.paper', version: 1, balance: 'oops' };
  const { ui, press, confirms } = await mount(rig);
  assert.equal(ui.error.hidden, false);
  assert.match(ui.error.textContent, /模擬帳戶資料損毀/);
  assert.equal(ui.account.hidden, true);
  assert.deepEqual([ui.summary, ui.positions, ui.trades, ui.stats].map((e) => e.children.length), [0, 0, 0, 0]);
  assert.deepEqual(Object.values(ui.inputs).map((i) => i.value), ['', '', '', '', '']);
  assert.deepEqual([ui.pause.disabled, ui.flatten.disabled, ui.reset.disabled], [true, true, false]);

  await press(ui.reset);
  assert.match(confirms[0], /已損毀/);
  assert.match(ui.msg.textContent, /帳戶資料損毀後已重置並暫停/);
  assert.equal(ui.error.hidden, true);
  assert.equal(ui.account.hidden, false);
  assert.equal(ui.pause.textContent, '恢復交易');
});

test('S9-I: account text is shown verbatim as text, never as HTML', async () => {
  const rig = await richRig();
  const s = copy(await rig.rt.getAccount());
  s.trades[0].setup = '<b onclick=x()>breakout</b>';
  await rig.rt.replaceAccount(s);
  const { ui } = await mount(rig); // innerHTML 的 setter 會丟例外
  assert.match(textOf(ui.trades), /<b onclick=x\(\)>breakout<\/b>/);
  assert.doesNotMatch(read('src/sidepanel/paper-panel.js'), /\.innerHTML|insertAdjacentHTML|outerHTML/);
});

test('S9-I: a refused setting shows the runtime reason beside the field and keeps the old value', async () => {
  const rig = makeRig();
  const { doc, ui, change, press, confirms } = await mount(rig);
  for (const [key, bad, old] of [['feePct', '99', '0.05'], ['feePct', '', '0.05'], ['maxRiskPct', '0', '2']]) {
    doc.activeElement = ui.inputs[key]; // 按 Enter 送出：焦點還在欄位上
    await change(ui.inputs[key], bad);
    assert.equal(ui.errors[key].textContent, `設定值不合法：${key}`);
    assert.equal(ui.inputs[key].value, old);
    assert.equal(ui.errors[key].parentElement, ui.inputs[key].parentElement);
  }
  assert.equal((await rig.rt.getAccount()).settings.feePct, 0.05);
  doc.activeElement = null;
  await change(ui.inputs.feePct, '0.2');
  assert.equal(ui.errors.feePct.textContent, '');

  for (const bad of ['', '-5']) {
    await change(ui.inputs.initialBalance, bad);
    await press(ui.reset);
    assert.equal(ui.errors.initialBalance.textContent, 'initialBalance 必須大於 0');
    assert.equal(ui.inputs.initialBalance.value, '10000');
  }
  assert.equal(confirms.length, 0);
  assert.ok(Number.isNaN(U.settingNumber('  ')));
  assert.equal(U.settingNumber('0'), 0);
});

test('S9-J: sidepanel.html has one empty hidden tuner host in the Pine area', () => {
  const html = read('sidepanel.html');
  assert.equal(html.split('id="cp-tune-host"').length - 1, 1);
  assert.match(html, /id="cp-pine-versions-btn"[\s\S]{0,300}?<\/div>\s*<div id="cp-tune-host" hidden><\/div>/);
});

test('S9-K: own tab works with the others; layout rules for 320px, themes and keyboard', async () => {
  const { doc, panel, press } = await mount(makeRig());
  const api = doc.getElementById('cp-settings-pane-api');
  const testBtn = doc.getElementById('cp-test-api-btn');
  await press(panel.tab);
  assert.deepEqual([panel.pane.hidden, api.hidden, testBtn.hidden], [false, true, true]);
  assert.equal(panel.tab.attrs['aria-selected'], 'true');
  await press(doc.getElementById('cp-stab-api'));
  assert.equal(panel.pane.hidden, true);
  assert.equal(panel.tab.classList.contains('active'), false);
  assert.ok(walk(panel.pane).filter((e) => e.tagName === 'button').every((e) => e.type === 'button'));

  const css = read('src/sidepanel/sidepanel.css');
  const block = css.slice(css.indexOf('/* 模擬交易分頁'), css.indexOf('.cp-settings-tab {'));
  assert.match(block, /\.cp-settings-tabs\.cp-has-paper \{\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(block, /\.cp-paper-pane \[hidden\] \{\s*display: none;/);
  assert.match(block, /:focus-visible \{\s*outline: 2px solid var\(--cp-primary\)/);
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(/, 'theme variables only');
  assert.doesNotMatch(block, /(?<!max-)(?<!min-)width: [2-9]\d\dpx|white-space: nowrap/);
});
