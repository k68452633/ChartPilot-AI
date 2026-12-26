// ChartPilot AI — crypto derivatives crowding + other-timeframe klines (network module).
// ES module, no dependencies, no DOM/chrome APIs. All network goes through ctx.fetch
// (same signature as window.fetch) so tests can mock it; global fetch is never used.
//
// Bars returned by fetchKlines() have the same shape as the page bars
// (readOhlcvBarsSync in src/content/page-bridge.js): { time (unix seconds), open, high, low,
// close, volume }, oldest first.
//
// Endpoints: research9/report.md section F2 (Binance fapi, Bybit v5, OKX v5; all public).

const FETCH_TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 60_000;
const RETRY_DELAY_MS = 400;
const CACHE_MAX_ENTRIES = 200;
const JSON_BUDGET = 2900; // contract: compact JSON < 3000 chars

// ---------------------------------------------------------------------------
// Generic network helper (also used by calendar.js)
// ---------------------------------------------------------------------------

const cache = new Map();

export function clearCache() {
  cache.clear();
}

function nowMs(ctx) {
  return typeof ctx?.now === 'function' ? ctx.now() : Date.now();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function failure(kind, error, extra = {}) {
  return { ok: false, kind, error, ...extra };
}

function hostOf(url) {
  const m = /^https?:\/\/([^/?#]+)/i.exec(String(url));
  return m ? m[1] : String(url).slice(0, 40);
}

async function fetchOnce(f, url, timeoutMs) {
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { ac?.abort(); } catch (_) { /* ignore */ }
      const e = new Error('timeout');
      e.isTimeout = true;
      reject(e);
    }, timeoutMs);
  });
  const host = hostOf(url);
  try {
    const res = await Promise.race([
      f(url, { method: 'GET', signal: ac ? ac.signal : undefined, headers: { Accept: 'application/json' } }),
      timeout,
    ]);
    const status = Number(res?.status);
    if (status === 429) {
      return failure('rate_limit', `${host} 回傳 429（請求過於頻繁），請稍後再試。`, { status, retryable: true });
    }
    if (status === 418) {
      return failure('rate_limit', `${host} 回傳 418（IP 被暫時限制），請稍後再試。`, { status });
    }
    if (status >= 500) {
      return failure('http', `${host} 伺服器錯誤（HTTP ${status}）。`, { status, retryable: true });
    }
    if (res && res.ok === false) {
      return failure('http', `${host} 回傳 HTTP ${status}，請求失敗。`, { status });
    }
    let text;
    if (typeof res?.text === 'function') text = await Promise.race([res.text(), timeout]);
    else if (typeof res?.json === 'function') return { ok: true, data: await Promise.race([res.json(), timeout]) };
    else return failure('bad_json', `${host} 回應格式無法讀取。`);
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      return failure('bad_json', `${host} 回傳的內容不是有效的 JSON（可能被限流或網址改版）。`);
    }
    return { ok: true, data };
  } catch (e) {
    if (e && (e.isTimeout || e.name === 'AbortError')) {
      return failure('timeout', `連線 ${host} 逾時（${Math.round(timeoutMs / 1000)} 秒）。`);
    }
    return failure('network', `無法連線到 ${host}：${String(e?.message || e).slice(0, 80)}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET a URL as JSON through ctx.fetch with timeout (8 s), in-memory cache (60 s default),
 * one retry on 429/5xx. Never throws. Result: { ok:true, data, cached?, stale? } or
 * { ok:false, kind, error(zh-TW), status? }.
 * opts: { ttlMs, timeoutMs, retries, staleOnError }.
 */
export async function fetchJson(ctx, url, opts = {}) {
  const f = ctx && ctx.fetch;
  if (typeof f !== 'function') {
    return failure('config', '缺少網路存取能力（ctx.fetch），無法取得外部資料。');
  }
  const ttl = opts.ttlMs ?? ctx.cacheTtlMs ?? CACHE_TTL_MS;
  const timeoutMs = opts.timeoutMs ?? ctx.timeoutMs ?? FETCH_TIMEOUT_MS;
  const retries = opts.retries ?? 1;
  const retryDelay = ctx.retryDelayMs ?? RETRY_DELAY_MS;
  const t0 = nowMs(ctx);
  const hit = cache.get(url);
  if (hit && t0 - hit.t < ttl) return { ok: true, data: hit.data, cached: true };

  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    last = await fetchOnce(f, url, timeoutMs);
    if (last.ok) {
      cache.set(url, { t: nowMs(ctx), data: last.data });
      if (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
      return last;
    }
    if (!last.retryable || attempt === retries) break;
    await sleep(retryDelay);
  }
  if (opts.staleOnError && hit) {
    return { ok: true, data: hit.data, stale: true, staleAgeMs: t0 - hit.t, lastError: last.error };
  }
  return last;
}

// ---------------------------------------------------------------------------
// Number helpers
// ---------------------------------------------------------------------------

function num(x) {
  if (x === null || x === undefined || x === '') return NaN;
  return typeof x === 'number' ? x : Number(x);
}

export function round(n, d = 2) {
  const v = num(n);
  if (!Number.isFinite(v)) return null;
  const k = 10 ** d;
  return Math.round(v * k) / k;
}

function sig(n, digits = 7) {
  const v = num(n);
  if (!Number.isFinite(v)) return null;
  return Number(v.toPrecision(digits));
}

function pctChange(from, to) {
  const a = num(from);
  const b = num(to);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === 0) return null;
  return round(((b - a) / Math.abs(a)) * 100, 2);
}

function fmtSigned(n, d = 2) {
  if (n === null || n === undefined || !Number.isFinite(n)) return 'n/a';
  return `${n > 0 ? '+' : ''}${round(n, d)}`;
}

// ---------------------------------------------------------------------------
// TradingView symbol -> exchange instrument
// ---------------------------------------------------------------------------

export const EXCHANGES = ['binance', 'bybit', 'okx'];

const KNOWN_QUOTES = ['USDT', 'USDC', 'FDUSD', 'BUSD', 'USD']; // USDT before USD on purpose
const CRYPTO_PREFIXES = new Set([
  'BINANCE', 'BYBIT', 'OKX', 'BITGET', 'BINGX', 'MEXC', 'GATEIO', 'KUCOIN', 'HTX', 'HUOBI',
  'COINBASE', 'BITSTAMP', 'KRAKEN', 'BITFINEX', 'GEMINI', 'CRYPTO', 'PHEMEX', 'DERIBIT',
  'BITMEX', 'UPBIT', 'BITHUMB', 'BITFLYER', 'POLONIEX', 'COINEX',
]);
const KNOWN_BASES = new Set([
  'BTC', 'ETH', 'SOL', 'XRP', 'BNB', 'DOGE', 'ADA', 'AVAX', 'LINK', 'DOT', 'LTC', 'BCH', 'TRX',
  'MATIC', 'POL', 'SHIB', 'TON', 'ATOM', 'NEAR', 'APT', 'ARB', 'OP', 'SUI', 'PEPE', 'UNI', 'ETC',
  'XLM', 'FIL', 'INJ', 'AAVE', 'WIF', 'FET', 'HBAR', 'ICP', 'TIA', 'SEI', 'TAO', 'ENA', 'WLD',
]);

/**
 * Parse a TradingView (or native exchange) crypto symbol.
 * 'BINANCE:BTCUSDT', 'BTCUSDT.P', 'BYBIT:ETHUSDT.P', 'OKX:BTCUSDT.P', 'BTC-USDT-SWAP', 'BTC/USDT',
 * 'COINBASE:BTCUSD' ... -> { ok:true, exchange, base, quote, market:'perp'|'spot', ... }
 * Non-crypto symbols (NASDAQ:AAPL, FX:EURUSD, TWSE:2330) -> { ok:false, error }.
 * exchangeHint ('binance'|'bybit'|'okx') overrides the prefix.
 */
export function parseTvSymbol(raw, exchangeHint) {
  const orig = String(raw ?? '').trim();
  if (!orig) return { ok: false, error: '缺少交易對符號（symbol）。' };
  const s = orig.toUpperCase();
  let prefix = '';
  let body = s;
  const ci = s.indexOf(':');
  if (ci >= 0) {
    prefix = s.slice(0, ci);
    body = s.slice(ci + 1);
  }
  if (!body) return { ok: false, error: `無法解析符號「${orig}」。` };

  let perp = false;
  let base = '';
  let quote = '';
  const swap = /^([A-Z0-9]+)-([A-Z]+)-SWAP$/.exec(body); // OKX native perp
  if (swap) {
    perp = true;
    base = swap[1];
    quote = swap[2];
  } else {
    if (body.endsWith('.P')) {
      perp = true;
      body = body.slice(0, -2);
    } else if (body.endsWith('PERP') && body.length > 4) {
      perp = true;
      body = body.slice(0, -4);
    }
    body = body.replace(/[/\-_ ]/g, '');
    for (const q of KNOWN_QUOTES) {
      if (body.length > q.length && body.endsWith(q)) {
        quote = q;
        base = body.slice(0, -q.length);
        break;
      }
    }
  }
  if (!base || !quote || !/^[A-Z0-9]+$/.test(base)) {
    return { ok: false, error: `「${orig}」看起來不是加密貨幣交易對（例如 BINANCE:BTCUSDT 或 BTCUSDT.P）。` };
  }
  const cryptoPrefix = CRYPTO_PREFIXES.has(prefix);
  if (prefix && !cryptoPrefix) {
    return { ok: false, error: `「${orig}」不是加密貨幣交易所的符號，此工具只支援加密貨幣。` };
  }
  if (!cryptoPrefix && quote === 'USD' && !perp && !KNOWN_BASES.has(base)) {
    return { ok: false, error: `「${orig}」無法確認為加密貨幣（可能是外匯或其他商品），此工具只支援加密貨幣。` };
  }

  const warnings = [];
  let quoteMapped = false;
  if (quote === 'USD' || quote === 'BUSD') {
    quote = 'USDT';
    quoteMapped = true;
  }
  let exchange;
  let exchangeSource;
  const hint = exchangeHint ? String(exchangeHint).toLowerCase() : '';
  if (hint) {
    if (!EXCHANGES.includes(hint)) {
      return { ok: false, error: `不支援的交易所「${exchangeHint}」，請用 binance、bybit 或 okx。` };
    }
    exchange = hint;
    exchangeSource = 'arg';
  } else if (EXCHANGES.includes(prefix.toLowerCase())) {
    exchange = prefix.toLowerCase();
    exchangeSource = 'prefix';
  } else if (swap && !prefix) {
    exchange = 'okx'; // BTC-USDT-SWAP is OKX's native instrument id
    exchangeSource = 'symbol';
  } else {
    exchange = 'binance';
    exchangeSource = 'default';
    warnings.push(prefix ? `符號所屬交易所（${prefix}）不在支援清單，改用 Binance 的資料。` : '符號未指定交易所，預設使用 Binance 的資料。');
  }
  if (quoteMapped) warnings.push('USD 計價已視為 USDT 永續/現貨合約。');
  return {
    ok: true,
    tvSymbol: orig,
    prefix,
    exchange,
    exchangeSource,
    base,
    quote,
    market: perp ? 'perp' : 'spot',
    warnings,
  };
}

/** Exchange-native instrument id for a parsed symbol. market: 'perp' | 'spot'. */
export function instrumentFor(parsed, exchange, market) {
  const m = market || parsed.market;
  if (exchange === 'okx') return m === 'perp' ? `${parsed.base}-${parsed.quote}-SWAP` : `${parsed.base}-${parsed.quote}`;
  return `${parsed.base}${parsed.quote}`; // binance, bybit
}

// ---------------------------------------------------------------------------
// Intervals
// ---------------------------------------------------------------------------

export const CANONICAL_INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w', '1M'];

const INTERVAL_SECONDS = {
  '1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '2h': 7200, '4h': 14400,
  '6h': 21600, '8h': 28800, '12h': 43200, '1d': 86400, '3d': 259200, '1w': 604800, '1M': 2592000,
};

const BYBIT_INTERVAL = {
  '1m': '1', '3m': '3', '5m': '5', '15m': '15', '30m': '30', '1h': '60', '2h': '120', '4h': '240',
  '6h': '360', '12h': '720', '1d': 'D', '1w': 'W', '1M': 'M',
};
const OKX_INTERVAL = {
  '1m': '1m', '3m': '3m', '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1H', '2h': '2H', '4h': '4H',
  '6h': '6Hutc', '12h': '12Hutc', '1d': '1Dutc', '3d': '3Dutc', '1w': '1Wutc', '1M': '1Mutc',
};

/** '1h','4H','60','240','D','W','M','1M','15m' -> canonical ('1h', '4h', '1d', '1w', '1M'...) or null. */
export function normalizeInterval(x) {
  if (x === null || x === undefined) return null;
  const s = String(x).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n > 0 && n < 60) return CANONICAL_INTERVALS.includes(`${n}m`) ? `${n}m` : null;
    if (n % 60 === 0) {
      const h = `${n / 60}h`;
      return CANONICAL_INTERVALS.includes(h) ? h : null;
    }
    return null;
  }
  if (s === 'D' || s === 'W' || s === 'M') return s === 'D' ? '1d' : s === 'W' ? '1w' : '1M';
  const m = /^(\d+)([a-zA-Z])$/.exec(s);
  if (!m) return null;
  const unit = m[2];
  let u;
  if (unit === 'M') u = 'M'; // capital M = month
  else if (unit === 'm') u = 'm'; // lowercase m = minute
  else u = unit.toLowerCase(); // H/D/W -> h/d/w
  const out = `${Number(m[1])}${u}`;
  return CANONICAL_INTERVALS.includes(out) ? out : null;
}

export function intervalSeconds(interval) {
  return INTERVAL_SECONDS[interval] || null;
}

/** Interval string that an exchange REST API expects, or null when unsupported. */
export function exchangeInterval(exchange, interval) {
  if (exchange === 'binance') return CANONICAL_INTERVALS.includes(interval) ? interval : null;
  if (exchange === 'bybit') return BYBIT_INTERVAL[interval] || null;
  if (exchange === 'okx') return OKX_INTERVAL[interval] || null;
  return null;
}

// ---------------------------------------------------------------------------
// Response envelope checks + kline parsers (pure)
// ---------------------------------------------------------------------------

function bybitList(json) {
  if (!json || typeof json !== 'object') return { error: 'Bybit 回應格式異常。' };
  if (json.retCode !== 0) return { error: `Bybit 回報錯誤：${String(json.retMsg || json.retCode).slice(0, 60)}` };
  return { result: json.result || {} };
}

function okxData(json) {
  if (!json || typeof json !== 'object') return { error: 'OKX 回應格式異常。' };
  if (String(json.code) !== '0') return { error: `OKX 回報錯誤：${String(json.msg || json.code).slice(0, 60)}` };
  return { data: Array.isArray(json.data) ? json.data : [] };
}

function finishBars(bars) {
  const seen = new Set();
  const out = [];
  for (const b of bars) {
    if (!b || !Number.isFinite(b.time) || !Number.isFinite(b.open) || !Number.isFinite(b.close)) continue;
    if (seen.has(b.time)) continue;
    seen.add(b.time);
    out.push(b);
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

function mkBar(t, o, h, l, c, v) {
  return {
    time: Math.floor(num(t) / 1000),
    open: num(o),
    high: num(h),
    low: num(l),
    close: num(c),
    volume: Number.isFinite(num(v)) ? num(v) : 0,
  };
}

/** Binance klines (spot or fapi): array of arrays, oldest first. */
export function parseBinanceKlines(json) {
  if (!Array.isArray(json)) {
    const msg = json && typeof json === 'object' && json.msg ? `：${String(json.msg).slice(0, 60)}` : '';
    return { ok: false, error: `Binance K 線回應格式異常${msg}。` };
  }
  return { ok: true, bars: finishBars(json.map((r) => (Array.isArray(r) ? mkBar(r[0], r[1], r[2], r[3], r[4], r[5]) : null))) };
}

/** Bybit v5 kline: result.list newest first, [start,o,h,l,c,volume,turnover]. */
export function parseBybitKlines(json) {
  const u = bybitList(json);
  if (u.error) return { ok: false, error: u.error };
  const list = Array.isArray(u.result.list) ? u.result.list : [];
  return { ok: true, bars: finishBars(list.map((r) => mkBar(r[0], r[1], r[2], r[3], r[4], r[5]))) };
}

/**
 * OKX candles: newest first, [ts,o,h,l,c,vol,volCcy,volCcyQuote,confirm].
 * Perp: vol is contracts, volCcy is base-coin units (used). Spot: vol is base units.
 */
export function parseOkxCandles(json, market = 'perp') {
  const u = okxData(json);
  if (u.error) return { ok: false, error: u.error };
  const vi = market === 'perp' ? 6 : 5;
  return { ok: true, bars: finishBars(u.data.map((r) => mkBar(r[0], r[1], r[2], r[3], r[4], r[vi]))) };
}

function klineUrl(exchange, market, inst, interval, limit) {
  const ex = exchangeInterval(exchange, interval);
  if (exchange === 'binance') {
    const host = market === 'perp' ? 'https://fapi.binance.com/fapi/v1/klines' : 'https://api.binance.com/api/v3/klines';
    return `${host}?symbol=${inst}&interval=${ex}&limit=${limit}`;
  }
  if (exchange === 'bybit') {
    return `https://api.bybit.com/v5/market/kline?category=${market === 'perp' ? 'linear' : 'spot'}&symbol=${inst}&interval=${ex}&limit=${limit}`;
  }
  return `https://www.okx.com/api/v5/market/candles?instId=${inst}&bar=${ex}&limit=${limit}`;
}

