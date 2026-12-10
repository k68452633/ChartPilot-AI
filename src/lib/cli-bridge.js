/**
 * 訂閱制（本機 CLI）橋接：經 Chrome Native Messaging 驅動使用者已登入的 Claude Code / Codex CLI。
 *
 * 流程：側欄 / Service Worker --connectNative--> helper --spawn--> CLI。
 * CLI 的工具呼叫由 helper 轉成 toolCall 訊息送回這裡，由 executeTool 在圖表上執行後以 toolResult 回覆。
 * 訊息格式見 plan.md P2（每個 turn / test 一條連線，一個 helper 行程）。
 */

import { CLI_VENDORS, resolveCliVendorId, clampCliEffort } from './storage.js';

export const NATIVE_HOST = 'com.chartpilot.helper';
export const CLI_LIMITS = { maxToolCalls: 150, turnTimeoutMs: 1200000, toolTimeoutMs: 300000 };
export const MAX_PROMPT_CHARS = 300000;
export const MAX_TOOL_RESULT_CHARS = 16 * 1024 * 1024;
export const CANCEL_GRACE_MS = 3000;
export const TEST_TIMEOUT_MS = 90000;

function makeError(code, message, detail = '') {
  const err = new Error(message);
  err.code = code;
  err.detail = detail;
  return err;
}

function abortError() {
  return new DOMException('Aborted', 'AbortError');
}

/** helper 沒回任何 error 訊息就斷線時，依 chrome.runtime.lastError 判斷原因（分類不得宣稱特定 Node 版本） */
export function disconnectError(lastErrorMessage) {
  const m = String(lastErrorMessage || '');
  // connectNative 不存在（缺 nativeMessaging 權限，或擴充功能改過 manifest 後尚未重新載入）
  if (/connectNative/i.test(m) && /not a function|undefined|not defined|is not/i.test(m)) {
    return makeError('EXT_RELOAD_NEEDED', '請在 chrome://extensions 重新載入 ChartPilot', m);
  }
  // 「Access to the specified native messaging host is forbidden.」＝ allowed_origins 不含此擴充 ID
  if (/forbidden|disallowed|not allowed/i.test(m)) return makeError('HELPER_FORBIDDEN', 'ID 未授權，請重跑 install.ps1', m);
  // 「Specified native messaging host not found.」＝登錄檔沒有 com.chartpilot.helper（helper 沒安裝）
  if (/not found|not registered|does not exist|doesn't exist/i.test(m)) return makeError('HELPER_MISSING', '未安裝 helper，請執行 install.ps1', m);
  // 其餘（Native host has exited / Error when communicating with the native messaging host / 無訊息）：不知道真正原因，附上原文
  return makeError('HELPER_ERROR', 'helper 未啟動或異常結束', m);
}

function openPort() {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.connectNative !== 'function') {
    throw disconnectError('chrome.runtime.connectNative is not a function');
  }
  try {
    return chrome.runtime.connectNative(NATIVE_HOST);
  } catch (err) {
    throw disconnectError(err?.message);
  }
}

/** 各錯誤碼的 zh-TW 說明（{v} 廠商、{cmd} 登入指令、{model} 模型）。未知碼回傳 fallback。 */
const CLI_ERROR_HELP = {
  CLI_MISSING: '找不到 {v}，請先安裝（見設定內的安裝教學）',
  NOT_SIGNED_IN: '尚未登入，請執行「{cmd}」登入後再測試',
  CLI_OUTDATED: '{v} 版本太舊，不支援所選模型。請在設定的「訂閱登入」按「一鍵更新」，或在終端機更新後再試',
  QUOTA: '額度用完或被限流，請稍後再試，或改用 API 金鑰',
  MODEL_UNAVAILABLE: '此帳號不能用「{model}」，請改選其他模型',
  BUILTIN_TOOL_BLOCKED: '偵測到 CLI 內建工具，已中止，請重新提問',
  TIMEOUT: '逾時，請縮小問題範圍或降低推理強度',
  HELPER_MISSING: '尚未安裝 helper，請照設定內的教學執行 install.ps1',
  HELPER_FORBIDDEN: '此擴充功能 ID 未被 helper 授權，請用目前的 ID 重跑 install.ps1',
  HELPER_ERROR: 'helper 未啟動或異常結束，請確認已安裝並可執行（見設定內的教學）',
  EXT_RELOAD_NEEDED: '請在 chrome://extensions 重新載入 ChartPilot',
};

