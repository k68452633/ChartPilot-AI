import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as K from '../../src/lib/analysis/calendar.js';
import { clearCache } from '../../src/lib/analysis/crypto.js';

const FX = (n) => fs.readFileSync(new URL(`./fixtures/analysis/${n}.json`, import.meta.url), 'utf8');
const FXJ = (n) => JSON.parse(FX(n));

// 2026-12-07 20:00 UTC == 2026-12-08 04:00 Asia/Taipei (fixture week of 2026-12-07)
const NOW_MS = Date.parse('2026-12-07T20:00:00Z');
// 2026-12-10 15:30 UTC == 2026-12-10 23:30 Taipei
const NOW_HOL = Date.parse('2026-12-10T15:30:00Z');

beforeEach(() => clearCache());

function res(body, status = 200) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
}

function mkCtx(now, over = {}) {
  const calls = [];
  return {
    now: () => now,
    retryDelayMs: 1,
    calls,
    fetch: async (url) => {
      calls.push(String(url));
      if (String(url).includes('faireconomy')) return res(FX('ff_calendar'));
      if (String(url).includes('holidaySchedule')) return res(FX('twse'));
      return res('nf', 404);
    },
    ...over,
  };
}

// ---------------------------------------------------------------------------
// time helpers
// ---------------------------------------------------------------------------

test('C2 toTaipei / taipeiDate / weekday / addDays', () => {
  assert.equal(K.toTaipei(Date.parse('2026-12-07T20:00:00Z')), '2026-12-08 04:00');
  assert.equal(K.toTaipei(Date.parse('2026-12-31T16:00:00Z')), '2027-01-01 00:00');
  assert.equal(K.toTaipei(Date.parse('2026-12-31T15:59:00Z')), '2026-12-31 23:59');
  assert.equal(K.taipeiDate(Date.parse('2026-06-30T17:00:00Z')), '2026-07-01');
  assert.equal(K.isoWeekday('2026-12-10'), 4); // Thursday
  assert.equal(K.isoWeekday('2026-12-12'), 6);
  assert.equal(K.isoWeekday('2026-12-13'), 0);
  assert.ok(Number.isNaN(K.isoWeekday('nope')));
  assert.equal(K.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(K.addDays('2027-03-01', -1), '2027-02-28');
  assert.equal(K.addDays('2028-02-28', 1), '2028-02-29');
});

// ---------------------------------------------------------------------------
// economic calendar: parsing / filtering (hand-computed from the fixture)
// ---------------------------------------------------------------------------

test('C2 parseFfEvents on the real weekly feed', () => {
  const ev = K.parseFfEvents(FXJ('ff_calendar'));
  assert.equal(ev.length, 13);
  for (let i = 1; i < ev.length; i++) assert.ok(ev[i].ms >= ev[i - 1].ms, 'sorted by time');
  const cash = ev.find((e) => e.title === 'Cash Rate');
  assert.equal(cash.ms, Date.parse('2026-12-08T03:30:00Z')); // 22:30 at UTC-5
  assert.equal(cash.country, 'AUD');
  assert.equal(cash.impact, 'High');
  assert.equal(cash.forecast, '4.85%');
  assert.equal(cash.previous, '4.85%');
  const waller = ev.find((e) => /Waller/.test(e.title));
  assert.equal(waller.ms, Date.parse('2026-12-11T19:00:00Z'));
  assert.equal(K.toTaipei(waller.ms), '2026-12-12 03:00');
  assert.equal(K.parseFfEvents({ error: 'rate limited' }), null);
  assert.equal(K.parseFfEvents('x'), null);
  assert.deepEqual(K.parseFfEvents([]), []);
  // junk rows are skipped
  const mixed = K.parseFfEvents([null, 5, { title: 'x', date: 'garbage', impact: 'High' }, { title: 'y', date: '2026-12-08T00:00:00Z', impact: 'Weird' }, { title: 'ok', country: 'usd', date: '2026-12-08T00:00:00Z', impact: 'High' }]);
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].country, 'USD');
});

