/**
 * Pure helpers for the in-TradingView inline Pine fix / edit requests
 * (content.js -> background.js INLINE_PINE_AI). No DOM / chrome.* here so they are unit-testable.
 */

export const INLINE_PINE_TIMEOUT_MS = 10 * 60 * 1000;
export const INLINE_PINE_TIMEOUT_ERROR =
  'AI 回應逾時（10 分鐘）。腳本可能過長，請改用側邊欄的 Pine 模式，或稍後再試。';
export const INLINE_PINE_TRUNCATED_ERROR =
  'AI 回覆因腳本過長而被截斷，無法產生完整程式碼。請改用 ChartPilot 側邊欄的 Pine 模式處理這份大型腳本。';

/** maxTokens for a fix/edit request, scaled to the script length (chars). */
export function inlinePineMaxTokens(currentCode) {
  const len = typeof currentCode === 'string' ? currentCode.length : 0;
  return Math.min(32000, Math.max(8192, Math.ceil(len / 2) + 2048));
}

/** True when the provider says the reply was cut off by the token limit. */
export function isTruncatedStopReason(stopReason) {
  return stopReason === 'max_tokens' || stopReason === 'length';
}
