// impl22: src/lib/analysis/waves.js. Run: node --test tests/ext/analysis-waves.test.mjs
// Every expected number below was computed by hand (steps in the comments), not by running the code.
import test from 'node:test';
import assert from 'node:assert/strict';

const W = await import('../../src/lib/analysis/waves.js');

const near = (a, b, eps = 1e-6, msg = '') => assert.ok(Math.abs(a - b) <= eps, `${msg} expected ${b}, got ${a}`);
const T0 = 1704067200; // 2024-01-01T00:00:00Z, a Monday
const H = 3600;
// points with times 1h apart unless given
const mk = (prices, labels, dt = H) => prices.map((price, i) => ({ label: labels[i], time: T0 + i * dt, price }));
const IMP = ['0', '1', '2', '3', '4', '5'];
const byId = (res, id) => [...res.hard, ...res.guide].find((r) => r.id === id);

// ------------------------------------------------------------------ W1: impulse hard rules
// V = valid up impulse. len1=10 len2=6.5 len3=26.5 len4=10 len5=20.
// retr2 = 6.5/10 = .65 ; retr4 = 10/26.5 = .3774 ; |diff| = .2726 >= .2 -> alternation ok
const V = [100, 110, 103.5, 130, 120, 140];

test('W1 valid impulse passes every rule, score 100', () => {
  const r = W.validateWaveCount(mk(V, IMP));
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'impulse');
  assert.equal(r.direction, 'up');
  assert.equal(r.valid, true);
  assert.equal(r.score, 100);
  assert.deepEqual(r.hard.map((x) => [x.id, x.pass]), [['S1', true], ['S2', true], ['H1', true], ['H2', true], ['H3', true]]);
  assert.deepEqual(r.guide.map((x) => [x.id, x.pass]), [['G1', true], ['G2', true], ['G3', true], ['G4', true], ['G5', true]]);
  near(r.measures.retr2, 0.65);
  near(r.measures.retr4, 0.377);
  assert.equal(r.measures.len3, 26.5);
  assert.ok(typeof r.summary === 'string' && r.summary.length > 5);
});

test('W1 mirrored (300 - price) down impulse is equally valid', () => {
  const r = W.validateWaveCount(mk(V.map((p) => 300 - p), IMP), { degree: 'Minor' });
  assert.equal(r.valid, true);
  assert.equal(r.direction, 'down');
  assert.equal(r.score, 100);
  assert.equal(r.degree, 'Minor');
});

test('W1 H1: W2 beyond W0 fails; exactly 100% retrace still passes', () => {
  // [100,110,98]: retr2 = (110-98)/10 = 1.2 > 1 -> fail. hard 2/3 pass, guides: G2 fails (0/1)
  // score = 100*(0.7*2/3 + 0.3*0) = 46.67 -> 47 (cap 49 not binding)
  const bad = W.validateWaveCount(mk([100, 110, 98], IMP));
  assert.equal(byId(bad, 'H1').pass, false);
  assert.equal(bad.valid, false);
  assert.equal(bad.score, 47);
  near(bad.measures.retr2, 1.2);
  // [100,110,100]: retr2 = 1 exactly -> pass
  const eq = W.validateWaveCount(mk([100, 110, 100], IMP));
  assert.equal(byId(eq, 'H1').pass, true);
  assert.equal(eq.valid, true);
  // down mirror of the failing case
  const badDown = W.validateWaveCount(mk([200, 190, 202], IMP));
  assert.equal(byId(badDown, 'H1').pass, false);
});

test('W1 H2: W3 shortest fails; W5 shortest passes; partial case is pending', () => {
  // [100,120,110,125,121,150]: len1=20 len3=15 len5=29 -> W3 shortest (15<20 and 15<29) -> fail
  const bad = W.validateWaveCount(mk([100, 120, 110, 125, 121, 150], IMP));
  assert.equal(byId(bad, 'H2').pass, false);
  assert.equal(byId(bad, 'H3').pass, true); // 121 > 120
  assert.equal(bad.valid, false);
  assert.ok(bad.score <= 49);
  // [100,120,110,125,121,131]: len5=10 < len3=15 -> W3 not shortest -> pass
  const ok = W.validateWaveCount(mk([100, 120, 110, 125, 121, 131], IMP));
  assert.equal(byId(ok, 'H2').pass, true);
  assert.equal(ok.valid, true);
  // only 0..4 given with len3=15 < len1=20: cannot decide yet -> pass null, still valid
  const part = W.validateWaveCount(mk([100, 120, 110, 125, 121], IMP));
  assert.equal(byId(part, 'H2').pass, null);
  assert.equal(part.valid, true);
  assert.ok(part.warnings.some((w) => w.includes('W5')));
  // 0..4 with len3 >= len1 -> pass true
  const part2 = W.validateWaveCount(mk([100, 110, 104, 130, 120], IMP));
  assert.equal(byId(part2, 'H2').pass, true);
});

