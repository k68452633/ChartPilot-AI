import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  TOOL_DEFS, runTool, clearCache, CACHE_TTL_MS, API_BASE,
  parseNum, normalizeDate, toIso, mapContract, mapInstitution, expiryDate, scanFlatObjects,
  parseInstitutionalFutures, parseInstitutionalOptions, toTxEquivalent, parsePutCall,
  analyzeStrikes, parseLargeTraders, TX_EQUIVALENT,
} from '../../src/lib/analysis/taifex.js';

const fx = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/taifex/${name}`, import.meta.url), 'utf8'));
const fxText = (name) => fs.readFileSync(new URL(`./fixtures/taifex/${name}`, import.meta.url), 'utf8');

// Real responses trimmed (curl 2026-12-10), all dated 20261209; week file = 20261130..20261204.
const PATHS = {
  inst: '/MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate',
  week: '/MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheWeek',
  opt: '/MarketDataOfMajorInstitutionalTradersDetailsOfCallsAndPutsBytheDate',
  pc: '/PutCallRatio',
  daily: '/DailyMarketReportOpt',
  large: '/OpenInterestOfLargeTradersFutures',
};
const FILES = {
  [PATHS.inst]: 'institutional_futures.json',
  [PATHS.week]: 'institutional_futures_week.json',
  [PATHS.opt]: 'institutional_options.json',
  [PATHS.pc]: 'putcall.json',
  [PATHS.daily]: 'daily_market_report_opt.json',
  [PATHS.large]: 'large_traders_futures.json',
};

/** fetch mock: overrides[path] = 'fail' | number (HTTP status) | string (body) | function(url, init) */
function mockCtx(overrides = {}, extra = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    assert.ok(url.startsWith(API_BASE), url);
    const path = url.slice(API_BASE.length);
    calls.push(path);
    const o = overrides[path];
    if (typeof o === 'function') return o(url, init);
    if (o === 'fail') throw new TypeError('fetch failed');
    if (typeof o === 'number') return new Response('boom', { status: o });
    if (typeof o === 'string') return new Response(o, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    return new Response(fxText(FILES[path]), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
  };
  return { ctx: { fetch, ...extra }, calls };
}
const never = () => new Promise(() => {});
const sizeOk = (r) => JSON.stringify(r).length < 3000;

test.beforeEach(() => clearCache());

// ------------------------------------------------------------------ X1: parsers on real data
test('X1 parseNum / dates / names', () => {
  assert.equal(parseNum('-1693'), -1693);
  assert.equal(parseNum('1,234'), 1234);
  assert.equal(parseNum('52.61'), 52.61);
  assert.equal(parseNum('-'), null);
  assert.equal(parseNum(''), null);
  assert.equal(parseNum(undefined), null);
  assert.equal(normalizeDate('2026-12-09'), '20261209');
  assert.equal(normalizeDate('20261209'), '20261209');
  assert.equal(normalizeDate('2026-02-30'), null);
  assert.equal(normalizeDate('hello'), null);
  assert.equal(toIso('20261209'), '2026-12-09');
  assert.equal(mapInstitution('外資及陸資'), 'foreign');
  assert.equal(mapInstitution('投信'), 'trust');
  assert.equal(mapInstitution('自營商'), 'dealer');
  assert.equal(mapInstitution('合計'), null);
});

test('X1 parseInstitutionalFutures on the real fixture (hand-read values)', () => {
  const p = parseInstitutionalFutures(fx('institutional_futures.json'));
  assert.equal(p.date, '20261209');
  assert.deepEqual(Object.keys(p.contracts).sort(), ['MTX', 'TMF', 'TX']); // 股票期貨 row ignored
  assert.deepEqual(p.contracts.TX.foreign, { long: 10842, short: 108305, net: -97463, tradeNet: -368 });
  assert.equal(p.contracts.TX.trust.net, 96888);
  assert.equal(p.contracts.TX.dealer.net, -1693);
  assert.equal(p.contracts.MTX.foreign.net, 4884);
  assert.equal(p.contracts.TMF.foreign.net, 12108);
  assert.equal(p.contracts.TMF.dealer.net, -43629);
  const w = parseInstitutionalFutures(fx('institutional_futures_week.json'));
  assert.equal(w.date, '20261204'); // ToDate of the week row
  assert.equal(w.contracts.TX.foreign.net, -103586);
});

test('X1 parseInstitutionalOptions on the real fixture', () => {
  const p = parseInstitutionalOptions(fx('institutional_options.json'));
  assert.equal(p.date, '20261209');
  assert.equal(p.institutions.foreign.call.net, 13591);
  assert.equal(p.institutions.foreign.put.net, 1437);
  assert.equal(p.institutions.trust.call.net, -28031);
  assert.equal(p.institutions.dealer.put.net, -3621);
  assert.equal(Object.keys(p.institutions).length, 3); // 股票選擇權 row ignored
});

test('X1 parsePutCall sorts newest first and reads the % keys', () => {
  const rows = fx('putcall.json');
  const p = parsePutCall([...rows].reverse());
  assert.equal(p.length, 12);
  assert.equal(p[0].date, '20261209');
  assert.deepEqual([p[0].volRatio, p[0].oiRatio, p[0].putOI, p[0].callOI], [90.92, 52.61, 53894, 102450]);
  assert.deepEqual(p.slice(0, 5).map((r) => r.oiRatio), [52.61, 50.57, 54.86, 57.9, 71.83]);
  for (let i = 1; i < p.length; i++) assert.ok(p[i - 1].date > p[i].date);
});

test('X1 parseLargeTraders: TX only, 999912 = all months, 666666 ignored', () => {
  const lt = parseLargeTraders(fx('large_traders_futures.json'), 'TX');
  assert.equal(lt.date, '20261209');
  assert.equal(lt.nearestMonth.month, '202612');
  const a = lt.allMonths.allTraders;
  assert.deepEqual([a.top5.buy, a.top5.sell, a.top5.net], [93256, 60598, 32658]);
  assert.deepEqual([a.top10.buy, a.top10.sell, a.top10.net], [104698, 88796, 15902]);
  assert.equal(a.oi, 136594);
  assert.equal(a.top5.buyPct, 68.3); // 93256 / 136594
  assert.equal(lt.allMonths.institutions.top10.buy, 102738); // TypeOfTraders 1
  assert.equal(lt.nearestMonth.allTraders.top5.net, 91135 - 56855);
  assert.equal(lt.nearestMonth.allTraders.top10.net, 99988 - 84218);
  assert.equal(parseLargeTraders(fx('large_traders_futures.json'), 'XX'), null);
  assert.equal(parseLargeTraders([], 'TX'), null);
});

test('X1 expiryDate: monthly = 3rd Wednesday, W = Wednesday weeks, F = Friday weeks', () => {
  assert.equal(expiryDate('202612'), '2026-12-16');
  assert.equal(expiryDate('202612W2'), '2026-12-09');
  assert.equal(expiryDate('202612W4'), '2026-12-23');
  assert.equal(expiryDate('202612W5'), '2026-12-30');
  assert.equal(expiryDate('202612F2'), '2026-12-11');
  assert.equal(expiryDate('202612F3'), '2026-12-18');
  assert.equal(expiryDate('202612F5'), null); // December 2026 has only four Fridays
  assert.equal(expiryDate('202701'), '2027-01-20');
  assert.equal(expiryDate('abc'), null);
  assert.equal(expiryDate(undefined), null);
});

test('X1 scanFlatObjects survives chunk splits and braces inside strings', () => {
  const text = '[{"a":"1","b":"x}y"},{"a":"2"},\n{"a":"3"}]';
  for (const size of [1, 3, 7, 1000]) {
    const got = [];
    let tail = '';
    for (let i = 0; i < text.length; i += size) tail = scanFlatObjects(tail + text.slice(i, i + size), (o) => got.push(o));
    assert.deepEqual(got.map((o) => o.a), ['1', '2', '3'], `chunk ${size}`);
    assert.equal(got[0].b, 'x}y');
  }
});

test('X1 analyzeStrikes on the real fixture rows: argmax OI per side, nearest expiries after the data date', async () => {
  const { ctx } = mockCtx();
  const r = await runTool('taifex_options_oi', {}, ctx);
  assert.equal(r.ok, true, r.error);
  // data date 2026-12-09: W2 expires that day (settled) -> nearest 3 = F2 (12-11), monthly 202612 (12-16), F3 (12-18)
  assert.deepEqual(r.expiries.map((e) => e.expiry), ['202612F2', '202612', '202612F3']);
  const f2 = r.expiries[0];
  assert.deepEqual(f2.callWall, [{ strike: 38100, oi: 3601 }, { strike: 37900, oi: 3600 }, { strike: 40600, oi: 3076 }]);
  assert.deepEqual(f2.putFloor, [{ strike: 37000, oi: 1034 }, { strike: 34900, oi: 837 }, { strike: 38500, oi: 735 }]);
  const m = r.expiries[1];
  assert.equal(m.type, 'monthly');
  assert.deepEqual(m.callWall.map((x) => x.strike), [37900, 46000, 38000]);
  assert.deepEqual(m.putFloor.map((x) => x.strike), [25200, 49800, 30000]);
  assert.match(r.summary, /202612 買權最大 OI 在 37900\(壓力\)、賣權最大 OI 在 25200\(支撐\)/);
});

test('X1 analyzeStrikes: ties by lower strike, ignores zero OI, always keeps the nearest monthly', () => {
  const rows = [
    { m: '202612F2', k: 100, cp: 'C', oi: 5 }, { m: '202612F2', k: 90, cp: 'C', oi: 5 }, { m: '202612F2', k: 80, cp: 'C', oi: 0 },
    { m: '202612F2', k: 70, cp: 'P', oi: 9 },
    { m: '202612W4', k: 100, cp: 'C', oi: 1 },
    { m: '202701F1', k: 100, cp: 'C', oi: 1 },
    { m: '202612', k: 110, cp: 'C', oi: 7 }, { m: '202612', k: 60, cp: 'P', oi: 8 },
  ];
  // after 2026-12-09: F2 (12-11) < monthly (12-16) < W4 (12-23) < 202701F1 (2027-01-01 Fri)
  const one = analyzeStrikes(rows, { date: '20261209', expiries: 1 });
  assert.deepEqual(one.map((e) => e.expiry), ['202612F2', '202612']); // monthly appended
  assert.deepEqual(one[0].callWall, [{ strike: 90, oi: 5 }, { strike: 100, oi: 5 }]);
  assert.equal(one[0].totalCallOI, 10);
  assert.equal(one[0].totalPutOI, 9);
  assert.deepEqual(one[1].callWall, [{ strike: 110, oi: 7 }]);
  const three = analyzeStrikes(rows, { date: '20261209', expiries: 3 });
  assert.deepEqual(three.map((e) => e.expiry), ['202612F2', '202612', '202612W4']);
  assert.deepEqual(analyzeStrikes([], {}), []);
});

// ------------------------------------------------------------------ X2: contract mapping & 大台 equivalents
test('X2 contract names map to TX / MTX / TMF', () => {
  assert.equal(mapContract('臺股期貨'), 'TX');
  assert.equal(mapContract('台股期貨'), 'TX'); // 台 = 臺
  assert.equal(mapContract('小型臺指期貨'), 'MTX');
  assert.equal(mapContract('微型臺指期貨'), 'TMF');
  assert.equal(mapContract('電子期貨'), null);
  assert.equal(mapContract(undefined), null);
  assert.deepEqual({ ...TX_EQUIVALENT }, { TX: 1, MTX: 0.25, TMF: 0.05 });
});

test('X2 大台 equivalents, hand-computed from the fixture', () => {
  const { contracts } = parseInstitutionalFutures(fx('institutional_futures.json'));
  // foreign: -97463 + 4884/4 + 12108/20 = -97463 + 1221 + 605.4 = -95636.6
  // trust:    96888 + (-46)/4 + 0       = 96876.5
  // dealer:   -1693 + 782/4 + (-43629)/20 = -1693 + 195.5 - 2181.45 = -3678.95
  // total = -2439.05
  assert.deepEqual(toTxEquivalent(contracts), { foreign: -95637, trust: 96877, dealer: -3679, total: -2439 });
  assert.deepEqual(toTxEquivalent({ TX: { foreign: { net: 10 } }, MTX: { foreign: { net: 8 } }, TMF: { foreign: { net: 40 } } }).foreign, 14);
  assert.equal(toTxEquivalent({}).foreign, 0);
});

test('X2 taifex_institutional result: equivalents, week change, options, summary', async () => {
  const { ctx, calls } = mockCtx();
  const r = await runTool('taifex_institutional', {}, ctx);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.date, '2026-12-09');
  assert.deepEqual(r.txEquivalentNet, { foreign: -95637, trust: 96877, dealer: -3679, total: -2439 });
  assert.equal(r.futures.TX.foreign.net, -97463);
  assert.equal(r.futures.MTX.name, '小型臺指期貨');
  // week-end equivalents: foreign -103586+4935/4+12596/20 = -101722.45 ; now -95636.6 -> +6085.85 -> 6086
  //                      trust 101523-28/4 = 101516 ; now 96876.5 -> -4639.5 -> -4639
  //                      dealer -1966-769/4-40390/20 = -4177.75 ; now -3678.95 -> +498.8 -> 499
  assert.deepEqual(r.vsLastWeek, { asOf: '2026-12-04', foreign: 6086, trust: -4639, dealer: 499 });
  assert.equal(r.dailyChange, null);
  assert.deepEqual(r.options.foreign, { callNet: 13591, putNet: 1437 });
  assert.match(r.summary, /2026-12-09 外資台指期淨未平倉\(大台等值\)-95,637 口\(淨空\),較 2026-12-04 \+6,086 口/);
  assert.ok(r.warnings.some((w) => w.includes('日變化')));
  assert.ok(sizeOk(r), JSON.stringify(r).length);
  assert.equal(calls.length, 3);
});

test('X2 dailyChange appears once an earlier data date has been seen in this session', async () => {
  const { ctx } = mockCtx({}, { now: () => 1_000_000 });
  await runTool('taifex_institutional', {}, ctx); // snapshot of 20261209
  // Next day: same shape, foreign TX net 1000 lower, other numbers unchanged, new date.
  const next = fx('institutional_futures.json').map((r) => ({ ...r, Date: '20261210' }));
  const tx = next.find((r) => r.ContractCode === '臺股期貨' && r.Item === '外資及陸資');
  tx['OpenInterest(Net)'] = String(-97463 - 1000);
  const weekAfter = fx('institutional_futures_week.json');
  // the 10-minute cache would still serve 12-09: the next day is > 10 min later
  const { ctx: ctx2 } = mockCtx({ [PATHS.inst]: JSON.stringify(next), [PATHS.week]: JSON.stringify(weekAfter) }, { now: () => 1_000_000 + CACHE_TTL_MS + 1 });
  const r = await runTool('taifex_institutional', {}, ctx2);
  assert.equal(r.date, '2026-12-10');
  assert.deepEqual(r.dailyChange, { from: '2026-12-09', foreign: -1000, trust: 0, dealer: 0 });
  assert.ok(!(r.warnings || []).some((w) => w.includes('日變化')));
});

test('X2 taifex_large_traders result and summary', async () => {
  const { ctx } = mockCtx();
  const r = await runTool('taifex_large_traders', {}, ctx);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.date, '2026-12-09');
  assert.equal(r.allMonths.allTraders.top5.net, 32658);
  assert.equal(r.nearestMonth.month, '202612');
  assert.equal(r.nearestMonth.institutions.top10.net, 99988 - 84218);
  assert.match(r.summary, /所有月份:前5大買 93,256\/賣 60,598 多空差 \+32,658,前10大多空差 \+15,902;近月 202612 前5大多空差 \+34,280、前10大 \+15,770/);
  assert.ok(sizeOk(r));
});

test('X2 taifex_options_oi: P/C trend', async () => {
  const { ctx } = mockCtx();
  const r = await runTool('taifex_options_oi', { days: 5 }, ctx);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.date, '2026-12-09');
  assert.equal(r.pcRatio.trend.length, 5);
  assert.deepEqual(r.pcRatio.trend[0], { d: '12-09', vol: 90.92, oi: 52.61 });
  // mean of 52.61, 50.57, 54.86, 57.9, 71.83 = 287.77 / 5 = 57.554 -> 57.55
  assert.equal(r.pcRatio.oiRatioAvg5, 57.55);
  assert.equal(r.pcRatio.oiRatioChange, round2(52.61 - 71.83));
  assert.equal(r.pcRatio.reading, '賣權未平倉少於買權(比率 < 100%)');
  assert.ok(sizeOk(r), JSON.stringify(r).length);
  const r2 = await runTool('taifex_options_oi', { days: 99, expiries: 99 }, ctx);
  assert.equal(r2.pcRatio.trend.length, 12); // clamped to 20, fixture has 12
  assert.ok(r2.expiries.length <= 5);
});
const round2 = (n) => Math.round(n * 100) / 100;

test('X2 date argument: only the latest day exists', async () => {
  const { ctx } = mockCtx();
  const same = await runTool('taifex_large_traders', { date: '2026-12-09' }, ctx);
  assert.equal(same.warnings, undefined);
  const other = await runTool('taifex_large_traders', { date: '2026-12-01' }, ctx);
  assert.equal(other.ok, true);
  assert.ok(other.warnings.some((w) => w.includes('只提供最新交易日') && w.includes('2026-12-01')));
  const bad = await runTool('taifex_large_traders', { date: 'yesterday' }, ctx);
  assert.ok(bad.warnings.some((w) => w.includes('格式')));
  // P/C history does contain older days: trend ends at the requested day, strike table is skipped
  const old = await runTool('taifex_options_oi', { date: '20261204', days: 3 }, ctx);
  assert.equal(old.pcRatio.date, '2026-12-04');
  assert.equal(old.expiries, null);
  assert.ok(old.warnings.some((w) => w.includes('履約價分布只有最新交易日')));
});

// ------------------------------------------------------------------ X3: failure paths (mocked fetch)
test('X3 no ctx.fetch -> clean error object, never global fetch', async () => {
  const saved = globalThis.fetch;
  let touched = false;
  globalThis.fetch = () => { touched = true; throw new Error('global fetch must not be used'); };
  try {
    for (const def of TOOL_DEFS) {
      const r = await runTool(def.name, {}, {});
      assert.equal(r.ok, false);
      assert.equal(r.code, 'no_fetch');
      assert.match(r.error, /ctx\.fetch/);
      assert.match(r.summary, /取得失敗/);
    }
    assert.equal((await runTool('taifex_institutional', {}, undefined)).code, 'no_fetch');
  } finally {
    globalThis.fetch = saved;
  }
  assert.equal(touched, false);
});

test('X3 network error, HTTP error, HTML body, bad JSON, non-array, empty array', async () => {
  const cases = [
    [{ [PATHS.large]: 'fail' }, 'network', /無法連線 TAIFEX/],
    [{ [PATHS.large]: 503 }, 'http', /HTTP 503/],
    [{ [PATHS.large]: '<html>Request Denied</html>' }, 'parse', /HTML/],
    [{ [PATHS.large]: '{not json' }, 'parse', /JSON/],
    [{ [PATHS.large]: '{"a":1}' }, 'parse', /陣列/],
    [{ [PATHS.large]: '[]' }, 'no_data', /沒有台指期貨大額交易人資料/],
    [{ [PATHS.large]: JSON.stringify(fx('large_traders_futures.json').filter((r) => r.Contract !== 'TX')) }, 'no_data', /沒有/],
  ];
  for (const [ov, code, re] of cases) {
    clearCache();
    const { ctx } = mockCtx(ov);
    const r = await runTool('taifex_large_traders', {}, ctx);
    assert.equal(r.ok, false, code);
    assert.equal(r.code, code);
    assert.match(r.error, re);
    assert.match(r.summary, /^台指期籌碼資料取得失敗/);
  }
});

test('X3 timeout: fetch that never answers -> timeout error, abort signal fired', async () => {
  let aborted = false;
  const ctx = {
    timeoutMs: 40,
    fetch: (url, init) => { init.signal.addEventListener('abort', () => { aborted = true; }); return never(); },
  };
  const t0 = Date.now();
  const r = await runTool('taifex_large_traders', {}, ctx);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'timeout');
  assert.match(r.error, /逾時/);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(aborted, true);
});

test('X3 timeout while the body hangs (stream stalls)', async () => {
  const stalled = () => new Response(new ReadableStream({ start() {} }), { status: 200 });
  const r = await runTool('taifex_large_traders', {}, { timeoutMs: 40, fetch: async () => stalled() });
  assert.equal(r.code, 'timeout');
});

test('X3 institutional: required endpoint fails -> error; optional endpoints fail -> still ok with warnings', async () => {
  const bad = await runTool('taifex_institutional', {}, mockCtx({ [PATHS.inst]: 500 }).ctx);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'http');
  clearCache();
  const { ctx } = mockCtx({ [PATHS.opt]: 'fail', [PATHS.week]: 503 });
  const r = await runTool('taifex_institutional', {}, ctx);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.options, null);
  assert.equal(r.vsLastWeek, null);
  assert.equal(r.txEquivalentNet.foreign, -95637);
  assert.ok(r.warnings.some((w) => w.includes('選擇權三大法人取得失敗')));
  assert.ok(r.warnings.some((w) => w.includes('上週期貨三大法人取得失敗')));
});

test('X3 options_oi: P/C failure is an error; strike failure keeps the P/C result', async () => {
  const bad = await runTool('taifex_options_oi', {}, mockCtx({ [PATHS.pc]: 'fail' }).ctx);
  assert.equal(bad.ok, false);
  clearCache();
  const { ctx } = mockCtx({ [PATHS.daily]: 502 });
  const r = await runTool('taifex_options_oi', {}, ctx);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.expiries, null);
  assert.equal(r.pcRatio.oiRatioPct, 52.61);
  assert.ok(r.warnings.some((w) => w.includes('履約價未平倉取得失敗') && w.includes('502')));
  assert.doesNotMatch(r.summary, /壓力/);
  clearCache();
  const none = await runTool('taifex_options_oi', {}, mockCtx({ [PATHS.daily]: JSON.stringify([{ Date: '20261209', Contract: 'CAO' }]) }).ctx);
  assert.equal(none.ok, true);
  assert.equal(none.expiries, null);
  assert.ok(none.warnings.some((w) => w.includes('沒有可用的臺指選擇權')));
});

test('X3 DailyMarketReportOpt: streamed in odd-sized byte chunks (splits multibyte characters), TXO 一般 only', async () => {
  const bytes = new TextEncoder().encode(fxText('daily_market_report_opt.json'));
  const chunked = () => new Response(new ReadableStream({
    start(c) { for (let i = 0; i < bytes.length; i += 97) c.enqueue(bytes.slice(i, i + 97)); c.close(); },
  }), { status: 200 });
  const a = await runTool('taifex_options_oi', {}, mockCtx({ [PATHS.daily]: chunked }).ctx);
  clearCache();
  const b = await runTool('taifex_options_oi', {}, mockCtx().ctx);
  assert.equal(a.ok, true, a.error);
  assert.deepEqual(a.expiries, b.expiries);
  // 盤後 rows and the CAO / TEO contracts never leak into the result
  const all = JSON.stringify(a.expiries);
  assert.ok(!all.includes('CAO'));
  assert.ok(a.expiries.every((e) => e.callWall.every((x) => x.oi > 0)));
});

test('X3 cache: second call is served from memory for 10 minutes; failures are not cached', async () => {
  let t = 1_000_000;
  const { ctx, calls } = mockCtx({}, { now: () => t });
  await runTool('taifex_large_traders', {}, ctx);
  await runTool('taifex_large_traders', {}, ctx);
  assert.equal(calls.length, 1);
  t += CACHE_TTL_MS - 1;
  await runTool('taifex_large_traders', {}, ctx);
  assert.equal(calls.length, 1);
  t += 2;
  await runTool('taifex_large_traders', {}, ctx);
  assert.equal(calls.length, 2);

  clearCache();
  let n = 0;
  const flaky = {
    now: () => t,
    fetch: async () => (++n === 1 ? new Response('x', { status: 500 }) : new Response(fxText('large_traders_futures.json'), { status: 200 })),
  };
  assert.equal((await runTool('taifex_large_traders', {}, flaky)).ok, false);
  assert.equal((await runTool('taifex_large_traders', {}, flaky)).ok, true);
});

test('X3 unknown tool, bad args and non-object args never throw', async () => {
  const { ctx } = mockCtx();
  const u = await runTool('nope', {}, ctx);
  assert.equal(u.ok, false);
  assert.equal(u.code, 'unknown_tool');
  for (const args of [null, undefined, 'x', 5, []]) {
    const r = await runTool('taifex_large_traders', args, ctx);
    assert.equal(r.ok, true);
  }
});

test('X3 unexpected exception inside a tool becomes an error object', async () => {
  const ctx = { fetch: async () => ({ ok: true, status: 200, text: async () => { throw new Error('stream broke'); } }) };
  const r = await runTool('taifex_large_traders', {}, ctx);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'parse');
  // a response with only json() (no text/body) is accepted
  const j = { fetch: async () => ({ ok: true, status: 200, json: async () => fx('large_traders_futures.json') }) };
  assert.equal((await runTool('taifex_large_traders', {}, j)).ok, true);
});

// ------------------------------------------------------------------ X4: module contract
test('X4 TOOL_DEFS contract', () => {
  assert.deepEqual(TOOL_DEFS.map((d) => d.name), ['taifex_institutional', 'taifex_options_oi', 'taifex_large_traders']);
  const allowed = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
  for (const d of TOOL_DEFS) {
    assert.match(d.description, /[一-鿿]/, 'zh-TW description');
    assert.ok(d.description.length > 20 && d.description.length < 300);
    assert.equal(d.parameters.type, 'object');
    assert.ok(Array.isArray(d.parameters.required));
    for (const [k, p] of Object.entries(d.parameters.properties)) {
      assert.ok(allowed.has(p.type), `${d.name}.${k}`);
      assert.ok(p.description);
    }
    assert.ok(d.parameters.required.every((k) => k in d.parameters.properties));
    const s = JSON.stringify(d);
    assert.doesNotMatch(s, /\$ref|oneOf|anyOf|allOf/);
  }
});

test('X4 every tool: plain JSON, < 3000 chars, ok + summary (zh-TW), numbers rounded', async () => {
  for (const d of TOOL_DEFS) {
    clearCache();
    const r = await runTool(d.name, {}, mockCtx().ctx);
    assert.equal(r.ok, true, `${d.name}: ${r.error}`);
    assert.deepEqual(JSON.parse(JSON.stringify(r)), r);
    assert.ok(JSON.stringify(r).length < 3000, `${d.name} ${JSON.stringify(r).length}`);
    assert.match(r.summary, /[一-鿿]/);
    assert.ok(!r.summary.includes('\n'));
    assert.match(r.date, /^\d{4}-\d{2}-\d{2}$/);
    for (const m of JSON.stringify(r).matchAll(/-?\d+\.\d+/g)) assert.ok(m[0].split('.')[1].length <= 2, m[0]);
  }
});
