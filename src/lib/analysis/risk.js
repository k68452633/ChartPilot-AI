// risk.js (impl24): position sizing + instrument info tools. Pure ES module, no dependencies.
// Specs, sessions and settlement dates come from ./symbols.js (each value there carries its source
// URL or an ASSUMED mark). Margins are never invented: the caller may pass `marginPerContract`.
// Units: riskPct is in PERCENT (1 = 1% of accountSize). Prices are in the chart's price units.

import { lookupSymbol, describeSpec, sessionOf, nextSettlement, formatLocal, SPEC_AS_OF } from './symbols.js';

const round = (x, d = 2) => (x == null || !Number.isFinite(x) ? x : Math.round(x * 10 ** d) / 10 ** d);
const decimalsOf = (step) => {
  const s = String(step);
  if (s.includes('e-')) return Number(s.split('e-')[1]) + (s.split('e-')[0].split('.')[1] || '').length;
  return (s.split('.')[1] || '').length;
};
const num = (v) => (v === '' || v == null ? NaN : Number(v));
const posNum = (v) => Number.isFinite(v) && v > 0;

/** Floor `qty` to a multiple of `step` without float noise (0.1 / 0.00001 -> 10000, not 9999.99). */
export function floorToStep(qty, step) {
  if (!posNum(step)) return Math.floor(qty);
  const d = decimalsOf(step);
  const n = Math.floor(qty / step + 1e-9);
  return Math.max(0, round(n * step, d));
}

/**
 * Pure sizing.
 * @param p { spec, entry, stop, accountSize, riskPct?, riskAmount?, targets?, marginPerContract?,
 *            feePerContract? (round-turn, same currency as the spec), accountCurrency? }
 * @returns { ok:false, error } | { ok:true, ...result }
 */