test('W1 H3: W4 overlapping W1 fails; ending diagonal is flagged, not failed', () => {
  // [100,110,104,130,108]: p4=108 < p1=110 -> overlap; len3=26 > len1=10 -> not contracting -> fail
  const bad = W.validateWaveCount(mk([100, 110, 104, 130, 108], IMP));
  assert.equal(byId(bad, 'H3').pass, false);
  assert.equal(bad.valid, false);
  // equal to W1 end is touching, not overlapping
  const touch = W.validateWaveCount(mk([100, 110, 104, 130, 110], IMP));
  assert.equal(byId(touch, 'H3').pass, true);
  // diagonal: [100,120,108,118,111,120]: len1=20 len3=10 len5=9, p4=111<p1=120 overlap, 20>10>9 contracting
  const dg = W.validateWaveCount(mk([100, 120, 108, 118, 111, 120], IMP));
  const h3 = byId(dg, 'H3');
  assert.equal(h3.pass, true);
  assert.equal(h3.diagonal, true);
  assert.equal(byId(dg, 'H2').pass, true); // len3=10 > len5=9 -> not shortest
  assert.equal(dg.valid, true);
  assert.ok(dg.score <= 80);
  assert.ok(dg.warnings.some((w) => w.includes('楔形')));
  // contracting only up to W3 but W5 expands (len5=15 > len3=10): diagonal no longer fits -> fail
  const nd = W.validateWaveCount(mk([100, 120, 108, 118, 111, 126], IMP));
  assert.equal(byId(nd, 'H3').pass, false);
});

test('W1 S1/S2: time order and direction alternation', () => {
  const pts = mk(V, IMP);
  const swapped = pts.map((p, i) => (i === 3 ? { ...p, time: pts[2].time - 10 } : p));
  const t = W.validateWaveCount(swapped);
  assert.equal(byId(t, 'S1').pass, false);
  assert.equal(t.valid, false);
  assert.equal(t.hard.length, 2); // numeric rules are skipped when structure fails
  // W2 continues upward instead of retracing
  const d = W.validateWaveCount(mk([100, 110, 115, 130], IMP));
  assert.equal(byId(d, 'S2').pass, false);
  assert.equal(d.valid, false);
  assert.ok(d.score <= 49);
});

test('W1 guidelines: alternation, depth, truncation', () => {
  // [100,110,105,130,125,128]: retr2=.5 retr4=5/25=.2 (<0.236 -> G3 fail), |diff|=.3 -> G1 pass,
  // W5=128 < W3=130 -> truncated -> G5 fail. hard all pass.
  const r = W.validateWaveCount(mk([100, 110, 105, 130, 125, 128], IMP));
  assert.equal(r.valid, true);
  assert.equal(byId(r, 'G1').pass, true);
  assert.equal(byId(r, 'G3').pass, false);
  assert.equal(byId(r, 'G5').pass, false);
  // hard 5/5, guide 3/5 -> 100*(.7 + .3*.6) = 88
  assert.equal(r.score, 88);
  // same-depth W2/W4 -> no alternation: [100,110,105,130,117.5,...]: retr2 .5, retr4 12.5/25=.5
  const same = W.validateWaveCount(mk([100, 110, 105, 130, 117.5, 140], IMP));
  assert.equal(byId(same, 'G1').pass, false);
});

test('W1 label / input errors', () => {
  assert.equal(W.validateWaveCount(mk([100, 110], ['0', '1'])).ok, false); // need >= 3 points
  assert.equal(W.validateWaveCount(mk([100, 110, 104], ['0', '1', '3'])).ok, false); // missing 2
  assert.equal(W.validateWaveCount(mk([100, 110, 104], ['1', '2', '3'])).ok, false); // missing 0
  assert.equal(W.validateWaveCount(mk([100, 110, 104], ['0', '1', '1'])).ok, false); // duplicate
  assert.equal(W.validateWaveCount(mk([100, 110, 104, 120], ['0', '1', 'A', 'B'])).ok, false); // mixed
  assert.equal(W.validateWaveCount([{ label: '0', time: 'x', price: 1 }, { label: '1', time: 2, price: 2 }, { label: '2', time: 3, price: 1.5 }]).ok, false);
  assert.equal(W.validateWaveCount('nope').ok, false);
  // unordered input is sorted by label; labels like "W2" / "(3)" are accepted
  const shuffled = [mk(V, IMP)[2], mk(V, IMP)[0], mk(V, IMP)[1]].map((p, i) => ({ ...p, label: ['W2', '(0)', 'w1'][i] }));
  const r = W.validateWaveCount(shuffled);
  assert.equal(r.ok, true);
  assert.equal(r.valid, true);
  // ISO time strings and millisecond times are normalised
  assert.equal(W.normTime('2024-01-01T00:00:00Z'), T0);
  assert.equal(W.normTime(T0 * 1000), T0);
  assert.equal(W.normTime(String(T0)), T0);
  assert.equal(W.normTime('garbage'), null);
});

