/**
 * 模擬交易的執行期與 AI 工具層：引擎（engine.js）＋儲存（store.js）。
 * 只有模擬資金，不送任何真實委託。
 * 下單的商品／時框一律取「最後一次 sync 的圖表」，忽略模型給的任何值。
 * 時間一律為 Unix 秒；now() 可注入（測試用）。
 */
import {
  TOOL_METHODS, createAccount, processBars, placeOrder, modifyOrder, cancelOrder,
  modifyPosition, closePosition, flatten, setPaused as enginePause, normalizeSettings, getEquity, getDrawdownPct,
} from './engine.js';
import { createPaperStore, salvageAccount } from './store.js';
import { computeStats } from '../analysis/backtest.js';

const PROMPT_MAX = 1200;
const RESULT_MAX = 6000;
const HISTORY_DEFAULT = 20;
const HISTORY_MAX = 50;
const REFUSED_MAX = 10; // 每個 AI 回合最多記錄／回覆幾筆被拒的下單
const REFUSED_STOP = `本回合下單已被拒 ${REFUSED_MAX} 次，請停止下單（本回合不再受理）`;
const SIDES = ['long', 'short'];
const TYPES = ['market', 'limit', 'stop'];
const NUMERIC_ARGS = ['price', 'qty', 'risk_pct', 'stop_loss', 'take_profit', 'max_bars', 'expire_bars', 'count'];
const EVENT_TYPES = ['gap', 'autopause', 'order_rejected', 'order_cancelled', 'qty_cut', 'flatten', 'stop_change_dropped', 'settings_reset', 'storage_corrupt', 'storage_error'];

// ───────────────────────────── 工具定義 ─────────────────────────────

const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const num = (description) => ({ type: 'number', description });
const idArg = (description) => ({ type: 'string', description });

export const PAPER_TOOLS = [
  {
    name: 'paper_get_account',
    description: '讀取模擬交易帳戶（模擬資金）：餘額、權益、回撤、持倉（含停損停利）、掛單、最近成交與事件。',
    parameters: obj({}),
  },
  {
    name: 'paper_place_order',
    description:
      '在模擬帳戶下進場單。商品與時框固定是目前同步的圖表，不可指定。市價單於下一根 K 線開盤成交。qty 與 risk_pct 至少給一個。必須帶停損。',
    parameters: obj(
      {
        side: { type: 'string', enum: SIDES },
        type: { type: 'string', enum: TYPES, description: 'market 市價、limit 限價、stop 突破觸發。' },
        price: num('limit / stop 單必填。'),
        qty: num('數量；與 risk_pct 擇一。'),
        risk_pct: num('以權益百分比作為停損風險來換算數量。'),
        stop_loss: num('停損價（必填；long 低於進場價，short 高於）。'),
        take_profit: num('停利價（選填）。'),
        max_bars: num('最多持有幾根 K 線。'),
        expire_bars: num('掛單幾根 K 線內未成交就失效（只計下單當根之後實際收到的 K 線，休市不消耗）。'),
        method: { type: 'string', enum: TOOL_METHODS, description: '主要依據。' },
        setup: { type: 'string', description: '型態或進場理由簡稱（80 字內）。' },
        note: { type: 'string', description: '備註（300 字內）。' },
      },
      ['side', 'type', 'stop_loss', 'method', 'setup'],
    ),
  },
  {
    name: 'paper_modify',
    description: '修改掛單（price / stop_loss / take_profit）或持倉（stop_loss / take_profit，必須在目前標記價的正確一側）。下一根 K 線起生效。',
    parameters: obj({ id: idArg('掛單或持倉 id。'), price: num('僅掛單。'), stop_loss: num('新停損價。'), take_profit: num('新停利價。') }, ['id']),
  },
  {
    name: 'paper_cancel_order',
    description: '取消掛單，下一根 K 線起生效。',
    parameters: obj({ id: idArg('掛單 id。') }, ['id']),
  },
  {
    name: 'paper_close_position',
    description: '以市價平掉整個持倉（下一根 K 線開盤成交）。',
    parameters: obj({ id: idArg('持倉 id。') }, ['id']),
  },
  {
    name: 'paper_history',
    description: '最近的已平倉交易與各依據（method）的績效統計（不含手動全部平倉的交易）。',
    parameters: obj({
      count: num(`筆數，預設 ${HISTORY_DEFAULT}，最多 ${HISTORY_MAX}。`),
      method: { type: 'string', enum: TOOL_METHODS },
    }),
  },
];

