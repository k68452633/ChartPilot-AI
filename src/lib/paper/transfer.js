/**
 * 模擬帳戶的匯出／匯入（檔案是使用者唯一的備份與搬移方式）。
 * 欄位規則一律用 store.js 的 accountProblem；這裡只多查匯入檔才需要的：版本轉換、陣列上限、重複 id、非有限數值。
 */
import { SCHEMA, VERSION, CAPS, createAccount } from './engine.js';
import { accountProblem, createPaperStore } from './store.js';

/** 版本轉換：{ 舊版本號: (舊資料) => 下一版資料 }。目前只有 v1，沒有任何轉換。 */
const MIGRATIONS = Object.freeze({});

export function migrate(obj) {
  let cur = obj;
  while (Number.isInteger(cur?.version) && cur.version < VERSION && Object.hasOwn(MIGRATIONS, cur.version)) {
    cur = MIGRATIONS[cur.version](cur);
  }
  return cur;
}

/** 帳戶狀態 -> 可直接 JSON.stringify 的匯出物件（帶著帳戶的每個欄位）。 */
export function exportAccount(state, now = new Date()) {
  const { schema, version, ...rest } = structuredClone(state);
  return { schema, version, exportedAt: now.toISOString(), ...rest };
}

const two = (n) => String(n).padStart(2, '0');

/** chartpilot-paper-YYYYMMDD-HHmm.json（本地時間）。 */
export function exportFileName(d = new Date()) {
  return `chartpilot-paper-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}.json`;
}

// 跨欄位規則：單一欄位試驗時會誤報，只採信整份檢查的結果
const CROSS_RULE = /^(paused does not match|cursor and lastPrice|cursor is missing|cursor is empty)/;

/** accountProblem 只回第一個問題；把各欄位逐一套進乾淨帳戶再問它，才能一次列出多項。 */
function fieldProblems(state) {
  const whole = accountProblem(state);
  if (!whole) return [];
  const base = createAccount({ now: 0 });
  const out = [whole];
  for (const k of Object.keys(base)) {
    const probe = { ...base, [k]: state[k] };
    if (k === 'peakEquity') probe.maxDrawdownPct = state.maxDrawdownPct;
    const p = accountProblem(probe);
    if (p && p.startsWith(k) && !CROSS_RULE.test(p) && !out.includes(p)) out.push(p);
  }
  return out;
}

function nonFinitePaths(value, path = '', out = []) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) out.push(path);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) nonFinitePaths(v, path ? `${path}.${k}` : k, out);
  }
  return out;
}

function duplicateIds(list) {
  const seen = new Set();
  const dup = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item?.id !== 'string') continue;
    if (seen.has(item.id)) dup.add(item.id);
    seen.add(item.id);
  }
  return [...dup];
}

const short = (v) => String(v).replace(/\s+/g, ' ').slice(0, 40);
const rejected = (...problems) => ({ ok: false, problems });

/**
 * 檢查匯入檔（已 JSON.parse 的物件）。
 * @returns {{ok:true, state:object, problems:[]} | {ok:false, problems:string[]}}
 *   state 只含帳戶欄位（去掉 exportedAt 等），內容與檔案相同。
 */
export function validateImport(obj) {
  try {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return rejected('檔案內容不是 JSON 物件');
    if (obj.schema !== SCHEMA) return rejected('不是 ChartPilot 模擬帳戶匯出檔（schema 不符）');
    if (!Number.isInteger(obj.version)) return rejected('缺少版本號，或版本號不是整數');
    if (obj.version > VERSION) return rejected(`檔案版本 ${obj.version} 比目前支援的 ${VERSION} 新，請先更新 ChartPilot`);
    const data = migrate(obj);
    if (data.version !== VERSION) return rejected(`檔案版本 ${short(obj.version)} 太舊，沒有可用的轉換方式`);

    const state = {};
    for (const k of Object.keys(createAccount({ now: 0 }))) {
      if (data[k] !== undefined) state[k] = structuredClone(data[k]);
    }
    const problems = [];
    for (const [name, cap] of Object.entries(CAPS)) {
      if (Array.isArray(state[name]) && state[name].length > cap) problems.push(`${name} 超過上限（${state[name].length} > ${cap}）`);
    }
    // 太大的整數加 1 會不變，新單就會同號
    if (typeof state.seq === 'number' && state.seq > 1e12) problems.push(`seq 過大（${short(state.seq)}）`);
    for (const name of ['orders', 'positions', 'fills', 'trades']) {
      const dup = duplicateIds(state[name]);
      if (dup.length) problems.push(`${name} 有重複的 id（${short(dup[0])}）`);
      // 編號由 seq 遞增產生：seq 比現有編號小，之後的新單會與舊單同號
      const ahead = Number.isInteger(state.seq) && state.seq >= 0 && (Array.isArray(state[name]) ? state[name] : []).find((x) => Number(/^[a-z]+(\d+)$/i.exec(String(x?.id ?? ''))?.[1] ?? 0) > state.seq);
      if (ahead) problems.push(`${name} 的 id ${short(ahead.id)} 大於 seq（${short(state.seq)}）`);
    }
    for (const path of nonFinitePaths(state).slice(0, 3)) problems.push(`${short(path)} 不是有限的數值`);
    problems.push(...fieldProblems(state).map((p) => `帳戶資料不合格：${p}`));
    return problems.length ? rejected(...problems) : { ok: true, state, problems };
  } catch (err) {
    return rejected(`檔案內容無法檢查：${short(err?.message || err)}`);
  }
}

/**
 * 驗證後覆寫帳戶，匯入的帳戶一律先設為使用者暫停。
 * target 是 createPaperRuntime() 或 createPaperStore()：兩者的 replaceAccount 都走儲存層的鎖。
 */
export async function importAccount(obj, target = createPaperStore()) {
  const v = validateImport(obj);
  if (!v.ok) return { ok: false, problems: v.problems, error: v.problems.slice(0, 3).join('；') };
  return target.replaceAccount({ ...v.state, userPaused: true, paused: true });
}
