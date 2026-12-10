// symbols.js (impl24): instrument specs, trading sessions and settlement dates.
// Pure ES module: no dependencies, no DOM / chrome APIs. Only Intl (for non-Taipei time zones).
//
// Every number carries its source URL. A value that was NOT checked against an official source
// is marked `// ASSUMED` here and listed in the spec's `assumed` array (so the AI can tell the user).
// Margins are deliberately absent: they change often. The caller passes `marginPerContract`.
//
// Checked 2026-12-10 by fetching the pages (VERIFIED):
//   TAIFEX  https://www.taifex.com.tw/cht/2/tX | mTX | tMF | tE | tF | tXO
//   TWSE    https://www.twse.com.tw/rwd/zh/holidaySchedule/holidaySchedule?date=20260101 (and 20270101)
//   Binance https://api.binance.com/api/v3/exchangeInfo , https://fapi.binance.com/fapi/v1/exchangeInfo
// NOT reachable (cmegroup.com answered HTTP 403): every CME / FX value below is ASSUMED.

export const SPEC_AS_OF = '2026-12-10';

const TAIFEX = 'https://www.taifex.com.tw/cht/2/';
const CME_NOTE = 'ASSUMED: cmegroup.com blocked (HTTP 403) on 2026-12-10, value from general knowledge';

// ---------------------------------------------------------------------------------------------
// Taiwan market holidays (no trading). Source: TWSE holidaySchedule API (URL above), weekends
// omitted, days marked "開始交易日" / "最後交易日" omitted (they are trading days). TAIFEX trades
// on TWSE trading days (https://www.taifex.com.tw/cht/2/tX: 「本契約交易日同臺灣證券交易所交易日」).
// Typhoon closures cannot be known in advance. Years not listed are UNKNOWN, not "no holidays".
// ---------------------------------------------------------------------------------------------
export const TW_HOLIDAYS = Object.freeze({
  2026: Object.freeze([
    '2026-01-01', '2026-02-12', '2026-02-13', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
    '2026-02-20', '2026-02-27', '2026-04-03', '2026-04-06', '2026-05-01', '2026-06-19', '2026-09-25',
    '2026-09-28', '2026-10-09', '2026-10-26', '2026-12-25',
  ]),
  2027: Object.freeze([
    '2027-01-01', '2027-02-02', '2027-02-03', '2027-02-04', '2027-02-05', '2027-02-08', '2027-02-09',
    '2027-02-10', '2027-03-01', '2027-04-05', '2027-04-06', '2027-04-30', '2027-06-09', '2027-09-15',
    '2027-09-28', '2027-10-11', '2027-10-25', '2027-12-24', '2027-12-31',
  ]),
});
export const TW_HOLIDAYS_THROUGH = '2027-12-31';

// ---------------------------------------------------------------------------------------------
// Time helpers (all pure)
// ---------------------------------------------------------------------------------------------
const pad2 = (n) => String(n).padStart(2, '0');
const dateStr = (y, m, d) => `${y}-${pad2(m)}-${pad2(d)}`;
const parseDateStr = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
};
export const dowOf = (s) => {
  const p = parseDateStr(s);
  return new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay(); // 0 = Sunday
};
export const addDays = (s, n) => {
  const p = parseDateStr(s);
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d) + n * 86400000);
  return dateStr(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
};
const dayNum = (s) => { const p = parseDateStr(s); return Date.UTC(p.y, p.m - 1, p.d) / 86400000; };
const daysBetween = (a, b) => Math.round(dayNum(b) - dayNum(a));

/** Accepts a Date, unix seconds, unix milliseconds (> 1e11) or an ISO string. Returns unix seconds. */
export function toUnixSec(input) {
  if (input instanceof Date) return Math.floor(input.getTime() / 1000);
  if (typeof input === 'number' && Number.isFinite(input)) return input > 1e11 ? Math.floor(input / 1000) : Math.floor(input);
  if (typeof input === 'string' && input.trim()) {
    const s = input.trim();
    // A bare calendar date means "that day in the instrument's own time zone": handled by callers
    // through localDateOf; here we map it to 00:00 UTC only when the caller asks for unix seconds.
    const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : s);
    if (Number.isFinite(t)) return Math.floor(t / 1000);
  }
  return null;
}

