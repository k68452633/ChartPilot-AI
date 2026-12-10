// Structured trade plan (PlanV1) + consistency check between the plan and chart drawings.
// Pure ES module: no dependencies, no DOM / chrome APIs.
// bars (not used here) would be [{time(unix s), open, high, low, close, volume}] oldest first (readOhlcvBars in page-bridge.js).

/**
 * @typedef {Object} PlanScenarioV1
 * @property {string} name            e.g. '多方劇本'
 * @property {'long'|'short'} side
 * @property {number} probability     0-100; all scenarios are mutually exclusive and sum to ~100
 * @property {number} entry
 * @property {string} entryCondition  text, '' if none
 * @property {number} stop
 * @property {number[]} targets       ordered nearest first, beyond entry in the trade direction
 * @property {number[]} rr            R multiple per target (|target-entry| / |entry-stop|), 2 decimals
 * @property {string} invalidation    text
 * @property {{from:number|null,to:number|null}} timeWindow  unix seconds
 * @property {string} rationale       text (max 200 chars)
 *
 * @typedef {Object} PlanV1
 * @property {1} version
 * @property {string} symbol
 * @property {string} timeframe
 * @property {'bullish'|'bearish'|'neutral'} bias
 * @property {number|null} confidence 0-100
 * @property {number} createdAt       unix seconds
 * @property {PlanScenarioV1[]} scenarios
 */

const PRICE_PROP = { type: 'number' };

export const TOOL_DEFS = [
  {
    name: 'submit_trade_plan',
    description:
      '提交結構化交易計畫（劇本、機率、進場/停損/目標價、時間窗），並驗證價位方向、機率總和與時間窗。每次分析結束前都應呼叫，之後可供自我學習模組評分。',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: '商品代碼，省略則取目前圖表' },
        timeframe: { type: 'string', description: '週期，省略則取目前圖表' },
        bias: { type: 'string', description: 'bullish / bearish / neutral（或 偏多 / 偏空 / 中性）' },
        confidence: { type: 'number', description: '整體信心 0-100' },
        scenarios: {
          type: 'array',
          description: '互斥劇本，機率總和約 100',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              side: { type: 'string', description: 'long 或 short' },
              probability: { type: 'number', description: '0-100' },
              entry: PRICE_PROP,
              entryCondition: { type: 'string' },
              stop: PRICE_PROP,
              targets: { type: 'array', items: PRICE_PROP },
              invalidation: { type: 'string' },
              timeWindow: {
                type: 'object',
                properties: {
                  from: { type: 'string', description: 'unix 秒或 ISO 時間' },
                  to: { type: 'string', description: 'unix 秒或 ISO 時間' },
                },
              },
              rationale: { type: 'string' },
            },
            required: ['name', 'side', 'probability', 'entry', 'stop', 'targets'],
          },
        },
      },
      required: ['scenarios', 'bias', 'confidence'],
    },
  },
  {
    name: 'check_plan_consistency',
    description:
      '檢查交易計畫的進場/停損/目標價是否都有對應的圖上繪圖，且繪圖文字標籤的價格與位置相符。在畫完圖、回覆使用者前呼叫，傳入 list_drawings 的結果。',
    parameters: {
      type: 'object',
      properties: {
        plan: {
          type: 'object',
          description: 'submit_trade_plan 回傳的 plan',
          properties: {
            scenarios: {
              type: 'array',
              description: '[{name, entry, stop, targets:[number]}]',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  entry: PRICE_PROP,
                  stop: PRICE_PROP,
                  targets: { type: 'array', items: PRICE_PROP },
                },
              },
            },
          },
        },
        drawings: {
          type: 'array',
          description: '[{type, points:[{time, price}], text?}]',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string' },
              points: {
                type: 'array',
                items: { type: 'object', properties: { time: { type: 'number' }, price: PRICE_PROP } },
              },
              text: { type: 'string' },
            },
          },
        },
        tolerancePct: { type: 'number', description: '價位容許誤差（%），預設 0.1' },
        atr: { type: 'number', description: '可選：ATR 值，與 atrFraction 一起取代百分比容差' },
        atrFraction: { type: 'number', description: 'ATR 比例，預設 0.25' },
      },
      required: ['plan', 'drawings'],
    },
  },
];

// ---------- helpers ----------

