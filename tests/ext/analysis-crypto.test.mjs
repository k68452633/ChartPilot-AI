import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as C from '../../src/lib/analysis/crypto.js';

const FX = (n) => fs.readFileSync(new URL(`./fixtures/analysis/${n}.json`, import.meta.url), 'utf8');
const FXJ = (n) => JSON.parse(FX(n));
const NOW_MS = 1796916200000; // just after the fixtures were saved (2026-12-10 ~15:23 UTC)

beforeEach(() => C.clearCache());

// ---------------------------------------------------------------------------
// helpers: mock ctx.fetch
// ---------------------------------------------------------------------------

function res(body, status = 200) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
}

/** routes: [[urlSubstring, fixtureName | () => Response], ...] first match wins. Records URLs. */
function mkCtx(routes, extra = {}) {
  const calls = [];
  const ctx = {
    now: () => NOW_MS,
    retryDelayMs: 1,
    ...extra,
    calls,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      for (const [key, v] of routes) {
        if (String(url).includes(key)) return typeof v === 'function' ? v(url, init) : res(FX(v));
      }
      return res('not found', 404);
    },
  };
  return ctx;
}

const ROUTES = [
  // binance (futures)
  ['/fapi/v1/premiumIndex', 'bn_premium'],
  ['/fapi/v1/fundingRate', 'bn_funding'],
  ['/fapi/v1/openInterest', 'bn_oi'],
  ['/futures/data/openInterestHist', 'bn_oihist'],
  ['/futures/data/globalLongShortAccountRatio', 'bn_ls'],
  ['/futures/data/takerlongshortRatio', 'bn_taker'],
  ['/fapi/v1/klines', 'bn_klines'],
  // bybit
  ['/v5/market/tickers', 'by_tickers'],
  ['/v5/market/funding/history', 'by_funding'],
  ['/v5/market/open-interest', 'by_oi'],
  ['/v5/market/account-ratio', 'by_ls'],
  ['/v5/market/kline', 'by_kline'],
  // okx (specific paths first: 'public/funding-rate' also prefixes 'funding-rate-history')
  ['/public/funding-rate-history', 'ok_fundhist'],
  ['/public/funding-rate?', 'ok_funding'],
  ['/public/open-interest', 'ok_oi'],
  ['/rubik/stat/contracts/open-interest-volume', 'ok_oihist'],
  ['/rubik/stat/contracts/long-short-account-ratio', 'ok_ls'],
  ['/market/candles', 'ok_candles'],
];

// ---------------------------------------------------------------------------
// C1 — symbol mapping table
// ---------------------------------------------------------------------------

test('C1 parseTvSymbol mapping table', () => {
  const table = [
    // [input, hint, exchange, base, quote, market, perpInstrument]
    ['BINANCE:BTCUSDT', undefined, 'binance', 'BTC', 'USDT', 'spot', 'BTCUSDT'],
    ['BINANCE:BTCUSDT.P', undefined, 'binance', 'BTC', 'USDT', 'perp', 'BTCUSDT'],
    ['BTCUSDT.P', undefined, 'binance', 'BTC', 'USDT', 'perp', 'BTCUSDT'],
    ['BYBIT:ETHUSDT.P', undefined, 'bybit', 'ETH', 'USDT', 'perp', 'ETHUSDT'],
    ['BYBIT:ETHUSDT', undefined, 'bybit', 'ETH', 'USDT', 'spot', 'ETHUSDT'],
    ['OKX:BTCUSDT.P', undefined, 'okx', 'BTC', 'USDT', 'perp', 'BTC-USDT-SWAP'],
    ['OKX:BTCUSDT', undefined, 'okx', 'BTC', 'USDT', 'spot', 'BTC-USDT-SWAP'],
    ['okx:btcusdt.p', undefined, 'okx', 'BTC', 'USDT', 'perp', 'BTC-USDT-SWAP'],
    ['BINANCE:BTCUSDTPERP', undefined, 'binance', 'BTC', 'USDT', 'perp', 'BTCUSDT'],
    ['BINANCE:SOLUSDC.P', undefined, 'binance', 'SOL', 'USDC', 'perp', 'SOLUSDC'],
    ['BINANCE:1000PEPEUSDT.P', undefined, 'binance', '1000PEPE', 'USDT', 'perp', '1000PEPEUSDT'],
    ['COINBASE:BTCUSD', undefined, 'binance', 'BTC', 'USDT', 'spot', 'BTCUSDT'],
    ['BITSTAMP:ETHUSD', undefined, 'binance', 'ETH', 'USDT', 'spot', 'ETHUSDT'],
    ['BTCUSD', undefined, 'binance', 'BTC', 'USDT', 'spot', 'BTCUSDT'],
    ['BTC/USDT', undefined, 'binance', 'BTC', 'USDT', 'spot', 'BTCUSDT'],
    ['BTC-USDT-SWAP', undefined, 'okx', 'BTC', 'USDT', 'perp', 'BTC-USDT-SWAP'],
    ['BINANCE:BTCUSDT.P', 'okx', 'okx', 'BTC', 'USDT', 'perp', 'BTC-USDT-SWAP'],
    ['BYBIT:BTCUSDT.P', 'binance', 'binance', 'BTC', 'USDT', 'perp', 'BTCUSDT'],
    ['BTCUSDT.P', 'BYBIT', 'bybit', 'BTC', 'USDT', 'perp', 'BTCUSDT'],
  ];
  for (const [input, hint, ex, base, quote, market, perpInst] of table) {
    const p = C.parseTvSymbol(input, hint);
    assert.equal(p.ok, true, `${input} should parse`);
    assert.equal(p.exchange, ex, `${input} exchange`);
    assert.equal(p.base, base, `${input} base`);
    assert.equal(p.quote, quote, `${input} quote`);
    assert.equal(p.market, market, `${input} market`);
    assert.equal(C.instrumentFor(p, p.exchange, 'perp'), perpInst, `${input} perp instrument`);
  }
});

test('C1 parseTvSymbol exchangeSource + warnings', () => {
  assert.equal(C.parseTvSymbol('BINANCE:BTCUSDT').exchangeSource, 'prefix');
  assert.equal(C.parseTvSymbol('BTCUSDT.P', 'bybit').exchangeSource, 'arg');
  const d = C.parseTvSymbol('BTCUSDT.P');
  assert.equal(d.exchangeSource, 'default');
  assert.ok(d.warnings.some((w) => /Binance/.test(w)));
  const cb = C.parseTvSymbol('COINBASE:BTCUSD');
  assert.ok(cb.warnings.some((w) => /COINBASE/.test(w)));
  assert.ok(cb.warnings.some((w) => /USDT/.test(w)));
});

