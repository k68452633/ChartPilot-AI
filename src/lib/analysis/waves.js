/**
 * Elliott 波浪規則驗證 + 斐波那契價格目標 + 波浪「時間」投影 + ZigZag 轉折搜尋 (純函式模組)
 *
 * 目的：讓 AI 的數浪結果由程式碼檢查、下一浪的價格與時間由程式碼計算，而不是心算/猜測。
 * 無相依 (只讀取 ../quant.js)、無 DOM / chrome API。
 *
 * 約定 (與 src/content/page-bridge.js readOhlcvBars 一致)：
 *   bars = [{ time(unix 秒), open, high, low, close, volume }]，由舊到新。
 *   points = [{ label: '0'|'1'..'5'|'A'|'B'|'C', time(unix 秒), price }]
 *     推動浪 label 為連續的 0,1,2,..；修正浪為 0(=A 浪起點),A,B,C。
 *
 * 時間投影有兩種基準，輸出中都會標明：
 *   t / iso       : 以「K 線根數」計算 (用圖表實際 K 線間距、並跳過歷史上出現過的週末/休市缺口) 再換成時間。
 *   tCal / isoCal : 純日曆秒數估計 (含休市時間)，僅供對照。
 * 所有 iso 字串為 Asia/Taipei (+08:00)。
 */
import { calcAtr, findSwingPivots } from '../quant.js';

const DAY = 86400;
const WEEK = 604800;
const TZ_OFFSET_SEC = 8 * 3600;
const FIB_TIME_ZONES = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233];
const IMPULSE_ORDER = ['0', '1', '2', '3', '4', '5'];
const CORRECTION_ORDER = ['0', 'A', 'B', 'C'];
const TIME_RATIOS = [0.618, 1, 1.618];
const MAX_JSON_CHARS = 2900;

// ---------------------------------------------------------------- 小工具
export function roundPrice(v) {
  if (!Number.isFinite(v)) return v;
  const a = Math.abs(v);
  const d = a >= 1000 ? 2 : a >= 10 ? 3 : a >= 1 ? 4 : 6;
  return Number(v.toFixed(d));
}
export const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : x);
const sgn = (x) => (x > 0 ? 1 : x < 0 ? -1 : 0);
const slotOf = (t) => ((Math.round(t) % WEEK) + WEEK) % WEEK;
const tolOf = (v) => 1e-9 * Math.max(1, Math.abs(v));

/** unix 秒 -> 'YYYY-MM-DDTHH:mm:ss+08:00' (Asia/Taipei，無夏令時間，純算術) */
export function toTaipeiIso(sec) {
  if (!Number.isFinite(sec)) return null;
  const d = new Date((Math.round(sec) + TZ_OFFSET_SEC) * 1000);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 19) + '+08:00';
}

/** 接受 unix 秒 / 毫秒 / 數字字串 / ISO 字串，回傳 unix 秒或 null。
 *  沒有時區的 ISO 字串（如 "2026-01-05T10:30" 或 "2026-01-05"）一律視為台北時間 (+08:00)，不用本機時區。 */
export function normTime(v) {
  let n = null;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && v.trim()) {
    const s = v.trim();
    let t = s;
    if (/^\d{4}-\d{2}-\d{2}$/.test(t)) t += 'T00:00:00+08:00';
    else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(t)) t = t.replace(' ', 'T') + '+08:00';
    n = /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : Date.parse(t) / 1000;
  }
  if (!Number.isFinite(n)) return null;
  if (Math.abs(n) > 1e11) n = n / 1000; // 毫秒
  return Math.round(n);
}

function normLabel(l) {
  let s = String(l ?? '').trim().toUpperCase().replace(/[()[\]\s]/g, '');
  s = s.replace(/^WAVE/, '').replace(/^W/, '');
  return ['0', '1', '2', '3', '4', '5', 'A', 'B', 'C'].includes(s) ? s : null;
}

// ---------------------------------------------------------------- 點位解析
/**
 * 解析並排序 points。回傳 { ok, kind, pts } 或 { ok:false, error }。
 * pts 依 label 順序排列；label 必須是從 '0' 開始的連續前綴。
 */
export function parsePoints(points, { min = 3 } = {}) {
  if (!Array.isArray(points) || points.length < min) {
    return { ok: false, error: `points 至少需要 ${min} 個點（例如 0,1,2 或 0,A,B），每點含 label/time/price` };
  }
  const raw = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i] || {};
    const label = normLabel(p.label);
    const time = normTime(p.time);
    const price = Number(p.price);
    if (!label) return { ok: false, error: `第 ${i + 1} 點 label「${p.label}」無效（可用 0-5、A、B、C）` };
    if (time === null) return { ok: false, error: `第 ${i + 1} 點 (${label}) 的 time 無效（需 unix 秒或 ISO 字串）` };
    if (!Number.isFinite(price)) return { ok: false, error: `第 ${i + 1} 點 (${label}) 的 price 無效` };
    raw.push({ label, time, price });
  }
  const labels = raw.map((p) => p.label);
  if (new Set(labels).size !== labels.length) return { ok: false, error: `label 重複：${labels.join(',')}` };
  const hasLetter = labels.some((l) => 'ABC'.includes(l));
  const hasDigit = labels.some((l) => '12345'.includes(l));
  if (hasLetter && hasDigit) return { ok: false, error: '推動浪(1-5)與修正浪(A-C)請分開傳入，各自以 0 為起點' };
  const kind = hasLetter ? 'correction' : 'impulse';
  const order = kind === 'impulse' ? IMPULSE_ORDER : CORRECTION_ORDER;
  const pts = [...raw].sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label));
  for (let i = 0; i < pts.length; i++) {
    if (pts[i].label !== order[i]) {
      return { ok: false, error: `label 必須從 0 開始連續：缺少 ${order[i]}（收到 ${labels.join(',')}）` };
    }
  }
  if (pts.length < min) return { ok: false, error: `points 至少需要 ${min} 個點` };
  return { ok: true, kind, pts };
}