test('C2 filterEvents: impact, window, countries', () => {
  const ev = K.parseFfEvents(FXJ('ff_calendar'));
  const titles = (arr) => arr.map((e) => e.title);
  const high = K.filterEvents(ev, { nowMs: NOW_MS, days: 7, minImpact: 'High' });
  assert.deepEqual(titles(high), ['Cash Rate', 'RBA Rate Statement', 'RBA Press Conference', 'Official Cash Rate']);
  const med = K.filterEvents(ev, { nowMs: NOW_MS, days: 7, minImpact: 'Medium' });
  assert.equal(med.length, 7); // 4 high + Bessent, Lagarde, Waller
  const low = K.filterEvents(ev, { nowMs: NOW_MS, days: 7, minImpact: 'Low' });
  assert.equal(low.length, 7, 'past low events and the Holiday row are excluded; no future Low rows in this week');
  assert.ok(!low.some((e) => e.impact === 'Holiday'));
  // events before now are excluded
  assert.ok(!med.some((e) => e.title === 'ECB President-Designate Hernandez de Cos Speaks'));
  // window: 1 day -> only the first 24 h
  const day1 = K.filterEvents(ev, { nowMs: NOW_MS, days: 1, minImpact: 'High' });
  assert.deepEqual(titles(day1), ['Cash Rate', 'RBA Rate Statement', 'RBA Press Conference']);
  // exact boundary: event at now + 1 day is excluded (half-open window)
  const edge = [{ title: 'edge', country: 'USD', impact: 'High', forecast: '', previous: '', ms: NOW_MS + 86400000 }];
  assert.equal(K.filterEvents(edge, { nowMs: NOW_MS, days: 1, minImpact: 'High' }).length, 0);
  assert.equal(K.filterEvents(edge, { nowMs: NOW_MS + 1, days: 1, minImpact: 'High' }).length, 1);
  // countries
  const usd = K.filterEvents(ev, { nowMs: NOW_MS, days: 7, minImpact: 'Medium', countries: ['USD'] });
  assert.deepEqual(titles(usd), ['Treasury Sec Bessent Speaks', 'FOMC Member Waller Speaks']);
  assert.equal(K.filterEvents(ev, { nowMs: NOW_MS, days: 7, minImpact: 'High', countries: ['JPY'] }).length, 0);
});

test('C2 normalizeCountries / normalizeImpact', () => {
  assert.deepEqual(K.normalizeCountries('us, jp'), ['USD', 'JPY']);
  assert.deepEqual(K.normalizeCountries(['USD', 'usd', 'EU', 'tw']), ['USD', 'EUR', 'TWD']);
  assert.deepEqual(K.normalizeCountries('US；JP、CN'.replace('；', ',')), ['USD', 'JPY', 'CNY']);
  assert.deepEqual(K.normalizeCountries(''), []);
  assert.deepEqual(K.normalizeCountries(undefined), []);
  assert.deepEqual(K.normalizeCountries([null, '', ' ']), []);
  assert.equal(K.normalizeImpact('high'), 'High');
  assert.equal(K.normalizeImpact('MEDIUM'), 'Medium');
  assert.equal(K.normalizeImpact('低'), 'Low');
  assert.equal(K.normalizeImpact('urgent'), null);
  assert.equal(K.normalizeImpact(undefined), null);
});

