/**
 * 「模擬交易」設定分頁：自己把分頁按鈕與內容插進設定視窗，sidepanel.js 只需呼叫 initPaperPanel()。
 * 全部是模擬資金，不會送出任何真實訂單。帳戶裡的文字一律以 textContent 顯示，不經 innerHTML。
 * 本檔不呼叫 runtime.sync()：帳戶只由市場監控推進。
 */
import { getEquity, getDrawdownPct, intervalSeconds } from '../lib/paper/engine.js';
import { summarizeTrades } from '../lib/paper/tools.js';
import { METHOD_ZH } from '../lib/learning.js';
import { mountPaperTransfer } from './paper-transfer.js';

export const SIMULATED_NOTICE = '模擬交易帳戶：全部是模擬資金，不是真實下單，不會送出任何訂單到券商或交易所。';
export const LIST_LIMIT = 50;

/** 面板可改的設定（初始資金不是設定，只能透過重置套用） */
export const SETTING_FIELDS = Object.freeze([
  ['feePct', '手續費（單邊 %）'],
  ['slippagePct', '滑價（%）'],
  ['maxRiskPct', '單筆風險上限（%）'],
  ['autoPauseDdPct', '回撤自動暫停（%）'],
]);

const TYPE_ZH = { market: '市價單', limit: '限價單', stop: '觸價單' };
const REASON_ZH = { stop: '停損', target: '停利', time: '持有到期', close: '平倉', flatten: '全部平倉' };

// ── 純格式函式 ──

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
export const money = (v) => (isNum(v) ? v.toFixed(2) : '—');
export const signed = (v) => (isNum(v) ? `${v > 0 ? '+' : ''}${v.toFixed(2)}` : '—');
export const price = (v) => (isNum(v) ? String(Number(v.toPrecision(8))) : '—');
const pct = (v) => (isNum(v) ? `${v.toFixed(2)}%` : '—');
const side = (s) => (s === 'long' ? '多' : '空');
const method = (m) => METHOD_ZH[m] || m || '—';
const tone = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '');

