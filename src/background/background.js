/**
 * ChartPilot AI — Background Service Worker (Manifest V3, ES Module)
 * 負責管理側邊欄開關、TradingView 分頁通訊橋接、畫面截圖，以及為頁內按鈕代理無 CORS 限制的 LLM 請求。
 */

import { getApiConfig, getActiveEndpoint, isEndpointConfigured } from '../lib/storage.js';
import { streamChatTurn, testEndpointConnection } from '../lib/llm.js';
import { buildInlineEditPrompt, buildErrorFixPrompt } from '../lib/prompts.js';
import { extractPineBlock } from '../lib/agent.js';
import {
  INLINE_PINE_TIMEOUT_MS,
  INLINE_PINE_TIMEOUT_ERROR,
  INLINE_PINE_TRUNCATED_ERROR,
  inlinePineMaxTokens,
  isTruncatedStopReason,
} from '../lib/inline-pine.js';

// 預設允許點擊擴充功能圖示直接切換側邊欄
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

const openPanelWindows = new Set();

// 頁內 Pine 修復／修改請求：requestId → { ctl, cancelled, timedOut }，供取消與逾時使用
const inlinePineRequests = new Map();

async function findTradingViewTab() {
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab?.id && /^https:\/\/[^/]*tradingview\.com\//i.test(activeTab.url || '')) {
    return activeTab;
  }
  const tvTabs = await chrome.tabs.query({ url: 'https://*.tradingview.com/*' });
  return tvTabs[0] || null;
}

async function getPinnedTab(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    return /^https:\/\/[^/]*tradingview\.com\//i.test(tab?.url || '') ? tab : null;
  } catch (_) {
    return null;
  }
}