test('C2 economic_calendar default (High, 7 days) on fixture: hand-computed values', async () => {
  const ctx = mkCtx(NOW_MS);
  const r = await K.runTool('economic_calendar', {}, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.timezone, 'Asia/Taipei');
  assert.equal(r.now, '2026-12-08 04:00');
  assert.equal(r.minImpact, 'High');
  assert.equal(r.days, 7);
  assert.equal(r.total, 4);
  assert.equal(r.next24hCount, 3);
  assert.deepEqual(r.events.map((e) => [e.time, e.country, e.title]), [
    ['12-08 11:30', 'AUD', 'Cash Rate'],
    ['12-08 11:30', 'AUD', 'RBA Rate Statement'],
    ['12-08 12:30', 'AUD', 'RBA Press Conference'],
    ['12-09 09:00', 'NZD', 'Official Cash Rate'],
  ]);
  assert.equal(r.events[0].forecast, '4.85%');
  assert.equal(r.events[0].previous, '4.85%');
  assert.equal(r.events[0].hoursUntil, 7.5);
  assert.equal(r.events[0].in24h, true);
  assert.equal(r.events[3].hoursUntil, 29);
  assert.equal(r.events[3].in24h, undefined);
  assert.deepEqual(r.nextHighImpact, { time: '12-08 11:30', country: 'AUD', title: 'Cash Rate', hoursUntil: 7.5 });
  assert.match(r.summary, /4 則高影響事件/);
  assert.match(r.summary, /24 小時內 3 則/);
  assert.ok(r.warnings.some((w) => /只涵蓋本週/.test(w)));
  assert.ok(JSON.stringify(r).length < 3000);
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0], 'https://nfs.faireconomy.media/ff_calendar_thisweek.json');
});

test('C2 economic_calendar args: minImpact, days, countries, bad values', async () => {
  const ctx = mkCtx(NOW_MS);
  const m = await K.runTool('economic_calendar', { minImpact: 'Medium', days: 3 }, ctx);
  assert.equal(m.total, 6); // 4 high + Bessent (Dec 8 22:30 TPE) + Lagarde (Dec 9 17:10 TPE); Waller is >3 days
  assert.equal(m.next24hCount, 4);
  assert.equal(m.events[3].country, 'USD');
  assert.equal(m.events[3].time, '12-08 22:30');
  assert.equal(m.events[3].hoursUntil, 18.5);

  const c = await K.runTool('economic_calendar', { countries: 'US,JP', minImpact: 'Low' }, ctx);
  assert.equal(c.total, 2);
  assert.deepEqual(c.events.map((e) => e.title), ['Treasury Sec Bessent Speaks', 'FOMC Member Waller Speaks']);
  assert.equal(c.nextHighImpact, undefined);

  const none = await K.runTool('economic_calendar', { countries: ['JPY'] }, ctx);
  assert.equal(none.ok, true);
  assert.equal(none.total, 0);
  assert.deepEqual(none.events, []);
  assert.match(none.summary, /沒有符合條件/);

  const tw = await K.runTool('economic_calendar', { countries: ['TW'] }, ctx);
  assert.ok(tw.warnings.some((w) => /不含台灣/.test(w)));

  // days clamped to 1..14, junk -> default 7
  assert.equal((await K.runTool('economic_calendar', { days: 99 }, ctx)).days, 14);
  assert.equal((await K.runTool('economic_calendar', { days: 0 }, ctx)).days, 7);
  assert.equal((await K.runTool('economic_calendar', { days: 'x' }, ctx)).days, 7);
  assert.equal((await K.runTool('economic_calendar', { days: 2.9 }, ctx)).days, 2);

  const bad = await K.runTool('economic_calendar', { minImpact: 'urgent' }, ctx);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /minImpact/);
});

test('C2 economic_calendar: window after the feed week gets the coverage warning, empty list', async () => {
  const later = Date.parse('2026-12-20T00:00:00Z');
  const r = await K.runTool('economic_calendar', { days: 3 }, mkCtx(later));
  assert.equal(r.ok, true);
  assert.equal(r.total, 0);
  assert.ok(r.warnings.some((w) => /只涵蓋本週/.test(w)));
});

test('C2 economic_calendar: output budget trims least important events first', () => {
  const events = [];
  for (let i = 0; i < 60; i++) {
    events.push({
      title: `Very long event title number ${i} that goes on and on`, country: 'USD', impact: i % 5 === 0 ? 'High' : 'Medium',
      forecast: '1.234%', previous: '1.111%', ms: NOW_MS + (i + 1) * 3600000,
    });
  }
  const r = K.buildCalendarResult(events, { nowMs: NOW_MS, days: 7, minImpact: 'Medium', countries: [] });
  assert.ok(JSON.stringify(r).length <= 2900, String(JSON.stringify(r).length));
  assert.ok(r.truncated > 0);
  assert.equal(r.total, 60, 'total still reports the real count');
  assert.ok(r.events.length < 60);
  const highKept = r.events.filter((e) => e.impact === 'High').length;
  assert.equal(highKept, 12, 'all 12 High events survive, Medium ones are dropped first');
});

