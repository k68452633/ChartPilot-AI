// taifex.js (impl28): 台指期籌碼 from the official TAIFEX open API.
// Pure ES module: no dependencies, no DOM / chrome APIs. Network only through ctx.fetch (mockable).
//
// Source: https://openapi.taifex.com.tw/v1  (spec: /swagger.json, all GET, NO parameters).
// Checked by curl on 2026-12-10 (VERIFIED, fixtures in tests/ext/fixtures/taifex/):
//   - The API returns only the LATEST trading day (plus PutCallRatio history, plus the previous
//     complete WEEK in ...BytheWeek). There is no date parameter, so the `date` argument of the
//     tools can only be checked against the data date, never used to fetch an older day.
//   - Contract names are Chinese: 臺股期貨 / 小型臺指期貨 / 微型臺指期貨 (not TX / MTX / TMF).
//   - Content-Type is application/octet-stream: never trust the MIME type, parse the text.
//   - No CORS header: call from the service worker / side panel (host_permissions), not the page.
// INFERRED (not stated in the docs): TypeOfTraders 0 = 全部交易人, 1 = 特定法人 (all-month row of
//   TX: 特定法人 Top10Buy 102,738 <= 全部 104,698); SettlementMonth 999912 = 所有月份,
//   666666 = unknown (all zeros) and ignored.
// 大台等值: TX 1, MTX 1/4 (50 vs 200 元/點), TMF 1/20 (10 vs 200 元/點); TAIFEX's own large-trader
//   file names TX "臺股期貨(TX+MTX/4)", which agrees with the MTX factor.
// Expiry dates of weekly options (W = Wednesday, F = Friday, number = n-th such weekday of the
//   month, monthly = 3rd Wednesday) are computed from the contract code; a holiday shift is NOT
//   applied, so they are marked approximate.

export const API_BASE = 'https://openapi.taifex.com.tw/v1';
export const TIMEOUT_MS = 10_000;
export const CACHE_TTL_MS = 10 * 60 * 1000;

export const CONTRACT_MAP = Object.freeze({
  '臺股期貨': 'TX',
  '小型臺指期貨': 'MTX',
  '微型臺指期貨': 'TMF',
});
export const TX_EQUIVALENT = Object.freeze({ TX: 1, MTX: 1 / 4, TMF: 1 / 20 });
const CONTRACT_NAME = Object.freeze({ TX: '臺股期貨', MTX: '小型臺指期貨', TMF: '微型臺指期貨' });
const INSTITUTIONS = ['foreign', 'trust', 'dealer'];
const INST_LABEL = { foreign: '外資', trust: '投信', dealer: '自營商' };

const PATH = Object.freeze({
  instFut: '/MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate',
  instFutWeek: '/MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheWeek',
  instOpt: '/MarketDataOfMajorInstitutionalTradersDetailsOfCallsAndPutsBytheDate',
  putCall: '/PutCallRatio',
  dailyOpt: '/DailyMarketReportOpt',
  large: '/OpenInterestOfLargeTradersFutures',
});

// ---------------------------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------------------------
const DATE_DESC = '資料日期 YYYY-MM-DD 或 YYYYMMDD(選填)。TAIFEX 開放 API 只提供最新交易日,不同日期時仍回傳最新日並附警告。';

