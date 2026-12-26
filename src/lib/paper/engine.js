// Paper-trading engine (slice S1): pure state-in / state-out. No storage, no clock, no network.
// Every API takes a state object and returns a NEW state (the input is never mutated). Time is
// always passed in (`ctx.now`, seconds); bar times are bar OPEN times in seconds.
// Fill rules are identical to runBacktest (src/lib/analysis/backtest.js) when feePct = slippagePct = 0.
//
// Extra fields beyond the plan's state shape (documented for the store / import slices):
//   state.seq (id counter), state.events[] (gap / autopause / flatten / reject / stop_change_dropped, capped),
//   order.pending ({activeFrom, ...changes} | null), position.mark / barsHeld / fillPhase / orderId,
//   order.expireBars / barsSeen (expiry by bars really seen), state.lastPrice[symbol|interval] (newest processed close),
//   state.userPaused / autoPaused (paused = either), state.allTimePeak / maxDrawdownPct (statistics, never reset by resume).
//
// Limits (maxRiskPct, maxLeverage) are hard: checked when an order is placed or modified, and again at the fill.
// Pausing blocks new orders and modifications only: orders placed before a pause may still fill, protective exits always run.

export const SCHEMA = 'chartpilot.paper';
export const VERSION = 1;
export const TOOL_METHODS = ['elliott', 'sr', 'fib', 'smc', 'mixed'];

export const DEFAULT_SETTINGS = Object.freeze({
  feePct: 0.05, // per side, % of notional
  slippagePct: 0.02, // adverse, % of price
  maxRiskPct: 2,
  maxPositions: 3,
  maxOrdersPerTurn: 3,
  maxLeverage: 1,
  autoPauseDdPct: 20,
  qtyStep: 0.0001,
  pointValue: Object.freeze({}),
});

export const CAPS = Object.freeze({ fills: 500, trades: 2000, equity: 1000, events: 200, orders: 500 });

