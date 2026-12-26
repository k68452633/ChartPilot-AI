/**
 * 模擬交易帳戶的儲存層（chrome.storage.local，key = cp_paper_account）。
 * 引擎（engine.js）是純函式；這裡只負責讀、改、寫與跨視窗的鎖。
 * 損毀的資料：不丟例外、不自動覆寫；原值另存到 cp_paper_account_bad，
 * 只有使用者明確的「重置 / 匯入」（overwrite / replaceAccount）才會蓋掉。
 * 時間一律為 Unix 秒。
 */
import {
  SCHEMA, VERSION, SETTING_RULES, INTEGER_SETTINGS, createAccount, normalizeSettings,
} from './engine.js';

export const STORE_KEY = 'cp_paper_account';
export const BAD_KEY = 'cp_paper_account_bad';
const BAD_OLDER_MAX = 4;

// ───────────────────────────── 鎖 ─────────────────────────────

let lockChain = Promise.resolve();
/** 同一視窗內排隊；有 navigator.locks 時再加跨視窗的鎖。fn 內不可再呼叫 withPaperLock。 */
export function withPaperLock(fn) {
  const locked = () => (globalThis.navigator?.locks?.request ? globalThis.navigator.locks.request(STORE_KEY, () => fn()) : fn());
  const run = lockChain.then(locked, locked);
  lockChain = run.then(() => {}, () => {});
  return run;
}

// ───────────────────────────── 驗證 ─────────────────────────────

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v !== '';
const isText = (v) => typeof v === 'string';
const isBool = (v) => typeof v === 'boolean';
const isFee = (v) => isNum(v) && v >= 0;
const isPos = (v) => isNum(v) && v > 0;
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isBarLimit = (v) => Number.isInteger(v) && v >= 1;
const oneOf = (...list) => (v) => list.includes(v);
const isSide = oneOf('long', 'short');

// 欄位規則：must = 一定要有；nul = 一定要有，可為 null；opt = 程式本身在某些狀態不寫（有寫就要正確）。
// 只在某些狀態才合法的 null／缺欄位，另由 accountProblem 依狀態檢查。
const must = (ok) => ({ ok });
const nul = (ok) => ({ ok: (v) => v === null || ok(v) });
const opt = (ok) => ({ ok, optional: true });
const optNul = (ok) => ({ ok: (v) => v === null || ok(v), optional: true });

/** 回傳第一個不合規則的欄位名稱；全部合格回傳 ''。 */
function badField(obj, spec) {
  if (!isObj(obj)) return 'item';
  for (const [k, rule] of Object.entries(spec)) {
    if (obj[k] === undefined ? !rule.optional : !rule.ok(obj[k])) return k;
  }
  return '';
}
const matches = (spec) => (v) => badField(v, spec) === '';

const ORDER_PENDING = {
  activeFrom: must(isNum), price: opt(isPos), stopLoss: opt(isPos), takeProfit: optNul(isPos), qty: optNul(isPos),
  riskPct: optNul(isPos), expiresAt: optNul(isNum), maxBars: optNul(isBarLimit), cancel: opt(isBool),
};
const POSITION_PENDING = { activeFrom: must(isNum), stopLoss: opt(isPos), takeProfit: optNul(isPos) };

const ITEM_SPECS = {
  orders: {
    id: must(isStr), symbol: must(isStr), interval: must(isStr), side: must(isSide),
    type: must(oneOf('market', 'limit', 'stop')), role: must(oneOf('entry', 'close')),
    status: must(oneOf('open', 'filled', 'cancelled', 'expired', 'rejected')),
    price: nul(isPos), qty: nul(isPos), riskPct: nul(isPos), stopLoss: nul(isPos), takeProfit: nul(isPos),
    placedAt: must(isNum), activeFrom: must(isNum), maxBars: nul(isBarLimit), expiresAt: nul(isNum),
    expireBars: nul(isBarLimit), barsSeen: must(isCount), method: must(isText), setup: must(isText), note: must(isText),
    reason: must(isText), pending: nul(matches(ORDER_PENDING)),
  },
  positions: {
    id: must(isStr), symbol: must(isStr), interval: must(isStr), side: must(isSide), qty: must(isPos), entry: must(isPos),
    entryTime: must(isNum), entryIdxTime: must(isNum), initialStop: must(isPos), stopLoss: must(isPos), takeProfit: nul(isPos),
    fees: must(isFee), barsHeld: must(isCount), mark: must(isPos), maxBars: nul(isBarLimit), fillPhase: must(oneOf('open', 'intrabar')),
    method: must(isText), setup: must(isText), orderId: must(isStr), pending: nul(matches(POSITION_PENDING)),
  },
  fills: {
    id: must(isStr), orderId: nul(isStr), symbol: must(isStr), interval: must(isStr), side: must(isSide),
    role: must(oneOf('entry', 'exit')), qty: must(isPos), price: must(isPos), time: must(isNum), fee: must(isFee),
    reason: opt(isStr),
  },
  trades: {
    id: must(isStr), symbol: must(isStr), interval: must(isStr), side: must(isSide), qty: must(isPos), entry: must(isPos),
    exit: must(isPos), entryTime: must(isNum), exitTime: must(isNum), r: must(isNum), pnl: must(isNum), fees: must(isFee),
    bars: must(isCount), reason: must(isStr), method: must(isText), setup: must(isText),
  },
  equity: { t: must(isNum), equity: must(isNum), balance: must(isNum) },
  events: { type: must(isStr), time: must(isNum) },
};