export function computePositionSize(p) {
  const warnings = [];
  const spec = p.spec;
  const entry = num(p.entry);
  const stop = num(p.stop);
  if (!spec) return { ok: false, error: '未知商品：請提供 symbol，或自行給 pointValue (每點價值)' };
  if (!posNum(entry) || !posNum(stop)) return { ok: false, error: 'entry 與 stop 必須是大於 0 的數字' };
  if (entry === stop) return { ok: false, error: 'entry 與 stop 相同，無法計算風險' };
  const account = num(p.accountSize);
  let riskAmount = num(p.riskAmount);
  const riskPctIn = num(p.riskPct);
  if (!posNum(riskAmount)) {
    if (!posNum(account)) return { ok: false, error: '需要 accountSize(帳戶大小) 搭配 riskPct，或直接給 riskAmount' };
    if (!posNum(riskPctIn) || riskPctIn > 100) return { ok: false, error: 'riskPct 必須介於 0 到 100 (單位為 %，1 代表 1%)' };
    riskAmount = (account * riskPctIn) / 100;
  } else if (posNum(riskPctIn)) {
    warnings.push('同時給了 riskAmount 與 riskPct，已採用 riskAmount');
  }
  const riskPctEffective = posNum(account) ? (riskAmount / account) * 100 : null;
  if (riskPctEffective != null && riskPctEffective > 2) warnings.push(`單筆風險 ${round(riskPctEffective, 2)}% 超過 2%，偏高`);
  if (riskPctEffective != null && riskPctEffective > 100) warnings.push('風險金額大於帳戶總額');

  const side = stop < entry ? 'long' : 'short';
  const stopDist = Math.abs(entry - stop);
  const pointValue = spec.pointValue;
  const tick = spec.tickSize;
  if (!posNum(pointValue)) return { ok: false, error: '商品缺少 pointValue' };
  if (posNum(tick) && stopDist < tick - 1e-12) warnings.push(`停損距離 ${round(stopDist, 8)} 小於一個 tick (${tick})，不可能成交在該價`);
  else if (posNum(tick) && stopDist < 2 * tick - 1e-12) warnings.push('停損距離不到 2 個 tick，滑價可能大於預期風險');

  const fee = posNum(num(p.feePerContract)) ? num(p.feePerContract) : 0;
  const riskPerContract = stopDist * pointValue + fee;
  const rawQty = riskAmount / riskPerContract;
  const step = posNum(spec.qtyStep) ? spec.qtyStep : 1;
  let contracts = floorToStep(rawQty, step);
  const minQty = posNum(spec.minQty) ? spec.minQty : step;
  if (contracts < minQty - 1e-12) {
    if (contracts > 0 || rawQty > 0) {
      warnings.push(`依風險預算只能買 ${round(rawQty, 6)}，低於最小單位 ${minQty}；部位為 0`);
    }
    contracts = 0;
  }
  if (contracts === 0) warnings.push(`口數為 0：單口風險 ${round(riskPerContract, 2)} ${spec.currency} 大於風險預算 ${round(riskAmount, 2)}，需放大帳戶/風險比例、縮小停損或改用較小合約`);

  const notionalPerUnit = entry * pointValue;
  const notional = contracts * notionalPerUnit;
  if (posNum(spec.minNotional) && contracts > 0 && notional < spec.minNotional) {
    warnings.push(`名目價值 ${round(notional, 2)} 低於交易所最小 ${spec.minNotional}，可能下不了單`);
  }
  const totalRisk = contracts * riskPerContract;

  const targets = [];
  const tin = Array.isArray(p.targets) ? p.targets : [];
  for (const raw of tin.slice(0, 6)) {
    const t = num(raw);
    if (!posNum(t)) { warnings.push(`目標價 ${raw} 無效，已略過`); continue; }
    const dir = side === 'long' ? t - entry : entry - t;
    if (dir <= 0) warnings.push(`目標價 ${t} 在進場價的虧損方向 (${side === 'long' ? '做多' : '做空'})`);
    targets.push({
      price: t,
      r: round(dir / stopDist, 2),
      profitPerContract: round(dir * pointValue - fee, 2),
      totalProfit: round(contracts * (dir * pointValue - fee), 2),
    });
  }

  let margin = null;
  const m = num(p.marginPerContract);
  if (posNum(m)) {
    margin = { perContract: m, total: round(contracts * m, 2), maxContractsByAccount: posNum(account) ? floorToStep(account / m, step) : null };
    if (posNum(account) && contracts * m > account) warnings.push(`所需保證金 ${round(contracts * m, 0)} 超過帳戶 ${round(account, 0)}，請減少口數`);
  } else if (spec.kind === 'future') {
    warnings.push('未提供 marginPerContract：保證金會變動，請自行確認所需保證金後再下單');
  }
  if (p.accountCurrency && String(p.accountCurrency).toUpperCase() !== spec.currency) {
    warnings.push(`帳戶幣別 ${String(p.accountCurrency).toUpperCase()} 與商品幣別 ${spec.currency} 不同，此處未做匯率換算`);
  }
  if (spec.kind === 'crypto-perp' || spec.kind === 'crypto-spot') {
    // Spot has no leverage: notional must fit in the account.
    if (spec.kind === 'crypto-spot' && posNum(account) && notional > account) warnings.push(`現貨名目價值 ${round(notional, 2)} 超過帳戶 ${round(account, 2)}（未用槓桿）`);
  }
  if ((spec.assumed || []).length) warnings.push(`規格含未查證欄位(${spec.assumed.join(',')})，請與券商/交易所核對`);

  return {
    ok: true,
    side,
    contracts,
    unit: spec.kind === 'future' ? '口' : spec.kind === 'fx' ? '手(lot)' : '單位',
    riskBudget: round(riskAmount, 2),
    riskPct: riskPctEffective == null ? null : round(riskPctEffective, 3),
    stopDistancePoints: round(stopDist, 8),
    riskPerContract: round(riskPerContract, 2),
    totalRisk: round(totalRisk, 2),
    actualRiskPct: posNum(account) ? round((totalRisk / account) * 100, 3) : null,
    notional: round(notional, 2),
    currency: spec.currency,
    targets,
    margin,
    warnings,
  };
}