// ───────────────────────────── 共用小工具 ─────────────────────────────

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const given = (v) => v !== undefined && v !== null;
const ok = (result) => ({ status: 'ok', result });
const err = (error) => ({ status: 'error', result: { error: String(error) } });
const refuse = (state, error) => ({ state, ok: false, error });
const fmt = (v) => (isNum(v) ? String(Number(v.toPrecision(8))) : '—');
const money = (v) => (isNum(v) ? String(Math.round(v * 100) / 100) : '—');
const sideText = (s) => (s === 'long' ? '多' : '空');
const seqOf = (id) => Number(String(id).replace(/^\D+/, '')) || 0;

// ───────────────────────────── 績效統計 ─────────────────────────────

function statsOf(trades) {
  const s = computeStats(trades);
  return { trades: s.trades, winRate: s.winRate, avgR: s.avgR, profitFactor: s.profitFactor, maxDrawdownR: s.maxDrawdownR };
}

/** 帳戶狀態 -> 統計；flatten（使用者全部平倉）的交易不列入。 */
export function summarizeTrades(state, { symbol, interval, method } = {}) {
  const list = (state?.trades || [])
    .filter(
      (t) =>
        t.reason !== 'flatten' &&
        (!symbol || t.symbol === symbol) &&
        (!interval || t.interval === String(interval)) &&
        (!method || t.method === method),
    )
    .sort((a, b) => a.exitTime - b.exitTime);
  const groups = new Map();
  for (const t of list) {
    if (!groups.has(t.method)) groups.set(t.method, []);
    groups.get(t.method).push(t);
  }
  return { ...statsOf(list), byMethod: Object.fromEntries([...groups].map(([m, g]) => [m, statsOf(g)])) };
}

/** 供學習回路使用；帳戶讀不到時回傳 0 筆。 */
export async function getPaperSummary(filter = {}, opts = {}) {
  const cur = await createPaperStore(opts).load();
  return summarizeTrades(cur.state, filter || {});
}

// ───────────────────────────── 呈現 ─────────────────────────────

function positionView(s, p) {
  const mark = isNum(p.mark) ? p.mark : p.entry;
  const pv = s.settings.pointValue?.[p.symbol] || 1;
  return {
    id: p.id,
    symbol: p.symbol,
    interval: p.interval,
    side: p.side,
    qty: p.qty,
    entry: p.entry,
    mark,
    stopLoss: p.stopLoss,
    takeProfit: p.takeProfit,
    ...(p.pending ? { pending: p.pending } : {}),
    unrealizedPnl: (p.side === 'long' ? 1 : -1) * (mark - p.entry) * p.qty * pv - (p.fees || 0),
    barsHeld: p.barsHeld,
    method: p.method,
    setup: p.setup,
  };
}

function orderView(o) {
  const keys = ['id', 'symbol', 'interval', 'side', 'type', 'role', 'price', 'qty', 'riskPct', 'stopLoss', 'takeProfit', 'maxBars', 'expiresAt', 'expireBars', 'barsSeen', 'method', 'setup', 'status'];
  const v = Object.fromEntries(keys.filter((k) => given(o[k])).map((k) => [k, o[k]]));
  if (o.reason) v.reason = o.reason;
  if (o.pending) v.pending = o.pending;
  return v;
}

/** 超過上限時依序從 keys 指定的清單前端（最舊）丟資料。 */
function fit(result, keys) {
  for (const k of keys) {
    while (result[k].length && JSON.stringify(result).length > RESULT_MAX) {
      result[k].shift();
      result.truncated = true;
    }
  }
  return result;
}

function accountView(s, chart) {
  const { maxRiskPct, maxPositions, maxOrdersPerTurn, maxLeverage, feePct, slippagePct } = s.settings;
  return fit(
    {
      currency: s.currency,
      initialBalance: s.initialBalance,
      balance: s.balance,
      equity: getEquity(s),
      drawdownPct: getDrawdownPct(s),
      maxDrawdownPct: s.maxDrawdownPct,
      paused: s.paused,
      autoPaused: s.autoPaused,
      chart: chart ? { symbol: chart.symbol, interval: chart.interval, lastPrice: chart.price } : null,
      settings: { maxRiskPct, maxPositions, maxOrdersPerTurn, maxLeverage, feePct, slippagePct },
      positions: s.positions.map((p) => positionView(s, p)),
      orders: s.orders.filter((o) => o.status === 'open').map(orderView),
      recentFills: s.fills.slice(-10),
      events: s.events.slice(-5),
    },
    ['events', 'recentFills', 'orders', 'positions'],
  );
}