test('C3 economic_calendar network failures: clean errors, stale cache', async () => {
  const r500 = await K.runTool('economic_calendar', {}, mkCtx(NOW_MS, { fetch: async () => res('boom', 500) }));
  assert.equal(r500.ok, false);
  assert.match(r500.error, /無法取得經濟日曆/);
  assert.match(r500.error, /500/);

  clearCache();
  const html = await K.runTool('economic_calendar', {}, mkCtx(NOW_MS, { fetch: async () => res('<html>Request Denied</html>') }));
  assert.equal(html.ok, false);
  assert.match(html.error, /JSON/);

  clearCache();
  const obj = await K.runTool('economic_calendar', {}, mkCtx(NOW_MS, { fetch: async () => res({ message: 'too many requests' }) }));
  assert.equal(obj.ok, false);
  assert.match(obj.error, /格式異常/);

  clearCache();
  const lim = await K.runTool('economic_calendar', {}, mkCtx(NOW_MS, { fetch: async () => res('', 429) }));
  assert.equal(lim.ok, false);
  assert.match(lim.error, /429/);

  clearCache();
  const to = await K.runTool('economic_calendar', {}, mkCtx(NOW_MS, { timeoutMs: 15, fetch: () => new Promise(() => {}) }));
  assert.equal(to.ok, false);
  assert.match(to.error, /逾時/);

  // stale: first call fills the cache, then the cache expires (31 min) and the network is down
  clearCache();
  let t = NOW_MS;
  let down = false;
  const ctx = { now: () => t, retryDelayMs: 1, fetch: async () => { if (down) throw new Error('offline'); return res(FX('ff_calendar')); } };
  assert.equal((await K.runTool('economic_calendar', {}, ctx)).ok, true);
  t += 20 * 60000;
  down = true;
  const cached = await K.runTool('economic_calendar', {}, ctx);
  assert.equal(cached.ok, true);
  assert.ok(!(cached.warnings || []).some((w) => /過期/.test(w)), 'inside the 30 min ttl: plain cache hit');
  t += 11 * 60000; // 31 min after first fetch
  const stale = await K.runTool('economic_calendar', {}, ctx);
  assert.equal(stale.ok, true);
  assert.ok(stale.warnings.some((w) => /過期/.test(w)));
});

test('C3 calendar caching: second call within 30 min does not refetch', async () => {
  const ctx = mkCtx(NOW_MS);
  await K.runTool('economic_calendar', {}, ctx);
  await K.runTool('economic_calendar', { minImpact: 'Low', days: 3 }, ctx);
  assert.equal(ctx.calls.length, 1);
});

// ---------------------------------------------------------------------------
// TWSE holidays
// ---------------------------------------------------------------------------

test('C2 rocToIso', () => {
  assert.equal(K.rocToIso('1160101'), '2027-01-01');
  assert.equal(K.rocToIso('1151231'), '2026-12-31');
  assert.equal(K.rocToIso('990101'), '2010-01-01');
  assert.equal(K.rocToIso(1160101), '2027-01-01');
  for (const bad of ['', null, undefined, 'abc', '11601', '11601011', '1161301', '1160132', '1160231', '1160100']) {
    assert.equal(K.rocToIso(bad), null, String(bad));
  }
});

test('C2 parseTwseHolidays on the real feed', () => {
  const rows = K.parseTwseHolidays(FXJ('twse'));
  assert.equal(rows.length, 29);
  assert.equal(rows[0].date, '2027-01-01');
  assert.equal(rows[0].closed, true);
  assert.equal(rows[0].weekday, '五');
  assert.equal(rows[rows.length - 1].date, '2027-12-31');
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i].date >= rows[i - 1].date);
  const notes = rows.filter((r) => !r.closed);
  assert.deepEqual(notes.map((r) => r.date), ['2027-01-04', '2027-02-01', '2027-02-11']);
  assert.ok(rows.every((r) => !/<br/i.test(r.description)));
  assert.equal(K.parseTwseHolidays({}), null);
  assert.deepEqual(K.parseTwseHolidays([{ Date: 'bad', Name: 'x' }, null]), []);
});

