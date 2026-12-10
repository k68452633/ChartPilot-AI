// impl24 symbols.js tests. Run: node --test tests/ext/analysis-symbols.test.mjs
// Every expected value was worked out by hand (calendar arithmetic in the comments), not by running the code.
import test from 'node:test';
import assert from 'node:assert/strict';

const S = await import('../../src/lib/analysis/symbols.js');
const U = (iso) => Math.floor(Date.parse(iso) / 1000); // Taipei = UTC+8, no DST

test('P2 nthWeekday: third Wednesday of 2026-12, 2027-01, 2027-02', () => {
  // 2026-12-01 is a Tuesday -> Wednesdays 2, 9, 16.
  assert.equal(S.nthWeekday(2026, 12, 3, 3), 16);
  // 2027-01-01 is a Friday -> Wednesdays 6, 13, 20.
  assert.equal(S.nthWeekday(2027, 1, 3, 3), 20);
  // 2027-02-01 is a Monday -> Wednesdays 3, 10, 17.
  assert.equal(S.nthWeekday(2027, 2, 3, 3), 17);
});

test('P2 TAIFEX settlement dates 2026-12 and 2027-01 (official: 第三個星期三)', () => {
  const dec = S.nextSettlement('2026-12-10', 'TX');
  assert.equal(dec.date, '2026-12-16');
  assert.equal(dec.daysAway, 6);
  assert.equal(dec.adjustedForHoliday, false);
  assert.equal(dec.contractMonth, '2026-12');
  const jan = S.nextSettlement('2026-12-17', 'TMF');
  assert.equal(jan.date, '2027-01-20');
  assert.equal(jan.daysAway, 34); // 14 days left in Dec after the 17th... Dec17->Jan20 = 14 + 20
  const today = S.nextSettlement('2027-01-20', 'MTX');
  assert.equal(today.date, '2027-01-20');
  assert.equal(today.isToday, true);
  assert.equal(S.nextSettlement('2027-01-21', 'TX').date, '2027-02-17');
});

test('P2 settlement rolls to next business day when the 3rd Wednesday is a TWSE holiday', () => {
  // 2026-02-18 (3rd Wed) is inside the 2026-02-16..20 Lunar New Year closure; 21/22 weekend -> Mon 02-23.
  const feb26 = S.nextSettlement('2026-02-01', 'TX');
  assert.equal(feb26.date, '2026-02-23');
  assert.equal(feb26.nominalDate, '2026-02-18');
  assert.equal(feb26.adjustedForHoliday, true);
  // 2027-09-15 (3rd Wed, Mid-Autumn) is a holiday -> Thu 2027-09-16.
  assert.equal(S.nextSettlement('2027-09-01', 'TX').date, '2027-09-16');
});

test('settlement: crypto and FX do not settle; unknown holiday years warn', () => {
  assert.equal(S.nextSettlement('2026-12-10', 'BINANCE:BTCUSDT'), null);
  assert.equal(S.nextSettlement('2026-12-10', 'EURUSD'), null);
  const far = S.nextSettlement('2029-03-01', 'TX');
  assert.equal(far.date, '2029-03-21'); // 2029-03-01 is Thursday -> Wednesdays 7, 14, 21
  assert.ok(far.warning && far.warning.includes('2027-12-31'));
});

test('settlement accepts unix seconds and uses the Taipei calendar day', () => {
  // 2026-12-15T17:00Z = 2026-12-16 01:00 Taipei -> already settlement day
  const r = S.nextSettlement(U('2026-12-15T17:00:00Z'), 'TX');
  assert.equal(r.date, '2026-12-16');
  assert.equal(r.isToday, true);
});

test('CME quarterly settlement is third Friday of Mar/Jun/Sep/Dec and flagged ASSUMED', () => {
  // 2026-12-01 is Tuesday -> Fridays 4, 11, 18.
  const r = S.nextSettlement('2026-12-10', 'ES');
  assert.equal(r.date, '2026-12-18');
  assert.equal(r.assumed, true);
  // 2026-12-19 -> next quarter 2027-03; 2027-03-01 is Monday -> Fridays 5, 12, 19.
  assert.equal(S.nextSettlement('2026-12-19', 'NQ').date, '2027-03-19');
});

test('P3 TAIFEX day session 08:45-13:45 Taipei', () => {
  const at = (iso) => S.sessionOf(U(iso), 'TX');
  // 2026-12-10 is a Thursday. 08:44 Taipei = 00:44Z, 08:45 = 00:45Z, 13:44 = 05:44Z, 13:45 = 05:45Z.
  assert.equal(at('2026-12-10T00:44:00Z').inSession, false);
  assert.equal(at('2026-12-10T00:45:00Z').name, 'day');
  assert.equal(at('2026-12-10T05:44:00Z').name, 'day');
  const gap = at('2026-12-10T05:45:00Z');
  assert.equal(gap.inSession, false);
  assert.equal(gap.name, 'closed');
  assert.equal(gap.nextOpen, U('2026-12-10T07:00:00Z')); // 15:00 Taipei
  assert.equal(gap.nextOpenName, 'night');
});