/**
 * Full bars from the exchange REST, for other modules. Never throws.
 * opts: { symbol, interval, limit (<=1000, OKX <=300), exchange?, market?:'spot'|'perp' }
 * -> { ok:true, bars:[{time,open,high,low,close,volume}], meta:{exchange,instrument,market,interval,warnings} }
 *    | { ok:false, error }
 */
export async function fetchKlines(ctx, opts = {}) {
  try {
    const parsed = parseTvSymbol(opts.symbol, opts.exchange);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const interval = normalizeInterval(opts.interval);
    if (!interval) {
      return { ok: false, error: `不支援的週期「${opts.interval}」，請用 ${CANONICAL_INTERVALS.join('、')}。` };
    }
    const exchange = parsed.exchange;
    if (!exchangeInterval(exchange, interval)) {
      return { ok: false, error: `${exchange} 不提供 ${interval} 週期，請改用其他週期或其他交易所。` };
    }
    const market = opts.market === 'spot' || opts.market === 'perp' ? opts.market : parsed.market;
    const warnings = [...parsed.warnings];
    let limit = Math.floor(num(opts.limit));
    if (!Number.isFinite(limit) || limit < 1) limit = 100;
    if (limit > 1000) {
      limit = 1000;
      warnings.push('limit 上限為 1000，已自動調整。');
    }
    if (exchange === 'okx' && limit > 300) {
      limit = 300;
      warnings.push('OKX 單次最多 300 根，已調整為 300。');
    }
    const inst = instrumentFor(parsed, exchange, market);
    const r = await fetchJson(ctx, klineUrl(exchange, market, inst, interval, limit));
    if (!r.ok) return { ok: false, error: r.error, kind: r.kind };
    const p = exchange === 'binance' ? parseBinanceKlines(r.data) : exchange === 'bybit' ? parseBybitKlines(r.data) : parseOkxCandles(r.data, market);
    if (!p.ok) return { ok: false, error: p.error };
    if (p.bars.length === 0) return { ok: false, error: `${exchange} 找不到 ${inst} 的 K 線（交易對可能不存在）。` };
    if (r.stale) warnings.push('網路失敗，使用過期快取資料。');
    return { ok: true, bars: p.bars, meta: { exchange, instrument: inst, market, interval, warnings } };
  } catch (e) {
    return { ok: false, error: `取得 K 線時發生錯誤：${String(e?.message || e).slice(0, 80)}` };
  }
}

