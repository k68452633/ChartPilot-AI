/**
 * 目前訂閱制 Claude CLI 登入的是哪個帳號（只讀 email / 組織 / 方案，絕不經手 token）。
 * 每次呼叫都開一條新的 Native Messaging 連線、請 helper 重新讀取；沒有任何快取。
 * 形狀同 checkCliVersion：送 { type:'account' }，等一則 accountResult，之後斷線。
 */

import { NATIVE_HOST, disconnectError } from './cli-bridge.js';

export const ACCOUNT_TIMEOUT_MS = 15000;

/**
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Promise<{ok:boolean, email:string, org:string, plan:string, source:string, code:string, reason:string}>} 永不 reject
 */
export function getCliAccount({ timeoutMs = ACCOUNT_TIMEOUT_MS } = {}) {
  const empty = { ok: false, email: '', org: '', plan: '', source: '', code: '', reason: '' };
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
    try {
      if (typeof chrome === 'undefined' || typeof chrome.runtime?.connectNative !== 'function') {
        throw disconnectError('chrome.runtime.connectNative is not a function');
      }
      try {
        port = chrome.runtime.connectNative(NATIVE_HOST);
      } catch (err) {
        throw disconnectError(err?.message);
      }
    } catch (err) {
      finish({ code: err.code || 'HELPER_ERROR', reason: err.message || 'helper 未啟動' });
      return;
    }
    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'accountResult') {
        // 只挑這幾個欄位，其餘一律丟掉
        const s = (v) => (typeof v === 'string' ? v : '');
        if (msg.ok && s(msg.email)) {
          finish({ ok: true, email: s(msg.email), org: s(msg.org), plan: s(msg.plan), source: s(msg.source) });
        } else {
          finish({ code: s(msg.code) || 'ACCOUNT_ERROR', reason: s(msg.reason) || '讀不到帳號' });
        }
      } else if (msg.type === 'error') {
        finish({ code: typeof msg.code === 'string' && msg.code ? msg.code : 'CLI_ERROR', reason: msg.message || '本機 CLI 發生錯誤' });
      }
    });
    port.onDisconnect.addListener(() => {
      const err = disconnectError(chrome.runtime?.lastError?.message);
      finish({ code: err.code, reason: err.message });
    });
    timer = setTimeout(() => finish({ code: 'TIMEOUT', reason: '讀取帳號逾時' }), timeoutMs);
    try {
      port.postMessage({ v: 1, type: 'account', vendor: 'claude' });
    } catch (_) {
      const err = disconnectError('');
      finish({ code: err.code, reason: err.message });
    }
  });
}