test('P3 night session 15:00-05:00 crosses midnight', () => {
  const at = (iso) => S.sessionOf(U(iso), 'TMF');
  assert.equal(at('2026-12-10T06:59:00Z').inSession, false); // 14:59 Taipei
  assert.equal(at('2026-12-10T07:00:00Z').name, 'night'); // 15:00
  assert.equal(at('2026-12-10T15:59:00Z').name, 'night'); // 23:59
  const after = at('2026-12-10T18:00:00Z'); // 2026-12-11 02:00 Taipei, after midnight
  assert.equal(after.inSession, true);
  assert.equal(after.name, 'night');
  assert.equal(after.localTime, '2026-12-11 02:00');
  assert.equal(after.startsAt, U('2026-12-10T07:00:00Z'));
  assert.equal(after.endsAt, U('2026-12-10T21:00:00Z')); // 05:00 on the 11th
  const end = at('2026-12-10T21:00:00Z'); // 05:00 exactly: closed
  assert.equal(end.inSession, false);
  assert.equal(end.nextOpen, U('2026-12-11T00:45:00Z')); // Friday 08:45
  assert.equal(end.nextOpenName, 'day');
});

test('P3 weekend: Friday night session runs into Saturday 05:00, then closed until Monday 08:45', () => {
  // Friday 2026-12-11. Saturday 02:00 Taipei = 2026-12-11T18:00Z -> still Friday night session.
  assert.equal(S.sessionOf(U('2026-12-11T18:00:00Z'), 'TX').name, 'night');
  // Saturday 06:00 Taipei = 22:00Z -> closed, next open Monday 2026-12-14 08:45 = 00:45Z.
  const sat = S.sessionOf(U('2026-12-11T22:00:00Z'), 'TX');
  assert.equal(sat.inSession, false);
  assert.equal(sat.nextOpen, U('2026-12-14T00:45:00Z'));
  // Sunday 02:00 Taipei = 2026-12-12T18:00Z: nothing starts on Saturday -> closed.
  assert.equal(S.isInSession(U('2026-12-12T18:00:00Z'), 'TX'), false);
});

test('P3 holiday: no day session on 2026-12-25 (Friday, 行憲紀念日)', () => {
  // 10:00 Taipei = 02:00Z
  const r = S.sessionOf(U('2026-12-25T02:00:00Z'), 'TX');
  assert.equal(r.inSession, false);
  // next open skips the weekend: Monday 2026-12-28 08:45 Taipei
  assert.equal(r.nextOpen, U('2026-12-28T00:45:00Z'));
});

test('P3 settlement day is flagged (day session ends 13:30, no night)', () => {
  const r = S.sessionOf(U('2026-12-16T02:00:00Z'), 'TX'); // Wed 2026-12-16 10:00 Taipei
  assert.equal(r.inSession, true);
  assert.equal(r.settlementDay, true);
  assert.ok(r.note.includes('13:30'));
  assert.equal(S.sessionOf(U('2026-12-09T02:00:00Z'), 'TX').settlementDay, undefined);
});

test('P3 crypto is always in session; CME Globex break 16:00-17:00 Chicago (ASSUMED hours)', () => {
  const c = S.sessionOf(U('2026-12-12T03:00:00Z'), 'BINANCE:BTCUSDT'); // a Saturday
  assert.equal(c.inSession, true);
  assert.equal(c.name, '24/7');
  // Thu 2026-12-10 16:30 CST = 22:30Z -> maintenance break
  assert.equal(S.isInSession(U('2026-12-10T22:30:00Z'), 'ES'), false);
  // 17:00 CST = 23:00Z -> open again
  assert.equal(S.isInSession(U('2026-12-10T23:00:00Z'), 'ES'), true);
  // Sunday 2026-12-13 16:00 CST = 22:00Z: not open until 17:00 CST
  assert.equal(S.isInSession(U('2026-12-13T22:00:00Z'), 'ES'), false);
  assert.equal(S.isInSession(U('2026-12-13T23:00:00Z'), 'ES'), true);
});

test('P4 spec values: official TAIFEX point values and ticks', () => {
  // https://www.taifex.com.tw/cht/2/tX : 指數乘上新臺幣200元; mTX: 50元; tMF: 10元; 最小升降單位 指數1點
  for (const [sym, pv] of [['TX', 200], ['MTX', 50], ['TMF', 10]]) {
    const s = S.lookupSymbol(sym).spec;
    assert.equal(s.pointValue, pv, sym);
    assert.equal(s.tickSize, 1);
    assert.equal(s.currency, 'TWD');
    assert.deepEqual(s.assumed, []);
  }
  // TE: tick 0.05 pt = TWD 200 with x4000; TF: tick 0.2 pt = TWD 200 with x1000 (tE / tF pages)
  const te = S.lookupSymbol('TE').spec;
  assert.equal(Math.round(te.tickSize * te.pointValue), 200);
  const tf = S.lookupSymbol('TF').spec;
  assert.equal(Math.round(tf.tickSize * tf.pointValue), 200);
});