/** Summary statistics over full bars (pure). */
export function barStats(bars) {
  if (!Array.isArray(bars) || bars.length === 0) return null;
  const first = bars[0];
  const last = bars[bars.length - 1];
  let hi = -Infinity;
  let lo = Infinity;
  let vol = 0;
  for (const b of bars) {
    if (b.high > hi) hi = b.high;
    if (b.low < lo) lo = b.low;
    vol += b.volume || 0;
  }
  return {
    count: bars.length,
    from: first.time,
    to: last.time,
    open: sig(first.open),
    close: sig(last.close),
    changePct: pctChange(first.open, last.close),
    high: sig(hi),
    low: sig(lo),
    rangePct: pctChange(lo, hi),
    avgVolume: sig(vol / bars.length, 6),
  };
}

// ---------------------------------------------------------------------------
// Derivatives parsers (pure). Time fields in unix seconds unless named *Ms.
// ---------------------------------------------------------------------------

function clean(arr) {
  return arr.filter((x) => x && Number.isFinite(x.time) && Number.isFinite(x.value)).sort((a, b) => a.time - b.time);
}

export function parseBinancePremium(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j) || j.markPrice === undefined) return null;
  return { markPrice: num(j.markPrice), rate: num(j.lastFundingRate), nextFundingMs: num(j.nextFundingTime) };
}
export function parseBinanceFundingHistory(j) {
  if (!Array.isArray(j)) return null;
  return clean(j.map((r) => ({ time: Math.floor(num(r.fundingTime) / 1000), value: num(r.fundingRate) })));
}
export function parseBinanceOi(j) {
  if (!j || typeof j !== 'object' || j.openInterest === undefined) return null;
  return { oi: num(j.openInterest), time: Math.floor(num(j.time) / 1000) };
}
export function parseBinanceOiHist(j) {
  if (!Array.isArray(j)) return null;
  return clean(j.map((r) => ({ time: Math.floor(num(r.timestamp) / 1000), value: num(r.sumOpenInterest), usd: num(r.sumOpenInterestValue) })));
}
export function parseBinanceLs(j) {
  const r = Array.isArray(j) ? j[j.length - 1] : null;
  if (!r) return null;
  return { long: num(r.longAccount), short: num(r.shortAccount), ratio: num(r.longShortRatio), time: Math.floor(num(r.timestamp) / 1000) };
}
export function parseBinanceTaker(j) {
  const r = Array.isArray(j) ? j[j.length - 1] : null;
  if (!r) return null;
  return { ratio: num(r.buySellRatio), time: Math.floor(num(r.timestamp) / 1000) };
}