// ------------------------------------------------------------------ W1: corrective ABC
test('W1 ABC: zigzag, flat, expanded, running; direction failure', () => {
  const L = ['0', 'A', 'B', 'C'];
  // zigzag down: 200,180,190,165: retrB=(190-180)/20=.5 ; C=25 -> 1.25 ; C beyond A(165<180)
  const z = W.validateWaveCount(mk([200, 180, 190, 165], L));
  assert.equal(z.kind, 'correction');
  assert.equal(z.direction, 'down');
  assert.equal(z.type, 'zigzag');
  assert.equal(z.valid, true);
  assert.equal(z.score, 100);
  near(z.measures.retrB, 0.5);
  near(z.measures.ratioCA, 1.25);
  // flat: B=199 -> .95 ; C=178 -> 21/20=1.05 ; beyond A (178<180)
  assert.equal(W.validateWaveCount(mk([200, 180, 199, 178], L)).type, 'flat');
  // expanded flat: B=204 -> 1.2 ; C=175 -> 29/20=1.45, beyond A
  const ex = W.validateWaveCount(mk([200, 180, 204, 175], L));
  assert.equal(ex.type, 'expanded flat');
  assert.equal(byId(ex, 'G1').pass, true); // 1.2 <= 1.382
  // running flat: B=204, C=182 (does not pass A end 180) -> G3 fails
  const rf = W.validateWaveCount(mk([200, 180, 204, 182], L));
  assert.equal(rf.type, 'running flat');
  assert.equal(byId(rf, 'G3').pass, false);
  // C too long: 200,180,190,150 -> ratio 40/20 = 2 > 1.618 -> G2 fails
  assert.equal(byId(W.validateWaveCount(mk([200, 180, 190, 150], L)), 'G2').pass, false);
  // wrong direction: C goes up
  const bad = W.validateWaveCount(mk([200, 180, 190, 195], L));
  assert.equal(byId(bad, 'S2').pass, false);
  assert.equal(bad.valid, false);
  // only 0,A,B
  const ab = W.validateWaveCount(mk([200, 180, 190], L));
  assert.equal(ab.ok, true);
  assert.ok(ab.warnings.some((w) => w.includes('C')));
});

// ------------------------------------------------------------------ W2: price targets (hand-checked)
const tg = (res) => res.targets.map((t) => t.p);

test('W2 impulse W3 targets from 0=100 1=110 2=104', () => {
  // len1=10 ; 104 + 1.0*10 = 114 ; 104+16.18 = 120.18 ; 104+26.18 = 130.18
  const pr = W.priceTargets(mk([100, 110, 104], IMP).map((p, i) => p), 'impulse');
  assert.equal(pr.next, 'W3');
  assert.equal(pr.direction, 'up');
  assert.deepEqual(tg(pr), [114, 120.18, 130.18]);
  assert.deepEqual(pr.targets.map((t) => t.r), [1, 1.618, 2.618]);
  assert.deepEqual(pr.clusters, []);
});

test('W2 impulse W2 / W4 / W5 / after-5 targets', () => {
  // W2 from 0=100 1=110: 110 - r*10 -> 106.18, 105, 103.82, 102.14
  assert.deepEqual(tg(W.priceTargets(mk([100, 110], IMP), 'impulse')), [106.18, 105, 103.82, 102.14]);
  // W4 from [100,110,104,130]: len3=26, l03=30
  //  W3 retr .236/.382/.5: 130-6.136=123.864 ; 130-9.932=120.068 ; 117
  //  W0-3 retr .236/.382: 130-7.08=122.92 ; 130-11.46=118.54
  const w4 = W.priceTargets(mk([100, 110, 104, 130], IMP), 'impulse');
  assert.equal(w4.next, 'W4');
  assert.equal(w4.direction, 'down');
  assert.deepEqual(tg(w4), [123.864, 120.068, 117, 122.92, 118.54]);
  assert.equal(w4.dropped, 0);
  assert.deepEqual(w4.clusters, []); // closest pair 122.92/123.864 differs .944 > .5% (.617)
  const w4b = W.priceTargets(mk([100, 110, 104, 130], IMP), 'impulse', { clusterPct: 1 });
  assert.equal(w4b.clusters.length, 1); // tol 1% of 123.864 = 1.239 >= .944
  assert.equal(w4b.clusters[0].p, 123.392);
  assert.equal(w4b.clusters[0].lo, 122.92);
  assert.equal(w4b.clusters[0].hi, 123.864);
  assert.equal(w4b.clusters[0].from.length, 2);
  // W5 from [100,110,105,125,118]: len1=10 l03=25
  //  W1 ext .618/1/1.618: 124.18 ; 128 ; 134.18 ; W0-3 ext .382/.618: 127.55 ; 133.45
  const w5 = W.priceTargets(mk([100, 110, 105, 125, 118], IMP), 'impulse');
  assert.equal(w5.next, 'W5');
  assert.deepEqual(tg(w5), [124.18, 128, 134.18, 127.55, 133.45]);
  // cluster: 127.55 & 128 (diff .45 <= .5% of 128 = .64), mean 127.775 ; 133.45/134.18 diff .73 > .67 -> none
  assert.equal(w5.clusters.length, 1);
  assert.deepEqual([w5.clusters[0].p, w5.clusters[0].lo, w5.clusters[0].hi], [127.775, 127.55, 128]);
  // after W5 (down retrace of 0->5 = 40): 140-.382*40=124.72 ; 120 ; 115.28 ; plus W4 end 120
  const a = W.priceTargets(mk(V, IMP), 'impulse');
  assert.equal(a.next, 'A');
  assert.equal(a.direction, 'down');
  assert.deepEqual(tg(a), [124.72, 120, 115.28, 120]);
  assert.equal(a.clusters.length, 1); // 120 (0.5 retr) and 120 (W4 end) from different methods
  assert.equal(a.clusters[0].p, 120);
});