/** 錯誤碼 → 繁體中文說明；未知碼回傳 fallback（通常是原訊息），沒有 fallback 則回傳碼本身 */
export function cliErrorText(code, vendorId, model, fallback) {
  const tpl = Object.prototype.hasOwnProperty.call(CLI_ERROR_HELP, code) ? CLI_ERROR_HELP[code] : '';
  if (!tpl) return fallback || String(code || '');
  const v = CLI_VENDORS[resolveCliVendorId(vendorId)];
  return tpl
    .replaceAll('{v}', v.label)
    .replaceAll('{cmd}', v.loginCmd)
    .replaceAll('{model}', String(model || '').trim() || v.defaultModel);
}

function resolveVendor(endpoint) {
  const vendor = resolveCliVendorId(endpoint?.cliVendor);
  const model = String(endpoint?.model || '').trim() || CLI_VENDORS[vendor].defaultModel || '';
  return { vendor, model };
}

function parseDataUrl(dataUrl) {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(dataUrl || '');
  if (!m) return null;
  return { mediaType: m[1], base64: m[2] };
}

/**
 * 把中性對話歷史轉成單一 prompt 文字（CLI 每回合都是全新行程，沒有跨回合記憶）。
 * 只取 user / assistant；較舊的圖片以 "[image]" 代替，最後一則 user 的圖片以 images 傳出。
 * @returns {{ prompt: string, images: Array<{mediaType:string, base64:string}> }}
 */
export function buildCliPrompt(history) {
  const items = (Array.isArray(history) ? history : []).filter(
    (m) => m && (m.role === 'user' || m.role === 'assistant') && (String(m.text || '').trim() || (m.role === 'user' && m.image)),
  );
  const images = [];
  if (items.length === 0) return { prompt: '', images };

  const last = items[items.length - 1];
  const lastIsUser = last.role === 'user';
  const head = lastIsUser ? items.slice(0, -1) : items;
  let tail = lastIsUser ? String(last.text || '') : '';
  if (lastIsUser && last.image) {
    const img = parseDataUrl(last.image);
    if (img) images.push(img);
  }

  const lines = head.map((m) => {
    const body = String(m.text || '') + (m.image ? `${m.text ? ' ' : ''}[image]` : '');
    return `[${m.role}] ${body}`;
  });

  const wrap = (ls) => (ls.length ? `<history>\n${ls.join('\n')}\n</history>\n\n${tail}` : tail);
  if (tail.length > MAX_PROMPT_CHARS) tail = tail.slice(0, MAX_PROMPT_CHARS);
  let prompt = wrap(lines);
  // 超過上限：從最舊的歷史開始丟
  let start = 0;
  while (prompt.length > MAX_PROMPT_CHARS && start < lines.length) {
    start++;
    prompt = wrap(lines.slice(start));
  }
  return { prompt, images };
}

function packToolResult(out) {
  const status = out?.status === 'error' ? 'error' : 'ok';
  const result = out?.result ?? { ok: status === 'ok' };
  let json = '';
  try {
    json = JSON.stringify(result) ?? '';
  } catch (_) {
    return { status, result, isError: true, wire: { error: '工具結果無法序列化，已捨棄。' } };
  }
  if (json.length > MAX_TOOL_RESULT_CHARS) {
    return { status, result, isError: true, wire: { error: '工具結果過大（超過 16 MB），已捨棄。請縮小讀取範圍。' } };
  }
  return { status, result, isError: status === 'error', wire: result };
}

/**
 * 跑一個完整的 CLI 回合（含工具呼叫往返）。
 * @returns {Promise<{ text: string, thinking: string, stopReason: string }>}
 */