test('C1 parseTvSymbol rejects non-crypto / invalid input with zh-TW error', () => {
  for (const bad of ['NASDAQ:AAPL', 'FX:EURUSD', 'TWSE:2330', 'AAPL', 'EURUSD', '', '   ', null, undefined, 'BINANCE:']) {
    const p = C.parseTvSymbol(bad);
    assert.equal(p.ok, false, `${String(bad)} should be rejected`);
    assert.match(p.error, /[一-鿿]/);
  }
  const e = C.parseTvSymbol('BINANCE:BTCUSDT.P', 'kraken');
  assert.equal(e.ok, false);
  assert.match(e.error, /binance/);
});

test('C1 instrumentFor spot vs perp per exchange', () => {
  const p = C.parseTvSymbol('OKX:ETHUSDT');
  assert.equal(C.instrumentFor(p, 'okx', 'spot'), 'ETH-USDT');
  assert.equal(C.instrumentFor(p, 'okx', 'perp'), 'ETH-USDT-SWAP');
  assert.equal(C.instrumentFor(p, 'bybit', 'spot'), 'ETHUSDT');
  assert.equal(C.instrumentFor(p, 'binance', 'perp'), 'ETHUSDT');
});

test('C1 normalizeInterval + exchangeInterval tables', () => {
  const table = [
    ['1m', '1m'], ['5', '5m'], ['15', '15m'], ['60', '1h'], ['240', '4h'], ['720', '12h'], ['4H', '4h'], ['1h', '1h'],
    ['D', '1d'], ['1D', '1d'], ['W', '1w'], ['1W', '1w'], ['M', '1M'], ['1M', '1M'], ['3d', '3d'], ['8h', '8h'],
    ['45m', null], ['7', null], ['abc', null], ['', null], [null, null], [undefined, null], ['0', null],
  ];
  for (const [inp, exp] of table) assert.equal(C.normalizeInterval(inp), exp, `normalize ${String(inp)}`);
  assert.equal(C.exchangeInterval('binance', '8h'), '8h');
  assert.equal(C.exchangeInterval('bybit', '1h'), '60');
  assert.equal(C.exchangeInterval('bybit', '1d'), 'D');
  assert.equal(C.exchangeInterval('bybit', '1M'), 'M');
  assert.equal(C.exchangeInterval('bybit', '8h'), null);
  assert.equal(C.exchangeInterval('bybit', '3d'), null);
  assert.equal(C.exchangeInterval('okx', '4h'), '4H');
  assert.equal(C.exchangeInterval('okx', '1d'), '1Dutc');
  assert.equal(C.exchangeInterval('okx', '8h'), null);
  assert.equal(C.intervalSeconds('4h'), 14400);
});

// ---------------------------------------------------------------------------
// C2 — parsers on saved real responses (fixtures)
// ---------------------------------------------------------------------------

test('C2 kline parsers: Binance / Bybit / OKX real responses', () => {
  const bn = C.parseBinanceKlines(FXJ('bn_klines'));
  assert.equal(bn.ok, true);
  assert.equal(bn.bars.length, 6);
  assert.deepEqual(bn.bars[0], { time: 1796896800, open: 47762.4, high: 47943.9, low: 47725.1, close: 47884.4, volume: 5506.643 });
  assert.equal(bn.bars[5].close, 47765.9);
  assert.equal(bn.bars[5].volume, 17242.965);

  const by = C.parseBybitKlines(FXJ('by_kline')); // newest first in the response
  assert.equal(by.ok, true);
  assert.equal(by.bars.length, 6);
  assert.deepEqual(by.bars[0], { time: 1796896800, open: 47751.6, high: 47930, low: 47720.7, close: 47883.1, volume: 1783.39 });
  assert.equal(by.bars[5].close, 47719.7);

  const okPerp = C.parseOkxCandles(FXJ('ok_candles'), 'perp'); // newest first; perp volume = volCcy (base)
  assert.equal(okPerp.ok, true);
  assert.deepEqual(okPerp.bars[0], { time: 1796896800, open: 47758.5, high: 47950, low: 47730, close: 47891.5, volume: 2686.775 });
  const okSpot = C.parseOkxCandles(FXJ('ok_candles'), 'spot'); // spot volume = vol (index 5)
  assert.equal(okSpot.bars[0].volume, 268677.5);

  for (const r of [bn, by, okPerp]) {
    for (let i = 1; i < r.bars.length; i++) assert.ok(r.bars[i].time > r.bars[i - 1].time, 'oldest first');
  }
});

test('C2 kline parsers: error envelopes and junk rows', () => {
  assert.equal(C.parseBinanceKlines({ code: -1121, msg: 'Invalid symbol.' }).ok, false);
  assert.match(C.parseBinanceKlines({ code: -1121, msg: 'Invalid symbol.' }).error, /Invalid symbol/);
  assert.equal(C.parseBybitKlines({ retCode: 10001, retMsg: 'params error: symbol invalid' }).ok, false);
  assert.equal(C.parseBybitKlines(null).ok, false);
  assert.equal(C.parseOkxCandles({ code: '51001', msg: "Instrument ID doesn't exist" }).ok, false);
  assert.equal(C.parseOkxCandles('x').ok, false);
  // junk rows skipped, duplicates removed, order fixed
  const r = C.parseBinanceKlines([[2000, '1', '2', '0.5', '1.5', '10'], 'bad', [1000, '1', '1', '1', '1', '5'], [1000, '1', '1', '1', '1', '5'], [3000, 'x', '1', '1', '1', '5']]);
  assert.deepEqual(r.bars.map((b) => b.time), [1, 2]);
  assert.equal(C.parseBinanceKlines([]).bars.length, 0);
});

test('C2 derivatives parsers: Binance real responses', () => {
  const prem = C.parseBinancePremium(FXJ('bn_premium'));
  assert.equal(prem.markPrice, 47765.60694266);
  assert.equal(prem.rate, -0.00002058);
  assert.equal(prem.nextFundingMs, 1796918400000);
  const fh = C.parseBinanceFundingHistory(FXJ('bn_funding'));
  assert.equal(fh.length, 8);
  assert.deepEqual(fh.slice(0, 3).map((p) => p.value), [-0.00000416, 0.00002549, -0.000042]);
  assert.equal(fh[0].time, 1796688000);
  assert.equal(fh[7].value, 0.00003093);
  const oi = C.parseBinanceOi(FXJ('bn_oi'));
  assert.equal(oi.oi, 110595.227);
  const hist = C.parseBinanceOiHist(FXJ('bn_oihist'));
  assert.equal(hist.length, 26);
  assert.equal(hist[25].time, 1796914800);
  assert.equal(hist[25].usd, 5297084244.8634);
  const ls = C.parseBinanceLs(FXJ('bn_ls'));
  assert.deepEqual([ls.long, ls.short, ls.ratio], [0.6618, 0.3382, 1.9568]);
  const tk = C.parseBinanceTaker(FXJ('bn_taker'));
  assert.equal(tk.ratio, 0.9262);
  assert.equal(C.parseBinancePremium({ code: -1121 }), null);
  assert.equal(C.parseBinanceFundingHistory({}), null);
  assert.equal(C.parseBinanceLs([]), null);
});