test('W2 W4 targets that enter W1 territory are dropped; down mirror', () => {
  // [100,110,104,112]: len3=8 l03=12. W3 retr: 112-1.888=110.112 ; 108.944 ; 108. W0-3: 109.168 ; 107.416
  // anything below W1 end 110 overlaps -> only 110.112 stays, dropped 4
  const pr = W.priceTargets(mk([100, 110, 104, 112], IMP), 'impulse');
  assert.deepEqual(tg(pr), [110.112]);
  assert.equal(pr.dropped, 4);
  // mirror of the W3 case: 0=200 1=190 2=196 -> 196 - 1.0*10 = 186 ; 196-16.18 = 179.82 ; 196-26.18=169.82
  const dn = W.priceTargets(mk([200, 190, 196], IMP), 'impulse');
  assert.equal(dn.direction, 'down');
  assert.deepEqual(tg(dn), [186, 179.82, 169.82]);
});

test('W2 correction B and C targets (down A)', () => {
  const L = ['0', 'A', 'B', 'C'];
  // B from 0=200 A=180: 180 + r*20 -> 187.64 ; 190 ; 192.36 ; 195.72 ; 200
  const b = W.priceTargets(mk([200, 180], L), 'correction');
  assert.equal(b.next, 'B');
  assert.equal(b.direction, 'up');
  assert.deepEqual(tg(b), [187.64, 190, 192.36, 195.72, 200]);
  // C from B=190: A ext .618/1/1.618: 190-12.36=177.64 ; 170 ; 157.64 ; B ext (lenB=10) 1.272/1.618: 177.28 ; 173.82
  const c = W.priceTargets(mk([200, 180, 190], L), 'correction');
  assert.equal(c.next, 'C');
  assert.equal(c.direction, 'down');
  assert.deepEqual(tg(c), [177.64, 170, 157.64, 177.28, 173.82]);
  // cluster 177.28/177.64 (diff .36 <= .5% of 177.64 = .888), mean 177.46
  assert.equal(c.clusters.length, 1);
  assert.equal(c.clusters[0].p, 177.46);
  // finished ABC has no next wave
  assert.ok(W.priceTargets(mk([200, 180, 190, 165], L), 'correction').error);
});

// ------------------------------------------------------------------ W3: time projection with a weekend gap
// Hourly bars, Mon-Fri 24h, 3 weeks (Jan 1-5, 8-12, 15-19 2024), no Sat/Sun. 360 bars, idx 359 = Fri Jan 19 23:00Z.
const idxTime = (i) => {
  const day = Math.floor(i / 24);
  return T0 + (Math.floor(day / 5) * 7 + (day % 5)) * 86400 + (i % 24) * H;
};
const weekBars = (n = 360, from = 0) => Array.from({ length: n }, (_, k) => {
  const t = idxTime(from + k);
  return { time: t, open: 100, high: 101, low: 99, close: 100, volume: 1 };
});
const BARS = weekBars();

test('W3 idxTime fixture sanity (hand-computed anchors)', () => {
  assert.equal(idxTime(0), 1704067200);
  assert.equal(idxTime(359), 1704067200 + 18 * 86400 + 23 * 3600); // Fri Jan 19 23:00Z
  assert.equal(idxTime(120), 1704067200 + 7 * 86400); // Mon Jan 8 00:00Z
  assert.equal(W.toTaipeiIso(1705881600), '2024-01-22T08:00:00+08:00'); // Mon Jan 22 00:00Z = 08:00 +08:00
});