test('C2 weekday helpers: isTwTradingDay / nextTradingDay (weekends + holidays)', () => {
  const closed = new Set(['2027-02-04', '2027-02-05', '2027-02-08', '2027-02-09', '2027-02-10']);
  assert.equal(K.isTwTradingDay('2027-02-03', closed), true); // Wednesday
  assert.equal(K.isTwTradingDay('2027-02-06', closed), false); // Saturday
  assert.equal(K.isTwTradingDay('2027-02-07', closed), false); // Sunday
  assert.equal(K.isTwTradingDay('2027-02-04', closed), false); // closed Thursday
  assert.equal(K.isTwTradingDay('nope', closed), false);
  assert.equal(K.nextTradingDay('2027-02-03', closed), '2027-02-11'); // skips the whole 7-day closure
  assert.equal(K.nextTradingDay('2027-02-11', closed, { inclusive: true }), '2027-02-11');
  assert.equal(K.nextTradingDay('2027-02-04', closed, { inclusive: true }), '2027-02-11');
  assert.equal(K.nextTradingDay('2026-12-10', new Set()), '2026-12-11'); // Thu -> Fri
  assert.equal(K.nextTradingDay('2026-12-11', new Set()), '2026-12-14'); // Fri -> Mon
  assert.equal(K.nextTradingDay('2026-12-12', new Set()), '2026-12-14'); // Sat -> Mon
  assert.equal(K.nextTradingDay('garbage', new Set()), null);
});

test('C2 mergeClosedRanges', () => {
  const rows = K.parseTwseHolidays(FXJ('twse'));
  const m = K.mergeClosedRanges(rows);
  const cny = m.find((r) => /農曆除夕及春節/.test(r.name));
  assert.deepEqual([cny.from, cny.to, cny.days], ['2027-02-04', '2027-02-10', 7]);
  assert.equal(m.reduce((s, r) => s + r.days, 0), 26); // 29 rows - 3 trading-day notes
  assert.equal(m.length, 13);
  assert.equal(m[0].from, '2027-01-01');
  assert.equal(m[0].days, 1);
});

test('C2 tw_market_holidays: year 2027 on the real feed (hand-computed)', async () => {
  const ctx = mkCtx(NOW_HOL);
  const r = await K.runTool('tw_market_holidays', { year: 2027 }, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.year, 2027);
  assert.equal(r.today, '2026-12-10');
  assert.equal(r.todayIsTradingDay, true); // Thursday
  assert.equal(r.nextTradingDay, '2026-12-11'); // Friday
  assert.deepEqual(r.nextClosure, { date: '2027-01-01', name: '中華民國開國紀念日' });
  assert.deepEqual(r.availableYears, [2027]);
  assert.equal(r.closedCount, 26);
  assert.equal(r.closed.length, 13);
  assert.ok(r.closed.some((c) => /^2027-02-04~02-10 農曆除夕及春節\(7天\)$/.test(c)));
  assert.ok(r.closed.some((c) => c.startsWith('2027-01-01(五)')));
  assert.equal(r.tradingNotes.length, 3);
  assert.match(r.summary, /2027 年休市日共 26 天/);
  assert.match(r.summary, /下一個交易日是 2026-12-11/);
  assert.ok(JSON.stringify(r).length < 3000, String(JSON.stringify(r).length));
  assert.equal(ctx.calls[0], 'https://openapi.twse.com.tw/v1/holidaySchedule/holidaySchedule');
  // the 2026 default has no data yet: warning, no closed list
  assert.ok(r.warnings.some((w) => /下一交易日 2026-12-11/.test(w)));
});

