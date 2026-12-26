/**
 * Pine 自動調參的執行器（側邊欄按鈕與 AI 的 tune_inputs 工具共用；不碰 DOM，可在 node 測試）。
 *
 * 安全規則（tuneloop T2/T3/T8）：
 *   - 第一次修改前先把原始設定寫入 chrome.storage.local（cp_tune_backup）；已有備份時拒絕開始。
 *   - 不論成功、停止或出錯，都還原原始設定並重新讀回比對；比對一致才刪備份，否則保留。
 *   - 同一時間只有一個調參（模組層級的鎖，按鈕與工具共用）。
 */

import { createSearch, select, rangeOf, stepOf, MAX_TUNE_INPUTS } from './search.js';
import { splitTradesByTime, strategyMetrics, scoreResult, normalizeIsRatio, DEFAULT_MIN_TRADES } from './score.js';
import { evaluateRule, alignSeriesByTime, normalizeRule } from './signals.js';
import { listInputs, setDefaults } from './source-defaults.js';

export const TUNE_BACKUP_KEY = 'cp_tune_backup';
export const TUNE_LIMITS = Object.freeze({
  ui: Object.freeze({ trials: 40, maxTrials: 120, minutes: 10, maxMinutes: 60 }),
  tool: Object.freeze({ trials: 30, maxTrials: 30, minutes: 3, maxMinutes: 3 }),
  d6MaxTrials: 15,
});

const MIN_TRIAL_GAP_MS = 1500;
const MAX_CONSECUTIVE_ERRORS = 3;
const UNCHANGED_REREAD_MS = 1000;
const HISTORY_BARS = 500;
const D6_WAIT_MS = 15000;
const D6_SETTLE_MS = 2000;
const PROPOSER_TIMEOUT_MS = 60000;

const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const defaultStorage = () => globalThis.chrome?.storage?.local || null;

// 整個側邊欄共用一把鎖：調參、套用、還原不可同時進行
let lock = null;
export const isTuneRunning = () => lock !== null;

/** 停止目前的調參（不論由按鈕或工具啟動） */
export function stopTune() {
  if (!lock) return false;
  lock.stopped = true;
  lock.abort.abort();
  return true;
}

function acquire(kind) {
  if (lock) return null;
  lock = { kind, stopped: false, abort: new AbortController() };
  return lock;
}

const BUSY_MSG = '已有一個調參作業在執行中，同一時間只能有一個。';

class Stopped extends Error {}
/** 不該重試的錯誤：立刻結束整個搜尋 */
class Fatal extends Error {
  constructor(message, reason) {
    super(message);
    this.reason = reason;
  }
}

// ───────────────────────── 頁面呼叫與備份 ─────────────────────────

/**
 * 第一次成功的呼叫決定圖表分頁，之後都指定同一個分頁：使用者切到另一個 TradingView 分頁，
 * 試驗與還原也不會跑到別的圖表。call.tab.id 可先指定（還原、套用）。
 */
function makeCall(execOnChart, tabId = null) {
  const tab = { id: tabId ?? null };
  const call = async (name, params = {}) => {
    let out;
    try {
      out = tab.id === null ? await execOnChart(name, params) : await execOnChart(name, params, { tabId: tab.id });
    } catch (err) {
      throw new Error(err?.message || String(err));
    }
    if (!out || out.status === 'error') {
      throw Object.assign(new Error(out?.result?.error || `${name} 執行失敗`), out?.tabGone && { tabGone: true });
    }
    if (tab.id === null && out.tabId != null) tab.id = out.tabId;
    return out.result || {};
  };
  call.tab = tab;
  return call;
}

export async function readTuneBackup(storage = defaultStorage()) {
  const got = await storage.get(TUNE_BACKUP_KEY);
  return got?.[TUNE_BACKUP_KEY] || null;
}

async function writeBackup(storage, backup) {
  await storage.set({ [TUNE_BACKUP_KEY]: backup });
}

/** 寫入本次的備份；別的作業留下的備份絕不覆蓋 */
async function saveOwnBackup(storage, backup) {
  const cur = await readTuneBackup(storage);
  if (!cur || cur.runId === backup.runId) await writeBackup(storage, backup);
}

/** 只刪自己那一份備份 */
async function deleteBackup(storage, runId) {
  const cur = await readTuneBackup(storage);
  if (cur && cur.runId === runId) await storage.remove(TUNE_BACKUP_KEY);
}

const sameValues = (inputs, values) => Object.entries(values).every(([id, v]) => inputs.get(id) === v);
const normCode = (s) => String(s ?? '').replace(/\r\n/g, '\n').trimEnd();

async function readInputMap(call, studyId) {
  const res = await call('get_study_inputs', { study_id: studyId });
  return { name: res.name, list: res.inputs || [], map: new Map((res.inputs || []).map((i) => [i.id, i.value])) };
}

/** 以 id 找指標；備援路徑重新加到圖表後 id 可能改變，才允許用唯一的同名指標 */
async function resolveStudy(call, studyId, name, byName) {
  const studies = (await call('get_studies', {})).studies || [];
  if (studies.some((s) => s.id === studyId)) return studyId;
  if (byName) {
    const same = studies.filter((s) => s.name === name);
    if (same.length === 1) return same[0].id;
  }
  throw new Error(`圖表上找不到指標「${name}」（id ${studyId}）`);
}

async function readPineSource(call) {
  let res = await call('pine_read_script', {});
  let code = String(res.code ?? '');
  for (let i = 0; res.truncated && res.next_start_line && i < 100; i++) {
    res = await call('pine_read_script', { start_line: res.next_start_line });
    code += `\n${res.code ?? ''}`;
  }
  if (res.truncated) throw new Error('腳本太長，無法完整讀取。');
  if (fin(res.total_lines) && code.split('\n').length !== res.total_lines) throw new Error('腳本讀取不完整。');
  if (!code.trim()) throw new Error('Pine 編輯器沒有程式碼。');
  return code;
}

async function writePine(call, code) {
  await call('pine_set_script', { code });
  const added = await call('pine_add_to_chart', {});
  if (!added.clicked) throw new Error(`無法把腳本加到圖表：${added.reason || '找不到按鈕'}`);
}