export function parseBybitTicker(j) {
  const u = bybitList(j);
  if (u.error) return { error: u.error };
  const t = Array.isArray(u.result.list) ? u.result.list[0] : null;
  if (!t) return { error: 'Bybit 找不到此合約。' };
  return {
    markPrice: num(t.markPrice),
    rate: num(t.fundingRate),
    nextFundingMs: num(t.nextFundingTime),
    intervalHours: num(t.fundingIntervalHour),
    oi: num(t.openInterest),
    oiUsd: num(t.openInterestValue),
  };
}
export function parseBybitFundingHistory(j) {
  const u = bybitList(j);
  if (u.error) return { error: u.error };
  const list = Array.isArray(u.result.list) ? u.result.list : [];
  return { list: clean(list.map((r) => ({ time: Math.floor(num(r.fundingRateTimestamp) / 1000), value: num(r.fundingRate) }))) };
}
export function parseBybitOiHist(j) {
  const u = bybitList(j);
  if (u.error) return { error: u.error };
  const list = Array.isArray(u.result.list) ? u.result.list : [];
  return { list: clean(list.map((r) => ({ time: Math.floor(num(r.timestamp) / 1000), value: num(r.openInterest) }))) };
}
export function parseBybitLs(j) {
  const u = bybitList(j);
  if (u.error) return { error: u.error };
  const r = Array.isArray(u.result.list) ? u.result.list[0] : null;
  if (!r) return { error: 'Bybit 沒有多空比資料。' };
  const long = num(r.buyRatio);
  const short = num(r.sellRatio);
  return { long, short, ratio: short > 0 ? long / short : NaN, time: Math.floor(num(r.timestamp) / 1000) };
}