export function timeText(sec) {
  if (!isNum(sec) || sec <= 0) return '—';
  const d = new Date(sec * 1000);
  const two = (n) => String(n).padStart(2, '0');
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** 空欄位要是 NaN（會被拒絕），不能是 Number('') = 0：0 是合法的手續費 */
export function settingNumber(raw) {
  const s = String(raw ?? '').trim();
  return s === '' ? NaN : Number(s);
}

export function summaryItems(state) {
  const cur = state.currency;
  return [
    { label: `餘額（${cur}）`, value: money(state.balance) },
    { label: `權益（${cur}）`, value: money(getEquity(state)) },
    { label: '目前回撤', value: pct(getDrawdownPct(state)) },
    { label: '最大回撤', value: pct(state.maxDrawdownPct) },
  ];
}

export function positionRows(state) {
  return state.positions.map((p) => {
    // 與引擎同一套公式（含點值與已付手續費）
    const unrealized = getEquity({ balance: 0, positions: [p], settings: state.settings });
    return {
      title: `${p.symbol} ${p.interval} · ${side(p.side)} ${price(p.qty)}`,
      meta: `進場 ${price(p.entry)} · 標記價 ${price(p.mark)} · 停損 ${price(p.stopLoss)} · 停利 ${price(p.takeProfit)}${p.pending ? ' · 有待生效的修改' : ''}`,
      value: `未實現 ${signed(unrealized)}`,
      tone: tone(unrealized),
    };
  });
}

export function orderRows(state) {
  return state.orders
    .filter((o) => o.status === 'open')
    .map((o) => {
      const head = `${o.symbol} ${o.interval} · ${side(o.side)} · `;
      if (o.role === 'close') return { title: `${head}平倉單`, meta: `下單 ${timeText(o.placedAt)}`, value: '', tone: '' };
      const size = isNum(o.qty) ? `數量 ${price(o.qty)}` : `風險 ${isNum(o.riskPct) ? `${o.riskPct}%` : '—'}`;
      return {
        title: `${head}${TYPE_ZH[o.type] || o.type}`,
        meta: `價格 ${o.type === 'market' ? '市價' : price(o.price)} · ${size} · 停損 ${price(o.stopLoss)} · 停利 ${price(o.takeProfit)} · 下單 ${timeText(o.placedAt)}${o.pending ? ' · 有待生效的修改' : ''}`,
        value: '',
        tone: '',
      };
    });
}

/** 最近 LIST_LIMIT 筆成交，新的在前 */
export function fillRows(state) {
  return state.fills
    .slice(-LIST_LIMIT)
    .reverse()
    .map((f) => ({
      title: `${f.symbol} ${f.interval} · ${side(f.side)} · ${f.role === 'entry' ? '進場' : '出場'}`,
      meta: `${timeText(f.time)} · 價格 ${price(f.price)} · 數量 ${price(f.qty)} · 手續費 ${money(f.fee)}`,
      value: '',
      tone: '',
    }));
}

export function tradeRows(state) {
  return state.trades
    .slice(-LIST_LIMIT)
    .reverse()
    .map((t) => ({
      title: `${t.symbol} ${t.interval} · ${side(t.side)} · ${method(t.method)}`,
      meta: `${timeText(t.exitTime)} · ${price(t.entry)} → ${price(t.exit)} · ${REASON_ZH[t.reason] || t.reason}${t.setup ? ` · ${t.setup}` : ''}`,
      value: `損益 ${signed(t.pnl)} · ${signed(t.r)}R`,
      tone: tone(t.pnl),
    }));
}

/** 依方法分類的成績（使用者「全部平倉」的交易不列入） */
export function statRows(state) {
  const all = summarizeTrades(state);
  if (!all.trades) return [];
  const row = (title, s) => {
    const pf = isNum(s.profitFactor) ? s.profitFactor.toFixed(2) : s.winRate > 0 ? '∞' : '—';
    return {
      title,
      meta: `${s.trades} 筆 · 勝率 ${Math.round(s.winRate * 100)}% · 平均 ${signed(s.avgR)}R · 獲利因子 ${pf} · 最大回撤 ${money(s.maxDrawdownR)}R`,
      value: '',
      tone: '',
    };
  };
  return [row('全部', all), ...Object.entries(all.byMethod).map(([m, s]) => row(method(m), s))];
}

export function statusText(state) {
  if (state.autoPaused) return `已自動暫停：回撤達到上限 ${state.settings.autoPauseDdPct}%，AI 不會下新單。恢復後回撤從目前權益重新起算。`;
  if (state.paused) return '已暫停：AI 不會下新單；持倉與掛單仍依 K 線停損、停利或成交。';
  return '帳戶可交易（模擬）。';
}

export function pauseButtonText(state) {
  if (!state?.paused) return '暫停交易';
  return state.autoPaused ? '恢復交易（回撤重新起算）' : '恢復交易';
}

/** 自動交易開關旁的提示 */
export function autoNote(status, state) {
  if (!status?.config?.paperAuto) return '';
  if (!status.enabled) return '市場監控目前關閉：要開啟「市場監控」，AI 才會自動模擬交易。';
  if (status.blocked) return '另一個視窗正在監控，這個視窗不會交易。';
  if (state?.paused) return '帳戶暫停中：AI 不會下新單。';
  return '';
}

export function flattenConfirmText(state, live) {
  const now = [];
  const last = [];
  for (const p of state.positions) {
    if (live && p.symbol === live.symbol) now.push(`${p.symbol}@${price(live.price)}`);
    else last.push(`${p.symbol}@${price(isNum(p.mark) ? p.mark : p.entry)}`);
  }
  const open = state.orders.filter((o) => o.status === 'open').length;
  return [
    '要把模擬帳戶全部平倉嗎？（模擬資金，不會送出任何真實訂單）',
    '',
    ...(now.length ? [`以圖表目前價格平倉：${now.join('、')}`] : []),
    ...(last.length ? [`沒有即時價，改用最後已知價格平倉（不是現在的市價）：${last.join('、')}`] : []),
    ...(open ? [`同時取消 ${open} 張掛單。`] : []),
    '平倉前會先暫停模擬交易，AI 不會馬上又下單；要繼續請再按恢復。',
  ].join('\n');
}

export function resetConfirmText(initialBalance, damaged) {
  return [
    '要重置模擬帳戶嗎？（模擬資金，不影響任何真實帳戶）',
    '',
    damaged
      ? '帳戶資料已損毀（原值已另存備份）。重置後帳戶是暫停狀態。'
      : '所有持倉、掛單、成交與交易紀錄都會清除（建議先匯出備份）。設定保留。',
    isNum(initialBalance) ? `初始資金：${money(initialBalance)}` : '初始資金：沿用損毀資料中仍可讀取的值，讀不到則用預設值。',
  ].join('\n');
}

// ── DOM ──

/**
 * @param {{runtime: object, monitor?: object, execOnChart?: Function, doc?: Document, confirm?: (text:string)=>boolean}} opts
 *   runtime 與市場監控必須是同一個 createPaperRuntime() 實例。
 */
export function initPaperPanel({ runtime, monitor, execOnChart, doc = globalThis.document, confirm = (text) => globalThis.confirm(text) } = {}) {
  const tabs = doc.getElementById('cp-settings-tabs');
  const personalPane = doc.getElementById('cp-settings-pane-personal');
  const apiPane = doc.getElementById('cp-settings-pane-api');
  if (!runtime || !tabs || !personalPane || !apiPane || doc.getElementById('cp-settings-pane-paper')) return null;
  const testBtn = doc.getElementById('cp-test-api-btn');

  const make = (tag, props = {}, ...kids) => {
    const e = Object.assign(doc.createElement(tag), props);
    if (kids.length) e.append(...kids);
    return e;
  };
  const button = (textContent, extra = '') => make('button', { type: 'button', className: `cp-btn-ghost cp-btn-sm${extra}`, textContent });
  const hint = (textContent = '', extra = '') => make('p', { className: `cp-field-hint${extra}`, textContent });
  const live = (e) => {
    e.setAttribute('aria-live', 'polite');
    return e;
  };
  const group = (title, ...kids) =>
    make('div', { className: 'cp-form-group' }, make('span', { className: 'cp-field-label', textContent: title }), ...kids);

  const ui = {
    error: live(make('div', { className: 'cp-paper-alert', hidden: true })),
    auto: make('input', { type: 'checkbox', className: 'cp-checkbox', id: 'cp-paper-auto' }),
    autoNote: live(hint('', ' cp-paper-warn')),
    shot: make('input', { type: 'checkbox', className: 'cp-checkbox', id: 'cp-paper-shot' }),
    monMsg: live(hint('', ' cp-paper-warn')),
    paperError: live(hint('', ' cp-paper-warn')),
    status: hint(),
    pause: button('暫停交易'),
    flatten: button('全部平倉', ' cp-paper-danger'),
    reset: button('重置帳戶', ' cp-paper-danger'),
    msg: live(hint()),
    summary: make('div', { className: 'cp-paper-summary' }),
    positions: make('div', { className: 'cp-paper-list' }),
    orders: make('div', { className: 'cp-paper-list' }),
    fills: make('div', { className: 'cp-paper-list' }),
    trades: make('div', { className: 'cp-paper-list' }),
    stats: make('div', { className: 'cp-paper-list' }),
    inputs: {},
    errors: {},
  };

  const prefRow = (title, sub, input) => {
    input.setAttribute('aria-label', title);
    return make(
      'label',
      { className: 'cp-pref-row' },
      make('span', { className: 'cp-pref-text' }, make('span', { className: 'cp-pref-title', textContent: title }), make('span', { className: 'cp-pref-sub', textContent: sub })),
      input,
    );
  };

  const field = (key, title) => {
    const input = make('input', { type: 'number', step: 'any', min: '0', className: 'cp-input', id: `cp-paper-${key}` });
    const error = live(make('span', { className: 'cp-paper-field-err' }));
    ui.inputs[key] = input;
    ui.errors[key] = error;
    const label = make('label', { className: 'cp-pref-title', textContent: title });
    label.setAttribute('for', input.id);
    return make('div', { className: 'cp-paper-field' }, label, input, error);
  };

  const listTitle = (textContent) => make('span', { className: 'cp-field-label', textContent });
  const titles = { orders: listTitle('掛單'), fills: listTitle('成交'), trades: listTitle('已平倉交易'), positions: listTitle('持倉') };
  ui.titles = titles;
  ui.account = make(
    'div',
    { className: 'cp-paper-account', hidden: true },
    ui.summary,
    ...['positions', 'orders', 'fills', 'trades'].map((k) => make('div', { className: 'cp-form-group' }, titles[k], ui[k])),
    group('各方法成績（不含「全部平倉」的交易）', ui.stats),
  );

  const transferHost = make('div');
  const pane = make('div', { id: 'cp-settings-pane-paper', className: 'cp-settings-pane cp-paper-pane', hidden: true });
  pane.append(
    make('p', { className: 'cp-paper-banner', textContent: SIMULATED_NOTICE }),
    ui.error,
    make(
      'div',
      { className: 'cp-form-group' },
      prefRow('模擬自動交易', '市場監控每次更新時，讓 AI 在模擬帳戶下單（模擬資金，不是真實下單）。', ui.auto),
      ui.autoNote,
      prefRow('每次更新附圖表截圖', '市場監控每次更新時一併送出目前圖表的截圖（較耗 token）。', ui.shot),
      ui.monMsg,
      ui.paperError,
    ),
    make('div', { className: 'cp-form-group' }, ui.status, make('div', { className: 'cp-paper-btns' }, ui.pause, ui.flatten, ui.reset), ui.msg),
    ui.account,
    make('hr', { className: 'cp-divider' }),
    group(
      '模擬帳戶設定',
      field('initialBalance', '初始資金'),
      hint('初始資金在按「重置帳戶」時套用。'),
      ...SETTING_FIELDS.map(([k, title]) => field(k, title)),
    ),
    make('hr', { className: 'cp-divider' }),
    group('備份（模擬帳戶）', transferHost),
  );

  const tab = make('button', { type: 'button', id: 'cp-stab-paper', className: 'cp-settings-tab', textContent: '模擬交易' });
  tab.setAttribute('role', 'tab');
  tab.setAttribute('data-stab', 'paper');
  tab.setAttribute('aria-selected', 'false');
  tabs.classList.add('cp-has-paper');
  tabs.append(tab);
  personalPane.parentElement.append(pane);
  const transfer = mountPaperTransfer(transferHost, runtime, { confirm });

  // ── 渲染 ──
  let account = null; // 只有讀取成功時才有；讀不到時 runtime 給的是替代帳戶，不可顯示
  let damaged = false;
  let seq = 0;
  const dirty = new Set();

  const setInput = (key, value, force) => {
    const input = ui.inputs[key];
    if (!force && (dirty.has(key) || doc.activeElement === input)) return;
    input.value = value === undefined ? '' : String(value);
  };
  const stored = (key) => (key === 'initialBalance' ? account?.initialBalance : account?.settings[key]);

  const fillList = (box, rows, empty) => {
    if (!rows.length) return box.replaceChildren(hint(empty));
    return box.replaceChildren(
      ...rows.map((r) =>
        make(
          'div',
          { className: 'cp-paper-item' },
          make('div', { className: 'cp-paper-item-title', textContent: r.title }),
          make('div', { className: 'cp-paper-item-meta', textContent: r.meta }),
          ...(r.value ? [make('div', { className: `cp-paper-item-value${r.tone ? ` cp-paper-${r.tone}` : ''}`, textContent: r.value })] : []),
        ),
      ),
    );
  };

  // 監控每秒通知一次：文字沒變就不重寫，螢幕閱讀器才不會一直重念
  const note = (el, text) => {
    if (el.textContent !== text) el.textContent = text;
    el.hidden = !text;
  };

  function renderMonitor(status = monitor?.getStatus()) {
    ui.auto.disabled = ui.shot.disabled = !monitor;
    if (!status) {
      note(ui.autoNote, '市場監控無法使用，不能自動交易。');
      note(ui.paperError, '');
      return;
    }
    ui.auto.checked = status.config.paperAuto === true;
    ui.shot.checked = status.config.attachShot === true;
    note(ui.autoNote, autoNote(status, account));
    const e = status.paperError;
    note(ui.paperError, e ? `模擬帳戶同步失敗（${timeText(e.at / 1000)}）：${e.text}` : '');
  }

  // 被較新的渲染取代時改等那一次，呼叫端 await 之後看到的一定是最新的帳戶
  let latest = null;
  function render() {
    latest = draw(++seq);
    return latest;
  }

  async function draw(mine) {
    const res = await runtime.load();
    if (mine !== seq) return latest;
    account = res.ok ? res.state : null;
    damaged = !res.ok && res.corrupt === true;

    ui.error.hidden = res.ok;
    ui.error.textContent = res.ok
      ? ''
      : `${res.error}${damaged ? ' 可按「重置帳戶」建立新帳戶，或在下方匯入備份檔。' : ' 請稍後再開啟此分頁。'}`;
    ui.account.hidden = !account;
    ui.status.hidden = !account;
    ui.pause.disabled = !account;
    ui.pause.textContent = pauseButtonText(account);
    ui.flatten.disabled = !account || (!account.positions.length && !account.orders.some((o) => o.status === 'open'));
    ui.reset.disabled = !account && !damaged;
    ui.inputs.initialBalance.disabled = !account && !damaged;
    for (const [k] of SETTING_FIELDS) ui.inputs[k].disabled = !account;

    if (account) {
      ui.status.textContent = statusText(account);
      ui.summary.replaceChildren(
        ...summaryItems(account).map((i) =>
          make(
            'div',
            { className: 'cp-paper-stat' },
            make('span', { className: 'cp-pref-sub', textContent: i.label }),
            make('strong', { textContent: i.value }),
          ),
        ),
      );
      const open = orderRows(account);
      titles.positions.textContent = `持倉（${account.positions.length}）`;
      titles.orders.textContent = `掛單（${open.length}）`;
      titles.fills.textContent = `成交（最近 ${LIST_LIMIT} 筆，共 ${account.fills.length} 筆）`;
      titles.trades.textContent = `已平倉交易（最近 ${LIST_LIMIT} 筆，共 ${account.trades.length} 筆）`;
      fillList(ui.positions, positionRows(account), '目前沒有持倉。');
      fillList(ui.orders, open, '目前沒有掛單。');
      fillList(ui.fills, fillRows(account), '還沒有成交。');
      fillList(ui.trades, tradeRows(account), '還沒有已平倉交易。');
      fillList(ui.stats, statRows(account), '還沒有可統計的交易。');
    } else {
      // 不留下任何舊的或替代帳戶的數字
      ui.status.textContent = '';
      for (const box of [ui.summary, ui.positions, ui.orders, ui.fills, ui.trades, ui.stats]) box.replaceChildren();
    }
    for (const key of Object.keys(ui.inputs)) {
      // 損毀帳戶的初始資金欄留給使用者填，不覆蓋他正在輸入的值
      const userField = damaged && key === 'initialBalance';
      if (!account && !userField) dirty.delete(key);
      setInput(key, stored(key), !account && !userField);
    }
    renderMonitor();
  }

  // ── 使用者操作（依序執行） ──
  let last = Promise.resolve();
  const run = (fn) => {
    last = last.then(fn).catch((err) => {
      ui.msg.textContent = `操作失敗：${err?.message || err}`;
    });
    return last;
  };

  async function commitSetting(key) {
    const res = await runtime.updateSettings({ [key]: settingNumber(ui.inputs[key].value) });
    dirty.delete(key);
    ui.errors[key].textContent = res.ok ? '' : res.error;
    await render();
    setInput(key, stored(key), true); // 被拒絕時回到原值（欄位仍有焦點也一樣）
  }

  async function commitMonitor(patch) {
    const res = await monitor.setConfig(patch);
    ui.monMsg.textContent = res.ok ? '' : res.error || '設定無效';
    renderMonitor();
  }

  async function doPause() {
    await render();
    if (!account) return;
    const resume = account.paused;
    const restarted = account.autoPaused;
    const res = await runtime.setPaused(!resume);
    ui.msg.textContent = !res.ok
      ? res.error
      : resume
        ? `已恢復模擬交易。${restarted ? '回撤從目前權益重新起算。' : ''}`
        : '已暫停模擬交易。';
    await render();
  }

  /** 目前圖表商品的即時價；讀不到或圖表資料比帳戶舊（回放模式）回傳 null */
  async function livePrice(state) {
    try {
      const r = await execOnChart('get_ohlcv_bars', { count: 1, for_sync: true });
      const { bars, symbol, interval } = r?.result || {};
      const bar = r?.status !== 'error' && Array.isArray(bars) ? bars[bars.length - 1] : null;
      if (!bar || !symbol || !(bar.close > 0)) return null;
      const iv = String(interval ?? '');
      const span = intervalSeconds(iv);
      for (const [key, cur] of Object.entries(state.cursor || {})) {
        const [sym, other] = key.split('|');
        if (sym !== symbol) continue;
        if (other === iv ? bar.time < cur.openDone : span > 0 && bar.time + span <= cur.openDone) return null;
      }
      return { symbol, price: bar.close };
    } catch (_) {
      return null;
    }
  }

  async function doFlatten() {
    await render();
    if (!account) return;
    const state = account;
    const need = state.positions.length > 0;
    const first = need ? await livePrice(state) : null;
    if (!confirm(flattenConfirmText(state, first))) {
      ui.msg.textContent = '已取消，帳戶未變更。';
      return;
    }
    // 確認視窗可能停了很久：同一商品就改用最新價
    const again = first ? await livePrice(state) : null;
    const use = again && again.symbol === first.symbol ? again : first;
    // 先暫停：進行中的 AI 回合才不會在平倉後立刻又下單
    const held = state.paused ? { ok: true } : await runtime.setPaused(true);
    if (!held.ok) {
      ui.msg.textContent = `未平倉：${held.error}`;
      await render();
      return;
    }
    const res = await runtime.flattenAll(use ? { [use.symbol]: use.price } : {});
    ui.msg.textContent = res.ok ? `已在模擬帳戶平倉 ${res.closed} 筆並取消掛單，模擬交易已暫停。${res.note}` : res.error;
    await render();
  }

  async function doReset() {
    await render();
    if (!account && !damaged) return;
    const raw = ui.inputs.initialBalance.value;
    const keep = damaged && String(raw).trim() === '';
    const initialBalance = keep ? undefined : settingNumber(raw);
    const valid = keep || (isNum(initialBalance) && initialBalance > 0);
    // 不合法的值不必確認：runtime 會拒絕且不寫入，拿它的原因顯示
    if (valid && !confirm(resetConfirmText(initialBalance, damaged))) {
      ui.msg.textContent = '已取消，帳戶未變更。';
      return;
    }
    const res = await runtime.resetAccount({ initialBalance });
    dirty.delete('initialBalance');
    ui.errors.initialBalance.textContent = res.ok ? '' : res.error;
    if (res.ok) {
      for (const [k] of SETTING_FIELDS) ui.errors[k].textContent = '';
      ui.msg.textContent = res.message || '模擬帳戶已重置。';
    } else {
      ui.msg.textContent = '';
    }
    await render();
    if (account) setInput('initialBalance', account.initialBalance, true);
  }

  for (const key of Object.keys(ui.inputs)) {
    ui.inputs[key].addEventListener('input', () => dirty.add(key));
    if (key !== 'initialBalance') ui.inputs[key].addEventListener('change', () => run(() => commitSetting(key)));
  }
  ui.auto.addEventListener('change', () => {
    const paperAuto = ui.auto.checked;
    run(() => commitMonitor({ paperAuto }));
  });
  ui.shot.addEventListener('change', () => {
    const attachShot = ui.shot.checked;
    run(() => commitMonitor({ attachShot }));
  });
  ui.pause.addEventListener('click', () => run(doPause));
  ui.flatten.addEventListener('click', () => run(doFlatten));
  ui.reset.addEventListener('click', () => run(doReset));

  // ── 分頁切換（sidepanel.js 與 learning-panel.js 不認得這個分頁，這裡自行處理） ──
  function showMine() {
    for (const p of [...personalPane.parentElement.children]) {
      if (p !== pane && p.classList.contains('cp-settings-pane')) p.hidden = true;
    }
    for (const t of [...tabs.children]) {
      t.classList.remove('active');
      t.setAttribute('aria-selected', 'false');
    }
    pane.hidden = false;
    tab.classList.add('active');
    tab.setAttribute('aria-selected', 'true');
    if (testBtn) testBtn.hidden = true;
    return run(render);
  }
  function hideMine() {
    pane.hidden = true;
    tab.classList.remove('active');
    tab.setAttribute('aria-selected', 'false');
  }
  tab.addEventListener('click', showMine);
  tabs.addEventListener('click', (e) => {
    if (e.target !== tab && e.target !== tabs) hideMine();
  });
  // 重新開啟設定視窗時 sidepanel.js 只會顯示自己的分頁
  if (typeof MutationObserver === 'function') {
    const mo = new MutationObserver(() => {
      if (!apiPane.hidden || !personalPane.hidden) hideMine();
    });
    for (const p of [apiPane, personalPane]) mo.observe(p, { attributes: true, attributeFilter: ['hidden'] });
  }

  runtime.onChange(() => void render().catch(() => {}));
  monitor?.subscribe((s) => renderMonitor(s));
  renderMonitor();
  void run(render);

  return { tab, pane, ui, transfer, render, showMine, idle: () => last };
}