/** 等到圖表上的參數值等於 wanted（備援路徑用），回傳指標 id */
async function waitValues(call, { studyId, studyName, wanted, now, sleep, stopped }) {
  const t0 = now();
  for (;;) {
    if (stopped?.()) throw new Stopped();
    let id = null;
    try {
      id = await resolveStudy(call, studyId, studyName, true);
      const cur = await readInputMap(call, id);
      if (sameValues(cur.map, wanted)) return id;
    } catch (err) {
      if (now() - t0 >= D6_WAIT_MS) throw err;
    }
    if (now() - t0 >= D6_WAIT_MS) throw new Error('新的預設值沒有套用到圖表上的指標（可能手動改過參數）。');
    await sleep(1000);
  }
}

/**
 * 使用者可能點到同一分頁的另一個圖表窗格：找到指標所在的窗格並切過去。
 * 回傳原本的窗格編號（還原後切回）；不需要切換或找不到時回傳 null。
 */
async function focusStudyPane(call, backup) {
  const has = async () =>
    ((await call('get_studies', {})).studies || []).some((s) => s.id === backup.studyId || (backup.codeWritten && s.name === backup.studyName));
  if (await has()) return null;
  const all = await call('get_all_charts', {});
  if (!(all.count > 1)) return null;
  let found = false;
  try {
    for (let i = 0; i < all.count && !found; i++) {
      if (i === all.activeIndex) continue;
      await call('set_active_chart', { index: i });
      found = await has();
    }
  } finally {
    if (!found) await call('set_active_chart', { index: all.activeIndex });
  }
  return found ? all.activeIndex : null;
}

/**
 * 改寫腳本會讓圖表參數跟著程式碼的預設值走。回傳無法保證還原的參數名稱：
 * 在程式碼裡找不到唯一對應、讀不出預設值，或預設值和圖表上的值不同。
 */
function unsafeForRewrite(code, list) {
  const found = listInputs(code);
  return list
    .filter((i) => {
      const hits = found.filter((r) => r.title === i.name || r.varName === i.name);
      return hits.length !== 1 || !hits[0].literal || hits[0].defval !== i.value;
    })
    .map((i) => i.name);
}

/** 沒有在調的參數（id → 值），備援還原後要一起核對 */
const untuned = (list, ids) => Object.fromEntries(list.filter((i) => !ids.includes(i.id)).map((i) => [i.id, i.value]));

/** 依備份還原一次並重新讀回比對；不一致就丟出原因 */
async function restoreOnce(call, backup, { now, sleep }) {
  const d6 = !!backup.codeWritten;
  let studyId = await resolveStudy(call, backup.studyId, backup.studyName, d6);
  const before = await readInputMap(call, studyId);
  if (before.name !== backup.studyName) throw new Error(`id ${studyId} 現在是「${before.name}」，不是備份的「${backup.studyName}」`);
  if (d6) {
    await writePine(call, backup.code);
    studyId = await waitValues(call, { studyId, studyName: backup.studyName, wanted: backup.inputs, now, sleep });
    if (normCode(await readPineSource(call)) !== normCode(backup.code)) throw new Error('編輯器內容與備份的程式碼不一致');
    const cur = await readInputMap(call, studyId);
    const moved = cur.list.filter((i) => backup.others && i.id in backup.others && backup.others[i.id] !== i.value);
    if (moved.length) {
      const text = moved.map((i) => `${i.name} 原本是 ${backup.others[i.id]}，現在是 ${i.value}`).join('、');
      throw new Error(`調參的參數已改回，但其他參數不同，請手動改回：${text}`);
    }
  } else {
    let failed = null;
    try {
      await call('set_study_inputs', { study_id: studyId, values: backup.inputs });
    } catch (err) {
      failed = err;
    }
    // 不論呼叫結果如何，以重新讀回的值為準
    const after = await readInputMap(call, studyId);
    if (!sameValues(after.map, backup.inputs)) throw failed || new Error('重新讀回的參數值與原始值不同');
  }
}

/** sameChart：在別的分頁還原時，指標所在的窗格必須是同商品、同時框 */
async function restoreCore({ call, storage, backup, now, sleep, sameChart = false }) {
  let error = '';
  let note = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    let backTo = null;
    try {
      try {
        backTo = await focusStudyPane(call, backup);
      } catch (_) {
        /* 找不到窗格資訊：照原本的窗格還原，失敗會回報 */
      }
      try {
        if (sameChart) {
          const chart = await call('get_symbol_interval', {});
          if (chart.symbol !== backup.symbol || chart.interval !== backup.interval) {
            throw new Error(`原本的圖表分頁已關閉，請先把圖表切到 ${backup.symbol} ${backup.interval}`);
          }
        }
        await restoreOnce(call, backup, { now, sleep });
      } finally {
        note = '';
        if (backTo !== null) {
          const back = () => call('set_active_chart', { index: backTo });
          await back().catch(back).catch(() => {
            note = '無法切回你原本選的圖表窗格，請自行點選。';
          });
        }
      }
      try {
        await deleteBackup(storage, backup.runId);
      } catch (_) {
        /* 刪不掉只會讓下次多出現一次還原提示 */
      }
      return { ok: true, note };
    } catch (err) {
      error = err?.message || String(err);
      if (attempt === 0) await sleep(1500);
    }
  }
  // 失敗：確保備份還在（不覆蓋別人的）
  try {
    await saveOwnBackup(storage, backup);
  } catch (_) {}
  const orig = Object.entries(backup.inputs).map(([k, v]) => `${backup.labels?.[k] || k}=${v}`).join('、');
  return {
    ok: false,
    error: `無法還原「${backup.studyName}」的原始設定：${error}。備份已保留（${backup.symbol} ${backup.interval}，原始值 ${orig}）。`,
  };
}