test('C2 tw_market_holidays: default year (this year) has no data -> warning, weekend-only logic', async () => {
  const r = await K.runTool('tw_market_holidays', {}, mkCtx(NOW_HOL));
  assert.equal(r.ok, true);
  assert.equal(r.year, 2026);
  assert.equal(r.closedCount, 0);
  assert.deepEqual(r.closed, []);
  assert.ok(r.warnings.some((w) => /尚未提供 2026 年/.test(w)));
  // Friday evening in Taipei -> next trading day is Monday
  const fri = Date.parse('2026-12-11T10:00:00Z'); // Fri 18:00 TPE
  const r2 = await K.runTool('tw_market_holidays', {}, mkCtx(fri));
  assert.equal(r2.today, '2026-12-11');
  assert.equal(r2.todayIsTradingDay, true);
  assert.equal(r2.nextTradingDay, '2026-12-14');
  // Saturday in Taipei
  const sat = Date.parse('2026-12-12T02:00:00Z');
  const r3 = await K.runTool('tw_market_holidays', {}, mkCtx(sat));
  assert.equal(r3.todayIsTradingDay, false);
  assert.equal(r3.nextTradingDay, '2026-12-14');
});

test('C2 tw_market_holidays: next trading day across the Lunar New Year closure uses the feed', async () => {
  const jan = Date.parse('2027-02-01T04:00:00Z'); // Mon 12:00 TPE = the feed's last trading day before the break (02-02..02-03 settlement-only, 02-04..02-10 holiday)
  const r = await K.runTool('tw_market_holidays', { year: 2027 }, mkCtx(jan));
  assert.equal(r.today, '2027-02-01');
  assert.equal(r.todayIsTradingDay, true);
  assert.equal(r.nextTradingDay, '2027-02-11');
  assert.equal(r.nextClosure.date, '2027-02-02');
  assert.match(r.nextClosure.name, /市場無交易/);
  assert.equal(r.warnings, undefined, 'data exists for 2027: no coverage warning');
  // a closed weekday itself
  const ny = Date.parse('2026-12-31T16:30:00Z'); // 2027-01-01 00:30 TPE
  const r2 = await K.runTool('tw_market_holidays', { year: 2027 }, mkCtx(ny));
  assert.equal(r2.today, '2027-01-01');
  assert.equal(r2.todayIsTradingDay, false);
  assert.equal(r2.nextTradingDay, '2027-01-04'); // Fri holiday -> weekend -> Mon
});

test('C3 tw_market_holidays: bad year, network failures, bad JSON', async () => {
  const ctx = mkCtx(NOW_HOL);
  const bad = await K.runTool('tw_market_holidays', { year: 1850 }, ctx);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /年份/);
  assert.equal(ctx.calls.length, 0, 'bad args never hit the network');

  const down = await K.runTool('tw_market_holidays', {}, mkCtx(NOW_HOL, { fetch: async () => res('', 404) }));
  assert.equal(down.ok, false);
  assert.match(down.error, /無法取得證交所休市日/);

  clearCache();
  const html = await K.runTool('tw_market_holidays', {}, mkCtx(NOW_HOL, { fetch: async () => res('<html>Request Denied</html>') }));
  assert.equal(html.ok, false);
  assert.match(html.error, /JSON/);

  clearCache();
  const notArr = await K.runTool('tw_market_holidays', {}, mkCtx(NOW_HOL, { fetch: async () => res({ a: 1 }) }));
  assert.equal(notArr.ok, false);
  assert.match(notArr.error, /格式異常/);

  clearCache();
  const to = await K.runTool('tw_market_holidays', {}, mkCtx(NOW_HOL, { timeoutMs: 15, fetch: () => new Promise(() => {}) }));
  assert.equal(to.ok, false);
  assert.match(to.error, /逾時/);
});

// ---------------------------------------------------------------------------
// contract
// ---------------------------------------------------------------------------