function legsOf(pts) {
  const legs = [];
  for (let i = 1; i < pts.length; i++) {
    const dp = pts[i].price - pts[i - 1].price;
    legs.push({ n: i, dp, len: Math.abs(dp), dir: sgn(dp), dt: pts[i].time - pts[i - 1].time });
  }
  return legs;
}

const mkRule = (id, rule, pass, detail, extra = {}) => ({ id, rule, pass, detail, ...extra });

function scoreOf(hard, guide, wHard) {
  const he = hard.filter((r) => r.pass !== null);
  const hp = he.filter((r) => r.pass).length;
  const ge = guide.filter((r) => r.pass !== null);
  const gp = ge.filter((r) => r.pass).length;
  const hr = he.length ? hp / he.length : 1;
  let s = ge.length ? 100 * (wHard * hr + (1 - wHard) * (gp / ge.length)) : 100 * hr;
  if (he.some((r) => !r.pass)) s = Math.min(s, 49);
  return Math.round(s);
}

// ---------------------------------------------------------------- 推動浪驗證
export function validateImpulse(pts, { degree } = {}) {
  const legs = legsOf(pts);
  const d = legs[0].dir;
  const pr = (i) => pts[i].price;
  const hard = [];
  const guide = [];
  const warnings = [];
  const dirZh = d > 0 ? '上漲' : d < 0 ? '下跌' : '無方向';

  // --- 結構檢查：時間順序、方向交替
  const badTime = legs.filter((l) => l.dt <= 0).map((l) => `W${l.n}`);
  hard.push(mkRule('S1', '時間順序嚴格遞增', badTime.length === 0,
    badTime.length ? `時間未遞增的浪：${badTime.join(',')}` : `共 ${pts.length} 點時間皆遞增`));
  const badDir = legs.filter((l) => l.dir !== (l.n % 2 === 1 ? d : -d) || l.dir === 0).map((l) => `W${l.n}`);
  hard.push(mkRule('S2', '方向交替(1,3,5 順向；2,4 逆向)', d !== 0 && badDir.length === 0,
    d === 0 ? 'W1 長度為 0' : badDir.length ? `方向錯誤的浪：${badDir.join(',')}` : `W1 ${dirZh}，各浪方向交替`));

  const measures = {};
  legs.forEach((l) => { measures[`len${l.n}`] = roundPrice(l.len); });

  if (hard.some((r) => !r.pass)) {
    const score = scoreOf(hard, guide, 0.7);
    return {
      ok: true, kind: 'impulse', degree: degree || null, direction: d > 0 ? 'up' : d < 0 ? 'down' : 'none',
      valid: false, score, hard, guide, measures,
      summary: `推動浪標記未通過結構檢查（${hard.filter((r) => !r.pass).map((r) => r.id).join(',')}），數值規則未計算。`,
      warnings: ['請先修正點位的時間順序或方向再驗證'],
    };
  }

  const len = (n) => legs[n - 1].len;
  const r2 = (pr(1) - pr(2)) * d / len(1);
  measures.retr2 = r3(r2);
  let r4 = null;

  // H1: W2 不超出 W0
  hard.push(mkRule('H1', 'W2 不得超出 W0 起點', r2 <= 1 + 1e-9,
    `W2 回撤 W1 的 ${r3(r2)}（須 ≤ 1）；W2=${roundPrice(pr(2))}，W0=${roundPrice(pr(0))}`));

  // H2: W3 不是 1/3/5 中最短
  if (pts.length >= 4) {
    const l1 = len(1);
    const l3 = len(3);
    if (pts.length >= 6) {
      const l5 = len(5);
      const shortest = l3 < l1 - tolOf(l1) && l3 < l5 - tolOf(l5);
      hard.push(mkRule('H2', 'W3 不得是 W1/W3/W5 中最短', !shortest,
        `W1=${roundPrice(l1)} W3=${roundPrice(l3)} W5=${roundPrice(l5)}${shortest ? '（W3 最短）' : ''}`));
    } else if (l3 >= l1 - tolOf(l1)) {
      hard.push(mkRule('H2', 'W3 不得是 W1/W3/W5 中最短', true,
        `W3=${roundPrice(l3)} ≥ W1=${roundPrice(l1)}（W5 未標出，W3 已不可能最短）`));
    } else {
      hard.push(mkRule('H2', 'W3 不得是 W1/W3/W5 中最短', null,
        `W3=${roundPrice(l3)} 短於 W1=${roundPrice(l1)}；W5 必須 ≤ W3 才合規`));
      warnings.push('W3 已短於 W1：之後 W5 必須短於(或等於) W3，否則違反規則');
    }
  }

  // H3: W4 不進入 W1 價格區 (終結楔形例外)
  if (pts.length >= 5) {
    const overlap = (pr(4) - pr(1)) * d < -tolOf(pr(1));
    const detail = `W4=${roundPrice(pr(4))}，W1 終點=${roundPrice(pr(1))}${overlap ? '（重疊）' : ''}`;
    if (!overlap) {
      hard.push(mkRule('H3', 'W4 不得進入 W1 價格區', true, detail));
    } else {
      const l1 = len(1);
      const l3 = len(3);
      const l5 = pts.length >= 6 ? len(5) : null;
      const contracting = l3 < l1 && (l5 === null || l5 < l3);
      if (contracting) {
        hard.push(mkRule('H3', 'W4 不得進入 W1 價格區', true,
          `${detail}；W1>W3${l5 !== null ? '>W5' : ''} 收斂，僅在終結楔形成立`, { diagonal: true }));
        warnings.push('W4 與 W1 重疊：只有「終結楔形」(內部皆 3-3-3-3-3) 才合規，需目視確認');
      } else {
        hard.push(mkRule('H3', 'W4 不得進入 W1 價格區', false, `${detail}；且不符楔形收斂條件`));
      }
    }
    r4 = (pr(3) - pr(4)) * d / len(3);
    measures.retr4 = r3(r4);
  }

  // --- 指引 (不影響 valid，影響分數)
  if (r4 !== null) {
    guide.push(mkRule('G1', '2、4 浪交替(回撤深度差 ≥ 0.2)', Math.abs(r2 - r4) >= 0.2 - 1e-9,
      `W2 回撤 ${r3(r2)}，W4 回撤 ${r3(r4)}，差 ${r3(Math.abs(r2 - r4))}`));
  }
  guide.push(mkRule('G2', 'W2 回撤落在 0.382–0.786', r2 >= 0.382 - 1e-9 && r2 <= 0.786 + 1e-9, `W2 回撤 ${r3(r2)}`));
  if (r4 !== null) {
    guide.push(mkRule('G3', 'W4 回撤落在 0.236–0.5', r4 >= 0.236 - 1e-9 && r4 <= 0.5 + 1e-9, `W4 回撤 ${r3(r4)}`));
  }
  if (pts.length >= 4) {
    guide.push(mkRule('G4', 'W3 越過 W1 終點', (pr(3) - pr(1)) * d > 0,
      `W3=${roundPrice(pr(3))}，W1 終點=${roundPrice(pr(1))}`));
  }
  if (pts.length >= 6) {
    guide.push(mkRule('G5', 'W5 越過 W3 終點(非截斷)', (pr(5) - pr(3)) * d > 0,
      `W5=${roundPrice(pr(5))}，W3 終點=${roundPrice(pr(3))}`));
  }

  if (pts.length < 6) warnings.push(`僅標到 W${pts.length - 1}，只驗證已出現的規則`);
  warnings.push('子浪內部結構(5-3-5 等)無法由轉折點驗證，需目視確認');

  const diagonal = hard.some((r) => r.diagonal);
  let score = scoreOf(hard, guide, 0.7);
  if (diagonal) score = Math.min(score, 80);
  const failed = hard.filter((r) => r.pass === false);
  const valid = failed.length === 0;
  const gFail = guide.filter((r) => r.pass === false).map((r) => r.id);
  return {
    ok: true, kind: 'impulse', degree: degree || null, direction: d > 0 ? 'up' : 'down',
    valid, score, hard, guide, measures,
    summary: `${degree ? degree + ' ' : ''}${dirZh}推動浪 0-${pts.length - 1}：` +
      (valid ? '硬性規則全數通過' : `違反 ${failed.map((r) => r.id).join(',')}`) +
      (gFail.length ? `；指引未符 ${gFail.join(',')}` : '') + `；分數 ${score}`,
    warnings,
  };
}

