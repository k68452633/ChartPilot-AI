// K1-K3 (impl21): indicator library + compute_indicators tool. Run: node --test tests/ext/
// Every expected number below was computed by hand (steps in the comments), not by running the code.
import test from 'node:test';
import assert from 'node:assert/strict';

const I = await import('../../src/lib/indicators.js');
const T = await import('../../src/lib/tools.js');
const L = await import('../../src/lib/llm.js');

const near = (a, b, eps = 1e-4, msg = '') => assert.ok(Math.abs(a - b) <= eps, `${msg} expected ${b}, got ${a}`);
const nearArr = (a, b, eps = 1e-4) => {
  assert.equal(a.length, b.length);
  b.forEach((v, i) => (v === null ? assert.equal(a[i], null, `idx ${i}`) : near(a[i], v, eps, `idx ${i}`)));
};
const DAY = 86400;
const T0 = Date.UTC(2024, 0, 1) / 1000;

// 5-6 small bars used by ATR / Stochastic / ADX / Supertrend / Ichimoku hand calculations
const HLC = [
  [10, 8, 9], [11, 9, 10], [13, 10, 12], [12, 11, 11], [14, 11, 13], [13, 10, 10],
];
const smallBars = (n = 6) => HLC.slice(0, n).map(([h, l, c], i) => ({ time: T0 + i * DAY, open: c, high: h, low: l, close: c, volume: 100 }));