test('C2 derivatives parsers: Bybit real responses', () => {
  const t = C.parseBybitTicker(FXJ('by_tickers'));
  assert.equal(t.markPrice, 47732.9);
  assert.equal(t.rate, -0.00000795);
  assert.equal(t.nextFundingMs, 1796918400000);
  assert.equal(t.intervalHours, 8);
  assert.equal(t.oi, 71720.478);
  assert.equal(t.oiUsd, 3423426404.33);
  const fh = C.parseBybitFundingHistory(FXJ('by_funding')).list;
  assert.equal(fh.length, 8);
  assert.ok(fh[0].time < fh[7].time, 'sorted oldest first');
  assert.equal(fh[7].value, -0.00002822); // newest
  const oi = C.parseBybitOiHist(FXJ('by_oi')).list;
  assert.equal(oi.length, 26);
  assert.equal(oi[25].value, 71306.10099999);
  const ls = C.parseBybitLs(FXJ('by_ls'));
  assert.equal(ls.long, 0.6649);
  assert.equal(ls.short, 0.3351);
  assert.ok(Math.abs(ls.ratio - 0.6649 / 0.3351) < 1e-9);
  assert.match(C.parseBybitTicker({ retCode: 10001, retMsg: 'bad' }).error, /Bybit/);
  assert.match(C.parseBybitTicker({ retCode: 0, result: { list: [] } }).error, /Bybit/);
});

test('C2 derivatives parsers: OKX real responses', () => {
  const f = C.parseOkxFunding(FXJ('ok_funding'));
  assert.ok(Math.abs(f.rate - 0.000000238959331) < 1e-15);
  assert.equal(f.nextFundingMs, 1796918400000);
  assert.equal(f.intervalHours, 8);
  const fh = C.parseOkxFundingHistory(FXJ('ok_fundhist')).list;
  assert.equal(fh.length, 8);
  assert.ok(fh[0].time < fh[7].time);
  assert.ok(Math.abs(fh[7].value - 0.0000062766479486) < 1e-15); // newest
  const oi = C.parseOkxOi(FXJ('ok_oi'));
  assert.equal(oi.oi, 30723.6515000001062);
  assert.ok(Math.abs(oi.oiUsd - 1467057431.49015507) < 1);
  const oh = C.parseOkxOiHist(FXJ('ok_oihist')).list;
  assert.equal(oh.length, 26);
  assert.equal(oh[25].time, 1796914800);
  assert.equal(oh[25].value, 2207119872.9756);
  const ls = C.parseOkxLs(FXJ('ok_ls'));
  assert.equal(ls.ratio, 1.91);
  assert.ok(Math.abs(ls.long - 1.91 / 2.91) < 1e-9);
  assert.ok(Math.abs(ls.long + ls.short - 1) < 1e-12);
  assert.match(C.parseOkxFunding({ code: '51001', msg: 'x' }).error, /OKX/);
});

test('C2 oiChange: hand-computed values on real hourly OI series', () => {
  // Binance: units 26 points; hand: (last/ref - 1)*100
  const bn = C.parseBinanceOiHist(FXJ('bn_oihist'));
  assert.equal(C.oiChange(bn, 1), 0.34);
  assert.equal(C.oiChange(bn, 4), 0.58);
  assert.equal(C.oiChange(bn, 24), -1.07);
  const by = C.parseBybitOiHist(FXJ('by_oi')).list;
  assert.equal(C.oiChange(by, 1), -0.37);
  assert.equal(C.oiChange(by, 4), -1.29);
  assert.equal(C.oiChange(by, 24), 0.56);
  const ok = C.parseOkxOiHist(FXJ('ok_oihist')).list;
  assert.equal(C.oiChange(ok, 1), -0.02);
  assert.equal(C.oiChange(ok, 4), -0.45);
  assert.equal(C.oiChange(ok, 24), -7.43);
});

test('C2 oiChange edge cases: too short, gaps, zero base', () => {
  assert.equal(C.oiChange([], 1), null);
  assert.equal(C.oiChange([{ time: 0, value: 1 }], 1), null);
  assert.equal(C.oiChange(null, 1), null);
  const T = 3600;
  const ok = [{ time: 0, value: 100 }, { time: T, value: 110 }, { time: 2 * T, value: 121 }];
  assert.equal(C.oiChange(ok, 1), 10);
  assert.equal(C.oiChange(ok, 2), 21);
  assert.equal(C.oiChange(ok, 4), null, 'no point 4h earlier');
  // gap: the point 1h earlier is missing (nearest is 2h away) -> null
  const gap = [{ time: 0, value: 100 }, { time: 2 * T, value: 121 }];
  assert.equal(C.oiChange(gap, 1), null);
  assert.equal(C.oiChange(gap, 2), 21);
  // zero base
  assert.equal(C.oiChange([{ time: 0, value: 0 }, { time: T, value: 5 }], 1), null);
});

test('C2 barStats hand-computed + edge cases', () => {
  const bars = [
    { time: 100, open: 10, high: 12, low: 9, close: 11, volume: 100 },
    { time: 200, open: 11, high: 15, low: 10, close: 14, volume: 200 },
    { time: 300, open: 14, high: 14, low: 8, close: 12, volume: 300 },
  ];
  const s = C.barStats(bars);
  assert.equal(s.count, 3);
  assert.equal(s.from, 100);
  assert.equal(s.to, 300);
  assert.equal(s.open, 10);
  assert.equal(s.close, 12);
  assert.equal(s.changePct, 20); // (12-10)/10
  assert.equal(s.high, 15);
  assert.equal(s.low, 8);
  assert.equal(s.rangePct, 87.5); // (15-8)/8
  assert.equal(s.avgVolume, 200);
  assert.equal(C.barStats([]), null);
  assert.equal(C.barStats(null), null);
  const flat = C.barStats([{ time: 1, open: 5, high: 5, low: 5, close: 5, volume: 0 }]);
  assert.equal(flat.changePct, 0);
  assert.equal(flat.rangePct, 0);
});

