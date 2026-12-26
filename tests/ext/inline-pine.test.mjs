// Inline Pine fix/edit (TradingView in-page buttons): never hang, scale maxTokens, reject truncation, CE10117 prompt.
// Run: node --test tests/ext/inline-pine.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const {
  inlinePineMaxTokens,
  isTruncatedStopReason,
  INLINE_PINE_TIMEOUT_MS,
  INLINE_PINE_TIMEOUT_ERROR,
  INLINE_PINE_TRUNCATED_ERROR,
} = await import('../../src/lib/inline-pine.js');
const { buildErrorFixPrompt } = await import('../../src/lib/prompts.js');

const CONTENT = readFileSync(new URL('../../src/content/content.js', import.meta.url), 'utf8');
const BG = readFileSync(new URL('../../src/background/background.js', import.meta.url), 'utf8');

test('X4 maxTokens: floor 8192, scales with length, cap 32000', () => {
  assert.equal(inlinePineMaxTokens(''), 8192);
  assert.equal(inlinePineMaxTokens('x'.repeat(1000)), 8192);
  assert.equal(inlinePineMaxTokens(null), 8192);
  assert.equal(inlinePineMaxTokens('x'.repeat(20000)), 12048);
  assert.equal(inlinePineMaxTokens('x'.repeat(100000)), 32000);
  assert.equal(inlinePineMaxTokens('x'.repeat(10 ** 6)), 32000);
});

test('X4 truncation check: max_tokens / length only', () => {
  assert.equal(isTruncatedStopReason('max_tokens'), true);
  assert.equal(isTruncatedStopReason('length'), true);
  for (const v of ['end_turn', 'stop', 'tool_use', null, undefined, '']) assert.equal(isTruncatedStopReason(v), false);
  assert.match(INLINE_PINE_TRUNCATED_ERROR, /截斷/);
  assert.match(INLINE_PINE_TRUNCATED_ERROR, /側邊欄/);
});

test('X3 timeout constant is 10 minutes with a Chinese message', () => {
  assert.equal(INLINE_PINE_TIMEOUT_MS, 600000);
  assert.match(INLINE_PINE_TIMEOUT_ERROR, /^AI 回應逾時（10 分鐘）/);
});

const CODE = '//@version=6\nindicator("x")\nplot(close)';

test('X5 CE10117 / too many tokens adds the shrink section', () => {
  for (const message of [
    'Compiled code contains too many tokens: 102626. The limit is 100256 (CE10117)',
    'TOO MANY TOKENS',
    'something (ce10117)',
  ]) {
    const p = buildErrorFixPrompt(CODE, [{ line: 1, message }], 'all');
    assert.match(p, /編譯大小上限/);
    assert.match(p, /request\.security/);
    assert.match(p, /f_t\(zh, en\)/);
    assert.ok(p.includes(message));
    assert.ok(p.indexOf('編譯大小上限') < p.indexOf('【帶行號的原始腳本】'));
  }
  // any matching error in the list triggers it
  const p2 = buildErrorFixPrompt(CODE, [{ line: 2, message: 'Undeclared identifier' }, { line: 1, message: 'CE10117' }], 'one');
  assert.match(p2, /編譯大小上限/);
});

test('X5 other errors: prompt has no size section and keeps the exact legacy shape', () => {
  const errs = [{ line: 2, message: 'Undeclared identifier "foo"' }];
  const p = buildErrorFixPrompt(CODE, errs, 'all');
  assert.doesNotMatch(p, /編譯大小上限|CE10117|too many tokens/i);
  assert.ok(p.endsWith('【TradingView 編譯器回報錯誤】\n- 第 2 行：Undeclared identifier "foo"\n\n【帶行號的原始腳本】\n1: //@version=6\n2: indicator("x")\n3: plot(close)'));
  assert.ok(p.startsWith('請修復此 Pine Script 中的所有編譯錯誤，並回傳完整的修正後腳本。\n要求：\n1. '));
  assert.ok(buildErrorFixPrompt(CODE, errs, 'one').startsWith('請僅針對下方列出的這一個編譯錯誤進行最小幅度修復'));
});

test('X1/X2 content.js: sendMessage wrapped in try/catch, requestId, cancel, elapsed seconds', () => {
  const i = CONTENT.indexOf('function startInlinePineRequest(');
  assert.ok(i >= 0, 'startInlinePineRequest missing');
  const body = CONTENT.slice(i, CONTENT.indexOf('// ── 6. Monaco', i));
  assert.match(body, /try \{\s*const res = await chrome\.runtime\.sendMessage\(\{ \.\.\.payload, requestId \}\)[\s\S]*?\} catch \(err\)/);
  assert.match(body, /INLINE_PINE_AI_CANCEL/);
  assert.match(body, /requestId/);
  assert.match(body, /setInterval/);
  // neither call site sends INLINE_PINE_AI bare any more
  const bare = CONTENT.match(/chrome\.runtime\.sendMessage\(\{\s*type: 'INLINE_PINE_AI'[,\s]/g);
  assert.equal(bare, null, 'raw sendMessage INLINE_PINE_AI must go through startInlinePineRequest');
  assert.equal((CONTENT.match(/startInlinePineRequest\(/g) || []).length, 3); // def + fix + edit
  assert.match(CONTENT, /\$\{waitLabel\}（\$\{sec\} 秒）/);
  assert.match(CONTENT, /primaryBtn\.textContent = '已取消'/);
  assert.match(CONTENT, /statusEl\.textContent = '已取消'/);
  assert.match(CONTENT, /fixCancelBtn\.textContent = '取消'/);
  assert.match(CONTENT, /editCancelBtn\.textContent = '取消'/);
});

test('X3/X4 background.js: AbortController per requestId, timeout, cancel, truncation, cleanup', () => {
  assert.match(BG, /msg\.type === 'INLINE_PINE_AI_CANCEL'/);
  assert.match(BG, /inlinePineRequests\.set\(requestId/);
  assert.match(BG, /new AbortController\(\)/);
  assert.match(BG, /signal: st\.ctl\.signal/);
  assert.match(BG, /setTimeout\([\s\S]*?INLINE_PINE_TIMEOUT_MS\)/);
  assert.match(BG, /maxTokens: inlinePineMaxTokens\(msg\.currentCode\)/);
  assert.match(BG, /isTruncatedStopReason\(res\.stopReason\)/);
  assert.match(BG, /cancelled: true/);
  assert.match(BG, /finally \{\s*clearTimeout\(timer\);\s*inlinePineRequests\.delete\(requestId\);/);
  assert.doesNotMatch(BG, /maxTokens: 8192/);
});
