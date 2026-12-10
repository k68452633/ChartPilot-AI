// impl24 risk.js tests. Run: node --test tests/ext/analysis-risk.test.mjs
// Expected numbers are hand-computed (steps in the comments), not copied from code output.
import test from 'node:test';
import assert from 'node:assert/strict';

const R = await import('../../src/lib/analysis/risk.js');
const S = await import('../../src/lib/analysis/symbols.js');
const U = (iso) => Math.floor(Date.parse(iso) / 1000);
const run = (args, sym) => R.runTool('position_size', { symbol: sym, ...args }, {});

test('P1 TMF: 1% of 1,000,000 with a 50-point stop = 20 contracts', async () => {
  // risk budget = 1,000,000 x 1% = 10,000; per contract = 50 pt x 10 TWD = 500; 10,000 / 500 = 20
  const r = await run({ entry: 22000, stop: 21950, accountSize: 1_000_000, riskPct: 1, targets: [22100, 22050, 21900] }, 'TAIFEX:TMF1!');
  assert.equal(r.contracts, 20);
  assert.equal(r.side, 'long');
  assert.equal(r.riskPerContract, 500);
  assert.equal(r.totalRisk, 10000);
  assert.equal(r.actualRiskPct, 1);
  assert.equal(r.currency, 'TWD');
  assert.equal(r.notional, 4_400_000); // 20 x 22000 x 10
  // target 22100: +100 pt = 2R, 100 x 10 = 1000 per contract, 20,000 total
  assert.equal(r.targets[0].r, 2);
  assert.equal(r.targets[0].profitPerContract, 1000);
  assert.equal(r.targets[0].totalProfit, 20000);
  assert.equal(r.targets[1].r, 1); // +50 pt
  assert.equal(r.targets[2].r, -2); // 21900 is on the losing side
  assert.ok(r.warnings.some((w) => w.includes('目標價 21900')));
  assert.ok(r.warnings.some((w) => w.includes('marginPerContract'))); // futures margin is user input
  assert.ok(!r.warnings.some((w) => w.includes('超過 2%')));
  assert.ok(r.summary.includes('20 口'));
});

test('P1 MTX: 100-point stop, 5,000 TWD per contract', async () => {
  // 500,000 x 1% = 5,000; per contract = 100 x 50 = 5,000 -> exactly 1
  const a = await run({ entry: 22000, stop: 21900, accountSize: 500_000, riskPct: 1 }, 'MTX1!');
  assert.equal(a.contracts, 1);
  assert.equal(a.riskPerContract, 5000);
  assert.equal(a.totalRisk, 5000);
  // 1,200,000 x 1% = 12,000 / 5,000 = 2.4 -> floor 2; real risk 10,000 = 0.833%
  const b = await run({ entry: 22000, stop: 21900, accountSize: 1_200_000, riskPct: 1 }, 'MTX1!');
  assert.equal(b.contracts, 2);
  assert.equal(b.totalRisk, 10000);
  assert.equal(b.actualRiskPct, 0.833);
  // 400,000 x 1% = 4,000 / 5,000 = 0.8 -> 0 contracts, with a warning
  const c = await run({ entry: 22000, stop: 21900, accountSize: 400_000, riskPct: 1 }, 'MTX1!');
  assert.equal(c.contracts, 0);
  assert.equal(c.totalRisk, 0);
  assert.ok(c.warnings.some((w) => w.includes('口數為 0')));
  assert.ok(c.summary.includes('無法開倉'));
});

test('P1 TX short: per contract = points x 200', async () => {
  // short 22000, stop 22050: 50 pt x 200 = 10,000; budget 2,000,000 x 1% = 20,000 -> 2
  const r = await run({ entry: 22000, stop: 22050, accountSize: 2_000_000, riskPct: 1, targets: [21900] }, 'TX1!');
  assert.equal(r.side, 'short');
  assert.equal(r.contracts, 2);
  assert.equal(r.riskPerContract, 10000);
  assert.equal(r.targets[0].r, 2); // 100 down / 50 stop
});