test('C2 interpretCrowding table', () => {
  const t = (inp) => C.interpretCrowding(inp);
  assert.equal(t({ fundingPct: 0.05, oiChange24h: 5 }).crowding, 'long');
  assert.equal(t({ fundingPct: 0.05, oiChange24h: 5 }).fundingLevel, 'high');
  assert.match(t({ fundingPct: 0.05, oiChange24h: 5 }).label, /多方擁擠/);
  assert.equal(t({ fundingPct: 0.1, oiChange24h: -5 }).crowding, 'long_mild');
  assert.equal(t({ fundingPct: 0.1, oiChange24h: -5 }).fundingLevel, 'extreme_high');
  assert.match(t({ fundingPct: 0.1, oiChange24h: -5 }).label, /槓桿正在下降/);
  assert.equal(t({ fundingPct: -0.03, oiChange24h: 4 }).crowding, 'short');
  assert.match(t({ fundingPct: -0.03, oiChange24h: 4 }).label, /空方擁擠/);
  assert.equal(t({ fundingPct: -0.06 }).fundingLevel, 'extreme_low');
  assert.equal(t({ fundingPct: -0.06 }).crowding, 'short_mild');
  assert.equal(t({ fundingPct: 0.01, oiChange24h: 0.5 }).crowding, 'neutral');
  assert.equal(t({ fundingPct: 0.01, oiChange24h: 0.5 }).oiTrend, 'flat');
  // interval normalisation: 0.015 % per 4 h == 0.03 % per 8 h -> high
  assert.equal(t({ fundingPct: 0.015, intervalHours: 4 }).fundingLevel, 'high');
  assert.equal(t({ fundingPct: 0.015, intervalHours: 8 }).fundingLevel, 'neutral');
  // account ratio
  assert.equal(t({ fundingPct: 0.01, oiChange24h: 4, longShortRatio: 2.5 }).crowding, 'long_mild');
  assert.equal(t({ fundingPct: 0.01, oiChange24h: 4, longShortRatio: 0.6 }).crowding, 'short_mild');
  assert.equal(t({ fundingPct: 0.01, oiChange24h: 0, longShortRatio: 2.5 }).crowding, 'neutral');
  // 4h trend used when 24h is flat
  assert.equal(t({ fundingPct: 0.04, oiChange4h: 2, oiChange24h: 1 }).crowding, 'long');
  // taker signals
  assert.ok(t({ takerRatio: 1.2 }).signals.some((s) => /買盤/.test(s)));
  assert.ok(t({ takerRatio: 0.8 }).signals.some((s) => /賣盤/.test(s)));
  // no input
  const e = t({});
  assert.equal(e.crowding, 'neutral');
  assert.equal(e.fundingLevel, 'unknown');
  assert.equal(e.oiTrend, 'unknown');
  assert.deepEqual(e.signals, []);
});

// ---------------------------------------------------------------------------
// C2 — full tool runs on fixtures
// ---------------------------------------------------------------------------