const FIXED_OFFSET_MIN = { 'Asia/Taipei': 480, UTC: 0 }; // Taiwan has had no DST since 1979
const dtfCache = new Map();
function dtf(tz) {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    dtfCache.set(tz, f);
  }
  return f;
}

/** Local wall-clock parts of a unix-seconds instant in `tz`. */
export function localParts(unixSec, tz) {
  let y, m, d, hh, mm, ss;
  if (tz in FIXED_OFFSET_MIN) {
    const t = new Date((unixSec + FIXED_OFFSET_MIN[tz] * 60) * 1000);
    y = t.getUTCFullYear(); m = t.getUTCMonth() + 1; d = t.getUTCDate();
    hh = t.getUTCHours(); mm = t.getUTCMinutes(); ss = t.getUTCSeconds();
  } else {
    const o = {};
    for (const p of dtf(tz).formatToParts(new Date(unixSec * 1000))) o[p.type] = p.value;
    y = +o.year; m = +o.month; d = +o.day; hh = +o.hour % 24; mm = +o.minute; ss = +o.second;
  }
  const date = dateStr(y, m, d);
  return { y, m, d, hh, mm, ss, minutes: hh * 60 + mm, date, dow: dowOf(date) };
}

const tzOffsetSec = (unixSec, tz) => {
  const p = localParts(unixSec, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) / 1000 - unixSec;
};

/** Local date + "HH:MM" in `tz` -> unix seconds (DST-safe for the zones used here). */
export function localToUnix(date, hhmm, tz) {
  const p = parseDateStr(date);
  const [h, m] = hhmm.split(':').map(Number);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, h, m, 0) / 1000;
  let t = asUtc - tzOffsetSec(asUtc, tz);
  t = asUtc - tzOffsetSec(t, tz);
  return t;
}

export function formatLocal(unixSec, tz) {
  const p = localParts(unixSec, tz);
  return `${p.date} ${pad2(p.hh)}:${pad2(p.mm)}`;
}

// ---------------------------------------------------------------------------------------------
// Instrument registry
// ---------------------------------------------------------------------------------------------
const TAIPEI_SESSIONS = Object.freeze([
  // Source: https://www.taifex.com.tw/cht/2/tX 「一般交易時段...營業日上午8:45~下午1:45」
  //         「盤後交易時段...營業日下午3:00~次日上午5:00」 (same wording on mTX, tMF, tE, tF, tXO)
  // `days` = weekday of the local date on which the window STARTS (0 = Sunday). The Friday night
  // window therefore runs until Saturday 05:00 (consistent with "營業日下午3:00~次日上午5:00").
  Object.freeze({ name: 'day', label: '日盤', start: '08:45', end: '13:45', days: [1, 2, 3, 4, 5] }),
  Object.freeze({ name: 'night', label: '夜盤(盤後)', start: '15:00', end: '05:00', days: [1, 2, 3, 4, 5] }),
]);

const taifexSettlement = Object.freeze({
  type: 'taifex-monthly',
  rule: '第三個星期三 (遇假日順延至次一營業日)',
  // https://www.taifex.com.tw/cht/2/tX 「各契約的最後交易日為各該契約交割月份第三個星期三」
  // https://www.taifex.com.tw/cht/2/tX 「最後交易日若為假日...以其最近之次一營業日為最後交易日」
  lastDaySessionEnd: '13:30', // 「到期月份契約最後交易日之交易時間為上午8:45~下午1:30」
  lastDayNoNight: true, // 「到期月份契約最後交易日無盤後交易時段」
});

function taifexFuture(id, aliases, name, nameEn, pointValue, tickSize, page, extra = {}) {
  return Object.freeze({
    id, aliases, kind: 'future', exchange: 'TAIFEX', name, nameEn, currency: 'TWD',
    pointValue, tickSize, qtyStep: 1, minQty: 1, tz: 'Asia/Taipei', calendar: 'TW',
    sessions: TAIPEI_SESSIONS, settlement: taifexSettlement,
    sources: Object.freeze([TAIFEX + page]),
    assumed: Object.freeze([]), // every field above was read from the TAIFEX page 2026-12-10
    ...extra,
  });
}