function eventLine(e) {
  if (e.type === 'gap') return `⚠ 資料缺口 ${e.symbol} ${e.interval}：中間有 K 線未載入，停損／停利可能未即時處理`;
  if (e.type === 'autopause') return `⚠ 回撤 ${fmt(e.drawdownPct)}% 達上限，帳戶已自動暫停`;
  if (e.type === 'order_rejected') return `⚠ 掛單 ${e.orderId} 被拒：${String(e.reason).slice(0, 80)}`;
  if (e.type === 'order_cancelled') return `⚠ 掛單 ${e.orderId} 已取消：${String(e.reason).slice(0, 80)}`;
  if (e.type === 'stop_change_dropped') return `⚠ ${e.symbol} 停損改單未生效（超過單筆風險上限），維持原停損 ${fmt(e.keptStop)}`;
  if (e.type === 'settings_reset') return `⚠ ${e.reason}`;
  if (e.type === 'qty_cut') return `⚠ 掛單 ${e.orderId} 成交量因 ${e.reason} 上限由 ${fmt(e.from)} 縮為 ${fmt(e.to)}`;
  if (e.type === 'flatten') return `⚠ 使用者全部平倉（${e.closed} 筆持倉、取消 ${e.cancelled} 筆掛單）`;
  return `⚠ ${String(e.reason || e.type).slice(0, 160)}`;
}

function levelText(cur, pending, key) {
  const next = pending && key in pending ? pending[key] : undefined;
  return next === undefined || next === cur ? fmt(cur) : `${fmt(cur)}→${fmt(next)}`;
}

function buildPromptBlock(s, chart, fills, events) {
  const lines = [
    '【模擬交易帳戶 paper（僅模擬資金）】',
    `餘額 ${money(s.balance)} ${s.currency}｜權益 ${money(getEquity(s))}｜回撤 ${money(getDrawdownPct(s))}%｜${s.paused ? '已暫停（不可下單／改單；暫停前的掛單仍可能成交）' : '可交易'}`,
    chart ? `下單標的固定為 ${chart.symbol} ${chart.interval}（最新價 ${fmt(chart.price)}）` : '尚未同步 K 線：本回合不能下新單',
    `限制：每回合寫入 ${s.settings.maxOrdersPerTurn} 次、持倉上限 ${s.settings.maxPositions}、單筆風險上限 ${s.settings.maxRiskPct}%、進場必帶 stop_loss`,
  ];
  const rest = [
    // 缺口與自動暫停優先，避免被大量拒單事件擠掉
    ...[true, false].flatMap((urgent) => events.filter((e) => (e.type === 'gap' || e.type === 'autopause') === urgent).slice(-3)).map(eventLine),
    ...s.positions.map(
      (p) =>
        `持倉 ${p.id} ${p.symbol} ${p.interval} ${sideText(p.side)} ${fmt(p.qty)}@${fmt(p.entry)} SL ${levelText(p.stopLoss, p.pending, 'stopLoss')} TP ${levelText(p.takeProfit, p.pending, 'takeProfit')}`,
    ),
    ...s.orders
      .filter((o) => o.status === 'open')
      .map((o) => {
        if (o.role === 'close') return `待平倉 ${o.id} ${o.symbol} ${o.interval}`;
        const e = { ...o, ...(o.pending || {}) };
        const price = o.type === 'market' ? '' : `@${fmt(e.price)}`;
        const cancel = o.pending?.cancel ? '（取消中）' : '';
        return `掛單 ${o.id} ${o.symbol} ${o.interval} ${sideText(o.side)} ${o.type}${price} SL ${fmt(e.stopLoss)} TP ${fmt(e.takeProfit)}${cancel}`;
      }),
    ...fills
      .slice()
      .reverse()
      .map((f) => `新成交 ${f.symbol} ${f.role === 'entry' ? '進場' : `出場(${f.reason})`} ${sideText(f.side)} ${fmt(f.qty)}@${fmt(f.price)}`),
  ];
  let text = lines.join('\n');
  const tail = (n) => `\n…另有 ${n} 項，請用 paper_get_account 查看`;
  for (let i = 0; i < rest.length; i++) {
    const next = `${text}\n${rest[i]}`;
    const reserve = i < rest.length - 1 ? tail(rest.length - i - 1).length : 0;
    if (next.length + reserve > PROMPT_MAX) {
      text += tail(rest.length - i);
      break;
    }
    text = next;
  }
  return text.slice(0, PROMPT_MAX);
}