test('C2 crypto_derivatives Binance (fixtures, hand-checked numbers)', async () => {
  const ctx = mkCtx(ROUTES);
  const r = await C.runTool('crypto_derivatives', { symbol: 'BINANCE:BTCUSDT.P' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.exchange, 'binance');
  assert.equal(r.instrument, 'BTCUSDT');
  assert.equal(r.markPrice, 47765.61);
  assert.equal(r.funding.ratePct, -0.00206); // -0.00002058 * 100, 5 decimals
  assert.equal(r.funding.intervalHours, 8);
  assert.equal(r.funding.annualizedPct, -2.3); // -0.00002058*3*365*100 = -2.2535
  assert.equal(r.funding.nextFundingTime, '2026-12-10T16:00:00Z');
  assert.equal(r.funding.nextFundingInMin, 37); // (1796918400 - 1796916200) / 60 = 36.7
  assert.equal(r.funding.historyPct.length, 8);
  assert.deepEqual(r.funding.historyPct.slice(0, 3), [-0.00042, 0.00255, -0.0042]);
  assert.equal(r.openInterest.now, 110595.2);
  assert.equal(r.openInterest.unit, 'BTC');
  assert.equal(r.openInterest.usd, 5297000000);
  assert.equal(r.openInterest.change1hPct, 0.34);
  assert.equal(r.openInterest.change4hPct, 0.58);
  assert.equal(r.openInterest.change24hPct, -1.07);
  assert.equal(r.longShort.longPct, 66.2);
  assert.equal(r.longShort.shortPct, 33.8);
  assert.equal(r.longShort.ratio, 1.957);
  assert.equal(r.taker.buySellRatio, 0.926);
  assert.equal(r.crowding.level, 'neutral');
  assert.match(r.summary, /binance BTCUSDT/);
  assert.match(r.summary, /資金費率/);
  assert.ok(JSON.stringify(r).length < 3000);
  // all six endpoints were requested, only on fapi.binance.com
  assert.equal(ctx.calls.length, 6);
  assert.ok(ctx.calls.every((c) => c.url.startsWith('https://fapi.binance.com/')));
  assert.ok(ctx.calls.some((c) => c.url.includes('openInterestHist?symbol=BTCUSDT&period=1h&limit=25')));
});

test('C2 crypto_derivatives Bybit (fixtures)', async () => {
  const ctx = mkCtx(ROUTES);
  const r = await C.runTool('crypto_derivatives', { symbol: 'BYBIT:BTCUSDT.P' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.exchange, 'bybit');
  assert.equal(r.instrument, 'BTCUSDT');
  assert.equal(r.markPrice, 47732.9);
  assert.ok(Math.abs(r.funding.ratePct - -0.000795) < 1e-5);
  assert.equal(r.funding.intervalHours, 8);
  assert.equal(r.funding.nextFundingInMin, 37);
  assert.equal(r.openInterest.now, 71720.48);
  assert.equal(r.openInterest.change1hPct, -0.37);
  assert.equal(r.openInterest.change4hPct, -1.29);
  assert.equal(r.openInterest.change24hPct, 0.56);
  assert.equal(r.longShort.ratio, 1.984); // 0.6649/0.3351 = 1.9842
  assert.equal(r.taker, undefined);
  assert.ok(r.warnings.some((w) => /主動買賣比/.test(w)));
  assert.ok(JSON.stringify(r).length < 3000);
  assert.ok(ctx.calls.every((c) => c.url.startsWith('https://api.bybit.com/v5/market/')));
  assert.ok(ctx.calls.every((c) => c.url.includes('category=linear')));
});

test('C2 crypto_derivatives OKX (fixtures)', async () => {
  const ctx = mkCtx(ROUTES);
  const r = await C.runTool('crypto_derivatives', { symbol: 'OKX:BTCUSDT.P' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.exchange, 'okx');
  assert.equal(r.instrument, 'BTC-USDT-SWAP');
  assert.equal(r.funding.ratePct, 0.00002); // 0.000000239 * 100 -> 0.0000239 -> 5 decimals
  assert.equal(r.funding.nextFundingTime, '2026-12-10T16:00:00Z');
  assert.equal(r.openInterest.now, 30723.65);
  assert.equal(r.openInterest.usd, 1467000000);
  assert.equal(r.openInterest.change24hPct, -7.43);
  assert.match(r.openInterest.changeBasis, /USD/);
  assert.equal(r.longShort.ratio, 1.91);
  assert.equal(r.longShort.longPct, 65.6); // 1.91/2.91
  assert.ok(r.warnings.some((w) => /幣種整體/.test(w)));
  assert.equal(r.crowding.signals.some((s) => /去槓桿/.test(s)), true);
  assert.ok(JSON.stringify(r).length < 3000);
  assert.ok(ctx.calls.every((c) => c.url.startsWith('https://www.okx.com/api/v5/')));
  assert.ok(ctx.calls.some((c) => c.url.includes('instId=BTC-USDT-SWAP')));
  assert.ok(ctx.calls.some((c) => c.url.includes('ccy=BTC&period=1H')));
});

test('C2 crypto_derivatives: spot symbol maps to perp with warning; exchange arg overrides', async () => {
  const ctx = mkCtx(ROUTES);
  const r = await C.runTool('crypto_derivatives', { symbol: 'BINANCE:BTCUSDT', exchange: 'okx' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.exchange, 'okx');
  assert.ok(r.warnings.some((w) => /現貨符號已對應到永續合約 BTC-USDT-SWAP/.test(w)));
});

test('C2 crypto_derivatives: uses current chart symbol when symbol omitted', async () => {
  const ctx = mkCtx(ROUTES, { getSymbolInfo: async () => ({ symbol: 'BYBIT:BTCUSDT.P', resolution: '60' }) });
  const r = await C.runTool('crypto_derivatives', {}, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.exchange, 'bybit');
});

test('C2 crypto_derivatives: crowding summary on a synthetic long-crowded market', () => {
  const T = 3600;
  const series = [];
  for (let i = 0; i < 25; i++) series.push({ time: 1000000 + i * T, value: 1000 + i * 10 }); // OI steadily up
  const parsed = C.parseTvSymbol('BINANCE:BTCUSDT.P');
  const core = {
    markPrice: 50000,
    funding: { rate: 0.0006, intervalHours: 8, nextFundingMs: (1000000 + 24 * T + 600) * 1000, history: [] },
    oi: { now: 1240, usd: 62000000, unit: 'BTC', series, seriesBasis: 'units' },
    ls: { long: 0.7, short: 0.3, ratio: 2.333 },
    taker: { ratio: 1.2 },
  };
  const r = C.buildDerivativesResult(parsed, 'binance', 'BTCUSDT', core, 1000000 + 24 * T);
  assert.equal(r.funding.ratePct, 0.06);
  assert.equal(r.funding.annualizedPct, 65.7); // 0.0006*3*365*100
  assert.equal(r.funding.nextFundingInMin, 10);
  assert.equal(r.openInterest.change24hPct, 24); // 1240/1000
  assert.equal(r.openInterest.change1hPct, 0.81); // 1240/1230
  assert.equal(r.crowding.level, 'long');
  assert.match(r.summary, /多方擁擠/);
  assert.match(r.summary, /OI 24h \+24%/);
});

test('C2 crypto_derivatives: partial failures degrade to warnings; total failure is a clean error', async () => {
  const noLs = ROUTES.map(([k, v]) => (k.includes('LongShort') ? [k, () => res('oops', 500)] : [k, v]));
  const ctx1 = mkCtx(noLs);
  const r1 = await C.runTool('crypto_derivatives', { symbol: 'BINANCE:BTCUSDT.P' }, ctx1);
  assert.equal(r1.ok, true);
  assert.equal(r1.longShort, undefined);
  assert.ok(r1.warnings.some((w) => /多空帳戶比取得失敗/.test(w)));

  C.clearCache();
  const ctx2 = mkCtx([], {});
  const r2 = await C.runTool('crypto_derivatives', { symbol: 'BINANCE:BTCUSDT.P' }, ctx2);
  assert.equal(r2.ok, false);
  assert.match(r2.error, /無法取得 binance BTCUSDT/);

  const r3 = await C.runTool('crypto_derivatives', { symbol: 'NASDAQ:AAPL' }, mkCtx(ROUTES));
  assert.equal(r3.ok, false);
  assert.match(r3.error, /加密貨幣/);
});

test('C2 crypto_klines on fixtures (3 exchanges), URL building', async () => {
  const rows = FXJ('bn_klines');
  const closes = rows.map((r) => Number(r[4]));
  const highs = rows.map((r) => Number(r[2]));
  const ctx = mkCtx(ROUTES);
  const r = await C.runTool('crypto_klines', { symbol: 'BINANCE:BTCUSDT.P', interval: '1h', limit: 6, bars: 3 }, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.market, 'perp');
  assert.equal(r.interval, '1h');
  assert.equal(r.count, 6);
  assert.equal(r.stats.close, closes[5]);
  assert.equal(r.stats.high, Math.max(...highs));
  assert.equal(r.stats.changePct, 0.01); // (47765.9-47762.4)/47762.4
  assert.deepEqual(r.fields, ['time', 'open', 'high', 'low', 'close', 'volume']);
  assert.equal(r.bars.length, 3);
  assert.deepEqual(r.bars[2], [1796914800, 47861.9, 48025, 47325, 47765.9, 17243]);
  assert.equal(r.lastBarOpen, true); // now (…916200) < bar start (…914800) + 3600
  assert.equal(ctx.calls[0].url, 'https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1h&limit=6');

  const ctxB = mkCtx(ROUTES);
  const b = await C.runTool('crypto_klines', { symbol: 'BYBIT:BTCUSDT.P', interval: '1d', limit: 6 }, ctxB);
  assert.equal(b.ok, true);
  assert.equal(b.bars[b.bars.length - 1][4], 47719.7);
  assert.equal(ctxB.calls[0].url, 'https://api.bybit.com/v5/market/kline?category=linear&symbol=BTCUSDT&interval=D&limit=6');

  const ctxO = mkCtx(ROUTES);
  const o = await C.runTool('crypto_klines', { symbol: 'OKX:BTCUSDT.P', interval: '4h', limit: 6 }, ctxO);
  assert.equal(o.ok, true);
  assert.equal(o.market, 'perp');
  assert.equal(ctxO.calls[0].url, 'https://www.okx.com/api/v5/market/candles?instId=BTC-USDT-SWAP&bar=4H&limit=6');

  // spot symbols use the spot endpoints
  const s1 = mkCtx([['api.binance.com/api/v3/klines', 'bn_klines']]);
  const rs = await C.runTool('crypto_klines', { symbol: 'BINANCE:BTCUSDT', interval: '15' }, s1);
  assert.equal(rs.ok, true);
  assert.equal(rs.market, 'spot');
  assert.equal(s1.calls[0].url, 'https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=15m&limit=100');
  const s2 = mkCtx(ROUTES);
  await C.runTool('crypto_klines', { symbol: 'BYBIT:ETHUSDT', interval: '1h' }, s2);
  assert.ok(s2.calls[0].url.includes('category=spot&symbol=ETHUSDT&interval=60'));
  const s3 = mkCtx(ROUTES);
  await C.runTool('crypto_klines', { symbol: 'OKX:ETHUSDT', interval: '1h' }, s3);
  assert.ok(s3.calls[0].url.includes('instId=ETH-USDT&bar=1H'));
  // market arg forces perp for a spot-looking symbol
  const s4 = mkCtx(ROUTES);
  await C.runTool('crypto_klines', { symbol: 'BINANCE:BTCUSDT', interval: '1h', market: 'perp' }, s4);
  assert.ok(s4.calls[0].url.startsWith('https://fapi.binance.com/fapi/v1/klines'));
});

test('C2 crypto_klines argument validation and limits', async () => {
  const ctx = mkCtx(ROUTES);
  const bad = await C.runTool('crypto_klines', { symbol: 'BINANCE:BTCUSDT.P', interval: '7m' }, ctx);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /不支援的週期/);
  const noInt = await C.runTool('crypto_klines', { symbol: 'BINANCE:BTCUSDT.P' }, ctx);
  assert.equal(noInt.ok, false);
  const by8 = await C.runTool('crypto_klines', { symbol: 'BYBIT:BTCUSDT.P', interval: '8h' }, ctx);
  assert.equal(by8.ok, false);
  assert.match(by8.error, /bybit 不提供 8h/);
  const okx8 = await C.runTool('crypto_klines', { symbol: 'OKX:BTCUSDT.P', interval: '8h' }, ctx);
  assert.equal(okx8.ok, false);
  assert.equal(ctx.calls.length, 0, 'invalid requests must not hit the network');
  const stock = await C.runTool('crypto_klines', { symbol: 'TWSE:2330', interval: '1h' }, ctx);
  assert.equal(stock.ok, false);
  assert.match(stock.error, /加密貨幣/);

  const big = mkCtx(ROUTES);
  const r = await C.runTool('crypto_klines', { symbol: 'BINANCE:BTCUSDT.P', interval: '1h', limit: 5000 }, big);
  assert.equal(r.ok, true);
  assert.ok(big.calls[0].url.endsWith('limit=1000'));
  assert.ok(r.warnings.some((w) => /1000/.test(w)));
  const okx = mkCtx(ROUTES);
  const ro = await C.runTool('crypto_klines', { symbol: 'OKX:BTCUSDT.P', interval: '1h', limit: 1000 }, okx);
  assert.ok(okx.calls[0].url.endsWith('limit=300'));
  assert.ok(ro.warnings.some((w) => /300/.test(w)));
  const neg = mkCtx(ROUTES);
  await C.runTool('crypto_klines', { symbol: 'BINANCE:BTCUSDT.P', interval: '1h', limit: -3 }, neg);
  assert.ok(neg.calls[0].url.endsWith('limit=100'));
});

test('C2 crypto_klines: empty result and exchange errors are clean', async () => {
  const empty = mkCtx([['/fapi/v1/klines', () => res([])]]);
  const e1 = await C.runTool('crypto_klines', { symbol: 'BINANCE:XXXUSDT.P', interval: '1h' }, empty);
  assert.equal(e1.ok, false);
  assert.match(e1.error, /找不到 XXXUSDT/);
  const invalid = mkCtx([['/fapi/v1/klines', () => res({ code: -1121, msg: 'Invalid symbol.' }, 400)]]);
  const e2 = await C.runTool('crypto_klines', { symbol: 'BINANCE:XXXUSDT.P', interval: '1h' }, invalid);
  assert.equal(e2.ok, false);
  assert.match(e2.error, /找不到 XXXUSDT/); // a 400 on klines is reported as an unknown pair
  const okxErr = mkCtx([['/market/candles', () => res({ code: '51001', msg: "Instrument ID doesn't exist", data: [] })]]);
  const e3 = await C.runTool('crypto_klines', { symbol: 'OKX:XXXUSDT.P', interval: '1h' }, okxErr);
  assert.equal(e3.ok, false);
  assert.match(e3.error, /OKX 回報錯誤/);
});

test('C2 crypto_klines output stays < 3000 chars even for 1000 bars / 100 listed', async () => {
  const rows = [];
  for (let i = 0; i < 1000; i++) {
    const t = 1700000000000 + i * 3600000;
    rows.push([t, '43210.12', '43310.55', '43110.01', '43250.77', '1234.5678', t + 3599999, '0', 1, '0', '0', '0']);
  }
  const ctx = mkCtx([['/fapi/v1/klines', () => res(rows)]]);
  const r = await C.runTool('crypto_klines', { symbol: 'BINANCE:BTCUSDT.P', interval: '1h', limit: 1000, bars: 100 }, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.count, 1000);
  assert.equal(r.stats.count, 1000, 'stats use all bars even when the listing is trimmed');
  assert.ok(r.bars.length < 100 && r.bars.length >= 5);
  assert.equal(r.barsTrimmed, true);
  assert.ok(JSON.stringify(r).length < 3000, String(JSON.stringify(r).length));
  assert.equal(r.lastBarOpen, false); // now is far after the last synthetic bar
  const dflt = await C.runTool('crypto_klines', { symbol: 'BINANCE:BTCUSDT.P', interval: '1h', limit: 1000 }, mkCtx([['/fapi/v1/klines', () => res(rows)]]));
  assert.equal(dflt.bars.length, 30);
  assert.ok(JSON.stringify(dflt).length < 3000);
});

test('C2 fetchKlines returns full page-shaped bars for other modules', async () => {
  const r = await C.fetchKlines(mkCtx(ROUTES), { symbol: 'OKX:BTCUSDT.P', interval: '1h', limit: 6 });
  assert.equal(r.ok, true);
  assert.equal(r.bars.length, 6);
  assert.deepEqual(Object.keys(r.bars[0]), ['time', 'open', 'high', 'low', 'close', 'volume']);
  assert.deepEqual(r.meta, { exchange: 'okx', instrument: 'BTC-USDT-SWAP', market: 'perp', interval: '1h', warnings: [] });
  const bad = await C.fetchKlines(mkCtx(ROUTES), { symbol: 'FX:EURUSD', interval: '1h' });
  assert.equal(bad.ok, false);
  const none = await C.fetchKlines(undefined, { symbol: 'BINANCE:BTCUSDT', interval: '1h' });
  assert.equal(none.ok, false);
  assert.match(none.error, /ctx\.fetch/);
});

// ---------------------------------------------------------------------------
// C3 — network behaviour with a mocked fetch
// ---------------------------------------------------------------------------

test('C3 fetchJson: success, signal passed, 60 s cache and expiry', async () => {
  let t = NOW_MS;
  let n = 0;
  const ctx = { now: () => t, fetch: async (u, init) => { n++; assert.ok(init.signal && typeof init.signal.aborted === 'boolean'); return res({ v: n }); } };
  const a = await C.fetchJson(ctx, 'https://x.test/a');
  assert.deepEqual(a, { ok: true, data: { v: 1 } });
  t += 59_000;
  const b = await C.fetchJson(ctx, 'https://x.test/a');
  assert.equal(b.cached, true);
  assert.deepEqual(b.data, { v: 1 });
  assert.equal(n, 1);
  t += 2_000; // 61 s after the first fetch
  const c = await C.fetchJson(ctx, 'https://x.test/a');
  assert.deepEqual(c.data, { v: 2 });
  assert.equal(n, 2);
  // different URL is a different cache key
  await C.fetchJson(ctx, 'https://x.test/b');
  assert.equal(n, 3);
  // custom ttl
  const d = await C.fetchJson(ctx, 'https://x.test/b', { ttlMs: 0 });
  assert.equal(d.cached, undefined);
  assert.equal(n, 4);
});

test('C3 fetchJson: 429 then 200 retries once', async () => {
  let n = 0;
  const ctx = { retryDelayMs: 1, fetch: async () => (++n === 1 ? res('slow down', 429) : res({ ok: 1 })) };
  const r = await C.fetchJson(ctx, 'https://x.test/r');
  assert.equal(r.ok, true);
  assert.equal(n, 2);
});

test('C3 fetchJson: 429 twice -> rate_limit error, exactly one retry', async () => {
  let n = 0;
  const ctx = { retryDelayMs: 1, fetch: async () => { n++; return res('slow down', 429); } };
  const r = await C.fetchJson(ctx, 'https://api.example.test/r');
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'rate_limit');
  assert.equal(r.status, 429);
  assert.match(r.error, /429/);
  assert.match(r.error, /api\.example\.test/);
  assert.equal(n, 2);
});

test('C3 fetchJson: 5xx retried once; 4xx and 418 not retried', async () => {
  let n = 0;
  const flaky = { retryDelayMs: 1, fetch: async () => (++n === 1 ? res('', 503) : res([1, 2])) };
  assert.deepEqual((await C.fetchJson(flaky, 'https://x.test/5xx')).data, [1, 2]);
  assert.equal(n, 2);

  n = 0;
  const dead = { retryDelayMs: 1, fetch: async () => { n++; return res('boom', 500); } };
  const r = await C.fetchJson(dead, 'https://x.test/dead');
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'http');
  assert.equal(r.status, 500);
  assert.equal(n, 2);

  n = 0;
  const nf = { retryDelayMs: 1, fetch: async () => { n++; return res('nope', 404); } };
  const r404 = await C.fetchJson(nf, 'https://x.test/404');
  assert.equal(r404.kind, 'http');
  assert.equal(r404.status, 404);
  assert.equal(n, 1);

  n = 0;
  const ban = { retryDelayMs: 1, fetch: async () => { n++; return res({ code: -1003 }, 418); } };
  const r418 = await C.fetchJson(ban, 'https://x.test/418');
  assert.equal(r418.kind, 'rate_limit');
  assert.equal(n, 1);
});

test('C3 fetchJson: bad JSON (HTML "Request Denied", empty, truncated)', async () => {
  for (const body of ['<html><body>Request Denied</body></html>', '', '{"a":', 'null garbage']) {
    C.clearCache();
    const ctx = { fetch: async () => res(body) };
    const r = await C.fetchJson(ctx, 'https://x.test/bad');
    assert.equal(r.ok, false, JSON.stringify(body));
    assert.equal(r.kind, 'bad_json');
    assert.match(r.error, /JSON/);
  }
});

test('C3 fetchJson: timeout (fetch honours the abort signal)', async () => {
  let aborted = false;
  const ctx = {
    timeoutMs: 30,
    fetch: (u, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => { aborted = true; const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
    }),
  };
  const t0 = Date.now();
  const r = await C.fetchJson(ctx, 'https://slow.test/x');
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'timeout');
  assert.match(r.error, /逾時/);
  assert.equal(aborted, true);
  assert.ok(Date.now() - t0 < 1500);
});