// 各類事件另外一定要有的欄位（畫面與 AI 提示詞會讀）
const ORDER_EVENT = { orderId: must(isStr), symbol: must(isStr), reason: must(isText) };
const EVENT_SPECS = {
  order_rejected: ORDER_EVENT,
  order_cancelled: ORDER_EVENT,
  qty_cut: { ...ORDER_EVENT, from: must(isPos), to: must(isPos) },
  autopause: { drawdownPct: must(isNum), equity: must(isNum), peakEquity: must(isNum) },
  flatten: { closed: must(isCount), cancelled: must(isCount) },
  gap: { symbol: must(isStr), interval: must(isStr), from: must(isNum), firstBar: must(isNum) },
  stop_change_dropped: { positionId: must(isStr), symbol: must(isStr), stopLoss: must(isPos), keptStop: must(isPos), reason: must(isText) },
  settings_reset: { reason: must(isText) },
};

const settingOk = (k, v) => isNum(v) && SETTING_RULES[k](v) && (!INTEGER_SETTINGS.includes(k) || Number.isInteger(v));

function settingsProblem(st) {
  if (!isObj(st)) return 'settings is missing';
  for (const k of Object.keys(SETTING_RULES)) {
    if (!settingOk(k, st[k])) return `settings.${k} is invalid`;
  }
  if (!(isObj(st.pointValue) && Object.values(st.pointValue).every(isPos))) return 'settings.pointValue is invalid';
  return '';
}

/**
 * 損毀帳戶重置用：從原始資料挑出仍然合法的設定、起始資金與幣別。
 * lost = 只能改回預設值的欄位名稱。
 */
export function salvageAccount(raw) {
  const v = isObj(raw) ? raw : {};
  const src = isObj(v.settings) ? v.settings : {};
  const settings = {};
  const lost = [];
  for (const k of Object.keys(SETTING_RULES)) {
    if (settingOk(k, src[k])) settings[k] = src[k];
    else lost.push(k);
  }
  if (isObj(src.pointValue)) {
    const entries = Object.entries(src.pointValue);
    settings.pointValue = Object.fromEntries(entries.filter(([, x]) => isPos(x)));
    for (const [sym, x] of entries) if (!isPos(x)) lost.push(`pointValue.${sym}`);
  } else lost.push('pointValue');
  const out = { settings, lost };
  if (isPos(v.initialBalance)) out.initialBalance = v.initialBalance;
  else lost.push('initialBalance');
  if (isStr(v.currency)) out.currency = v.currency;
  else lost.push('currency');
  return out;
}