export function parseOkxFunding(j) {
  const u = okxData(j);
  if (u.error) return { error: u.error };
  const d = u.data[0];
  if (!d) return { error: 'OKX 找不到此合約。' };
  const fundingMs = num(d.fundingTime);
  const nextMs = num(d.nextFundingTime);
  return {
    rate: num(d.fundingRate),
    nextFundingMs: fundingMs, // OKX fundingTime = settlement time of the current period
    intervalHours: Number.isFinite(nextMs) && Number.isFinite(fundingMs) && nextMs > fundingMs ? (nextMs - fundingMs) / 3600000 : NaN,
  };
}
export function parseOkxFundingHistory(j) {
  const u = okxData(j);
  if (u.error) return { error: u.error };
  return { list: clean(u.data.map((r) => ({ time: Math.floor(num(r.fundingTime) / 1000), value: num(r.fundingRate) }))) };
}
export function parseOkxOi(j) {
  const u = okxData(j);
  if (u.error) return { error: u.error };
  const d = u.data[0];
  if (!d) return { error: 'OKX 沒有未平倉量資料。' };
  return { oi: num(d.oiCcy), oiUsd: num(d.oiUsd) };
}
/** OKX rubik open-interest-volume (coin level, USD): [ts, oiUsd, volUsd], newest first. */
export function parseOkxOiHist(j) {
  const u = okxData(j);
  if (u.error) return { error: u.error };
  return { list: clean(u.data.map((r) => ({ time: Math.floor(num(r[0]) / 1000), value: num(r[1]) }))) };
}
/** OKX rubik long-short-account-ratio (coin level): [ts, ratio], newest first. */
export function parseOkxLs(j) {
  const u = okxData(j);
  if (u.error) return { error: u.error };
  const r = u.data[0];
  if (!r) return { error: 'OKX 沒有多空比資料。' };
  const ratio = num(r[1]);
  return { ratio, long: ratio / (1 + ratio), short: 1 / (1 + ratio), time: Math.floor(num(r[0]) / 1000) };
}

// ---------------------------------------------------------------------------
// Derivatives analytics (pure)
// ---------------------------------------------------------------------------

/**
 * Change of the latest point of an hourly series vs `hours` earlier (time-based, +-30 min).
 * series: [{time (s), value}] oldest first.
 */
export function oiChange(series, hours) {
  if (!Array.isArray(series) || series.length < 2) return null;
  const latest = series[series.length - 1];
  const target = latest.time - hours * 3600;
  let best = null;
  for (const p of series) {
    if (p === latest) continue;
    const d = Math.abs(p.time - target);
    if (d <= 1800 && (best === null || d < Math.abs(best.time - target))) best = p;
  }
  return best ? pctChange(best.value, latest.value) : null;
}

/**
 * Interpret crowding from funding / OI trend / account ratio / taker ratio.
 * fundingPct: percent per funding interval (0.01 = 0.01 %). Normalised to 8 h.
 * Returns { crowding: 'long'|'long_mild'|'short'|'short_mild'|'neutral', label, fundingLevel, oiTrend, signals[] }.
 */
export function interpretCrowding(inp = {}) {
  const interval = Number.isFinite(inp.intervalHours) && inp.intervalHours > 0 ? inp.intervalHours : 8;
  const r8 = Number.isFinite(inp.fundingPct) ? (inp.fundingPct * 8) / interval : null;
  let fundingLevel = 'unknown';
  if (r8 !== null) {
    if (r8 >= 0.08) fundingLevel = 'extreme_high';
    else if (r8 >= 0.03) fundingLevel = 'high';
    else if (r8 <= -0.05) fundingLevel = 'extreme_low';
    else if (r8 <= -0.02) fundingLevel = 'low';
    else fundingLevel = 'neutral';
  }
  const fundingHigh = fundingLevel === 'high' || fundingLevel === 'extreme_high';
  const fundingLow = fundingLevel === 'low' || fundingLevel === 'extreme_low';

  const c4 = Number.isFinite(inp.oiChange4h) ? inp.oiChange4h : null;
  const c24 = Number.isFinite(inp.oiChange24h) ? inp.oiChange24h : null;
  let oiTrend = 'unknown';
  if (c24 !== null || c4 !== null) {
    if (c24 !== null && c24 >= 3) oiTrend = 'up';
    else if (c24 !== null && c24 <= -3) oiTrend = 'down';
    else if (c4 !== null && c4 >= 1.5) oiTrend = 'up';
    else if (c4 !== null && c4 <= -1.5) oiTrend = 'down';
    else oiTrend = 'flat';
  }
  const ls = Number.isFinite(inp.longShortRatio) ? inp.longShortRatio : null;
  const taker = Number.isFinite(inp.takerRatio) ? inp.takerRatio : null;

  const signals = [];
  if (r8 !== null) {
    const txt = {
      extreme_high: '資金費率極高，多方付費嚴重',
      high: '資金費率偏高，多方付費給空方',
      low: '資金費率偏低（負值），空方付費給多方',
      extreme_low: '資金費率極負，空方擁擠',
      neutral: '資金費率中性',
    }[fundingLevel];
    signals.push(txt);
  }
  if (oiTrend === 'up') signals.push('未平倉量上升（槓桿增加）');
  else if (oiTrend === 'down') signals.push('未平倉量下降（去槓桿）');
  else if (oiTrend === 'flat') signals.push('未平倉量持平');
  if (ls !== null) {
    if (ls >= 2) signals.push('多空帳戶比極偏多');
    else if (ls >= 1.5) signals.push('多空帳戶比偏多');
    else if (ls <= 0.7) signals.push('多空帳戶比偏空');
  }
  if (taker !== null) {
    if (taker >= 1.1) signals.push('主動買盤較強');
    else if (taker <= 0.9) signals.push('主動賣盤較強');
  }

  let crowding = 'neutral';
  let label = '多空相對均衡';
  if (fundingHigh && oiTrend === 'up') {
    crowding = 'long';
    label = '多方擁擠（資金費率偏高 + OI 上升），留意多頭回殺／多單擠壓風險';
  } else if (fundingLow && oiTrend === 'up') {
    crowding = 'short';
    label = '空方擁擠（資金費率偏低 + OI 上升），留意軋空風險';
  } else if (fundingHigh) {
    crowding = 'long_mild';
    label = oiTrend === 'down' ? '多方偏熱但槓桿正在下降' : '多方偏熱（OI 未同步增加）';
  } else if (fundingLow) {
    crowding = 'short_mild';
    label = oiTrend === 'down' ? '空方偏熱但槓桿正在下降' : '空方偏熱（OI 未同步增加）';
  } else if (ls !== null && oiTrend === 'up' && ls >= 2) {
    crowding = 'long_mild';
    label = '多方帳戶偏多且 OI 上升，資金費率尚未過熱';
  } else if (ls !== null && oiTrend === 'up' && ls <= 0.7) {
    crowding = 'short_mild';
    label = '空方帳戶偏多且 OI 上升，資金費率尚未過熱';
  }
  return { crowding, label, fundingLevel, oiTrend, signals: signals.slice(0, 5) };
}