export function roundNum(x, sig = 8) {
  return typeof x === 'number' && Number.isFinite(x) ? Number(x.toPrecision(sig)) : x;
}
const r2 = (x) => Math.round(x * 100) / 100;
const num = (v) => {
  if (typeof v === 'string' && v.trim() !== '') v = Number(v.replace(/,/g, ''));
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
};
const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * unix seconds | unix ms | numeric string | ISO string -> unix seconds (or null).
 * ISO strings WITHOUT a zone (e.g. "2026-01-05T10:30" or "2026-01-05") are read as Asia/Taipei (+08:00),
 * not as the machine's local time; strings with Z or an explicit offset keep that zone.
 */
export function parseTime(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'string' && !/^\s*-?\d+(\.\d+)?\s*$/.test(v)) {
    let t = v.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(t)) t += 'T00:00:00+08:00';
    else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(t)) t = t.replace(' ', 'T') + '+08:00';
    const ms = Date.parse(t);
    return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n > 1e11 ? n / 1000 : n);
}

const BIAS_MAP = {
  bullish: 'bullish', long: 'bullish', 偏多: 'bullish', 看多: 'bullish', 多: 'bullish', 多方: 'bullish',
  bearish: 'bearish', short: 'bearish', 偏空: 'bearish', 看空: 'bearish', 空: 'bearish', 空方: 'bearish',
  neutral: 'neutral', 中性: 'neutral', 盤整: 'neutral', 觀望: 'neutral',
};
const SIDE_MAP = { long: 'long', buy: 'long', 多: 'long', 做多: 'long', short: 'short', sell: 'short', 空: 'short', 做空: 'short' };

/**
 * Validate + normalise a plan. Errors make ok=false; warnings do not.
 * @returns {{ok:boolean, plan:PlanV1|null, errors:string[], warnings:string[]}}
 */
export function validatePlan(input, opts = {}) {
  const now = parseTime(opts.now) ?? Math.floor(Date.now() / 1000);
  const errors = [];
  const warnings = [];
  const src = input && typeof input === 'object' ? input : {};
  const rawScen = Array.isArray(src.scenarios) ? src.scenarios : [];
  if (rawScen.length === 0) errors.push('scenarios 不可為空');

  const bias = BIAS_MAP[String(src.bias ?? '').trim().toLowerCase()] || BIAS_MAP[String(src.bias ?? '').trim()];
  if (!bias) warnings.push('bias 無法辨識，已設為 neutral');
  let confidence = num(src.confidence);
  if (confidence == null) { warnings.push('缺少 confidence'); }
  else if (confidence < 0 || confidence > 100) { warnings.push('confidence 超出 0-100，已截斷'); confidence = Math.min(100, Math.max(0, confidence)); }

  const scenarios = rawScen.map((s, i) => {
    const tag = `劇本${i + 1}(${str(s?.name, 20) || '未命名'})`;
    const o = s && typeof s === 'object' ? s : {};
    const name = str(o.name, 40);
    if (!name) errors.push(`${tag}: 缺少 name`);
    const side = SIDE_MAP[String(o.side ?? '').trim().toLowerCase()] || SIDE_MAP[String(o.side ?? '').trim()];
    if (!side) errors.push(`${tag}: side 必須是 long 或 short`);
    const probability = num(o.probability);
    if (probability == null || probability < 0 || probability > 100) errors.push(`${tag}: probability 必須在 0-100`);
    const entry = num(o.entry);
    const stop = num(o.stop);
    if (entry == null) errors.push(`${tag}: entry 不是有效數字`);
    if (stop == null) errors.push(`${tag}: stop 不是有效數字`);
    const rawT = Array.isArray(o.targets) ? o.targets : [];
    const targets = rawT.map(num).filter((x) => x != null);
    if (targets.length === 0) errors.push(`${tag}: 至少需要一個有效目標價`);
    else if (targets.length < rawT.length) warnings.push(`${tag}: 已忽略無效目標價`);

    const rr = [];
    if (side && entry != null && stop != null) {
      const dir = side === 'long' ? 1 : -1;
      const risk = (entry - stop) * dir;
      if (risk <= 0) {
        errors.push(`${tag}: 停損 ${stop} 方向錯誤（${side === 'long' ? '多單停損須低於' : '空單停損須高於'}進場 ${entry}）`);
      } else {
        targets.forEach((t, k) => {
          const reward = (t - entry) * dir;
          if (reward <= 0) {
            errors.push(`${tag}: 目標 T${k + 1}=${t} 未超過進場價 ${entry}（${side}）`);
            rr.push(0);
          } else {
            const r = r2(reward / risk);
            rr.push(r);
            if (r < 1) warnings.push(`${tag}: T${k + 1} 的 R 倍數 ${r} < 1`);
          }
        });
        for (let k = 1; k < targets.length; k++) {
          if ((targets[k] - targets[k - 1]) * dir <= 0) { warnings.push(`${tag}: 目標價未由近到遠排列`); break; }
        }
      }
    }

    const tw = o.timeWindow && typeof o.timeWindow === 'object' ? o.timeWindow : {};
    const from = parseTime(tw.from);
    const to = parseTime(tw.to);
    if (tw.from != null && tw.from !== '' && from == null) warnings.push(`${tag}: timeWindow.from 無法解析`);
    if (tw.to != null && tw.to !== '' && to == null) warnings.push(`${tag}: timeWindow.to 無法解析`);
    if (from == null && to == null) warnings.push(`${tag}: 缺少時間窗，之後無法評分`);
    if (from != null && to != null && to <= from) errors.push(`${tag}: 時間窗 to 必須晚於 from`);
    else if (to != null && to <= now) errors.push(`${tag}: 時間窗已過期（to 不在未來）`);

    return {
      name, side: side || null, probability: probability == null ? null : roundNum(probability, 4),
      entry: roundNum(entry), entryCondition: str(o.entryCondition, 120),
      stop: roundNum(stop), targets: targets.map((t) => roundNum(t)), rr,
      invalidation: str(o.invalidation, 120), timeWindow: { from, to }, rationale: str(o.rationale, 200),
    };
  });

  const probs = scenarios.map((s) => s.probability).filter((p) => p != null);
  if (probs.length === scenarios.length && probs.length > 0) {
    const sum = probs.reduce((a, b) => a + b, 0);
    const dev = Math.abs(sum - 100);
    if (dev > 10) errors.push(`機率總和 ${roundNum(sum, 5)} 與 100 差距過大（互斥劇本須約 100）`);
    else if (dev > 2) warnings.push(`機率總和 ${roundNum(sum, 5)}，與 100 略有差距`);
  }

  const plan = {
    version: 1,
    symbol: str(src.symbol, 40),
    timeframe: str(src.timeframe, 20),
    bias: bias || 'neutral',
    confidence: confidence == null ? null : roundNum(confidence, 4),
    createdAt: now,
    scenarios,
  };
  return { ok: errors.length === 0, plan, errors, warnings };
}