test('P1 BTCUSDT spot: 1% of 10,000 with 1,000 stop = 0.1 BTC', async () => {
  // budget 100 USDT; 1,000 USDT risk per BTC; 100/1000 = 0.1 BTC; step 0.00001 -> 0.1
  const r = await run({ entry: 60000, stop: 59000, accountSize: 10_000, riskPct: 1, targets: [63000] }, 'BINANCE:BTCUSDT');
  assert.equal(r.contracts, 0.1);
  assert.equal(r.riskPerContract, 1000);
  assert.equal(r.totalRisk, 100);
  assert.equal(r.notional, 6000);
  assert.equal(r.targets[0].r, 3);
  assert.equal(r.currency, 'USDT');
  assert.ok(!r.warnings.some((w) => w.includes('marginPerContract')));
});

test('P1 BTCUSDT quantity step: spot 0.00001 vs perp 0.001 (floored, never rounded up)', async () => {
  // 12,345 x 0.5% = 61.725 ; /1000 = 0.061725
  const spot = await run({ entry: 60000, stop: 59000, accountSize: 12_345, riskPct: 0.5 }, 'BINANCE:BTCUSDT');
  assert.equal(spot.contracts, 0.06172);
  assert.equal(spot.totalRisk, 61.72);
  const perp = await run({ entry: 60000, stop: 59000, accountSize: 12_345, riskPct: 0.5 }, 'BINANCE:BTCUSDT.P');
  assert.equal(perp.contracts, 0.061);
  assert.equal(perp.totalRisk, 61);
});

test('floorToStep has no float noise', () => {
  assert.equal(R.floorToStep(0.1, 0.00001), 0.1);
  assert.equal(R.floorToStep(0.3, 0.1), 0.3); // 0.3/0.1 = 2.9999999999999996 in floating point
  assert.equal(R.floorToStep(2.4, 1), 2);
  assert.equal(R.floorToStep(0.0009, 0.001), 0);
  assert.equal(R.floorToStep(7, 0), 7);
});

test('warnings: risk above 2%, stop inside one tick, below minimum quantity', async () => {
  const hi = await run({ entry: 22000, stop: 21950, accountSize: 1_000_000, riskPct: 3 }, 'TMF1!');
  assert.equal(hi.contracts, 60); // 30,000 / 500
  assert.ok(hi.warnings.some((w) => w.includes('超過 2%')));
  // stop 0.5 pt away < tick 1: per contract 0.5 x 10 = 5
  const tick = await run({ entry: 22000, stop: 21999.5, accountSize: 1_000_000, riskPct: 1 }, 'TMF1!');
  assert.equal(tick.riskPerContract, 5);
  assert.ok(tick.warnings.some((w) => w.includes('小於一個 tick')));
  // exactly 2% is not "above 2%"
  const two = await run({ entry: 22000, stop: 21950, accountSize: 1_000_000, riskPct: 2 }, 'TMF1!');
  assert.ok(!two.warnings.some((w) => w.includes('超過 2%')));
  // BTC perp minimum notional 50 USDT: 0.001 BTC at 60,000 = 60 ok; 0.0009 would be 0
  const tiny = await run({ entry: 60000, stop: 59000, accountSize: 100, riskPct: 0.5 }, 'BINANCE:BTCUSDT.P');
  assert.equal(tiny.contracts, 0); // 0.5 / 1000 = 0.0005 < step 0.001
  assert.ok(tiny.warnings.some((w) => w.includes('低於最小單位')));
});