// ---------------------------------------------------------------- 修正浪 (ABC) 驗證
export function validateCorrection(pts, { degree } = {}) {
  const legs = legsOf(pts);
  const names = ['A', 'B', 'C'];
  const d = legs[0].dir;
  const hard = [];
  const guide = [];
  const warnings = [];
  const dirZh = d > 0 ? '上漲' : d < 0 ? '下跌' : '無方向';

  const badTime = legs.filter((l) => l.dt <= 0).map((l) => names[l.n - 1]);
  hard.push(mkRule('S1', '時間順序嚴格遞增', badTime.length === 0,
    badTime.length ? `時間未遞增的浪：${badTime.join(',')}` : `共 ${pts.length} 點時間皆遞增`));
  const badDir = legs.filter((l) => l.dir !== (l.n % 2 === 1 ? d : -d) || l.dir === 0).map((l) => names[l.n - 1]);
  hard.push(mkRule('S2', '方向交替(A、C 同向；B 逆向)', d !== 0 && badDir.length === 0,
    d === 0 ? 'A 長度為 0' : badDir.length ? `方向錯誤的浪：${badDir.join(',')}` : `A ${dirZh}，B 逆向，C 同向`));

  const measures = {};
  legs.forEach((l) => { measures[`len${names[l.n - 1]}`] = roundPrice(l.len); });
  if (hard.some((r) => !r.pass)) {
    return {
      ok: true, kind: 'correction', degree: degree || null, direction: d > 0 ? 'up' : d < 0 ? 'down' : 'none',
      valid: false, score: scoreOf(hard, guide, 0.4), hard, guide, measures,
      summary: `ABC 標記未通過結構檢查（${hard.filter((r) => !r.pass).map((r) => r.id).join(',')}）。`,
      warnings: ['請先修正點位的時間順序或方向再驗證'],
    };
  }

  const lenA = legs[0].len;
  const pA = pts[1].price;
  const rB = (pA - pts[2].price) * d / lenA;
  measures.retrB = r3(rB);
  guide.push(mkRule('G1', 'B 回撤 ≤ 1.382×A', rB <= 1.382 + 1e-9, `B 回撤 A 的 ${r3(rB)}`));

  let type = null;
  if (pts.length >= 4) {
    const lenC = legs[2].len;
    const ratio = lenC / lenA;
    const beyond = (pts[3].price - pA) * d > 0;
    measures.ratioCA = r3(ratio);
    guide.push(mkRule('G2', 'C/A 介於 0.618–1.618', ratio >= 0.618 - 1e-9 && ratio <= 1.618 + 1e-9, `C/A = ${r3(ratio)}`));
    guide.push(mkRule('G3', 'C 越過 A 終點(非截斷)', beyond, `C=${roundPrice(pts[3].price)}，A 終點=${roundPrice(pA)}`));
    if (rB <= 0.786 + 1e-9) type = beyond ? 'zigzag' : 'zigzag(C 截斷)';
    else if (rB < 0.9) type = '介於 zigzag 與 flat（不明確）';
    else if (rB <= 1 + 1e-9) type = beyond ? 'flat' : 'flat(C 截斷)';
    else type = beyond ? 'expanded flat' : 'running flat';
  } else {
    type = rB <= 0.786 + 1e-9 ? '可能 zigzag' : rB < 0.9 ? '不明確' : rB <= 1 + 1e-9 ? '可能 flat' : '可能 expanded/running flat';
    warnings.push('C 尚未標出，僅驗證到 B');
  }
  warnings.push('內部結構 (zigzag 5-3-5 / flat 3-3-5) 無法由轉折點驗證，需目視確認');

  const score = scoreOf(hard, guide, 0.4);
  const gFail = guide.filter((r) => r.pass === false).map((r) => r.id);
  return {
    ok: true, kind: 'correction', degree: degree || null, direction: d > 0 ? 'up' : 'down',
    valid: true, score, type, hard, guide, measures,
    summary: `${degree ? degree + ' ' : ''}${dirZh} ABC 修正浪，型態判定：${type}` +
      (gFail.length ? `；指引未符 ${gFail.join(',')}` : '；指引全數符合') + `；分數 ${score}`,
    warnings,
  };
}

