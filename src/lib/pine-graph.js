/**
 * pine_graph 工具：把編輯器裡整份 Pine 腳本交給本機 helper 建立 CodeGraph 索引，查函式、呼叫者與被呼叫者。
 * 每次呼叫都開一條自己的 Native Messaging 連線（不佔用進行中回合的那一條），形狀同 cli-account.js：
 * 送 { type:'pineGraph' }，等一則 pineGraphResult，之後斷線。
 * 任何失敗都只變成工具結果（請模型改用 pine_read_script），絕不讓回合中斷。
 */

import { NATIVE_HOST, disconnectError } from './cli-bridge.js';

export const PINE_GRAPH_TIMEOUT_MS = 65000; // helper 自己 55 秒逾時
/** 工具結果上限（JSON 的 UTF-8 位元組）；與 page-bridge 的 PINE_READ_MAX_BYTES 同一理由：CLI 會把過大的結果改存檔案 */
export const PINE_GRAPH_MAX_RESULT_BYTES = 20000;
const MAX_PAGES = 200; // 讀取腳本的分頁上限（保險用）
const MAX_REFS = 100; // 單一符號最多列出的呼叫者／被呼叫者

const OUTDATED_REASON = 'helper 版本太舊，不支援腳本索引，請更新並重新啟動 helper（重新執行 install.ps1 後重新載入擴充功能）';
const ERROR_REASONS = {
  NO_CODEGRAPH: '本機找不到可用的 CodeGraph，無法建立腳本索引（請確認已安裝 codegraph）',
  TOO_LARGE: '腳本太大，無法建立索引',
  BAD_REQUEST: 'helper 不接受這次索引請求',
  TIMEOUT: '建立腳本索引逾時',
  GRAPH_ERROR: '建立或查詢腳本索引失敗',
};
// 同一回合重試也不會好的錯誤
const PERMANENT = new Set(['HELPER_MISSING', 'HELPER_FORBIDDEN', 'HELPER_OUTDATED', 'EXT_RELOAD_NEEDED', 'NO_CODEGRAPH', 'TOO_LARGE']);

const str = (v) => (typeof v === 'string' ? v : '');
const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);

/**
 * 向 helper 查詢腳本索引。
 * @param {{code:string, query?:string}} req
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Promise<{ok:boolean, title:string, totalLines:number, indexed:string, symbols:object[], matches:object[], truncated:boolean, code:string, reason:string}>} 永不 reject
 */