test('C4 TOOL_DEFS contract + runTool never throws, never uses global fetch', async () => {
  assert.deepEqual(K.TOOL_DEFS.map((d) => d.name), ['economic_calendar', 'tw_market_holidays']);
  const allowed = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
  for (const d of K.TOOL_DEFS) {
    assert.match(d.name, /^[a-z][a-z0-9_]*$/);
    assert.match(d.description, /[一-鿿]/);
    assert.ok(d.description.length > 20 && d.description.length < 400);
    assert.equal(d.parameters.type, 'object');
    assert.ok(Array.isArray(d.parameters.required));
    for (const r of d.parameters.required) assert.ok(r in d.parameters.properties);
    for (const [k, p] of Object.entries(d.parameters.properties)) {
      assert.ok(allowed.has(p.type), `${d.name}.${k}`);
      if (p.type === 'array') assert.ok(allowed.has(p.items?.type));
    }
    assert.ok(!/\$ref|oneOf|anyOf|allOf/.test(JSON.stringify(d)));
  }
  assert.deepEqual(K.TOOL_DEFS[0].parameters.properties.minImpact.enum, ['High', 'Medium', 'Low']);
  assert.equal(K.runTool.constructor.name, 'AsyncFunction');

  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('global fetch must not be used'); };
  try {
    const cases = [
      ['economic_calendar', {}, { fetch: () => { throw new Error('sync boom'); }, retryDelayMs: 1 }],
      ['tw_market_holidays', {}, { fetch: () => { throw new Error('sync boom'); }, retryDelayMs: 1 }],
      ['economic_calendar', null, undefined],
      ['tw_market_holidays', 'junk', null],
      ['economic_calendar', {}, {}],
      ['nope', {}, {}],
    ];
    for (const [name, args, ctx] of cases) {
      clearCache();
      const r = await K.runTool(name, args, ctx);
      assert.equal(typeof r, 'object');
      assert.equal(r.ok, false, `${name} ${JSON.stringify(args)}`);
      assert.match(r.error, /[一-鿿]/);
    }
    clearCache();
    const ok = await K.runTool('economic_calendar', {}, mkCtx(NOW_MS));
    assert.equal(ok.ok, true);
    assert.match(ok.summary, /[一-鿿]/);
    assert.deepEqual(JSON.parse(JSON.stringify(ok)), ok, 'plain JSON round-trips');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// fix33 regression (D4)
test('D4 zh country names, unknown filter warning, impact toString, long holiday name', () => {
  assert.deepEqual(K.normalizeCountries('美國'), ['USD']);
  assert.deepEqual(K.normalizeCountries(['歐元區']), ['EUR']);
  const ev = [['USD', 'x'], ['EUR', 'y'], ['GBP', 'z']].map(([country, title]) => ({ title, country, impact: 'High', date: '2026-12-14T13:30:00Z' }));
  const nowMs = Date.parse('2026-12-13T00:00:00Z');
  const run = (cs) => K.buildCalendarResult(K.parseFfEvents(ev), { nowMs, days: 7, minImpact: 'Low', countries: K.normalizeCountries(cs) });
  const us = run(['美國']);
  assert.deepEqual(us.events.map((e) => e.country), ['USD']);
  assert.ok(!us.warnings.some((w) => /無法辨識/.test(w)));
  const eu = run('歐元區');
  assert.deepEqual(eu.events.map((e) => e.country), ['EUR']);
  const bad = run(['火星']);
  assert.equal(bad.events.length, 0);
  assert.ok(bad.warnings.some((w) => /無法辨識/.test(w)), 'unknown filter warns');
  assert.equal(K.parseFfEvents([{ title: 'q', country: 'USD', impact: 'toString', date: '2026-12-14T13:30:00Z' }]).length, 0);
  const name = '中華民國開國紀念日及補假三天測試名稱很長的假日';
  assert.ok(name.length >= 20);
  const h = K.buildHolidayResult(K.parseTwseHolidays([{ Date: '1150101', Name: name, Weekday: '四', Description: '' }]), { year: 2026, nowMs: Date.parse('2025-12-20T00:00:00Z') });
  assert.ok(JSON.stringify(h).includes(name), 'long holiday name kept in full');
});
