/**
 * Pine auto-tune: search plan and final selection (pure, node-testable).
 *
 * Order (T6): baseline -> AI candidates -> grid of 5 levels per input (seeded random sample when it would use more than
 * half of the remaining budget) -> refine +-1 step around the top 3 by IS score. Identical value sets are never run twice.
 * Selection (T7) ranks by IS only; OOS is only a veto / overfit check and is never part of the ranking.
 *
 * input = { name, type: 'int'|'float'|'bool'|'options', min?, max?, step?, defval, options? }
 */

export const MAX_TUNE_INPUTS = 4;
export const GRID_LEVELS = 5;
export const REFINE_TOP = 3;

const fin = (v) => typeof v === 'number' && Number.isFinite(v);

// ───────────────────────── numbers ─────────────────────────

const clean = (v) => Number(v.toPrecision(12)); // drop float noise (0.1+0.2)
const decimalsOf = (step) => {
  const s = String(step);
  if (s.includes('e-')) return Number(s.split('e-')[1]) + (s.split('e-')[0].split('.')[1] || '').length;
  return (s.split('.')[1] || '').length;
};

/** Numeric range of an int/float input: explicit min/max, else [defval/2, defval*2] (int: >= 1). */
export function rangeOf(input) {
  const isInt = input.type === 'int';
  let lo = Number(input.min);
  let hi = Number(input.max);
  const d = Number(input.defval);
  const hasLo = input.min !== undefined && input.min !== null && fin(lo);
  const hasHi = input.max !== undefined && input.max !== null && fin(hi);
  if (!hasLo || !hasHi) {
    const a = fin(d) ? d / 2 : 0;
    const b = fin(d) ? d * 2 : 1;
    if (!hasLo) lo = Math.min(a, b);
    if (!hasHi) hi = Math.max(a, b);
    if (isInt) {
      if (!hasLo) lo = Math.max(1, Math.round(lo));
      if (!hasHi) hi = Math.max(lo, Math.round(hi));
    }
  }
  if (lo > hi) [lo, hi] = [hi, lo];
  return { lo, hi };
}

/** Step used for rounding levels and for the +-1 step refinement. */
export function stepOf(input) {
  const s = Number(input.step);
  if (fin(s) && s > 0) return s;
  if (input.type === 'int') return 1;
  // 以實際搜尋的範圍決定間距；範圍有縮小時取 1／2／5 開頭的整齊數字
  const full = rangeOf(input);
  const { lo, hi } = gridRangeOf(input);
  const sp = (hi - lo) / 20;
  if (!(sp > 0)) return 1;
  if (lo === full.lo && hi === full.hi) return clean(sp);
  const unit = 10 ** Math.floor(Math.log10(sp));
  return clean(unit * (sp / unit >= 5 ? 5 : sp / unit >= 2 ? 2 : 1));
}

/** Snap v onto the input's grid (lo + k*step), clamp into [lo,hi], int -> integer. */
export function snapValue(input, v) {
  const { lo, hi } = rangeOf(input);
  const step = stepOf(input);
  let x = Number(v);
  if (!fin(x)) return null;
  x = Math.min(hi, Math.max(lo, x));
  x = lo + Math.round((x - lo) / step) * step;
  if (input.type === 'int') x = Math.round(x);
  else x = Number(x.toFixed(input.step ? Math.min(12, Math.max(decimalsOf(step), decimalsOf(lo))) : 8));
  x = Math.min(hi, Math.max(lo, x));
  return clean(x);
}

/**
 * Range the grid covers. Real indicators often allow far more than makes sense (RSI length 1..2000),
 * so a range reaching past 4x the current value is narrowed to a third .. three times that value.
 * An explicit range from the caller (rangeGiven) is used as it is; AI candidates keep the full range.
 */
export function gridRangeOf(input) {
  const { lo, hi } = rangeOf(input);
  const c = Number(input.value ?? input.defval);
  if (input.rangeGiven || !fin(c) || c === 0) return { lo, hi };
  const far = c > 0 ? hi : -lo;
  if (far <= 4 * Math.abs(c)) return { lo, hi };
  const ends = [c / 3, c * 3].sort((a, b) => a - b);
  const a = Math.max(lo, ends[0]);
  const b = Math.min(hi, ends[1]);
  return a < b ? { lo: a, hi: b } : { lo, hi };
}