test('riskAmount wins over riskPct; fee raises per-contract risk; margin is user input only', async () => {
  const a = await run({ entry: 22000, stop: 21950, accountSize: 1_000_000, riskPct: 1, riskAmount: 5000 }, 'TMF1!');
  assert.equal(a.contracts, 10);
  assert.ok(a.warnings.some((w) => w.includes('採用 riskAmount')));
  // fee 20 round trip: 520 per contract; 10,000/520 = 19.23 -> 19; total 9,880
  const f = await run({ entry: 22000, stop: 21950, accountSize: 1_000_000, riskPct: 1, feePerContract: 20 }, 'TMF1!');
  assert.equal(f.contracts, 19);
  assert.equal(f.riskPerContract, 520);
  assert.equal(f.totalRisk, 9880);
  // user-supplied margin 60,000 x 20 = 1,200,000 > 1,000,000 account
  const m = await run({ entry: 22000, stop: 21950, accountSize: 1_000_000, riskPct: 1, marginPerContract: 60_000 }, 'TMF1!');
  assert.equal(m.margin.total, 1_200_000);
  assert.equal(m.margin.maxContractsByAccount, 16); // floor(1,000,000 / 60,000)
  assert.ok(m.warnings.some((w) => w.includes('保證金')));
  assert.ok(!m.warnings.some((w) => w.includes('未提供 marginPerContract')));
});

test('overrides: custom pointValue for an unknown symbol, currency mismatch warning', async () => {
  const unknown = await run({ entry: 100, stop: 95, accountSize: 10_000, riskPct: 1, pointValue: 2, qtyStep: 1 }, 'XYZ:FOO');
  // 5 x 2 = 10 per unit; budget 100 -> 10
  assert.equal(unknown.contracts, 10);
  assert.ok(unknown.warnings.some((w) => w.includes('自訂 pointValue')));
  const noSpec = await run({ entry: 100, stop: 95, accountSize: 10_000, riskPct: 1 }, 'XYZ:FOO');
  assert.ok(noSpec.error);
  const cur = await run({ entry: 22000, stop: 21950, accountSize: 1_000_000, riskPct: 1, currency: 'usd' }, 'TMF1!');
  assert.ok(cur.warnings.some((w) => w.includes('USD') && w.includes('TWD')));
});

test('input validation', async () => {
  assert.ok((await run({ entry: 100, stop: 100, accountSize: 1000, riskPct: 1 }, 'TX1!')).error);
  assert.ok((await run({ entry: 100, stop: 90, riskPct: 1 }, 'TX1!')).error); // no account
  assert.ok((await run({ entry: 100, stop: 90, accountSize: 1000 }, 'TX1!')).error); // no risk
  assert.ok((await run({ entry: 100, stop: 90, accountSize: 1000, riskPct: 150 }, 'TX1!')).error);
  assert.ok((await run({ entry: -1, stop: 90, accountSize: 1000, riskPct: 1 }, 'TX1!')).error);
  assert.ok((await run({ entry: '22000', stop: '21950', accountSize: '1000000', riskPct: '1' }, 'TMF1!')).contracts === 20); // numeric strings ok
});

test('symbol falls back to ctx.getSymbolInfo()', async () => {
  const ctx = { getSymbolInfo: async () => ({ symbol: 'TAIFEX:MTX1!', resolution: '15' }) };
  const r = await R.runTool('position_size', { entry: 22000, stop: 21900, accountSize: 500_000, riskPct: 1 }, ctx);
  assert.equal(r.spec, 'MTX');
  assert.equal(r.contracts, 1);
});

test('P3/P4 symbol_info: spec + session now (night, crossing midnight) + next settlement', async () => {
  // 2026-12-11 02:00 Taipei = 2026-12-10T18:00Z -> night session; next settlement 2026-12-16
  const r = await R.runTool('symbol_info', { symbol: 'TAIFEX:TMF1!', at: U('2026-12-10T18:00:00Z') }, {});
  assert.equal(r.id, 'TMF');
  assert.equal(r.pointValue, 10);
  assert.equal(r.tickSize, 1);
  assert.equal(r.tickValue, 10);
  assert.equal(r.currency, 'TWD');
  assert.equal(r.verified, true);
  assert.equal(r.session.inSession, true);
  assert.equal(r.session.name, 'night');
  assert.equal(r.session.localTime, '2026-12-11 02:00');
  assert.equal(r.session.endsAtLocal, '2026-12-11 05:00');
  assert.equal(r.settlement.date, '2026-12-16');
  assert.equal(r.settlement.daysAway, 5); // from local date 2026-12-11
  assert.ok(r.summary.includes('夜盤'));
  assert.ok(r.summary.includes('2026-12-16'));
});