// ───────────────────────────── 寫入動作（都在鎖內執行） ─────────────────────────────

/** 目前同步圖表的最新價（以帳戶記錄的最新 K 線為準，舊視窗不影響）。 */
const refPrice = (state, chart, symbol = chart?.symbol, interval = chart?.interval) =>
  state.lastPrice?.[`${symbol}|${interval}`] ?? (chart && chart.symbol === symbol && chart.interval === interval ? chart.price : null);

function doPlace(state, a, { now, chart }) {
  if (!chart) return refuse(state, '尚未同步圖表 K 線，無法下單');
  if (!SIDES.includes(a.side)) return refuse(state, "side 必須是 'long' 或 'short'");
  if (!TYPES.includes(a.type)) return refuse(state, "type 必須是 'market'、'limit' 或 'stop'");
  if (!TOOL_METHODS.includes(a.method)) return refuse(state, `method 必須是 ${TOOL_METHODS.join(' / ')} 之一`);
  if (!(a.stop_loss > 0)) return refuse(state, 'stop_loss 為必填且必須大於 0');
  if (given(a.expire_bars) && !(a.expire_bars >= 1)) return refuse(state, 'expire_bars 必須 >= 1');
  return placeOrder(
    state,
    {
      symbol: chart.symbol,
      interval: chart.interval,
      side: a.side,
      type: a.type,
      price: a.price,
      qty: a.qty,
      riskPct: a.risk_pct,
      stopLoss: a.stop_loss,
      takeProfit: a.take_profit,
      maxBars: a.max_bars,
      expireBars: a.expire_bars,
      method: a.method,
      setup: a.setup,
      note: a.note,
    },
    { now, refPrice: refPrice(state, chart) },
  );
}

function doModify(state, a, { now, chart }) {
  const changes = {};
  if (given(a.price)) changes.price = a.price;
  if (given(a.stop_loss)) changes.stopLoss = a.stop_loss;
  if (given(a.take_profit)) changes.takeProfit = a.take_profit;
  if (state.positions.some((p) => p.id === a.id)) {
    if ('price' in changes) return refuse(state, '持倉沒有 price 可改');
    return modifyPosition(state, a.id, changes, { now });
  }
  if (state.orders.some((o) => o.id === a.id && o.role === 'close')) return refuse(state, '平倉單不可修改（可用 paper_cancel_order 取消）');
  const o = state.orders.find((x) => x.id === a.id);
  return modifyOrder(state, a.id, changes, { now, refPrice: o ? refPrice(state, chart, o.symbol, o.interval) : null });
}

function doCancel(state, a, { now }) {
  return cancelOrder(state, a.id, { now });
}

function doClose(state, a, { now }) {
  // 引擎也接受用商品名稱指定持倉；工具只接受 id
  if (!state.positions.some((p) => p.id === a.id)) return refuse(state, `沒有這個持倉 id：${a.id}`);
  return closePosition(state, a.id, { now });
}

const WRITERS = {
  paper_place_order: doPlace,
  paper_modify: doModify,
  paper_cancel_order: doCancel,
  paper_close_position: doClose,
};

// ───────────────────────────── 執行期 ─────────────────────────────

/**
 * @param {{storage?: object, now?: () => number}} [opts] storage 預設 chrome.storage.local；now 回傳 Unix 秒。
 */
