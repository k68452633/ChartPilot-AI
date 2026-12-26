// ChartPilot AI — economic calendar + Taiwan market holidays (network module).
// ES module, no dependencies, no DOM/chrome APIs. Network goes through ctx.fetch only
// (see fetchJson in ./crypto.js: 8 s timeout, in-memory cache, one retry on 429/5xx).
//
// Sources (research9/report.md section F4):
//   Forex Factory weekly feed  https://nfs.faireconomy.media/ff_calendar_thisweek.json
//     fields title,country(AUD CAD CHF CNY EUR GBP JPY NZD USD; no TWD),date(ISO+offset),
//     impact(Low/Medium/High/Holiday),forecast,previous. Cache-Control max-age=60; we cache 30 min.
//   TWSE open data holiday schedule  https://openapi.twse.com.tw/v1/holidaySchedule/holidaySchedule
//     Date is a ROC date string ("1160101" = 2027-01-01).

import { fetchJson } from './crypto.js';

export const FF_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
export const TWSE_HOLIDAY_URL = 'https://openapi.twse.com.tw/v1/holidaySchedule/holidaySchedule';

const CALENDAR_TTL_MS = 30 * 60 * 1000;
const HOLIDAY_TTL_MS = 6 * 60 * 60 * 1000;
const TAIPEI_OFFSET_MS = 8 * 3600 * 1000; // Taiwan has no DST
const DAY_MS = 86400000;
const JSON_BUDGET = 2900;

const IMPACT_RANK = { Holiday: 0, Low: 1, Medium: 2, High: 3 };

function nowMs(ctx) {
  return typeof ctx?.now === 'function' ? ctx.now() : Date.now();
}

// ---------------------------------------------------------------------------
// Time helpers (Asia/Taipei = UTC+8, no DST)
// ---------------------------------------------------------------------------

const p2 = (n) => String(n).padStart(2, '0');

/** epoch ms -> 'YYYY-MM-DD HH:mm' in Asia/Taipei. */
export function toTaipei(ms) {
  const d = new Date(ms + TAIPEI_OFFSET_MS);
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
}

/** epoch ms -> 'YYYY-MM-DD' in Asia/Taipei. */
export function taipeiDate(ms) {
  return toTaipei(ms).slice(0, 10);
}

function shortTaipei(ms) {
  return toTaipei(ms).slice(5); // 'MM-DD HH:mm'
}

function isoToUtcMs(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso));
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function utcMsToIso(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
}

/** 0 = Sunday ... 6 = Saturday for an ISO date string; NaN if invalid. */
export function isoWeekday(iso) {
  const ms = isoToUtcMs(iso);
  return Number.isFinite(ms) ? new Date(ms).getUTCDay() : NaN;
}

export function addDays(iso, n) {
  return utcMsToIso(isoToUtcMs(iso) + n * DAY_MS);
}

const ZH_WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];

// ---------------------------------------------------------------------------
// Economic calendar (pure parts)
// ---------------------------------------------------------------------------

/**
 * Parse the Forex Factory weekly JSON. Returns events sorted by time:
 * { title, country, impact, forecast, previous, ms }. Rows with a bad date/impact are skipped.
 * Non-array input -> null.
 */
export function parseFfEvents(json) {
  if (!Array.isArray(json)) return null;
  const out = [];
  for (const r of json) {
    if (!r || typeof r !== 'object') continue;
    const ms = Date.parse(r.date);
    if (!Number.isFinite(ms)) continue;
    if (typeof r.impact !== 'string' || !Object.hasOwn(IMPACT_RANK, r.impact)) continue;
    out.push({
      title: String(r.title ?? '').trim(),
      country: String(r.country ?? '').trim().toUpperCase(),
      impact: r.impact,
      forecast: String(r.forecast ?? '').trim(),
      previous: String(r.previous ?? '').trim(),
      ms,
    });
  }
  out.sort((a, b) => a.ms - b.ms);
  return out;
}