/** Compact zh-TW Markdown table of a (normalised) plan. */
export function planToMarkdown(plan) {
  const fmtT = (t) => (t ? new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ') : '?');
  const head = `**${plan.symbol || '-'} ${plan.timeframe || ''}｜偏向：${plan.bias}｜信心：${plan.confidence ?? '-'}%**`;
  const rows = plan.scenarios.map((s) => {
    const tg = s.targets.map((t, i) => `${t}${s.rr?.[i] != null ? `(${s.rr[i]}R)` : ''}`).join(' / ');
    const w = s.timeWindow ? `${fmtT(s.timeWindow.from)}→${fmtT(s.timeWindow.to)}` : '-';
    return `| ${s.name} | ${s.side === 'long' ? '多' : '空'} | ${s.probability}% | ${s.entry} | ${s.stop} | ${tg} | ${w} |`;
  });
  return [head, '', '| 劇本 | 方向 | 機率 | 進場 | 停損 | 目標 | 時間窗(UTC) |', '|---|---|---|---|---|---|---|', ...rows].join('\n');
}

/** Price-like numbers found in a label ("Entry 65,000", "SL 0.8123"); tokens glued to letters (TP1) are ignored. */
export function extractPrices(text) {
  if (typeof text !== 'string') return [];
  const out = [];
  const re = /(?<![A-Za-z\d.,])\d[\d,]*(?:\.\d+)?(?![A-Za-z\d])/g;
  for (const m of text.matchAll(re)) {
    const v = Number(m[0].replace(/,/g, ''));
    if (Number.isFinite(v)) out.push(v);
  }
  return out;
}

function drawnPrices(d) {
  const pts = Array.isArray(d?.points) ? d.points : [];
  return pts.map((p) => num(p?.price)).filter((x) => x != null);
}

/**
 * Check that every entry/stop/target has a drawing and that drawing labels agree with where they are drawn.
 * Tolerance: atr*atrFraction when atr is given, else price*tolerancePct/100 (default 0.1%).
 */
export function checkConsistency(plan, drawings, opts = {}) {
  const scen = Array.isArray(plan?.scenarios) ? plan.scenarios : [];
  const draws = Array.isArray(drawings) ? drawings : [];
  const atr = num(opts.atr);
  const frac = num(opts.atrFraction) ?? 0.25;
  const pct = num(opts.tolerancePct) ?? 0.1;
  const tolOf = (price) => (atr != null && atr > 0 ? atr * frac : Math.abs(price) * pct / 100);

  const matched = [];
  const missing = [];
  const warnings = [];
  scen.forEach((s, si) => {
    if (!s || typeof s !== 'object') {
      warnings.push(`scenarios[${si}] 不是物件，已略過`);
      return;
    }
    const levels = [['entry', s.entry], ...(Array.isArray(s.targets) ? s.targets.map((t, k) => [`T${k + 1}`, t]) : []), ['stop', s.stop]];
    for (const [kind, raw] of levels) {
      const price = num(raw);
      if (price == null) continue;
      const tol = tolOf(price);
      let best = -1;
      let bestDiff = Infinity;
      draws.forEach((d, di) => {
        for (const p of drawnPrices(d)) {
          const diff = Math.abs(p - price);
          if (diff <= tol && diff < bestDiff) { best = di; bestDiff = diff; }
        }
      });
      if (best >= 0) matched.push({ scenario: s.name, kind, price: roundNum(price), drawing: best });
      else missing.push({ scenario: s.name, kind, price: roundNum(price) });
    }
  });

  const mismatched = [];
  draws.forEach((d, di) => {
    const prices = drawnPrices(d);
    if (!d?.text || prices.length === 0) return;
    const cands = extractPrices(d.text).filter((c) => prices.some((p) => p !== 0 && c / Math.abs(p) >= 0.5 && c / Math.abs(p) <= 2));
    if (cands.length === 0) return;
    const ok = cands.some((c) => prices.some((p) => Math.abs(p - c) <= tolOf(p)));
    if (!ok) mismatched.push({ drawing: di, type: d.type ?? null, drawnPrice: roundNum(prices[0]), labelPrices: cands.map((c) => roundNum(c)), text: String(d.text).slice(0, 60) });
  });

  const ok = missing.length === 0 && mismatched.length === 0;
  const total = matched.length + missing.length;
  const summary = ok
    ? `計畫的 ${total} 個價位都有對應繪圖，標籤與位置一致。`
    : `計畫 ${total} 個價位中缺少繪圖 ${missing.length} 個，標籤與位置不符 ${mismatched.length} 個，請補畫或修正。`;
  const cap = (a) => a.slice(0, 12);
  const out = { ok, summary, matched: cap(matched), missing: cap(missing), mismatched: cap(mismatched), counts: { matched: matched.length, missing: missing.length, mismatched: mismatched.length } };
  if (warnings.length) out.warnings = warnings;
  return out;
}

// ---------- tool entry ----------

export async function runTool(name, args = {}, ctx = {}) {
  if (name === 'submit_trade_plan') {
    const a = { ...(args || {}) };
    if ((!a.symbol || !a.timeframe) && typeof ctx?.getSymbolInfo === 'function') {
      try {
        const info = await ctx.getSymbolInfo();
        a.symbol = a.symbol || info?.symbol;
        a.timeframe = a.timeframe || info?.resolution;
      } catch { /* optional */ }
    }
    const v = validatePlan(a, { now: args?.now });
    if (!v.ok) {
      return { ok: false, errors: v.errors.slice(0, 10), warnings: v.warnings.slice(0, 10), summary: `交易計畫未通過驗證（${v.errors.length} 個錯誤），請修正後重新提交。` };
    }
    const out = { ok: true, plan: v.plan, markdown: planToMarkdown(v.plan), summary: `交易計畫已通過驗證，共 ${v.plan.scenarios.length} 個劇本。` };
    if (v.warnings.length) out.warnings = v.warnings.slice(0, 10);
    return out;
  }
  if (name === 'check_plan_consistency') {
    if (!args?.plan || !Array.isArray(args?.drawings)) {
      return { ok: false, summary: '需要 plan 與 drawings 兩個參數。', warnings: ['missing plan or drawings'] };
    }
    const r = checkConsistency(args.plan, args.drawings, args);
    if (args.drawings.length === 0) r.warnings = [...(r.warnings || []), 'drawings 為空，請確認已呼叫 list_drawings'];
    return r;
  }
  return { ok: false, summary: `未知工具：${name}` };
}