export const TOOL_DEFS = [
  {
    name: 'taifex_institutional',
    description: '查詢三大法人(外資/投信/自營商)台指期貨(大台 TX、小台 MTX、微台 TMF)未平倉淨口數、換算成大台等值的外資淨部位,以及臺指選擇權買權/賣權淨未平倉。想知道法人籌碼偏多或偏空、外資期貨淨單時呼叫。',
    parameters: {
      type: 'object',
      properties: { date: { type: 'string', description: DATE_DESC } },
      required: [],
    },
  },
  {
    name: 'taifex_options_oi',
    description: '查詢臺指選擇權 Put/Call 比(成交量與未平倉)近期趨勢,以及近月各到期日買權/賣權未平倉最大的履約價(買權最大 OI 視為壓力、賣權最大 OI 視為支撐)。要判斷選擇權市場的壓力支撐與多空氣氛時呼叫。',
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: DATE_DESC },
        days: { type: 'integer', description: 'Put/Call 趨勢顯示的交易日數,3-20,預設 10。' },
        expiries: { type: 'integer', description: '顯示最近幾個到期日的履約價分布,1-4,預設 3(一定包含最近的月選)。' },
      },
      required: [],
    },
  },
  {
    name: 'taifex_large_traders',
    description: '查詢台指期貨(TX,含小台 1/4 換算)大額交易人未平倉:前 5 大與前 10 大交易人的買方、賣方部位與多空差,分「所有月份」與「近月」,並區分全部交易人與特定法人。想看大戶籌碼集中度與方向時呼叫。',
    parameters: {
      type: 'object',
      properties: { date: { type: 'string', description: DATE_DESC } },
      required: [],
    },
  },
];

// ---------------------------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------------------------
export function parseNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.replace(/,/g, '').replace(/%$/, '').trim();
  if (s === '' || s === '-' || s === '--') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const round = (n, d = 0) => {
  if (n == null || !Number.isFinite(n)) return null;
  const f = 10 ** d;
  return Math.round(n * f) / f;
};
const fmt = (n) => (n == null ? 'n/a' : Math.round(n).toLocaleString('en-US'));
const sfmt = (n) => (n == null ? 'n/a' : `${n > 0 ? '+' : ''}${fmt(n)}`);