const resolveSymbol = async (args, ctx) => {
  let sym = args && args.symbol;
  if (!sym && ctx && typeof ctx.getSymbolInfo === 'function') {
    try { sym = (await ctx.getSymbolInfo())?.symbol; } catch { /* fall through */ }
  }
  return sym ? String(sym).slice(0, 40) : '';
};

/** Apply user overrides (pointValue / tickSize / qtyStep / currency) on top of a spec, or build a custom spec. */
export function applyOverrides(spec, args) {
  const pv = num(args.pointValue);
  const tk = num(args.tickSize);
  const qs = num(args.qtyStep);
  const cur = args.currency ? String(args.currency).toUpperCase() : null;
  if (!posNum(pv) && !posNum(tk) && !posNum(qs)) return { spec, notes: [] };
  const base = spec || { id: 'CUSTOM', name: '自訂商品', kind: 'custom', exchange: '', currency: cur || '?', pointValue: 1, tickSize: null, qtyStep: 1, minQty: 1, assumed: [] };
  const out = { ...base };
  const notes = [];
  if (posNum(pv)) { out.pointValue = pv; notes.push(`使用自訂 pointValue=${pv}`); }
  if (posNum(tk)) { out.tickSize = tk; }
  if (posNum(qs)) { out.qtyStep = qs; out.minQty = qs; }
  out.assumed = (base.assumed || []).filter((k) => !((k === 'pointValue' && posNum(pv)) || (k === 'tickSize' && posNum(tk)) || ((k === 'qtyStep' || k === 'minQty') && posNum(qs))));
  return { spec: out, notes };
}

export const TOOL_DEFS = [
  {
    name: 'position_size',
    description: '依進場價、停損價、帳戶大小與風險比例(或風險金額)計算可下的口數/數量，並回傳單口風險、總風險、各目標價的 R 倍數與警告。使用者問「該下幾口」「風險多少」「這筆單的盈虧比」時呼叫；symbol 省略時使用目前圖表商品。',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'TradingView 商品代號，如 TAIFEX:TMF1!、BINANCE:BTCUSDT；省略則用目前圖表' },
        entry: { type: 'number', description: '進場價' },
        stop: { type: 'number', description: '停損價 (低於進場價為做多，高於為做空)' },
        accountSize: { type: 'number', description: '帳戶權益 (與商品同幣別)' },
        riskPct: { type: 'number', description: '單筆風險佔帳戶的百分比，1 代表 1%' },
        riskAmount: { type: 'number', description: '單筆風險金額；有給時優先於 riskPct' },
        targets: { type: 'array', items: { type: 'number' }, description: '目標價清單，用來算 R 倍數' },
        marginPerContract: { type: 'number', description: '每口保證金(使用者提供，系統不內建)' },
        feePerContract: { type: 'number', description: '每口來回手續費+稅，計入單口風險' },
        currency: { type: 'string', description: '帳戶幣別，與商品幣別不同時會警告' },
        pointValue: { type: 'number', description: '覆寫每點價值(未知商品或券商規格不同時)' },
        tickSize: { type: 'number', description: '覆寫最小跳動' },
        qtyStep: { type: 'number', description: '覆寫數量最小單位' },
      },
      required: ['entry', 'stop'],
    },
  },
  {
    name: 'symbol_info',
    description: '查詢商品規格(每點價值、最小跳動、幣別)、現在是否在交易時段(日盤/夜盤)以及下一個結算日。使用者問台指期/微台/小台合約規格、盤別、何時結算或到期時呼叫；symbol 省略時使用目前圖表商品。',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'TradingView 商品代號；省略則用目前圖表' },
        at: { type: 'number', description: '指定查詢時間 (unix 秒)，省略為現在' },
      },
      required: [],
    },
  },
];