export function runCliToolLoop({
  endpoint,
  systemPrompt,
  history,
  tools = [],
  signal,
  executeTool,
  getLabel,
  onPhase,
  onThinkingDelta,
  onTextDelta,
  onToolStart,
  onToolEnd,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const { vendor, model } = resolveVendor(endpoint);
    // 只送該廠商有效的強度；無效值夾回 high
    const effort = clampCliEffort(vendor, endpoint?.reasoningEffort);
    const { prompt, images } = buildCliPrompt(history);
    const turnId = crypto.randomUUID();

    onPhase?.('啟動本機 CLI');
    let port;
    try {
      port = openPort();
    } catch (err) {
      reject(err);
      return;
    }

    let text = '';
    let thinking = '';
    let toolRanSinceText = false;
    let finished = false; // promise 已結算
    let gone = false; // port 已斷線
    let graceTimer = null;
    let queue = Promise.resolve();
    let toolBusy = false; // 工具執行中（可能很久），此時斷線要立即處理

    const post = (msg) => {
      if (gone) return false;
      try {
        port.postMessage(msg);
        return true;
      } catch (_) {
        return false;
      }
    };
    const closePort = () => {
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (gone) return;
      gone = true;
      try { port.disconnect(); } catch (_) {}
    };
    const onAbort = () => {
      if (finished) return;
      post({ type: 'cancel', turnId });
      finish(abortError(), false);
      // 給 helper 3 秒回 done(cancelled) 收尾，之後強制斷線（helper 讀到 EOF 會自行清掉 CLI）
      graceTimer = setTimeout(closePort, CANCEL_GRACE_MS);
    };
    function finish(outcome, ok) {
      if (finished) return;
      finished = true;
      signal?.removeEventListener?.('abort', onAbort);
      if (ok) resolve(outcome);
      else reject(outcome);
    }
    const fail = (err) => {
      finish(err, false);
      closePort();
    };

    const emitText = (s) => {
      text += s;
      onTextDelta?.(s);
    };

    const handle = async (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.turnId && msg.turnId !== turnId) return;
      if (finished) {
        // 已中止或已結束：只等 helper 的收尾訊息，之後立即斷線
        if (msg.type === 'done' || msg.type === 'error') closePort();
        return;
      }
      switch (msg.type) {
        case 'ready':
          onPhase?.('AI 思考中');
          break;
        case 'textDelta': {
          const delta = String(msg.text ?? '');
          if (toolRanSinceText) {
            toolRanSinceText = false;
            if (text.length > 0 && !text.endsWith('\n\n')) emitText(text.endsWith('\n') ? '\n' : '\n\n');
          }
          emitText(delta);
          break;
        }
        case 'thinkingDelta': {
          const delta = String(msg.text ?? '');
          thinking += delta;
          onThinkingDelta?.(delta);
          break;
        }
        case 'toolCall': {
          const callId = msg.callId;
          const name = msg.name;
          const args = msg.args && typeof msg.args === 'object' ? msg.args : {};
          toolRanSinceText = true;
          const label = getLabel ? getLabel(name) : name;
          onToolStart?.({ id: callId, name, label, args });
          let out;
          toolBusy = true;
          try {
            out = await executeTool(name, args);
          } catch (err) {
            out = { status: 'error', result: { error: err?.message || String(err) } };
          } finally {
            toolBusy = false;
          }
          const packed = packToolResult(out);
          onToolEnd?.({ id: callId, name, label, status: packed.status, result: packed.result });
          if (!finished) post({ type: 'toolResult', turnId, callId, isError: packed.isError, result: packed.wire });
          break;
        }
        case 'done': {
          if (msg.imageDropped) emitText('\n\n（已略過附圖）');
          if (msg.stopReason === 'max_turns' || msg.stopReason === 'max_tool_calls') {
            emitText('\n\n（已達上限，可輸入「繼續」）');
          }
          finish({ text, thinking, stopReason: msg.stopReason || 'end_turn' }, true);
          closePort();
          break;
        }
        case 'error': {
          const e = makeError(msg.code || 'CLI_ERROR', msg.message || '本機 CLI 發生錯誤', msg.detail || '');
          if (e.code === 'CLI_OUTDATED') {
            // 側欄用這些欄位顯示「一鍵更新」按鈕與手動指令
            e.cliVendor = typeof msg.vendor === 'string' ? msg.vendor : vendor;
            e.cliVersion = String(msg.cliVersion || '');
            e.requiredVersion = String(msg.requiredVersion || '');
            e.updateCommand = String(msg.updateCommand || '');
          }
          fail(e);
          break;
        }
        default:
          break;
      }
    };

    port.onMessage.addListener((msg) => {
      queue = queue.then(() => handle(msg)).catch((err) => fail(makeError('HELPER_ERROR', err?.message || String(err))));
    });
    port.onDisconnect.addListener(() => {
      const lastErr = chrome.runtime?.lastError?.message;
      gone = true;
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      // 已收到 done/error 才斷線是正常的；其餘為提前斷線。
      // 訊息處理是排隊的，等已收到的訊息先處理完再判斷。
      if (toolBusy) finish(disconnectError(lastErr), false);
      else {
        queue = queue.then(() => {
          if (!finished) finish(disconnectError(lastErr), false);
        });
      }
    });
    signal?.addEventListener?.('abort', onAbort, { once: true });

    const ok = post({
      v: 1,
      type: 'start',
      turnId,
      vendor,
      model,
      effort,
      bypassLocalProxy: endpoint?.bypassLocalProxy !== false,
      systemPrompt: systemPrompt || '',
      prompt,
      images,
      tools: (tools || []).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
      limits: { ...CLI_LIMITS },
    });
    if (!ok) fail(makeError('HELPER_ERROR', 'helper 未啟動或異常結束', 'postMessage failed'));
  });
}