/** 驗證波浪標記 (純函式)。 */
export function validateWaveCount(points, { degree } = {}) {
  const parsed = parsePoints(points, { min: 3 });
  if (!parsed.ok) return { ok: false, error: parsed.error, summary: `無法驗證：${parsed.error}`, warnings: [] };
  return parsed.kind === 'impulse'
    ? validateImpulse(parsed.pts, { degree })
    : validateCorrection(parsed.pts, { degree });
}

// ---------------------------------------------------------------- 價格目標
/**
 * 群聚：items = [{ v, tag, src }]，相鄰差 ≤ tolFn(較大者) 視為同群；
 * 只保留含 ≥ 2 個不同 src (方法) 的群。
 */
export function clusterGeneric(items, tolFn) {
  const sorted = [...items].sort((a, b) => a.v - b.v);
  const groups = [];
  let cur = [];
  for (const it of sorted) {
    if (cur.length && it.v - cur[cur.length - 1].v <= tolFn(Math.max(Math.abs(it.v), Math.abs(cur[cur.length - 1].v))) + 1e-12) {
      cur.push(it);
    } else {
      if (cur.length) groups.push(cur);
      cur = [it];
    }
  }
  if (cur.length) groups.push(cur);
  return groups
    .filter((g) => new Set(g.map((x) => x.src)).size >= 2)
    .map((g) => ({
      mean: g.reduce((s, x) => s + x.v, 0) / g.length,
      lo: g[0].v, hi: g[g.length - 1].v,
      tags: g.map((x) => x.tag),
    }));
}

export function clusterPrices(targets, clusterPct = 0.5) {
  return clusterGeneric(
    targets.map((t) => ({ v: t.p, tag: `${t.m}×${t.r}`, src: t.m })),
    (ref) => (clusterPct / 100) * ref,
  ).map((c) => ({ p: roundPrice(c.mean), lo: roundPrice(c.lo), hi: roundPrice(c.hi), from: c.tags }));
}

/** 下一浪名稱與時間參考浪 */
export function nextWaveInfo(kind, pts) {
  const last = pts[pts.length - 1].label;
  if (kind === 'impulse') {
    const map = {
      1: { next: 'W2', refs: ['W1'] },
      2: { next: 'W3', refs: ['W1', 'W2'] },
      3: { next: 'W4', refs: ['W2', 'W3'] },
      4: { next: 'W5', refs: ['W1', 'W3'] },
      5: { next: 'A', refs: ['W5', 'W3'] },
    };
    return map[last] || null;
  }
  const map = { A: { next: 'B', refs: ['A'] }, B: { next: 'C', refs: ['A', 'B'] } };
  return map[last] || null;
}

/**
 * 斐波那契價格目標。回傳 { next, direction, targets:[{m,r,p}], clusters, dropped } 或 { error }。
 * 推動浪 (d = W1 方向)：
 *   W2 = W1 終點 逆向 0.382/0.5/0.618/0.786 × W1
 *   W3 = W2 終點 + d×{1.0,1.618,2.618}×W1
 *   W4 = W3 終點 逆向 {0.236,0.382,0.5}×W3，及 逆向 {0.236,0.382}×(W0→W3)；進入 W1 價格區者剔除
 *   W5 = W4 終點 + d×{0.618,1.0,1.618}×W1，及 + d×{0.382,0.618}×(W0→W3)
 *   5 浪後 A = W5 終點 逆向 {0.382,0.5,0.618}×(W0→W5)，及 W4 終點
 * 修正浪 (dA = A 方向)：
 *   B = A 終點 逆向 {0.382,0.5,0.618,0.786,1.0}×A
 *   C = B 終點 + dA×{0.618,1.0,1.618}×A，及 + dA×{1.272,1.618}×B
 */