test('W3 bar clock learns the weekend gap and skips it going forward', () => {
  const c = W.makeBarClock(BARS);
  assert.equal(c.mode, 'session-gaps');
  assert.equal(c.spacingSec, 3600);
  assert.equal(c.lastIdx, 359);
  // the gap Fri 23:00 -> Mon 00:00 is 49h
  assert.equal(c.timeOfIndex(360), 1705881600); // Mon Jan 22 00:00Z (naive +1h would be Sat Jan 20 00:00)
  assert.equal(c.timeOfIndex(366), 1705881600 + 6 * H);
  // 359 + 120 = idx 479 is Fri Jan 26 23:00Z (5 more 24h days after Mon Jan 22 00:00Z = idx 360 .. 479); idx 480 skips the next weekend
  assert.equal(c.timeOfIndex(479), 1705881600 + 4 * 86400 + 23 * H);
  assert.equal(c.timeOfIndex(480), 1705881600 + 7 * 86400);
  // inside the data: exact bar time; nearest-bar lookup
  assert.equal(c.timeOfIndex(100), idxTime(100));
  assert.deepEqual(c.indexOfTime(idxTime(122)), { idx: 122, approx: false });
  assert.equal(c.indexOfTime(idxTime(122) + 600).idx, 122);
  assert.equal(c.indexOfTime(idxTime(122) + 2400).idx, 123);
  assert.equal(c.indexOfTime(idxTime(359) + 10 * H).approx, true);
});

test('W3 projected wave end time over the weekend (bars) vs calendar', () => {
  // points: 0 idx 320, 1 idx 330, 2 idx 350 (Fri Jan 19 14:00Z). W1 = 10 bars = 10h, W2 = 20 bars.
  const pts = [
    { label: '0', time: idxTime(320), price: 100 },
    { label: '1', time: idxTime(330), price: 110 },
    { label: '2', time: idxTime(350), price: 104 },
  ];
  const clock = W.makeBarClock(BARS);
  const info = W.nextWaveInfo('impulse', pts);
  assert.equal(info.next, 'W3');
  assert.deepEqual(info.refs, ['W1', 'W2']);
  const tp = W.timeProjection(pts, 'impulse', info.refs, clock);
  assert.equal(tp.basis, 'bars(session-gaps)');
  const row = (ref, r) => tp.targets.find((x) => x.ref === ref && x.r === r);
  // 1.0 x W1 = 10 bars -> idx 360 = Mon Jan 22 00:00Z = 1705881600 ; calendar: 14:00 Fri + 10h = Sat Jan 20 00:00Z = 1705708800
  const a = row('W1', 1);
  assert.equal(a.bars, 10);
  assert.equal(a.t, 1705881600);
  assert.equal(a.iso, '2024-01-22T08:00:00+08:00');
  assert.equal(a.tCal, 1705708800);
  assert.equal(a.isoCal, '2024-01-20T08:00:00+08:00');
  // 1.618 x W1 = round(16.18) = 16 bars -> idx 366 = Mon 06:00Z = 1705903200
  assert.equal(row('W1', 1.618).bars, 16);
  assert.equal(row('W1', 1.618).t, 1705903200);
  // 0.618 x W1 = round(6.18) = 6 bars -> idx 356 inside the data = Fri 20:00Z = 1705694400
  assert.equal(row('W1', 0.618).t, 1705694400);
  // 1.0 x W2 = 20 bars -> idx 370 = Mon 10:00Z = 1705917600
  assert.equal(row('W2', 1).t, 1705917600);
  assert.deepEqual(tp.refs.map((x) => [x.ref, x.bars, x.sec]), [['W1', 10, 36000], ['W2', 20, 72000]]);
  // Fibonacci time zones from the last point (idx 350): 13 -> idx 363 = Mon 03:00Z ; 21 -> idx 371 = Mon 11:00Z
  assert.equal(tp.zones[0].n, 13);
  assert.equal(tp.zones[0].t, 1705881600 + 3 * H);
  assert.equal(tp.zones[1].n, 21);
  assert.equal(tp.zones[1].t, 1705881600 + 11 * H);
  // confluence: W1x1.0 (idx 360) is not within 2 bars of zone 13 (363): no; W1x1.618 (366) vs 363: 3 > 2 no;
  // W2x1.0 (370) vs zone 21 (371): 1 <= 2 -> yes, different sources
  assert.ok(tp.clusters.some((c) => c.from.includes('W2×1') && c.from.includes('Fib21')));
});