function cleanPineResponse(rawText) {
  const block = extractPineBlock(rawText);
  if (block) return block.code;
  let cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:pine|pinescript|pine-script)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim();
  const verIdx = cleaned.indexOf('//@version');
  if (verIdx > 0) cleaned = cleaned.slice(verIdx).trim();
  return cleaned;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  // 1. 側邊欄開啟／關閉狀態管理
  if (msg.type === 'OPEN_SIDE_PANEL') {
    const winId = sender.tab?.windowId ?? msg.windowId;
    if (winId != null) {
      chrome.sidePanel?.open?.({ windowId: winId }).catch(() => {});
      openPanelWindows.add(winId);
    }
    if (msg.openSettings) {
      setTimeout(() => {
        chrome.runtime.sendMessage({ type: 'SHOW_API_SETTINGS' }).catch(() => {});
      }, 350);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'SIDE_PANEL_OPENED') {
    if (msg.windowId != null) openPanelWindows.add(msg.windowId);
    chrome.tabs.query({ url: 'https://*.tradingview.com/*' }, (tabs) => {
      for (const t of tabs) {
        if (t.id != null) {
          chrome.tabs.sendMessage(t.id, { type: 'SIDE_PANEL_STATE', open: true }).catch(() => {});
        }
      }
    });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'SIDE_PANEL_CLOSED') {
    if (msg.windowId != null) openPanelWindows.delete(msg.windowId);
    chrome.tabs.query({ url: 'https://*.tradingview.com/*' }, (tabs) => {
      for (const t of tabs) {
        if (t.id != null) {
          chrome.tabs.sendMessage(t.id, { type: 'SIDE_PANEL_STATE', open: false }).catch(() => {});
        }
      }
    });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'REQUEST_CLOSE_SIDE_PANEL') {
    const winId = sender.tab?.windowId ?? msg.windowId;
    if (winId != null) openPanelWindows.delete(winId);
    chrome.runtime.sendMessage({ type: 'CLOSE_SIDE_PANEL', windowId: winId }).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }

  // 2. 開啟麥克風權限授權頁
  if (msg.type === 'OPEN_MIC_PERMISSION') {
    chrome.tabs.create({ url: chrome.runtime.getURL('mic-permission.html') });
    sendResponse({ ok: true });
    return false;
  }

  // 3. 轉發工具指令至當前開啟的 TradingView 圖表分頁
  if (msg.type === 'PANEL_EXEC') {
    (async () => {
      // 自動調參會指定分頁：中途切換分頁時，試驗與還原仍作用在同一張圖表
      const pinned = msg.tabId != null;
      const tab = pinned ? await getPinnedTab(msg.tabId) : await findTradingViewTab();
      if (pinned && !tab) {
        sendResponse({ ok: false, status: 'error', tabGone: true, result: { error: '原本的 TradingView 圖表分頁已關閉。' } });
        return;
      }
      if (!tab?.id) {
        sendResponse({
          ok: false,
          status: 'error',
          userActionRequired: true,
          result: { error: '找不到開啟中的 TradingView 圖表分頁，請先打開 TradingView 圖表。' },
        });
        return;
      }
      try {
        const res = await chrome.tabs.sendMessage(tab.id, {
          type: 'BRIDGE_EXEC',
          tool: msg.tool,
          params: msg.params || {},
        });
        sendResponse(
          res
            ? { ...res, tabId: tab.id }
            : {
                ok: false,
                status: 'error',
                result: { error: 'TradingView 分頁未回應，請重新整理該圖表分頁後再試。' },
              }
        );
      } catch (err) {
        const disconnected = /Receiving end does not exist|Could not establish connection/i.test(
          err?.message || ''
        );
        sendResponse({
          ok: false,
          status: 'error',
          userActionRequired: true,
          result: {
            error: disconnected
              ? 'TradingView 分頁是在安裝／重載擴充功能前打開的，請重新整理（F5）該 TradingView 分頁即可完成連線。'
              : `無法連線至圖表分頁：${err?.message || String(err)}`,
          },
        });
      }
    })();
    return true;
  }

  // 4. 快速取得當前圖表商品與時框狀態
  if (msg.type === 'PANEL_CONTEXT') {
    (async () => {
      const tab = await findTradingViewTab();
      if (!tab?.id) {
        sendResponse({ ok: false, connected: false });
        return;
      }
      try {
        const res = await chrome.tabs.sendMessage(tab.id, {
          type: 'BRIDGE_EXEC',
          tool: 'get_symbol_interval',
          params: {},
        });
        sendResponse({
          ok: !!res?.ok,
          connected: !!res?.ok,
          tabId: tab.id,
          result: res?.result || null,
        });
      } catch (_) {
        sendResponse({ ok: false, connected: false, needsReload: true, tabId: tab.id });
      }
    })();
    return true;
  }

  // 5. 一鍵重連或開啟 TradingView 圖表分頁
  if (msg.type === 'PANEL_RECONNECT') {
    (async () => {
      const tab = await findTradingViewTab();
      if (!tab?.id) {
        await chrome.tabs.create({ url: 'https://tw.tradingview.com/chart/' });
        sendResponse({ ok: true, opened: true });
        return;
      }
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.tabs.reload(tab.id);
      sendResponse({ ok: true, opened: false });
    })().catch((err) => sendResponse({ ok: false, error: err?.message }));
    return true;
  }

  // 6. 擷取當前 TradingView 畫面截圖供多模態 AI 視覺分析
  if (msg.type === 'CAPTURE_CHART') {
    (async () => {
      const tab = await findTradingViewTab();
      if (!tab?.id || tab.windowId == null) {
        sendResponse({ ok: false, error: '找不到開啟中的 TradingView 圖表分頁。' });
        return;
      }
      // 先嘗試請頁面直接匯出乾淨的圖表 Canvas；若失敗則退回擷取可見分頁
      try {
        const shot = await chrome.tabs.sendMessage(tab.id, {
          type: 'BRIDGE_EXEC',
          tool: 'take_screenshot',
          params: {},
        });
        if (shot?.ok && shot.result?.image) {
          sendResponse({ ok: true, dataUrl: shot.result.image });
          return;
        }
      } catch (_) {}

      await chrome.tabs.update(tab.id, { active: true });
      chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 86 }, (dataUrl) => {
        if (chrome.runtime.lastError || !dataUrl) {
          sendResponse({
            ok: false,
            error: chrome.runtime.lastError?.message || '擷取圖表畫面失敗。',
          });
        } else {
          sendResponse({ ok: true, dataUrl });
        }
      });
    })();
    return true;
  }

  // 7. 測試 API 連線（供設定視窗呼叫）
  if (msg.type === 'TEST_API_ENDPOINT') {
    testEndpointConnection(msg.endpoint)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  // 8. 代理 TradingView 頁內按鈕（Pine 編輯器「AI 修改」與紅字「AI 一鍵修復錯誤」）的 LLM 請求
  if (msg.type === 'INLINE_PINE_AI_CANCEL') {
    const st = inlinePineRequests.get(msg.requestId);
    if (st) {
      st.cancelled = true;
      st.ctl.abort();
    }
    sendResponse({ ok: true, found: !!st });
    return false;
  }

  if (msg.type === 'INLINE_PINE_AI') {
    (async () => {
      const requestId = msg.requestId || `inline-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const st = { ctl: new AbortController(), cancelled: false, timedOut: false };
      inlinePineRequests.set(requestId, st);
      const timer = setTimeout(() => {
        st.timedOut = true;
        st.ctl.abort();
      }, INLINE_PINE_TIMEOUT_MS);
      // 即使底層不理會 signal，也能在取消／逾時時立即回應
      const abortPromise = new Promise((_, reject) => {
        st.ctl.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        });
      });
      abortPromise.catch(() => {});
      try {
        const apiCfg = await getApiConfig();
        const endpoint = getActiveEndpoint(apiCfg);
        if (!isEndpointConfigured(endpoint)) {
          sendResponse({
            ok: false,
            needApiSetup: true,
            error: '尚未設定 API Key，請先在 ChartPilot 側邊欄設定您的 API 地址與金鑰。',
          });
          return;
        }

        const prompt =
          msg.kind === 'fix'
            ? buildErrorFixPrompt(msg.currentCode, msg.errors || [], msg.scope || 'all')
            : buildInlineEditPrompt(msg.currentCode, msg.instruction || '');

        const systemPrompt =
          '你是專精於 TradingView Pine Script v6 的資深工程師。請嚴格遵守使用者要求，只輸出完整且可直接編譯的 Pine Script 程式碼。';

        const res = await Promise.race([
          streamChatTurn({
            endpoint,
            systemPrompt,
            history: [{ role: 'user', text: prompt }],
            tools: [],
            maxTokens: inlinePineMaxTokens(msg.currentCode),
            signal: st.ctl.signal,
          }),
          abortPromise,
        ]);

        if (st.cancelled) {
          sendResponse({ ok: false, cancelled: true });
          return;
        }
        if (isTruncatedStopReason(res.stopReason)) {
          sendResponse({ ok: false, error: INLINE_PINE_TRUNCATED_ERROR });
          return;
        }

        const code = cleanPineResponse(res.text);
        if (!code || !code.includes('//@version')) {
          sendResponse({
            ok: false,
            error: 'AI 回應未包含有效的 //@version Pine Script 程式碼，請換個描述方式重試。',
          });
          return;
        }

        sendResponse({ ok: true, code });
      } catch (err) {
        if (st.cancelled) sendResponse({ ok: false, cancelled: true });
        else if (st.timedOut) sendResponse({ ok: false, error: INLINE_PINE_TIMEOUT_ERROR });
        else sendResponse({ ok: false, error: err?.message || String(err) });
      } finally {
        clearTimeout(timer);
        inlinePineRequests.delete(requestId);
      }
    })();
    return true;
  }

  return false;
});