export function priceTargets(pts, kind, { clusterPct = 0.5 } = {}) {
  const info = nextWaveInfo(kind, pts);
  if (!info) return { error: kind === 'impulse' ? '推動浪已標到 W5 以後' : 'ABC 已標到 C，請改用 impulse 預測新一波' };
  const P = (i) => pts[i].price;
  const targets = [];
  let direction;
  const add = (m, ratios, base, dir, span) => {
    for (const r of ratios) targets.push({ m, r, p: roundPrice(base + dir * r * span) });
  };
  let dropped = 0;
  const n = pts.length - 1;

  if (kind === 'impulse') {
    const d = sgn(P(1) - P(0));
    const len1 = Math.abs(P(1) - P(0));
    if (n === 1) {
      direction = -d;
      add('W1 retr', [0.382, 0.5, 0.618, 0.786], P(1), -d, len1);
    } else if (n === 2) {
      direction = d;
      add('W1 ext', [1, 1.618, 2.618], P(2), d, len1);
    } else if (n === 3) {
      direction = -d;
      const len3 = Math.abs(P(3) - P(2));
      const l03 = Math.abs(P(3) - P(0));
      add('W3 retr', [0.236, 0.382, 0.5], P(3), -d, len3);
      add('W0-3 retr', [0.236, 0.382], P(3), -d, l03);
      const before = targets.length;
      for (let i = targets.length - 1; i >= 0; i--) {
        if ((targets[i].p - P(1)) * d < 0) targets.splice(i, 1); // 進入 W1 價格區
      }
      dropped = before - targets.length;
    } else if (n === 4) {
      direction = d;
      add('W1 ext', [0.618, 1, 1.618], P(4), d, len1);
      add('W0-3 ext', [0.382, 0.618], P(4), d, Math.abs(P(3) - P(0)));
    } else {
      direction = -d;
      add('W0-5 retr', [0.382, 0.5, 0.618], P(5), -d, Math.abs(P(5) - P(0)));
      targets.push({ m: 'W4 end', r: 1, p: roundPrice(P(4)) });
    }
  } else {
    const dA = sgn(P(1) - P(0));
    const lenA = Math.abs(P(1) - P(0));
    if (n === 1) {
      direction = -dA;
      add('A retr', [0.382, 0.5, 0.618, 0.786, 1], P(1), -dA, lenA);
    } else {
      direction = dA;
      add('A ext', [0.618, 1, 1.618], P(2), dA, lenA);
      add('B ext', [1.272, 1.618], P(2), dA, Math.abs(P(2) - P(1)));
    }
  }
  const clusters = clusterPrices(targets, clusterPct);
  return { next: info.next, refs: info.refs, direction: direction > 0 ? 'up' : 'down', targets, clusters, dropped };
}

// ---------------------------------------------------------------- 時間：K 線時鐘
/**
 * 由實際 K 線建立「根數 <-> 時間」換算。
 *  - 間距中位數 < 2 天 ('session-gaps')：記錄歷史上出現過的缺口 (週末/收盤到開盤)，
 *    以「缺口前最後一根的週內時段」為鍵；往未來推算時遇到同時段即跳過該缺口。
 *  - 間距中位數 ≥ 2 天 ('mean-spacing')：K 線間距不規則(如 3D/12D)，改用平均間距。
 * 不含假日與夏令時間變動。
 */
export function makeBarClock(bars) {
  if (!Array.isArray(bars) || bars.length < 10) return null;
  const times = bars.map((b) => Number(b && b.time));
  if (times.some((t) => !Number.isFinite(t))) return null;
  for (let i = 1; i < times.length; i++) if (times[i] <= times[i - 1]) return null;
  const n = times.length;
  const diffs = [];
  for (let i = 1; i < n; i++) diffs.push(times[i] - times[i - 1]);
  const sorted = [...diffs].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const mean = (times[n - 1] - times[0]) / (n - 1);
  const mode = median >= 2 * DAY ? 'mean-spacing' : 'session-gaps';

  const gapMap = new Map();
  if (mode === 'session-gaps') {
    const counts = new Map();
    for (let i = 1; i < n; i++) {
      const dd = diffs[i - 1];
      if (dd > 1.5 * median) {
        const key = slotOf(times[i - 1]);
        const m = counts.get(key) || new Map();
        m.set(dd, (m.get(dd) || 0) + 1);
        counts.set(key, m);
      }
    }
    for (const [key, m] of counts) {
      let best = null;
      for (const [dd, c] of m) if (best === null || c > best.c || (c === best.c && dd > best.dd)) best = { dd, c };
      gapMap.set(key, best.dd);
    }
  }

  const lastIdx = n - 1;
  function timeOfIndex(idx) {
    idx = Math.round(idx);
    if (idx < 0) return Math.round(times[0] + idx * median);
    if (idx <= lastIdx) return times[idx];
    const steps = Math.min(idx - lastIdx, 100000);
    if (mode === 'mean-spacing') return Math.round(times[lastIdx] + steps * mean);
    let t = times[lastIdx];
    for (let i = 0; i < steps; i++) {
      const g = gapMap.get(slotOf(t));
      t += g !== undefined ? g : median;
    }
    return t;
  }
  function indexOfTime(t) {
    if (t < times[0]) return { idx: -Math.round((times[0] - t) / mean), approx: true };
    if (t > times[lastIdx]) return { idx: lastIdx + Math.round((t - times[lastIdx]) / mean), approx: true };
    let lo = 0;
    let hi = lastIdx;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    // lo = 第一根 time >= t；與前一根比較取較近者
    if (lo > 0 && t - times[lo - 1] < times[lo] - t) lo -= 1;
    return { idx: lo, approx: false };
  }
  return {
    mode, n, lastIdx, spacingSec: median, meanSec: Math.round(mean),
    firstTime: times[0], lastTime: times[lastIdx],
    spanDays: (times[lastIdx] - times[0]) / DAY, gapSlots: gapMap.size,
    timeOfIndex, indexOfTime,
  };
}

/** 浪名稱 -> { from, to } 兩端點；找不到回傳 null。 */
export function waveSpan(pts, kind, name) {
  const byLabel = (l) => pts.find((p) => p.label === l);
  let a;
  let b;
  if (kind === 'impulse') {
    const k = Number(String(name).replace('W', ''));
    if (!(k >= 1 && k <= 5)) return null;
    a = byLabel(String(k - 1));
    b = byLabel(String(k));
  } else {
    const idx = ['A', 'B', 'C'].indexOf(name);
    if (idx < 0) return null;
    a = byLabel(idx === 0 ? '0' : ['A', 'B', 'C'][idx - 1]);
    b = byLabel(name);
  }
  return a && b ? { from: a, to: b } : null;
}