/**
 * 單次、不帶工具的串流對話（供 llm.js 的 streamChatTurn 在 protocol === 'cli' 時使用，例如 Pine 自動修復）。
 */
export async function streamCliTurn({ endpoint, systemPrompt, history, signal, onTextDelta, onThinkingDelta }) {
  const r = await runCliToolLoop({
    endpoint,
    systemPrompt,
    history,
    tools: [],
    signal,
    executeTool: async () => ({ status: 'error', result: { error: '此回合不提供工具。' } }),
    onTextDelta,
    onThinkingDelta,
  });
  return { text: r.text, thinking: r.thinking, toolCalls: [], stopReason: r.stopReason };
}

/**
 * 設定頁「測試連線」：請 helper 對該廠商 CLI 跑一次最小請求。
 * @returns {Promise<{ok:boolean, code:string, latencyMs:number, reply:string, error:string, cliVersion:string, resolvedUrl:string}>}
 */
export function testCliConnection(endpoint) {
  const startedAt = Date.now();
  const { vendor, model } = resolveVendor(endpoint);
  return new Promise((resolve) => {
    let port;
    let done = false;
    let timer = null;
    let gone = false;
    const closePort = () => {
      if (timer) clearTimeout(timer);
      if (gone) return;
      gone = true;
      try { port.disconnect(); } catch (_) {}
    };
    const settle = (partial) => {
      if (done) return;
      done = true;
      resolve({
        ok: false,
        code: '',
        latencyMs: Date.now() - startedAt,
        reply: '',
        error: '',
        detail: '',
        cliVersion: '',
        proxyBypassed: '',
        requiredVersion: '',
        updateCommand: '',
        resolvedUrl: '',
        ...partial,
      });
      closePort();
    };
    try {
      port = openPort();
    } catch (err) {
      resolve({ ok: false, code: err.code, latencyMs: Date.now() - startedAt, reply: '', error: err.message, detail: err.detail || '', cliVersion: '', resolvedUrl: '' });
      return;
    }
    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'testResult') {
        settle({
          ok: !!msg.ok,
          code: msg.code || '',
          latencyMs: Number.isFinite(msg.latencyMs) ? msg.latencyMs : Date.now() - startedAt,
          reply: msg.reply || '',
          error: msg.ok ? '' : msg.message || '測試失敗',
          detail: msg.ok ? '' : msg.detail || '',
          cliVersion: msg.cliVersion || '',
          proxyBypassed: msg.proxyBypassed || '',
          requiredVersion: msg.requiredVersion || '',
          updateCommand: msg.updateCommand || '',
        });
      } else if (msg.type === 'error') {
        settle({ ok: false, code: msg.code || 'CLI_ERROR', error: msg.message || '本機 CLI 發生錯誤', detail: msg.detail || '' });
      }
    });
    port.onDisconnect.addListener(() => {
      const lastErr = chrome.runtime?.lastError?.message;
      gone = true;
      const err = disconnectError(lastErr);
      settle({ ok: false, code: err.code, error: err.message, detail: err.detail || '' });
    });
    timer = setTimeout(() => settle({ ok: false, code: 'TIMEOUT', error: '本機 CLI 測試逾時（超過 90 秒無回應）' }), TEST_TIMEOUT_MS);
    try {
      port.postMessage({ v: 1, type: 'test', vendor, model, bypassLocalProxy: endpoint?.bypassLocalProxy !== false });
    } catch (_) {
      const err = disconnectError('');
      settle({ ok: false, code: err.code, error: err.message, detail: 'postMessage failed' });
    }
  });
}