test('K1 SMA / EMA / RMA on tiny series', () => {
  nearArr(I.sma([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
  // EMA(3): seed = mean(2,4,6)=4; alpha .5 -> .5*8+.5*4=6 -> .5*10+.5*6=8
  nearArr(I.ema([2, 4, 6, 8, 10], 3), [null, null, 4, 6, 8]);
  // RMA(3): seed mean(3,6,9)=6; alpha 1/3 -> 12/3+6*2/3=8
  nearArr(I.rma([3, 6, 9, 12], 3), [null, null, 6, 8]);
});

test('K1 RSI(3) Wilder', () => {
  // closes 10,11,10,12,13,12 -> changes +1,-1,+2,+1,-1
  // seed(i=3): avgG=(1+0+2)/3=1, avgL=(0+1+0)/3=1/3 -> RS=3 -> RSI=75
  // i=4: avgG=(2*1+1)/3=1, avgL=(2/3)/3=2/9 -> RS=4.5 -> 100-100/5.5=81.8182
  // i=5: avgG=2/3, avgL=(4/9+1)/3=13/27 -> RS=18/13 -> RSI=1800/31=58.0645
  const r = I.rsiSeries([10, 11, 10, 12, 13, 12], 3);
  assert.deepEqual(r.slice(0, 3), [null, null, null]);
  near(r[3], 75);
  near(r[4], 100 - 100 / 5.5);
  near(r[5], 1800 / 31);
  assert.equal(I.rsiSeries([1, 2, 3, 4, 5, 6], 3)[5], 100, 'no losses -> 100');
  assert.equal(I.rsiSeries([6, 5, 4, 3, 2, 1], 3)[5], 0, 'no gains -> 0');
});

test('K1 MACD(2,3,2)', () => {
  // closes 1,2,3,4,5,7. ema2 (a=2/3): 1.5, 2.5, 3.5, 4.5, 6.1667 (idx1..5). ema3 (a=.5): 2,3,4,5.5 (idx2..5)
  // macd idx2..5 = .5,.5,.5,.66667. signal=ema2(macd): seed idx3 = .5, idx4 = .5, idx5 = 2/3*.66667+1/3*.5 = .61111
  const m = I.macdSeries([1, 2, 3, 4, 5, 7], 2, 3, 2);
  nearArr(m.macd, [null, null, 0.5, 0.5, 0.5, 2 / 3]);
  nearArr(m.signal, [null, null, null, 0.5, 0.5, 0.61111], 1e-4);
  near(m.hist[5], 2 / 3 - 0.61111, 1e-4);
});

test('K1 Bollinger(3, 2) uses population stdev', () => {
  // window [2,4,6]: mean 4, var (4+0+4)/3=8/3, sd 1.63299 -> upper 7.26599, lower .73401
  const b = I.bollingerSeries([3, 2, 4, 6], 3, 2);
  near(b.basis[3], 4);
  near(b.upper[3], 4 + 2 * Math.sqrt(8 / 3));
  near(b.lower[3], 4 - 2 * Math.sqrt(8 / 3));
  near(b.upper[3], 7.26599, 1e-4);
});

test('K1 ATR(2) Wilder', () => {
  // TR = 2,2,3,1 ; seed idx1 = 2 ; idx2 = .5*3+.5*2 = 2.5 ; idx3 = .5*1+.5*2.5 = 1.75
  const bars = smallBars(4);
  nearArr(I.trueRange(bars), [2, 2, 3, 1]);
  nearArr(I.atrSeries(bars, 2), [null, 2, 2.5, 1.75]);
});

test('K1 Stochastic(3,2,2)', () => {
  // raw: i2 (12-8)/(13-8)=80 ; i3 (11-9)/(13-9)=50 ; i4 (13-10)/(14-10)=75 ; K=sma2(raw): 65, 62.5 ; D=sma2(K): 63.75
  const s = I.stochasticSeries(smallBars(5), 3, 2, 2);
  near(s.raw[2], 80);
  near(s.raw[3], 50);
  near(s.raw[4], 75);
  near(s.k[3], 65);
  near(s.k[4], 62.5);
  near(s.d[4], 63.75);
});

test('K1 ADX / DMI (period 2)', () => {
  // +DM idx1..5 = 1,2,0,2,0 ; -DM = 0,0,0,0,1 ; TR = 2,2,3,1,3,3
  // RMA2(TR): idx1..5 = 2, 2.5, 1.75, 2.375, 2.6875 ; RMA2(+DM) idx2..5 = 1.5,.75,1.375,.6875 ; RMA2(-DM) idx2..5 = 0,0,0,.5
  // +DI idx2 = 60, idx3 = 42.857, idx4 = 57.8947, idx5 = 25.5814 ; -DI idx5 = 18.6047
  // dx = 1,1,1 (idx2..4) and .1875/1.1875 = .157895 (idx5) ; ADX = rma2(dx): idx3 = 1, idx4 = 1, idx5 = .5*.157895+.5 = .578947
  const a = I.adxSeries(smallBars(6), 2, 2);
  near(a.plus[2], 60);
  near(a.plus[3], 100 * 0.75 / 1.75);
  near(a.plus[4], 100 * 1.375 / 2.375);
  near(a.plus[5], 100 * 0.6875 / 2.6875);
  near(a.minus[5], 100 * 0.5 / 2.6875);
  near(a.minus[4], 0);
  near(a.adx[3], 100);
  near(a.adx[4], 100);
  near(a.adx[5], 57.89474, 1e-3);
});

test('K1 Supertrend(2, 1) flips down on the last bar', () => {
  // atr2 = [-,2,2.5,1.75,2.375,2.6875] ; hl2 = 9,10,11.5,11.5,12.5,11.5 ; trend stays up with ratcheting lower band
  // lines idx1..4 = 8, 9, 9.75, 10.125 ; idx5: close 10 < prev lower band 10.125 -> flip down; upper band 11.5+2.6875 = 14.1875
  // but prev close 13 < prev upper band 13.25 so the band ratchets down: line = min(14.1875, 13.25) = 13.25
  const s = I.supertrendSeries(smallBars(6), 2, 1);
  nearArr(s.line.slice(1, 5), [8, 9, 9.75, 10.125]);
  assert.deepEqual(s.trend.slice(1), [1, 1, 1, 1, -1]);
  near(s.line[5], 13.25);
});

test('K1 Ichimoku(2,3,4)', () => {
  // tenkan: 9.5, 11, 11.5, 12.5, 12 (idx1..5) ; kijun idx2..5: 10.5, 11, 12, 12
  // senkouA idx2..5: 10.75, 11.25, 12.25, 12 ; senkouB(4) idx3..5: 10.5, 11.5, 12
  const k = I.ichimokuSeries(smallBars(6), 2, 3, 4);
  nearArr(k.tenkan.slice(1), [9.5, 11, 11.5, 12.5, 12]);
  nearArr(k.kijun.slice(2), [10.5, 11, 12, 12]);
  nearArr(k.senkouA.slice(2), [10.75, 11.25, 12.25, 12]);
  nearArr(k.senkouB.slice(3), [10.5, 11.5, 12]);
});

test('K1 linreg + TTM squeeze', () => {
  // y = 1,2,4 : slope 1.5, intercept .8333 -> end value 3.8333
  near(I.rollLinreg([1, 2, 4], 3)[2], 3.8333);
  near(I.rollLinreg([1, 3, 5, 7], 4)[3], 7);
  // ramp closes 10..50 (H=L=C), n=3 : src is always 10 -> momentum 10 ; BB lower 23.67 < KC lower 25 -> squeeze off
  const ramp = [10, 20, 30, 40, 50].map((c, i) => ({ time: T0 + i * DAY, open: c, high: c, low: c, close: c, volume: 1 }));
  const s = I.squeezeSeries(ramp, 3);
  near(s.mom[4], 10);
  assert.equal(s.on[4], false);
  // tight closes (+-.1) but wide ranges (H-L=4) -> BB inside KC -> squeeze on
  const tight = Array.from({ length: 30 }, (_, i) => {
    const c = 100 + (i % 2) * 0.1;
    return { time: T0 + i * DAY, open: c, high: c + 2, low: c - 2, close: c, volume: 1 };
  });
  assert.equal(I.squeezeSeries(tight, 20).on[29], true);
});

test('K1 pivot points (classic)', () => {
  // H12 L8 C10 : P=10, R1=12, S1=8, R2=14, S2=6, R3=12+2*(10-8)=16, S3=8-2*(12-10)=4
  const p = I.pivotClassic({ high: 12, low: 8, close: 10 });
  assert.deepEqual(p, { P: 10, R1: 12, S1: 8, R2: 14, S2: 6, R3: 16, S3: 4 });
});

const intraday = (rows, t0 = Date.UTC(2024, 0, 3, 10, 0) / 1000, step = 300) =>
  rows.map(([h, l, c, v], i) => ({ time: t0 + i * step, open: c, high: h, low: l, close: c, volume: v }));

test('K1 VWAP: session-anchored, with sd bands, skip without volume', () => {
  // prev-day bar excluded. bars tp=10 (v100) and tp=12 (v300): vwap=(1000+3600)/400=11.5 ; E[x^2]=133 -> var .75 -> sd .866
  const prev = { time: Date.UTC(2024, 0, 2, 20, 0) / 1000, open: 50, high: 50, low: 50, close: 50, volume: 999 };
  const day = intraday([[12, 8, 10, 100], [14, 10, 12, 300]]);
  const r = I.computeIndicators([prev, ...day], { names: ['vwap'] });
  near(r.results.vwap.vwap, 11.5);
  near(r.results.vwap.upper_1sd, 11.5 + Math.sqrt(0.75), 1e-3);
  assert.equal(r.results.vwap.mode, 'session');
  const nv = I.computeIndicators(intraday([[12, 8, 10, 0], [14, 10, 12, 0]]), { names: ['vwap'] });
  assert.equal(nv.results.vwap.skipped, 'no volume data');
});

test('K1 MA set + registry aliases + unknown names', () => {
  const closes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const bars = closes.map((c, i) => ({ time: T0 + i * DAY, open: c, high: c + 1, low: c - 1, close: c, volume: 1 }));
  // sma3=9, sma5=8 ; ema3 (a=.5, seed 2) = 9 ; ema5 (a=1/3, seed 3) = 8 ; close 10 > ema3 > ema5
  const r = I.computeIndicators(bars, { names: ['ema', 'bogus'], params: { ma_periods: [3, 5] } });
  assert.deepEqual(r.results.ma.sma, { 3: 9, 5: 8 });
  assert.deepEqual(r.results.ma.ema, { 3: 9, 5: 8 });
  assert.equal(r.results.ma.signal, 'bullish_stack');
  assert.deepEqual(r.unknown, ['bogus']);
  const rsi = I.computeIndicators(bars, { names: ['rsi'], params: { rsi_period: 3 } });
  assert.equal(rsi.results.rsi.value, 100);
  const short = I.computeIndicators(bars, { names: ['ichimoku'] });
  assert.match(short.results.ichimoku.error, /need >= 78 bars/);
});

// ───────── K2: LSS on a 6-day fixture ─────────
const DAYS = [
  [100, 110, 95, 105, 1000], [105, 112, 100, 108, 1200], [108, 115, 104, 106, 1100],
  [106, 111, 102, 110, 900], [110, 118, 108, 116, 1500], [116, 120, 112, 114, 1300],
].map(([o, h, l, c, v], i) => ({ time: T0 + i * DAY, open: o, high: h, low: l, close: c, volume: v }));

test('K2 LSS matches the spec formulas on a 6-day fixture', () => {
  const r = I.computeIndicators(DAYS, { names: ['lss'] }).results.lss;
  // last day O116 H120 L112 C114 -> 1-day strength (114-112)/8 = 25% -> bearish
  assert.equal(r.strength_1d, 25);
  assert.equal(r.bias_next_day, 'bearish');
  // 5 days d2..d6: H5=120 L5=100 O5=105 -> 5d strength 14/20 = 70 ; osc = ((120-105)+(114-100))/(20*2) = 29/40 = 72.5 -> strong
  assert.equal(r.strength_5d, 70);
  assert.equal(r.osc_5d, 72.5);
  assert.equal(r.osc_zone, 'strong_or_overheated');
  assert.equal(r.divergence, undefined);
  // sma5 of closes = (108+106+110+116+114)/5 = 110.8 ; close above ; volume 1300 / mean(1000,1200,1100,900,1500)=1140 -> 1.14
  assert.equal(r.sma5_close, 110.8);
  assert.equal(r.close_vs_sma5, 'above');
  assert.equal(r.volume_vs_prev5, 1.14);
  // next session (from d6): X=(120+112+114)/3=115.3333 ; breakout buy = 2X-L = 118.6667 ; breakout sell = 2X-H = 110.6667
  assert.equal(r.next_session.from, '2024-01-06');
  near(r.next_session.X, 115.3333);
  near(r.next_session.breakout_buy, 118.6667);
  near(r.next_session.breakout_sell, 110.6667);
  // envelopes (3 days d4..d6): avg rally 35/3, decline 22/3, buying-high 5/3, buying-under -8/3
  // sell env = [123.6667, 121.6667, 120, 118.6667] -> mean 121 ; buy env = [112.6667, 114.6667, 112, 110.6667] -> mean 112.5 ; range 8.5
  near(r.next_session.sell_no, 121);
  near(r.next_session.buy_no, 112.5);
  near(r.next_session.range, 8.5);
  const d = I.lssEnvelopes(DAYS, 5);
  nearArr(d.sellEnv, [123.6667, 121.6667, 120, 118.6667]);
  nearArr(d.buyEnv, [112.6667, 114.6667, 112, 110.6667]);
  // current session (from d5): X=(118+108+116)/3=114 ; buy 2*114-108=120 ; sell 228-118=110
  assert.equal(r.current_session.from, '2024-01-05');
  assert.equal(r.current_session.X, 114);
  assert.equal(r.current_session.breakout_buy, 120);
  assert.equal(r.current_session.breakout_sell, 110);
  near(r.current_session.sell_no, 119.6667);
  near(r.current_session.buy_no, 109.6667);
  // buy level is always above sell level
  assert.ok(r.next_session.breakout_buy > r.next_session.breakout_sell);
  // 3-day cycle: lowest low of last 9 sessions = d1 (95), 5 sessions later -> label (5-1)%3=1 -> S ; next SS
  assert.deepEqual(r.cycle, { low_date: '2024-01-01', sessions_since_low: 5, last_label: 'S', next_label: 'SS' });
  assert.deepEqual(r.detail.sell_env_next.length, 4);
});

test('K2 LSS divergence flag + degenerate day', () => {
  // d2..d6: H5=128 L5=120 O5=120 C=128 -> osc=((128-120)+(128-120))/16=100 >80, but d6 high 128 < d1 high 130 -> divergence
  const base = [
    [100, 130, 99, 125], [120, 128, 120, 126], [126, 127, 121, 125], [125, 127, 122, 126], [126, 127, 123, 127], [127, 128, 126, 128],
  ].map(([o, h, l, c], i) => ({ time: T0 + i * DAY, open: o, high: h, low: l, close: c, volume: 1 }));
  const r = I.lssCompute(base);
  assert.ok(r.osc_5d > 80, `osc ${r.osc_5d}`);
  assert.equal(r.divergence, 'osc>80 but no new 5d high');
  const flat = I.lssCompute([{ time: T0, open: 5, high: 5, low: 5, close: 5 }, { time: T0 + DAY, open: 5, high: 5, low: 5, close: 5 }]);
  assert.equal(flat.strength_1d, null);
  assert.ok(I.lssCompute([DAYS[0]]).error);
});

test('K2 LSS on intraday bars aggregates to sessions and equals the daily result', () => {
  const hours = [];
  DAYS.forEach((d, i) => {
    const t = T0 + i * DAY;
    const mk = (k, open, high, low, close) => hours.push({ time: t + k * 21600, open, high, low, close, volume: d.volume / 4 });
    mk(0, d.open, d.open, d.open, d.open);
    mk(1, d.open, d.high, d.open, d.high);
    mk(2, d.high, d.high, d.low, d.low);
    mk(3, d.low, d.close, d.low, d.close);
  });
  const direct = I.computeIndicators(DAYS, { names: ['lss', 'pivots'] });
  const agg = I.computeIndicators(hours, { names: ['lss', 'pivots'] });
  assert.deepEqual(agg.results.lss.next_session, direct.results.lss.next_session);
  assert.deepEqual(agg.results.lss.current_session, direct.results.lss.current_session);
  assert.equal(agg.results.lss.osc_5d, direct.results.lss.osc_5d);
  assert.deepEqual(agg.results.pivots, direct.results.pivots);
  assert.ok(agg.notes.some((n) => /aggregated into 6 sessions/.test(n)), JSON.stringify(agg.notes));
  assert.equal(direct.notes.length, 0, 'daily chart: no aggregation note');
  // a truncated first session is dropped
  const cut = I.computeIndicators(hours.slice(2), { names: ['lss'] });
  assert.ok(cut.notes.some((n) => /aggregated into 5 sessions.*partial/.test(n)), JSON.stringify(cut.notes));
  assert.equal(cut.results.lss.sessions_used, 5);
});

// ───────── K3: tool schema + executor ─────────
function walk(schema, fn, path = '$') {
  fn(schema, path);
  if (schema && typeof schema === 'object') {
    for (const [k, v] of Object.entries(schema)) if (v && typeof v === 'object') walk(v, fn, `${path}.${k}`);
  }
}

test('K3 compute_indicators schema is registered, labelled and well-formed', () => {
  const tool = T.COPILOT_TOOLS.find((t) => t.name === 'compute_indicators');
  assert.ok(tool, 'tool registered');
  assert.ok(T.TOOL_LABELS_ZH.compute_indicators, 'zh label');
  assert.equal(new Set(T.COPILOT_TOOLS.map((t) => t.name)).size, T.COPILOT_TOOLS.length, 'unique tool names');
  assert.ok(tool.description.length > 20);
  const p = tool.parameters;
  assert.equal(p.type, 'object');
  assert.deepEqual(Object.keys(p.properties).sort(), ['count', 'names', 'params']);
  assert.equal(p.properties.names.type, 'array');
  assert.deepEqual([...p.properties.names.items.enum].sort(), [...I.INDICATOR_NAMES, 'all'].sort());
  assert.ok(Object.keys(p.properties.params.properties).length >= 10, 'params has explicit properties');
  assert.deepEqual(JSON.parse(JSON.stringify(tool.parameters)), tool.parameters, 'JSON round trip');
  walk(p, (s, path) => {
    if (s.type === 'object') assert.ok(s.properties && Object.keys(s.properties).length, `${path}: object needs properties`);
    if (s.type === 'array') assert.ok(s.items && s.items.type, `${path}: array needs items.type`);
    if (s.properties) for (const [k, v] of Object.entries(s.properties)) assert.ok(v.type, `${path}.${k} needs type`);
    for (const r of s.required || []) assert.ok(s.properties[r], `${path}: required ${r} exists`);
  });
});

test('K3 request bodies for OpenAI / Anthropic / Gemini carry a valid compute_indicators schema', async () => {
  const tool = T.COPILOT_TOOLS.find((t) => t.name === 'compute_indicators');
  const seen = {};
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen[String(url)] = JSON.parse(init.body);
    throw new Error('stop-after-capture');
  };
  try {
    for (const [protocol, baseUrl] of [['openai', 'https://x.test/v1'], ['anthropic', 'https://y.test'], ['gemini', 'https://z.test']]) {
      await assert.rejects(
        L.streamChatTurn({
          endpoint: { protocol, baseUrl, model: protocol === 'gemini' ? 'gemini-2.5-pro' : 'm', apiKey: 'k' },
          systemPrompt: 's',
          history: [{ role: 'user', text: 'hi' }],
          tools: [tool],
        }),
        /stop-after-capture/
      );
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  const bodies = Object.values(seen);
  assert.equal(bodies.length, 3);
  const oa = bodies.find((b) => b.messages && b.tools?.[0]?.function);
  const an = bodies.find((b) => b.tools?.[0]?.input_schema);
  const ge = bodies.find((b) => b.tools?.[0]?.functionDeclarations);
  assert.ok(oa && an && ge, 'all three protocols captured');
  assert.equal(oa.tools[0].function.name, 'compute_indicators');
  assert.deepEqual(oa.tools[0].function.parameters, tool.parameters);
  assert.equal(an.tools[0].name, 'compute_indicators');
  assert.deepEqual(an.tools[0].input_schema, tool.parameters);
  const gd = ge.tools[0].functionDeclarations.find((d) => d.name === 'compute_indicators');
  assert.ok(gd);
  walk(gd.parameters, (s, path) => {
    for (const bad of ['additionalProperties', '$schema', 'default']) assert.equal(bad in s, false, `${path} has ${bad}`);
    if (s.type === 'object') assert.ok(Object.keys(s.properties || {}).length, `${path}: Gemini object needs properties`);
  });
  assert.deepEqual(Object.keys(gd.parameters.properties).sort(), ['count', 'names', 'params']);
});

function synthBars(n, step, withVolume = true) {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  let c = 1000;
  const t0 = Date.UTC(2024, 0, 1) / 1000;
  return Array.from({ length: n }, (_, i) => {
    const o = c;
    c = o * (1 + (rnd() - 0.48) * 0.02);
    return { time: t0 + i * step, open: o, high: Math.max(o, c) * (1 + rnd() * 0.004), low: Math.min(o, c) * (1 - rnd() * 0.004), close: c, volume: withVolume ? 1000 + Math.floor(rnd() * 5000) : 0 };
  });
}

test('K3 executor: every indicator, daily and intraday, stays under 3000 chars', async () => {
  for (const [step, label] of [[86400, '1D'], [3600, '60'], [60, '1'], [604800, '1W']]) {
    const bars = synthBars(500, step);
    const calls = [];
    const exec = T.createTurnToolExecutor({
      execOnChart: async (name, args) => {
        calls.push([name, args]);
        if (name === 'get_ohlcv_bars') return { status: 'ok', result: { bars, count: bars.length } };
        if (name === 'get_symbol_interval') return { status: 'ok', result: { symbol: 'TEST', interval: label } };
        return { status: 'error', result: { error: 'unexpected ' + name } };
      },
    });
    const res = await exec('compute_indicators', { names: ['all'] });
    assert.equal(res.status, 'ok', label);
    const len = JSON.stringify(res.result).length;
    assert.ok(len < 3000, `${label}: ${len} chars`);
    assert.equal(calls[0][0], 'get_ohlcv_bars');
    assert.ok(calls[0][1].count >= 300);
    assert.equal(res.result.interval, label);
    assert.ok(Object.keys(res.result.results).length >= 1);
    // untrimmed run must be fine too: default set
    const def = await exec('compute_indicators', {});
    assert.ok(JSON.stringify(def.result).length < 3000, `${label} default`);
    assert.deepEqual(Object.keys(def.result.results), I.DEFAULT_INDICATORS);
  }
});

test('K3 executor: all 13 indicators produce values on 500 daily bars (no errors)', () => {
  assert.equal(I.INDICATOR_NAMES.length, 13);
  for (const n of I.INDICATOR_NAMES) {
    const one = I.computeIndicators(synthBars(500, 86400), { names: [n] }).results[n];
    assert.ok(one && !one.error && !one.skipped, `${n}: ${JSON.stringify(one)}`);
    assert.ok(JSON.stringify(one).length < 1500, `${n} compact`);
  }
});

test('K3 executor: errors and no-volume data are reported, not thrown', async () => {
  const bars = synthBars(500, 3600, false);
  const exec = T.createTurnToolExecutor({
    execOnChart: async (name) =>
      name === 'get_ohlcv_bars' ? { status: 'ok', result: { bars } } : { status: 'error', result: { error: 'no interval' } },
  });
  const res = await exec('compute_indicators', { names: ['vwap', 'rsi'] });
  assert.equal(res.status, 'ok');
  assert.equal(res.result.results.vwap.skipped, 'no volume data');
  assert.ok(res.result.results.rsi.value >= 0);
  const bad = T.createTurnToolExecutor({ execOnChart: async () => ({ status: 'error', result: { error: 'boom' } }) });
  assert.equal((await bad('compute_indicators', {})).status, 'error');
  const none = T.createTurnToolExecutor({ execOnChart: async () => ({ status: 'ok', result: { bars: [] } }) });
  assert.equal((await none('compute_indicators', {})).status, 'error');
});
