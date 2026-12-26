/**
 * 「保留 AI 繪圖」的純邏輯（無 DOM、無 chrome API；側欄與測試共用）：
 *  - D2 回合結束是否要自動存到本機（planTurnSave）
 *  - D3 切換商品後是否要重新自動載入（createAutoLoadGuard / isSymbolChange）
 */

function normSymbol(sym) {
  return String(sym || '').trim().toUpperCase();
}

function tickerOf(sym) {
  const s = normSymbol(sym);
  return s.includes(':') ? s.split(':').pop() : s;
}

/** 兩個商品代號是否指同一檔（交易所前綴不同但 ticker 相同視為相同；任一為空視為無法判斷＝不相同） */
export function sameSymbol(a, b) {
  const na = normSymbol(a);
  const nb = normSymbol(b);
  if (!na || !nb) return false;
  return na === nb || tickerOf(na) === tickerOf(nb);
}

/** 商品是否由別的商品換過來（next 為空代表尚未連線，不算切換） */
export function isSymbolChange(prev, next) {
  if (!normSymbol(next)) return false;
  return !sameSymbol(prev, next);
}

/** 自動載入的「一次」判斷鍵：頁面工作階段 + 商品 */
export function makeAutoLoadKey(bridgeSession, symbol) {
  return `${bridgeSession || 'na'}|${normSymbol(symbol)}`;
}

/**
 * 自動載入的「每個鍵只做一次」防護。
 * resetSymbol(sym)：切換到 sym 時呼叫，移除該商品的所有鍵，使 A→B→A 回到 A 時能再載入一次。
 * 鍵只是「已嘗試過」的標記；真正避免重複繪製的是載入前的圖上實況檢查（get_ai_drawings 已剔除不在圖上的幽靈項目）。
 */
export function createAutoLoadGuard() {
  const keys = new Set();
  return {
    has: (key) => keys.has(key),
    add: (key) => { keys.add(key); },
    resetSymbol(symbol) {
      let removed = 0;
      for (const k of [...keys]) {
        const sym = k.slice(k.indexOf('|') + 1);
        if (sameSymbol(sym, symbol)) { keys.delete(k); removed++; }
      }
      return removed;
    },
    get size() { return keys.size; },
  };
}

const DRAW_TOOL_SET = new Set(['create_shape', 'create_multipoint_shape']);

/** 會在圖上新增繪圖的工具：draw_*、create_shape、create_multipoint_shape */
export function isDrawingTool(name) {
  const n = String(name || '');
  return n.startsWith('draw_') || DRAW_TOOL_SET.has(n);
}

/** 會清除圖上 AI 繪圖的工具（使用者明確要清空） */
export function isClearTool(name) {
  const n = String(name || '');
  return n === 'clear_ai_drawings' || n === 'remove_all_drawings';
}

/** 移除個別繪圖的工具（remove_drawing）：本輪存檔須以圖上為準（取代），否則被刪的圖會從已存清單復活（P8 D1） */
export function isRemoveTool(name) {
  return String(name || '') === 'remove_drawing';
}

/** 本輪是否成功移除過個別繪圖 */
export function didRemoveDrawings(tools) {
  return (Array.isArray(tools) ? tools : []).some((t) => t && t.status === 'ok' && isRemoveTool(t.name));
}

/**
 * 回合結束存檔時是否要「以目前圖上的規格取代已存清單」而不是合併：
 * 本輪執行過清除工具、移除過個別繪圖（D1），或回合開始前已由範本「先清舊圖」清掉（preCleared，D2）。
 */
export function shouldReplaceSaved(tools, { preCleared = false } = {}) {
  return Boolean(preCleared) || didClearDrawings(tools) || didRemoveDrawings(tools);
}

/** 本輪是否成功執行過清除繪圖的工具（clear_ai_drawings / remove_all_drawings） */
export function didClearDrawings(tools) {
  return (Array.isArray(tools) ? tools : []).some((t) => t && t.status === 'ok' && isClearTool(t.name));
}

/** 本輪是否成功執行過繪圖工具或 clear_ai_drawings（沒有的話根本不必查圖表） */
export function turnTouchedDrawings(tools) {
  return (Array.isArray(tools) ? tools : []).some(
    (t) => t && t.status === 'ok' && (isDrawingTool(t.name) || isClearTool(t.name) || isRemoveTool(t.name))
  );
}

/**
 * 回合結束時是否把目前的 AI 繪圖存到本機 cp_local_drawings。
 * @param {object} p
 * @param {string} p.startSymbol  回合開始時的商品
 * @param {string} p.endSymbol    回合結束時圖表的商品（get_ai_drawings 回傳）
 * @param {{name:string,status:string}[]} p.tools  本輪執行過的工具
 * @param {number} p.specsCount   回合結束時圖上實際存在的 AI 繪圖數（已剔除幽靈項目）
 * @param {boolean} [p.preCleared] 回合開始前已由範本「先清舊圖」清除（等同本輪執行過清除工具）
 * @returns {{save: boolean, reason: string}}
 */
export function planTurnSave({ startSymbol, endSymbol, tools, specsCount, preCleared = false } = {}) {
  const ok = (Array.isArray(tools) ? tools : []).filter((t) => t && t.status === 'ok');
  const drew = ok.some((t) => isDrawingTool(t.name));
  const cleared = Boolean(preCleared) || ok.some((t) => isClearTool(t.name));
  const removed = ok.some((t) => isRemoveTool(t.name));
  if (!drew && !cleared && !removed) return { save: false, reason: 'no-drawing-tool' };
  if (ok.some((t) => t.name === 'change_symbol')) return { save: false, reason: 'symbol-changed' };
  if (!sameSymbol(startSymbol, endSymbol)) return { save: false, reason: 'symbol-changed' };
  const n = Number(specsCount) || 0;
  if (n > 0 && drew) return { save: true, reason: 'drew' };
  if (n === 0 && cleared) return { save: true, reason: 'cleared' };
  // D1：移除了個別繪圖 → 以圖上剩下的為準（可為零張）
  if (removed) return { save: true, reason: 'removed' };
  return { save: false, reason: n === 0 ? 'nothing-on-chart' : 'no-new-drawing' };
}

/** 規格的穩定字串（鍵排序、略過每次繪製都會變的 id 類欄位），用來比對「同一個繪圖」 */
const VOLATILE_KEYS = new Set(['id', 'entityId', 'entityIds', 'labelId', 'shapeId']);

function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).filter((k) => !VOLATILE_KEYS.has(k) && v[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

export function specKey(spec) {
  return stableStringify(spec);
}

/**
 * 回合結束要寫入本機的規格清單（X1）：
 *  - 本輪執行過清除工具（cleared）→ 以目前圖上的規格取代（可為空＝使用者要清空）。
 *  - 否則 → 「已存規格 ∪ 目前規格」去重（以 specKey 比對，已存的排前面）。
 *    避免回合開始時還沒自動還原（已存 N 張）、AI 只畫 2 張就把存檔縮成 2 張。
 * 不修改傳入的陣列。
 */
export function mergeSavedSpecs({ saved, current, cleared } = {}) {
  const cur = Array.isArray(current) ? current : [];
  if (cleared) return cur.slice();
  const out = [];
  const seen = new Set();
  for (const spec of [...(Array.isArray(saved) ? saved : []), ...cur]) {
    if (!spec || typeof spec !== 'object') continue;
    const k = specKey(spec);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(spec);
  }
  return out;
}