/** 'YYYYMMDD' | 'YYYY-MM-DD' | 'YYYY/MM/DD' -> 'YYYYMMDD' (valid calendar date) or null. */
export function normalizeDate(s) {
  if (s == null) return null;
  const m = /^(\d{4})[-/]?(\d{2})[-/]?(\d{2})$/.exec(String(s).trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${m[1]}${m[2]}${m[3]}`;
}
export const toIso = (yyyymmdd) => (yyyymmdd && /^\d{8}$/.test(yyyymmdd)
  ? `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}` : null);

/** Chinese contract name -> 'TX' | 'MTX' | 'TMF' | null (台 and 臺 are treated the same). */
export function mapContract(name) {
  if (typeof name !== 'string') return null;
  return CONTRACT_MAP[name.trim().replace(/台/g, '臺')] ?? null;
}

/** Item column -> 'foreign' | 'trust' | 'dealer' | null. */
export function mapInstitution(item) {
  if (typeof item !== 'string') return null;
  if (item.includes('外資')) return 'foreign';
  if (item.includes('投信')) return 'trust';
  if (item.includes('自營')) return 'dealer';
  return null;
}

function nthWeekday(year, month, weekday, n) {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const day = 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCMonth() !== month - 1) return null;
  return dt.toISOString().slice(0, 10);
}

/**
 * Approximate expiry date ('YYYY-MM-DD') of a TXO ContractMonth(Week) code, else null.
 *   202612 monthly -> 3rd Wednesday; 202612W2 -> 2nd Wednesday; 202612F3 -> 3rd Friday.
 */
export function expiryDate(code) {
  const m = /^(\d{4})(\d{2})(?:([WF])(\d))?$/.exec(String(code ?? ''));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return null;
  if (!m[3]) return nthWeekday(y, mo, 3, 3);
  return nthWeekday(y, mo, m[3] === 'W' ? 3 : 5, Number(m[4]));
}
export const isMonthlyCode = (code) => /^\d{6}$/.test(String(code ?? ''));

// ---------------------------------------------------------------------------------------------
// Errors, cache, fetch (ctx.fetch only)
// ---------------------------------------------------------------------------------------------
export class TaifexError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TaifexError';
    this.code = code;
  }
}

const CACHE = new Map(); // key -> { t, v }
const SNAPSHOTS = new Map(); // data date -> TX-equivalent snapshot (for dailyChange)
export function clearCache() {
  CACHE.clear();
  SNAPSHOTS.clear();
}
const nowMs = (ctx) => (typeof ctx?.now === 'function' ? ctx.now() : Date.now());

async function cached(ctx, key, loader) {
  const t = nowMs(ctx);
  const hit = CACHE.get(key);
  if (hit && t - hit.t < CACHE_TTL_MS) return hit.v;
  const v = await loader();
  CACHE.set(key, { t, v });
  return v;
}

/**
 * Scan flat JSON objects ({...} without nesting, as TAIFEX rows are) out of a text buffer and call
 * cb(obj) for each. Returns the unconsumed tail (an incomplete object) to prepend to the next chunk.
 * This is what keeps the 4.4 MB DailyMarketReportOpt response from being held as one parsed array.
 */
export function scanFlatObjects(buf, cb) {
  let pos = 0;
  for (;;) {
    const i = buf.indexOf('{', pos);
    if (i < 0) return '';
    const j = buf.indexOf('}', i);
    if (j < 0) return buf.slice(i);
    let obj = null;
    let end = j;
    for (let tries = 0; ; tries++) {
      try { obj = JSON.parse(buf.slice(i, end + 1)); break; } catch { /* a '}' inside a string, or incomplete */ }
      const nx = buf.indexOf('}', end + 1);
      if (nx < 0) return buf.slice(i);
      if (tries >= 3) { end = j; obj = null; break; }
      end = nx;
    }
    if (obj && typeof obj === 'object') cb(obj);
    pos = end + 1;
  }
}

const parseErr = (why) => new TaifexError('parse', `TAIFEX 回傳內容無法解析(${why})`);

async function readJsonArray(res) {
  let data;
  if (typeof res.text === 'function') {
    const s = String(await res.text()).replace(/^﻿/, '').trim();
    if (s.startsWith('<')) throw parseErr('收到 HTML 而非 JSON,可能被擋或維護中');
    try { data = JSON.parse(s); } catch { throw parseErr('不是有效的 JSON'); }
  } else if (typeof res.json === 'function') {
    data = await res.json();
  } else {
    throw parseErr('回應沒有 text/json');
  }
  if (!Array.isArray(data)) throw parseErr('預期為陣列');
  return data;
}

/** Stream a big JSON array, handing each flat object to onObj without keeping the whole text. */
async function readObjectStream(res, onObj, signal) {
  const body = res.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const dec = new TextDecoder('utf-8');
    let tail = '';
    let first = true;
    try {
      for (;;) {
        if (signal?.aborted) throw new TaifexError('timeout', '讀取 TAIFEX 資料時已逾時');
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = typeof value === 'string' ? value : dec.decode(value, { stream: true });
        if (first) {
          first = false;
          if (chunk.replace(/^﻿/, '').trimStart().startsWith('<')) throw parseErr('收到 HTML 而非 JSON');
        }
        tail = scanFlatObjects(tail + chunk, onObj);
      }
      tail = scanFlatObjects(tail + dec.decode(), onObj);
    } finally {
      try { await reader.cancel(); } catch { /* already closed */ }
    }
    return;
  }
  for (const o of await readJsonArray(res)) if (o && typeof o === 'object') onObj(o);
}

async function http(ctx, path, consume) {
  if (typeof ctx?.fetch !== 'function') {
    throw new TaifexError('no_fetch', '此環境未提供網路存取(ctx.fetch),無法查詢 TAIFEX');
  }
  const timeoutMs = Number(ctx.timeoutMs) > 0 ? Number(ctx.timeoutMs) : TIMEOUT_MS;
  const ac = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(new TaifexError('timeout', `連線 TAIFEX 逾時(超過 ${Math.round(timeoutMs / 1000)} 秒)`));
    }, timeoutMs);
  });
  const work = (async () => {
    let res;
    try {
      res = await ctx.fetch(API_BASE + path, { signal: ac.signal });
    } catch (e) {
      if (e instanceof TaifexError) throw e;
      throw new TaifexError('network', `無法連線 TAIFEX:${e?.message || e}`);
    }
    if (!res || res.ok === false || (typeof res.status === 'number' && res.status >= 400)) {
      throw new TaifexError('http', `TAIFEX 伺服器回應 HTTP ${res?.status ?? '?'}`);
    }
    try {
      return await consume(res, ac.signal);
    } catch (e) {
      if (e instanceof TaifexError) throw e;
      throw parseErr(e?.message || String(e));
    }
  })();
  work.catch(() => {}); // the timeout may win the race; never leave an unhandled rejection
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const loadRows = (ctx, path) => cached(ctx, path, () => http(ctx, path, (res) => readJsonArray(res)));

/** DailyMarketReportOpt: keep only TXO 一般盤 rows with OI > 0, in compact form. */
async function loadTxoRows(ctx) {
  return cached(ctx, PATH.dailyOpt, () => http(ctx, PATH.dailyOpt, async (res, signal) => {
    const rows = [];
    let date = null;
    let seen = 0;
    await readObjectStream(res, (o) => {
      seen++;
      if (o.Contract !== 'TXO') { if (!date && o.Date) date = String(o.Date); return; }
      if (o.Date) date = String(o.Date);
      if (o.TradingSession !== '一般') return;
      const oi = parseNum(o.OpenInterest);
      const k = parseNum(o.StrikePrice);
      const cp = o.CallPut === '買權' ? 'C' : o.CallPut === '賣權' ? 'P' : null;
      if (!(oi > 0) || k == null || !cp) return;
      rows.push({ m: String(o['ContractMonth(Week)'] ?? ''), k, cp, oi, vol: parseNum(o.Volume) ?? 0 });
    }, signal);
    if (seen === 0) throw parseErr('沒有任何資料列');
    return { date, rows };
  }));
}

// ---------------------------------------------------------------------------------------------
// Parsers (pure)
// ---------------------------------------------------------------------------------------------
function oiOf(row) {
  return {
    long: parseNum(row['OpenInterest(Long)']),
    short: parseNum(row['OpenInterest(Short)']),
    net: parseNum(row['OpenInterest(Net)']),
    tradeNet: parseNum(row['TradingVolume(Net)']),
  };
}

/**
 * Futures 三大法人 rows (by date or by week) -> { date, contracts:{TX:{foreign,trust,dealer},...} }.
 * Rows of other contracts (股票期貨 ...) are ignored. Week rows use ToDate as the date.
 */
export function parseInstitutionalFutures(rows) {
  const contracts = {};
  let date = null;
  for (const r of Array.isArray(rows) ? rows : []) {
    const c = mapContract(r?.ContractCode);
    const inst = mapInstitution(r?.Item);
    if (!c || !inst) continue;
    (contracts[c] ||= {})[inst] = oiOf(r);
    date = String(r.Date ?? r.ToDate ?? date ?? '') || date;
  }
  return { date, contracts };
}

/** Options 三大法人 rows -> { date, institutions:{foreign:{call:{..},put:{..}},...} } for 臺指選擇權. */
export function parseInstitutionalOptions(rows) {
  const institutions = {};
  let date = null;
  for (const r of Array.isArray(rows) ? rows : []) {
    if (String(r?.ContractCode ?? '').replace(/台/g, '臺') !== '臺指選擇權') continue;
    const inst = mapInstitution(r.Item);
    const side = String(r.CallPut ?? '').toUpperCase() === 'CALL' ? 'call' : String(r.CallPut ?? '').toUpperCase() === 'PUT' ? 'put' : null;
    if (!inst || !side) continue;
    (institutions[inst] ||= {})[side] = oiOf(r);
    date = String(r.Date ?? r.ToDate ?? date ?? '') || date;
  }
  return { date, institutions };
}

/** Net OI in 大台 equivalents, unrounded: { foreign, trust, dealer }. */
export function txEquivalentRaw(contracts) {
  const raw = { foreign: 0, trust: 0, dealer: 0 };
  for (const [c, factor] of Object.entries(TX_EQUIVALENT)) {
    for (const inst of INSTITUTIONS) {
      const net = contracts?.[c]?.[inst]?.net;
      if (net != null) raw[inst] += net * factor;
    }
  }
  return raw;
}

/** Net OI in 大台 equivalents, per institution and total (rounded to whole contracts). */
export function toTxEquivalent(contracts) {
  const raw = txEquivalentRaw(contracts);
  return {
    foreign: round(raw.foreign),
    trust: round(raw.trust),
    dealer: round(raw.dealer),
    total: round(raw.foreign + raw.trust + raw.dealer),
  };
}

/** PutCallRatio rows -> [{date, volRatio, oiRatio, putVolume, callVolume, putOI, callOI}] newest first. */
export function parsePutCall(rows) {
  const out = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    const date = String(r?.Date ?? '');
    if (!/^\d{8}$/.test(date)) continue;
    out.push({
      date,
      volRatio: parseNum(r['PutCallVolumeRatio%']),
      oiRatio: parseNum(r['PutCallOIRatio%']),
      putVolume: parseNum(r.PutVolume),
      callVolume: parseNum(r.CallVolume),
      putOI: parseNum(r.PutOI),
      callOI: parseNum(r.CallOI),
    });
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

const byOiThenStrike = (a, b) => b.oi - a.oi || a.k - b.k;

/**
 * Compact TXO rows ({m,k,cp:'C'|'P',oi}) -> per-expiry top strikes.
 * Keeps the nearest `expiries` expiry dates AFTER `date` (YYYYMMDD; an expiry that falls on the
 * data date is already settled) and always the nearest monthly.
 */
export function analyzeStrikes(rows, { date = null, expiries = 3, top = 3 } = {}) {
  const groups = new Map();
  for (const r of rows ?? []) {
    if (!(r.oi > 0)) continue;
    if (!groups.has(r.m)) groups.set(r.m, []);
    groups.get(r.m).push(r);
  }
  const minDate = toIso(date) ?? '0000-00-00';
  const list = [];
  for (const [code, rs] of groups) {
    const exp = expiryDate(code);
    if (exp && exp > minDate) list.push({ code, exp, rs }); // expiry day itself: already settled
  }
  list.sort((a, b) => (a.exp < b.exp ? -1 : a.exp > b.exp ? 1 : 0));
  const picked = list.slice(0, Math.max(1, expiries));
  const monthly = list.find((e) => isMonthlyCode(e.code));
  if (monthly && !picked.includes(monthly)) picked.push(monthly);
  return picked.map(({ code, exp, rs }) => {
    const calls = rs.filter((r) => r.cp === 'C').sort(byOiThenStrike);
    const puts = rs.filter((r) => r.cp === 'P').sort(byOiThenStrike);
    return {
      expiry: code,
      type: isMonthlyCode(code) ? 'monthly' : code.includes('W') ? 'weeklyWed' : 'weeklyFri',
      expiryDateApprox: exp,
      callWall: calls.slice(0, top).map((r) => ({ strike: r.k, oi: r.oi })),
      putFloor: puts.slice(0, top).map((r) => ({ strike: r.k, oi: r.oi })),
      totalCallOI: calls.reduce((s, r) => s + r.oi, 0),
      totalPutOI: puts.reduce((s, r) => s + r.oi, 0),
    };
  });
}

function sideStats(buy, sell, market) {
  const pct = (v) => (market > 0 && v != null ? round((v / market) * 100, 1) : null);
  return {
    buy,
    sell,
    net: buy != null && sell != null ? buy - sell : null,
    buyPct: pct(buy),
    sellPct: pct(sell),
  };
}
function largeGroup(row) {
  const market = parseNum(row.OIOfMarket);
  return {
    oi: market,
    top5: sideStats(parseNum(row.Top5Buy), parseNum(row.Top5Sell), market),
    top10: sideStats(parseNum(row.Top10Buy), parseNum(row.Top10Sell), market),
  };
}

/**
 * OpenInterestOfLargeTradersFutures rows -> TX large traders.
 * { date, name, allMonths:{allTraders,institutions}, nearestMonth:{month,allTraders,institutions} }
 */
export function parseLargeTraders(rows, contract = 'TX') {
  const mine = (Array.isArray(rows) ? rows : []).filter((r) => r?.Contract === contract);
  if (!mine.length) return null;
  const pick = (month, type) => mine.find((r) => String(r.SettlementMonth) === month && String(r.TypeOfTraders) === type);
  const months = [...new Set(mine.map((r) => String(r.SettlementMonth)))]
    .filter((m) => /^\d{6}$/.test(m) && m !== '999912' && m !== '666666')
    .filter((m) => (parseNum(pick(m, '0')?.OIOfMarket) ?? 0) > 0)
    .sort();
  const block = (month) => {
    const a = pick(month, '0');
    const i = pick(month, '1');
    if (!a) return null;
    return { allTraders: largeGroup(a), institutions: i ? largeGroup(i) : null };
  };
  const all = block('999912');
  if (!all) return null;
  const nm = months[0] ?? null;
  const near = nm ? block(nm) : null;
  return {
    date: String(mine[0].Date ?? '') || null,
    name: mine[0].ContractName ?? null,
    allMonths: all,
    nearestMonth: near ? { month: nm, ...near } : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------------------------
function errorResult(e) {
  const code = e instanceof TaifexError ? e.code : 'internal';
  const msg = e instanceof TaifexError ? e.message : `內部錯誤:${e?.message || e}`;
  return { ok: false, code, error: msg, summary: `台指期籌碼資料取得失敗:${msg}` };
}

function dateCheck(args, dataDate, warnings) {
  const raw = args?.date;
  if (raw == null || raw === '') return;
  const want = normalizeDate(raw);
  if (!want) { warnings.push(`date 參數「${String(raw).slice(0, 20)}」格式無法辨識,已忽略`); return; }
  if (dataDate && want !== dataDate) {
    warnings.push(`TAIFEX 開放 API 只提供最新交易日,無 ${toIso(want)} 的資料,以下為 ${toIso(dataDate)}`);
  }
}

function noData(what) {
  return new TaifexError('no_data', `TAIFEX 目前沒有${what}資料(可能尚未更新或休市)`);
}

async function institutionalTool(args, ctx) {
  const warnings = [];
  const soft = (label) => (e) => { warnings.push(`${label}取得失敗:${e?.message || e}`); return null; };
  const [futRows, optRows, wkRows] = await Promise.all([
    loadRows(ctx, PATH.instFut),
    loadRows(ctx, PATH.instOpt).catch(soft('選擇權三大法人')),
    loadRows(ctx, PATH.instFutWeek).catch(soft('上週期貨三大法人')),
  ]);
  const cur = parseInstitutionalFutures(futRows);
  if (!cur.date || !cur.contracts.TX) throw noData('三大法人期貨');
  dateCheck(args, cur.date, warnings);

  const futures = {};
  for (const c of ['TX', 'MTX', 'TMF']) {
    if (!cur.contracts[c]) continue;
    futures[c] = { name: CONTRACT_NAME[c] };
    for (const inst of INSTITUTIONS) if (cur.contracts[c][inst]) futures[c][inst] = cur.contracts[c][inst];
  }
  const eq = toTxEquivalent(cur.contracts);
  const rawEq = txEquivalentRaw(cur.contracts);
  const diff = (a, b) => ({ foreign: round(a.foreign - b.foreign), trust: round(a.trust - b.trust), dealer: round(a.dealer - b.dealer) });

  let vsLastWeek = null;
  if (wkRows) {
    const wk = parseInstitutionalFutures(wkRows);
    if (wk.date && wk.date < cur.date && wk.contracts.TX) {
      vsLastWeek = { asOf: toIso(wk.date), ...diff(rawEq, txEquivalentRaw(wk.contracts)) };
    } else if (wk.date) {
      warnings.push('上週資料日期不早於本日,略過週變化');
    }
  }
  let dailyChange = null;
  const prev = [...SNAPSHOTS.keys()].filter((d) => d < cur.date).sort().pop();
  if (prev) {
    dailyChange = { from: toIso(prev), ...diff(rawEq, SNAPSHOTS.get(prev)) };
  } else {
    warnings.push('TAIFEX API 不提供前一日未平倉,日變化需在不同交易日重複查詢才會累積;可參考 vsLastWeek(較上週最後交易日)');
  }
  SNAPSHOTS.set(cur.date, rawEq);

  let options = null;
  if (optRows) {
    const po = parseInstitutionalOptions(optRows);
    if (Object.keys(po.institutions).length) {
      options = {};
      for (const inst of INSTITUTIONS) {
        const o = po.institutions[inst];
        if (o) options[inst] = { callNet: o.call?.net ?? null, putNet: o.put?.net ?? null };
      }
      if (po.date && po.date !== cur.date) warnings.push(`選擇權三大法人資料日期為 ${toIso(po.date)},與期貨不同`);
    } else {
      warnings.push('選擇權三大法人沒有臺指選擇權資料');
    }
  }

  const f = eq.foreign;
  let summary = `${toIso(cur.date)} 外資台指期淨未平倉(大台等值)${sfmt(f)} 口(${f < 0 ? '淨空' : f > 0 ? '淨多' : '持平'})`;
  if (vsLastWeek) summary += `,較 ${vsLastWeek.asOf} ${sfmt(vsLastWeek.foreign)} 口`;
  summary += `;投信 ${sfmt(eq.trust)}、自營商 ${sfmt(eq.dealer)}`;
  if (options?.foreign) summary += `;外資臺指選擇權買權淨 ${sfmt(options.foreign.callNet)}、賣權淨 ${sfmt(options.foreign.putNet)} 口`;
  summary += '。';

  const out = {
    ok: true,
    date: toIso(cur.date),
    unit: '口;txEquivalentNet 以大台為單位(MTX÷4、TMF÷20)',
    txEquivalentNet: eq,
    futures,
    vsLastWeek,
    dailyChange,
    options,
    summary,
  };
  if (warnings.length) out.warnings = warnings;
  return out;
}

async function optionsOiTool(args, ctx) {
  const warnings = [];
  const days = Math.min(20, Math.max(3, Math.round(Number(args?.days) || 10)));
  const nExp = Math.min(4, Math.max(1, Math.round(Number(args?.expiries) || 3)));

  const pcAll = parsePutCall(await loadRows(ctx, PATH.putCall));
  if (!pcAll.length) throw noData('Put/Call 比');
  const latestDate = pcAll[0].date;
  dateCheck(args, latestDate, warnings);
  const want = normalizeDate(args?.date);
  let series = pcAll;
  if (want && want < latestDate) {
    const older = pcAll.filter((r) => r.date <= want);
    if (older.length) {
      series = older;
      warnings.pop(); // the requested day is inside the history: no "latest only" warning for the ratio
      warnings.push(`Put/Call 趨勢截至 ${toIso(series[0].date)};履約價分布只有最新交易日 ${toIso(latestDate)},已省略`);
    }
  }
  const window = series.slice(0, days);
  const head = window[0];
  const last5 = window.slice(0, 5).map((r) => r.oiRatio).filter((v) => v != null);
  const avg5 = last5.length ? round(last5.reduce((s, v) => s + v, 0) / last5.length, 2) : null;
  const oldest = window[window.length - 1];
  const oiChange = head.oiRatio != null && oldest.oiRatio != null && window.length > 1 ? round(head.oiRatio - oldest.oiRatio, 2) : null;
  const pcRatio = {
    date: toIso(head.date),
    volRatioPct: head.volRatio,
    oiRatioPct: head.oiRatio,
    putOI: head.putOI,
    callOI: head.callOI,
    putVolume: head.putVolume,
    callVolume: head.callVolume,
    oiRatioAvg5: avg5,
    oiRatioChange: oiChange,
    reading: head.oiRatio == null ? null : head.oiRatio < 100 ? '賣權未平倉少於買權(比率 < 100%)' : '賣權未平倉多於買權(比率 ≥ 100%)',
    trend: window.map((r) => ({ d: toIso(r.date).slice(5), vol: r.volRatio, oi: r.oiRatio })),
  };

  let expiries = null;
  let strikeDate = null;
  const strikesWanted = !(want && want < latestDate && series[0].date !== latestDate);
  if (strikesWanted) {
    try {
      const { date: optDate, rows } = await loadTxoRows(ctx);
      strikeDate = optDate;
      expiries = analyzeStrikes(rows, { date: optDate, expiries: nExp });
      if (!expiries.length) {
        warnings.push('DailyMarketReportOpt 沒有可用的臺指選擇權未平倉資料');
        expiries = null;
      }
      if (optDate && optDate !== head.date) warnings.push(`履約價資料日期為 ${toIso(optDate)},與 Put/Call 比 ${toIso(head.date)} 不同`);
    } catch (e) {
      warnings.push(`履約價未平倉取得失敗:${e?.message || e}`);
    }
  }

  let summary = `${pcRatio.date} 臺指選擇權 Put/Call 比:成交量 ${head.volRatio ?? 'n/a'}%、未平倉 ${head.oiRatio ?? 'n/a'}%`;
  if (avg5 != null) summary += `(近 ${last5.length} 日 OI 均 ${avg5}%)`;
  const focus = expiries?.find((e) => e.type === 'monthly') ?? expiries?.[0];
  if (focus?.callWall.length && focus.putFloor.length) {
    summary += `;${focus.expiry} 買權最大 OI 在 ${focus.callWall[0].strike}(壓力)、賣權最大 OI 在 ${focus.putFloor[0].strike}(支撐)`;
  }
  summary += '。';

  const out = { ok: true, date: pcRatio.date, strikeDate: toIso(strikeDate), pcRatio, expiries, summary };
  if (warnings.length) out.warnings = warnings;
  return out;
}

async function largeTradersTool(args, ctx) {
  const warnings = [];
  const lt = parseLargeTraders(await loadRows(ctx, PATH.large), 'TX');
  if (!lt) throw noData('台指期貨大額交易人');
  dateCheck(args, lt.date, warnings);
  const trim = (g) => (g ? { oi: g.oi, top5: g.top5, top10: g.top10 } : null);
  const shape = (b) => (b ? { allTraders: trim(b.allTraders), institutions: trim(b.institutions) } : null);
  if (lt.allMonths && !lt.allMonths.institutions) warnings.push('沒有特定法人區分資料');
  if (!lt.nearestMonth) warnings.push('找不到近月契約的大額交易人資料');

  const a = lt.allMonths.allTraders;
  let summary = `${toIso(lt.date)} 台指期(TX+MTX÷4,大台等值)大額交易人,所有月份:前5大買 ${fmt(a.top5.buy)}/賣 ${fmt(a.top5.sell)} 多空差 ${sfmt(a.top5.net)},前10大多空差 ${sfmt(a.top10.net)}`;
  const n = lt.nearestMonth?.allTraders;
  if (n) summary += `;近月 ${lt.nearestMonth.month} 前5大多空差 ${sfmt(n.top5.net)}、前10大 ${sfmt(n.top10.net)}`;
  summary += '。';

  const out = {
    ok: true,
    date: toIso(lt.date),
    contract: 'TX(含 MTX÷4,大台等值口數)',
    note: 'net = 買方部位 - 賣方部位(各自前 N 大交易人加總,非單一帳戶淨部位)',
    allMonths: shape(lt.allMonths),
    nearestMonth: lt.nearestMonth ? { month: lt.nearestMonth.month, ...shape(lt.nearestMonth) } : null,
    summary,
  };
  if (warnings.length) out.warnings = warnings;
  return out;
}

const HANDLERS = {
  taifex_institutional: institutionalTool,
  taifex_options_oi: optionsOiTool,
  taifex_large_traders: largeTradersTool,
};

export async function runTool(name, args, ctx) {
  const h = Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : null;
  if (!h) return { ok: false, code: 'unknown_tool', error: `未知的工具:${name}`, summary: `未知的工具:${name}` };
  try {
    return await h(args && typeof args === 'object' ? args : {}, ctx ?? {});
  } catch (e) {
    return errorResult(e);
  }
}