/** The levels tried for one input in the grid (sorted, unique). */
export function levelsFor(input) {
  if (input.type === 'bool') return [false, true];
  if (input.type === 'options') return Array.isArray(input.options) ? input.options.slice() : [];
  const { lo, hi } = gridRangeOf(input);
  const raw = [];
  for (let k = 0; k < GRID_LEVELS; k++) raw.push(lo + ((hi - lo) * k) / (GRID_LEVELS - 1));
  const out = [];
  for (const v of raw) {
    const s = snapValue(input, v);
    if (s !== null && !out.includes(s)) out.push(s);
  }
  return out.sort((a, b) => a - b);
}

// ───────────────────────── value sets ─────────────────────────

/** Stable identity of a value set (order of keys does not matter). */
export function valuesKey(values) {
  return JSON.stringify(
    Object.keys(values)
      .sort()
      .map((k) => [k, values[k]])
  );
}

/** Cartesian product of the levels of every input -> array of { name: value }. */
export function buildGrid(inputs) {
  let acc = [{}];
  for (const inp of inputs) {
    const lv = levelsFor(inp);
    if (!lv.length) continue;
    const next = [];
    for (const base of acc) for (const v of lv) next.push({ ...base, [inp.name]: v });
    acc = next;
  }
  return acc;
}