/**
 * 時間投影：下一浪結束時間 = 最後一點 + ratio × 參考浪「持續時間」。
 * 有 clock 時以 K 線根數計 (t/iso) 並附日曆估計 (tCal/isoCal)；無 clock 時只有日曆估計。
 * 另含 Fibonacci 時間窗 (自 opts.pivot 或最後一點起算的第 1,2,3,5,8,13... 根 K 線)。
 */
export function timeProjection(pts, kind, refs, clock, opts = {}) {
  const ratios = opts.ratios || TIME_RATIOS;
  const last = pts[pts.length - 1];
  const idxOf = (p) => (clock ? clock.indexOfTime(p.time) : null);
  const lastIx = idxOf(last);
  let approx = !!(lastIx && lastIx.approx);
  const targets = [];
  const refInfo = [];
  for (const ref of refs) {
    const span = waveSpan(pts, kind, ref);
    if (!span) continue;
    const durCal = span.to.time - span.from.time;
    let durBars = null;
    if (clock) {
      const a = idxOf(span.from);
      const b = idxOf(span.to);
      approx = approx || a.approx || b.approx;
      durBars = Math.max(1, b.idx - a.idx);
    }
    refInfo.push({ ref, bars: durBars, sec: durCal });
    for (const r of ratios) {
      const tCal = Math.round(last.time + r * durCal);
      if (clock) {
        const bars = Math.max(1, Math.round(r * durBars));
        const idx = lastIx.idx + bars;
        const t = clock.timeOfIndex(idx);
        targets.push({ r, ref, bars, t, iso: toTaipeiIso(t), tCal, isoCal: toTaipeiIso(tCal), _idx: idx });
      } else {
        targets.push({ r, ref, t: tCal, iso: toTaipeiIso(tCal) });
      }
    }
  }

  let zones = [];
  let pivotInfo = null;
  if (clock) {
    const pivot = opts.pivot || last;
    const pIx = idxOf(pivot);
    approx = approx || pIx.approx;
    pivotInfo = { label: pivot.label, t: pivot.time, iso: toTaipeiIso(pivot.time) };
    for (const F of FIB_TIME_ZONES) {
      const idx = pIx.idx + F;
      if (idx <= clock.lastIdx) continue; // 已過去的時間窗不列
      const t = clock.timeOfIndex(idx);
      zones.push({ n: F, t, iso: toTaipeiIso(t), _idx: idx });
      if (zones.length >= (opts.maxZones || 5)) break;
    }
  }

  let clusters = [];
  if (clock) {
    const items = [
      ...targets.map((x) => ({ v: x._idx, tag: `${x.ref}×${x.r}`, src: x.ref })),
      ...zones.map((z) => ({ v: z._idx, tag: `Fib${z.n}`, src: 'fibzone' })),
    ];
    clusters = clusterGeneric(items, () => opts.timeTolBars || 2).map((c) => {
      const t = clock.timeOfIndex(Math.round(c.mean));
      return { t, iso: toTaipeiIso(t), from: c.tags };
    });
  }
  return {
    basis: clock ? (clock.mode === 'session-gaps' ? 'bars(session-gaps)' : 'bars(mean-spacing)') : 'calendar-only',
    approx, refs: refInfo, targets, zones, clusters, pivot: pivotInfo,
  };
}

// ---------------------------------------------------------------- ZigZag 轉折
/**
 * ATR 過濾的 ZigZag：以 findSwingPivots(left,right) 取候選，高低交替，
 * 相鄰轉折的價差 < minAtrMult×ATR(14) 者剔除。pending = 最後確認轉折之後最極端的未確認點。
 */
export function zigzagSwings(bars, { left = 3, right = 3, minAtrMult = 1.5, atrPeriod = 14 } = {}) {
  if (!Array.isArray(bars) || bars.length < left + right + 1) return { swings: [], pending: null, atr: 0 };
  const { highs, lows } = findSwingPivots(bars, left, right);
  const atr = calcAtr(bars, atrPeriod);
  const cand = [
    ...highs.map((h) => ({ idx: h.index, type: 'H', price: bars[h.index].high, time: bars[h.index].time })),
    ...lows.map((l) => ({ idx: l.index, type: 'L', price: bars[l.index].low, time: bars[l.index].time })),
  ].sort((a, b) => a.idx - b.idx || (a.type === 'H' ? -1 : 1));
  const thr = Math.max(0, minAtrMult) * atr;
  const out = [];
  for (const c of cand) {
    const last = out[out.length - 1];
    if (!last) { out.push(c); continue; }
    if (last.type === c.type) {
      if ((c.type === 'H' && c.price > last.price) || (c.type === 'L' && c.price < last.price)) out[out.length - 1] = c;
      continue;
    }
    if (Math.abs(c.price - last.price) < thr) continue;
    out.push(c);
  }
  let pending = null;
  const lastSw = out[out.length - 1];
  if (lastSw) {
    for (let i = lastSw.idx + 1; i < bars.length; i++) {
      if (lastSw.type === 'H') {
        if (!pending || bars[i].low < pending.price) pending = { idx: i, type: 'L', price: bars[i].low, time: bars[i].time };
      } else if (!pending || bars[i].high > pending.price) {
        pending = { idx: i, type: 'H', price: bars[i].high, time: bars[i].time };
      }
    }
  }
  return { swings: out, pending, atr };
}

// ---------------------------------------------------------------- 工具定義
const POINTS_SCHEMA = {
  type: 'array',
  description: '波浪點位，依序標記；推動浪 label 為 0,1,2,3,4,5；修正浪為 0(A 浪起點),A,B,C。time 為 unix 秒。',
  items: {
    type: 'object',
    properties: {
      label: { type: 'string', description: "0-5 或 A/B/C" },
      time: { type: 'number', description: '該轉折點 K 線時間 (unix 秒)' },
      price: { type: 'number', description: '轉折價格 (高點用 high、低點用 low)' },
    },
    required: ['label', 'time', 'price'],
  },
};