/** 回傳 '' 代表可用；否則為損毀原因。引擎與 createAccount 寫的每個欄位都一定要在。 */
export function accountProblem(v) {
  if (!isObj(v)) return 'not an object';
  if (v.schema !== SCHEMA) return 'unknown schema';
  if (v.version !== VERSION) return `unsupported version ${String(v.version).slice(0, 20)}`;
  if (!isStr(v.currency)) return 'currency is invalid';
  if (!isNum(v.balance)) return 'balance is not a finite number';
  if (!isPos(v.initialBalance)) return 'initialBalance is invalid';
  for (const k of ['paused', 'userPaused', 'autoPaused']) {
    if (!isBool(v[k])) return `${k} is not a boolean`;
  }
  if (v.paused !== (v.userPaused || v.autoPaused)) return 'paused does not match userPaused / autoPaused';
  if (!isNum(v.peakEquity)) return 'peakEquity is not a finite number';
  if (!isPos(v.allTimePeak)) return 'allTimePeak is invalid';
  if (!(isNum(v.maxDrawdownPct) && v.maxDrawdownPct >= 0)) return 'maxDrawdownPct is invalid';
  if (!isCount(v.seq)) return 'seq is invalid';
  const bad = settingsProblem(v.settings);
  if (bad) return bad;
  const cursorOk = (c) => isObj(c) && isPos(c.openDone) && isNum(c.closedDone) && c.closedDone >= 0 && c.closedDone <= c.openDone;
  if (!isObj(v.cursor) || !Object.values(v.cursor).every(cursorOk)) return 'cursor is invalid';
  if (!isObj(v.lastPrice) || !Object.values(v.lastPrice).every(isPos)) return 'lastPrice is invalid';
  for (const [name, spec] of Object.entries(ITEM_SPECS)) {
    if (!Array.isArray(v[name])) return `${name} is not an array`;
    for (const item of v[name]) {
      const field = badField(item, spec) || (name === 'events' ? badField(item, EVENT_SPECS[item.type] || {}) : '');
      if (field) return `${name} has an invalid item (${field})`;
    }
  }
  for (const o of v.orders) {
    if ((o.price === null) !== (o.type === 'market')) return 'orders has a price that does not match its type';
    if (o.role === 'close' && o.type !== 'market') return 'orders has a close order that is not market';
    if (o.role === 'entry' && (o.stopLoss === null || (o.qty === null && o.riskPct === null))) return 'orders has an entry without stopLoss or size';
    // 排隊中的修改套用後也必須仍有停損與數量，否則之後每次寫入都會被拒絕
    const next = { ...o, ...(o.pending || {}) };
    if (o.role === 'entry' && (next.stopLoss === null || (next.qty === null && next.riskPct === null))) return 'orders has a pending change without stopLoss or size';
  }
  for (const f of v.fills) {
    if (f.role === 'entry' && f.orderId === null) return 'fills has an entry without orderId';
    if (f.role === 'exit' && (f.reason === undefined || (f.reason === 'close' && f.orderId === null))) return 'fills has an incomplete exit';
  }
  if (v.positions.some((p) => p.entry === p.initialStop)) return 'positions has entry equal to initialStop';
  // 回撤基準 <= 0 只可能是「虧到權益 <= 0 之後按恢復」，那時最大回撤必定已 >= 100%
  if (v.peakEquity <= 0 && v.maxDrawdownPct < 100) return 'peakEquity is invalid';
  if (!v.equity.length) return 'equity is empty';
  // 處理過 K 線的帳戶一定有游標：cursor 與 lastPrice 成對，持倉／成交／權益點都要有對應
  const keys = Object.keys(v.cursor);
  if (keys.length !== Object.keys(v.lastPrice).length || !keys.every((k) => Object.hasOwn(v.lastPrice, k))) return 'cursor and lastPrice do not match';
  const unseen = (x) => !Object.hasOwn(v.cursor, `${x.symbol}|${x.interval}`);
  if (v.positions.some(unseen) || v.trades.some(unseen)) return 'cursor is missing for a position or trade';
  if (!keys.length && v.equity.length > 1) return 'cursor is empty but bars were processed';
  return '';
}

/** 通過驗證的帳戶 -> 副本（未知的設定鍵在此丟掉）。缺欄位在 accountProblem 就被擋下，不補預設值。 */
function clean(v) {
  const s = structuredClone(v);
  s.settings = normalizeSettings(s.settings);
  return s;
}

// ───────────────────────────── store ─────────────────────────────

/**
 * @param {{storage?: {get:Function,set:Function,onChanged?:object}, now?: () => number}} [opts]
 *   storage 預設 chrome.storage.local；now 回傳 Unix 秒。
 */