export function mulberry32(seed) {
  let a = Number(seed) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seeded sample of k distinct items (partial Fisher-Yates); same seed + same input -> same output. */
export function sampleSeeded(items, k, seed = 1) {
  const arr = items.slice();
  const rnd = mulberry32(seed);
  const m = Math.max(0, Math.min(k, arr.length));
  for (let i = 0; i < m; i++) {
    const j = i + Math.floor(rnd() * (arr.length - i));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.slice(0, m);
}

/** Neighbours of a value set: every input moved by +-1 step (bool flips, options move by index); other inputs unchanged. */
export function neighbors(inputs, values) {
  const out = [];
  for (const inp of inputs) {
    const cur = values[inp.name];
    const push = (v) => {
      if (v !== undefined && v !== null && v !== cur) out.push({ ...values, [inp.name]: v });
    };
    if (inp.type === 'bool') {
      push(!cur);
    } else if (inp.type === 'options') {
      const opts = Array.isArray(inp.options) ? inp.options : [];
      const i = opts.indexOf(cur);
      if (i >= 0) {
        push(opts[i - 1]);
        push(opts[i + 1]);
      }
    } else if (fin(cur)) {
      const step = stepOf(inp);
      for (const dir of [-1, 1]) {
        const v = snapValue(inp, cur + dir * step);
        if (v !== null && v !== cur) out.push({ ...values, [inp.name]: v });
      }
    }
  }
  return out;
}

/** Candidates from the AI/UI: keep known inputs only, snap numbers into range, fill gaps from baseline. Bad ones are dropped. */
export function sanitizeCandidates(inputs, baseline, candidates) {
  const out = [];
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (!c || typeof c !== 'object') continue;
    const v = { ...baseline };
    let ok = true;
    for (const inp of inputs) {
      if (!(inp.name in c)) continue;
      const raw = c[inp.name];
      if (inp.type === 'bool') {
        if (typeof raw !== 'boolean') ok = false;
        else v[inp.name] = raw;
      } else if (inp.type === 'options') {
        if (!Array.isArray(inp.options) || !inp.options.includes(raw)) ok = false;
        else v[inp.name] = raw;
      } else {
        const s = typeof raw === 'number' ? snapValue(inp, raw) : null;
        if (s === null) ok = false;
        else v[inp.name] = s;
      }
    }
    if (ok) out.push(v);
  }
  return out;
}

// ───────────────────────── search plan ─────────────────────────

/**
 * Stateful plan. Usage: loop { const t = s.next(); if (!t) break; run trial; s.record(t.values, isScoreOrNull); }
 * record() must be called before the next next() so that refinement sees the scores.
 * opts = { inputs, baseline (values now on the chart), candidates?, maxTrials, seed?, topK? }
 */
export function createSearch(opts) {
  const inputs = (opts.inputs || []).slice(0, MAX_TUNE_INPUTS);
  const baseline = { ...opts.baseline };
  const maxTrials = Math.max(0, Math.floor(Number(opts.maxTrials) || 0));
  const seed = opts.seed ?? 1;
  const topK = opts.topK ?? REFINE_TOP;
  const seen = new Set();
  const scores = new Map(); // key -> { values, isScore }
  let issued = 0;
  let skipped = 0;
  let phase = 'baseline';
  let queue = [baseline];
  let pendingPhase = 'baseline';
  let gridInfo = null;

  const fresh = (values) => {
    const k = valuesKey(values);
    if (seen.has(k)) {
      skipped++;
      return false;
    }
    return true;
  };

  const fill = () => {
    // advance until the queue holds something or the plan is exhausted
    for (;;) {
      if (queue.length) return true;
      if (phase === 'baseline') {
        phase = 'candidates';
        queue = sanitizeCandidates(inputs, baseline, opts.candidates);
      } else if (phase === 'candidates') {
        phase = 'grid';
        const remaining = maxTrials - issued;
        // grid points carry the baseline values of every other input, so each trial is a complete value set
        const all = buildGrid(inputs).map((v) => ({ ...baseline, ...v })).filter((v) => !seen.has(valuesKey(v)));
        let pick = all;
        let sampled = false;
        if (remaining > 0 && all.length > remaining / 2) {
          pick = sampleSeeded(all, Math.max(1, Math.floor(remaining / 2)), seed);
          sampled = true;
        }
        gridInfo = { size: all.length, used: pick.length, sampled };
        queue = pick;
      } else {
        phase = 'refine';
        const ranked = [...scores.values()]
          .filter((r) => fin(r.isScore))
          .sort((a, b) => b.isScore - a.isScore)
          .slice(0, topK);
        const nb = [];
        const dedupe = new Set();
        for (const r of ranked) {
          for (const v of neighbors(inputs, r.values)) {
            const k = valuesKey(v);
            if (seen.has(k) || dedupe.has(k)) continue;
            dedupe.add(k);
            nb.push(v);
          }
        }
        if (!nb.length) return false;
        queue = nb;
      }
    }
  };

  return {
    next() {
      while (issued < maxTrials) {
        if (!queue.length && !fill()) return null;
        const values = queue.shift();
        if (!fresh(values)) continue;
        seen.add(valuesKey(values));
        issued++;
        pendingPhase = phase;
        return { values: { ...values }, phase, index: issued };
      }
      return null;
    },
    record(values, isScore) {
      scores.set(valuesKey(values), { values: { ...values }, isScore: fin(isScore) ? isScore : null });
    },
    get issued() {
      return issued;
    },
    get skippedDuplicates() {
      return skipped;
    },
    get gridInfo() {
      return gridInfo;
    },
    get phase() {
      return pendingPhase;
    },
  };
}

// ───────────────────────── selection (T7) ─────────────────────────

/**
 * records: [{ values, is:{score,n,pf,net,dd}, oos:{...} }]; baseline: the record of the original values.
 * Rank by IS score only. Recommend the best candidate only when its IS > baseline IS AND its OOS >= baseline OOS
 * (all four scores non-null); otherwise keep the original.
 * overfit: OOS score < 0.5 * IS score, or OOS PF < 1 (PF null = no losing trade = fine).
 * Returns { recommend, keepOriginal, choice (record to apply), best (best IS candidate, may equal baseline), overfit, reason }.
 */
export function select(records, baseline, opts = {}) {
  const list = (Array.isArray(records) ? records : []).filter((r) => r && r.is && fin(r.is.score));
  const baseKey = baseline ? valuesKey(baseline.values) : null;
  const cands = list.filter((r) => valuesKey(r.values) !== baseKey);
  cands.sort((a, b) => b.is.score - a.is.score); // stable: ties keep trial order
  const best = cands[0] || null;
  const overfitOf = (r) => {
    if (!r || !r.oos) return false;
    const o = r.oos;
    const i = r.is?.score;
    return (fin(o.score) && fin(i) && o.score < (opts.overfitRatio ?? 0.5) * i) || (fin(o.pf) && o.pf < 1);
  };
  const keep = (reason) => ({
    recommend: false,
    keepOriginal: true,
    choice: baseline || null,
    best,
    overfit: overfitOf(best),
    reason,
  });
  if (!baseline || !baseline.is || !fin(baseline.is.score)) return keep('baseline IS score unavailable');
  if (!best) return keep('no scored candidate');
  if (!(best.is.score > baseline.is.score)) return keep('best IS score does not beat the baseline');
  const bo = baseline.oos?.score;
  const co = best.oos?.score;
  if (!fin(bo) || !fin(co)) return keep('OOS score missing (too few OOS trades) for the baseline or the best candidate');
  if (!(co >= bo)) return keep('best candidate OOS score is below the baseline OOS score');
  return { recommend: true, keepOriginal: false, choice: best, best, overfit: overfitOf(best), reason: 'IS improved and OOS not worse than the baseline' };
}