function cmeFuture(id, name, nameEn, pointValue, tickSize, exchange) {
  return Object.freeze({
    id, aliases: [id], kind: 'future', exchange, name, nameEn, currency: 'USD',
    pointValue, tickSize, qtyStep: 1, minQty: 1, tz: 'America/Chicago', calendar: null,
    // ASSUMED: CME Globex equity-index hours Sun 17:00 - Fri 16:00 CT, daily break 16:00-17:00 CT.
    // Holidays / early closes are NOT modelled. Check https://www.cmegroup.com/trading-hours.html
    sessions: Object.freeze([
      Object.freeze({ name: 'globex', label: 'Globex 電子盤', start: '17:00', end: '16:00', days: [0, 1, 2, 3, 4] }),
    ]),
    // ASSUMED: quarterly Mar/Jun/Sep/Dec, last trading day = 3rd Friday of the contract month.
    settlement: Object.freeze({ type: 'cme-quarterly', rule: '3/6/9/12 月第三個星期五 (ASSUMED)', months: [3, 6, 9, 12] }),
    sources: Object.freeze([`https://www.cmegroup.com/markets/equities/ (${CME_NOTE})`]),
    assumed: Object.freeze(['pointValue', 'tickSize', 'sessions', 'settlement']),
  });
}

function fxSpec(base, quote) {
  const jpy = quote === 'JPY';
  return Object.freeze({
    id: base + quote, aliases: [base + quote], kind: 'fx', exchange: 'FX', name: `${base}/${quote} 外匯`, nameEn: `${base}/${quote}`,
    currency: quote,
    // ASSUMED: 1 standard lot = 100,000 base units -> pointValue = 100000 quote-currency per 1.0 price.
    // Brokers differ (mini/micro lots, CFD). Pass `pointValue` / `qtyStep` to override.
    pointValue: 100000, tickSize: jpy ? 0.001 : 0.00001, qtyStep: 0.01, minQty: 0.01,
    tz: 'America/New_York', calendar: null,
    // ASSUMED: spot FX trades Sun 17:00 ET - Fri 17:00 ET.
    sessions: Object.freeze([Object.freeze({ name: 'fx24x5', label: '外匯 24x5', start: '17:00', end: '17:00', days: [0, 1, 2, 3, 4] })]),
    settlement: null,
    sources: Object.freeze([]),
    assumed: Object.freeze(['pointValue', 'tickSize', 'qtyStep', 'sessions']),
  });
}

const BINANCE_SPOT = 'https://api.binance.com/api/v3/exchangeInfo';
const BINANCE_PERP = 'https://fapi.binance.com/fapi/v1/exchangeInfo';
// Verified 2026-12-10 from the two exchangeInfo endpoints above (PRICE_FILTER.tickSize,
// LOT_SIZE.stepSize/minQty, NOTIONAL / MIN_NOTIONAL). Binance changes these without notice.
const BINANCE_KNOWN = {
  spot: {
    BTC: { tickSize: 0.01, qtyStep: 0.00001, minQty: 0.00001, minNotional: 5 },
    ETH: { tickSize: 0.01, qtyStep: 0.0001, minQty: 0.0001, minNotional: 5 },
    SOL: { tickSize: 0.01, qtyStep: 0.001, minQty: 0.001, minNotional: 5 },
  },
  perp: {
    BTC: { tickSize: 0.1, qtyStep: 0.001, minQty: 0.001, minNotional: 50 },
    ETH: { tickSize: 0.01, qtyStep: 0.001, minQty: 0.001, minNotional: 20 },
    SOL: { tickSize: 0.01, qtyStep: 0.01, minQty: 0.01, minNotional: 5 },
  },
};