/** 橫幅的「還原原始設定」 */
export async function restoreTuneBackup({ execOnChart, storage = defaultStorage(), now = Date.now, sleep = defaultSleep }) {
  if (!acquire('restore')) return { ok: false, error: BUSY_MSG };
  try {
    const backup = await readTuneBackup(storage);
    if (!backup) return { ok: true, nothing: true };
    // 優先還原當時的分頁；那個分頁已關閉（或瀏覽器重開過）才用目前的分頁
    let call = makeCall(execOnChart, backup.tabId);
    let sameChart = false;
    try {
      await call('get_symbol_interval', {});
    } catch (err) {
      if (err.tabGone) {
        call = makeCall(execOnChart);
        sameChart = true;
      }
    }
    return await restoreCore({ call, storage, backup, now, sleep, sameChart });
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    lock = null;
  }
}

/** 使用者確認後放棄備份（例如指標已被移除，永遠無法還原） */
export async function discardTuneBackup(storage = defaultStorage()) {
  if (lock) return false;
  await storage.remove(TUNE_BACKUP_KEY);
  return true;
}

/**
 * 把一組值套用到圖表（「套用最佳」與「改回原本設定」）。target 來自調參結果。
 * 套用前先寫備份，套用後讀回比對；失敗就回到套用前的設定。
 */
export async function applyTuneValues({ execOnChart, storage = defaultStorage(), now = Date.now, sleep = defaultSleep, target, values }) {
  if (!acquire('apply')) return { ok: false, error: BUSY_MSG };
  const call = makeCall(execOnChart, target.tabId);
  try {
    if (await readTuneBackup(storage)) return { ok: false, error: '還有未還原的備份，請先按「還原原始設定」。' };
    const chart = await call('get_symbol_interval', {});
    if (chart.symbol !== target.symbol || chart.interval !== target.interval) {
      return { ok: false, error: `圖表已切換（調參時是 ${target.symbol} ${target.interval}），未套用。` };
    }
    const studyId = await resolveStudy(call, target.studyId, target.studyName, target.d6);
    const cur = await readInputMap(call, studyId);
    if (cur.name !== target.studyName) return { ok: false, error: `指標已改變（現在是「${cur.name}」），未套用。` };
    const previous = Object.fromEntries(Object.keys(values).map((id) => [id, cur.map.get(id)]));
    const backup = {
      runId: `apply-${now()}-${Math.random().toString(36).slice(2, 8)}`,
      symbol: target.symbol,
      interval: target.interval,
      studyId,
      studyName: target.studyName,
      inputs: previous,
      labels: target.labels,
      startedAt: now(),
      tabId: call.tab.id,
    };
    let code = null;
    if (target.d6) {
      const changes = Object.fromEntries(Object.entries(values).map(([id, v]) => [target.labels[id], v]));
      const next = setDefaults(target.originalCode, changes);
      if (next.skipped.length) return { ok: false, error: '無法改寫腳本的預設值，未套用。' };
      code = next.code;
      backup.code = await readPineSource(call);
      backup.others = untuned(cur.list, Object.keys(values));
      if (unsafeForRewrite(backup.code, cur.list).length) return { ok: false, error: '圖表上的參數和腳本預設值不同，套用失敗時無法還原，未套用。' };
      backup.codeWritten = true;
    }
    await writeBackup(storage, backup);
    try {
      if (target.d6) {
        await writePine(call, code);
        await waitValues(call, { studyId, studyName: target.studyName, wanted: values, now, sleep });
      } else {
        await call('set_study_inputs', { study_id: studyId, values });
        const after = await readInputMap(call, studyId);
        if (!sameValues(after.map, values)) throw new Error('重新讀回的參數值與要套用的值不同');
      }
    } catch (err) {
      const back = await restoreCore({ call, storage, backup, now, sleep });
      return { ok: false, restored: back.ok, error: `套用失敗：${err.message}。${back.ok ? '已回到套用前的設定。' : back.error}` };
    }
    await deleteBackup(storage, backup.runId);
    return { ok: true, values: { ...values } };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    lock = null;
  }
}

// ───────────────────────── 可調參數 ─────────────────────────

/** TradingView 的 get_study_inputs 項目 -> search.js 的輸入；不可調的（source、text、時間…）回傳 null */
export function toTuneInput(raw) {
  if (!raw || raw.id === undefined) return null;
  const hasOptions = Array.isArray(raw.options) && raw.options.length > 0;
  const base = { name: String(raw.id), label: raw.name || String(raw.id), value: raw.value, defval: raw.defval ?? raw.value };
  if (['integer', 'float', 'price', 'text'].includes(raw.type) && hasOptions) {
    return { ...base, type: 'options', options: raw.options.slice() };
  }
  if (raw.type === 'bool') return { ...base, type: 'bool' };
  if (!['integer', 'float', 'price'].includes(raw.type) || !fin(raw.value)) return null;
  const out = { ...base, type: raw.type === 'integer' ? 'int' : 'float' };
  for (const k of ['min', 'max', 'step']) if (fin(raw[k])) out[k] = raw[k];
  return out;
}

function withRange(input, range) {
  if (!range || (input.type !== 'int' && input.type !== 'float')) return input;
  const out = { ...input };
  // 使用者／AI 的範圍只能縮小指標本身的限制
  if (fin(range.min)) out.min = fin(input.min) ? Math.max(input.min, range.min) : range.min;
  if (fin(range.max)) out.max = fin(input.max) ? Math.min(input.max, range.max) : range.max;
  if (fin(range.step) && range.step > 0) out.step = range.step;
  if (fin(range.min) || fin(range.max)) out.rangeGiven = true; // 有指定範圍就照用，不再縮到目前值附近
  return out;
}

function chooseInputs(rawInputs, wanted, candidates, ranges) {
  const tunable = rawInputs.map(toTuneInput).filter(Boolean);
  const listText = tunable.map((i) => `${i.name}（${i.label}）`).join('、') || '（沒有可調參數）';
  const find = (key) => tunable.find((i) => i.name === key) || tunable.find((i) => i.label === key);
  let keys = (Array.isArray(wanted) ? wanted : []).map((w) => (w && typeof w === 'object' ? w : { id: w }));
  const notes = [];
  if (!keys.length) {
    const fromCands = [...new Set((candidates || []).flatMap((c) => Object.keys(c || {})))];
    keys = fromCands.map((id) => ({ id }));
    if (!keys.length) {
      keys = tunable.slice(0, MAX_TUNE_INPUTS).map((i) => ({ id: i.name }));
      if (tunable.length > MAX_TUNE_INPUTS) notes.push(`未指定參數，只調前 ${MAX_TUNE_INPUTS} 個。`);
    }
  }
  const picked = [];
  for (const k of keys) {
    const hit = find(String(k.id));
    if (!hit) return { error: `參數「${k.id}」不存在或不可調。可調參數：${listText}` };
    if (!picked.some((p) => p.name === hit.name)) picked.push(withRange(hit, { ...ranges?.[hit.name], ...k }));
  }
  if (!picked.length) return { error: `沒有可調的參數。可調參數：${listText}` };
  if (picked.length > MAX_TUNE_INPUTS) return { error: `一次最多調 ${MAX_TUNE_INPUTS} 個參數。` };
  return { inputs: picked, notes };
}