function iso(sec) {
  return Number.isFinite(sec) ? new Date(sec * 1000).toISOString().replace('.000Z', 'Z') : null;
}

/**
 * Assemble the compact tool result from normalised pieces (pure).
 * core: { markPrice, funding:{rate, intervalHours, nextFundingMs, history:[{time,value}]},
 *         oi:{now, usd, unit, series:[{time,value}], seriesBasis:'units'|'usd'},
 *         ls:{long,short,ratio}, taker:{ratio} }
 */
export function buildDerivativesResult(parsed, exchange, instrument, core, nowSec) {
  const warnings = [...(core.warnings || [])];
  const f = core.funding || null;
  const out = { ok: true, exchange, instrument, market: 'perp', markPrice: sig(core.markPrice) };

  let fundingPct = null;
  let intervalHours = f && Number.isFinite(f.intervalHours) ? f.intervalHours : 8;
  if (f && Number.isFinite(f.rate)) {
    fundingPct = round(f.rate * 100, 5);
    const hist = (f.history || []).slice(-8).map((p) => round(p.value * 100, 5));
    const nextSec = Number.isFinite(f.nextFundingMs) ? Math.floor(f.nextFundingMs / 1000) : null;
    out.funding = {
      ratePct: fundingPct,
      intervalHours,
      annualizedPct: round(f.rate * (24 / intervalHours) * 365 * 100, 1),
      nextFundingTime: iso(nextSec),
      nextFundingInMin: nextSec !== null && Number.isFinite(nowSec) ? Math.max(0, Math.round((nextSec - nowSec) / 60)) : null,
      historyPct: hist,
    };
  }

  let c1 = null;
  let c4 = null;
  let c24 = null;
  const oi = core.oi || null;
  if (oi) {
    c1 = oiChange(oi.series, 1);
    c4 = oiChange(oi.series, 4);
    c24 = oiChange(oi.series, 24);
    out.openInterest = {
      now: Number.isFinite(oi.now) ? sig(oi.now, 7) : null,
      unit: oi.unit || null,
      usd: Number.isFinite(oi.usd) ? sig(oi.usd, 4) : null,
      change1hPct: c1,
      change4hPct: c4,
      change24hPct: c24,
      changeBasis: oi.seriesBasis === 'usd' ? 'USD 市值（幣價變動會影響）' : '合約數量',
    };
  }

  let lsRatio = null;
  if (core.ls && Number.isFinite(core.ls.ratio)) {
    lsRatio = round(core.ls.ratio, 3);
    out.longShort = { longPct: round(core.ls.long * 100, 1), shortPct: round(core.ls.short * 100, 1), ratio: lsRatio, basis: '帳戶數（1 小時）' };
  }
  let takerRatio = null;
  if (core.taker && Number.isFinite(core.taker.ratio)) {
    takerRatio = round(core.taker.ratio, 3);
    out.taker = { buySellRatio: takerRatio, basis: '1 小時' };
  }

  const view = interpretCrowding({ fundingPct, intervalHours, oiChange4h: c4, oiChange24h: c24, longShortRatio: lsRatio, takerRatio });
  out.crowding = { level: view.crowding, label: view.label, signals: view.signals };

  const parts = [`${exchange} ${instrument}`];
  if (fundingPct !== null) parts.push(`資金費率 ${fundingPct}%/${intervalHours}h`);
  if (c24 !== null) parts.push(`OI 24h ${fmtSigned(c24)}%`);
  else if (c4 !== null) parts.push(`OI 4h ${fmtSigned(c4)}%`);
  if (lsRatio !== null) parts.push(`多空帳戶比 ${lsRatio}`);
  out.summary = `${parts.join('，')}：${view.label}。`;
  if (warnings.length) out.warnings = warnings;
  return out;
}

/** Trim a result until its JSON fits the budget (drops the least important detail first). */
export function fitBudget(obj, budget = JSON_BUDGET) {
  const size = () => JSON.stringify(obj).length;
  if (size() <= budget) return obj;
  if (obj.funding?.historyPct && obj.funding.historyPct.length > 4) obj.funding.historyPct = obj.funding.historyPct.slice(-4);
  if (size() <= budget) return obj;
  if (Array.isArray(obj.bars)) {
    while (obj.bars.length > 5 && size() > budget) obj.bars = obj.bars.slice(Math.ceil(obj.bars.length * 0.2));
    obj.barsTrimmed = true;
  }
  if (size() > budget && obj.crowding?.signals) obj.crowding.signals = obj.crowding.signals.slice(0, 2);
  if (size() > budget && obj.warnings) obj.warnings = obj.warnings.slice(0, 2).map((w) => String(w).slice(0, 80));
  return obj;
}

// ---------------------------------------------------------------------------
// Derivatives fetch orchestration
// ---------------------------------------------------------------------------


async function req(ctx, name, url, parse) {
  const r = await fetchJson(ctx, url);
  if (!r.ok) return { name, ok: false, error: r.error };
  let v;
  try {
    v = parse(r.data);
  } catch (e) {
    return { name, ok: false, error: `${name} 解析失敗` };
  }
  if (v === null || v === undefined) return { name, ok: false, error: `${name} 回應格式異常` };
  if (v.error) return { name, ok: false, error: v.error };
  return { name, ok: true, value: v, stale: !!r.stale };
}