function cryptoSpec(base, quote, perp, exchange) {
  const known = quote === 'USDT' && BINANCE_KNOWN[perp ? 'perp' : 'spot'][base];
  const venueOk = !exchange || exchange === 'BINANCE';
  const v = known || { tickSize: null, qtyStep: null, minQty: null, minNotional: null };
  const assumed = known ? (venueOk ? [] : ['tickSize', 'qtyStep', 'minQty']) : ['tickSize', 'qtyStep', 'minQty'];
  return Object.freeze({
    id: `${base}${quote}${perp ? '.P' : ''}`, aliases: [], kind: perp ? 'crypto-perp' : 'crypto-spot',
    exchange: exchange || 'BINANCE', name: `${base}/${quote} ${perp ? '永續合約' : '現貨'}`, nameEn: `${base}${quote}${perp ? ' perpetual' : ' spot'}`,
    currency: quote, pointValue: 1, // 1 quote-currency per 1.0 price per 1 base unit (linear contract, size 1 base)
    tickSize: v.tickSize, qtyStep: v.qtyStep, minQty: v.minQty, minNotional: v.minNotional,
    tz: 'UTC', calendar: null, sessions: null, alwaysOpen: true, settlement: null,
    sources: Object.freeze(known ? [perp ? BINANCE_PERP : BINANCE_SPOT] : []),
    assumed: Object.freeze(assumed),
    venueNote: known && !venueOk ? `規格取自 Binance，${exchange} 的 tick/數量單位可能不同` : (!known ? '此幣種規格未查證，tick/數量單位未知' : null),
  });
}

const REGISTRY = [
  taifexFuture('TX', ['TXF', 'TX'], '臺股期貨(大台)', 'TAIEX Futures', 200, 1, 'tX'),
  // MTX also lists weekly contracts (Wed expiry): https://www.taifex.com.tw/cht/2/mTX 「交易當週星期三加掛之契約...最後交易日為掛牌日次二週之星期三」
  taifexFuture('MTX', ['MXF', 'MTX'], '小型臺指期貨(小台)', 'Mini-TAIEX Futures', 50, 1, 'mTX', { hasWeeklyContracts: true }),
  taifexFuture('TMF', ['TMF'], '微型臺指期貨(微台)', 'Micro-TAIEX Futures', 10, 1, 'tMF'),
  taifexFuture('TE', ['EXF', 'TE'], '電子期貨', 'TAIEX Electronic Sector Futures', 4000, 0.05, 'tE'), // tick 0.05 = TWD 200 (page)
  taifexFuture('TF', ['FXF', 'TF'], '金融期貨', 'TAIEX Finance Sector Futures', 1000, 0.2, 'tF'), // tick 0.2 = TWD 200 (page)
  cmeFuture('ES', 'E-mini S&P 500 期貨', 'E-mini S&P 500', 50, 0.25, 'CME'), // ASSUMED USD 50/pt, tick 0.25 = USD 12.50
  cmeFuture('MES', 'Micro E-mini S&P 500 期貨', 'Micro E-mini S&P 500', 5, 0.25, 'CME'), // ASSUMED USD 5/pt, USD 1.25/tick
  cmeFuture('NQ', 'E-mini Nasdaq-100 期貨', 'E-mini Nasdaq-100', 20, 0.25, 'CME'), // ASSUMED USD 20/pt, USD 5/tick
  cmeFuture('MNQ', 'Micro E-mini Nasdaq-100 期貨', 'Micro E-mini Nasdaq-100', 2, 0.25, 'CME'), // ASSUMED USD 2/pt, USD 0.50/tick
  cmeFuture('YM', 'E-mini Dow 期貨', 'E-mini Dow', 5, 1, 'CBOT'), // ASSUMED USD 5/pt, tick 1 = USD 5
  cmeFuture('MYM', 'Micro E-mini Dow 期貨', 'Micro E-mini Dow', 0.5, 1, 'CBOT'), // ASSUMED USD 0.5/pt, USD 0.50/tick
  cmeFuture('RTY', 'E-mini Russell 2000 期貨', 'E-mini Russell 2000', 50, 0.1, 'CME'), // ASSUMED USD 50/pt, USD 5/tick
  cmeFuture('M2K', 'Micro E-mini Russell 2000 期貨', 'Micro E-mini Russell 2000', 5, 0.1, 'CME'), // ASSUMED USD 5/pt, USD 0.50/tick
];

