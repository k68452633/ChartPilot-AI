/**
 * Pine「loop back」自動檢查迴圈的純邏輯（不碰 DOM、不碰擴充功能 API，可在 node 直接測試）。
 *
 * 流程（由 sidepanel 驅動）：
 *   Pine 模式回合成功寫入程式碼（pine_set_script / pine_edit_script）
 *   → 讀編輯器程式碼並存一個本機版本 → 讀編譯錯誤
 *   → 有錯：自動送出「修正編譯錯誤」回合
 *   → 無錯：按「加到圖表／更新圖表」→ 等圖表繪製 → 再查一次錯誤（使用者開啟自動儲存時，此時才 pine_save）
 *     → 截圖（AI 可在上一則回覆最後用 `TIMEFRAMES: 15,60,240` 指定最多 3 個時框，截完會切回使用者原時框）
 *     → 自動送出「截圖比對」回合，AI 判斷正確就回覆 [PINE_OK]，否則直接用工具改程式碼 → 下一輪。
 *   最多 PINE_LOOP_MAX_ROUNDS 輪自動回合；最後一輪若又改了程式碼且編譯無錯，再做一次只判斷、不修正的
 *   「最終確認」回合（不增加輪數），之後停下來請使用者確認。
 */

export const PINE_LOOP_MAX_ROUNDS = 10;
/** 每輪截圖最多切換到幾個時框（另加 1 次切回原時框） */
export const PINE_LOOP_MAX_TIMEFRAMES = 3;
export const PINE_OK_MARKER = '[PINE_OK]';
export const PINE_VERSIONS_KEY = 'cp_pine_versions';
export const PINE_VERSIONS_CAP = 50;
/** 單一版本保存的程式碼上限（字元）；TradingView 腳本本身遠小於此 */
export const PINE_VERSION_CODE_MAX = 200000;
/** 原始需求放進自動提示時的長度上限 */
export const ORIGINAL_REQUEST_MAX = 2000;

/** 會改動編輯器程式碼的工具 */
export const PINE_WRITE_TOOLS = new Set(['pine_set_script', 'pine_edit_script']);

/** 停止原因 → 顯示給使用者的中文（{r} = 目前輪數，{max} = 上限） */
export const STOP_REASON_TEXT = {
  passed: '🔁 Pine 自動檢查：第 {r} 輪通過 ✅',
  'max-rounds': '🔁 Pine 自動檢查：已達 {max} 輪仍未通過，請確認',
  unverified: '🔁 Pine 自動檢查：已達 {max} 輪，最後確認時 AI 又修改了程式碼（未經檢查，已另存版本），請確認',
  'same-errors': '🔁 Pine 自動檢查：連續兩次出現相同的編譯錯誤，已停止，請確認',
  'no-code': '🔁 Pine 自動檢查：第 {r} 輪 AI 沒有修改程式碼，已停止，請確認結果',
  stopped: '🔁 Pine 自動檢查：已手動停止',
  'user-message': '🔁 Pine 自動檢查：你送出了新訊息，自動檢查已停止',
  'mode-changed': '🔁 Pine 自動檢查：已切換模式，自動檢查已停止',
  'symbol-changed': '🔁 Pine 自動檢查：圖表商品已變更，自動檢查已停止',
  disabled: '🔁 Pine 自動檢查：已關閉自動檢查迴圈',
  error: '🔁 Pine 自動檢查發生錯誤，已停止',
};

/** 版本狀態 → 版本紀錄列表顯示文字 */
export const VERSION_STATUS_TEXT = {
  'compile-error': '編譯錯誤',
  checking: '已截圖送 AI 檢查',
  passed: '通過',
  'max-rounds': '達上限未通過',
  unverified: '未驗證（最後確認時 AI 又修改）',
  'same-errors': '重複編譯錯誤',
  'no-code': 'AI 未再修改',
  stopped: '已停止',
  'user-message': '已停止（新訊息）',
  'mode-changed': '已停止（切換模式）',
  'symbol-changed': '已停止（換商品）',
  disabled: '已停止（關閉迴圈）',
  error: '錯誤',
};

// ── 回合資訊 ──────────────────────────────────────────────