test('W3 duration is counted in bars, not calendar, when the wave spans the weekend', () => {
  // 0 at idx 114 (Fri Jan 5 18:00Z), 1 at idx 122 (Mon Jan 8 02:00Z): 8 bars but 56h of calendar
  const pts = [
    { label: '0', time: idxTime(114), price: 100 },
    { label: '1', time: idxTime(122), price: 110 },
    { label: '2', time: idxTime(130), price: 104 }, // Mon Jan 8 10:00Z
  ];
  const tp = W.timeProjection(pts, 'impulse', ['W1'], W.makeBarClock(BARS));
  const one = tp.targets.find((x) => x.r === 1);
  assert.equal(idxTime(122) - idxTime(114), 56 * H);
  assert.equal(one.bars, 8);
  assert.equal(one.t, idxTime(138)); // 8 bars later = Mon Jan 8 18:00Z
  assert.equal(one.tCal, idxTime(130) + 56 * H); // calendar estimate differs: Wed Jan 10 18:00Z
  assert.notEqual(one.t, one.tCal);
});

test('W3 mean-spacing clock for irregular >= 2 day bars; calendar-only fallback', () => {
  const d3 = Array.from({ length: 30 }, (_, k) => ({ time: T0 + k * 3 * 86400, open: 1, high: 2, low: 0.5, close: 1, volume: 1 }));
  const c = W.makeBarClock(d3);
  assert.equal(c.mode, 'mean-spacing');
  assert.equal(c.timeOfIndex(29 + 4), T0 + 29 * 3 * 86400 + 4 * 3 * 86400);
  // too few / unsorted bars -> null
  assert.equal(W.makeBarClock(d3.slice(0, 5)), null);
  assert.equal(W.makeBarClock([...d3].reverse()), null);
  // calendar-only projection (no clock): last + r * durCal
  const pts = mk([100, 110, 104], IMP, 7200);
  const tp = W.timeProjection(pts, 'impulse', ['W1'], null);
  assert.equal(tp.basis, 'calendar-only');
  assert.equal(tp.targets.find((x) => x.r === 1).t, pts[2].time + 7200);
  assert.equal(tp.targets.find((x) => x.r === 1.618).t, Math.round(pts[2].time + 1.618 * 7200));
});

// ------------------------------------------------------------------ find_swings
// Linear zig-zag, high=v+.5 low=v-.5; knots (0,100) (5,110) (10,100) (15,112) (20,103) (25,109); 26 bars.
const knots = [[0, 100], [5, 110], [10, 100], [15, 112], [20, 103], [25, 109]];
const ZZ = Array.from({ length: 26 }, (_, i) => {
  let v = 0;
  for (let k = 1; k < knots.length; k++) {
    if (i <= knots[k][0]) {
      const [i0, v0] = knots[k - 1];
      const [i1, v1] = knots[k];
      v = v0 + ((v1 - v0) * (i - i0)) / (i1 - i0);
      break;
    }
  }
  return { time: T0 + i * H, open: v, high: v + 0.5, low: v - 0.5, close: v, volume: 1 };
});

test('find_swings zigzag: raw pivots, ATR filter, pending extreme', () => {
  // raw (left=right=2): H5 110.5, L10 99.5, H15 112.5, L20 102.5 ; i=25 is unconfirmed
  const raw = W.zigzagSwings(ZZ, { left: 2, right: 2, minAtrMult: 0 });
  assert.deepEqual(raw.swings.map((s) => [s.idx, s.type, s.price]), [[5, 'H', 110.5], [10, 'L', 99.5], [15, 'H', 112.5], [20, 'L', 102.5]]);
  // pending: highest high after idx 20 = bar 25 high 109.5
  assert.deepEqual([raw.pending.idx, raw.pending.type, raw.pending.price], [25, 'H', 109.5]);
  // ATR(14) by hand: TRs of bars 12..25 = 4*2.9 + 5*2.3 + 5*1.7 = 31.6 ; /14 = 2.2571
  near(raw.atr, 31.6 / 14, 1e-9);
  // legs: 11, 13, 10. minAtrMult 4.5 -> thr 10.157: the 10-pt leg (H15->L20) is removed
  const f = W.zigzagSwings(ZZ, { left: 2, right: 2, minAtrMult: 4.5 });
  assert.deepEqual(f.swings.map((s) => s.idx), [5, 10, 15]);
  // pending low after the last kept swing H15: lowest low after 15 = bar 20 (102.5)
  assert.deepEqual([f.pending.idx, f.pending.type, f.pending.price], [20, 'L', 102.5]);
  // too few bars
  assert.deepEqual(W.zigzagSwings(ZZ.slice(0, 4), { left: 2, right: 2 }), { swings: [], pending: null, atr: 0 });
  // two highs in a row keep the more extreme one
  const twin = ZZ.map((b, i) => (i === 17 ? { ...b, high: 120, low: 110 } : b));
  const t = W.zigzagSwings(twin, { left: 2, right: 2, minAtrMult: 0 });
  assert.ok(t.swings.every((s, i, a) => i === 0 || s.type !== a[i - 1].type));
});