async function loadBinance(ctx, S) {
  const b = 'https://fapi.binance.com';
  const [prem, fh, oi, oih, ls, tk] = await Promise.all([
    req(ctx, '資金費率', `${b}/fapi/v1/premiumIndex?symbol=${S}`, parseBinancePremium),
    req(ctx, '資金費率歷史', `${b}/fapi/v1/fundingRate?symbol=${S}&limit=8`, parseBinanceFundingHistory),
    req(ctx, '未平倉量', `${b}/fapi/v1/openInterest?symbol=${S}`, parseBinanceOi),
    req(ctx, '未平倉量歷史', `${b}/futures/data/openInterestHist?symbol=${S}&period=1h&limit=25`, parseBinanceOiHist),
    req(ctx, '多空帳戶比', `${b}/futures/data/globalLongShortAccountRatio?symbol=${S}&period=1h&limit=1`, parseBinanceLs),
    req(ctx, '主動買賣比', `${b}/futures/data/takerlongshortRatio?symbol=${S}&period=1h&limit=1`, parseBinanceTaker),
  ]);
  const core = { warnings: [] };
  const hist = fh.ok ? (Array.isArray(fh.value) ? fh.value : fh.value.list || []) : [];
  if (prem.ok) {
    core.markPrice = prem.value.markPrice;
    let ih = NaN;
    if (hist.length >= 2) ih = (hist[hist.length - 1].time - hist[hist.length - 2].time) / 3600;
    core.funding = { rate: prem.value.rate, nextFundingMs: prem.value.nextFundingMs, intervalHours: Number.isFinite(ih) && ih > 0 ? ih : 8, history: hist };
  } else if (hist.length) {
    core.funding = { rate: hist[hist.length - 1].value, nextFundingMs: NaN, intervalHours: 8, history: hist };
  }
  const series = oih.ok ? oih.value : [];
  if (oi.ok || series.length) {
    core.oi = {
      now: oi.ok ? oi.value.oi : series.length ? series[series.length - 1].value : NaN,
      usd: series.length ? series[series.length - 1].usd : NaN,
      unit: null,
      series,
      seriesBasis: 'units',
    };
  }
  if (ls.ok) core.ls = ls.value;
  if (tk.ok) core.taker = tk.value;
  return { core, results: [prem, fh, oi, oih, ls, tk] };
}

async function loadBybit(ctx, S) {
  const b = 'https://api.bybit.com/v5/market';
  const [tk, fh, oih, ls] = await Promise.all([
    req(ctx, '行情與資金費率', `${b}/tickers?category=linear&symbol=${S}`, parseBybitTicker),
    req(ctx, '資金費率歷史', `${b}/funding/history?category=linear&symbol=${S}&limit=8`, parseBybitFundingHistory),
    req(ctx, '未平倉量歷史', `${b}/open-interest?category=linear&symbol=${S}&intervalTime=1h&limit=25`, parseBybitOiHist),
    req(ctx, '多空帳戶比', `${b}/account-ratio?category=linear&symbol=${S}&period=1h&limit=1`, parseBybitLs),
  ]);
  const core = { warnings: [] };
  const hist = fh.ok ? fh.value.list : [];
  if (tk.ok) {
    core.markPrice = tk.value.markPrice;
    core.funding = { rate: tk.value.rate, nextFundingMs: tk.value.nextFundingMs, intervalHours: tk.value.intervalHours || 8, history: hist };
  } else if (hist.length) {
    core.funding = { rate: hist[hist.length - 1].value, nextFundingMs: NaN, intervalHours: 8, history: hist };
  }
  const series = oih.ok ? oih.value.list : [];
  if (tk.ok || series.length) {
    core.oi = {
      now: tk.ok ? tk.value.oi : series[series.length - 1].value,
      usd: tk.ok ? tk.value.oiUsd : NaN,
      unit: null,
      series,
      seriesBasis: 'units',
    };
  }
  if (ls.ok) core.ls = ls.value;
  core.warnings.push('Bybit 未提供主動買賣比。');
  return { core, results: [tk, fh, oih, ls] };
}

async function loadOkx(ctx, instId, base) {
  const b = 'https://www.okx.com/api/v5';
  const [fr, fh, oi, oih, ls] = await Promise.all([
    req(ctx, '資金費率', `${b}/public/funding-rate?instId=${instId}`, parseOkxFunding),
    req(ctx, '資金費率歷史', `${b}/public/funding-rate-history?instId=${instId}&limit=8`, parseOkxFundingHistory),
    req(ctx, '未平倉量', `${b}/public/open-interest?instType=SWAP&instId=${instId}`, parseOkxOi),
    req(ctx, '未平倉量歷史', `${b}/rubik/stat/contracts/open-interest-volume?ccy=${base}&period=1H`, parseOkxOiHist),
    req(ctx, '多空帳戶比', `${b}/rubik/stat/contracts/long-short-account-ratio?ccy=${base}&period=1H`, parseOkxLs),
  ]);
  const core = { warnings: [] };
  const hist = fh.ok ? fh.value.list : [];
  if (fr.ok) {
    core.funding = { rate: fr.value.rate, nextFundingMs: fr.value.nextFundingMs, intervalHours: fr.value.intervalHours || 8, history: hist };
  } else if (hist.length) {
    core.funding = { rate: hist[hist.length - 1].value, nextFundingMs: NaN, intervalHours: 8, history: hist };
  }
  const series = oih.ok ? oih.value.list : [];
  if (oi.ok || series.length) {
    core.oi = {
      now: oi.ok ? oi.value.oi : NaN,
      usd: oi.ok ? oi.value.oiUsd : series[series.length - 1].value,
      unit: null,
      series,
      seriesBasis: 'usd',
    };
  }
  if (ls.ok) core.ls = ls.value;
  core.warnings.push('OKX 的 OI 歷史與多空比為「幣種整體」資料（非單一合約）；未提供主動買賣比。');
  return { core, results: [fr, fh, oi, oih, ls] };
}