export const TOOL_DEFS = [
  {
    name: 'validate_wave_count',
    description: '用程式檢查艾略特波浪標記是否合規：W2 不超出 W0、W3 不是最短、W4 不進入 W1 區(楔形例外)、時間與方向順序，並檢查交替/回撤深度等指引，回傳逐條通過或失敗與數值及有效性分數。在對使用者宣告任何波浪計數之前必須先呼叫。',
    parameters: {
      type: 'object',
      properties: {
        points: POINTS_SCHEMA,
        degree: { type: 'string', description: '浪級(選填)，例如 Minor、Intermediate' },
      },
      required: ['points'],
    },
  },
  {
    name: 'project_wave_targets',
    description: '依已標記的波浪點位，計算下一浪的斐波那契價格目標與共振區，以及時間投影（浪長比例 0.618/1/1.618、斐波那契時間窗；以實際 K 線根數換算並跳過週末/休市缺口，另附日曆估計，時間皆含 Asia/Taipei）。要預測下一浪落點或何時結束時呼叫。',
    parameters: {
      type: 'object',
      properties: {
        points: POINTS_SCHEMA,
        kind: { type: 'string', enum: ['impulse', 'correction'], description: '選填；預設依 label 判斷' },
        clusterPct: { type: 'number', description: '價格共振容差，占價格百分比，預設 0.5' },
        includeTime: { type: 'boolean', description: '是否計算時間投影，預設 true' },
        pivotLabel: { type: 'string', description: '斐波那契時間窗的起算點 label，預設最後一點' },
        count: { type: 'integer', description: '讀取 K 線數量(用於時間換算)，預設 500，最大 500' },
      },
      required: ['points'],
    },
  },
  {
    name: 'find_swings',
    description: '以 ATR 過濾的 ZigZag 找出目前圖表的波段高低轉折點（高低交替），並回報最後確認轉折之後尚未確認的最極端點，作為數浪的候選點位；回傳的 time/price 可直接用於 validate_wave_count。開始數浪前呼叫。',
    parameters: {
      type: 'object',
      properties: {
        left: { type: 'integer', description: '轉折左側確認根數，預設 3' },
        right: { type: 'integer', description: '轉折右側確認根數，預設 3' },
        minAtrMult: { type: 'number', description: '相鄰轉折最小價差(ATR 倍數)，預設 1.5；0 表示不過濾' },
        count: { type: 'integer', description: '讀取 K 線數量，預設 300，最大 500' },
        limit: { type: 'integer', description: '回傳最近幾個轉折，預設 15，最大 30' },
      },
      required: [],
    },
  },
];

// ---------------------------------------------------------------- runTool
const fail = (error) => ({ ok: false, error, summary: `失敗：${error}`, warnings: [] });

async function tryBars(ctx, count) {
  if (!ctx || typeof ctx.getBars !== 'function') return null;
  try {
    const r = await ctx.getBars(count);
    const bars = Array.isArray(r) ? r : r && Array.isArray(r.bars) ? r.bars : null;
    return bars && bars.length ? bars : null;
  } catch (_) {
    return null;
  }
}

function stripInternal(arr) {
  return arr.map((x) => {
    const { _idx, ...rest } = x;
    return rest;
  });
}

/** 讓輸出 JSON < MAX_JSON_CHARS：依序縮減時間窗、日曆 iso、共振區。 */
function fitSize(obj) {
  const size = () => JSON.stringify(obj).length;
  const notes = [];
  const steps = [
    () => { if (obj.time && obj.time.zones.length > 3) { obj.time.zones = obj.time.zones.slice(0, 3); return 'zones'; } },
    () => { if (obj.time && obj.time.zones.length) { obj.time.zones = []; return 'zones'; } },
    () => { if (obj.time && obj.time.targets.some((x) => x.isoCal)) { obj.time.targets.forEach((x) => { delete x.isoCal; }); return 'isoCal'; } },
    () => { if (obj.price && obj.price.targets.length > 6) { obj.price.targets = obj.price.targets.slice(0, 6); return 'price targets'; } },
  ];
  for (const s of steps) {
    if (size() <= MAX_JSON_CHARS) break;
    const n = s();
    if (n) notes.push(n);
  }
  if (notes.length) obj.warnings.push(`輸出過長，已省略：${[...new Set(notes)].join('、')}`);
  return obj;
}

async function runValidate(args) {
  const res = validateWaveCount(args.points, { degree: typeof args.degree === 'string' ? args.degree : undefined });
  return res;
}