const COUNTRY_ALIASES = {
  US: 'USD', USA: 'USD', EU: 'EUR', DE: 'EUR', FR: 'EUR', IT: 'EUR', ES: 'EUR', UK: 'GBP', GB: 'GBP',
  JP: 'JPY', CN: 'CNY', AU: 'AUD', CA: 'CAD', CH: 'CHF', NZ: 'NZD', TW: 'TWD',
  // 繁／簡中文名稱
  美國: 'USD', 美国: 'USD', 美元: 'USD', 歐元: 'EUR', 欧元: 'EUR', 歐元區: 'EUR', 欧元区: 'EUR', 歐盟: 'EUR', 欧盟: 'EUR',
  德國: 'EUR', 德国: 'EUR', 法國: 'EUR', 法国: 'EUR', 義大利: 'EUR', 意大利: 'EUR', 西班牙: 'EUR',
  英國: 'GBP', 英国: 'GBP', 英鎊: 'GBP', 英镑: 'GBP', 日本: 'JPY', 日圓: 'JPY', 日元: 'JPY',
  中國: 'CNY', 中国: 'CNY', 人民幣: 'CNY', 人民币: 'CNY', 台灣: 'TWD', 台湾: 'TWD', 臺灣: 'TWD', 台幣: 'TWD', 新台幣: 'TWD',
  加拿大: 'CAD', 加幣: 'CAD', 澳洲: 'AUD', 澳大利亞: 'AUD', 澳大利亚: 'AUD', 澳幣: 'AUD',
  紐西蘭: 'NZD', 新西兰: 'NZD', 纽西兰: 'NZD', 瑞士: 'CHF', 瑞郎: 'CHF',
};
const KNOWN_CCY = new Set(['USD', 'EUR', 'GBP', 'JPY', 'CNY', 'AUD', 'CAD', 'CHF', 'NZD', 'TWD']);

/** 'US, JP' | ['us','JPY'] -> ['USD','JPY'] (deduped, upper-case). */
export function normalizeCountries(arg) {
  if (arg === null || arg === undefined || arg === '') return [];
  const list = Array.isArray(arg) ? arg : String(arg).split(/[\s,;，、]+/);
  const out = [];
  for (const x of list) {
    const c = String(x ?? '').trim().toUpperCase();
    if (!c) continue;
    const code = Object.hasOwn(COUNTRY_ALIASES, c) ? COUNTRY_ALIASES[c] : c;
    if (!out.includes(code)) out.push(code);
  }
  return out;
}

export function normalizeImpact(x) {
  const s = String(x ?? '').trim().toLowerCase();
  if (s === 'high' || s === '高') return 'High';
  if (s === 'medium' || s === 'med' || s === '中') return 'Medium';
  if (s === 'low' || s === '低') return 'Low';
  return null;
}

/**
 * Keep events in [now, now + days) with impact >= minImpact (Holiday rows are dropped),
 * optionally limited to countries. Sorted by time.
 */
export function filterEvents(events, { nowMs: now, days = 7, minImpact = 'High', countries = [] }) {
  const min = IMPACT_RANK[minImpact] ?? IMPACT_RANK.High;
  const end = now + days * DAY_MS;
  return events.filter((e) => {
    if (e.ms < now || e.ms >= end) return false;
    const rank = IMPACT_RANK[e.impact];
    if (!(rank >= min) || rank < 1) return false;
    if (countries.length && !countries.includes(e.country)) return false;
    return true;
  });
}

function compactEvent(e, now) {
  const o = {
    time: shortTaipei(e.ms),
    country: e.country,
    impact: e.impact,
    title: e.title.length > 42 ? `${e.title.slice(0, 41)}…` : e.title,
  };
  if (e.forecast) o.forecast = e.forecast;
  if (e.previous) o.previous = e.previous;
  const hours = (e.ms - now) / 3600000;
  if (hours <= 24) o.in24h = true;
  o.hoursUntil = Math.round(hours * 10) / 10;
  return o;
}

/** Drop the least important / latest events until the JSON fits the budget. */
function fitEvents(result, budget = JSON_BUDGET) {
  let dropped = 0;
  while (result.events.length > 1 && JSON.stringify(result).length > budget) {
    let idx = 0;
    for (let i = 1; i < result.events.length; i++) {
      const a = result.events[i];
      const b = result.events[idx];
      const ra = IMPACT_RANK[a.impact];
      const rb = IMPACT_RANK[b.impact];
      if (ra < rb || (ra === rb && a.hoursUntil > b.hoursUntil)) idx = i;
    }
    result.events.splice(idx, 1);
    dropped++;
    result.truncated = dropped;
  }
  return result;
}