export function createPaperRuntime({ storage, now } = {}) {
  const clock = typeof now === 'function' ? now : () => Math.ceil(Date.now() / 1000);
  const store = createPaperStore({ storage, now: clock });
  let chart = null; // 最後一次成功 sync 的 {symbol, interval, price, barTime}
  let seenSeq = null; // 已告訴過 AI 的最大序號
  let pendingEvents = [];

  const noteEvents = (events) => {
    pendingEvents = pendingEvents.concat((events || []).filter((e) => EVENT_TYPES.includes(e.type))).slice(-10);
  };

  async function load() {
    return store.load();
  }

  async function getAccount() {
    return (await store.load()).state;
  }

  /** 用目前圖表的 K 線推進帳戶。 */
  async function sync({ symbol, interval, bars, nowSec } = {}) {
    const t = isNum(nowSec) ? nowSec : clock();
    const res = await store.update((state) => {
      if (seenSeq === null) seenSeq = state.seq;
      const r = processBars(state, { symbol, interval, bars, now: t });
      // newest 由引擎決定：舊視窗只回報已處理過的最新價，不以舊價驗價
      chart = r.ok && r.newest ? r.newest : null;
      return r;
    });
    if (res.ok) noteEvents(res.events);
    else chart = null;
    return { events: [], fills: [], trades: [], ...res };
  }

  function history(state, a) {
    if (given(a.method) && !TOOL_METHODS.includes(a.method)) return err(`method 必須是 ${TOOL_METHODS.join(' / ')} 之一`);
    const count = Math.min(HISTORY_MAX, Math.max(1, Math.round(given(a.count) ? a.count : HISTORY_DEFAULT)));
    const list = state.trades.filter((t) => !a.method || t.method === a.method);
    return ok(
      fit({ total: list.length, stats: summarizeTrades(state, { method: a.method }), trades: list.slice(-count) }, ['trades']),
    );
  }

  /** 每個 AI 回合呼叫一次：工具、執行器與提示區塊。寫入次數上限以回合計。 */
  async function turnContext({ signal } = {}) {
    const cur = await store.load();
    const s = cur.state;
    if (seenSeq !== null && s.seq < seenSeq) seenSeq = 0; // 帳戶被重置過
    const fills = cur.ok && seenSeq !== null ? s.fills.filter((f) => seqOf(f.id) > seenSeq) : [];
    const events = cur.ok ? pendingEvents : [...pendingEvents, ...s.events];
    const promptBlock = buildPromptBlock(s, chart, fills, events);
    if (cur.ok) {
      seenSeq = s.seq;
      pendingEvents = [];
    }
    let writes = 0;
    let refused = 0;

    async function exec(name, args) {
      try {
        const isPlace = name === 'paper_place_order';
        if (isPlace && refused >= REFUSED_MAX) return err(REFUSED_STOP);
        const a = args ?? {};
        if (typeof a !== 'object' || Array.isArray(a)) {
          if (isPlace) refused++;
          return err('參數必須是物件');
        }
        const writer = Object.hasOwn(WRITERS, name) ? WRITERS[name] : null;
        if (!writer && name !== 'paper_get_account' && name !== 'paper_history') return err(`未知的工具：${name}`);
        for (const k of NUMERIC_ARGS) {
          if (!given(a[k]) || isNum(a[k])) continue;
          if (isPlace) refused++;
          return err(`${k} 必須是有限的數值`);
        }

        if (!writer) {
          const read = await store.load();
          if (!read.ok) return err(read.error);
          return name === 'paper_history' ? history(read.state, a) : ok(accountView(read.state, chart));
        }

        if (name !== 'paper_place_order' && !(typeof a.id === 'string' && a.id)) return err('缺少 id');
        const res = await store.update((state) => {
          // 等鎖期間監控可能已停止：不寫入，也不留下被拒絕的單
          if (signal?.aborted) return { ok: false, error: '監控已停止，未執行。', state };
          // 在鎖內計數，平行呼叫也不會超過
          if (isPlace && refused >= REFUSED_MAX) return refuse(state, REFUSED_STOP);
          const max = state.settings.maxOrdersPerTurn;
          const r = writes >= max
            ? refuse(state, `本回合寫入次數已達上限 maxOrdersPerTurn=${max}`)
            : writer(state, a, { now: clock(), chart });
          if (r.ok) writes++;
          else if (isPlace) refused++;
          return r;
        });
        if (!res.ok) return err(res.error);
        const target = res.order || res.position;
        const elsewhere = !chart || chart.symbol !== target.symbol || chart.interval !== target.interval;
        return ok({
          ...(res.order ? { order: orderView(res.order) } : { position: positionView(res.state, res.position) }),
          note: `下一根 K 線起生效${elsewhere ? `；需圖表切回 ${target.symbol} ${target.interval} 才會處理` : ''}`,
        });
      } catch (e) {
        return err(e?.message || e);
      }
    }

    return { tools: PAPER_TOOLS, exec, promptBlock };
  }

  // ── 使用者操作（面板） ──

  /** 全部平倉。livePrices：{symbol: price}；沒有即時價的持倉用最後的標記價並在結果中註明。 */
  async function flattenAll(livePrices) {
    const prices = Object.fromEntries(Object.entries(livePrices || {}).filter(([, v]) => isNum(v) && v > 0));
    let usedLastMark = [];
    const res = await store.update((state) => {
      usedLastMark = state.positions
        .filter((p) => !Object.hasOwn(prices, p.symbol))
        .map((p) => ({ symbol: p.symbol, price: isNum(p.mark) ? p.mark : p.entry }));
      return flatten(state, { now: clock(), prices });
    });
    if (!res.ok) return { ok: false, error: res.error };
    noteEvents(res.events);
    const note = usedLastMark.length
      ? `沒有即時價，改用最後標記價平倉：${usedLastMark.map((x) => `${x.symbol}@${fmt(x.price)}`).join('、')}`
      : '';
    return { ok: true, closed: res.trades.length, trades: res.trades, usedLastMark, note, state: res.state };
  }

  async function setPaused(paused) {
    const res = await store.update((state) => enginePause(state, paused));
    return res.ok ? { ok: true, paused: res.state.paused, state: res.state } : { ok: false, error: res.error };
  }

  /** 部分更新設定；任一值不合法整筆拒絕。pointValue 整個取代。 */
  async function updateSettings(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, error: '設定必須是物件' };
    const res = await store.update((state) => {
      const next = normalizeSettings({ ...state.settings, ...patch });
      for (const [k, v] of Object.entries(patch)) {
        if (!Object.hasOwn(next, k)) return refuse(state, `未知的設定：${k}`);
        const valid =
          k === 'pointValue'
            ? !!v && typeof v === 'object' && Object.values(v).every((x) => isNum(x) && x > 0)
            : isNum(v) && next[k] === (k === 'maxPositions' || k === 'maxOrdersPerTurn' ? Math.round(v) : v);
        if (!valid) return refuse(state, `設定值不合法：${k}`);
      }
      return { state: { ...state, settings: next }, ok: true };
    });
    return res.ok ? { ok: true, settings: res.state.settings, state: res.state } : { ok: false, error: res.error };
  }

  const restart = (res) => {
    if (res.ok) {
      seenSeq = res.state.seq;
      pendingEvents = [];
    }
    return res;
  };

  /**
   * 重置帳戶（保留設定、幣別與使用者的暫停）。帳戶損毀時也可用，原值已另存備份：
   * 損毀資料裡仍合法的設定照舊、一律改為使用者暫停，並以 message 說明哪些回到預設值。
   */
  async function resetAccount({ initialBalance } = {}) {
    if (given(initialBalance) && !(isNum(initialBalance) && initialBalance > 0)) return { ok: false, error: 'initialBalance 必須大於 0' };
    let notice = null; // 只有重置損毀帳戶時才有
    const res = restart(
      await store.overwrite((cur, damaged) => {
        const kept = damaged ? salvageAccount(damaged.value) : cur;
        const next = createAccount({
          initialBalance: initialBalance ?? kept?.initialBalance,
          currency: kept?.currency,
          settings: kept?.settings,
          now: clock(),
        });
        // 使用者自己按的暫停保留；回撤造成的自動暫停隨重置解除。損毀後重置一律暫停
        if (damaged || cur?.userPaused) Object.assign(next, { paused: true, userPaused: true });
        if (damaged) {
          const lost = kept.lost.filter((k) => !(k === 'initialBalance' && given(initialBalance)));
          const reason = `帳戶資料損毀後已重置並暫停，請確認設定後再恢復交易。${lost.length ? `改回預設值：${lost.join('、')}` : '原有設定全部保留'}。`;
          notice = { type: 'settings_reset', time: clock(), reason };
          next.events.push(notice);
        }
        return next;
      }),
    );
    if (!res.ok || !notice) return res;
    noteEvents([notice]);
    return { ...res, message: notice.reason };
  }

  async function replaceAccount(state) {
    return restart(await store.replaceAccount(state));
  }

  return {
    load,
    getAccount,
    sync,
    turnContext,
    getPaperSummary: async (filter) => summarizeTrades((await store.load()).state, filter || {}),
    flattenAll,
    setPaused,
    updateSettings,
    resetAccount,
    replaceAccount,
    onChange: store.onChange,
  };
}