/** 本輪是否成功寫入過 Pine 程式碼（pine_set_script / pine_edit_script 狀態 ok） */
export function turnWroteCode(tools) {
  return (Array.isArray(tools) ? tools : []).some((t) => t && t.status === 'ok' && PINE_WRITE_TOOLS.has(t.name));
}

/** 回覆的第一個非空白行（去掉前後空白）；沒有就回傳 '' */
export function firstNonEmptyLine(text) {
  const line = String(text || '')
    .split(/\r?\n/)
    .find((l) => l.trim() !== '');
  return line ? line.trim() : '';
}

/**
 * 回覆是否帶 [PINE_OK] 標記：只看第一個非空白行，且標記必須在該行開頭
 * （允許前面有空白或 markdown 的 * _ > # ` 符號，例如 **[PINE_OK]**；大小寫不拘）。
 * 第二行以後、或句中引用「不要回覆 [PINE_OK]」都不算通過。
 */
export function hasPineOkMarker(text) {
  return /^[>*_#`\s]*\[PINE_OK\]/i.test(firstNonEmptyLine(text));
}

/** 編譯錯誤正規化：[{line, message}]，略過非物件 */
export function normalizeErrors(errors) {
  return (Array.isArray(errors) ? errors : [])
    .filter((e) => e && typeof e === 'object')
    .map((e) => ({
      line: Number.isFinite(Number(e.line)) ? Number(e.line) : 0,
      message: String(e.message ?? '').replace(/\s+/g, ' ').trim(),
    }));
}

/** 錯誤集合的穩定字串（順序無關）；沒有錯誤回傳 '' */
export function errorsKey(errors) {
  const list = normalizeErrors(errors).map((e) => `${e.line}:${e.message}`);
  list.sort();
  return list.join('\n');
}

/** 與上一輪相同的編譯錯誤（兩者都非空且集合相同） */
export function isRepeatedErrors(prevKey, errors) {
  const k = errorsKey(errors);
  return Boolean(prevKey) && Boolean(k) && k === prevKey;
}

function normSym(sym) {
  return String(sym || '').trim().toUpperCase();
}

// ── 迴圈狀態與決策 ──────────────────────────────────────────

/**
 * 使用者自己的回合結束後是否開始迴圈：開關開著、Pine 模式、回合正常結束、且成功寫入程式碼。
 */
export function shouldStartLoop({ enabled, mode, outcome, wroteCode, autoReplay } = {}) {
  // 重新生成自動檢查回合（autoReplay）：只當一般回合重送，不以隱藏的自動提示當「原始需求」開新迴圈
  if (autoReplay) return false;
  return Boolean(enabled) && mode === 'pine' && outcome === 'ok' && Boolean(wroteCode);
}

export function createLoopState({ originalRequest = '', symbol = '', maxRounds = PINE_LOOP_MAX_ROUNDS, now = Date.now() } = {}) {
  const max = Number.isInteger(maxRounds) && maxRounds > 0 ? maxRounds : PINE_LOOP_MAX_ROUNDS;
  return {
    id: `pl_${Number(now).toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    originalRequest: String(originalRequest || '').trim().slice(0, ORIGINAL_REQUEST_MAX),
    symbol: String(symbol || ''),
    mode: 'pine',
    round: 0, // 已送出的自動回合數
    maxRounds: max,
    lastErrorsKey: '',
    versions: 0, // 本迴圈已存的版本數
    finalJudge: false, // 已達上限後的「最終確認」回合（只判斷、不再修正）
    timeframes: [], // AI 上一則回覆指定的截圖時框（下一次檢查用；空 = 只截目前時框）
  };
}

/** 送出下一個自動回合前：輪數 +1（回傳新物件） */
export function nextRoundState(state) {
  return { ...state, round: (state?.round || 0) + 1 };
}

/**
 * 送出自動回合前的狀態：修正／截圖比對回合輪數 +1；最終確認回合（kind 'final'）不加輪數，
 * 所以總共最多 maxRounds 個修正回合 + 1 個只判斷的回合。回傳新物件。
 */
export function autoSendState(state, kind) {
  return kind === 'final' ? { ...state } : nextRoundState(state);
}

/** 編譯錯誤的一行摘要（結果列用）：第 n 行：訊息；…（最多 max 筆） */
export function errorsDetail(errors, max = 3) {
  const list = normalizeErrors(errors);
  if (!list.length) return '';
  const s = list
    .slice(0, max)
    .map((e) => `第 ${e.line} 行：${e.message}`)
    .join('；');
  return list.length > max ? `${s}；…另有 ${list.length - max} 個` : s;
}

/** AI 判斷的一行摘要（結果列用）：第一個非空白行，去掉 markdown 符號，最多 120 字 */
export function judgementDetail(text, maxChars = 120) {
  const s = firstNonEmptyLine(text).replace(/^[>*_#`\s-]+/, '').replace(/[*_`]+$/, '').trim();
  return s.length > maxChars ? `${s.slice(0, maxChars)}…` : s;
}

// ── 截圖時框（AI 在回覆最後一行 `TIMEFRAMES: 15,60,240` 指定）────────────

/** 單一時框字串 → TradingView 代碼（15、60、1D、1W…）；無效回傳 ''。支援 4H（= 240）、D／W／M（= 1D／1W／1M）。 */
export function normalizeTimeframe(raw) {
  const s = String(raw ?? '')
    .replace(/[`*_"'「」()（）[\]]/g, '')
    .trim()
    .toUpperCase();
  if (!s) return '';
  let m = /^(\d{1,4})$/.exec(s); // 分鐘
  if (m) return Number(m[1]) > 0 ? String(Number(m[1])) : '';
  m = /^(\d{1,3})?([SDWM])$/.exec(s); // 秒、日、週、月
  if (m) {
    const n = m[1] === undefined ? 1 : Number(m[1]);
    return n > 0 ? `${n}${m[2]}` : '';
  }
  m = /^(\d{1,2})H$/.exec(s); // 小時 → 分鐘
  if (m && Number(m[1]) > 0) return String(Number(m[1]) * 60);
  return '';
}

/**
 * 從 AI 回覆取出 `TIMEFRAMES: 15, 60, 1D`：回傳去重、有效的時框陣列，最多 PINE_LOOP_MAX_TIMEFRAMES 個；
 * 沒有這一行或都無效 → []。有多行時取最後一行；大小寫不拘（1d → 1D），無效項目略過。
 */
export function parseLoopTimeframes(text, max = PINE_LOOP_MAX_TIMEFRAMES) {
  const lines = String(text || '').split(/\r?\n/);
  let line = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^[\s>*_#`-]*TIMEFRAMES[\s*_`]*[:：][\s*_`]*(.*)$/i.exec(lines[i]);
    if (m) {
      line = m[1];
      break;
    }
  }
  if (line == null) return [];
  const out = [];
  for (const part of line.split(/[,，、;；\s]+/)) {
    const tf = normalizeTimeframe(part);
    if (tf && !out.includes(tf)) out.push(tf);
    if (out.length >= Math.max(0, Number(max) || 0)) break;
  }
  return out;
}

/** 時框代碼 → 顯示文字：15 → 15 分、240 → 4 小時、1D → 日線 */
export function timeframeLabel(tf) {
  const s = String(tf || '').toUpperCase();
  let m = /^(\d+)$/.exec(s);
  if (m) {
    const n = Number(m[1]);
    return n >= 60 && n % 60 === 0 ? `${n / 60} 小時（${s}）` : `${n} 分（${s}）`;
  }
  m = /^(\d+)([SDWM])$/.exec(s);
  if (m) {
    const unit = { S: '秒', D: '日', W: '週', M: '月' }[m[2]];
    return `${m[1]} ${unit}（${s}）`;
  }
  return s;
}

/**
 * 本輪要截圖的時框清單：[{tf, current}]。沒有指定 → []（呼叫端只截目前時框，舊行為）。
 * 目前時框（current:true，不必切換）排在最前面，其餘維持 AI 指定的順序；
 * 因為最多 3 個時框，所以最多 3 次切換 + 1 次切回原時框。
 */
export function planScreenshotTimeframes(timeframes, currentTf) {
  const cur = normalizeTimeframe(currentTf);
  const list = parseLoopTimeframes(`TIMEFRAMES: ${(Array.isArray(timeframes) ? timeframes : []).join(',')}`);
  if (!list.length) return [];
  const items = list.map((tf) => ({ tf, current: Boolean(cur) && tf === cur }));
  return [...items.filter((x) => x.current), ...items.filter((x) => !x.current)];
}

/** 兩個時框字串是否同一個時框（"1D" = "D"、"60" = "60"、4H = 240）；任一邊無效 → false */
export function resolutionsMatch(a, b) {
  const x = normalizeTimeframe(a);
  return Boolean(x) && x === normalizeTimeframe(b);
}

/** execOnChart('set_resolution') 的結果：只有 status ok 且橋接層回報 settled:true 才算切換成功（settled:false 不算） */
export function isSwitchSettled(r) {
  return Boolean(r) && r.status === 'ok' && Boolean(r.result) && r.result.settled === true;
}

/** 一張截圖的標記：切換沒成功就一律 ok:false（不能標成「已截到該時框」） */
export function shotEntry(tf, { switchOk = true, captured = false } = {}) {
  return { tf, ok: Boolean(switchOk) && Boolean(captured) };
}

/**
 * 依 plan 逐一切換時框並截圖，最後（含中止、出錯）用 finally 切回原時框。回傳 { images, shots }。
 * 注入：switchTo(tf) → execOnChart 結果；capture() → dataUrl|null；alive() → boolean；wait(ms)；onRestoreFail(origTf)。
 * 切換未 settled：不截圖、標 ok:false，且之後不再假設圖表停在任何已知時框（下一項一定重新切換）。
 */
export async function captureTimeframeShots({ plan, origTf, switchTo, capture, alive = () => true, wait = async () => {}, onRestoreFail } = {}) {
  const images = [];
  const shots = [];
  let live = normalizeTimeframe(origTf);
  let switched = false;
  try {
    for (const item of Array.isArray(plan) ? plan : []) {
      if (!alive()) break;
      if (item.tf !== live) {
        switched = true; // 先標記：即使切換中途出錯，finally 也會嘗試切回
        const r = await switchTo(item.tf);
        if (!isSwitchSettled(r)) {
          live = ''; // 圖表實際停在哪個時框不明
          shots.push(shotEntry(item.tf, { switchOk: false }));
          continue;
        }
        live = item.tf;
        await wait(800); // 等指標在新時框重算
        if (!alive()) break;
      }
      const img = await capture();
      shots.push(shotEntry(item.tf, { captured: Boolean(img) }));
      if (img) images.push(img);
    }
  } finally {
    if (switched) {
      let back = await switchTo(origTf);
      if (!back || back.status !== 'ok') back = await switchTo(origTf);
      if (!back || back.status !== 'ok') {
        if (typeof onRestoreFail === 'function') onRestoreFail(origTf);
      }
    }
  }
  return { images, shots };
}

/** 編譯無錯的輪次（decideAfterCheck 回 save:true）才執行 saveFn；回傳 saveFn 的結果，否則 null。sidepanel 的存檔閘門就是這個。 */
export async function maybeAutoSave(dec, saveFn) {
  if (!dec || dec.save !== true) return null;
  return await saveFn();
}

// ── 自動儲存 ────────────────────────────────────────────────

/** 本輪是否要自動存檔：只有「零編譯錯誤」的輪次才存（有錯的輪次不存） */
export function shouldAutoSave(errors) {
  return normalizeErrors(errors).length === 0;
}

/** 自動存檔結果 → 判斷提示裡的一行說明（失敗不中斷迴圈，只是告知 AI／使用者） */
export function describeSaveResult(save) {
  if (!save || typeof save !== 'object') return '自動儲存：未執行。';
  if (save.saved) {
    const name = save.name ? `「${String(save.name).slice(0, 80)}」` : '';
    return `自動儲存：已把腳本${name}儲存到 TradingView。`;
  }
  const why = save.reason ? `（${String(save.reason).slice(0, 120)}）` : '';
  return `自動儲存：這次未能儲存到 TradingView${why}，程式碼仍在編輯器中，請使用者手動按 Ctrl+S。`;
}

/** 新腳本（從未存過）的自動名稱：ChartPilot-<商品>-<YYYYMMDD-HHmm> */
export function autoScriptName(symbol, now = Date.now()) {
  const d = new Date(Number(now) || 0);
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
  const raw = String(symbol || '');
  const sym = (raw.includes(':') ? raw.split(':').pop() : raw).replace(/[^A-Za-z0-9_.-]+/g, '').slice(0, 24) || 'CHART';
  return `ChartPilot-${sym.toUpperCase()}-${stamp}`;
}

/** 給 AI 的說明：可以用最後一行指定下一次檢查的截圖時框 */
export const TIMEFRAMES_HINT =
  `（選填）若這一輪你有修改程式碼，可以在回覆的最後一行單獨寫 \`TIMEFRAMES: 15,60,240\`（TradingView 時框代碼，例如 5、15、60、240、1D、1W；最多 ${PINE_LOOP_MAX_TIMEFRAMES} 個），` +
  '指定下一次檢查要截哪些時框的圖來判斷這個指標；沒寫就只截目前時框，截完會自動切回使用者原本的時框。';

/**
 * 目前環境是否仍可繼續：回傳停止原因或 null。
 * 商品只在兩邊都有值時比較（暫時讀不到商品不算換商品）。
 */
export function checkLoopContext(state, { enabled, mode, symbol } = {}) {
  if (!enabled) return 'disabled';
  if (mode !== 'pine') return 'mode-changed';
  const a = normSym(state?.symbol);
  const b = normSym(symbol);
  if (a && b && a !== b) return 'symbol-changed';
  return null;
}

/** 只有 AI 真的指定了時框才加 timeframes 欄位（沒指定時維持舊的回傳形狀） */
function withTimeframes(d, text) {
  const tfs = parseLoopTimeframes(text);
  return tfs.length ? { ...d, timeframes: tfs } : d;
}

/**
 * 一個回合（使用者回合 round=0，或自動回合 round>=1）結束後的下一步。
 * @param {object} state  createLoopState 的結果
 * @param {object} turn   { outcome:'ok'|'abort'|'error', enabled, mode, symbol, wroteCode, text, userInterrupted }
 * @returns {{action:'check'|'stop'|'none', reason:string, timeframes?:string[]}}
 */
export function decideAfterTurn(state, turn = {}) {
  if (!state) return { action: 'none', reason: 'no-loop' };
  if (turn.outcome === 'abort') return { action: 'stop', reason: 'stopped' };
  if (turn.outcome && turn.outcome !== 'ok') return { action: 'stop', reason: 'error' };
  if (turn.userInterrupted) return { action: 'stop', reason: 'user-message' };
  const ctx = checkLoopContext(state, turn);
  if (ctx) return { action: 'stop', reason: ctx };
  if ((state.round || 0) === 0) {
    return turn.wroteCode
      ? withTimeframes({ action: 'check', reason: 'start' }, turn.text)
      : { action: 'none', reason: 'no-code-written' };
  }
  // 最終確認回合（已達上限）：不再送修正。通過 → passed；又改了程式碼 → 停止（未驗證）；否則 → 達上限
  if (state.finalJudge) {
    if (turn.wroteCode) return { action: 'stop', reason: 'unverified' };
    if (hasPineOkMarker(turn.text)) return { action: 'stop', reason: 'passed' };
    return { action: 'stop', reason: 'max-rounds', detail: judgementDetail(turn.text) };
  }
  // 自動回合：判斷通過且沒有再改程式碼 → 完成；改了程式碼（即使也寫了 [PINE_OK]）→ 重新檢查新程式碼
  if (!turn.wroteCode) {
    return hasPineOkMarker(turn.text) ? { action: 'stop', reason: 'passed' } : { action: 'stop', reason: 'no-code' };
  }
  return withTimeframes({ action: 'check', reason: 'code-changed' }, turn.text);
}

/**
 * 讀完編譯錯誤之後的下一步（純函式，回傳新狀態）。
 * 已達上限（第 maxRounds 輪的程式碼）：有錯 → 停止（附錯誤摘要）；無錯 → 最後一次截圖判斷
 * （reason 'final-judge'，state.finalJudge = true，不會再送修正回合）。
 * `save:true` = 這一輪零編譯錯誤，使用者開啟自動儲存時可存檔（加到圖表後再查無錯才存）（只有 'judge' 會帶；有錯的輪次不存）。
 * @returns {{state:object, action:'fix-errors'|'judge'|'stop', reason:string, detail?:string, save?:boolean}}
 */
export function decideAfterCheck(state, { errors } = {}) {
  const key = errorsKey(errors);
  const next = { ...state, lastErrorsKey: key };
  if (key && key === state?.lastErrorsKey) return { state: next, action: 'stop', reason: 'same-errors' };
  if (state?.finalJudge) return { state: next, action: 'stop', reason: 'max-rounds', detail: errorsDetail(errors) };
  if ((state?.round || 0) >= (state?.maxRounds || PINE_LOOP_MAX_ROUNDS)) {
    if (key) return { state: next, action: 'stop', reason: 'max-rounds', detail: errorsDetail(errors) };
    return { state: { ...next, finalJudge: true }, action: 'judge', reason: 'final-judge', save: true };
  }
  if (key) return { state: next, action: 'fix-errors', reason: 'compile-errors' };
  return { state: next, action: 'judge', reason: 'no-errors', save: true };
}

// ── 提示文字（繁體中文）────────────────────────────────────

function fmtErrors(errors, max = 20) {
  const list = normalizeErrors(errors);
  const lines = list.slice(0, max).map((e) => `- 第 ${e.line} 行：${e.message}`);
  if (list.length > max) lines.push(`- …另有 ${list.length - max} 個錯誤`);
  return lines.join('\n');
}

function requestBlock(originalRequest) {
  const r = String(originalRequest || '').trim().slice(0, ORIGINAL_REQUEST_MAX);
  return r ? `使用者原始需求：\n"""\n${r}\n"""` : '使用者原始需求：（未提供文字，請依對話脈絡判斷）';
}

/** 自動回合在對話中顯示的標籤 */
export function buildAutoTurnLabel(kind, round, maxRounds = PINE_LOOP_MAX_ROUNDS) {
  const what = kind === 'fix' ? '修正編譯錯誤' : kind === 'final' ? '最終確認（不再修改）' : '截圖比對結果';
  return `🔁 自動檢查 ${round}/${maxRounds}・${what}`;
}

/** 「編譯 token 太多」時的精簡指引；不是這種錯誤回傳 ''。preflight 是 pine-preflight.js 的完整結果（可省略） */
function tokenBlock(errors, preflight) {
  const m = normalizeErrors(errors)
    .map((e) => /too many tokens:?\s*([\d,]+)(?:\D*limit\D*([\d,]+))?/i.exec(e.message))
    .find(Boolean);
  if (!m) return '';
  const real = Number(m[1].replace(/,/g, ''));
  const limit = m[2] ? Number(m[2].replace(/,/g, '')) : 100256;
  const lines = [`編譯後 token 超過上限：實際 ${real}，上限 ${limit}，至少要減少 ${Math.max(0, real - limit)}（建議多留 2,000 以上餘裕）。`];
  const top = [...(Array.isArray(preflight?.top) ? preflight.top : [])].sort((a, b) => b.own - a.own).slice(0, 5);
  if (top.length) {
    lines.push('最大的函式（本機估計）：');
    for (const f of top) lines.push(`- 第 ${f.line} 行 ${f.name}：本體約 ${f.own} token、呼叫 ${f.calls} 次（合計 ${f.total}）`);
  }
  lines.push(
    '減法：精簡大函式本體並合併重複分支；用迴圈取代重複的敘述；固定字串改短；移除不需要的輸出（plot／表格／標籤）；' +
      '減少呼叫處可以做，但只把呼叫改成迴圈通常省得很少。刪除沒用到的程式碼沒有幫助（編譯時本來就會丟掉）。' +
      '寫入前用 pine_preflight 比較修改前後的估計值，確認減量足夠再寫。'
  );
  return lines.join('\n');
}

/** 有編譯錯誤時的自動提示（不附截圖） */
export function buildCompileFixPrompt({ originalRequest, round, maxRounds = PINE_LOOP_MAX_ROUNDS, errors, warnings, preflight } = {}) {
  const parts = [
    `【🔁 自動檢查 ${round}/${maxRounds}：編譯錯誤】`,
    requestBlock(originalRequest),
    `Pine 編輯器中目前的程式碼有以下編譯錯誤：\n${fmtErrors(errors) || '- （未取得錯誤內容）'}`,
  ];
  const w = normalizeErrors(warnings);
  if (w.length) parts.push(`警告（參考即可）：\n${fmtErrors(w, 8)}`);
  const tooBig = tokenBlock(errors, preflight);
  if (tooBig) parts.push(tooBig);
  parts.push(
    '請先用 pine_read_script（不帶 start_line／end_line，整段讀取）讀取程式碼；約 300 行以上的長腳本改為先用 pine_graph 查相關函式，再只讀錯誤行附近的範圍。' +
      '接著用 pine_edit_script（或必要時 pine_set_script，但只讀過部分內容時不可用）直接修正編輯器中的程式碼，' +
      '修正後簡短說明改了什麼。不要只在回覆中貼程式碼；不要回覆 [PINE_OK]。'
  );
  parts.push('是否自動儲存到 TradingView 由使用者在設定中決定（有編譯錯誤的輪次不會存），你不需要處理存檔。');
  parts.push(TIMEFRAMES_HINT);
  return parts.join('\n\n');
}

/** 無編譯錯誤時的截圖比對提示（截圖以使用者訊息圖片附上） */
export function buildScreenshotJudgePrompt({
  originalRequest,
  round,
  maxRounds = PINE_LOOP_MAX_ROUNDS,
  addToChart,
  screenshotOk = true,
  studyValues = '',
  warnings,
  final = false,
  save = null,
  shots = [],
} = {}) {
  const title = final ? '最終確認（截圖比對）' : '截圖比對';
  const parts = [`【🔁 自動檢查 ${round}/${maxRounds}：${title}】`, requestBlock(originalRequest)];
  parts.push(
    screenshotOk
      ? '程式碼目前沒有編譯錯誤。附圖是加到圖表後的 TradingView 圖表截圖。'
      : '程式碼目前沒有編譯錯誤，但這次無法擷取圖表截圖，請依下方數值與程式碼判斷。'
  );
  // 多時框：shots = [{tf, ok}]（依附圖順序）；只有一張且沒指定時框時維持舊敘述
  const shotList = (Array.isArray(shots) ? shots : []).filter((x) => x && x.tf);
  if (screenshotOk && shotList.length) {
    const okShots = shotList.filter((x) => x.ok !== false);
    parts.push(
      `附圖依序是（共 ${okShots.length} 張）：\n` +
        okShots.map((x, i) => `- 第 ${i + 1} 張：${timeframeLabel(x.tf)} 時框`).join('\n') +
        '\n請在判斷時說明各時框的結果；截圖後圖表已自動切回使用者原本的時框。' +
        (shotList.length > okShots.length ? `\n（${shotList.filter((x) => x.ok === false).map((x) => timeframeLabel(x.tf)).join('、')} 時框未能截圖）` : '')
    );
  }
  if (save !== undefined && save !== null) parts.push(describeSaveResult(save));
  if (!addToChart || !addToChart.clicked) {
    const why = addToChart?.reason ? `（${String(addToChart.reason).slice(0, 120)}）` : '';
    parts.push(`注意：未能自動按下「加到圖表／更新圖表」按鈕${why}，圖表可能尚未更新為最新程式碼。`);
  }
  if (studyValues) parts.push(`圖表上指標的最新數值（get_all_study_values 摘要）：\n${String(studyValues).slice(0, 2000)}`);
  const w = normalizeErrors(warnings);
  if (w.length) parts.push(`編譯警告（參考即可）：\n${fmtErrors(w, 8)}`);
  if (final) {
    parts.push(
      `已達 ${maxRounds} 輪自動修正上限，這是最後一次確認：這一輪「不要修改程式碼」，不要呼叫 pine_edit_script / pine_set_script。\n` +
        '請對照使用者原始需求，判斷圖表上的結果是否正確。\n' +
        `- 若正確：回覆的第一行只寫 ${PINE_OK_MARKER}（必須是整個回覆最前面的文字），接著簡短說明確認了哪些地方。\n` +
        `- 若不正確：第一行用一句話寫出最主要的問題（不要寫 ${PINE_OK_MARKER}），再列出還不符合的地方，讓使用者決定下一步。`
    );
    return parts.join('\n\n');
  }
  parts.push(
    '請對照使用者原始需求，判斷圖表上的結果是否正確。\n' +
      `- 若正確：回覆的第一行只寫 ${PINE_OK_MARKER}（必須是整個回覆最前面的文字，前面不要有任何說明），接著簡短說明確認了哪些地方；這一輪不要再修改程式碼。\n` +
      `- 若不正確：說明哪裡不符，並直接用 pine_read_script / pine_edit_script 修正編輯器中的程式碼（不要寫 ${PINE_OK_MARKER}）。`
  );
  parts.push(TIMEFRAMES_HINT);
  return parts.join('\n\n');
}

/** get_all_study_values 結果的精簡文字（最多 maxChars 字） */
export function summarizeStudyValues(result, maxChars = 1500) {
  if (result == null) return '';
  let s;
  try {
    s = typeof result === 'string' ? result : JSON.stringify(result);
  } catch (_) {
    return '';
  }
  s = String(s || '');
  return s.length > maxChars ? `${s.slice(0, maxChars)}…` : s;
}

/** 迴圈結束時顯示的一行結果 */
export function loopResultText(reason, round, maxRounds = PINE_LOOP_MAX_ROUNDS, detail = '') {
  const tpl = STOP_REASON_TEXT[reason] || STOP_REASON_TEXT.error;
  let s = tpl.replace('{r}', String(round || 0)).replace('{max}', String(maxRounds));
  if (detail) s += `：${String(detail).slice(0, 160)}`;
  return s;
}

// ── 本機版本紀錄（P2）──────────────────────────────────────

/** 建立一筆版本紀錄 */
export function makeVersionEntry({ code, symbol, round, errors, status, loopId, saved, now = Date.now() } = {}) {
  const src = String(code ?? '');
  const entry = {
    id: `pv_${Number(now).toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    createdAt: Number(now),
    symbol: String(symbol || ''),
    round: Number.isFinite(Number(round)) ? Number(round) : 0,
    code: src.slice(0, PINE_VERSION_CODE_MAX),
    errors: normalizeErrors(errors).slice(0, 50),
    status: String(status || 'checking'),
  };
  if (loopId) entry.loopId = String(loopId);
  if (typeof saved === 'boolean') entry.saved = saved; // 這一輪是否已自動儲存到 TradingView
  if (src.length > PINE_VERSION_CODE_MAX) entry.truncated = true;
  return entry;
}

/** 加入一筆並只保留最新 cap 筆（最舊的先丟）；不修改傳入陣列 */
export function addVersion(list, entry, cap = PINE_VERSIONS_CAP) {
  const arr = (Array.isArray(list) ? list : []).filter((v) => v && typeof v === 'object');
  const out = entry ? [...arr, entry] : arr.slice();
  const n = Math.max(1, Number(cap) || PINE_VERSIONS_CAP);
  return out.length > n ? out.slice(out.length - n) : out;
}

/**
 * 迴圈結束時的最終版本：本迴圈最後一筆的程式碼相同（或讀不到程式碼）→ 只更新它的狀態；
 * 程式碼不同 → 另存一筆。都沒有就新增（需有程式碼）。不修改傳入陣列。
 */
export function finalizeVersions(list, { loopId, status, code, symbol, round, errors, now = Date.now(), cap = PINE_VERSIONS_CAP } = {}) {
  const arr = (Array.isArray(list) ? list : []).slice();
  let idx = -1;
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i] && loopId && arr[i].loopId === loopId) {
      idx = i;
      break;
    }
  }
  const hasCode = typeof code === 'string' && code.length > 0;
  if (idx >= 0 && (!hasCode || arr[idx].code === code.slice(0, PINE_VERSION_CODE_MAX))) {
    arr[idx] = { ...arr[idx], status: String(status) };
    return arr;
  }
  if (!hasCode) return arr;
  return addVersion(arr, makeVersionEntry({ code, symbol, round, errors, status, loopId, now }), cap);
}

/** 下載用檔名：pine_<商品>_<YYYYMMDD-HHMM>_r<輪>.pine */
export function pineVersionFilename(v) {
  const d = new Date(Number(v?.createdAt) || 0);
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
  const sym = String(v?.symbol || 'chart').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'chart';
  return `pine_${sym}_${stamp}_r${Number(v?.round) || 0}.pine`;
}

/** 可中止的等待（停止鍵會讓它立刻以 AbortError 結束） */
export function loopSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const abortErr = () => {
      const e = new Error('aborted');
      e.name = 'AbortError';
      return e;
    };
    if (signal?.aborted) {
      reject(abortErr());
      return;
    }
    let onAbort = null;
    const t = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, Number(ms) || 0));
    if (signal) {
      onAbort = () => {
        clearTimeout(t);
        reject(abortErr());
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