async function runProject(args, ctx) {
  const parsed = parsePoints(args.points, { min: 2 });
  if (!parsed.ok) return fail(parsed.error);
  const { pts } = parsed;
  const kind = parsed.kind;
  const warnings = [];
  if ((args.kind === 'impulse' || args.kind === 'correction') && args.kind !== kind) {
    warnings.push(`kind=${args.kind} 與 label 不符，已依 label 判定為 ${kind}`);
  }
  const clusterPct = Number.isFinite(Number(args.clusterPct)) && Number(args.clusterPct) > 0 ? Number(args.clusterPct) : 0.5;
  const pr = priceTargets(pts, kind, { clusterPct });
  if (pr.error) return fail(pr.error);
  if (pr.dropped) warnings.push(`已剔除 ${pr.dropped} 個會讓 W4 進入 W1 價格區的目標`);
  if (kind === 'impulse' && pts.length - 1 === 5) warnings.push('W5 已完成：目標為其後 A 浪(修正)的回撤位置');

  const last = pts[pts.length - 1];
  const out = {
    ok: true, kind, next: pr.next, direction: pr.direction,
    last: { label: last.label, price: roundPrice(last.price), t: last.time, iso: toTaipeiIso(last.time) },
    price: { targets: pr.targets, clusters: pr.clusters },
    time: null, summary: '', warnings,
  };

  let tf = null;
  if (ctx && typeof ctx.getSymbolInfo === 'function') {
    try { const si = await ctx.getSymbolInfo(); tf = si && si.resolution ? String(si.resolution) : null; } catch (_) { /* ignore */ }
  }
  if (tf) out.tf = tf;

  let clock = null;
  if (args.includeTime !== false) {
    const count = Math.min(Math.max(Math.round(Number(args.count)) || 500, 20), 500);
    const bars = await tryBars(ctx, count);
    clock = bars ? makeBarClock(bars) : null;
    const info = nextWaveInfo(kind, pts);
    let pivot = null;
    if (args.pivotLabel) {
      const lab = normLabel(args.pivotLabel);
      pivot = pts.find((p) => p.label === lab) || null;
      if (!pivot) warnings.push(`pivotLabel「${args.pivotLabel}」不在 points 中，改用最後一點`);
    }
    const tp = timeProjection(pts, kind, info.refs, clock, { pivot });
    out.time = {
      basis: tp.basis,
      refs: tp.refs,
      targets: stripInternal(tp.targets),
      zones: stripInternal(tp.zones),
      clusters: tp.clusters,
      note: clock
        ? 't/iso=以K線根數換算(跳過歷史上出現過的休市缺口)；tCal/isoCal=純日曆秒數估計(含休市)；皆為 Asia/Taipei'
        : 't/iso=純日曆秒數估計(無K線資料，未考慮休市缺口)；皆為 Asia/Taipei',
    };
    if (tp.pivot) out.time.pivot = tp.pivot;
    if (clock) {
      out.time.spacingSec = clock.spacingSec;
      out.time.lastBar = { t: clock.lastTime, iso: toTaipeiIso(clock.lastTime) };
      if (clock.mode === 'session-gaps' && clock.spanDays < 7) {
        warnings.push('K 線樣本不足一週，週末/休市缺口可能未計入時間換算');
      }
      if (tp.approx) warnings.push('部分點位超出已載入 K 線範圍，根數以平均間距近似');
      warnings.push('時間換算不含假日與夏令時間變動');
    } else {
      warnings.push('無法取得 K 線，時間投影只有日曆估計（未跳過休市缺口）');
    }
    if (!tp.targets.length) warnings.push('找不到可用的參考浪持續時間');
  }

  const near = pr.clusters.length ? `；價格共振區 ${pr.clusters.map((c) => c.p).join('、')}` : '';
  const t1 = out.time && out.time.targets.find((x) => x.r === 1);
  out.summary = `${kind === 'impulse' ? '推動浪' : 'ABC'}下一浪 ${pr.next}（${pr.direction === 'up' ? '向上' : '向下'}）：價格目標 ` +
    `${pr.targets.length ? pr.targets.slice(0, 3).map((x) => x.p).join('/') : '無'}${pr.targets.length > 3 ? '…' : ''}${near}` +
    (t1 ? `；時間 1.0×${t1.ref} 約 ${t1.iso}（${out.time.basis}）` : '');
  return fitSize(out);
}

async function runSwings(args, ctx) {
  const left = Math.min(Math.max(Math.round(Number(args.left)) || 3, 1), 20);
  const right = Math.min(Math.max(Math.round(Number(args.right)) || 3, 1), 20);
  const mult = Number.isFinite(Number(args.minAtrMult)) && args.minAtrMult !== undefined && args.minAtrMult !== null
    ? Math.max(0, Number(args.minAtrMult)) : 1.5;
  const count = Math.min(Math.max(Math.round(Number(args.count)) || 300, 20), 500);
  const limit = Math.min(Math.max(Math.round(Number(args.limit)) || 15, 1), 30);
  const bars = await tryBars(ctx, count);
  if (!bars) return fail('無法取得圖表 K 線');
  const { swings, pending, atr } = zigzagSwings(bars, { left, right, minAtrMult: mult });
  const fmt = (s) => ({ i: s.idx, time: s.time, price: roundPrice(s.price), type: s.type, iso: toTaipeiIso(s.time) });
  const shown = swings.slice(-limit).map(fmt);
  const warnings = [];
  if (!swings.length) warnings.push('找不到轉折點：K 線太少或過濾太嚴，請降低 minAtrMult/left/right');
  if (bars.length < 60) warnings.push(`僅 ${bars.length} 根 K 線，結果可能不穩`);
  const lastSw = shown[shown.length - 1];
  const res = {
    ok: true, bars: bars.length, atr: roundPrice(atr), params: { left, right, minAtrMult: mult },
    total: swings.length, swings: shown,
    pending: pending ? fmt(pending) : null,
    summary: swings.length
      ? `ATR 過濾後共 ${swings.length} 個轉折（列出最近 ${shown.length} 個），最新確認轉折 ${lastSw.type === 'H' ? '高' : '低'}點 ${lastSw.price}（${lastSw.iso}）` +
        (pending ? `；其後尚未確認的${pending.type === 'H' ? '高' : '低'}點 ${roundPrice(pending.price)}` : '')
      : '沒有找到轉折點',
    warnings,
  };
  while (JSON.stringify(res).length > MAX_JSON_CHARS && res.swings.length > 3) res.swings.shift();
  return res;
}

export async function runTool(name, args, ctx) {
  try {
    const a = args && typeof args === 'object' ? args : {};
    if (name === 'validate_wave_count') return await runValidate(a);
    if (name === 'project_wave_targets') return await runProject(a, ctx);
    if (name === 'find_swings') return await runSwings(a, ctx);
    return fail(`未知工具：${name}`);
  } catch (e) {
    return fail(String((e && e.message) || e));
  }
}