// ───────────────────────────── helpers ─────────────────────────────

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const numOrNull = (v) => {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const sgn = (side) => (side === 'long' ? 1 : -1);

function cleanText(x, max) {
  return String(x ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** TradingView interval string -> seconds ('15', '60', '1D', 'W', 'S5'); null if unknown. */
export function intervalSeconds(iv) {
  const m = /^(\d*)([SDWM]?)$/i.exec(String(iv ?? '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  const n = m[1] === '' ? 1 : Number(m[1]);
  const unit = m[2].toUpperCase();
  if (unit === '') return n * 60;
  if (unit === 'S') return n;
  if (unit === 'D') return n * 86400;
  if (unit === 'W') return n * 604800;
  return n * 2592000;
}

function stepDecimals(step) {
  const str = String(step);
  const em = /e-(\d+)$/.exec(str);
  const mant = em ? str.slice(0, em.index) : str;
  const dot = mant.indexOf('.');
  const frac = dot < 0 ? 0 : mant.length - dot - 1;
  return Math.min(12, frac + (em ? Number(em[1]) : 0));
}

/** Round DOWN to a multiple of `step`. */
export function floorStep(x, step) {
  if (!(x > 0) || !(step > 0)) return 0;
  const k = Math.floor((x / step) * (1 + 1e-12) + 1e-9);
  return Number((k * step).toFixed(stepDecimals(step)));
}

function capTail(arr, n) {
  if (arr.length > n) arr.splice(0, arr.length - n);
}
function capOrders(orders) {
  let extra = orders.length - CAPS.orders;
  for (let i = 0; i < orders.length && extra > 0; ) {
    if (orders[i].status !== 'open') {
      orders.splice(i, 1);
      extra--;
    } else i++;
  }
}

function nextId(s, prefix) {
  s.seq = (Number(s.seq) || 0) + 1;
  return `${prefix}${s.seq}`;
}

/** 每個數值設定的合法範圍；儲存層驗證與 normalizeSettings 共用。 */
export const SETTING_RULES = Object.freeze({
  feePct: (v) => v >= 0 && v <= 10,
  slippagePct: (v) => v >= 0 && v <= 10,
  maxRiskPct: (v) => v > 0 && v <= 100,
  maxPositions: (v) => v >= 1,
  maxOrdersPerTurn: (v) => v >= 1,
  maxLeverage: (v) => v > 0,
  autoPauseDdPct: (v) => v > 0 && v <= 100,
  qtyStep: (v) => v > 0,
});
export const INTEGER_SETTINGS = Object.freeze(['maxPositions', 'maxOrdersPerTurn']);

export function normalizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const [k, ok] of Object.entries(SETTING_RULES)) {
    const v = numOrNull(r[k]);
    const value = v !== null && ok(v) ? v : DEFAULT_SETTINGS[k];
    out[k] = INTEGER_SETTINGS.includes(k) ? Math.round(value) : value;
  }
  const pointValue = {};
  if (r.pointValue && typeof r.pointValue === 'object') {
    for (const [k, v] of Object.entries(r.pointValue)) {
      const n = numOrNull(v);
      if (n !== null && n > 0) pointValue[k] = n;
    }
  }
  return { ...out, pointValue };
}

export function createAccount(opts = {}) {
  const ib = numOrNull(opts.initialBalance);
  const initialBalance = ib !== null && ib > 0 ? ib : 10000;
  const now = isNum(opts.now) ? opts.now : 0;
  return {
    schema: SCHEMA,
    version: VERSION,
    currency: cleanText(opts.currency || 'USD', 8) || 'USD',
    initialBalance,
    balance: initialBalance,
    paused: false,
    userPaused: false,
    autoPaused: false,
    peakEquity: initialBalance,
    allTimePeak: initialBalance,
    maxDrawdownPct: 0,
    settings: normalizeSettings(opts.settings),
    orders: [],
    positions: [],
    fills: [],
    trades: [],
    equity: [{ t: now, equity: initialBalance, balance: initialBalance }],
    cursor: {},
    lastPrice: {},
    seq: 0,
    events: [],
  };
}

const pointValueOf = (s, symbol) => {
  const v = s.settings.pointValue?.[symbol];
  return isNum(v) && v > 0 ? v : 1;
};

function slipPx(s, side, kind, px) {
  const f = s.settings.slippagePct / 100;
  const buying = (kind === 'entry') === (side === 'long');
  return buying ? px * (1 + f) : px * (1 - f);
}

function unrealized(s, p, price) {
  const mark = isNum(price) ? price : isNum(p.mark) ? p.mark : p.entry;
  return sgn(p.side) * (mark - p.entry) * p.qty * pointValueOf(s, p.symbol) - (p.fees || 0);
}

/** balance + unrealized (marks = last processed close, or `prices[symbol]` when given). */
export function getEquity(state, prices) {
  let eq = state.balance;
  for (const p of state.positions) eq += unrealized(state, p, prices?.[p.symbol]);
  return eq;
}

export function getDrawdownPct(state, prices) {
  const peak = Math.max(state.peakEquity, getEquity(state, prices));
  return peak > 0 ? ((peak - getEquity(state, prices)) / peak) * 100 : 0;
}

const EPS = 1e-9;
/** 超過上限（容許浮點誤差）。 */
const over = (value, limit) => value > limit + Math.abs(limit) * EPS;
/** 單筆風險上限金額。 */
const riskLimit = (s, equity = getEquity(s)) => Math.max(0, (equity * s.settings.maxRiskPct) / 100);
/** 持倉停損打到時相對進場價的虧損（停損在獲利側為 0）。 */
const lossAt = (s, p, sl) => Math.max(0, sgn(p.side) * (p.entry - sl)) * p.qty * pointValueOf(s, p.symbol);
/** 進場價到停損的風險金額。 */
const riskOf = (s, symbol, entry, stop, qty) => Math.abs(entry - stop) * qty * pointValueOf(s, symbol);
/** 全帳戶已開倉的名目金額（以標記價計）。 */
const openNotional = (s) => s.positions.reduce((sum, p) => sum + Math.abs(isNum(p.mark) ? p.mark : p.entry) * p.qty * pointValueOf(s, p.symbol), 0);

function emit(env, ev) {
  env.s.events.push(ev);
  capTail(env.s.events, CAPS.events);
  env.out.events.push(ev);
}

/** F3: a change applies from the first bar with time >= changedAt, never to a bar whose open phase already ran. */
function activeFromFor(s, symbol, interval, now) {
  const cur = s.cursor[`${symbol}|${interval}`];
  return cur && cur.openDone >= now ? cur.openDone + 1 : now;
}

// ───────────────────────────── order API ─────────────────────────────

const fail = (state, error) => ({ state, ok: false, error });

function levelsError(side, ref, sl, tp) {
  if (sl !== null && sl !== undefined && ref !== null) {
    if (side === 'long' ? !(sl < ref) : !(sl > ref)) return `stopLoss ${sl} is on the wrong side of ${ref} for a ${side}`;
  }
  if (tp !== null && tp !== undefined && ref !== null) {
    if (side === 'long' ? !(tp > ref) : !(tp < ref)) return `takeProfit ${tp} is on the wrong side of ${ref} for a ${side}`;
  }
  return null;
}

/** Place an ENTRY order. Malformed input -> {ok:false,error}; rule violations -> recorded as a rejected order. */
export function placeOrder(state, input, ctx = {}) {
  const now = ctx.now;
  if (!isNum(now)) return fail(state, 'ctx.now (seconds) is required');
  if (state.paused) return fail(state, 'paper account is paused: placing orders is disabled');
  const o = input && typeof input === 'object' ? input : {};
  const symbol = cleanText(o.symbol, 64);
  const interval = cleanText(o.interval, 8);
  if (!symbol) return fail(state, 'symbol is required');
  if (intervalSeconds(interval) === null) return fail(state, `unknown interval: ${interval}`);
  if (o.side !== 'long' && o.side !== 'short') return fail(state, "side must be 'long' or 'short'");
  const type = o.type || 'market';
  if (!['market', 'limit', 'stop'].includes(type)) return fail(state, 'type must be market, limit or stop');
  const price = type === 'market' ? null : numOrNull(o.price);
  if (type !== 'market' && !(price > 0)) return fail(state, `${type} order needs a price > 0`);
  const stopLoss = numOrNull(o.stopLoss);
  if (!(stopLoss > 0)) return fail(state, 'stopLoss is required for an entry (R needs it)');
  const takeProfit = numOrNull(o.takeProfit);
  if (o.takeProfit !== null && o.takeProfit !== undefined && takeProfit === null) return fail(state, 'takeProfit is not a number');
  if (takeProfit !== null && !(takeProfit > 0)) return fail(state, 'takeProfit must be > 0');
  const lerr = levelsError(o.side, price, stopLoss, takeProfit);
  if (lerr) return fail(state, lerr);
  const qty = numOrNull(o.qty);
  const riskPct = numOrNull(o.riskPct);
  if (qty !== null && !(qty > 0)) return fail(state, 'qty must be > 0');
  if (riskPct !== null && !(riskPct > 0)) return fail(state, 'riskPct must be > 0');
  if (qty === null && riskPct === null) return fail(state, 'give qty or riskPct');
  const maxBars = numOrNull(o.maxBars);
  if (maxBars !== null && !(maxBars >= 1)) return fail(state, 'maxBars must be >= 1');
  const expiresAt = numOrNull(o.expiresAt);
  const expireBars = numOrNull(o.expireBars);
  if (expireBars !== null && !(expireBars >= 1)) return fail(state, 'expireBars must be >= 1');

  const s = structuredClone(state);
  const order = {
    id: nextId(s, 'o'),
    symbol,
    interval,
    side: o.side,
    type,
    role: 'entry',
    price,
    qty,
    riskPct,
    stopLoss,
    takeProfit,
    maxBars: maxBars === null ? null : Math.floor(maxBars),
    placedAt: now,
    activeFrom: activeFromFor(s, symbol, interval, now),
    expiresAt,
    expireBars: expireBars === null ? null : Math.floor(expireBars),
    barsSeen: 0,
    method: TOOL_METHODS.includes(o.method) ? o.method : 'mixed',
    setup: cleanText(o.setup, 80),
    note: cleanText(o.note, 300),
    status: 'open',
    reason: '',
    pending: null,
  };
  let why = '';
  if (riskPct !== null && riskPct > s.settings.maxRiskPct) why = `riskPct ${riskPct} > maxRiskPct ${s.settings.maxRiskPct}`;
  else if (s.positions.some((p) => p.symbol === symbol)) why = `a position in ${symbol} is already open (close it first)`;
  else if (s.positions.length + s.orders.filter((x) => x.status === 'open' && x.role === 'entry').length >= s.settings.maxPositions) {
    why = `maxPositions ${s.settings.maxPositions} reached`;
  }
  // 明確指定 qty 也受 maxRiskPct 限制；市價單以呼叫端提供的最新價估算（成交時再驗一次）
  const ref = type === 'market' ? numOrNull(ctx.refPrice) : price;
  if (!why && qty !== null && ref !== null) {
    const risk = riskOf(s, symbol, ref, stopLoss, qty);
    const limit = riskLimit(s);
    if (over(risk, limit)) {
      const largest = floorStep(limit / (Math.abs(ref - stopLoss) * pointValueOf(s, symbol)), s.settings.qtyStep);
      why = `qty ${qty} risks ${Number(risk.toFixed(2))} > maxRiskPct ${s.settings.maxRiskPct}% (${Number(limit.toFixed(2))}); largest allowed qty is ${largest}`;
    }
  }
  if (why) {
    order.status = 'rejected';
    order.reason = why;
  }
  s.orders.push(order);
  capOrders(s.orders);
  return { state: s, ok: !why, order, ...(why ? { error: why } : {}) };
}

/** Queue a change to an open order (price, stopLoss, takeProfit, qty, riskPct, expiresAt, maxBars); applies from the next bar (F3). */
export function modifyOrder(state, id, changes, ctx = {}) {
  const now = ctx.now;
  if (!isNum(now)) return fail(state, 'ctx.now (seconds) is required');
  if (state.paused) return fail(state, 'paper account is paused: modifying orders is disabled');
  const idx = state.orders.findIndex((x) => x.id === id);
  if (idx < 0) return fail(state, `no such order: ${id}`);
  const cur = state.orders[idx];
  if (cur.status !== 'open') return fail(state, `order ${id} is ${cur.status}, not open`);
  const c = changes && typeof changes === 'object' ? changes : {};
  const patch = {};
  for (const k of ['price', 'stopLoss', 'takeProfit', 'qty', 'riskPct', 'expiresAt', 'maxBars']) {
    if (!(k in c)) continue;
    if (c[k] === null) {
      if (['price', 'stopLoss', 'qty'].includes(k) && !(k === 'qty' && cur.riskPct !== null)) return fail(state, `${k} cannot be cleared`);
      patch[k] = null;
      continue;
    }
    const v = numOrNull(c[k]);
    if (v === null) return fail(state, `${k} is not a number`);
    if (k !== 'expiresAt' && !(v > 0)) return fail(state, `${k} must be > 0`);
    if (k === 'maxBars' && !(v >= 1)) return fail(state, 'maxBars must be >= 1');
    patch[k] = k === 'maxBars' ? Math.floor(v) : v;
  }
  if (!Object.keys(patch).length) return fail(state, 'nothing to change');
  if ('price' in patch && cur.type === 'market') return fail(state, 'a market order has no price');
  if (patch.riskPct !== undefined && patch.riskPct !== null && patch.riskPct > state.settings.maxRiskPct) {
    return fail(state, `riskPct ${patch.riskPct} > maxRiskPct ${state.settings.maxRiskPct}`);
  }
  const eff = { ...cur, ...(cur.pending || {}), ...patch };
  const lerr = levelsError(cur.side, cur.type === 'market' ? null : eff.price, eff.stopLoss, eff.takeProfit);
  if (lerr) return fail(state, lerr);
  if (eff.qty === null && eff.riskPct === null) return fail(state, 'give qty or riskPct');
  // 改單不得讓風險超過上限；比原本更緊（風險不增加）一律允許。riskPct 定量的單由上面的 riskPct 檢查與成交時把關
  if (eff.qty !== null) {
    const before = { ...cur, ...(cur.pending || {}) };
    const market = cur.type === 'market';
    const ref = market ? numOrNull(ctx.refPrice) : eff.price;
    if (ref !== null) {
      const risk = riskOf(state, cur.symbol, ref, eff.stopLoss, eff.qty);
      const was =
        before.qty !== null
          ? riskOf(state, cur.symbol, market ? ref : before.price, before.stopLoss, before.qty)
          : (getEquity(state) * before.riskPct) / 100;
      const limit = riskLimit(state);
      if (over(risk, limit) && over(risk, was)) {
        return fail(state, `the change would risk ${Number(risk.toFixed(2))} > maxRiskPct ${state.settings.maxRiskPct}% (${Number(limit.toFixed(2))})`);
      }
    }
  }
  const s = structuredClone(state);
  const o = s.orders[idx];
  o.pending = { ...(o.pending || {}), ...patch, activeFrom: activeFromFor(s, o.symbol, o.interval, now) };
  return { state: s, ok: true, order: o };
}

/** Cancel an open order; takes effect from the next bar (F3). Allowed while paused. */
export function cancelOrder(state, id, ctx = {}) {
  const now = ctx.now;
  if (!isNum(now)) return fail(state, 'ctx.now (seconds) is required');
  const idx = state.orders.findIndex((x) => x.id === id);
  if (idx < 0) return fail(state, `no such order: ${id}`);
  if (state.orders[idx].status !== 'open') return fail(state, `order ${id} is ${state.orders[idx].status}, not open`);
  const s = structuredClone(state);
  const o = s.orders[idx];
  o.pending = { ...(o.pending || {}), cancel: true, activeFrom: activeFromFor(s, o.symbol, o.interval, now) };
  return { state: s, ok: true, order: o };
}

const findPosition = (s, ref) => s.positions.findIndex((p) => p.id === ref || p.symbol === ref);

/** Queue a new stopLoss / takeProfit (null removes the target) on an open position; applies from the next bar. */
export function modifyPosition(state, ref, changes, ctx = {}) {
  const now = ctx.now;
  if (!isNum(now)) return fail(state, 'ctx.now (seconds) is required');
  if (state.paused) return fail(state, 'paper account is paused: modifying positions is disabled');
  const idx = findPosition(state, ref);
  if (idx < 0) return fail(state, `no open position: ${ref}`);
  const c = changes && typeof changes === 'object' ? changes : {};
  const patch = {};
  if ('stopLoss' in c) {
    const v = numOrNull(c.stopLoss);
    if (!(v > 0)) return fail(state, 'stopLoss must be a number > 0');
    patch.stopLoss = v;
  }
  if ('takeProfit' in c) {
    if (c.takeProfit === null) patch.takeProfit = null;
    else {
      const v = numOrNull(c.takeProfit);
      if (!(v > 0)) return fail(state, 'takeProfit must be a number > 0 or null');
      patch.takeProfit = v;
    }
  }
  if (!Object.keys(patch).length) return fail(state, 'nothing to change');
  // 新的停損／停利必須在目前標記價的正確一側，否則下一根開盤就立刻出場
  const cur = state.positions[idx];
  const lerr = levelsError(cur.side, isNum(cur.mark) ? cur.mark : cur.entry, patch.stopLoss, patch.takeProfit);
  if (lerr) return fail(state, lerr);
  // 開倉風險 = 停損打到時相對進場價的虧損（停損已在獲利側則為 0）。放寬到超過上限一律拒絕
  if ('stopLoss' in patch) {
    const unit = cur.qty * pointValueOf(state, cur.symbol);
    const was = lossAt(state, cur, cur.pending?.stopLoss ?? cur.stopLoss);
    const risk = lossAt(state, cur, patch.stopLoss);
    const limit = riskLimit(state);
    if (over(risk, limit) && over(risk, was)) {
      const widest = Number((cur.entry - (sgn(cur.side) * limit) / unit).toPrecision(8));
      return fail(state, `stopLoss ${patch.stopLoss} would risk ${Number(risk.toFixed(2))} > maxRiskPct ${state.settings.maxRiskPct}% (${Number(limit.toFixed(2))}); widest allowed stop is ${widest}`);
    }
  }
  const s = structuredClone(state);
  const p = s.positions[idx];
  p.pending = { ...(p.pending || {}), ...patch, activeFrom: activeFromFor(s, p.symbol, p.interval, now) };
  return { state: s, ok: true, position: p };
}

/** Close a whole position with a market order that fills at the next bar open (F4). Allowed while paused. */
export function closePosition(state, ref, ctx = {}) {
  const now = ctx.now;
  if (!isNum(now)) return fail(state, 'ctx.now (seconds) is required');
  const idx = findPosition(state, ref);
  if (idx < 0) return fail(state, `no open position: ${ref}`);
  const p0 = state.positions[idx];
  if (state.orders.some((o) => o.status === 'open' && o.role === 'close' && o.symbol === p0.symbol && !(o.pending && o.pending.cancel))) {
    return fail(state, `a close order for ${p0.symbol} is already pending`);
  }
  const s = structuredClone(state);
  const p = s.positions[idx];
  const order = {
    id: nextId(s, 'o'),
    symbol: p.symbol,
    interval: p.interval,
    side: p.side, // the side of the position being closed
    type: 'market',
    role: 'close',
    price: null,
    qty: null,
    riskPct: null,
    stopLoss: null,
    takeProfit: null,
    maxBars: null,
    placedAt: now,
    activeFrom: activeFromFor(s, p.symbol, p.interval, now),
    expiresAt: null,
    expireBars: null,
    barsSeen: 0,
    method: p.method,
    setup: p.setup,
    note: cleanText(ctx.note, 300),
    status: 'open',
    reason: '',
    pending: null,
  };
  s.orders.push(order);
  capOrders(s.orders);
  return { state: s, ok: true, order };
}

/**
 * 使用者暫停／恢復。回撤自動暫停後恢復：回撤基準（peakEquity）改為目前權益，才不會立刻再被暫停；
 * allTimePeak / maxDrawdownPct 保留給統計。
 */
export function setPaused(state, paused) {
  const s = structuredClone(state);
  if (paused) s.userPaused = true;
  else {
    if (s.autoPaused) {
      s.peakEquity = getEquity(s);
      // 權益 <= 0 時恢復：回撤基準跟著 <= 0；同時把 >= 100% 的回撤記入統計（儲存層靠它辨認這種合法狀態）
      if (s.peakEquity <= 0) s.maxDrawdownPct = Math.max(s.maxDrawdownPct || 0, ((s.allTimePeak - s.peakEquity) / s.allTimePeak) * 100);
    }
    s.userPaused = false;
    s.autoPaused = false;
  }
  s.paused = !!paused;
  return { state: s, ok: true };
}

// ───────────────────────────── fills / exits ─────────────────────────────

function pushFill(env, f) {
  env.s.fills.push(f);
  capTail(env.s.fills, CAPS.fills);
  env.out.fills.push(f);
}

function rejectOrder(env, order, reason, time) {
  order.status = 'rejected';
  order.reason = reason;
  emit(env, { type: 'order_rejected', time, orderId: order.id, symbol: order.symbol, reason });
}

/** Enter at the final price `px` (slippage already applied by the caller). */
function fillEntry(env, order, px, phase, b) {
  const s = env.s;
  const t = b.time;
  if (s.positions.some((p) => p.symbol === order.symbol)) return rejectOrder(env, order, `a position in ${order.symbol} is already open`, t);
  if (s.positions.length >= s.settings.maxPositions) return rejectOrder(env, order, `maxPositions ${s.settings.maxPositions} reached`, t);
  if (!(px > 0)) return rejectOrder(env, order, `fill price ${px} is not > 0`, t);
  const long = order.side === 'long';
  const dist = Math.abs(px - order.stopLoss);
  if (long ? !(order.stopLoss < px) : !(order.stopLoss > px)) return rejectOrder(env, order, `stopLoss ${order.stopLoss} is on the wrong side of the fill ${px}`, t);
  if (order.takeProfit !== null && (long ? !(order.takeProfit > px) : !(order.takeProfit < px))) {
    return rejectOrder(env, order, `takeProfit ${order.takeProfit} is on the wrong side of the fill ${px}`, t);
  }
  const pv = pointValueOf(s, order.symbol);
  const equity = getEquity(s);
  let qty = order.qty;
  if (qty === null) qty = floorStep(((equity * order.riskPct) / 100) / (dist * pv), s.settings.qtyStep);
  if (!(qty > 0)) return rejectOrder(env, order, 'qty rounds to 0 (risk too small for the stop distance)', t);
  const wanted = qty;
  const cuts = [];
  // 成交價（跳空、滑價）讓風險超過上限時縮量
  const riskQty = floorStep(riskLimit(s, equity) / (dist * pv), s.settings.qtyStep);
  if (qty > riskQty) {
    qty = riskQty;
    cuts.push('maxRiskPct');
  }
  if (!(qty > 0)) return rejectOrder(env, order, `qty rounds to 0: one step would risk more than maxRiskPct ${s.settings.maxRiskPct}%`, t);
  // maxLeverage 管全帳戶：只能用已開倉名目金額以外的剩餘額度
  const open = openNotional(s);
  const roomQty = floorStep((equity * s.settings.maxLeverage - open) / (px * pv), s.settings.qtyStep);
  if (!(roomQty > 0)) {
    order.status = 'cancelled';
    order.reason = `maxLeverage ${s.settings.maxLeverage}: no room left (open notional ${Number(open.toFixed(2))})`;
    return emit(env, { type: 'order_cancelled', time: t, orderId: order.id, symbol: order.symbol, reason: order.reason });
  }
  if (qty > roomQty) {
    qty = roomQty;
    cuts.push('maxLeverage');
  }
  if (cuts.length) emit(env, { type: 'qty_cut', time: t, orderId: order.id, symbol: order.symbol, from: Math.min(wanted, Number.MAX_VALUE), to: qty, reason: cuts.join('+') });
  const fee = (s.settings.feePct / 100) * px * qty * pv;
  const pos = {
    id: nextId(s, 'p'),
    symbol: order.symbol,
    interval: order.interval,
    side: order.side,
    qty,
    entry: px,
    entryTime: t,
    entryIdxTime: t,
    initialStop: order.stopLoss,
    stopLoss: order.stopLoss,
    takeProfit: order.takeProfit,
    pending: null,
    maxBars: order.maxBars,
    method: order.method,
    setup: order.setup,
    fees: fee,
    mark: px,
    barsHeld: 0,
    fillPhase: phase,
    orderId: order.id,
  };
  s.positions.push(pos);
  order.status = 'filled';
  order.reason = 'filled';
  pushFill(env, { id: nextId(s, 'f'), orderId: order.id, symbol: order.symbol, interval: order.interval, side: order.side, role: 'entry', qty, price: px, time: t, fee });
}

/** Exit a position at `rawPx`; `slip` applies adverse slippage (stop / time / close / flatten, not target). */
function exitPosition(env, p, rawPx, reason, time, bars, slip, closeOrder) {
  const s = env.s;
  const px = slip ? slipPx(s, p.side, 'exit', rawPx) : rawPx;
  const pv = pointValueOf(s, p.symbol);
  // 進場費按進場時的費率（已記在持倉），出場費按現在的費率：持倉中改費率也不會倒退手續費
  const exitFee = (s.settings.feePct / 100) * px * p.qty * pv;
  const fees = p.fees + exitFee;
  const pnl = sgn(p.side) * (px - p.entry) * p.qty * pv - fees;
  const r = (sgn(p.side) * (px - p.entry)) / Math.abs(p.entry - p.initialStop);
  s.balance += pnl;
  const trade = {
    id: nextId(s, 't'),
    symbol: p.symbol,
    interval: p.interval,
    side: p.side,
    qty: p.qty,
    entry: p.entry,
    exit: px,
    entryTime: p.entryTime,
    exitTime: time,
    r,
    pnl,
    fees,
    bars,
    reason,
    method: p.method,
    setup: p.setup,
  };
  s.trades.push(trade);
  capTail(s.trades, CAPS.trades);
  env.out.trades.push(trade);
  pushFill(env, { id: nextId(s, 'f'), orderId: closeOrder ? closeOrder.id : null, symbol: p.symbol, interval: p.interval, side: p.side, role: 'exit', qty: p.qty, price: px, time, fee: exitFee, reason });
  s.positions.splice(s.positions.indexOf(p), 1);
  for (const o of s.orders) {
    if (o.status === 'open' && o.role === 'close' && o.symbol === p.symbol) {
      if (o === closeOrder) {
        o.status = 'filled';
        o.reason = 'filled';
      } else {
        o.status = 'cancelled';
        o.reason = 'position closed';
      }
    }
  }
}

function checkDrawdown(env, time) {
  const s = env.s;
  const eq = getEquity(s);
  if (eq > s.peakEquity) s.peakEquity = eq;
  // 歷史最高權益與最大回撤只供統計：恢復交易時不重設
  s.allTimePeak = Math.max(isNum(s.allTimePeak) ? s.allTimePeak : s.peakEquity, eq);
  const worst = s.allTimePeak > 0 ? ((s.allTimePeak - eq) / s.allTimePeak) * 100 : 0;
  s.maxDrawdownPct = Math.max(isNum(s.maxDrawdownPct) ? s.maxDrawdownPct : 0, worst);
  const dd = s.peakEquity > 0 ? ((s.peakEquity - eq) / s.peakEquity) * 100 : 0;
  if (!s.autoPaused && dd >= s.settings.autoPauseDdPct) {
    s.autoPaused = true;
    s.paused = true;
    emit(env, { type: 'autopause', time, drawdownPct: dd, equity: eq, peakEquity: s.peakEquity });
  }
}

/** UI "flatten all": close every position NOW at the live price (+/- slippage), cancel open orders. Works while paused. */
export function flatten(state, ctx = {}) {
  const now = ctx.now;
  if (!isNum(now)) return fail(state, 'ctx.now (seconds) is required');
  const s = structuredClone(state);
  const env = { s, out: { events: [], fills: [], trades: [] } };
  const n = s.positions.length;
  for (const p of [...s.positions]) {
    const live = numOrNull(ctx.prices?.[p.symbol]);
    const px = live > 0 ? live : isNum(p.mark) ? p.mark : p.entry;
    const cur = s.cursor[`${p.symbol}|${p.interval}`];
    const bars = (p.barsHeld || 0) + (cur && cur.openDone > cur.closedDone && cur.openDone >= p.entryIdxTime ? 1 : 0);
    exitPosition(env, p, px, 'flatten', now, Math.max(1, bars), true, null);
  }
  let cancelled = 0;
  for (const o of s.orders) {
    if (o.status === 'open') {
      o.status = 'cancelled';
      o.reason = 'flatten';
      o.pending = null;
      cancelled++;
    }
  }
  emit(env, { type: 'flatten', time: now, closed: n, cancelled });
  checkDrawdown(env, now);
  return { state: s, ok: true, ...env.out };
}

// ───────────────────────────── bar processing ─────────────────────────────

function cleanBars(bars) {
  if (!Array.isArray(bars)) return [];
  const byTime = new Map();
  for (const b of bars) {
    if (b && isNum(b.time) && b.time > 0 && [b.open, b.high, b.low, b.close].every((v) => isNum(v) && v > 0)) {
      byTime.set(b.time, { time: b.time, open: b.open, high: b.high, low: b.low, close: b.close });
    }
  }
  return [...byTime.values()].sort((a, c) => a.time - c.time);
}

const inKey = (x, symbol, interval) => x.symbol === symbol && x.interval === interval;

function applyPendings(env, symbol, interval, b) {
  const s = env.s;
  for (const o of s.orders) {
    if (o.status !== 'open' || !inKey(o, symbol, interval) || !o.pending || o.pending.activeFrom > b.time) continue;
    const { activeFrom, cancel, ...changes } = o.pending;
    void activeFrom;
    o.pending = null;
    if (cancel) {
      o.status = 'cancelled';
      o.reason = 'cancelled';
    } else Object.assign(o, changes);
  }
  for (const p of s.positions) {
    if (!inKey(p, symbol, interval) || !p.pending || p.pending.activeFrom > b.time) continue;
    const { activeFrom, ...changes } = p.pending;
    void activeFrom;
    p.pending = null;
    // 生效當下再驗一次風險上限（排隊後上限或權益可能變小）：放寬且超限就丟掉、保留舊停損；收緊一律照做
    const sl = changes.stopLoss;
    if (sl !== undefined && sgn(p.side) * (sl - p.stopLoss) < 0) {
      const risk = lossAt(s, p, sl);
      const limit = riskLimit(s);
      if (over(risk, limit)) {
        delete changes.stopLoss;
        const reason = `would risk ${Number(risk.toFixed(2))} > maxRiskPct ${s.settings.maxRiskPct}% (${Number(limit.toFixed(2))})`;
        emit(env, { type: 'stop_change_dropped', time: b.time, positionId: p.id, symbol: p.symbol, stopLoss: sl, keptStop: p.stopLoss, reason });
      }
    }
    Object.assign(p, changes);
  }
}

function openPhase(env, symbol, interval, b) {
  const s = env.s;
  applyPendings(env, symbol, interval, b);
  for (const o of s.orders) {
    if (o.status !== 'open' || !inKey(o, symbol, interval)) continue;
    // 只數下單後真正收到的 K 線（休市不消耗）；第 expireBars + 1 根開盤時失效，之前最多存活 expireBars 根
    const limited = isNum(o.expireBars) && o.activeFrom <= b.time;
    if (limited) o.barsSeen = (o.barsSeen || 0) + 1;
    if ((o.expiresAt !== null && o.expiresAt <= b.time) || (limited && o.barsSeen > o.expireBars)) {
      o.status = 'expired';
      o.reason = 'expired';
    }
  }
  // F6 gap exits (only on bars after the fill bar)
  for (const p of [...s.positions]) {
    if (!inKey(p, symbol, interval) || !(p.entryIdxTime < b.time)) continue;
    const long = p.side === 'long';
    if (long ? b.open <= p.stopLoss : b.open >= p.stopLoss) exitPosition(env, p, b.open, 'stop', b.time, p.barsHeld + 1, true, null);
    else if (p.takeProfit !== null && (long ? b.open >= p.takeProfit : b.open <= p.takeProfit)) exitPosition(env, p, b.open, 'target', b.time, p.barsHeld + 1, false, null);
  }
  // F4 market close orders
  for (const o of s.orders) {
    if (o.status !== 'open' || o.role !== 'close' || !inKey(o, symbol, interval) || o.activeFrom > b.time) continue;
    const p = s.positions.find((x) => x.symbol === o.symbol);
    if (!p) {
      o.status = 'cancelled';
      o.reason = 'no position';
    } else exitPosition(env, p, b.open, 'close', b.time, p.barsHeld + 1, true, o);
  }
  // entries that fill at the open: market (F4), gapped limit / stop (F5)
  const entries = s.orders.filter((o) => o.status === 'open' && o.role === 'entry' && inKey(o, symbol, interval) && o.activeFrom <= b.time);
  for (const o of entries) {
    const long = o.side === 'long';
    if (o.type === 'market') fillEntry(env, o, slipPx(s, o.side, 'entry', b.open), 'open', b);
    else if (o.type === 'limit') {
      if (long ? b.open <= o.price : b.open >= o.price) fillEntry(env, o, b.open, 'open', b);
    } else if (long ? b.open >= o.price : b.open <= o.price) fillEntry(env, o, slipPx(s, o.side, 'entry', b.open), 'open', b);
  }
}

function restPhase(env, symbol, interval, b) {
  const s = env.s;
  // F5 intrabar touch for limit / stop entries
  const entries = s.orders.filter((o) => o.status === 'open' && o.role === 'entry' && o.type !== 'market' && inKey(o, symbol, interval) && o.activeFrom <= b.time);
  for (const o of entries) {
    const long = o.side === 'long';
    if (o.type === 'limit') {
      if (long ? b.low <= o.price : b.high >= o.price) fillEntry(env, o, o.price, 'intrabar', b);
    } else if (long ? b.high >= o.price : b.low <= o.price) fillEntry(env, o, slipPx(s, o.side, 'entry', o.price), 'intrabar', b);
  }
  // F6 / F7 intrabar exits, F8 maxBars
  for (const p of [...s.positions]) {
    if (!inKey(p, symbol, interval)) continue;
    p.barsHeld += 1;
    const long = p.side === 'long';
    const stopHit = long ? b.low <= p.stopLoss : b.high >= p.stopLoss;
    let tgtHit = p.takeProfit !== null && (long ? b.high >= p.takeProfit : b.low <= p.takeProfit);
    if (p.fillPhase === 'intrabar' && p.entryIdxTime === b.time) tgtHit = false; // F7: SL only on an intrabar-entry bar
    if (stopHit) exitPosition(env, p, p.stopLoss, 'stop', b.time, p.barsHeld, true, null); // same-bar SL+TP -> stop
    else if (tgtHit) exitPosition(env, p, p.takeProfit, 'target', b.time, p.barsHeld, false, null);
    else if (p.maxBars !== null && p.barsHeld >= p.maxBars) exitPosition(env, p, b.close, 'time', b.time, p.barsHeld, true, null);
  }
}

function markKey(s, symbol, interval, price) {
  for (const p of s.positions) if (inKey(p, symbol, interval)) p.mark = price;
}

/**
 * Process the loaded bars of one symbol+interval. Safe to call again with overlapping bars: each bar gets its open phase once and
 * its close phase once (cursor). Bars older than the newest processed one change nothing (only the newest may still update,
 * and only until it has been processed as closed).
 * Returns {state, events, fills, trades} (the new ones only) and newest {symbol, interval, price, barTime} | null.
 * input: {symbol, interval, bars:[{time,open,high,low,close}], now}
 */
export function processBars(state, input) {
  const now = input?.now;
  const symbol = cleanText(input?.symbol, 64);
  const interval = cleanText(input?.interval, 8);
  const loaded = cleanBars(input?.bars);
  const empty = { events: [], fills: [], trades: [] };
  if (!isNum(now)) return { state, ok: false, error: 'now (seconds) is required', ...empty };
  if (!symbol || !interval) return { state, ok: false, error: 'symbol and interval are required', ...empty };
  const key = `${symbol}|${interval}`;
  const seen = state.cursor[key];
  // 比已處理過的最新 K 線舊的資料（回放、舊視窗）不得影響標記價、權益、回撤、暫停、成交與驗價
  const bars = loaded.filter((b) => b.time >= (seen?.openDone || 0));
  if (!bars.length) {
    const newest = loaded.length && seen ? { symbol, interval, price: state.lastPrice?.[key] ?? null, barTime: seen.openDone } : null;
    return { state, ok: true, newest, ...empty };
  }
  const s = structuredClone(state);
  const env = { s, out: { events: [], fills: [], trades: [] } };
  const iv = intervalSeconds(interval);
  const cur = s.cursor[key] || (s.cursor[key] = { openDone: 0, closedDone: 0 });

  // F12 catch-up: the cursor is older than anything we can see -> continue from the first loaded bar and say so
  if (cur.closedDone > 0 && loaded[0].time > cur.closedDone + (iv || 0)) {
    emit(env, { type: 'gap', time: now, symbol, interval, from: cur.closedDone, firstBar: loaded[0].time });
  }

  const last = bars.length - 1;
  // 最新這根先前已按收盤處理過：之後再收到的版本（例如較舊的形成中快照）不得改動價格
  const stale = bars[last].time <= cur.closedDone;
  for (let k = 0; k <= last; k++) {
    const b = bars[k];
    const closed = k < last || (iv !== null && b.time + iv <= now); // F2
    if (b.time > cur.openDone) {
      openPhase(env, symbol, interval, b);
      cur.openDone = b.time;
    }
    if (closed && b.time > cur.closedDone) {
      restPhase(env, symbol, interval, b);
      markKey(s, symbol, interval, b.close);
      cur.closedDone = b.time;
      checkDrawdown(env, b.time);
      const eq = getEquity(s);
      const lastPt = s.equity[s.equity.length - 1];
      if (!lastPt || (b.time > lastPt.t && (s.positions.length > 0 || eq !== lastPt.equity))) {
        s.equity.push({ t: b.time, equity: eq, balance: s.balance });
        capTail(s.equity, CAPS.equity);
      }
    }
  }
  // equity marks use the forming bar close (live price)
  if (!stale) {
    markKey(s, symbol, interval, bars[last].close);
    s.lastPrice[key] = bars[last].close;
  }
  checkDrawdown(env, bars[last].time);
  capOrders(s.orders);
  return { state: s, ok: true, newest: { symbol, interval, price: s.lastPrice[key], barTime: cur.openDone }, ...env.out };
}