const FX_CCY = ['EUR', 'GBP', 'AUD', 'NZD', 'USD', 'CAD', 'CHF', 'JPY'];
const FX_RE = new RegExp(`^(${FX_CCY.join('|')})(${FX_CCY.join('|')})$`);
const CRYPTO_RE = /^([A-Z0-9]{2,12}?)(USDT|USDC|FDUSD|BUSD|USD|EUR)(\.P|PERP)?$/;
const TAIFEX_SUFFIX = /^(\d{1,2}!|[A-Z]?\d{1,4})?$/; // TX1!  TXFA6  TX2026
const CME_SUFFIX = /^(\d{1,2}!|[FGHJKMNQUVXZ]\d{1,4})?$/; // ES1!  ESZ2026  ESZ6

const ROOT_INDEX = [];
for (const spec of REGISTRY) for (const a of spec.aliases) ROOT_INDEX.push({ alias: a, spec });
ROOT_INDEX.sort((a, b) => b.alias.length - a.alias.length);

export const KNOWN_ROOTS = Object.freeze(REGISTRY.map((s) => s.id));
export const listSpecs = () => REGISTRY.slice();
export const getSpecById = (id) => REGISTRY.find((s) => s.id === String(id).toUpperCase()) || null;

/**
 * Resolve a TradingView symbol ("TAIFEX:TX1!", "BINANCE:BTCUSDT.P", "CME_MINI:MES1!", "EURUSD").
 * -> { found, spec, exchange, code, warnings[] }
 */
export function lookupSymbol(raw) {
  const s = String(raw ?? '').trim().toUpperCase();
  if (!s) return { found: false, code: '', exchange: null, warnings: ['未提供商品代號'] };
  const i = s.lastIndexOf(':');
  const exchange = i >= 0 ? s.slice(0, i) : null;
  const code = i >= 0 ? s.slice(i + 1) : s;

  for (const { alias, spec } of ROOT_INDEX) {
    if (!code.startsWith(alias)) continue;
    const rest = code.slice(alias.length);
    const re = spec.exchange === 'TAIFEX' ? TAIFEX_SUFFIX : CME_SUFFIX;
    if (re.test(rest)) return { found: true, spec, exchange, code, warnings: [] };
  }
  const fx = FX_RE.exec(code);
  if (fx && fx[1] !== fx[2]) return { found: true, spec: fxSpec(fx[1], fx[2]), exchange, code, warnings: ['外匯口數規格(100,000 單位/手)為預設假設，請依券商調整 pointValue'] };
  const cr = CRYPTO_RE.exec(code);
  if (cr) {
    const spec = cryptoSpec(cr[1], cr[2], Boolean(cr[3]), exchange);
    return { found: true, spec, exchange, code, warnings: spec.venueNote ? [spec.venueNote] : [] };
  }
  return { found: false, code, exchange, warnings: [`未知商品 ${s}`] };
}

const resolveSpec = (specOrSymbol) => {
  if (specOrSymbol && typeof specOrSymbol === 'object' && specOrSymbol.id) return specOrSymbol;
  const r = lookupSymbol(specOrSymbol);
  return r.found ? r.spec : null;
};

// ---------------------------------------------------------------------------------------------
// Settlement
// ---------------------------------------------------------------------------------------------
/** Day-of-month of the n-th `dow` (0 = Sunday) in a month. */
export function nthWeekday(year, month, dow, n) {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  return 1 + ((dow - first + 7) % 7) + (n - 1) * 7;
}

const holidaySet = (extra) => {
  const set = new Set();
  for (const y of Object.keys(TW_HOLIDAYS)) for (const d of TW_HOLIDAYS[y]) set.add(d);
  for (const d of extra || []) set.add(d);
  return set;
};
export const isTaiwanHoliday = (date, extra) => holidaySet(extra).has(date);
export function isTaiwanBusinessDay(date, extra) {
  const dow = dowOf(date);
  return dow >= 1 && dow <= 5 && !holidaySet(extra).has(date);
}
export function nextTaiwanBusinessDay(date, extra) {
  let d = date;
  for (let i = 0; i < 20; i++) {
    if (isTaiwanBusinessDay(d, extra)) return d;
    d = addDays(d, 1);
  }
  return d;
}

