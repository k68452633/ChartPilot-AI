import test from 'node:test';
import assert from 'node:assert/strict';
import { TOOL_DEFS, validatePlan, runTool, checkConsistency, extractPrices, parseTime, planToMarkdown } from '../../src/lib/analysis/plan.js';

const NOW = 1_700_000_000;
const FUT = NOW + 86400;
const good = () => ({
  symbol: 'BTCUSDT', timeframe: '60', bias: 'bullish', confidence: 70, now: NOW,
  scenarios: [
    { name: '多方劇本', side: 'long', probability: 60, entry: 100, stop: 98, targets: [104, 108], entryCondition: '回踩收穩', invalidation: '跌破 98', timeWindow: { from: NOW, to: FUT }, rationale: 'x' },
    { name: '空方劇本', side: 'short', probability: 40, entry: 100, stop: 102, targets: [96, 92], timeWindow: { to: new Date(FUT * 1000).toISOString() } },
  ],
});

test('Q1 good plan validates, R multiples computed', () => {
  const v = validatePlan(good(), { now: NOW });
  assert.equal(v.ok, true, v.errors.join(';'));
  assert.deepEqual(v.plan.scenarios[0].rr, [2, 4]);
  assert.deepEqual(v.plan.scenarios[1].rr, [2, 4]);
  assert.equal(v.plan.scenarios[1].timeWindow.to, FUT);
  assert.equal(v.plan.version, 1);
  assert.match(planToMarkdown(v.plan), /\| 多方劇本 \| 多 \| 60% \| 100 \| 98 \|/);
});

test('Q1 wrong-side stop (long stop above entry) is an error; wrong-side target too', () => {
  const p = good(); p.scenarios[0].stop = 101;
  const v = validatePlan(p, { now: NOW });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('停損') && e.includes('方向錯誤')));
  const q = good(); q.scenarios[1].targets = [101];
  assert.ok(validatePlan(q, { now: NOW }).errors.some((e) => e.includes('未超過進場價')));
});

test('Q1 probabilities: 60+60 fails, 60+37 only warns', () => {
  const p = good(); p.scenarios[1].probability = 60;
  assert.equal(validatePlan(p, { now: NOW }).ok, false);
  const q = good(); q.scenarios[1].probability = 37;
  const v = validatePlan(q, { now: NOW });
  assert.equal(v.ok, true); assert.ok(v.warnings.some((w) => w.includes('機率總和')));
});

test('Q1 past time window and reversed window are errors', () => {
  const p = good(); p.scenarios[0].timeWindow = { from: NOW - 200, to: NOW - 100 };
  const v = validatePlan(p, { now: NOW });
  assert.equal(v.ok, false); assert.ok(v.errors.some((e) => e.includes('過期')));
  const q = good(); q.scenarios[0].timeWindow = { from: FUT, to: NOW + 10 };
  assert.ok(validatePlan(q, { now: NOW }).errors.some((e) => e.includes('晚於')));
});

test('Q1 R < 1 warns; empty scenarios and garbage input do not throw', () => {
  const p = good(); p.scenarios[0].targets = [101];
  const v = validatePlan(p, { now: NOW });
  assert.equal(v.ok, true); assert.ok(v.warnings.some((w) => w.includes('R 倍數 0.5')));
  assert.equal(validatePlan({}, { now: NOW }).ok, false);
  assert.equal(validatePlan(null).ok, false);
});

test('parseTime handles s, ms, ISO, junk', () => {
  assert.equal(parseTime(1700000000), 1700000000);
  assert.equal(parseTime(1700000000000), 1700000000);
  assert.equal(parseTime('2023-11-14T22:13:20Z'), 1700000000);
  assert.equal(parseTime('abc'), null);
});

test('Q3 runTool: tool defs shape, submit fills symbol from ctx, size < 3000', async () => {
  for (const d of TOOL_DEFS) { assert.equal(d.parameters.type, 'object'); assert.ok(Array.isArray(d.parameters.required)); assert.ok(!JSON.stringify(d).includes('$ref')); }
  const a = good(); delete a.symbol; delete a.timeframe;
  a.scenarios.push({ name: '盤整', side: 'long', probability: 0, entry: 100, stop: 99, targets: [101], rationale: 'y'.repeat(300), timeWindow: { to: FUT } });
  a.scenarios[0].probability = 50; a.scenarios[1].probability = 50;
  const r = await runTool('submit_trade_plan', a, { getSymbolInfo: async () => ({ symbol: 'ETHUSDT', resolution: '15' }) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.plan.symbol, 'ETHUSDT');
  assert.ok(JSON.stringify(r).length < 3000, String(JSON.stringify(r).length));
  const bad = await runTool('submit_trade_plan', { scenarios: [] });
  assert.equal(bad.ok, false); assert.ok(bad.summary);
  assert.equal((await runTool('nope', {})).ok, false);
});

const plan = () => validatePlan(good(), { now: NOW }).plan;
const line = (price, text) => ({ type: 'horizontal_line', points: [{ time: NOW, price }], ...(text ? { text } : {}) });
const all = () => [line(100, '進場 100'), line(98, '停損 98'), line(104, 'TP1 104'), line(108), line(102, 'SL 102'), line(96), line(92)];

test('Q2 all matched', () => {
  const r = checkConsistency(plan(), all());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.counts.matched, 8); // entry, 2 targets, stop for each of 2 scenarios
});