test('symbol_info: January 2027 settlement, closed session shows next open, crypto has none', async () => {
  // Wed 2027-01-20 14:00 Taipei = 06:00Z : settlement day, between sessions
  const r = await R.runTool('symbol_info', { symbol: 'TX1!', at: U('2027-01-20T06:00:00Z') }, {});
  assert.equal(r.settlement.date, '2027-01-20');
  assert.equal(r.settlement.isToday, true);
  assert.equal(r.session.inSession, false);
  assert.equal(r.session.nextOpenLocal, '2027-01-20 15:00');
  const c = await R.runTool('symbol_info', { symbol: 'BINANCE:ETHUSDT.P' }, {});
  assert.equal(c.settlement, null);
  assert.equal(c.session.inSession, true);
  const bad = await R.runTool('symbol_info', { symbol: 'NASDAQ:AAPL' }, {});
  assert.ok(bad.error);
  const none = await R.runTool('symbol_info', {}, {});
  assert.ok(none.error);
});

test('symbol_info flags unverified specs', async () => {
  const r = await R.runTool('symbol_info', { symbol: 'CME_MINI:MNQ1!', at: U('2026-12-10T12:00:00Z') }, {});
  assert.equal(r.verified, false);
  assert.ok(r.warnings.some((w) => w.includes('未查證')));
  assert.equal(r.tickValue, 0.5); // 0.25 x 2
});

test('P4 contract: TOOL_DEFS shape, zh-TW descriptions, schema subset, compact JSON', async () => {
  const names = R.TOOL_DEFS.map((t) => t.name);
  assert.deepEqual(names, ['position_size', 'symbol_info']);
  const allowed = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
  for (const t of R.TOOL_DEFS) {
    assert.ok(/[一-鿿]/.test(t.description), t.name);
    assert.equal(t.parameters.type, 'object');
    assert.ok(Array.isArray(t.parameters.required));
    for (const [k, v] of Object.entries(t.parameters.properties)) {
      assert.ok(allowed.has(v.type), `${t.name}.${k}`);
      if (v.type === 'array') assert.ok(allowed.has(v.items.type));
    }
    assert.ok(!JSON.stringify(t).includes('$ref') && !JSON.stringify(t).includes('oneOf'));
    for (const req of t.parameters.required) assert.ok(req in t.parameters.properties);
  }
  const out = [
    await run({ entry: 22000, stop: 21950, accountSize: 1_000_000, riskPct: 1, targets: [22100, 22200, 22300, 22400, 22500, 22600] }, 'TMF1!'),
    await R.runTool('symbol_info', { symbol: 'TX1!', at: U('2026-12-16T02:00:00Z') }, {}),
    await R.runTool('symbol_info', { symbol: 'BYBIT:BTCUSDT.P' }, {}),
  ];
  for (const o of out) {
    assert.ok(JSON.stringify(o).length < 3000, `len ${JSON.stringify(o).length}`);
    assert.equal(typeof o.summary, 'string');
    assert.ok(Array.isArray(o.warnings));
    assert.ok(/[一-鿿]/.test(o.summary));
  }
  const unknown = await R.runTool('nope', {}, {});
  assert.ok(unknown.error);
});

test('F7 runTool tolerates args=null and ctx=null', async () => {
  const a = await R.runTool('position_size', null, null);
  assert.equal(typeof a, 'object');
  assert.ok(a.error);
  const b = await R.runTool('position_size', { entry: 100, stop: 99, accountSize: 100000, riskPct: 1 }, null);
  assert.equal(typeof b, 'object');
  const c = await R.runTool('nope', null, null);
  assert.equal(typeof c, 'object');
});

test('F8 a 100k-char symbol is not echoed back in full', async () => {
  const r = await R.runTool('position_size', { symbol: 'X'.repeat(100000), entry: 100, stop: 99, accountSize: 100000, riskPct: 1 }, {});
  assert.ok(JSON.stringify(r).length < 3000, `len ${JSON.stringify(r).length}`);
});