/** TAIFEX monthly-contract last trading / settlement day for a delivery month. */
export function taifexMonthlySettlement(year, month, extraHolidays) {
  const nominal = dateStr(year, month, nthWeekday(year, month, 3, 3));
  const date = nextTaiwanBusinessDay(nominal, extraHolidays);
  return { date, nominalDate: nominal, adjustedForHoliday: date !== nominal, contractMonth: `${year}-${pad2(month)}` };
}

/** Local calendar date (YYYY-MM-DD) of `input` in the spec's time zone; bare dates stay as they are. */
export function localDateOf(input, tz) {
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) return input.trim();
  const t = toUnixSec(input);
  return t == null ? null : localParts(t, tz).date;
}

const holidayCoverage = (date, spec, extra) => {
  if (spec.calendar !== 'TW') return null;
  if (date > TW_HOLIDAYS_THROUGH && !(extra && extra.length)) return `${TW_HOLIDAYS_THROUGH} 之後的休市日資料未收錄，結算日可能因假日順延，請對照期交所行事曆`;
  return null;
};

/**
 * Next settlement (last trading day) on or after `from`.
 * @param from Date | unix seconds | ISO string ("2026-12-10" = that Taipei/exchange-local day)
 * @param specOrSymbol spec object, id ("TX") or TradingView symbol
 * @param opts { holidays?: string[] extra non-trading dates }
 * @returns null when the instrument does not settle (crypto spot, FX), else
 *   { date, nominalDate, adjustedForHoliday, contractMonth, daysAway, isToday, rule, warning? }
 */
export function nextSettlement(from, specOrSymbol, opts = {}) {
  const spec = resolveSpec(specOrSymbol);
  if (!spec || !spec.settlement) return null;
  const today = localDateOf(from, spec.tz);
  if (!today) return null;
  const { y, m } = parseDateStr(today);
  const rule = spec.settlement.rule;
  let out = null;
  if (spec.settlement.type === 'taifex-monthly') {
    for (let k = 0; k < 3 && !out; k++) {
      const mm = m + k;
      const s = taifexMonthlySettlement(y + Math.floor((mm - 1) / 12), ((mm - 1) % 12) + 1, opts.holidays);
      if (s.date >= today) out = s;
    }
  } else if (spec.settlement.type === 'cme-quarterly') {
    // ASSUMED rule: third Friday of Mar/Jun/Sep/Dec; exchange holidays not modelled.
    for (let k = 0; k < 14 && !out; k++) {
      const mm = m + k;
      const yy = y + Math.floor((mm - 1) / 12);
      const mo = ((mm - 1) % 12) + 1;
      if (!spec.settlement.months.includes(mo)) continue;
      const nominal = dateStr(yy, mo, nthWeekday(yy, mo, 5, 3));
      if (nominal >= today) out = { date: nominal, nominalDate: nominal, adjustedForHoliday: false, contractMonth: `${yy}-${pad2(mo)}` };
    }
  }
  if (!out) return null;
  const res = { ...out, daysAway: daysBetween(today, out.date), isToday: out.date === today, rule };
  const w = holidayCoverage(out.date, spec, opts.holidays);
  if (w) res.warning = w;
  if (spec.assumed.includes('settlement')) res.assumed = true;
  return res;
}

/**
 * TAIFEX index options (TXO) expire monthly on the 3rd Wednesday and weekly on every Wednesday and
 * Friday (https://www.taifex.com.tw/cht/2/tXO 「星期三到期契約」「星期五到期契約」). Rolling a weekly
 * expiry that falls on a holiday to the next business day is ASSUMED (the monthly rule says so).
 */
export function nextWeeklyOptionExpiries(from, opts = {}) {
  const today = localDateOf(from, 'Asia/Taipei');
  if (!today) return null;
  const find = (dow) => {
    let d = today;
    for (let i = 0; i < 14; i++) {
      if (dowOf(d) === dow) {
        const adj = nextTaiwanBusinessDay(d, opts.holidays);
        if (adj >= today) return { date: adj, nominalDate: d, adjustedForHoliday: adj !== d };
      }
      d = addDays(d, 1);
    }
    return null;
  };
  return { wednesday: find(3), friday: find(5), assumed: ['holidayRollForWeekly'] };
}