export function requestPineGraph({ code, query = '' }, { timeoutMs = PINE_GRAPH_TIMEOUT_MS } = {}) {
  const empty = { ok: false, title: '', totalLines: 0, indexed: '', symbols: [], matches: [], truncated: false, code: '', reason: '' };
  return new Promise((resolve) => {
    let port = null;
    let done = false;
    let timer = null;
    const finish = (partial) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ ...empty, ...partial });
      try { port?.disconnect(); } catch (_) {}
    };
    const reqId = `pg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      if (typeof chrome === 'undefined' || typeof chrome.runtime?.connectNative !== 'function') {
        throw disconnectError('chrome.runtime.connectNative is not a function');
      }
      try {
        port = chrome.runtime.connectNative(NATIVE_HOST);
      } catch (err) {
        throw disconnectError(err?.message);
      }
      port.onMessage.addListener((msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'pineGraphResult') {
          if (msg.reqId && msg.reqId !== reqId) return;
          if (msg.ok) {
            finish({
              ok: true,
              title: str(msg.title),
              totalLines: Number(msg.totalLines) || 0,
              indexed: str(msg.indexed),
              symbols: list(msg.symbols),
              matches: list(msg.matches),
              truncated: Boolean(msg.truncated),
            });
          } else {
            const errCode = str(msg.code_) || 'GRAPH_ERROR';
            const base = ERROR_REASONS[errCode] || ERROR_REASONS.GRAPH_ERROR;
            const detail = str(msg.reason).slice(0, 300);
            finish({ code: errCode, reason: detail ? `${base}：${detail}` : base });
          }
        } else if (msg.type === 'error') {
          // 舊版 helper 不認得 pineGraph，會回 BAD_REQUEST
          if (msg.code === 'BAD_REQUEST') finish({ code: 'HELPER_OUTDATED', reason: OUTDATED_REASON });
          else finish({ code: str(msg.code) || 'HELPER_ERROR', reason: str(msg.message) || '本機 helper 發生錯誤' });
        }
      });
      port.onDisconnect.addListener(() => {
        const err = disconnectError(chrome.runtime?.lastError?.message);
        finish({ code: err.code, reason: err.message });
      });
      timer = setTimeout(() => finish({ code: 'TIMEOUT', reason: ERROR_REASONS.TIMEOUT }), timeoutMs);
      try {
        port.postMessage({ v: 1, type: 'pineGraph', reqId, code, query });
      } catch (_) {
        throw disconnectError('');
      }
    } catch (err) {
      finish({ code: err?.code || 'HELPER_ERROR', reason: err?.message || 'helper 未啟動' });
    }
  });
}

/** 經 pine_read_script 讀出編輯器整份腳本（依 next_start_line 分頁讀到完整為止） */
async function readWholeScript(execOnChart) {
  const parts = [];
  let params = {};
  let from = 1;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await execOnChart('pine_read_script', params);
    if (!res || res.status === 'error' || typeof res.result?.code !== 'string') {
      throw new Error(res?.result?.error || '無法讀取 Pine 編輯器程式碼');
    }
    const r = res.result;
    parts.push(r.code);
    if (!r.truncated) return parts.join('\n');
    const next = Number(r.next_start_line);
    if (!(next > from)) break; // 沒有前進：寧可失敗，也不要索引不完整的腳本
    from = next;
    params = { start_line: next };
  }
  throw new Error('無法完整讀取 Pine 腳本');
}

const byteLength = (v) => new TextEncoder().encode(JSON.stringify(v)).length;

/** 丟掉空字串、空陣列、null／undefined 欄位 */
function compact(obj) {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0))
  );
}

const symbolBase = (s) => ({ name: str(s.name), kind: str(s.kind), start_line: s.startLine, end_line: s.endLine });

function overviewResult(head, symbols) {
  const entries = symbols.map((s) =>
    compact({ ...symbolBase(s), calls: s.calls, called_by: s.calledBy })
  );
  const out = compact({ ...head, symbols: entries });
  if (!entries.length) {
    out.note = '這份腳本沒有可索引的函式或全域變數，請用 pine_read_script 讀取。';
    return out;
  }
  if (byteLength(out) <= PINE_GRAPH_MAX_RESULT_BYTES) return out;
  // 太大：先省略呼叫關係（保住所有名稱與行號），仍太大才從尾端刪
  out.symbols = entries.map(({ calls, called_by, ...rest }) => rest);
  out.note = '總覽過大，已省略 calls／called_by；要看呼叫關係請帶 query 查詢。';
  let omitted = 0;
  while (out.symbols.length && byteLength({ ...out, truncated: true, omitted_symbols: omitted }) > PINE_GRAPH_MAX_RESULT_BYTES) {
    out.symbols.pop();
    omitted++;
  }
  if (omitted) Object.assign(out, { truncated: true, omitted_symbols: omitted });
  return out;
}

function matchEntry(m, maxRefs) {
  const refs = (v) => list(v).map((r) => (r.line ? `${str(r.name)}:${r.line}` : str(r.name)));
  const calls = refs(m.calls);
  const calledBy = refs(m.calledBy);
  return compact({
    ...symbolBase(m),
    calls: calls.slice(0, maxRefs),
    calls_omitted: Math.max(0, calls.length - maxRefs) || undefined,
    called_by: calledBy.slice(0, maxRefs),
    called_by_omitted: Math.max(0, calledBy.length - maxRefs) || undefined,
  });
}

function queryResult(head, matches) {
  const out = compact(head);
  if (!matches.length) {
    out.matches = [];
    out.note = '沒有符合的名稱。不帶 query 呼叫 pine_graph 可看結構總覽，或改用 pine_read_script 讀取。';
    return out;
  }
  out.note = 'code 為原文（無行號）；calls／called_by 格式為「名稱:行號」。';
  out.matches = matches.map((m) => matchEntry(m, MAX_REFS));
  if (byteLength(out) > PINE_GRAPH_MAX_RESULT_BYTES) out.matches = matches.map((m) => matchEntry(m, 20));
  // 程式碼只整段放入或整段省略（切一半會害 old_text 比對失敗）
  let skipped = 0;
  matches.forEach((m, i) => {
    const code = str(m.code);
    if (!code) return;
    const entry = out.matches[i];
    entry.code = code;
    // 預留省略說明的空間
    if (byteLength(out) > PINE_GRAPH_MAX_RESULT_BYTES - 600) {
      delete entry.code;
      entry.code_omitted = true;
      skipped++;
    }
  });
  if (skipped) out.note += ' 標示 code_omitted 的項目因結果過大未附程式碼，請用 pine_read_script 帶它的 start_line／end_line 讀取。';
  return out;
}

function failure(code, reason) {
  const retry = PERMANENT.has(code) ? '本回合請不要再呼叫 pine_graph。' : '';
  return {
    status: 'error',
    result: {
      error: `pine_graph 無法使用：${reason}。請改用 pine_read_script（不帶參數整段讀取）繼續完成工作。${retry}`,
      code,
      fallback: 'pine_read_script',
    },
  };
}

/**
 * 工具本體。
 * @param {{query?: string}} args
 * @param {(tool:string, params?:object) => Promise<{status:string, result:any}>} execOnChart
 * @param {{timeoutMs?: number}} [opts]
 */
export async function runPineGraph(args, execOnChart, opts) {
  try {
    const query = String(args?.query ?? '').trim();
    let code;
    try {
      code = await readWholeScript(execOnChart);
    } catch (err) {
      return failure('READ_FAILED', err?.message || String(err));
    }
    if (!code.trim()) return failure('EMPTY_SCRIPT', 'Pine 編輯器裡沒有程式碼');
    const r = await requestPineGraph({ code, query }, opts);
    if (!r.ok) return failure(r.code, r.reason);
    const head = {
      title: r.title.slice(0, 200),
      total_lines: r.totalLines,
      indexed: r.indexed,
      truncated: r.truncated || undefined,
    };
    return { status: 'ok', result: query ? queryResult(head, r.matches) : overviewResult(head, r.symbols) };
  } catch (err) {
    return failure('GRAPH_ERROR', err?.message || String(err));
  }
}