// ------------------------------------------------------------------ W4: contract
const ctxFor = (bars, res = '60') => ({
  getBars: async (n) => bars.slice(-n),
  getSymbolInfo: async () => ({ symbol: 'TEST', resolution: res }),
});

test('W4 TOOL_DEFS contract', () => {
  assert.ok(Array.isArray(W.TOOL_DEFS) && W.TOOL_DEFS.length === 3);
  assert.deepEqual(W.TOOL_DEFS.map((t) => t.name), ['validate_wave_count', 'project_wave_targets', 'find_swings']);
  const okTypes = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
  const walk = (s) => {
    assert.ok(okTypes.has(s.type), `type ${s.type}`);
    if (s.properties) Object.values(s.properties).forEach(walk);
    if (s.items) walk(s.items);
  };
  for (const t of W.TOOL_DEFS) {
    assert.match(t.description, /[一-鿿]/); // zh text
    assert.ok(t.description.length > 20 && t.description.length < 400);
    assert.equal(t.parameters.type, 'object');
    assert.ok(Array.isArray(t.parameters.required));
    assert.ok(!JSON.stringify(t.parameters).match(/\$ref|oneOf|anyOf/));
    walk(t.parameters);
  }
  assert.deepEqual(W.TOOL_DEFS[0].parameters.required, ['points']);
});

test('W4 runTool validate_wave_count: compact JSON with summary/warnings', async () => {
  const r = await W.runTool('validate_wave_count', { points: mk(V, IMP), degree: 'Minute' }, ctxFor(BARS));
  assert.equal(r.valid, true);
  assert.ok(JSON.stringify(r).length < 3000, `len ${JSON.stringify(r).length}`);
  assert.equal(typeof r.summary, 'string');
  assert.ok(Array.isArray(r.warnings));
  const bad = await W.runTool('validate_wave_count', { points: [] }, ctxFor(BARS));
  assert.equal(bad.ok, false);
  assert.equal(typeof bad.summary, 'string');
  const unk = await W.runTool('nope', {}, ctxFor(BARS));
  assert.equal(unk.ok, false);
});

test('W4 runTool project_wave_targets end-to-end with weekend-gap bars', async () => {
  const points = [
    { label: '0', time: idxTime(320), price: 100 },
    { label: '1', time: idxTime(330), price: 110 },
    { label: '2', time: idxTime(350), price: 104 },
  ];
  const r = await W.runTool('project_wave_targets', { points }, ctxFor(BARS, '60'));
  assert.equal(r.ok, true);
  assert.equal(r.next, 'W3');
  assert.equal(r.tf, '60');
  assert.deepEqual(r.price.targets.map((t) => t.p), [114, 120.18, 130.18]);
  assert.equal(r.time.basis, 'bars(session-gaps)');
  const t1 = r.time.targets.find((x) => x.ref === 'W1' && x.r === 1);
  assert.equal(t1.t, 1705881600);
  assert.equal(t1.iso, '2024-01-22T08:00:00+08:00');
  assert.equal(t1.tCal, 1705708800);
  assert.ok(r.time.note.includes('tCal'));
  assert.equal(typeof r.summary, 'string');
  assert.ok(r.summary.includes('2024-01-22'));
  assert.ok(JSON.stringify(r).length < 3000, `len ${JSON.stringify(r).length}`);
  assert.ok(r.time.targets.every((x) => !('_idx' in x)));
  assert.ok(r.time.zones.every((x) => !('_idx' in x)));
  // includeTime false -> price only
  const p = await W.runTool('project_wave_targets', { points, includeTime: false }, ctxFor(BARS));
  assert.equal(p.time, null);
  // pivotLabel '1' -> zones counted from idx 330: 33 bars max inside data (<=359) skipped; first future zone F=34 -> idx 364
  const z = await W.runTool('project_wave_targets', { points, pivotLabel: '1' }, ctxFor(BARS));
  assert.equal(z.time.pivot.label, '1');
  assert.equal(z.time.zones[0].n, 34);
  assert.equal(z.time.zones[0].t, 1705881600 + 4 * H); // idx 364 = Mon 04:00Z
});