export async function runTool(name, args = {}, ctx = {}) {
  args = args && typeof args === 'object' ? args : {};
  ctx = ctx || {};
  if (name === 'position_size') {
    const raw = await resolveSymbol(args, ctx);
    const looked = raw ? lookupSymbol(raw) : { found: false, warnings: [] };
    const { spec, notes } = applyOverrides(looked.found ? looked.spec : null, args);
    const r = computePositionSize({
      spec, entry: args.entry, stop: args.stop, accountSize: args.accountSize, riskPct: args.riskPct,
      riskAmount: args.riskAmount, targets: args.targets, marginPerContract: args.marginPerContract,
      feePerContract: args.feePerContract, accountCurrency: args.currency,
    });
    if (!r.ok) return { error: r.error, symbol: raw || null, warnings: looked.warnings || [] };
    const warnings = [...new Set([...(looked.warnings || []), ...notes, ...r.warnings])];
    const out = { symbol: raw || spec.id, spec: spec.id, ...r, warnings };
    delete out.ok;
    const unit = r.unit;
    out.summary = r.contracts > 0
      ? `${spec.name || spec.id} ${r.side === 'long' ? '做多' : '做空'}約 ${r.contracts} ${unit}，單口風險 ${r.riskPerContract} ${r.currency}，總風險 ${r.totalRisk} ${r.currency}${r.targets[0] ? `，第一目標 ${r.targets[0].r}R` : ''}。`
      : `依目前風險預算 ${r.riskBudget} ${r.currency} 無法開倉 (0 ${unit})，單口風險 ${r.riskPerContract} ${r.currency}。`;
    return out;
  }
  if (name === 'symbol_info') {
    const raw = await resolveSymbol(args, ctx);
    if (!raw) return { error: '沒有商品代號：請提供 symbol 或先開啟圖表' };
    const looked = lookupSymbol(raw);
    if (!looked.found) return { error: `未知商品 ${raw}`, warnings: looked.warnings, knownRoots: ['TX', 'MTX', 'TMF', 'TE', 'TF', 'ES', 'MES', 'NQ', 'MNQ', 'YM', 'RTY', 'BTCUSDT', 'EURUSD'] };
    const spec = looked.spec;
    const now = posNum(num(args.at)) ? Math.floor(num(args.at)) : (typeof ctx.now === 'number' ? ctx.now : Math.floor(Date.now() / 1000));
    const ses = sessionOf(now, spec);
    const st = nextSettlement(now, spec);
    const out = {
      symbol: raw, ...describeSpec(spec), specAsOf: SPEC_AS_OF, timeZone: spec.tz,
      session: ses && {
        inSession: ses.inSession, name: ses.name, label: ses.label, localTime: ses.localTime,
        ...(ses.endsAt ? { endsAtLocal: formatLocal(ses.endsAt, spec.tz) } : {}),
        ...(ses.nextOpen ? { nextOpenLocal: formatLocal(ses.nextOpen, spec.tz) } : {}),
        ...(ses.note ? { note: ses.note } : {}),
      },
      settlement: st ? { date: st.date, daysAway: st.daysAway, isToday: st.isToday, contractMonth: st.contractMonth, rule: st.rule, ...(st.adjustedForHoliday ? { adjustedForHoliday: true, nominalDate: st.nominalDate } : {}) } : null,
      warnings: [...(looked.warnings || []), ...(st && st.warning ? [st.warning] : [])],
    };
    const sess = ses ? (ses.inSession ? `目前為${ses.label}` : '目前休市') : '';
    out.summary = `${spec.name}：每點 ${spec.pointValue} ${spec.currency}，最小跳動 ${spec.tickSize ?? '未知'}；${sess}${st ? `；下次結算日 ${st.date}（${st.daysAway} 天後）` : ''}。`;
    if (spec.assumed.length) out.warnings.push(`未查證欄位：${spec.assumed.join(',')}`);
    return out;
  }
  return { error: `risk.js 沒有工具 ${name}` };
}