/** 候選值的鍵接受 id 或名稱 */
function keyedById(inputs, candidates) {
  return (Array.isArray(candidates) ? candidates : [])
    .filter((c) => c && typeof c === 'object' && !Array.isArray(c))
    .map((c) => {
      const out = {};
      for (const [k, v] of Object.entries(c)) {
        const hit = inputs.find((i) => i.name === k) || inputs.find((i) => i.label === k);
        if (hit) out[hit.name] = v;
      }
      return out;
    })
    .filter((c) => Object.keys(c).length);
}

// ───────────────────────── 執行器 ─────────────────────────

const REASON_ZH = {
  'baseline IS score unavailable': '原始設定的樣本內交易數不足，沒有可比較的分數',
  'no scored candidate': '沒有任何候選組合有足夠的樣本內交易',
  'best IS score does not beat the baseline': '沒有任何組合在樣本內勝過原始設定',
  'OOS score missing (too few OOS trades) for the baseline or the best candidate': '樣本外交易數不足，無法驗證',
  'best candidate OOS score is below the baseline OOS score': '樣本內最佳組合在樣本外不如原始設定',
  'IS improved and OOS not worse than the baseline': '樣本內較好，且樣本外不比原始設定差',
};

const ABORT_REASONS = new Set(['chart_changed', 'disconnected', 'errors', 'unsupported']);

export const STOP_REASON_ZH = {
  done: '搜尋完畢',
  trials: '達到次數上限',
  time: '達到時間上限',
  stopped: '已停止',
  errors: `連續 ${MAX_CONSECUTIVE_ERRORS} 次失敗`,
  chart_changed: '圖表商品、時框或指標清單改變',
  disconnected: '與圖表頁面失去連線',
  unsupported: '無法評分',
};

/**
 * proposer({inputs, baseline, table, maxCandidates, signal}) -> [{id: value}]；table 只含樣本內資料。
 */