test('W4 runTool project_wave_targets: no bars -> calendar-only with warning; short sample warning', async () => {
  const points = mk([100, 110, 104], IMP, 7200);
  const r = await W.runTool('project_wave_targets', { points }, { getBars: async () => { throw new Error('x'); } });
  assert.equal(r.ok, true);
  assert.equal(r.time.basis, 'calendar-only');
  assert.ok(r.warnings.some((w) => w.includes('日曆')));
  assert.equal(r.time.targets.find((x) => x.r === 1 && x.ref === 'W1').t, points[2].time + 7200);
  // < 7 days of bars
  const short = weekBars(100);
  const pts2 = [
    { label: '0', time: idxTime(60), price: 100 },
    { label: '1', time: idxTime(70), price: 110 },
    { label: '2', time: idxTime(90), price: 104 },
  ];
  const s = await W.runTool('project_wave_targets', { points: pts2 }, ctxFor(short));
  assert.ok(s.warnings.some((w) => w.includes('一週')));
  // kind mismatch warns, correction complete -> failure
  const mm = await W.runTool('project_wave_targets', { points: mk([200, 180, 190], ['0', 'A', 'B']), kind: 'impulse' }, ctxFor(BARS));
  assert.ok(mm.warnings.some((w) => w.includes('kind')));
  const done = await W.runTool('project_wave_targets', { points: mk([200, 180, 190, 165], ['0', 'A', 'B', 'C']) }, ctxFor(BARS));
  assert.equal(done.ok, false);
});

test('W4 runTool find_swings', async () => {
  const r = await W.runTool('find_swings', { left: 2, right: 2, minAtrMult: 0, count: 100 }, ctxFor(ZZ));
  assert.equal(r.ok, true);
  assert.equal(r.total, 4);
  assert.deepEqual(r.swings.map((s) => [s.i, s.type, s.price, s.time]), [
    [5, 'H', 110.5, T0 + 5 * H], [10, 'L', 99.5, T0 + 10 * H], [15, 'H', 112.5, T0 + 15 * H], [20, 'L', 102.5, T0 + 20 * H],
  ]);
  assert.equal(r.swings[0].iso, W.toTaipeiIso(T0 + 5 * H));
  assert.equal(r.pending.type, 'H');
  assert.equal(r.pending.price, 109.5);
  assert.equal(r.atr, 2.2571); // 31.6/14 = 2.25714, roundPrice uses 4 decimals for 1 <= x < 10
  assert.ok(JSON.stringify(r).length < 3000);
  // limit
  const l = await W.runTool('find_swings', { left: 2, right: 2, minAtrMult: 0, limit: 2 }, ctxFor(ZZ));
  assert.equal(l.swings.length, 2);
  assert.equal(l.swings[1].i, 20);
  // filtered
  const f = await W.runTool('find_swings', { left: 2, right: 2, minAtrMult: 4.5 }, ctxFor(ZZ));
  assert.equal(f.total, 3);
  // no ctx / too few bars
  assert.equal((await W.runTool('find_swings', {}, {})).ok, false);
  const few = await W.runTool('find_swings', {}, ctxFor(ZZ.slice(0, 4)));
  assert.equal(few.ok, true);
  assert.equal(few.total, 0);
  assert.ok(few.warnings.length > 0);
  // swings feed straight into validate_wave_count (alternating H/L prices as a 0-1-2 count)
  const pts = r.swings.slice(1, 4).map((s, i) => ({ label: ['0', '1', '2'][i], time: s.time, price: s.price }));
  const v = await W.runTool('validate_wave_count', { points: pts }, {});
  assert.equal(v.ok, true); // 99.5 -> 112.5 -> 102.5: retr2 = 10/13 = .769
  near(v.measures.retr2, 0.769, 1e-3);
});

test('W4 size guard keeps output under 3000 chars even with a big pivot set', async () => {
  const points = [
    { label: '0', time: idxTime(100), price: 100 },
    { label: '1', time: idxTime(200), price: 110 },
    { label: '2', time: idxTime(250), price: 104 },
    { label: '3', time: idxTime(300), price: 130 },
    { label: '4', time: idxTime(340), price: 118 },
  ];
  const r = await W.runTool('project_wave_targets', { points }, ctxFor(BARS));
  assert.equal(r.next, 'W5');
  assert.ok(JSON.stringify(r).length < 3000, `len ${JSON.stringify(r).length}`);
});

test('F5 normTime: zone-less ISO is Asia/Taipei; F6 summary says 無 when all targets dropped', async () => {
  assert.equal(W.normTime('2026-01-05T10:30'), Date.parse('2026-01-05T10:30:00+08:00') / 1000);
  assert.equal(W.normTime('2026-01-05'), Date.parse('2026-01-05T00:00:00+08:00') / 1000);
  assert.equal(W.normTime('2026-01-05T02:30:00Z'), Date.parse('2026-01-05T10:30:00+08:00') / 1000);
  const points = mk([100, 110, 105, 111], ['0', '1', '2', '3']);
  const r = await W.runTool('project_wave_targets', { points, includeTime: false }, ctxFor(BARS));
  assert.equal(r.ok, true);
  assert.equal(r.price.targets.length, 0);
  assert.ok(r.summary.includes('價格目標 無'), r.summary);
  assert.ok(!r.summary.includes('價格目標 ；'));
});