test('C3 fetchJson: timeout even if fetch ignores the signal; no retry on timeout', async () => {
  let n = 0;
  const ctx = { timeoutMs: 20, retryDelayMs: 1, fetch: () => { n++; return new Promise(() => {}); } };
  const r = await C.fetchJson(ctx, 'https://hang.test/x');
  assert.equal(r.kind, 'timeout');
  assert.equal(n, 1);
});

test('C3 fetchJson: body read that hangs also times out', async () => {
  const ctx = { timeoutMs: 20, fetch: async () => ({ status: 200, ok: true, text: () => new Promise(() => {}) }) };
  const r = await C.fetchJson(ctx, 'https://hang.test/body');
  assert.equal(r.kind, 'timeout');
});

test('C3 fetchJson: network error, missing ctx.fetch, failures are not cached', async () => {
  let n = 0;
  const ctx = { retryDelayMs: 1, fetch: async () => { n++; if (n < 3) throw new TypeError('Failed to fetch'); return res({ fine: true }); } };
  const r1 = await C.fetchJson(ctx, 'https://x.test/net');
  assert.equal(r1.ok, false);
  assert.equal(r1.kind, 'network');
  assert.match(r1.error, /Failed to fetch/);
  assert.equal(n, 1, 'network errors are not retried');
  const r2 = await C.fetchJson(ctx, 'https://x.test/net');
  assert.equal(n, 2);
  assert.equal(r2.ok, false);
  const r3 = await C.fetchJson(ctx, 'https://x.test/net');
  assert.equal(r3.ok, true, 'a failure must not poison the cache');

  for (const bad of [undefined, null, {}, { fetch: 'nope' }]) {
    const r = await C.fetchJson(bad, 'https://x.test/y');
    assert.equal(r.ok, false);
    assert.equal(r.kind, 'config');
    assert.match(r.error, /ctx\.fetch/);
  }
});