export function createTuneRunner({
  execOnChart,
  storage = defaultStorage(),
  now = Date.now,
  sleep = defaultSleep,
  proposer,
  proposerTimeoutMs = PROPOSER_TIMEOUT_MS,
} = {}) {
  const call = makeCall(execOnChart);

  async function run(opts = {}) {
    const ctl = acquire('run');
    if (!ctl) return { ok: false, error: BUSY_MSG };
    const onAbort = () => stopTune();
    try {
      if (opts.signal?.aborted) return { ok: false, error: '已中止，未開始調參。' };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      return await doRun(opts, ctl);
    } catch (err) {
      // 到這裡的錯誤都發生在第一次修改之前（之後的錯誤由 doRun 內部處理並還原）
      if (err instanceof Stopped) return { ok: false, error: '已停止，圖表未被修改。' };
      return { ok: false, error: err?.message || String(err) };
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
      lock = null;
    }
  }

  async function doRun(opts, ctl) {
    if (!storage) throw new Error('沒有可用的儲存空間，無法備份原始設定，不執行。');
    if (await readTuneBackup(storage)) {
      return { ok: false, hasBackup: true, error: '上一次調參的原始設定尚未還原。請先在 Pine 工作室按「還原原始設定」。' };
    }
    const stopped = () => ctl.stopped;
    const checkStop = () => {
      if (ctl.stopped) throw new Stopped();
    };
    const status = (text) => {
      try {
        opts.onStatus?.(text);
      } catch (_) {
        /* 畫面更新失敗不能影響還原 */
      }
    };

    const limits = opts.source === 'tool' ? TUNE_LIMITS.tool : TUNE_LIMITS.ui;
    const maxTrials = Math.min(limits.maxTrials, Math.max(1, Math.floor(Number(opts.maxTrials) || limits.trials)));
    const maxMinutes = Math.min(limits.maxMinutes, Number(opts.maxMinutes) > 0 ? Number(opts.maxMinutes) : limits.minutes);
    const startedAt = now();
    const maxMs = maxMinutes * 60000;
    const deadline = startedAt + maxMs - Math.min(30000, maxMs * 0.2); // 預留時間給最後一次試驗與還原

    const mode = opts.mode || (opts.rule ? 'signals' : 'strategy');
    if (mode !== 'strategy' && mode !== 'signals') throw new Error("mode 必須是 'strategy' 或 'signals'。");
    let rule = null;
    if (mode === 'signals') {
      const nr = normalizeRule(opts.rule);
      if (nr.error) throw new Error(`signals 模式需要 rule：${nr.error}`);
      if (!opts.stop || !opts.target) throw new Error('signals 模式需要 stop 與 target。');
      rule = nr.rule;
    }
    const isRatio = normalizeIsRatio(opts.isRatio);
    const minTrades = { ...DEFAULT_MIN_TRADES, ...opts.minTrades };
    const notes = [];

    status('讀取圖表與原始設定…');
    call.tab.id = null; // 每次調參重新決定圖表分頁
    const chart = await call('get_symbol_interval', {});
    const studies = (await call('get_studies', {})).studies || [];

    let studyId = opts.studyId ? String(opts.studyId) : '';
    if (!studyId && mode === 'strategy') {
      const name = (await call('get_strategy_trades', { count: 1 })).strategy;
      const same = studies.filter((s) => s.name === name);
      if (same.length === 1) studyId = same[0].id;
    }
    if (!studies.some((s) => s.id === studyId)) {
      const list = studies.map((s) => `${s.id}（${s.name}）`).join('、') || '（沒有）';
      throw new Error(`請指定 study_id。圖表上的指標：${list}`);
    }

    const meta = await readInputMap(call, studyId);
    const studyName = meta.name;
    const chosen = chooseInputs(meta.list, opts.inputs, opts.candidates, opts.ranges);
    if (chosen.error) throw new Error(chosen.error);
    const inputs = chosen.inputs;
    notes.push(...chosen.notes);
    const ids = inputs.map((i) => i.name);
    const labels = Object.fromEntries(inputs.map((i) => [i.name, i.label]));
    const baseline = Object.fromEntries(inputs.map((i) => [i.name, i.value]));

    // ── 資料讀取與評分 ──
    let bars = null;
    let tLast = null;
    let splitTime = null;
    let base = Number(opts.initialCapital) > 0 ? Number(opts.initialCapital) : null;
    const fallbackBase = base === null;

    async function readStrategy(isBaseline) {
      const r = await call('get_strategy_trades', { count: 5000 });
      if (r.shape === 'unknown' || (r.shape === 'open_only' && isBaseline)) {
        const keys = (r.trade_keys || r.report_keys || []).join(', ');
        const why = r.shape === 'open_only' ? '沒有任何已出場的交易' : `成交紀錄格式無法辨識（${keys}）`;
        throw new Fatal(`無法用策略成交評分：${why}。可改用 signals 模式（指定 rule）。`, 'unsupported');
      }
      const all = Array.isArray(r.trades) ? r.trades : [];
      const trades = all
        .filter((t) => fin(t.entry_time) && fin(t.exit_time) && fin(t.profit))
        .map((t) => ({ entryTime: t.entry_time, exitTime: t.exit_time, profit: t.profit }));
      if (isBaseline && !trades.length && all.some((t) => fin(t.exit_time))) {
        throw new Fatal('無法用策略成交評分：讀不到每筆交易的損益。可改用 signals 模式（指定 rule）。', 'unsupported');
      }
      if (isBaseline && r.strategy && r.strategy !== studyName) {
        notes.push(`注意：成交紀錄來自「${r.strategy}」，調整的指標是「${studyName}」，請確認兩者是同一個策略。`);
      }
      if (r.truncated && !notes.some((n) => n.includes('成交過多'))) notes.push('成交過多，最舊的交易未納入評分。');
      return { trades, sig: JSON.stringify([r.total, trades]) };
    }

    async function readSignals(id) {
      const r = await call('get_study_history', { study_id: id, count: HISTORY_BARS, max_chars: 1e7 });
      const st = r.studies?.[0];
      if (!st || st.error) throw new Error(st?.error || '讀不到指標數值。');
      const series = {};
      (st.plots || []).forEach((plot, k) => {
        const points = (st.rows || []).map((row) => ({ time: row[0], value: row[k + 1] }));
        const aligned = alignSeriesByTime(bars, points);
        for (const key of [plot.title, plot.id]) if (key && !(key in series)) series[key] = aligned;
      });
      return { series, sig: JSON.stringify([series[rule.plot] ?? null, series[rule.ref] ?? null]) };
    }

    const readData = (id, isBaseline = false) => (mode === 'strategy' ? readStrategy(isBaseline) : readSignals(id));

    function score(data) {
      if (mode === 'signals') {
        const res = evaluateRule(bars, data.series, rule, {
          stop: opts.stop,
          target: opts.target,
          maxBars: opts.maxBars,
          isRatio,
          minTrades,
          weights: opts.weights,
        });
        if (res.error) throw new Fatal(res.error, 'unsupported');
        return { is: res.is, oos: res.oos };
      }
      const { trades } = data;
      // 切割時間與正規化基準只定一次（原始設定），各次試驗才可比較
      if (splitTime === null && trades.length) {
        const sp = splitTradesByTime(trades, tLast, isRatio);
        splitTime = sp.splitTime;
        // 沒有樣本內資料就選不出參數，不必白跑其餘試驗
        if (sp.degenerate) throw new Fatal('讀不到 K 線時間或交易時間範圍太短，無法切出樣本內資料。', 'unsupported');
      }
      if (base === null && trades.length) {
        const abs = trades.map((t) => Math.abs(t.profit)).sort((a, b) => a - b);
        const m = abs.length >> 1;
        const median = abs.length % 2 ? abs[m] : (abs[m - 1] + abs[m]) / 2;
        if (median > 0) base = 10 * median;
      }
      const seg = (list, kind) => {
        const m = strategyMetrics(list, { initialCapital: base ?? undefined });
        if (fallbackBase) m.normalizerFallback = true;
        return scoreResult(m, kind, { minTradesBy: minTrades, weights: opts.weights });
      };
      return {
        is: seg(trades.filter((t) => t.entryTime < splitTime), 'is'),
        oos: seg(trades.filter((t) => !(t.entryTime < splitTime)), 'oos'),
      };
    }

    if (mode === 'signals') {
      const got = (await call('get_ohlcv_bars', { count: HISTORY_BARS })).bars || [];
      bars = got.slice(0, -1); // 最後一根尚未收盤
      if (bars.length < 50) throw new Error('K 線資料不足，無法回測。');
    } else {
      const got = (await call('get_ohlcv_bars', { count: 50 })).bars || [];
      tLast = got.length ? got[got.length - 1].time : null;
      if (fallbackBase) notes.push('讀不到初始資金：淨利與回撤是以「10 × 單筆損益中位數」為基準的百分比，不是帳戶報酬率。');
    }
    const baseData = await readData(studyId, true);
    if (mode === 'signals') {
      for (const key of [rule.plot, ...(typeof rule.ref === 'string' ? [rule.ref] : [])]) {
        const s = baseData.series[key];
        if (!s || !s.some(fin)) {
          throw new Error(`plot「${key}」不存在或沒有資料。可用的 plot：${Object.keys(baseData.series).join('、')}`);
        }
      }
    }
    // 讀取成交的同時參數被改掉：成績會記在錯的參數上
    if (JSON.stringify((await readInputMap(call, studyId)).list.map((i) => [i.id, i.value])) !== JSON.stringify(meta.list.map((i) => [i.id, i.value]))) {
      throw new Error('讀取原始成績時參數被改動，未開始調參，請重新執行。');
    }
    const baseScore = score(baseData);
    if (!baseScore.is.n) throw new Error('原始設定在樣本內沒有任何成交，沒有比較基準，未開始調參。請換較長的歷史資料或較寬鬆的原始設定。');
    checkStop();

    // ── 第一次修改前寫入備份 ──
    const runId = `${startedAt}-${Math.random().toString(36).slice(2, 8)}`;
    const backup = {
      runId,
      symbol: chart.symbol,
      interval: chart.interval,
      studyId,
      studyName,
      inputs: { ...baseline },
      labels,
      startedAt,
      tabId: call.tab.id,
    };
    await writeBackup(storage, backup);
    if ((await readTuneBackup(storage))?.runId !== runId) throw new Error('備份寫入失敗，不執行調參。');

    // ── 搜尋 ──
    const trials = [];
    const searchOpts = {
      inputs,
      baseline,
      candidates: keyedById(inputs, opts.candidates),
      maxTrials,
      seed: opts.seed ?? 1,
    };
    const search = createSearch(searchOpts);
    let currentId = studyId;
    let prevSig = baseData.sig;
    let trialCap = maxTrials;
    let d6 = false;
    let touched = false; // 是否可能已改到圖表；沒有就不需要還原
    let originalCode = null;
    let lastSetAt = null;
    let lastTrialMs = 0;
    let consecutive = 0;
    let stopReason = 'done';
    let stopDetail = '';

    const push = (rec) => {
      trials.push(rec);
      try {
        opts.onTrial?.(rec, { done: trials.length, max: trialCap });
      } catch (_) {}
    };
    const signature = (list, key) => list.map((s) => s[key]).sort().join('\u0001');
    const studiesKey = signature(studies, 'id');
    const namesKey = signature(studies, 'name');

    const others = (list) => JSON.stringify(list.filter((i) => !ids.includes(i.id)).map((i) => [i.id, i.value]));
    const othersKey = others(meta.list);

    /** expected：這次試驗套用的值；途中被改掉就不採用這筆 */
    async function checkChart(expected = null) {
      let now_;
      let list;
      try {
        now_ = await call('get_symbol_interval', {});
        list = (await call('get_studies', {})).studies || [];
      } catch (err) {
        throw new Fatal(err.message, 'disconnected');
      }
      if (now_.symbol !== chart.symbol || now_.interval !== chart.interval) {
        throw new Fatal(`圖表由 ${chart.symbol} ${chart.interval} 變成 ${now_.symbol} ${now_.interval}`, 'chart_changed');
      }
      // 備援路徑重新加到圖表時 id 可能改變，改比對名稱
      if (d6 ? signature(list, 'name') !== namesKey : signature(list, 'id') !== studiesKey) {
        throw new Fatal('圖表上的指標清單改變', 'chart_changed');
      }
      const cur = await readInputMap(call, currentId);
      if (others(cur.list) !== othersKey) throw new Fatal(`「${studyName}」的其他參數在途中被改動，前後成績無法比較`, 'chart_changed');
      if (expected && !sameValues(cur.map, expected)) {
        if (!touched) throw new Fatal('開始試驗前參數被改動，保留你改的值', 'chart_changed');
        throw new Error('參數在這次試驗途中被改動，不採用。');
      }
    }

    async function enterD6() {
      const code = await readPineSource(call);
      const decl = /(?:^|\n)[ \t]*(?:indicator|strategy)[ \t]*\(([^\n]*)/.exec(code);
      const titles = decl ? [...decl[1].matchAll(/(["'])((?:\\.|(?!\1).)*)\1/g)].map((m) => m[2]) : [];
      if (!titles.includes(studyName)) {
        throw new Fatal(`此頁面無法直接改參數，而 Pine 編輯器裡的腳本不是「${studyName}」，不改寫。`, 'unsupported');
      }
      const dry = setDefaults(code, Object.fromEntries(inputs.map((i) => [i.label, i.value])));
      if (dry.skipped.length) {
        const why = dry.skipped.map((s) => `${s.key}（${s.reason}）`).join('、');
        throw new Fatal(`此頁面無法直接改參數，腳本預設值也無法改寫：${why}`, 'unsupported');
      }
      // 手動改過的參數不在程式碼裡，編輯器的程式碼也可能比圖表上的新：
      // 只要有一個參數無法確認和程式碼一致，重新加到圖表後就可能回不去，不走這條路
      const manual = [
        ...unsafeForRewrite(code, meta.list),
        ...meta.list.filter((i) => i.defval !== undefined && i.value !== i.defval).map((i) => i.name),
      ];
      if (manual.length) {
        const which = [...new Set(manual)].join('、');
        throw new Fatal(`此頁面無法直接改參數，而「${which}」的值和腳本預設值不同或無法確認，改寫腳本後會無法還原，不執行`, 'unsupported');
      }
      originalCode = code;
      backup.code = code;
      backup.codeWritten = false;
      backup.others = untuned(meta.list, ids);
      await saveOwnBackup(storage, backup);
      d6 = true;
      trialCap = Math.min(maxTrials, TUNE_LIMITS.d6MaxTrials);
      notes.push(`此頁面無法直接改指標參數，改用「改寫腳本預設值」備援方式，最多 ${TUNE_LIMITS.d6MaxTrials} 次。`);
    }

    async function d6Apply(values) {
      const changes = Object.fromEntries(inputs.map((i) => [i.label, values[i.name]]));
      const next = setDefaults(originalCode, changes);
      if (next.skipped.length) throw new Error('無法改寫腳本預設值。');
      const chk = await call('pine_check', { source: next.code });
      const errors = chk.result?.errors || chk.errors || [];
      if (chk.success !== true && errors.length) throw new Error(`編譯錯誤：${errors[0].message || errors[0]}`);
      if (!touched) await checkChart(baseline);
      checkStop();
      backup.codeWritten = true;
      await saveOwnBackup(storage, backup);
      touched = true;
      await writePine(call, next.code);
      currentId = await waitValues(call, { studyId: currentId, studyName, wanted: values, now, sleep, stopped });
      backup.studyId = currentId;
      await saveOwnBackup(storage, backup);
      await sleep(D6_SETTLE_MS);
    }

    async function trial(values) {
      // 備份若被清掉就補寫自己的
      await saveOwnBackup(storage, backup);
      let applied = values;
      let unmoved = false;
      if (!d6) {
        const before = touched;
        touched = true; // 呼叫失敗時也當作可能改到了
        const r = await call('set_study_inputs', { study_id: currentId, values });
        const got = r.applied || {};
        if (r.via === 'none') touched = before;
        if (r.via === 'none' && ids.some((id) => got[id] !== values[id])) await enterD6();
        else {
          if (!r.ready) throw new Error('指標重算逾時，不採用這次資料。');
          applied = { ...values };
          for (const id of ids) if (got[id] !== undefined) applied[id] = got[id];
          unmoved = r.changed === false;
        }
      }
      if (d6) {
        await d6Apply(values);
        unmoved = true; // 沒有重算完成旗標：資料沒變就重讀一次
      }
      checkStop();
      let data = await readData(currentId);
      let unchanged = false;
      if (unmoved && (!d6 || data.sig === prevSig)) {
        await sleep(UNCHANGED_REREAD_MS);
        data = await readData(currentId);
        unchanged = data.sig === prevSig;
      }
      prevSig = data.sig;
      await checkChart(applied); // 試驗途中切換圖表或改參數：這筆資料不能用
      return { values: applied, ...score(data), unchanged };
    }

    try {
      while (true) {
        checkStop();
        if (now() + lastTrialMs >= deadline && trials.length) {
          stopReason = 'time';
          break;
        }
        if (trials.length >= trialCap) {
          stopReason = 'trials';
          break;
        }
        const next = search.next();
        if (!next) {
          stopReason = search.issued >= maxTrials ? 'trials' : 'done';
          break;
        }
        if (next.phase === 'baseline') {
          search.record(baseline, baseScore.is.score);
          push({ index: 1, phase: 'baseline', values: { ...baseline }, ...baseScore });
          if (!searchOpts.candidates.length && proposer && maxTrials > 1) {
            status('請 AI 建議候選組合（只提供樣本內資料）…');
            searchOpts.candidates = keyedById(inputs, await propose(inputs, baseline, baseScore.is, maxTrials, deadline, ctl, notes));
          }
          continue;
        }
        await checkChart(touched ? null : baseline);
        if (lastSetAt !== null && now() - lastSetAt < MIN_TRIAL_GAP_MS) await sleep(MIN_TRIAL_GAP_MS - (now() - lastSetAt));
        checkStop();
        status(`試驗 ${trials.length + 1}／${trialCap}…`);
        const t0 = now();
        lastSetAt = t0;
        const index = trials.length + 1;
        try {
          const res = await trial(next.values);
          consecutive = 0;
          search.record(next.values, res.unchanged ? null : res.is.score);
          push({ index, phase: next.phase, ...res });
        } catch (err) {
          if (err instanceof Stopped || err instanceof Fatal) throw err;
          search.record(next.values, null);
          push({ index, phase: next.phase, values: { ...next.values }, error: err.message });
          if (++consecutive >= MAX_CONSECUTIVE_ERRORS) {
            stopReason = 'errors';
            stopDetail = err.message;
            break;
          }
        }
        lastSetAt = now();
        lastTrialMs = now() - t0;
      }
    } catch (err) {
      if (err instanceof Stopped) stopReason = 'stopped';
      else if (err instanceof Fatal) {
        stopReason = err.reason;
        stopDetail = err.message;
      } else {
        stopReason = 'errors';
        stopDetail = err?.message || String(err);
      }
    }

    status('還原原始設定…');
    let restore = { ok: true };
    if (touched) restore = await restoreCore({ call, storage, backup, now, sleep });
    else await deleteBackup(storage, runId).catch(() => {});
    if (restore.note) notes.push(restore.note);

    // ── 挑選（只依樣本內排名；資料沒動的試驗不列入） ──
    const usable = trials.filter((t) => t.is && !t.unchanged);
    const baseRec = { values: { ...baseline }, ...baseScore };
    const sel = select(usable, baseRec);
    let reason = REASON_ZH[sel.reason] || sel.reason;
    if (sel.recommend && sel.overfit) reason = '樣本內較好，但樣本外落差太大';
    if (trials.length > 1 && !usable.some((t) => t.phase !== 'baseline') && trials.some((t) => t.unchanged)) {
      reason = '改參數後資料完全沒有變化（參數可能不影響訊號，或成交紀錄不是這個策略的）';
    }
    if (baseScore.is.score === null || baseScore.oos.score === null) {
      notes.push(`原始設定交易數不足（樣本內 ${baseScore.is.n} 筆、樣本外 ${baseScore.oos.n} 筆；至少要 ${minTrades.is}／${minTrades.oos}）。`);
    }
    // 中途中止：只試了一部分，或圖表已不是原本的，不給建議
    const aborted = ABORT_REASONS.has(stopReason);
    if (aborted) reason = `調參中途中止（${stopDetail || STOP_REASON_ZH[stopReason]}），結果不完整，請重新執行`;
    const unchangedCount = trials.filter((t) => t.unchanged).length;
    if (unchangedCount) notes.push(`${unchangedCount} 次試驗的資料沒有變化，不列入挑選。`);
    const slim = (r) => (r ? { values: r.values, is: r.is, oos: r.oos } : null);

    return {
      ok: true,
      mode,
      unit: mode === 'signals' ? 'R' : '%',
      symbol: chart.symbol,
      interval: chart.interval,
      study: { id: studyId, name: studyName },
      inputs: inputs.map((i) => {
        const out = { id: i.name, name: i.label, type: i.type };
        if (i.type === 'int' || i.type === 'float') Object.assign(out, { min: rangeOf(i).lo, max: rangeOf(i).hi, step: stepOf(i) });
        return out;
      }),
      isRatio,
      stopReason,
      stopDetail,
      trials,
      errorCount: trials.filter((t) => t.error).length,
      baseline: baseRec,
      best: slim(sel.best),
      aborted,
      recommend: sel.recommend && !aborted,
      overfit: sel.overfit,
      reason,
      notes,
      restored: restore.ok,
      restoreError: restore.ok ? '' : restore.error,
      // 套用／改回用；originalCode 只在備援路徑，不提供給 AI
      target: {
        symbol: chart.symbol,
        interval: chart.interval,
        studyId: d6 ? backup.studyId : studyId,
        studyName,
        labels,
        d6,
        originalCode,
        tabId: call.tab.id,
      },
    };
  }

  async function propose(inputs, baseline, is, maxTrials, deadline, ctl, notes) {
    let timer = null;
    let onStop = null;
    try {
      const task = proposer({
        inputs: inputs.map((i) => {
          const out = { id: i.name, name: i.label, type: i.type, options: i.options };
          if (i.type === 'int' || i.type === 'float') Object.assign(out, { min: rangeOf(i).lo, max: rangeOf(i).hi, step: stepOf(i) });
          return out;
        }),
        baseline: { ...baseline },
        table: [{ values: { ...baseline }, IS: { ...is } }],
        maxCandidates: Math.max(1, Math.min(8, Math.floor(maxTrials / 3))),
        signal: ctl.abort.signal,
      });
      const limit = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('逾時')), Math.max(0, Math.min(proposerTimeoutMs, deadline - now())));
        onStop = () => reject(new Stopped());
        ctl.abort.signal.addEventListener('abort', onStop, { once: true });
        if (ctl.stopped) onStop();
      });
      const out = await Promise.race([task, limit]);
      return Array.isArray(out) ? out : [];
    } catch (err) {
      if (err instanceof Stopped || ctl.stopped) throw new Stopped();
      notes.push(`AI 候選組合取得失敗（${err?.message || err}），只用格點搜尋。`);
      return [];
    } finally {
      clearTimeout(timer);
      if (onStop) ctl.abort.signal.removeEventListener('abort', onStop);
    }
  }

  return {
    run,
    stop: stopTune,
    readBackup: () => readTuneBackup(storage),
    restore: () => restoreTuneBackup({ execOnChart, storage, now, sleep }),
    apply: (target, values) => applyTuneValues({ execOnChart, storage, now, sleep, target, values }),
    discard: () => discardTuneBackup(storage),
  };
}

// ───────────────────────── AI 工具 tune_inputs ─────────────────────────

const r4 = (v) => (fin(v) ? Number(v.toPrecision(4)) : v);
/** 一段的指標（PF null＝沒有虧損交易） */
export const segmentSummary = (s) =>
  s ? { score: r4(s.score), trades: s.n, PF: s.n && s.pf === null ? '∞' : r4(s.pf), NET: r4(s.net), DD: r4(s.dd) } : null;

/** 工具的入口：上限 30 次／3 分鐘；結束時一定是原始設定，除非 apply:true 且勝出組合通過驗證且沒有過度擬合警訊 */
export async function runTuneTool(args = {}, deps = {}) {
  const runner = createTuneRunner(deps);
  const res = await runner.run({
    source: 'tool',
    studyId: args.study_id,
    inputs: args.inputs,
    ranges: args.ranges,
    mode: args.mode,
    rule: args.rule,
    stop: args.stop,
    target: args.target,
    maxBars: args.max_bars,
    maxTrials: args.max_trials,
    maxMinutes: args.max_minutes,
    candidates: args.candidates,
    signal: deps.signal,
  });
  if (!res.ok) return { status: 'error', result: { error: res.error } };

  const wantApply = args.apply === true || args.apply === 'true';
  let applied = false;
  let chartNow = res.restored ? 'original' : 'unknown';
  let applyNote = '';
  let values = res.baseline.values;
  if (wantApply) {
    if (!res.recommend) applyNote = '沒有建議套用的組合，保留原始設定。';
    else if (res.overfit) applyNote = '勝出組合有過度擬合警訊，不自動套用。';
    else if (!res.restored || deps.signal?.aborted || !['done', 'trials', 'time'].includes(res.stopReason)) {
      applyNote = '調參未正常結束，不套用。';
    } else {
      const out = await runner.apply(res.target, res.best.values);
      if (out.ok) {
        applied = true;
        chartNow = 'best';
        values = res.best.values;
      } else {
        applyNote = out.error;
        if (out.restored === false) chartNow = 'unknown';
      }
    }
  }

  const seg = (r) => (r ? { values: r.values, IS: segmentSummary(r.is), OOS: segmentSummary(r.oos) } : null);
  const top = res.trials
    .filter((t) => t.is && fin(t.is.score) && !t.unchanged && t.phase !== 'baseline')
    .sort((a, b) => b.is.score - a.is.score)
    .slice(0, 5)
    .map((t) => ({ values: t.values, IS: segmentSummary(t.is) }));
  const chartText = {
    original: '圖表目前是「原始設定」。',
    best: '圖表目前是「最佳組合」（已套用）。',
    unknown: '圖表目前的設定不確定：還原失敗，請告訴使用者到 Pine 工作室按「還原原始設定」。',
  }[chartNow];
  return {
    status: chartNow === 'unknown' ? 'error' : 'ok',
    result: {
      ...(chartNow === 'unknown' ? { error: res.restoreError || applyNote } : {}),
      chart: { settings: chartNow, text: chartText, values },
      applied,
      ...(applyNote ? { apply_note: applyNote } : {}),
      recommend: res.recommend && !res.overfit ? 'best' : 'keep_original',
      reason: res.reason,
      overfit: res.overfit,
      mode: res.mode,
      unit: res.unit === 'R' ? 'NET/DD 單位為 R' : 'NET/DD 單位為 %',
      study: res.study,
      inputs: Object.fromEntries(res.inputs.map((i) => [i.id, i.name])),
      stopped: STOP_REASON_ZH[res.stopReason] + (res.stopDetail ? `：${res.stopDetail}` : ''),
      trials: res.trials.length,
      failed_trials: res.errorCount,
      baseline: seg(res.baseline),
      best_in_sample: seg(res.best),
      other_trials_in_sample_only: top,
      notes: res.notes,
      caution: 'IS＝樣本內（用來挑選）、OOS＝樣本外（只用來驗證）。不要依 OOS 結果改候選值重跑。過去表現不代表未來。',
    },
  };
}