export async function cryptoDerivatives(ctx, args = {}) {
  let symbol = args.symbol;
  if (!symbol && typeof ctx?.getSymbolInfo === 'function') {
    try { symbol = (await ctx.getSymbolInfo())?.symbol; } catch (_) { /* fall through */ }
  }
  const parsed = parseTvSymbol(symbol, args.exchange);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const exchange = parsed.exchange;
  const instrument = instrumentFor(parsed, exchange, 'perp');
  const loaded = exchange === 'binance'
    ? await loadBinance(ctx, instrument)
    : exchange === 'bybit'
      ? await loadBybit(ctx, instrument)
      : await loadOkx(ctx, instrument, parsed.base);
  const { core, results } = loaded;
  if (!core.funding && !core.oi) {
    const firstErr = results.find((r) => !r.ok);
    return { ok: false, error: `無法取得 ${exchange} ${instrument} 的衍生品資料：${firstErr ? firstErr.error : '沒有資料'}` };
  }
  if (core.oi) core.oi.unit = parsed.base;
  const warnings = [...parsed.warnings, ...(core.warnings || [])];
  if (parsed.market === 'spot') warnings.unshift(`現貨符號已對應到永續合約 ${instrument}。`);
  for (const r of results) {
    if (!r.ok) warnings.push(`${r.name}取得失敗：${String(r.error).slice(0, 60)}`);
    else if (r.stale) warnings.push(`${r.name}使用過期快取。`);
  }
  core.warnings = warnings;
  const out = buildDerivativesResult(parsed, exchange, instrument, core, Math.floor(nowMs(ctx) / 1000));
  return fitBudget(out);
}

// ---------------------------------------------------------------------------
// crypto_klines tool
// ---------------------------------------------------------------------------

export async function cryptoKlines(ctx, args = {}) {
  let symbol = args.symbol;
  if (!symbol && typeof ctx?.getSymbolInfo === 'function') {
    try { symbol = (await ctx.getSymbolInfo())?.symbol; } catch (_) { /* fall through */ }
  }
  const r = await fetchKlines(ctx, { symbol, interval: args.interval, limit: args.limit ?? 100, exchange: args.exchange, market: args.market });
  if (!r.ok) return { ok: false, error: r.error };
  const { bars, meta } = r;
  const tailN = Math.min(Math.max(Math.floor(num(args.bars)) || 30, 1), 100);
  const tail = bars.slice(-tailN);
  const stats = barStats(bars);
  const secs = intervalSeconds(meta.interval);
  const last = bars[bars.length - 1];
  const nowSec = Math.floor(nowMs(ctx) / 1000);
  const warnings = [...meta.warnings];
  const out = {
    ok: true,
    exchange: meta.exchange,
    instrument: meta.instrument,
    market: meta.market,
    interval: meta.interval,
    count: bars.length,
    lastBarOpen: secs ? nowSec < last.time + secs : null,
    stats,
    fields: ['time', 'open', 'high', 'low', 'close', 'volume'],
    bars: tail.map((b) => [b.time, sig(b.open), sig(b.high), sig(b.low), sig(b.close), sig(b.volume, 6)]),
    summary: `${meta.exchange} ${meta.instrument}（${meta.market === 'perp' ? '永續' : '現貨'}）${meta.interval} 共 ${bars.length} 根，` +
      `區間 ${stats.low}～${stats.high}，最新收盤 ${stats.close}（期間 ${fmtSigned(stats.changePct)}%）。`,
  };
  if (tail.length < tailN && bars.length < tailN) warnings.push(`只取得 ${bars.length} 根 K 線。`);
  if (warnings.length) out.warnings = warnings;
  return fitBudget(out);
}

// ---------------------------------------------------------------------------
// Tool contract
// ---------------------------------------------------------------------------

export const TOOL_DEFS = [
  {
    name: 'crypto_derivatives',
    description:
      '查詢加密貨幣永續合約的衍生品擁擠度：資金費率（現值與近 8 期）、未平倉量 OI 及 1h/4h/24h 變化、多空帳戶比、主動買賣比，並判斷多空是否擁擠。' +
      '在分析 Binance／Bybit／OKX 的加密貨幣（如 BTCUSDT、ETHUSDT.P）並想判斷槓桿與反轉風險時呼叫。',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'TradingView 符號，如 BINANCE:BTCUSDT、BTCUSDT.P、BYBIT:ETHUSDT.P、OKX:BTCUSDT.P；省略則用目前圖表' },
        exchange: { type: 'string', enum: ['binance', 'bybit', 'okx'], description: '指定資料來源交易所；省略則依符號前綴，預設 binance' },
      },
      required: [],
    },
  },
  {
    name: 'crypto_klines',
    description:
      '直接從交易所取得加密貨幣任意週期的 K 線（不必切換圖表週期），回傳統計與最近 N 根 OHLCV。' +
      '想看更高或更低週期（如 4h、1d、1w）的結構但不想動圖表時呼叫；僅限加密貨幣。',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'TradingView 符號，如 BINANCE:BTCUSDT、BTCUSDT.P；省略則用目前圖表' },
        interval: { type: 'string', description: '週期：1m 3m 5m 15m 30m 1h 2h 4h 6h 8h 12h 1d 3d 1w 1M（Bybit 不支援 8h/3d，OKX 不支援 8h）' },
        limit: { type: 'integer', description: '抓取根數（1-1000，OKX 最多 300），預設 100；統計以全部根數計算' },
        bars: { type: 'integer', description: '回傳最近幾根 K 線明細（1-100），預設 30' },
        exchange: { type: 'string', enum: ['binance', 'bybit', 'okx'], description: '資料來源交易所；省略則依符號前綴，預設 binance' },
        market: { type: 'string', enum: ['spot', 'perp'], description: '現貨或永續；省略則符號有 .P 為永續，否則現貨' },
      },
      required: ['interval'],
    },
  },
];

/** Never throws. Returns a plain compact JSON object. */
export async function runTool(name, args, ctx) {
  try {
    const a = args && typeof args === 'object' ? args : {};
    if (name === 'crypto_derivatives') return await cryptoDerivatives(ctx || {}, a);
    if (name === 'crypto_klines') return await cryptoKlines(ctx || {}, a);
    return { ok: false, error: `未知的工具：${name}` };
  } catch (e) {
    return { ok: false, error: `執行 ${name} 時發生錯誤：${String(e?.message || e).slice(0, 100)}` };
  }
}