export const VERSION_TIMEOUT_MS = 20000;
export const UPDATE_TIMEOUT_MS = 330000; // helper 自己 5 分鐘逾時，這裡多留 30 秒

/**
 * 對 helper 送一則請求並等 `doneType` 回覆（versionResult / updateResult）。不呼叫模型。
 * onOther(msg) 收其他訊息（例如 updateProgress）。signal abort → 送 cancel 並以 CANCELLED 結束。
 */
function helperRequest({ message, doneType, timeoutMs, timeoutText, onOther, signal, empty }) {
  return new Promise((resolve) => {
    let port;
    let done = false;
    let gone = false;
    let timer = null;
    const closePort = () => {
      if (timer) clearTimeout(timer);
      if (gone) return;
      gone = true;
      try { port.disconnect(); } catch (_) {}
    };
    const settle = (partial) => {
      if (done) return;
      done = true;
      signal?.removeEventListener?.('abort', onAbort);
      resolve({ ...empty, ok: false, code: '', error: '', detail: '', ...partial });
      closePort();
    };
    const onAbort = () => {
      try { port.postMessage({ type: 'cancel' }); } catch (_) {}
      settle({ code: 'CANCELLED', error: '已取消。' });
    };
    try {
      port = openPort();
    } catch (err) {
      resolve({ ...empty, ok: false, code: err.code, error: err.message, detail: err.detail || '' });
      return;
    }
    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === doneType) {
        const { type: _t, ...rest } = msg;
        settle({ ...rest, ok: !!msg.ok, code: msg.code || '', error: msg.ok ? '' : msg.error || msg.message || '失敗', detail: msg.detail || '' });
      } else if (msg.type === 'error') {
        settle({ code: msg.code || 'CLI_ERROR', error: msg.message || '本機 CLI 發生錯誤', detail: msg.detail || '' });
      } else {
        onOther?.(msg);
      }
    });
    port.onDisconnect.addListener(() => {
      const lastErr = chrome.runtime?.lastError?.message;
      gone = true;
      const err = disconnectError(lastErr);
      settle({ code: err.code, error: err.message, detail: err.detail || '' });
    });
    timer = setTimeout(() => settle({ code: 'TIMEOUT', error: timeoutText }), timeoutMs);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      port.postMessage({ v: 1, ...message });
    } catch (_) {
      const err = disconnectError('');
      settle({ code: err.code, error: err.message, detail: 'postMessage failed' });
    }
  });
}

/**
 * 查 CLI 已安裝版本（不呼叫模型）並判斷是否低於該模型所需的最低版本。
 * @returns {Promise<{ok:boolean, code:string, error:string, cliVersion:string, version:string, minVersion:string,
 *   outdated:boolean, updateCommand:string, proxyBypassed:string, proxyHost:string, proxyReason:string}>}
 */
export function checkCliVersion(endpoint) {
  const { vendor, model } = resolveVendor(endpoint);
  return helperRequest({
    message: { type: 'version', vendor, model, bypassLocalProxy: endpoint?.bypassLocalProxy !== false },
    doneType: 'versionResult',
    timeoutMs: VERSION_TIMEOUT_MS,
    timeoutText: '查詢 CLI 版本逾時',
    empty: { cliVersion: '', version: '', minVersion: '', outdated: false, updateCommand: '', proxyBypassed: '', proxyHost: '', proxyReason: 'none' },
  });
}

/**
 * 請 helper 更新該廠商的 CLI（helper 只執行固定的白名單指令；這裡只傳廠商）。
 * onProgress(line) 收進度文字。
 * @returns {Promise<{ok:boolean, code:string, error:string, detail:string, command:string, oldVersion:string, newVersion:string, unchanged:boolean}>}
 */
export function runCliUpdate({ vendor: vendorId, onProgress, signal } = {}) {
  const vendor = resolveCliVendorId(vendorId);
  return helperRequest({
    message: { type: 'update', vendor },
    doneType: 'updateResult',
    timeoutMs: UPDATE_TIMEOUT_MS,
    timeoutText: '更新逾時，請改在終端機手動執行更新指令',
    signal,
    onOther: (m) => {
      if (m.type === 'updateProgress' && typeof m.line === 'string') onProgress?.(m.line);
    },
    empty: { command: '', oldVersion: '', newVersion: '', unchanged: false },
  });
}