export function createPaperStore({ storage, now } = {}) {
  const area = () => storage || globalThis.chrome.storage.local;
  const clock = typeof now === 'function' ? now : () => Math.floor(Date.now() / 1000);

  /** 讀不到可信的帳戶時給呼叫端看的替代品：暫停中的新帳戶（不會自動寫回）。 */
  function fallback(type, reason) {
    const s = createAccount({ now: clock() });
    s.paused = true;
    s.events.push({ type, time: clock(), reason });
    return s;
  }

  async function keepBadCopy(value, reason) {
    const prev = (await area().get(BAD_KEY))?.[BAD_KEY];
    if (prev && JSON.stringify(prev.value) === JSON.stringify(value)) return;
    const older = prev ? [{ savedAt: prev.savedAt, reason: prev.reason, value: prev.value }, ...(prev.older || [])] : [];
    await area().set({ [BAD_KEY]: { savedAt: clock(), reason, value, older: older.slice(0, BAD_OLDER_MAX) } });
  }

  /** 不上鎖的讀取；一律回傳物件，不丟例外。 */
  async function read() {
    let raw;
    try {
      raw = (await area().get(STORE_KEY))?.[STORE_KEY];
    } catch (err) {
      const error = `無法讀取模擬帳戶：${err?.message || err}`;
      return { ok: false, corrupt: false, error, state: fallback('storage_error', error) };
    }
    if (raw === undefined) return { ok: true, corrupt: false, state: createAccount({ now: clock() }) };
    let reason;
    try {
      reason = accountProblem(raw);
      if (!reason) return { ok: true, corrupt: false, state: clean(raw) };
    } catch (err) {
      reason = String(err?.message || err);
    }
    let backedUp = true;
    try {
      await keepBadCopy(raw, reason);
    } catch (_) {
      backedUp = false;
    }
    const error = `模擬帳戶資料損毀（${reason}）。${backedUp ? `原值已備份到 ${BAD_KEY}` : '備份失敗'}；請重置或匯入帳戶。`;
    return { ok: false, corrupt: true, backedUp, error, raw, state: fallback('storage_corrupt', error) };
  }

  async function write(state) {
    await area().set({ [STORE_KEY]: state });
  }

  const failed = (error, state) => ({ ok: false, error, ...(state ? { state } : {}) });

  function load() {
    return withPaperLock(read)
      .then(({ raw: _raw, ...res }) => res)
      .catch((err) => failed(String(err?.message || err), fallback('storage_error', 'lock failed')));
  }

  /**
   * 讀－改－寫。mutator(state) 回傳引擎形式的 {state, ok, ...}；state 有變才寫入。
   * 帳戶讀不到或損毀時不呼叫 mutator、不寫入。
   */
  function update(mutator) {
    return withPaperLock(async () => {
      const cur = await read();
      if (!cur.ok) return failed(cur.error, cur.state);
      const before = JSON.stringify(cur.state);
      const res = mutator(cur.state);
      if (res?.state && JSON.stringify(res.state) !== before) {
        // 寫入前再驗一次：絕不把下次會被判定損毀的內容（例如 Infinity→null）存進去
        const bad = accountProblem(res.state);
        if (bad) return failed(`帳戶資料無效（${bad}），未寫入。`, cur.state);
        await write(res.state);
      }
      return res;
    }).catch((err) => failed(`模擬帳戶寫入失敗：${err?.message || err}`));
  }

  /** 使用者明確要求的覆寫（重置 / 匯入）。make(目前帳戶或 null, 損毀時的原值 {value}) 回傳新的帳戶。 */
  function overwrite(make) {
    return withPaperLock(async () => {
      const cur = await read();
      if (!cur.ok && !cur.corrupt) return failed(cur.error);
      if (cur.corrupt && !cur.backedUp) return failed('損毀的原值備份失敗，未覆寫。');
      const next = make(cur.ok ? cur.state : null, cur.ok ? null : { value: cur.raw });
      const reason = accountProblem(next);
      if (reason) return failed(`帳戶資料無效（${reason}），未寫入。`);
      const state = clean(next);
      await write(state);
      return { ok: true, state };
    }).catch((err) => failed(`模擬帳戶寫入失敗：${err?.message || err}`));
  }

  function replaceAccount(state) {
    return overwrite(() => state);
  }

  /** 帳戶變動通知（含其他視窗）。cb(新帳戶；被刪除或損毀時為 null)。回傳取消訂閱函式。 */
  function onChange(cb) {
    const own = storage?.onChanged;
    const target = own || globalThis.chrome?.storage?.onChanged;
    if (!target?.addListener) return () => {};
    const listener = (changes, areaName) => {
      if ((!own && areaName !== 'local') || !changes?.[STORE_KEY]) return;
      const v = changes[STORE_KEY].newValue;
      try {
        cb(v !== undefined && !accountProblem(v) ? clean(v) : null);
      } catch (_) {
        /* 監聽者的錯誤不影響儲存 */
      }
    };
    target.addListener(listener);
    return () => target.removeListener?.(listener);
  }

  return { load, update, overwrite, replaceAccount, onChange };
}

export const loadAccount = () => createPaperStore().load();
export const replaceAccount = (state) => createPaperStore().replaceAccount(state);
export const onChange = (cb) => createPaperStore().onChange(cb);