test('C3 fetchJson: staleOnError serves the expired cache entry', async () => {
  let t = NOW_MS;
  let fail = false;
  const ctx = { now: () => t, retryDelayMs: 1, fetch: async () => { if (fail) throw new Error('offline'); return res({ v: 1 }); } };
  await C.fetchJson(ctx, 'https://x.test/stale');
  t += 10 * 60_000;
  fail = true;
  const s = await C.fetchJson(ctx, 'https://x.test/stale', { staleOnError: true });
  assert.equal(s.ok, true);
  assert.equal(s.stale, true);
  assert.equal(s.staleAgeMs, 600000);
  assert.deepEqual(s.data, { v: 1 });
  const n = await C.fetchJson(ctx, 'https://x.test/stale');
  assert.equal(n.ok, false);
});

test('C3 runTool never throws and never uses global fetch', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('global fetch must not be used'); };
  try {
    const throwing = { fetch: () => { throw new Error('sync boom'); }, retryDelayMs: 1 };
    const cases = [
      ['crypto_derivatives', { symbol: 'BINANCE:BTCUSDT.P' }, throwing],
      ['crypto_klines', { symbol: 'BINANCE:BTCUSDT.P', interval: '1h' }, throwing],
      ['crypto_derivatives', null, undefined],
      ['crypto_klines', 'junk', null],
      ['crypto_derivatives', {}, { getSymbolInfo: async () => { throw new Error('no chart'); } }],
      ['crypto_klines', { interval: '1h' }, { getSymbolInfo: async () => ({ symbol: undefined }) }],
      ['nope', {}, {}],
    ];
    for (const [name, args, ctx] of cases) {
      const r = await C.runTool(name, args, ctx);
      assert.equal(typeof r, 'object');
      assert.equal(r.ok, false, `${name} ${JSON.stringify(args)}`);
      assert.match(r.error, /[一-鿿]/, 'error text is zh-TW');
    }
    // and a successful run does not touch global fetch either
    const ok = await C.runTool('crypto_klines', { symbol: 'BINANCE:BTCUSDT.P', interval: '1h' }, mkCtx(ROUTES));
    assert.equal(ok.ok, true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('C3 crypto_derivatives: timeout on every endpoint -> clean error mentioning the cause', async () => {
  const ctx = { timeoutMs: 15, retryDelayMs: 1, fetch: () => new Promise(() => {}) };
  const r = await C.runTool('crypto_derivatives', { symbol: 'BINANCE:BTCUSDT.P' }, ctx);
  assert.equal(r.ok, false);
  assert.match(r.error, /逾時/);
});

test('C3 crypto_derivatives: bad JSON / 429 on every endpoint -> clean errors', async () => {
  const html = mkCtx([['', () => res('<html>Request Denied</html>')]]);
  const r1 = await C.runTool('crypto_derivatives', { symbol: 'BYBIT:BTCUSDT.P' }, html);
  assert.equal(r1.ok, false);
  assert.match(r1.error, /JSON/);
  const lim = mkCtx([['', () => res('', 429)]]);
  const r2 = await C.runTool('crypto_derivatives', { symbol: 'OKX:BTCUSDT.P' }, lim);
  assert.equal(r2.ok, false);
  assert.match(r2.error, /429/);
});

test('C3 cache: a second tool call within 60 s does not refetch', async () => {
  const ctx = mkCtx(ROUTES);
  await C.runTool('crypto_derivatives', { symbol: 'BINANCE:BTCUSDT.P' }, ctx);
  const n1 = ctx.calls.length;
  await C.runTool('crypto_derivatives', { symbol: 'BINANCE:BTCUSDT.P' }, ctx);
  assert.equal(ctx.calls.length, n1);
  C.clearCache();
  await C.runTool('crypto_derivatives', { symbol: 'BINANCE:BTCUSDT.P' }, ctx);
  assert.equal(ctx.calls.length, n1 * 2);
});

// ---------------------------------------------------------------------------
// C4 — contract
// ---------------------------------------------------------------------------

test('C4 TOOL_DEFS contract', () => {
  assert.ok(Array.isArray(C.TOOL_DEFS));
  assert.deepEqual(C.TOOL_DEFS.map((d) => d.name), ['crypto_derivatives', 'crypto_klines']);
  const allowed = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
  for (const d of C.TOOL_DEFS) {
    assert.equal(typeof d.name, 'string');
    assert.match(d.name, /^[a-z][a-z0-9_]*$/);
    assert.match(d.description, /[一-鿿]/, 'description is Traditional Chinese');
    assert.ok(d.description.length > 20 && d.description.length < 400);
    assert.equal(d.parameters.type, 'object');
    assert.equal(typeof d.parameters.properties, 'object');
    assert.ok(Array.isArray(d.parameters.required));
    for (const r of d.parameters.required) assert.ok(r in d.parameters.properties, `${d.name}.${r} required but undefined`);
    for (const [k, p] of Object.entries(d.parameters.properties)) {
      assert.ok(allowed.has(p.type), `${d.name}.${k} type ${p.type}`);
      if (p.type === 'array') assert.ok(allowed.has(p.items?.type));
    }
    const s = JSON.stringify(d);
    assert.ok(!/\$ref|oneOf|anyOf|allOf/.test(s), 'no $ref/oneOf');
  }
  assert.deepEqual(C.TOOL_DEFS[1].parameters.required, ['interval']);
});

test('C4 module surface and result contract (summary, compact, plain JSON)', async () => {
  for (const fn of ['runTool', 'fetchKlines', 'fetchJson', 'parseTvSymbol', 'instrumentFor', 'normalizeInterval', 'interpretCrowding', 'oiChange', 'barStats']) {
    assert.equal(typeof C[fn], 'function', fn);
  }
  assert.equal(C.runTool.constructor.name, 'AsyncFunction');
  const ctx = mkCtx(ROUTES);
  for (const [name, args] of [
    ['crypto_derivatives', { symbol: 'BINANCE:BTCUSDT.P' }],
    ['crypto_derivatives', { symbol: 'BYBIT:BTCUSDT.P' }],
    ['crypto_derivatives', { symbol: 'OKX:BTCUSDT.P' }],
    ['crypto_klines', { symbol: 'BINANCE:BTCUSDT.P', interval: '4h' }],
  ]) {
    const r = await C.runTool(name, args, ctx);
    assert.equal(r.ok, true);
    assert.match(r.summary, /[一-鿿]/);
    const s = JSON.stringify(r);
    assert.ok(s.length < 3000, `${name} ${s.length}`);
    assert.deepEqual(JSON.parse(s), r, 'plain JSON round-trips');
    if (r.warnings) assert.ok(Array.isArray(r.warnings));
  }
});

test('C4 fitBudget trims history/bars/warnings and leaves small results alone', () => {
  const small = { ok: true, a: 1 };
  assert.equal(C.fitBudget(small), small);
  const big = { ok: true, funding: { historyPct: [1, 2, 3, 4, 5, 6, 7, 8] }, warnings: ['x'.repeat(2000), 'y'.repeat(2000), 'z'] };
  C.fitBudget(big, 500);
  assert.equal(big.funding.historyPct.length, 4);
  assert.ok(big.warnings.length <= 2);
  assert.ok(big.warnings.every((w) => w.length <= 80));
});