/** Build the compact economic_calendar result from parsed events (pure). */
export function buildCalendarResult(events, opts) {
  const now = opts.nowMs;
  const days = opts.days;
  const minImpact = opts.minImpact;
  const warnings = [...(opts.warnings || [])];
  const countries = opts.countries || [];
  const seen = new Set(events.map((e) => e.country));
  const unknown = countries.filter((c) => !KNOWN_CCY.has(c) && !seen.has(c));
  if (unknown.length) warnings.push(`無法辨識的國家／幣別篩選：${unknown.join('、')}（可用 US、EU、GB、JP、CN、TW、AU、CA、CH、NZ 或中文國名）；此篩選不會比對到任何事件。`);
  const picked = filterEvents(events, { nowMs: now, days, minImpact, countries });
  const compact = picked.map((e) => compactEvent(e, now));
  const next24 = compact.filter((e) => e.in24h).length;
  const nextHighEv = picked.find((e) => e.impact === 'High');

  const coverageEnd = events.length ? events[events.length - 1].ms : null;
  if (coverageEnd !== null && now + days * DAY_MS > coverageEnd + DAY_MS) {
    warnings.push(`資料來源只涵蓋本週（最後一筆 ${toTaipei(coverageEnd)} 台北時間），之後的事件未列入。`);
  }
  if (countries.includes('TWD')) warnings.push('此資料來源不含台灣（TWD）事件；台灣央行與休市日請用其他來源／tw_market_holidays。');

  const result = {
    ok: true,
    timezone: 'Asia/Taipei',
    now: toTaipei(now),
    minImpact,
    days,
    total: compact.length,
    next24hCount: next24,
    events: compact,
  };
  if (nextHighEv) {
    result.nextHighImpact = {
      time: shortTaipei(nextHighEv.ms),
      country: nextHighEv.country,
      title: nextHighEv.title.slice(0, 42),
      hoursUntil: Math.round(((nextHighEv.ms - now) / 3600000) * 10) / 10,
    };
  }
  const scope = `${minImpact === 'Low' ? '' : `${minImpact === 'Medium' ? '中高' : '高'}影響`}事件`;
  if (compact.length === 0) {
    result.summary = `未來 ${days} 天（台北時間）沒有符合條件的${scope}。`;
  } else {
    result.summary = `未來 ${days} 天（台北時間）共 ${compact.length} 則${scope}；24 小時內 ${next24} 則` +
      (nextHighEv ? `，最近的高影響事件：${nextHighEv.country} ${nextHighEv.title.slice(0, 30)}（${shortTaipei(nextHighEv.ms)}）。` : '。');
  }
  if (warnings.length) result.warnings = warnings;
  return fitEvents(result);
}

// ---------------------------------------------------------------------------
// TW market holidays (pure parts)
// ---------------------------------------------------------------------------

/** '1160101' -> '2027-01-01'; '990101' -> '2010-01-01'; invalid -> null. */
export function rocToIso(roc) {
  const s = String(roc ?? '').trim();
  if (!/^\d{6,7}$/.test(s)) return null;
  const p = s.padStart(7, '0');
  const y = Number(p.slice(0, 3)) + 1911;
  const m = Number(p.slice(3, 5));
  const d = Number(p.slice(5, 7));
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const iso = `${y}-${p2(m)}-${p2(d)}`;
  return utcMsToIso(isoToUtcMs(iso)) === iso ? iso : null; // reject 02-31 etc.
}

/**
 * Parse TWSE holidaySchedule. closed=false for the "first trading day" / "last trading day"
 * notes (開始交易日 / 最後交易日): those are open days listed for information.
 * Returns [{ date, name, weekday, description, closed }] sorted by date; non-array -> null.
 */