// ---------------------------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------------------------
const toMin = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

/** Is a window that STARTS on local date `d` tradable? (weekday + holiday calendar) */
function windowStartsOn(spec, w, d) {
  if (!w.days.includes(dowOf(d))) return false;
  if (spec.calendar === 'TW' && isTaiwanHoliday(d)) return false;
  return true;
}

/** Windows (start/end unix) of every session that starts on one of the given local dates. */
function windowsOnDates(spec, dates) {
  const out = [];
  for (const d of dates) {
    for (const w of spec.sessions) {
      if (!windowStartsOn(spec, w, d)) continue;
      const overnight = toMin(w.end) <= toMin(w.start);
      const startUnix = localToUnix(d, w.start, spec.tz);
      const endUnix = localToUnix(overnight ? addDays(d, 1) : d, w.end, spec.tz);
      out.push({ name: w.name, label: w.label, startDate: d, startUnix, endUnix });
    }
  }
  return out;
}

/**
 * Which session is `unixSec` in?
 * -> { inSession, name ('day'|'night'|'globex'|'24/7'|'closed'), label, startsAt, endsAt, nextOpen,
 *      localTime, tz, settlementDay?, note? }  (startsAt/endsAt/nextOpen are unix seconds)
 */
export function sessionOf(unixSec, specOrSymbol, opts = {}) {
  const spec = resolveSpec(specOrSymbol);
  const t = toUnixSec(unixSec);
  if (!spec || t == null) return null;
  const base = { tz: spec.tz, localTime: formatLocal(t, spec.tz) };
  if (spec.alwaysOpen) return { ...base, inSession: true, name: '24/7', label: '全天候交易' };

  const today = localParts(t, spec.tz).date;
  const cands = windowsOnDates(spec, [addDays(today, -1), today]);
  const hit = cands.find((c) => t >= c.startUnix && t < c.endUnix);
  let res;
  if (hit) {
    res = { ...base, inSession: true, name: hit.name, label: hit.label, startsAt: hit.startUnix, endsAt: hit.endUnix };
  } else {
    const future = windowsOnDates(spec, Array.from({ length: 10 }, (_, i) => addDays(today, i)))
      .filter((c) => c.startUnix > t)
      .sort((a, b) => a.startUnix - b.startUnix);
    res = { ...base, inSession: false, name: 'closed', label: '休市', nextOpen: future.length ? future[0].startUnix : null, nextOpenName: future.length ? future[0].name : null };
  }
  if (spec.settlement?.type === 'taifex-monthly') {
    const [yy, mo] = [localParts(t, spec.tz).y, localParts(t, spec.tz).m];
    const st = taifexMonthlySettlement(yy, mo, opts.holidays);
    if (st.date === today) {
      res.settlementDay = true;
      res.note = '今日為到期月份契約最後交易日：該月份日盤至 13:30 收盤、無盤後；其他月份照常 08:45-13:45 與 15:00-05:00';
    }
  }
  return res;
}

export const isInSession = (unixSec, specOrSymbol, opts) => {
  const r = sessionOf(unixSec, specOrSymbol, opts);
  return r ? r.inSession : null;
};

/** Plain, JSON-safe view of a spec (no frozen arrays of objects the model does not need). */
export function describeSpec(spec) {
  const tickValue = spec.tickSize != null ? Math.round(spec.tickSize * spec.pointValue * 1e8) / 1e8 : null;
  return {
    id: spec.id, name: spec.name, kind: spec.kind, exchange: spec.exchange, currency: spec.currency,
    pointValue: spec.pointValue, tickSize: spec.tickSize, tickValue, qtyStep: spec.qtyStep, minQty: spec.minQty,
    ...(spec.minNotional != null ? { minNotional: spec.minNotional } : {}),
    verified: spec.assumed.length === 0, assumed: spec.assumed.slice(),
  };
}

// symbols.js defines no tools itself (symbol_info / position_size live in risk.js) but keeps the
// module contract so an integrator can iterate over every analysis module.
export const TOOL_DEFS = [];
export async function runTool(name) {
  return { error: `symbols.js 沒有工具 ${name}；請使用 risk.js 的 symbol_info / position_size` };
}