test('Q2 one missing', () => {
  const d = all().filter((x) => x.points[0].price !== 108);
  const r = checkConsistency(plan(), d);
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing.map((m) => [m.kind, m.price]), [['T2', 108]]);
});

test('Q2 mismatched label (line at 98, text says 96.5) and tolerance edges', () => {
  const d = all(); d[1] = line(98, '停損 96.5');
  const r = checkConsistency(plan(), d);
  assert.equal(r.ok, false);
  assert.equal(r.mismatched.length, 1);
  assert.deepEqual(r.mismatched[0].labelPrices, [96.5]);
  // 0.05% off passes at default 0.1%, 0.5% off fails; ATR tolerance 1*0.5 accepts 0.4 off
  assert.equal(checkConsistency(plan(), [line(100.05), line(98), line(104), line(108), line(102), line(96), line(92)]).ok, true);
  assert.equal(checkConsistency(plan(), [line(100.5), line(98), line(104), line(108), line(102), line(96), line(92)]).ok, false);
  assert.equal(checkConsistency(plan(), [line(100.4), line(98), line(104), line(108), line(102), line(96), line(92)], { atr: 1, atrFraction: 0.5 }).ok, true);
});

test('Q2 zone drawings count by any point; TP1 / R:R tokens are not prices; empty input', async () => {
  assert.deepEqual(extractPrices('TP1 104.5, R:R 1:3, 65,000'), [104.5, 1, 3, 65000]);
  const zone = { type: 'rectangle', points: [{ time: NOW, price: 100 }, { time: FUT, price: 98 }], text: 'TP1 R:R 1:3' };
  const r = checkConsistency(plan(), [zone]);
  assert.equal(r.counts.mismatched, 0);
  assert.equal(r.counts.matched, 3); // long entry+stop, short entry
  const e = checkConsistency(plan(), []);
  assert.equal(e.ok, false); assert.equal(e.counts.missing, 8);
  const t = await runTool('check_plan_consistency', { plan: plan(), drawings: all() });
  assert.equal(t.ok, true); assert.ok(JSON.stringify(t).length < 3000);
  assert.equal((await runTool('check_plan_consistency', {})).ok, false);
});

test('F2 check_plan_consistency skips non-object scenarios with a warning (no throw)', async () => {
  const r = await runTool('check_plan_consistency', { plan: { scenarios: [null, 5, 'x'] }, drawings: [{ type: 'hline', points: [{ time: 1, price: 10 }] }] });
  assert.equal(r.ok, true);
  assert.equal(r.warnings.length, 3);
  assert.doesNotThrow(() => checkConsistency({ scenarios: [null, { name: 'a', entry: 10 }] }, []));
});

test('F3 submit_trade_plan tolerates ctx=null / args=null', async () => {
  const r = await runTool('submit_trade_plan', { scenarios: [] }, null);
  assert.equal(r.ok, false);
  const r2 = await runTool('submit_trade_plan', null, null);
  assert.equal(r2.ok, false);
});

test('F4 no bare {type:object} without properties in any tool schema', () => {
  const walk = (n, path) => {
    if (!n || typeof n !== 'object') return;
    if (n.type === 'object') assert.ok(n.properties && Object.keys(n.properties).length, `bare object at ${path}`);
    if (n.properties) for (const [k, v] of Object.entries(n.properties)) walk(v, `${path}.${k}`);
    if (n.items) walk(n.items, `${path}[]`);
  };
  for (const d of TOOL_DEFS) walk(d.parameters, d.name);
});

test('F5 zone-less ISO strings are Asia/Taipei (+08:00), explicit zones are kept', () => {
  const tpe = Date.parse('2026-01-05T10:30:00+08:00') / 1000;
  assert.equal(parseTime('2026-01-05T10:30'), tpe);
  assert.equal(parseTime('2026-01-05 10:30:00'), tpe);
  assert.equal(parseTime('2026-01-05'), Date.parse('2026-01-05T00:00:00+08:00') / 1000);
  assert.equal(parseTime('2026-01-05T02:30:00Z'), tpe);
  assert.equal(parseTime('2026-01-05T10:30:00+08:00'), tpe);
});