export function parseTwseHolidays(json) {
  if (!Array.isArray(json)) return null;
  const out = [];
  for (const r of json) {
    if (!r || typeof r !== 'object') continue;
    const date = rocToIso(r.Date);
    if (!date) continue;
    const name = String(r.Name ?? '').trim();
    const closed = !/(開始交易日|最後交易日)/.test(name);
    out.push({
      date,
      name,
      weekday: String(r.Weekday ?? '').trim(),
      description: String(r.Description ?? '').replace(/<br\s*\/?>/gi, ' ').trim(),
      closed,
    });
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return out;
}

export function isTwTradingDay(iso, closedSet) {
  const wd = isoWeekday(iso);
  if (!Number.isFinite(wd)) return false;
  if (wd === 0 || wd === 6) return false;
  return !(closedSet && closedSet.has(iso));
}

/** First trading day after `iso` (or on it when inclusive). Searches at most 400 days; null if none. */
export function nextTradingDay(iso, closedSet, { inclusive = false } = {}) {
  if (!Number.isFinite(isoToUtcMs(iso))) return null;
  let d = inclusive ? iso : addDays(iso, 1);
  for (let i = 0; i < 400; i++) {
    if (isTwTradingDay(d, closedSet)) return d;
    d = addDays(d, 1);
  }
  return null;
}

/** Merge consecutive closed days with the same name: [{ from, to, days, name }]. */
export function mergeClosedRanges(rows) {
  const out = [];
  for (const r of rows) {
    if (!r.closed) continue;
    const last = out[out.length - 1];
    if (last && last.name === r.name && addDays(last.to, 1) === r.date) {
      last.to = r.date;
      last.days += 1;
    } else {
      out.push({ from: r.date, to: r.date, days: 1, name: r.name });
    }
  }
  return out;
}

function rangeText(r) {
  const name = r.name.length > 30 ? `${r.name.slice(0, 29)}…` : r.name;
  const wd = ZH_WEEKDAY[isoWeekday(r.from)];
  return r.days === 1 ? `${r.from}(${wd}) ${name}` : `${r.from}~${r.to.slice(5)} ${name}(${r.days}天)`;
}

/** Build the compact tw_market_holidays result from parsed rows (pure). */
export function buildHolidayResult(rows, { year, nowMs: now }) {
  const warnings = [];
  const today = taipeiDate(now);
  const yearOf = (iso) => Number(iso.slice(0, 4));
  const availableYears = [...new Set(rows.map((r) => yearOf(r.date)))].sort((a, b) => a - b);
  const closedSet = new Set(rows.filter((r) => r.closed).map((r) => r.date));
  const yearRows = rows.filter((r) => yearOf(r.date) === year);
  if (yearRows.length === 0) {
    warnings.push(`證交所尚未提供 ${year} 年的休市資料（目前僅有 ${availableYears.join('、') || '無'} 年）；下列日期判斷只排除週末。`);
  }
  const ranges = mergeClosedRanges(yearRows);
  const notes = yearRows.filter((r) => !r.closed).map((r) => `${r.date} ${r.name}`);

  const nextTd = nextTradingDay(today, closedSet);
  if (nextTd && !availableYears.includes(yearOf(nextTd))) {
    warnings.push(`下一交易日 ${nextTd} 所在年度沒有證交所休市資料，僅排除週末，可能有遺漏的國定假日。`);
  }
  // next weekday closure on/after today (a holiday that actually removes a trading day)
  let nextClosure = null;
  for (const r of rows) {
    if (r.closed && r.date >= today && ![0, 6].includes(isoWeekday(r.date))) {
      nextClosure = { date: r.date, name: r.name };
      break;
    }
  }

  const result = {
    ok: true,
    year,
    today,
    todayIsTradingDay: isTwTradingDay(today, closedSet),
    nextTradingDay: nextTd,
    nextClosure,
    availableYears,
    closedCount: ranges.reduce((s, r) => s + r.days, 0),
    closed: ranges.map(rangeText),
  };
  if (notes.length) result.tradingNotes = notes;
  result.summary = `台股 ${year} 年休市日共 ${result.closedCount} 天（含週末的國定假日）；今天 ${today} ${result.todayIsTradingDay ? '是' : '不是'}交易日，` +
    `下一個交易日是 ${nextTd || '未知'}${nextClosure ? `，最近的休市日 ${nextClosure.date} ${nextClosure.name.length > 30 ? `${nextClosure.name.slice(0, 29)}…` : nextClosure.name}` : ''}。`;
  if (warnings.length) result.warnings = warnings;
  // budget: shorten the closed list if needed (never expected: ~30 rows)
  while (JSON.stringify(result).length > JSON_BUDGET && result.closed.length > 5) result.closed.pop();
  return result;
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

export async function economicCalendar(ctx, args = {}) {
  let days = Math.floor(Number(args.days));
  if (!Number.isFinite(days) || days < 1) days = 7;
  if (days > 14) days = 14;
  let minImpact = 'High';
  if (args.minImpact !== undefined && args.minImpact !== null && args.minImpact !== '') {
    minImpact = normalizeImpact(args.minImpact);
    if (!minImpact) return { ok: false, error: `minImpact 只能是 High、Medium 或 Low（收到「${args.minImpact}」）。` };
  }
  const countries = normalizeCountries(args.countries);
  const r = await fetchJson(ctx, FF_URL, { ttlMs: ctx?.calendarTtlMs ?? CALENDAR_TTL_MS, staleOnError: true });
  if (!r.ok) return { ok: false, error: `無法取得經濟日曆：${r.error}` };
  const events = parseFfEvents(r.data);
  if (!events) return { ok: false, error: '經濟日曆回應格式異常（可能被限流或來源改版）。' };
  const warnings = [];
  if (r.stale) warnings.push('網路失敗，使用過期的日曆快取資料。');
  return buildCalendarResult(events, { nowMs: nowMs(ctx), days, minImpact, countries, warnings });
}

export async function twMarketHolidays(ctx, args = {}) {
  const now = nowMs(ctx);
  let year = Math.floor(Number(args.year));
  if (args.year === undefined || args.year === null || args.year === '' || !Number.isFinite(year)) {
    year = Number(taipeiDate(now).slice(0, 4));
  } else if (year < 2000 || year > 2100) {
    return { ok: false, error: `年份 ${args.year} 不合理（請用 2000–2100 的西元年）。` };
  }
  const r = await fetchJson(ctx, TWSE_HOLIDAY_URL, { ttlMs: ctx?.holidayTtlMs ?? HOLIDAY_TTL_MS, staleOnError: true });
  if (!r.ok) return { ok: false, error: `無法取得證交所休市日：${r.error}` };
  const rows = parseTwseHolidays(r.data);
  if (!rows) return { ok: false, error: '證交所休市日回應格式異常（來源可能改版）。' };
  const result = buildHolidayResult(rows, { year, nowMs: now });
  if (r.stale) result.warnings = [...(result.warnings || []), '網路失敗，使用過期的快取資料。'];
  return result;
}

// ---------------------------------------------------------------------------
// Tool contract
// ---------------------------------------------------------------------------

export const TOOL_DEFS = [
  {
    name: 'economic_calendar',
    description:
      '查詢未來幾天的重要經濟數據與央行事件（Forex Factory 週曆，時間已轉為台北時間），可依影響程度與國家篩選，並標示 24 小時內的事件。' +
      '在進場前想確認是否即將公布 CPI、非農、利率決議等高影響事件時呼叫。',
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'integer', description: '往後看幾天（1-14），預設 7；來源只涵蓋本週' },
        minImpact: { type: 'string', enum: ['High', 'Medium', 'Low'], description: '最低影響程度，預設 High' },
        countries: { type: 'array', items: { type: 'string' }, description: '國家/幣別篩選，如 ["USD","JPY"] 或 ["US","JP"]；省略代表全部（無 TWD）' },
      },
      required: [],
    },
  },
  {
    name: 'tw_market_holidays',
    description:
      '查詢台灣證券交易所的休市日（國定假日、春節等，取自證交所開放資料）與下一個交易日。' +
      '在分析台股／台指期並需要判斷結算日、連假前後或下一個交易日時呼叫。',
    parameters: {
      type: 'object',
      properties: {
        year: { type: 'integer', description: '西元年，預設今年；證交所通常只提供近期一年的資料' },
      },
      required: [],
    },
  },
];

/** Never throws. Returns a plain compact JSON object. */
export async function runTool(name, args, ctx) {
  try {
    const a = args && typeof args === 'object' ? args : {};
    if (name === 'economic_calendar') return await economicCalendar(ctx || {}, a);
    if (name === 'tw_market_holidays') return await twMarketHolidays(ctx || {}, a);
    return { ok: false, error: `未知的工具：${name}` };
  } catch (e) {
    return { ok: false, error: `執行 ${name} 時發生錯誤：${String(e?.message || e).slice(0, 100)}` };
  }
}