test('symbol resolution: TradingView forms, continuous contracts, venues', () => {
  const id = (s) => S.lookupSymbol(s).spec?.id;
  assert.equal(id('TAIFEX:TX1!'), 'TX');
  assert.equal(id('TAIFEX:MTX1!'), 'MTX');
  assert.equal(id('TMF1!'), 'TMF');
  assert.equal(id('TAIFEX:TXFA6'), 'TX'); // TXF alias + month code
  assert.equal(id('CME_MINI:MES1!'), 'MES');
  assert.equal(id('CME_MINI:MNQZ2026'), 'MNQ');
  assert.equal(id('BINANCE:BTCUSDT'), 'BTCUSDT');
  assert.equal(id('BINANCE:BTCUSDT.P'), 'BTCUSDT.P');
  assert.equal(id('OANDA:EURUSD'), 'EURUSD');
  assert.equal(S.lookupSymbol('NASDAQ:AAPL').found, false);
  assert.equal(S.lookupSymbol('').found, false);
  // MES must not be swallowed by the shorter ES alias
  assert.equal(id('MES1!'), 'MES');
  assert.equal(id('ES1!'), 'ES');
});

test('crypto specs match Binance exchangeInfo (2026-12-10) and flag other venues / unknown coins', () => {
  const spot = S.lookupSymbol('BINANCE:BTCUSDT').spec;
  assert.equal(spot.tickSize, 0.01);
  assert.equal(spot.qtyStep, 0.00001);
  assert.equal(spot.kind, 'crypto-spot');
  const perp = S.lookupSymbol('BINANCE:BTCUSDT.P').spec;
  assert.equal(perp.tickSize, 0.1);
  assert.equal(perp.qtyStep, 0.001);
  assert.equal(perp.minNotional, 50);
  const other = S.lookupSymbol('BYBIT:BTCUSDT');
  assert.ok(other.warnings.length > 0);
  assert.ok(other.spec.assumed.includes('tickSize'));
  const doge = S.lookupSymbol('BINANCE:DOGEUSDT').spec;
  assert.equal(doge.tickSize, null);
  assert.ok(doge.assumed.includes('qtyStep'));
});

test('ASSUMED values are always listed (CME / FX), never silently trusted', () => {
  for (const sym of ['ES', 'MES', 'NQ', 'MNQ']) {
    const s = S.lookupSymbol(sym).spec;
    assert.ok(s.assumed.includes('pointValue'), sym);
    assert.equal(S.describeSpec(s).verified, false);
  }
  const es = S.lookupSymbol('ES').spec;
  assert.equal(es.pointValue * es.tickSize, 12.5);
  assert.equal(S.describeSpec(S.lookupSymbol('TX').spec).verified, true);
  assert.equal(S.describeSpec(S.lookupSymbol('EURUSD').spec).verified, false);
});

test('no margin numbers are invented in any spec', () => {
  for (const s of S.listSpecs()) {
    assert.ok(!('margin' in s) && !('initialMargin' in s) && !('maintenanceMargin' in s), s.id);
  }
});

test('weekly option expiries: Wednesday and Friday', () => {
  // Thu 2026-12-10 -> Friday 12-11, Wednesday 12-16
  const w = S.nextWeeklyOptionExpiries('2026-12-10');
  assert.equal(w.friday.date, '2026-12-11');
  assert.equal(w.wednesday.date, '2026-12-16');
  // Friday 2026-12-25 is a holiday -> rolls to Monday 12-28 (ASSUMED rule, flagged)
  const x = S.nextWeeklyOptionExpiries('2026-12-22');
  assert.equal(x.friday.date, '2026-12-28');
  assert.equal(x.friday.adjustedForHoliday, true);
  assert.deepEqual(x.assumed, ['holidayRollForWeekly']);
});

test('time helpers', () => {
  assert.equal(S.dowOf('2026-12-10'), 4);
  assert.equal(S.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(S.localToUnix('2026-12-10', '08:45', 'Asia/Taipei'), U('2026-12-10T00:45:00Z'));
  assert.equal(S.localToUnix('2026-12-10', '17:00', 'America/Chicago'), U('2026-12-10T23:00:00Z'));
  assert.equal(S.localToUnix('2026-07-10', '17:00', 'America/Chicago'), U('2026-07-10T22:00:00Z')); // CDT
  assert.equal(S.toUnixSec(1_800_000_000_000), 1_800_000_000);
  assert.equal(S.toUnixSec('nonsense'), null);
  assert.equal(S.isTaiwanHoliday('2026-12-25'), true);
  assert.equal(S.isTaiwanBusinessDay('2026-12-24'), true);
});

test('P4 module contract: TOOL_DEFS array + runTool', async () => {
  assert.ok(Array.isArray(S.TOOL_DEFS));
  const r = await S.runTool('anything', {}, {});
  assert.ok(typeof r.error === 'string');
});
