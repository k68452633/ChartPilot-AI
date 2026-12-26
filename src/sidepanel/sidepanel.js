/**
 * ChartPilot AI — 繁體中文側邊欄主應用控制器
 */

import {
  msgImages,
  MAX_IMAGES_PER_MESSAGE,
  MAX_TOTAL_IMAGE_BYTES,
  isSupportedImageDataUrl,
  totalImageBase64Bytes,
} from '../lib/msg-images.js';
import {
  FILE_INPUT_ACCEPT,
  isTextAttachment,
  decodeTextFile,
  makeAttachment,
  buildFilesPrompt,
  fitFilesToLimits,
  MAX_FILES_PER_MESSAGE,
  MAX_FILE_CHARS,
  MAX_TOTAL_FILE_CHARS,
} from '../lib/msg-files.js';
import {
  createInjectQueue,
  createLiveInject,
  injectChipLabel,
  combineItems,
  mergeInjectedIntoHistory,
} from '../lib/inject-queue.js';
import {
  PROVIDER_PRESETS,
  CLI_VENDORS,
  REASONING_EFFORT_LEVELS,
  resolveCliVendorId,
  clampCliEffort,
  cliModelOf,
  cliEffortOf,
  getApiConfig,
  saveApiConfig,
  getActiveEndpoint,
  isEndpointConfigured,
  getTheme,
  setTheme,
  getPreferences,
  savePreferences,
  TEMPLATE_CATEGORIES,
  PINE_TEMPLATE_CATEGORIES,
  getTemplates,
  saveTemplates,
  restoreDefaultTemplates,
  getSessions,
  upsertSession,
  deleteSession,
  clearAllSessions,
  getLocalDrawingsForSymbol,
  saveLocalDrawingsForSymbol,
  deleteLocalDrawingsForSymbol,
  getPineVersions,
  addPineVersion,
  finalizePineLoopVersions,
} from '../lib/storage.js';
import { resolveApiEndpointUrl, testEndpointConnection } from '../lib/llm.js';
import { cliErrorText, checkCliVersion, runCliUpdate } from '../lib/cli-bridge.js';
import { getCliAccount } from '../lib/cli-account.js';
import {
  catalogTarget,
  readCatalog,
  entryFor,
  refreshCatalog,
  runModelSync,
  mergeModelList,
  upgradeCandidates,
  isAutoLatest,
  setAutoLatest,
  catalogStatusText,
  switchNoticeText,
  MAX_CHIPS,
} from '../lib/model-catalog.js';
import { runAgentTurn } from '../lib/agent.js';
import {
  createMonitor,
  parseInterval,
  intervalWarnings,
  formatCountdown,
  MONITOR_SESSION_ID,
} from '../lib/monitor.js';
import { buildTranscriptToPinePrompt } from '../lib/prompts.js';
import { renderMarkdown, escapeHtml } from '../lib/markdown.js';
import { initLearningPanel } from './learning-panel.js';
import { createPaperRuntime } from '../lib/paper/tools.js';
import { initPaperPanel } from './paper-panel.js';
import { mountTunePanel } from './tune-panel.js';
import { isTuneRunning } from '../lib/tune/runner.js';
import { getUpdateStatus } from '../lib/update-check.js';
import {
  buildAnalysisExport,
  buildExportFilenames,
  dataUrlToBytes,
} from '../lib/analysis-export.js';
import {
  createAutoLoadGuard,
  isSymbolChange,
  makeAutoLoadKey,
  mergeSavedSpecs,
  planTurnSave,
  sameSymbol,
  shouldReplaceSaved,
  turnTouchedDrawings,
} from '../lib/drawing-keep.js';
import {
  PINE_LOOP_MAX_ROUNDS,
  PINE_LOOP_MAX_TIMEFRAMES,
  VERSION_STATUS_TEXT,
  autoScriptName,
  autoSendState,
  buildAutoTurnLabel,
  buildCompileFixPrompt,
  buildScreenshotJudgePrompt,
  captureTimeframeShots,
  checkLoopContext,
  createLoopState,
  decideAfterCheck,
  decideAfterTurn,
  loopResultText,
  loopSleep,
  makeVersionEntry,
  maybeAutoSave,
  errorsKey,
  pineVersionFilename,
  planScreenshotTimeframes,
  shouldStartLoop,
  summarizeStudyValues,
  turnWroteCode,
} from '../lib/pine-loop.js';
import { recordTokenCount, tokenCountFromErrors } from '../lib/pine-preflight.js';

// ── 訊息操作列圖示（S3 存成範本 / C1 複製 / R1 重新生成）──────
const ICON_MSG_SAVE = `<svg viewBox="0 0 24 24" fill="none" width="14" height="14" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M14 2v6h6M12 11v6M9 14h6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;
const ICON_MSG_COPY = `<svg viewBox="0 0 24 24" fill="none" width="14" height="14" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.8"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;
const ICON_MSG_REGEN = `<svg viewBox="0 0 24 24" fill="none" width="14" height="14" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M21 3v5h-5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_MSG_EXPORT = `<svg viewBox="0 0 24 24" fill="none" width="14" height="14" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 19h14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;
const ICON_MSG_CHECK =`<svg viewBox="0 0 24 24" fill="none" width="14" height="14" aria-hidden="true"><path d="M20 6L9 17l-5-5" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

// ── 應用全域狀態 ─────────────────────────────────────────────
let apiConfig = null;
let draftApiConfig = null;
let draftPersonal = null;
let obDraft = null;
let activeSettingsTab = 'api';
let prefs = {
  confirmDestructive: true,
  autoVerifyPine: true,
  pineLoopBack: true,
  pineAutoSave: false,
  defaultMode: 'copilot',
  chatFontSize: 13,
  uiFontSize: 12,
  accentColor: '#2962ff',
  onboardingDone: false,
  minimalMode: false,
  userName: '',
  userAvatar: { type: 'initial', value: '', color: '#2962ff' },
};
let activeMode = 'copilot';
let sessionId = createId();
let sessionLastSymbol = '';
let uiMessages = []; // [{ id, role: 'user'|'ai', text, images?, pasted?, streaming?, phase?, thinking?, tools?, showDetails?, elapsedMs?, failed? }]
let llmHistory = []; // 傳給 LLM 的標準對話歷史
let tunePanel = null; // Pine 模式的自動調參面板
let isGenerating = false;
let activeAbortController = null;
// P4：Pine loop back 自動檢查迴圈狀態（見 src/lib/pine-loop.js）
let pineLoop = null; // createLoopState() 的結果；null = 沒有進行中的迴圈
let pineLoopAbort = null; // 檢查階段（加到圖表、等待、截圖）的 AbortController
let pineLoopBusy = false; // 檢查階段進行中（停止鍵可中止）
let pineLoopLastResult = ''; // 最近一次迴圈結果（顯示在開關旁）
let pineVersionsCache = [];
// 執行中送出的訊息：下一個工具邊界插入；沒插入的在回合結束後自動送出（停止／錯誤時退回輸入框）
const injectQueue = createInjectQueue();
let liveInject = null; // 目前 CLI 回合的即時插入通道（API 模式為 null）

let chartState = { connected: false, symbol: '', interval: '', charts: [], activeIndex: 0 };
let attachedImages = []; // 待送出的附圖（最多 MAX_IMAGES_PER_MESSAGE 張）
let attachedText = null;
let attachedFiles = []; // 待送出的文字／JSON 檔案 [{ name, chars, truncated, text }]
let transcriptMode = false;
let editingTemplateId = null;
let draggingTemplateId = null;
let activeTemplateCategory = 'pinned';
let templateSearchQuery = '';
let historySearchQuery = '';
let historySymbolFilter = 'all';
let currentWindowId = null;

// 語音辨識狀態
let speechRec = null;
let isListening = false;

function createId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function formatDuration(ms) {
  const sec = (ms / 1000).toFixed(1);
  return ms < 60000 ? `${sec} 秒` : `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`;
}

// 生成中的已耗時（整秒），讓長時間思考時使用者看得到仍在進行
function formatElapsed(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  return t < 60 ? `已 ${t} 秒` : `已 ${Math.floor(t / 60)} 分 ${t % 60} 秒`;
}

// 每秒只更新耗時文字，不重繪整個訊息列表
setInterval(() => {
  for (const node of document.querySelectorAll('.cp-live-elapsed[data-started]')) {
    const started = Number(node.dataset.started);
    if (started) node.textContent = formatElapsed(Date.now() - started);
  }
}, 1000);

// ── DOM 元素參照 ─────────────────────────────────────────────
const el = {
  apiPillBtn: document.getElementById('cp-api-pill-btn'),
  apiPillText: document.getElementById('cp-api-pill-text'),
  profileBtn: document.getElementById('cp-profile-btn'),
  headerAvatar: document.getElementById('cp-header-avatar'),
  minimalToggleBtn: document.getElementById('cp-minimal-toggle-btn'),
  themeToggleBtn: document.getElementById('cp-theme-toggle-btn'),
  iconSun: document.getElementById('cp-icon-sun'),
  iconMoon: document.getElementById('cp-icon-moon'),
  openSettingsBtn: document.getElementById('cp-open-settings-btn'),
  historyBtn: document.getElementById('cp-history-btn'),
  newChatBtn: document.getElementById('cp-new-chat-btn'),

  tabCopilot: document.getElementById('cp-tab-copilot'),
  tabPine: document.getElementById('cp-tab-pine'),

  mainScroll: document.getElementById('cp-main-scroll'),
  welcome: document.getElementById('cp-welcome'),
  setupCallout: document.getElementById('cp-setup-callout'),
  calloutOpenApi: document.getElementById('cp-callout-open-api'),
  messages: document.getElementById('cp-messages'),

  confirmCard: document.getElementById('cp-confirm-card'),
  confirmTitle: document.getElementById('cp-confirm-title'),
  confirmParams: document.getElementById('cp-confirm-params'),
  confirmCancel: document.getElementById('cp-confirm-cancel'),
  confirmApprove: document.getElementById('cp-confirm-approve'),

  chartbar: document.getElementById('cp-chartbar'),
  chartStatusWrap: document.getElementById('cp-chart-status-wrap'),
  chartDot: document.getElementById('cp-chart-dot'),
  chartPickerBtn: document.getElementById('cp-chart-picker-btn'),
  chartLabel: document.getElementById('cp-chart-label'),
  chartCaret: document.getElementById('cp-chart-caret'),
  reconnectBtn: document.getElementById('cp-reconnect-btn'),
  chartMenu: document.getElementById('cp-chart-menu'),
  captureBtn: document.getElementById('cp-capture-btn'),
  transcriptBtn: document.getElementById('cp-transcript-btn'),

  // AI 繪圖工具列
  drawbar: document.getElementById('cp-drawbar'),
  saveTvBtn: document.getElementById('cp-save-tv-btn'),
  saveLocalBtn: document.getElementById('cp-save-local-btn'),
  loadLocalBtn: document.getElementById('cp-load-local-btn'),
  loadLocalText: document.getElementById('cp-load-local-text'),
  clearAiBtn: document.getElementById('cp-clear-ai-btn'),
  drawToast: document.getElementById('cp-draw-toast'),

  transcriptBanner: document.getElementById('cp-transcript-banner'),
  transcriptExit: document.getElementById('cp-transcript-exit'),
  attachmentBar: document.getElementById('cp-attachment-bar'),
  composerAlert: document.getElementById('cp-composer-alert'),
  fileInput: document.getElementById('cp-file-input'),
  attachBtn: document.getElementById('cp-attach-btn'),
  voiceBtn: document.getElementById('cp-voice-btn'),
  promptInput: document.getElementById('cp-prompt-input'),
  sendBtn: document.getElementById('cp-send-btn'),
  sendIcon: document.getElementById('cp-send-icon'),
  stopBtn: document.getElementById('cp-stop-btn'),

  // 設定彈窗（API 連線 ＋ 外觀與個人設定）
  settingsModal: document.getElementById('cp-settings-modal'),
  settingsCloseBtn: document.getElementById('cp-settings-close-btn'),
  settingsTabs: document.getElementById('cp-settings-tabs'),
  stabApi: document.getElementById('cp-stab-api'),
  stabPersonal: document.getElementById('cp-stab-personal'),
  settingsPaneApi: document.getElementById('cp-settings-pane-api'),
  settingsPanePersonal: document.getElementById('cp-settings-pane-personal'),
  providerTabs: document.getElementById('cp-provider-tabs'),
  providerHint: document.getElementById('cp-provider-hint'),
  protocolSelect: document.getElementById('cp-protocol-select'),
  baseUrlInput: document.getElementById('cp-base-url-input'),
  resetUrlBtn: document.getElementById('cp-reset-url-btn'),
  resolvedUrl: document.getElementById('cp-resolved-url'),
  apiKeyInput: document.getElementById('cp-api-key-input'),
  toggleKeyVis: document.getElementById('cp-toggle-key-vis'),
  modelInput: document.getElementById('cp-model-input'),
  modelChips: document.getElementById('cp-model-chips'),
  testResult: document.getElementById('cp-test-result'),
  protoGroup: document.getElementById('cp-proto-group'),
  urlGroup: document.getElementById('cp-url-group'),
  keyGroup: document.getElementById('cp-key-group'),
  modeToggle: document.getElementById('cp-mode-toggle'),
  apiTabsGroup: document.getElementById('cp-api-tabs-group'),
  modelGroup: document.getElementById('cp-model-group'),
  cliStatus: document.getElementById('cp-cli-status'),
  cliModel: document.getElementById('cp-cli-model'),
  cliModelCustom: document.getElementById('cp-cli-model-custom'),
  cliLoginSteps: document.getElementById('cp-cli-login-steps'),
  cliGuide: document.getElementById('cp-cli-guide'),
  cliGroup: document.getElementById('cp-cli-group'),
  cliVendor: document.getElementById('cp-cli-vendor'),
  cliWarning: document.getElementById('cp-cli-warning'),
  cliInstall: document.getElementById('cp-cli-install'),
  cliExtId: document.getElementById('cp-cli-ext-id'),
  cliCopy: document.getElementById('cp-cli-copy'),
  cliVersion: document.getElementById('cp-cli-version'),
  cliAccountRow: document.getElementById('cp-cli-account-row'),
  cliAccount: document.getElementById('cp-cli-account'),
  cliAccountRefresh: document.getElementById('cp-cli-account-refresh'),
  modelRefresh: document.getElementById('cp-model-refresh'),
  modelAuto: document.getElementById('cp-model-auto'),
  modelStatus: document.getElementById('cp-model-status'),
  modelNotice: document.getElementById('cp-model-notice'),
  cliModelRefresh: document.getElementById('cp-cli-model-refresh'),
  cliModelAuto: document.getElementById('cp-cli-model-auto'),
  cliModelStatus: document.getElementById('cp-cli-model-status'),
  cliModelNotice: document.getElementById('cp-cli-model-notice'),
  obModelNotice: document.getElementById('cp-ob-model-notice'),
  cliUpdate: document.getElementById('cp-cli-update'),
  cliUpdateText: document.getElementById('cp-cli-update-text'),
  cliUpdateCmd: document.getElementById('cp-cli-update-cmd'),
  cliUpdateCopy: document.getElementById('cp-cli-update-copy'),
  cliUpdateBtn: document.getElementById('cp-cli-update-btn'),
  cliUpdateCheck: document.getElementById('cp-cli-update-check'),
  cliUpdateLog: document.getElementById('cp-cli-update-log'),
  cliBypass: document.getElementById('cp-cli-bypass'),
  cliProxyNote: document.getElementById('cp-cli-proxy-note'),
  prefConfirm: document.getElementById('cp-pref-confirm'),
  prefVerifyPine: document.getElementById('cp-pref-verify-pine'),
  prefPineLoop: document.getElementById('cp-pref-pine-loop'),
  prefPineAutoSave: document.getElementById('cp-pref-pine-autosave'),
  tempSlider: document.getElementById('cp-temp-slider'),
  tempVal: document.getElementById('cp-temp-val'),
  effortSelect: document.getElementById('cp-effort-select'),
  chatFontPresets: document.getElementById('cp-chat-font-presets'),
  chatFontSlider: document.getElementById('cp-chat-font-slider'),
  chatFontVal: document.getElementById('cp-chat-font-val'),
  uiFontPresets: document.getElementById('cp-ui-font-presets'),
  uiFontSlider: document.getElementById('cp-ui-font-slider'),
  uiFontVal: document.getElementById('cp-ui-font-val'),
  accentColors: document.getElementById('cp-accent-colors'),
  accentCustom: document.getElementById('cp-accent-custom'),
  accentHexLabel: document.getElementById('cp-accent-hex-label'),
  accentResetBtn: document.getElementById('cp-accent-reset-btn'),
  replayOnboardingBtn: document.getElementById('cp-replay-onboarding-btn'),
  userNameInput: document.getElementById('cp-user-name-input'),
  avatarPreview: document.getElementById('cp-avatar-preview'),
  avatarPreviewName: document.getElementById('cp-avatar-preview-name'),
  avatarFileInput: document.getElementById('cp-avatar-file-input'),
  avatarUploadBtn: document.getElementById('cp-avatar-upload-btn'),
  avatarResetBtn: document.getElementById('cp-avatar-reset-btn'),
  avatarColors: document.getElementById('cp-avatar-colors'),
  avatarColorCustom: document.getElementById('cp-avatar-color-custom'),
  avatarHexLabel: document.getElementById('cp-avatar-hex-label'),
  avatarEmojis: document.getElementById('cp-avatar-emojis'),
  testApiBtn: document.getElementById('cp-test-api-btn'),
  saveApiBtn: document.getElementById('cp-save-api-btn'),

  // 新手引導精靈
  obModal: document.getElementById('cp-onboarding-modal'),
  obPill1: document.getElementById('cp-ob-pill-1'),
  obPill2: document.getElementById('cp-ob-pill-2'),
  obStep1: document.getElementById('cp-ob-step-1'),
  obStep2: document.getElementById('cp-ob-step-2'),
  obFooter1: document.getElementById('cp-ob-footer-1'),
  obFooter2: document.getElementById('cp-ob-footer-2'),
  obNameInput: document.getElementById('cp-ob-name-input'),
  obChatFontVal: document.getElementById('cp-ob-chat-font-val'),
  obChatFontPresets: document.getElementById('cp-ob-chat-font-presets'),
  obUiFontVal: document.getElementById('cp-ob-ui-font-val'),
  obUiFontPresets: document.getElementById('cp-ob-ui-font-presets'),
  obAccentColors: document.getElementById('cp-ob-accent-colors'),
  obAvatarEmojis: document.getElementById('cp-ob-avatar-emojis'),
  obStep2Intro: document.getElementById('cp-ob-step2-intro'),
  obProviderTabs: document.getElementById('cp-ob-provider-tabs'),
  obProviderHint: document.getElementById('cp-ob-provider-hint'),
  obProtocolSelect: document.getElementById('cp-ob-protocol-select'),
  obBaseUrlInput: document.getElementById('cp-ob-base-url-input'),
  obApiKeyInput: document.getElementById('cp-ob-api-key-input'),
  obToggleKeyVis: document.getElementById('cp-ob-toggle-key-vis'),
  obModelInput: document.getElementById('cp-ob-model-input'),
  obModelChips: document.getElementById('cp-ob-model-chips'),
  obTestBtn: document.getElementById('cp-ob-test-btn'),
  obTestResult: document.getElementById('cp-ob-test-result'),
  obSkipBtn: document.getElementById('cp-ob-skip-btn'),
  obNextBtn: document.getElementById('cp-ob-next-btn'),
  obBackBtn: document.getElementById('cp-ob-back-btn'),
  obLaterBtn: document.getElementById('cp-ob-later-btn'),
  obFinishBtn: document.getElementById('cp-ob-finish-btn'),

  // 內嵌範本與歷史抽屜
  settingsVersion: document.getElementById('cp-settings-version'),
  checkUpdateBtn: document.getElementById('cp-check-update-btn'),
  updateNotice: document.getElementById('cp-update-notice'),
  updateNoticeText: document.getElementById('cp-update-notice-text'),
  updateNoticeLink: document.getElementById('cp-update-notice-link'),
  updateNoticeHint: document.getElementById('cp-update-notice-hint'),
  pinnedBar: document.getElementById('cp-pinned-bar'),
  pineLoopBar: document.getElementById('cp-pine-loop-bar'),
  pineLoopCheck: document.getElementById('cp-pine-loop-check'),
  pineLoopStatus: document.getElementById('cp-pine-loop-status'),
  pineVersionsBtn: document.getElementById('cp-pine-versions-btn'),
  pineVersionsModal: document.getElementById('cp-pine-versions-modal'),
  pineVersionsClose: document.getElementById('cp-pine-versions-close'),
  pineVersionsList: document.getElementById('cp-pine-versions-list'),
  resetTplBtn: document.getElementById('cp-reset-tpl-btn'),
  addTplBtn: document.getElementById('cp-add-tpl-btn'),
  tplTabs: document.getElementById('cp-tpl-tabs'),
  tplSearchInput: document.getElementById('cp-tpl-search-input'),
  tplSearchClear: document.getElementById('cp-tpl-search-clear'),
  tplEditor: document.getElementById('cp-tpl-editor'),
  tplNameInput: document.getElementById('cp-tpl-name-input'),
  tplCategorySelect: document.getElementById('cp-tpl-category-select'),
  tplBodyInput: document.getElementById('cp-tpl-body-input'),
  tplOpts: document.getElementById('cp-tpl-opts'),
  tplOptClear: document.getElementById('cp-tpl-opt-clear'),
  tplOptCapture: document.getElementById('cp-tpl-opt-capture'),
  tplOptSave: document.getElementById('cp-tpl-opt-save'),
  tplCancelBtn: document.getElementById('cp-tpl-cancel-btn'),
  tplSaveBtn: document.getElementById('cp-tpl-save-btn'),
  tplList: document.getElementById('cp-tpl-list'),

  historyDrawer: document.getElementById('cp-history-drawer'),
  clearHistoryBtn: document.getElementById('cp-clear-history-btn'),
  closeHistoryBtn: document.getElementById('cp-close-history-btn'),
  historySymChips: document.getElementById('cp-history-sym-chips'),
  historySearchInput: document.getElementById('cp-history-search-input'),
  historySearchClear: document.getElementById('cp-history-search-clear'),
  historyList: document.getElementById('cp-history-list'),
};

// ── 1. 亮色／暗色主題切換 ────────────────────────────────────
function applyThemeToDom(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const isLight = theme === 'light';
  el.iconSun.hidden = isLight;
  el.iconMoon.hidden = !isLight;
  el.themeToggleBtn.title = isLight ? '切換為暗色主題' : '切換為亮色主題';
  // 依亮／暗色調整主色柔化底色與邊框透明度
  applyAccentColorToDom(draftPersonal?.accentColor || obDraft?.accentColor || prefs.accentColor);
}

async function handleToggleTheme() {
  const current = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  const next = await setTheme(current === 'dark' ? 'light' : 'dark');
  applyThemeToDom(next);
}

// ── 1a. 極簡模式切換（小螢幕專注閱讀） ────────────────────────
function applyMinimalModeToDom(enabled) {
  const on = Boolean(enabled);
  document.documentElement.setAttribute('data-minimal', on ? 'true' : 'false');
  if (el.minimalToggleBtn) {
    el.minimalToggleBtn.classList.toggle('active', on);
    el.minimalToggleBtn.setAttribute('aria-pressed', String(on));
    el.minimalToggleBtn.title = on ? '退出極簡模式（還原完整介面）' : '切換為極簡模式（適合小螢幕）';
  }
  if (el.chartStatusWrap && el.saveLocalBtn && el.chartbar) {
    if (on) {
      el.saveLocalBtn.insertAdjacentElement('afterend', el.chartStatusWrap);
    } else {
      el.chartbar.prepend(el.chartStatusWrap);
    }
  }
  updatePromptPlaceholder();
  autoResizePrompt();
}

async function handleToggleMinimalMode() {
  const next = !prefs.minimalMode;
  prefs = await savePreferences({ minimalMode: next });
  applyMinimalModeToDom(prefs.minimalMode);
}

// ── 1b. 字體大小、主色、使用者稱呼與頭像套用 ───────────────────
function applyFontSizesToDom(chatSize = prefs.chatFontSize, uiSize = prefs.uiFontSize) {
  const cNum = Number(chatSize);
  const uNum = Number(uiSize);
  const clampedChat = Number.isFinite(cNum) ? Math.min(22, Math.max(11, Math.round(cNum))) : 13;
  const clampedUi = Number.isFinite(uNum) ? Math.min(18, Math.max(10, Math.round(uNum))) : 12;
  document.documentElement.style.setProperty('--cp-chat-font-size', `${clampedChat}px`);
  document.documentElement.style.setProperty('--cp-ui-font-size', `${clampedUi}px`);
}

function applyAccentColorToDom(hex = prefs.accentColor) {
  const clean = /^#[0-9a-f]{6}$/i.test(String(hex || '').trim())
    ? String(hex).trim().toLowerCase()
    : '#2962ff';
  const r = parseInt(clean.slice(1, 3), 16);
  const g = parseInt(clean.slice(3, 5), 16);
  const b = parseInt(clean.slice(5, 7), 16);
  const darken = (v) => Math.max(0, Math.round(v * 0.85));
  const hoverHex = `#${[darken(r), darken(g), darken(b)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  const contrast = luminance > 0.68 ? '#0f172a' : '#ffffff';

  const root = document.documentElement.style;
  root.setProperty('--cp-primary', clean);
  root.setProperty('--cp-primary-hover', hoverHex);
  root.setProperty('--cp-primary-soft', `rgba(${r}, ${g}, ${b}, ${isDark ? 0.16 : 0.1})`);
  root.setProperty('--cp-primary-border', `rgba(${r}, ${g}, ${b}, ${isDark ? 0.42 : 0.34})`);
  root.setProperty('--cp-primary-contrast', contrast);
}

function getUserDisplayName(name = prefs.userName) {
  const t = typeof name === 'string' ? name.trim() : '';
  return t || '您';
}

function getUserInitial(name = prefs.userName) {
  const t = typeof name === 'string' ? name.trim() : '';
  if (!t) return '我';
  return Array.from(t)[0].toUpperCase();
}

function safeAvatarColor(color) {
  return /^#[0-9a-f]{6}$/i.test(String(color || '')) ? color : '#2962ff';
}

function renderAvatarIntoElement(node, avatar = prefs.userAvatar, userName = prefs.userName) {
  if (!node) return;
  const av = avatar || { type: 'initial', value: '', color: '#2962ff' };
  const bg = safeAvatarColor(av.color);
  node.classList.remove('emoji');
  node.innerHTML = '';

  if (av.type === 'image' && typeof av.value === 'string' && (av.value.startsWith('data:image/') || av.value.startsWith('icons/'))) {
    node.style.background = 'transparent';
    const img = document.createElement('img');
    img.src = av.value;
    img.alt = getUserDisplayName(userName);
    node.appendChild(img);
    return;
  }

  node.style.background = bg;
  if (av.type === 'emoji' && av.value) {
    node.classList.add('emoji');
    node.textContent = av.value;
  } else {
    node.textContent = getUserInitial(userName);
  }
}

function buildUserAvatarHtml(avatar = prefs.userAvatar, userName = prefs.userName) {
  const av = avatar || { type: 'initial', value: '', color: '#2962ff' };
  const bg = safeAvatarColor(av.color);
  if (av.type === 'image' && typeof av.value === 'string' && (av.value.startsWith('data:image/') || av.value.startsWith('icons/'))) {
    return `<span class="cp-msg-avatar user" style="background:transparent"><img src="${av.value}" alt="${escapeHtml(getUserDisplayName(userName))}" /></span>`;
  }
  if (av.type === 'emoji' && av.value) {
    return `<span class="cp-msg-avatar user emoji" style="background:${bg}">${escapeHtml(av.value)}</span>`;
  }
  return `<span class="cp-msg-avatar user" style="background:${bg}">${escapeHtml(getUserInitial(userName))}</span>`;
}

function cropAvatarImageToDataUrl(dataUrl, size = 128) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const side = Math.min(img.width, img.height);
      const sx = Math.floor((img.width - side) / 2);
      const sy = Math.floor((img.height - side) / 2);
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      canvas.getContext('2d').drawImage(img, sx, sy, side, side, 0, 0, size, size);
      resolve(canvas.toDataURL('image/jpeg', 0.86));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

function applyProfileToUi() {
  renderAvatarIntoElement(el.headerAvatar, prefs.userAvatar, prefs.userName);
  const displayName = getUserDisplayName(prefs.userName);
  el.profileBtn.title = `${displayName} — 外觀與個人設定（字體、稱呼、頭像）`;
  renderWelcomeAndMode();
  if (uiMessages.length > 0) {
    renderMessages();
  }
}

// ── 2. 圖表連線與指令橋接 ────────────────────────────────────
/** tabId：指定圖表分頁（自動調參用）；不給就用目前的 TradingView 分頁 */
async function execOnChart(tool, params = {}, { tabId } = {}) {
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'PANEL_EXEC',
      tool,
      params,
      ...(tabId != null && { tabId }),
    });
    if (!res || res.ok === false) {
      return {
        status: 'error',
        ...(res?.tabGone && { tabGone: true }),
        result: {
          error: res?.result?.error || res?.error || '無法連線至 TradingView 圖表。',
        },
      };
    }
    // image：截圖等附帶影像要一起帶回，executor 才放得進 execOut.image
    return { status: res.status || 'ok', result: res.result, ...(res.image ? { image: res.image } : {}), ...(res.tabId != null && { tabId: res.tabId }) };
  } catch (err) {
    return { status: 'error', result: { error: err?.message || String(err) } };
  }
}

// D3：上一次看到的商品；換了商品就重置該商品的「自動載入一次」防護，A→B→A 回到 A 時才會再載入
let lastSeenChartSymbol = '';

async function refreshChartContext() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'PANEL_CONTEXT' });
    if (res?.ok && res.result?.symbol) {
      chartState.connected = true;
      chartState.symbol = res.result.symbol;
      chartState.interval = res.result.interval || '';
      const all = await execOnChart('get_all_charts', {});
      if (all.status === 'ok' && Array.isArray(all.result?.charts)) {
        chartState.charts = all.result.charts;
        chartState.activeIndex = all.result.activeIndex ?? 0;
      }
    } else {
      chartState.connected = false;
      chartState.symbol = '';
      chartState.interval = '';
      chartState.charts = [];
    }
  } catch (_) {
    chartState.connected = false;
  }
  if (isSymbolChange(lastSeenChartSymbol, chartState.symbol)) {
    autoLoadGuard.resetSymbol(chartState.symbol);
  }
  if (chartState.symbol) lastSeenChartSymbol = chartState.symbol;
  renderChartBar();
  void maybeAutoLoadLocalDrawings();
}

// ── 自動載入本機繪圖：切換商品或 TradingView 重新整理後，若本機有存檔就直接畫回圖表 ──
// 以「頁面工作階段 ID + 商品」為單位只自動載入一次（使用者按「清除 AI 繪圖」後不會又被自動畫回來）；
// 但偵測到商品切換時會重置新商品的防護（見 refreshChartContext），所以切走再切回來會再載入。
// 圖上已有 AI 繪圖（get_ai_drawings 已剔除不在圖上的幽靈項目）時不載入，因此不會重複繪製。
const autoLoadGuard = createAutoLoadGuard();
let autoLoadInFlight = false;

async function maybeAutoLoadLocalDrawings() {
  if (autoLoadInFlight || drawBusy || isGenerating) return;
  if (!chartState.connected || !chartState.symbol) return;
  autoLoadInFlight = true;
  try {
    const saved = await getLocalDrawingsForSymbol(chartState.symbol);
    if (!saved?.specs?.length) return;

    const cur = await execOnChart('get_ai_drawings', {});
    if (cur.status !== 'ok') return;
    const key = makeAutoLoadKey(cur.result?.bridgeSession, cur.result?.symbol || chartState.symbol);
    if (autoLoadGuard.has(key)) return;
    autoLoadGuard.add(key);

    // 圖上已經有本擴充功能的 AI 繪圖（例如剛請 AI 畫好）就不覆蓋
    if ((cur.result?.count || 0) > 0) return;

    const res = await execOnChart('restore_ai_drawings', { specs: saved.specs, replaceExisting: false });
    if (res.status === 'ok' && (res.result?.restoredCount || 0) > 0) {
      showDrawToast(
        `✓ 已自動載入本機存檔：${res.result.restoredCount} 個 AI 繪圖（${shortSymbol(chartState.symbol)}）`,
        res.result.errors?.length ? 'warn' : 'ok'
      );
    }
  } catch (_) {
    // 自動載入失敗不打擾使用者，仍可手動按「載入本機」
  } finally {
    autoLoadInFlight = false;
  }
}

function renderChartBar() {
  if (chartState.connected && chartState.symbol) {
    el.chartDot.className = 'cp-chart-dot connected';
    const shortSym = chartState.symbol.includes(':')
      ? chartState.symbol.split(':').pop()
      : chartState.symbol;
    el.chartLabel.textContent = `${shortSym}${chartState.interval ? ` · ${chartState.interval}` : ''}`;
    el.chartLabel.title = chartState.symbol;
    el.reconnectBtn.hidden = true;
    el.chartCaret.hidden = chartState.charts.length <= 1;
  } else {
    el.chartDot.className = 'cp-chart-dot disconnected';
    el.chartLabel.textContent = '未偵測到圖表';
    el.chartCaret.hidden = true;
    el.reconnectBtn.hidden = false;
  }
  void refreshDrawBarState();
}

// ── 2b. AI 繪圖工具列（存到 TV 雲端／存到本機／載入本機／清除 AI 繪圖）──
const DRAWING_TOOL_NAMES = new Set([
  'draw_batch', 'draw_hline', 'create_shape', 'create_multipoint_shape',
  'draw_fib', 'draw_position', 'clear_ai_drawings', 'remove_drawing', 'remove_all_drawings',
]);
let drawToastTimer = null;
let drawBusy = false;

function shortSymbol(sym) {
  if (!sym) return '目前商品';
  return sym.includes(':') ? sym.split(':').pop() : sym;
}

function showDrawToast(msg, type = 'ok') {
  if (!el.drawToast) return;
  el.drawToast.textContent = msg;
  el.drawToast.className = `cp-draw-toast${type === 'ok' ? '' : ` ${type}`}`;
  el.drawToast.hidden = false;
  clearTimeout(drawToastTimer);
  drawToastTimer = setTimeout(() => {
    el.drawToast.hidden = true;
  }, type === 'err' ? 7000 : 4500);
}

async function refreshDrawBarState() {
  if (!el.drawbar) return;
  const connected = !!(chartState.connected && chartState.symbol);
  [el.saveTvBtn, el.saveLocalBtn, el.clearAiBtn].forEach((b) => {
    if (b) b.disabled = !connected || drawBusy;
  });
  try {
    const saved = connected ? await getLocalDrawingsForSymbol(chartState.symbol) : null;
    const n = saved?.specs?.length || 0;
    el.loadLocalBtn.hidden = n === 0;
    el.loadLocalBtn.disabled = drawBusy;
    el.loadLocalText.textContent = n > 0 ? `載入本機 (${n})` : '載入本機';
  } catch (_) {
    el.loadLocalBtn.hidden = true;
  }
}

async function runDrawAction(btn, fn) {
  if (drawBusy) return;
  if (!chartState.connected) await refreshChartContext();
  if (!chartState.connected) {
    showDrawToast('尚未偵測到 TradingView 圖表，請先開啟圖表分頁後再試一次。', 'err');
    return;
  }
  drawBusy = true;
  btn?.classList.add('busy');
  await refreshDrawBarState();
  try {
    await fn();
  } catch (err) {
    showDrawToast(`操作失敗：${err?.message || String(err)}`, 'err');
  } finally {
    drawBusy = false;
    btn?.classList.remove('busy');
    await refreshDrawBarState();
  }
}

async function handleSaveToTvCloud() {
  await runDrawAction(el.saveTvBtn, async () => {
    const res = await execOnChart('save_ai_drawings_to_tv_cloud', {});
    if (res.status !== 'ok') {
      showDrawToast(res.result?.error || '儲存至 TradingView 雲端失敗。', 'err');
      return;
    }
    const r = res.result || {};
    const errs = Array.isArray(r.errors) ? r.errors : [];
    if (errs.length > 0) {
      const first = errs[0];
      const firstMsg = typeof first === 'string' ? first : `${first?.shape ? `${first.shape}：` : ''}${first?.error || ''}`;
      const savedPart = r.savedCount > 0 ? `已存 ${r.savedCount} 個；` : '';
      showDrawToast(`${savedPart}${errs.length} 個圖形未能存入雲端（仍保留為暫存）。${firstMsg}`, 'warn');
    } else if (r.savedCount > 0) {
      showDrawToast(`✓ ${r.note || `已儲存 ${r.savedCount} 個繪圖至 TradingView`}`, r.cloudSaved ? 'ok' : 'warn');
    } else {
      showDrawToast(r.error || '目前圖表上沒有可儲存的 AI 繪圖。', 'warn');
    }
  });
}

async function handleSaveToLocal() {
  await runDrawAction(el.saveLocalBtn, async () => {
    const res = await execOnChart('get_ai_drawings', {});
    if (res.status !== 'ok') {
      showDrawToast(res.result?.error || '讀取 AI 繪圖失敗。', 'err');
      return;
    }
    const specs = res.result?.specs || [];
    if (!specs.length) {
      showDrawToast('目前圖表上沒有由本擴充功能畫出的圖形可儲存。', 'warn');
      return;
    }
    const sym = res.result.symbol || chartState.symbol;
    await saveLocalDrawingsForSymbol(sym, specs);
    showDrawToast(`✓ 已將 ${specs.length} 個 AI 繪圖儲存在本機擴充功能（${shortSymbol(sym)}）`, 'ok');
  });
}

/**
 * D2：AI 回合結束後自動把圖上目前的 AI 繪圖存到本機（cp_local_drawings），切換商品再回來才有東西可還原。
 * 條件見 planTurnSave：本輪有成功執行繪圖工具（或 clear_ai_drawings 清到零張），且商品與回合開始時相同。
 * 每個符合條件的回合只寫一次；失敗只吞掉（仍可手動按「儲存本機」）。
 */
async function autoSaveAiDrawingsAfterTurn(tools, startSymbol, { preCleared = false } = {}) {
  try {
    const ran = (Array.isArray(tools) ? tools : []).filter((t) => t && t.status === 'ok');
    // 先用工具清單快速排除（多數回合沒畫圖，不必再問圖表）；範本先清舊圖（preCleared）也要存
    if (!preCleared && !turnTouchedDrawings(ran)) return;
    if (!chartState.connected || !startSymbol) return;
    const res = await execOnChart('get_ai_drawings', {});
    if (res.status !== 'ok') return;
    const endSymbol = res.result?.symbol || '';
    const specs = Array.isArray(res.result?.specs) ? res.result.specs : [];
    const plan = planTurnSave({ startSymbol, endSymbol, tools: ran, specsCount: specs.length, preCleared });
    if (!plan.save) return;
    // X1：本輪有清除工具 → 以目前圖上為準（取代）；否則與已存的合併去重，避免存檔被縮小
    // P8：remove_drawing（D1）或範本先清舊圖（D2）也改用取代，被刪／被清的圖不會從已存清單復活
    const cleared = shouldReplaceSaved(ran, { preCleared });
    let saved = null;
    if (!cleared) saved = await getLocalDrawingsForSymbol(endSymbol).catch(() => null);
    const toSave = mergeSavedSpecs({ saved: saved?.specs, current: specs, cleared });
    await saveLocalDrawingsForSymbol(endSymbol, toSave);
    showDrawToast(
      toSave.length
        ? `✓ 已自動保留 ${toSave.length} 個 AI 繪圖（${shortSymbol(endSymbol)}），切換商品再回來會自動還原`
        : `已清空 ${shortSymbol(endSymbol)} 的本機 AI 繪圖存檔`,
      'ok'
    );
    void refreshDrawBarState();
  } catch (_) {
    // 自動保留失敗不打擾使用者
  }
}

// ── D4：匯出分析（JSON + 截圖 .jpg + 每個 Pine 區塊一個 .pine）──────────
let exportBusy = false;

function downloadBlobFile(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function exportAnalysisForMessage(msg, btn) {
  if (exportBusy) return;
  const text = (msg?.text || '').trim();
  if (!text) return;
  exportBusy = true;
  if (btn) btn.disabled = true;
  try {
    await refreshChartContext();
    const sym = msg.symbol || chartState.symbol || sessionLastSymbol || '';
    const interval = msg.interval || (sameSymbol(sym, chartState.symbol) ? chartState.interval : '') || '';

    // 截圖：與 📷 按鈕同一條路徑（CAPTURE_CHART）。圖表現在顯示的不是這則分析的商品時不截（避免附上錯誤的圖）
    let screenshot = null;
    let screenshotNote = '';
    if (!chartState.connected) {
      screenshotNote = '未偵測到 TradingView 圖表，未附截圖';
    } else if (sym && chartState.symbol && !sameSymbol(sym, chartState.symbol)) {
      screenshotNote = `圖表目前顯示 ${shortSymbol(chartState.symbol)}，與此分析的 ${shortSymbol(sym)} 不同，未附截圖`;
    } else {
      try {
        const res = await chrome.runtime.sendMessage({ type: 'CAPTURE_CHART' });
        if (res?.ok && res.dataUrl) screenshot = res.dataUrl;
        else screenshotNote = res?.error || '擷取圖表畫面失敗';
      } catch (err) {
        screenshotNote = `擷取圖表畫面失敗：${err?.message || String(err)}`;
      }
    }

    let drawings = null;
    try {
      drawings = sym ? await getLocalDrawingsForSymbol(sym) : null;
    } catch (_) {}

    const created = msg.startedAt || Date.now();
    const data = buildAnalysisExport({
      symbol: sym,
      interval,
      text: msg.text || '',
      drawings,
      screenshot,
      screenshotNote,
      now: created,
      exportedAt: Date.now(),
    });
    const names = buildExportFilenames({ symbol: sym, date: created, pineCount: data.pineBlocks.length });

    const files = [{ name: names.json, blob: new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }) }];
    const img = screenshot ? dataUrlToBytes(screenshot) : null;
    if (img) files.push({ name: names.jpg, blob: new Blob([img.bytes], { type: img.mime || 'image/jpeg' }) });
    data.pineBlocks.forEach((code, i) => {
      files.push({ name: names.pine[i], blob: new Blob([code], { type: 'text/plain;charset=utf-8' }) });
    });
    for (let i = 0; i < files.length; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 250)); // 連續下載間隔一下，避免瀏覽器擋掉
      downloadBlobFile(files[i].blob, files[i].name);
    }
    const parts = [`${files.length} 個檔案`];
    if (data.pineBlocks.length) parts.push(`${data.pineBlocks.length} 個 Pine`);
    parts.push(`${data.drawings.count} 個繪圖規格`);
    showDrawToast(
      `✓ 已匯出分析：${parts.join('、')}${screenshot ? '' : `（${screenshotNote || '未附截圖'}）`}`,
      screenshot ? 'ok' : 'warn'
    );
  } catch (err) {
    showDrawToast(`匯出分析失敗：${err?.message || String(err)}`, 'err');
  } finally {
    exportBusy = false;
    if (btn) btn.disabled = false;
  }
}

async function handleLoadFromLocal() {
  await runDrawAction(el.loadLocalBtn, async () => {
    const saved = await getLocalDrawingsForSymbol(chartState.symbol);
    if (!saved?.specs?.length) {
      showDrawToast(`本機沒有 ${shortSymbol(chartState.symbol)} 的已存 AI 繪圖。`, 'warn');
      return;
    }
    const res = await execOnChart('restore_ai_drawings', { specs: saved.specs, replaceExisting: true });
    if (res.status !== 'ok') {
      showDrawToast(res.result?.error || '還原本機繪圖失敗。', 'err');
      return;
    }
    const r = res.result || {};
    const failed = r.errors?.length || 0;
    showDrawToast(
      `✓ 已從本機還原 ${r.restoredCount || 0} 個 AI 繪圖至圖表${failed ? `（${failed} 個失敗）` : ''}`,
      failed ? 'warn' : 'ok'
    );
  });
}

async function handleClearAiDrawings() {
  await runDrawAction(el.clearAiBtn, async () => {
    const res = await execOnChart('clear_ai_drawings', {});
    if (res.status !== 'ok') {
      showDrawToast(res.result?.error || '清除 AI 繪圖失敗。', 'err');
      return;
    }
    const n = res.result?.removedDrawings || 0;
    // X2：手動清除也刪除目前商品的本機存檔，否則切換商品再回來又會被自動還原
    const sym = res.result?.symbol || chartState.symbol;
    let saveRemoved = false;
    if (sym) {
      try {
        const had = await getLocalDrawingsForSymbol(sym);
        await deleteLocalDrawingsForSymbol(sym);
        saveRemoved = Boolean(had?.specs?.length);
      } catch (_) {
        // 刪除存檔失敗不影響清除結果
      }
    }
    if (n > 0) {
      showDrawToast(
        `✓ 已清除 ${n} 個 AI 繪圖${saveRemoved ? '，並同步刪除本機存檔（切換商品再回來不會還原）' : ''}（保留您原本在 TradingView 的所有繪圖）`,
        'ok'
      );
    } else if (saveRemoved) {
      showDrawToast('目前圖表上沒有暫存繪圖；已刪除本機存檔（切換商品再回來不會還原）。', 'ok');
    } else {
      showDrawToast('目前圖表上沒有本擴充功能畫出的暫存繪圖。', 'warn');
    }
  });
}

// ── 3. API 設定彈窗邏輯（支援預設集與完全自訂 API 地址/Key）───
function updateHeaderApiStatus() {
  const ep = getActiveEndpoint(apiConfig);
  const configured = isEndpointConfigured(ep);
  el.apiPillBtn.classList.toggle('unconfigured', !configured);
  el.apiPillText.textContent = configured ? (ep.protocol === 'cli' ? cliPillText(ep) : ep.model) : '未設定 API';
  el.setupCallout.hidden = configured;
}

// 訂閱制（本機 CLI）：header 小標籤「廠商 · 模型」、OpenAI 條款風險提示、helper 安裝指令
function cliPillText(ep) {
  const label = CLI_VENDORS[ep.cliVendor]?.label || 'CLI';
  return ep.model ? `${label} · ${ep.model}` : label;
}

const EFFORT_LABELS = {
  none: '無（不思考）',
  low: '低（最快、最省）',
  medium: '中',
  high: '高（建議）',
  xhigh: '很高',
  max: '最高（最慢、最貴）',
};
const EFFORT_SHORT = { none: '無', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' };
const CLI_CUSTOM_MODEL = '__custom__';

// 設定視窗的暫存狀態（只存在記憶體）：最近選的 API 供應商、目前畫面上顯示的 CLI 廠商、各廠商 helper 狀態
let draftLastApiProvider = 'custom';
let renderedCliVendor = 'claude';
const cliStatusByVendor = {};
// 各廠商的「版本／更新」狀態（只存在記憶體）：{ outdated, version, minVersion, command, busy, log, note, proxyNote }
const cliUpdateByVendor = {};
let cliUpdateAbort = null;

/** 強度下拉選單：訂閱模式＝該廠商的有效清單；API 模式＝全域清單（REASONING_EFFORT_LEVELS 不變） */
function fillEffortOptions(vendorId, selected) {
  const levels = vendorId ? CLI_VENDORS[resolveCliVendorId(vendorId)].efforts : REASONING_EFFORT_LEVELS;
  const fallback = vendorId ? clampCliEffort(vendorId, selected) : (levels.includes(selected) ? selected : 'high');
  el.effortSelect.innerHTML = '';
  for (const lv of levels) {
    const o = document.createElement('option');
    o.value = lv;
    o.textContent = EFFORT_LABELS[lv] || lv;
    el.effortSelect.appendChild(o);
  }
  el.effortSelect.value = fallback;
}

/** helper 狀態標籤：未檢查 / 檢查中 / ✓ / ✗（只存在記憶體，每次開設定視窗重置） */
function renderCliStatus(vendorId) {
  const st = cliStatusByVendor[vendorId] || { state: 'unknown', text: '未檢查', title: '' };
  el.cliStatus.dataset.state = st.state;
  el.cliStatus.textContent = st.text;
  el.cliStatus.title = st.title || '';
}

function setCliStatus(vendorId, state, text, title = '') {
  cliStatusByVendor[vendorId] = { state, text, title };
  if (renderedCliVendor === vendorId) renderCliStatus(vendorId);
}

/** CLI 版本／更新區塊：版本過舊時顯示需要的版本、手動指令與「一鍵更新」 */
function renderCliUpdate(vendorId) {
  const u = cliUpdateByVendor[vendorId] || {};
  const label = CLI_VENDORS[vendorId]?.label || 'CLI';
  el.cliVersion.hidden = !u.version;
  el.cliVersion.textContent = u.version ? `已安裝 ${label} 版本：${u.version}` : '';
  el.cliUpdate.hidden = !(u.outdated || u.busy || u.note);
  el.cliUpdateText.classList.toggle('cp-warn', !!u.outdated);
  el.cliUpdateText.textContent = u.busy
    ? u.note || '更新中…（可能需要一兩分鐘）'
    : u.note ||
      (u.outdated ? `${label} 版本過舊（${u.version || '未知'}），此模型需要 ${u.minVersion || '較新版本'} 或更新版本。` : '');
  el.cliUpdateCmd.value = u.command || '';
  el.cliUpdateCopy.disabled = !u.command;
  el.cliUpdateBtn.hidden = !(u.outdated || u.busy);
  el.cliUpdateBtn.disabled = !!u.busy;
  el.cliUpdateCheck.disabled = !!u.busy;
  el.cliUpdateLog.hidden = !u.log;
  el.cliUpdateLog.textContent = u.log || '';
  el.cliProxyNote.hidden = !u.proxyNote;
  el.cliProxyNote.textContent = u.proxyNote || '';
}
function patchCliUpdate(vendorId, patch) {
  cliUpdateByVendor[vendorId] = { ...(cliUpdateByVendor[vendorId] || {}), ...patch };
  if (renderedCliVendor === vendorId) renderCliUpdate(vendorId);
}
/** helper 回報 proxyBypassed（被略過的本機代理 host:port；未略過則為空）→ 側欄提示文字 */
function cliProxyNoteText(host) {
  const h = typeof host === 'string' ? host.trim() : '';
  return h ? `偵測到本機代理 ${h}，已略過` : '';
}
/** helper 回報的版本結果（versionResult / testResult / CLI_OUTDATED 錯誤）→ 更新區塊狀態 */
function applyCliVersionInfo(vendorId, r) {
  if (!r) return;
  patchCliUpdate(vendorId, {
    outdated: !!r.outdated || r.code === 'CLI_OUTDATED',
    version: r.cliVersion || r.version || '',
    minVersion: r.minVersion || r.requiredVersion || '',
    command: r.updateCommand || '',
    note: '',
    proxyNote: cliProxyNoteText(r.proxyBypassed),
  });
}
// 目前 Claude CLI 登入的帳號：每次都請 helper 重讀（不快取）。舊的回覆（seq 已過期）一律丟掉。
let cliAccountSeq = 0;
async function loadCliAccount() {
  const seq = ++cliAccountSeq;
  el.cliAccount.dataset.state = 'loading';
  el.cliAccount.textContent = '目前帳號：讀取中…';
  el.cliAccountRefresh.disabled = true;
  let r;
  try {
    r = await getCliAccount();
  } catch (err) {
    r = { ok: false, reason: err?.message || String(err) };
  }
  if (seq !== cliAccountSeq) return;
  el.cliAccountRefresh.disabled = false;
  if (r.ok && r.email) {
    el.cliAccount.dataset.state = 'ok';
    el.cliAccount.textContent = `目前帳號：${r.email}${r.plan ? `（${r.plan}）` : ''}`;
  } else {
    el.cliAccount.dataset.state = 'err';
    el.cliAccount.textContent = `無法讀取帳號（${r.reason || r.error || '未知原因'}）`;
  }
}
async function handleCliVersionCheck() {
  syncCurrentProviderDraftFromInputs();
  const ep = getActiveEndpoint(draftApiConfig);
  if (ep.protocol !== 'cli') return;
  const vendorId = resolveCliVendorId(ep.cliVendor);
  patchCliUpdate(vendorId, { note: '檢查版本中…', busy: true, log: '' });
  let r;
  try {
    r = await checkCliVersion(ep);
  } catch (err) {
    r = { ok: false, code: err?.code || 'CLI_ERROR', error: err?.message || String(err) };
  }
  if (!r.ok) {
    patchCliUpdate(vendorId, { busy: false, outdated: false, note: `✗ ${cliErrorText(r.code, vendorId, ep.model, r.error)}` });
    return;
  }
  applyCliVersionInfo(vendorId, r);
  patchCliUpdate(vendorId, { busy: false, note: r.outdated ? '' : `✓ ${CLI_VENDORS[vendorId].label} 版本足夠。` });
}
async function handleCliUpdate() {
  syncCurrentProviderDraftFromInputs();
  const ep = getActiveEndpoint(draftApiConfig);
  if (ep.protocol !== 'cli') return;
  const vendorId = resolveCliVendorId(ep.cliVendor);
  const cur = cliUpdateByVendor[vendorId] || {};
  if (cur.busy) return;
  // 會在你的電腦上執行安裝／更新指令：先讓使用者確認
  const cmd = cur.command || '（由 helper 決定的固定更新指令）';
  if (!confirm(`即將在你的電腦上執行：\n${cmd}\n\n確定要更新 ${CLI_VENDORS[vendorId].label} 嗎？`)) return;
  cliUpdateAbort = new AbortController();
  const lines = [];
  patchCliUpdate(vendorId, { busy: true, note: '', log: '' });
  let r;
  try {
    r = await runCliUpdate({
      vendor: vendorId,
      signal: cliUpdateAbort.signal,
      onProgress: (line) => {
        lines.push(String(line).slice(0, 300));
        patchCliUpdate(vendorId, { log: lines.slice(-12).join('\n') });
      },
    });
  } catch (err) {
    r = { ok: false, code: err?.code || 'CLI_ERROR', error: err?.message || String(err), detail: '' };
  } finally {
    cliUpdateAbort = null;
  }
  if (r.ok) {
    patchCliUpdate(vendorId, {
      busy: false,
      outdated: false,
      version: r.newVersion || cur.version || '',
      note: r.unchanged
        ? `已是最新版（${r.newVersion || r.oldVersion || ''}），版本沒有變動。若仍提示過舊，請手動執行上方指令。`
        : `✓ 已更新：${r.oldVersion || '?'} → ${r.newVersion || '?'}。請按「檢查版本」或「測試連線」確認。`,
    });
  } else {
    patchCliUpdate(vendorId, {
      busy: false,
      note: `✗ ${cliErrorText(r.code, vendorId, ep.model, r.error)}${r.detail ? `（${String(r.detail).slice(0, 200)}）` : ''}。請改在終端機手動執行上方指令。`,
    });
  }
}

function cliInstallCommand() {
  const id = (typeof chrome !== 'undefined' && chrome.runtime?.id) || '';
  return `powershell -ExecutionPolicy Bypass -File "<ChartPilot 資料夾>\\helper\\install.ps1" -ExtensionId ${id}`;
}

/** 目前畫面上 CLI 模型欄位的值（空白＝該廠商預設） */
function readCliModelInput(vendorId) {
  const v = CLI_VENDORS[vendorId];
  if (el.cliModel.value === CLI_CUSTOM_MODEL) return el.cliModelCustom.value.trim() || v.defaultModel;
  return el.cliModel.value || v.defaultModel;
}

// ── 模型清單與自動選用最新（邏輯在 src/lib/model-catalog.js） ──
let catalogState = { entries: {}, tests: {}, notices: {} };
let modelSyncChain = Promise.resolve();
// 欄位上目前的模型：判斷手動改選是不是「較舊」時要知道前一個
let shownModel = '';
let obShownModel = '';

async function reloadCatalog() {
  catalogState = await readCatalog();
}

/** 只在沒有任何生成、設定草稿或引導精靈時才可以改已儲存的模型 */
function modelSyncIdle() {
  return !isGenerating && !pineLoopBusy && !pineLoop && !monitor?.getStatus().inFlight
    && el.settingsModal.hidden && el.obModal.hidden;
}

/** 背景更新使用中供應商的清單，需要時換到最新模型（不阻塞、不拋錯；一次只跑一個） */
function syncModels() {
  modelSyncChain = modelSyncChain.then(async () => {
    const { switched } = await runModelSync({
      loadConfig: getApiConfig,
      saveConfig: (cfg) => {
        apiConfig = cfg;
        updateHeaderApiStatus();
        return saveApiConfig(cfg);
      },
      isIdle: modelSyncIdle,
      onEntry: () => void reloadCatalog(),
    });
    await reloadCatalog();
    if (switched) showDrawToast(switchNoticeText(switched));
  }).catch((err) => console.warn('model sync failed', err));
}

function builtinModels(target) {
  return target.kind === 'cli'
    ? CLI_VENDORS[target.vendor].models
    : PROVIDER_PRESETS[target.providerId]?.suggestedModels || [];
}

/** 抓到的清單合併內建清單 */
function modelChoices(target, current, max) {
  const entry = entryFor(catalogState, target);
  return mergeModelList({ models: entry?.models || [], builtins: builtinModels(target), current, max });
}

function markModelChips(container, value) {
  container.querySelectorAll('.cp-model-chip').forEach((c) => {
    c.classList.toggle('active', c.textContent === value);
  });
}

function fillModelChips(container, ids, selected, onPick) {
  container.innerHTML = '';
  for (const m of ids) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `cp-model-chip${m === selected ? ' active' : ''}`;
    chip.textContent = m;
    chip.addEventListener('click', () => onPick(m));
    container.appendChild(chip);
  }
}

/** 手動選了同系列較舊的模型：關掉該供應商的自動選用，並說明 */
function noteManualModel(apiCfg, chosen, previous, noticeEl, checkboxEl) {
  const target = catalogTarget(apiCfg);
  if (!chosen || !isAutoLatest(apiCfg, target)) return;
  const entry = entryFor(catalogState, target);
  // CLI 實測失敗過的 ID 不算「更新的版本」
  const known = [...(entry?.models || []).map((m) => m.id), ...builtinModels(target), previous]
    .filter((id) => id && !(target.kind === 'cli' && catalogState.tests[`${target.vendor}:${id}`]?.ok === false));
  if (!upgradeCandidates(chosen, known).length) return;
  setAutoLatest(apiCfg, target, false);
  if (checkboxEl) checkboxEl.checked = false;
  noticeEl.textContent = `你選了較舊的模型 ${chosen}，已關閉這個供應商的「自動選用最新模型」。`;
  noticeEl.hidden = false;
}

/** 勾選框、狀態列、切換提示 */
function renderModelTools(target, current, ui) {
  ui.auto.checked = isAutoLatest(draftApiConfig, target);
  ui.status.textContent = catalogStatusText(entryFor(catalogState, target));
  const last = catalogState.notices[target.key];
  ui.notice.textContent = last && last.to === current ? switchNoticeText(last) : '';
  ui.notice.hidden = !ui.notice.textContent;
}

function cliModelUi() {
  return { auto: el.cliModelAuto, status: el.cliModelStatus, notice: el.cliModelNotice };
}

function apiModelUi() {
  return { auto: el.modelAuto, status: el.modelStatus, notice: el.modelNotice };
}

/** CLI 模型下拉：清單 + 「自訂…」。refresh＝清單更新後原地重畫，保留還沒打字的「自訂…」 */
function renderCliModelOptions(vendorId, model, { refresh = false } = {}) {
  const v = CLI_VENDORS[vendorId];
  const target = catalogTarget(draftApiConfig, 'cli');
  const entry = entryFor(catalogState, target);
  const unverified = new Set((entry?.models || [])
    .filter((m) => m.unverified && !catalogState.tests[`${vendorId}:${m.id}`]?.ok)
    .map((m) => m.id));
  const list = modelChoices(target, '', Infinity);
  const keepCustom = refresh && el.cliModel.value === CLI_CUSTOM_MODEL && !el.cliModelCustom.value.trim();
  el.cliModel.innerHTML = '';
  for (const m of list) {
    const o = document.createElement('option');
    o.value = m;
    o.textContent = `${m}${m === v.defaultModel ? '（預設）' : ''}${unverified.has(m) ? '（未驗證）' : ''}`;
    el.cliModel.appendChild(o);
  }
  const custom = document.createElement('option');
  custom.value = CLI_CUSTOM_MODEL;
  custom.textContent = '自訂…';
  el.cliModel.appendChild(custom);
  const isListed = !keepCustom && list.includes(model);
  el.cliModel.value = isListed ? model : CLI_CUSTOM_MODEL;
  el.cliModelCustom.value = isListed || keepCustom ? '' : model;
  el.cliModelCustom.hidden = isListed;
  shownModel = model;
  renderModelTools(target, model, cliModelUi());
}

function pickApiModel(model) {
  const previous = el.modelInput.value.trim();
  el.modelInput.value = model;
  updateResolvedUrlPreview();
  markModelChips(el.modelChips, model);
  syncCurrentProviderDraftFromInputs();
  noteManualModel(draftApiConfig, model, previous, el.modelNotice, el.modelAuto);
  shownModel = model;
}

/** API 模型快捷標籤 + 清單狀態 */
function renderApiModels(providerId) {
  const target = catalogTarget(draftApiConfig, providerId);
  const current = el.modelInput.value.trim();
  fillModelChips(el.modelChips, modelChoices(target, current, MAX_CHIPS), current, pickApiModel);
  shownModel = current;
  renderModelTools(target, current, apiModelUi());
}

/** 清單更新後重畫目前這一頁（保留欄位內容） */
function renderModelSection() {
  if (!draftApiConfig) return;
  syncCurrentProviderDraftFromInputs();
  const pid = draftApiConfig.activeProvider;
  if (PROVIDER_PRESETS[pid]?.protocol === 'cli') {
    renderCliModelOptions(renderedCliVendor, readCliModelInput(renderedCliVendor), { refresh: true });
  } else {
    renderApiModels(pid);
  }
}

/** 「更新模型清單」：用畫面上（可能尚未儲存）的網址與金鑰重抓 */
async function handleRefreshModels(button) {
  if (!draftApiConfig) return;
  syncCurrentProviderDraftFromInputs();
  const target = catalogTarget(draftApiConfig);
  button.disabled = true;
  button.textContent = '更新中…';
  try {
    await refreshCatalog(target, { force: true });
    await reloadCatalog();
  } catch (err) {
    console.warn('model list refresh failed', err);
  } finally {
    button.disabled = false;
    button.textContent = '更新模型清單';
  }
  if (!el.settingsModal.hidden) renderModelSection();
}

/** 手動打字改模型、勾選框、更新按鈕 */
function bindModelCatalogEvents() {
  el.modelRefresh.addEventListener('click', () => void handleRefreshModels(el.modelRefresh));
  el.cliModelRefresh.addEventListener('click', () => void handleRefreshModels(el.cliModelRefresh));
  for (const [box, notice] of [[el.modelAuto, el.modelNotice], [el.cliModelAuto, el.cliModelNotice]]) {
    box.addEventListener('change', () => {
      if (!draftApiConfig) return;
      syncCurrentProviderDraftFromInputs();
      setAutoLatest(draftApiConfig, catalogTarget(draftApiConfig), box.checked);
      notice.hidden = true;
    });
  }
  el.modelInput.addEventListener('change', () => {
    const previous = shownModel;
    syncCurrentProviderDraftFromInputs();
    shownModel = el.modelInput.value.trim();
    markModelChips(el.modelChips, shownModel);
    noteManualModel(draftApiConfig, shownModel, previous, el.modelNotice, el.modelAuto);
  });
  const onCliPick = () => {
    // 剛切到「自訂…」還沒打字：先不判斷
    if (el.cliModel.value === CLI_CUSTOM_MODEL && !el.cliModelCustom.value.trim()) return;
    const previous = shownModel;
    syncCurrentProviderDraftFromInputs();
    shownModel = readCliModelInput(renderedCliVendor);
    noteManualModel(draftApiConfig, shownModel, previous, el.cliModelNotice, el.cliModelAuto);
  };
  el.cliModel.addEventListener('change', onCliPick);
  el.cliModelCustom.addEventListener('change', onCliPick);
  el.obModelInput.addEventListener('change', () => {
    if (!obDraft) return;
    const previous = obShownModel;
    syncOnboardingApiDraft();
    obShownModel = el.obModelInput.value.trim();
    markModelChips(el.obModelChips, obShownModel);
    noteManualModel(obDraft.api, obShownModel, previous, el.obModelNotice, null);
  });
}

function syncCurrentProviderDraftFromInputs() {
  if (!draftApiConfig) return;
  const pid = draftApiConfig.activeProvider;
  if (PROVIDER_PRESETS[pid]?.protocol === 'cli') {
    // 每個廠商各自記住模型與強度；全域 reasoningEffort（API 模式用）不動
    const prev = draftApiConfig.profiles.cli || {};
    const rendered = resolveCliVendorId(renderedCliVendor);
    const models = { ...(prev.models || {}) };
    const efforts = { ...(prev.efforts || {}) };
    models[rendered] = readCliModelInput(rendered);
    efforts[rendered] = clampCliEffort(rendered, el.effortSelect.value);
    const vendor = resolveCliVendorId(el.cliVendor.value);
    draftApiConfig.profiles.cli = {
      protocol: 'cli',
      baseUrl: '',
      apiKey: '',
      cliVendor: vendor,
      models,
      efforts,
      model: cliModelOf({ models }, vendor),
      bypassLocalProxy: el.cliBypass.checked,
      ...(prev.autoLatest !== undefined && { autoLatest: prev.autoLatest }),
    };
  } else {
    const autoLatest = draftApiConfig.profiles[pid]?.autoLatest;
    draftApiConfig.profiles[pid] = {
      ...(autoLatest !== undefined && { autoLatest }),
      protocol: el.protocolSelect.value,
      baseUrl: el.baseUrlInput.value.trim(),
      apiKey: el.apiKeyInput.value.trim(),
      model: el.modelInput.value.trim(),
    };
    draftApiConfig.reasoningEffort = el.effortSelect.value || 'high';
  }
  draftApiConfig.temperature = parseFloat(el.tempSlider.value) || 0.2;
}

/** 切換連線方式：「API 金鑰」回到最近用的供應商；「訂閱登入」＝ activeProvider 'cli' */
function setMode(mode) {
  if (!draftApiConfig) return;
  syncCurrentProviderDraftFromInputs();
  renderSettingsModalProvider(mode === 'cli' ? 'cli' : draftLastApiProvider);
}

function renderCliPanel(prof) {
  const vendorId = resolveCliVendorId(prof.cliVendor);
  const v = CLI_VENDORS[vendorId];
  renderedCliVendor = vendorId;
  el.cliVendor.value = vendorId;

  // 模型：抓到的清單＋內建清單 + 「自訂…」
  renderCliModelOptions(vendorId, cliModelOf(prof, vendorId));

  fillEffortOptions(vendorId, cliEffortOf(prof, vendorId, draftApiConfig.reasoningEffort));

  el.cliWarning.textContent = (v.tosWarn ? '⚠ ' : 'ℹ ') + v.tos;
  el.cliWarning.classList.toggle('cp-warn', !!v.tosWarn);
  el.cliWarning.hidden = false;
  el.cliExtId.textContent = (typeof chrome !== 'undefined' && chrome.runtime?.id) || '';
  el.cliInstall.value = cliInstallCommand();
  el.cliLoginSteps.textContent = v.loginSteps;
  // 直連 Anthropic（略過本機代理）只對 Claude 有意義
  el.cliBypass.checked = prof.bypassLocalProxy !== false;
  el.cliBypass.closest('label').hidden = vendorId !== 'claude';
  renderCliStatus(vendorId);
  renderCliUpdate(vendorId);
  // 目前登入的帳號：只有 Claude 顯示；設定視窗開啟 / 切到訂閱登入 / 換成 Claude 時重讀一次
  el.cliAccountRow.hidden = vendorId !== 'claude';
  if (vendorId === 'claude') void loadCliAccount();
  else cliAccountSeq += 1; // 作廢還在路上的回覆
}

function renderSettingsModalProvider(providerId) {
  draftApiConfig.activeProvider = providerId;
  const preset = PROVIDER_PRESETS[providerId] || PROVIDER_PRESETS.custom;
  const prof = draftApiConfig.profiles[providerId] || {
    protocol: preset.protocol,
    baseUrl: preset.defaultBaseUrl,
    apiKey: '',
    model: preset.defaultModel,
  };
  const isCli = preset.protocol === 'cli';
  if (!isCli) draftLastApiProvider = providerId;

  el.modeToggle.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.classList.toggle('active', (btn.dataset.mode === 'cli') === isCli);
  });
  el.providerTabs.querySelectorAll('.cp-provider-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.provider === providerId);
  });

  // 訂閱登入模式：不顯示協議／網址／金鑰／API 供應商列／API 模型欄
  el.apiTabsGroup.hidden = isCli;
  el.protoGroup.hidden = isCli;
  el.urlGroup.hidden = isCli;
  el.keyGroup.hidden = isCli;
  el.modelGroup.hidden = isCli;
  el.cliGroup.hidden = !isCli;

  if (isCli) {
    renderCliPanel(prof);
    el.testResult.hidden = true;
    return;
  }

  fillEffortOptions(null, draftApiConfig.reasoningEffort);
  el.providerHint.textContent = preset.hint;
  el.protocolSelect.value = prof.protocol || preset.protocol;
  el.baseUrlInput.value = prof.baseUrl || preset.defaultBaseUrl;
  el.baseUrlInput.placeholder = preset.placeholderUrl;
  el.apiKeyInput.value = prof.apiKey || '';
  el.apiKeyInput.placeholder = preset.placeholderKey;
  el.modelInput.value = prof.model || preset.defaultModel;

  // 渲染推薦模型快捷標籤與清單狀態
  renderApiModels(providerId);

  el.testResult.hidden = true;
  updateResolvedUrlPreview();
}

function updateResolvedUrlPreview() {
  const url = resolveApiEndpointUrl(
    el.protocolSelect.value,
    el.baseUrlInput.value,
    el.modelInput.value,
    true
  );
  el.resolvedUrl.textContent = url ? `實際請求端點：${url}` : '請輸入有效的 API 地址';
}

function switchSettingsTab(tab = 'api') {
  activeSettingsTab = tab === 'personal' ? 'personal' : 'api';
  const isPersonal = activeSettingsTab === 'personal';
  el.stabApi.classList.toggle('active', !isPersonal);
  el.stabApi.setAttribute('aria-selected', String(!isPersonal));
  el.stabPersonal.classList.toggle('active', isPersonal);
  el.stabPersonal.setAttribute('aria-selected', String(isPersonal));
  el.settingsPaneApi.hidden = isPersonal;
  el.settingsPanePersonal.hidden = !isPersonal;
  el.testApiBtn.hidden = isPersonal;
}

function renderPersonalSettingsDraft() {
  if (!draftPersonal) return;
  const chatSz = draftPersonal.chatFontSize;
  const uiSz = draftPersonal.uiFontSize;
  const accent = safeAvatarColor(draftPersonal.accentColor);

  el.chatFontSlider.value = String(chatSz);
  el.chatFontVal.textContent = String(chatSz);
  el.uiFontSlider.value = String(uiSz);
  el.uiFontVal.textContent = String(uiSz);
  applyFontSizesToDom(chatSz, uiSz);
  applyAccentColorToDom(accent);

  el.chatFontPresets.querySelectorAll('.cp-font-preset-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.size) === chatSz);
  });
  el.uiFontPresets.querySelectorAll('.cp-font-preset-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.size) === uiSz);
  });

  el.accentCustom.value = accent;
  el.accentHexLabel.textContent = accent.toUpperCase();
  el.accentColors.querySelectorAll('.cp-color-swatch').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.accent?.toLowerCase() === accent.toLowerCase());
  });

  el.userNameInput.value = draftPersonal.userName || '';
  el.avatarPreviewName.textContent = getUserDisplayName(draftPersonal.userName);
  renderAvatarIntoElement(el.avatarPreview, draftPersonal.userAvatar, draftPersonal.userName);

  const curColor = safeAvatarColor(draftPersonal.userAvatar?.color);
  el.avatarColors.querySelectorAll('.cp-color-swatch').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.color?.toLowerCase() === curColor.toLowerCase());
  });
  if (el.avatarColorCustom) el.avatarColorCustom.value = curColor;
  if (el.avatarHexLabel) el.avatarHexLabel.textContent = curColor.toUpperCase();

  const av = draftPersonal.userAvatar || { type: 'initial', value: '' };
  el.avatarEmojis.querySelectorAll('.cp-emoji-btn').forEach((btn) => {
    const isMatch =
      (btn.dataset.avatarType === 'initial' && av.type === 'initial') ||
      (btn.dataset.avatarType === 'emoji' && av.type === 'emoji' && btn.dataset.emoji === av.value) ||
      (btn.dataset.avatarType === 'image' && av.type === 'image' && btn.dataset.avatarSrc === av.value);
    btn.classList.toggle('active', isMatch);
  });
}

// ── 應用程式更新檢查（來源：update-check.js 的 UPDATE_REPO） ─────────────
let updateInfo = null; // 最近一次成功的檢查結果
let updateChecking = false;

/** 依 updateInfo 更新齒輪小圓點與設定視窗內的提示；feedback 為手動檢查的回饋 {kind:'ok'|'error', text} */
function renderUpdateNotice(feedback = null) {
  const hasUpdate = !!(updateInfo && updateInfo.ok && updateInfo.hasUpdate);
  el.openSettingsBtn?.classList.toggle('has-update', hasUpdate);
  const box = el.updateNotice;
  if (!box) return;
  box.classList.remove('is-new', 'is-error');
  el.updateNoticeLink.hidden = true;
  el.updateNoticeHint.hidden = true;
  if (hasUpdate) {
    const href = String(updateInfo.downloadUrl || updateInfo.url || '');
    el.updateNoticeText.textContent = `有新版本 v${updateInfo.latest}`;
    box.classList.add('is-new');
    if (href.startsWith('https://github.com/')) {
      el.updateNoticeLink.href = href;
      el.updateNoticeLink.hidden = false;
    }
    el.updateNoticeHint.hidden = false;
    box.hidden = false;
  } else if (feedback) {
    el.updateNoticeText.textContent = feedback.text;
    if (feedback.kind === 'error') box.classList.add('is-error');
    box.hidden = false;
  } else {
    box.hidden = true;
  }
}

/** manual=true：按鈕觸發，略過 24 小時快取並顯示結果；manual=false：開啟側邊欄時自動檢查，失敗靜默 */
async function runUpdateCheck(manual) {
  if (updateChecking) return;
  const current = chrome.runtime.getManifest?.()?.version || '';
  if (!current) {
    if (manual) renderUpdateNotice({ kind: 'error', text: '檢查更新失敗：無法取得目前版本' });
    return;
  }
  updateChecking = true;
  if (manual && el.checkUpdateBtn) {
    el.checkUpdateBtn.disabled = true;
    el.checkUpdateBtn.textContent = '檢查中…';
  }
  try {
    const r = await getUpdateStatus({ currentVersion: current, storage: chrome.storage.local, force: manual });
    if (r.ok) {
      updateInfo = r;
      renderUpdateNotice(manual ? { kind: 'ok', text: `已是最新版（v${r.current}）` } : null);
    } else if (manual) {
      renderUpdateNotice({ kind: 'error', text: `檢查更新失敗：${r.error || '未知錯誤'}` });
    }
  } catch (err) {
    if (manual) renderUpdateNotice({ kind: 'error', text: '檢查更新失敗' });
  } finally {
    updateChecking = false;
    if (el.checkUpdateBtn) {
      el.checkUpdateBtn.disabled = false;
      el.checkUpdateBtn.textContent = '檢查更新';
    }
  }
}

function openSettingsModal(initialTab = 'api') {
  draftApiConfig = JSON.parse(JSON.stringify(apiConfig));
  draftPersonal = {
    chatFontSize: prefs.chatFontSize ?? 13,
    uiFontSize: prefs.uiFontSize ?? 12,
    accentColor: prefs.accentColor || '#2962ff',
    userName: prefs.userName || '',
    userAvatar: { ...(prefs.userAvatar || { type: 'initial', value: '', color: '#2962ff' }) },
  };
  el.prefConfirm.checked = prefs.confirmDestructive;
  el.prefVerifyPine.checked = prefs.autoVerifyPine;
  el.prefPineLoop.checked = prefs.pineLoopBack !== false;
  el.prefPineAutoSave.checked = prefs.pineAutoSave === true;
  el.tempSlider.value = String(draftApiConfig.temperature ?? 0.2);
  el.tempVal.textContent = Number(draftApiConfig.temperature ?? 0.2).toFixed(1);
  for (const k of Object.keys(cliStatusByVendor)) delete cliStatusByVendor[k];
  for (const k of Object.keys(cliUpdateByVendor)) delete cliUpdateByVendor[k];
  draftLastApiProvider = draftApiConfig.activeProvider !== 'cli' ? draftApiConfig.activeProvider : 'custom';
  el.apiKeyInput.type = 'password';
  el.toggleKeyVis.textContent = '顯示';
  renderSettingsModalProvider(draftApiConfig.activeProvider);
  renderPersonalSettingsDraft();
  switchSettingsTab(typeof initialTab === 'string' ? initialTab : 'api');
  renderUpdateNotice(); // 清掉上次的手動檢查回饋；有新版本時維持提示
  el.settingsModal.hidden = false;
}

function closeSettingsModal() {
  // 取消關閉時還原為已儲存的字體大小與主色
  applyFontSizesToDom(prefs.chatFontSize, prefs.uiFontSize);
  applyAccentColorToDom(prefs.accentColor);
  draftPersonal = null;
  // 更新進行中就關閉設定視窗：取消（helper 會停止更新行程）
  try { cliUpdateAbort?.abort(); } catch (_) {}
  el.settingsModal.hidden = true;
  syncModels(); // 存檔可能換了供應商；開著設定時延後的切換也在這裡套用
}

async function handleTestApi() {
  syncCurrentProviderDraftFromInputs();
  const ep = getActiveEndpoint(draftApiConfig);
  if (ep.protocol !== 'cli' && (!ep.baseUrl || !ep.model)) {
    el.testResult.hidden = false;
    el.testResult.className = 'cp-test-result err';
    el.testResult.textContent = '請先填寫 API 地址與模型名稱。';
    return;
  }

  const isCliTest = ep.protocol === 'cli';
  el.testApiBtn.disabled = true;
  el.testApiBtn.textContent = '連線測試中…';
  el.testResult.hidden = true;
  if (isCliTest) setCliStatus(ep.cliVendor, 'checking', '檢查中…');

  let res;
  try {
    res = await testEndpointConnection(ep);
  } catch (err) {
    res = { ok: false, code: err?.code || '', error: err?.message || String(err), detail: err?.detail || '' };
  } finally {
    // 無論成功、失敗或例外，按鈕一定恢復可按
    el.testApiBtn.disabled = false;
    el.testApiBtn.textContent = '⚡ 測試連線';
  }
  el.testResult.hidden = false;
  el.testResult.textContent = '';

  if (res.ok) {
    el.testResult.className = 'cp-test-result ok';
    if (isCliTest) {
      const label = CLI_VENDORS[ep.cliVendor]?.label || 'CLI';
      el.testResult.textContent = `✓ ${label} ${res.cliVersion || ''}（${res.latencyMs} ms）`;
      setCliStatus(ep.cliVendor, 'ok', `✓ 已連線${res.cliVersion ? ` ${res.cliVersion}` : ''}`);
      patchCliUpdate(resolveCliVendorId(ep.cliVendor), { version: res.cliVersion || '', outdated: false, note: '', proxyNote: cliProxyNoteText(res.proxyBypassed) });
    } else {
      el.testResult.textContent = `✓ 連線成功（耗時 ${res.latencyMs} ms）— 模型回應：「${res.reply}」`;
    }
  } else {
    el.testResult.className = 'cp-test-result err';
    const msg = isCliTest ? cliErrorText(res.code, ep.cliVendor, ep.model, res.error) : res.error;
    el.testResult.textContent = `✗ ${msg}`;
    if (isCliTest) {
      if (res.detail) {
        const small = document.createElement('small');
        small.className = 'cp-test-detail';
        small.textContent = String(res.detail).slice(0, 300);
        el.testResult.appendChild(small);
      }
      setCliStatus(ep.cliVendor, 'err', '✗ 未連線', msg);
      if (res.code === 'CLI_OUTDATED') applyCliVersionInfo(resolveCliVendorId(ep.cliVendor), { ...res, outdated: true });
    }
  }
}

async function handleSaveApi() {
  syncCurrentProviderDraftFromInputs();
  apiConfig = draftApiConfig;
  await saveApiConfig(apiConfig);
  prefs = await savePreferences({
    confirmDestructive: el.prefConfirm.checked,
    autoVerifyPine: el.prefVerifyPine.checked,
    pineLoopBack: el.prefPineLoop.checked,
    pineAutoSave: el.prefPineAutoSave.checked,
    chatFontSize: draftPersonal ? draftPersonal.chatFontSize : prefs.chatFontSize,
    uiFontSize: draftPersonal ? draftPersonal.uiFontSize : prefs.uiFontSize,
    accentColor: draftPersonal ? draftPersonal.accentColor : prefs.accentColor,
    userName: draftPersonal ? draftPersonal.userName : prefs.userName,
    userAvatar: draftPersonal ? draftPersonal.userAvatar : prefs.userAvatar,
  });
  applyFontSizesToDom(prefs.chatFontSize, prefs.uiFontSize);
  applyAccentColorToDom(prefs.accentColor);
  applyProfileToUi();
  updateHeaderApiStatus();
  applyPineLoopPref();
  draftPersonal = null;
  el.settingsModal.hidden = true;
  syncModels(); // 存檔可能換了供應商／金鑰／勾選
}

// ── 3b. 全新使用者 2 步驟引導精靈（先稱呼與字體 → 再設定 API）──
function renderOnboardingStep1() {
  if (!obDraft) return;
  el.obNameInput.value = obDraft.userName || '';
  el.obChatFontVal.textContent = String(obDraft.chatFontSize);
  el.obUiFontVal.textContent = String(obDraft.uiFontSize);
  applyFontSizesToDom(obDraft.chatFontSize, obDraft.uiFontSize);
  applyAccentColorToDom(obDraft.accentColor);

  el.obChatFontPresets.querySelectorAll('.cp-font-preset-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.size) === obDraft.chatFontSize);
  });
  el.obUiFontPresets.querySelectorAll('.cp-font-preset-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.size) === obDraft.uiFontSize);
  });
  el.obAccentColors.querySelectorAll('.cp-color-swatch').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.accent?.toLowerCase() === obDraft.accentColor.toLowerCase());
  });
  if (el.obAvatarEmojis) {
    const av = obDraft.userAvatar || { type: 'initial', value: '', color: '#2962ff' };
    el.obAvatarEmojis.querySelectorAll('.cp-emoji-btn').forEach((btn) => {
      const isInit = btn.dataset.avatarType === 'initial' && av.type === 'initial';
      const isEmo = btn.dataset.avatarType === 'emoji' && av.type === 'emoji' && btn.dataset.emoji === av.value;
      const isImg = btn.dataset.avatarType === 'image' && av.type === 'image' && btn.dataset.avatarSrc === av.value;
      btn.classList.toggle('active', isInit || isEmo || isImg);
    });
  }
}

function syncOnboardingApiDraft() {
  if (!obDraft) return;
  const pid = obDraft.api.activeProvider;
  obDraft.api.profiles[pid] = {
    protocol: el.obProtocolSelect.value,
    baseUrl: el.obBaseUrlInput.value.trim(),
    apiKey: el.obApiKeyInput.value.trim(),
    model: el.obModelInput.value.trim(),
    ...(obDraft.api.profiles[pid]?.autoLatest !== undefined && { autoLatest: obDraft.api.profiles[pid].autoLatest }),
  };
}

function renderOnboardingProvider(providerId) {
  if (!obDraft) return;
  obDraft.api.activeProvider = providerId;
  const preset = PROVIDER_PRESETS[providerId] || PROVIDER_PRESETS.custom;
  const prof = obDraft.api.profiles[providerId] || {
    protocol: preset.protocol,
    baseUrl: preset.defaultBaseUrl,
    apiKey: '',
    model: preset.defaultModel,
  };

  el.obProviderTabs.querySelectorAll('.cp-provider-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.provider === providerId);
  });
  el.obProviderHint.textContent = preset.hint;
  el.obProtocolSelect.value = prof.protocol || preset.protocol;
  el.obBaseUrlInput.value = prof.baseUrl || preset.defaultBaseUrl;
  el.obBaseUrlInput.placeholder = preset.placeholderUrl;
  el.obApiKeyInput.value = prof.apiKey || '';
  el.obApiKeyInput.placeholder = preset.placeholderKey;
  el.obModelInput.value = prof.model || preset.defaultModel;

  // 晶片用快取的模型清單（沒有就是內建清單）
  el.obModelNotice.hidden = true;
  obShownModel = el.obModelInput.value.trim();
  const target = catalogTarget(obDraft.api, providerId);
  fillModelChips(el.obModelChips, modelChoices(target, obShownModel, MAX_CHIPS), obShownModel, (m) => {
    const previous = el.obModelInput.value.trim();
    el.obModelInput.value = m;
    markModelChips(el.obModelChips, m);
    syncOnboardingApiDraft();
    noteManualModel(obDraft.api, m, previous, el.obModelNotice, null);
    obShownModel = m;
  });
  el.obTestResult.hidden = true;
}

function setOnboardingStep(step) {
  const isStep2 = step === 2;
  el.obStep1.hidden = isStep2;
  el.obStep2.hidden = !isStep2;
  el.obFooter1.hidden = isStep2;
  el.obFooter2.hidden = !isStep2;

  el.obPill1.classList.toggle('active', !isStep2);
  el.obPill1.classList.toggle('done', isStep2);
  el.obPill2.classList.toggle('active', isStep2);

  if (isStep2) {
    const nick = (obDraft?.userName || '').trim();
    el.obStep2Intro.textContent = nick
      ? `太好了，${nick}！最後一步：填入您的 AI API 金鑰即可開始秒讀 K 線與畫圖。所有金鑰僅儲存在您的瀏覽器本機。`
      : '最後一步！填入您的 AI API 金鑰即可開始秒讀 K 線與畫圖。所有金鑰僅儲存在您的瀏覽器本機。';
  }
}

function openOnboarding() {
  obDraft = {
    userName: prefs.userName || '',
    chatFontSize: prefs.chatFontSize ?? 13,
    uiFontSize: prefs.uiFontSize ?? 12,
    accentColor: prefs.accentColor || '#2962ff',
    userAvatar: { ...(prefs.userAvatar || { type: 'initial', value: '', color: '#2962ff' }) },
    avatarTouched: false,
    api: JSON.parse(JSON.stringify(apiConfig)),
  };
  el.obApiKeyInput.type = 'password';
  el.obToggleKeyVis.textContent = '顯示';
  renderOnboardingStep1();
  renderOnboardingProvider(obDraft.api.activeProvider);
  setOnboardingStep(1);
  el.obModal.hidden = false;
}

function resolveOnboardingIdentity(draft, isSkip = false) {
  const defaultLeekAvatar = { type: 'image', value: 'icons/leek.png', color: '#2962ff' };
  if (isSkip) {
    return { userName: '韭菜', userAvatar: defaultLeekAvatar };
  }

  const rawName = (el.obNameInput.value || '').trim().slice(0, 30);
  const hasName = rawName.length > 0;
  const touchedAvatar = Boolean(draft.avatarTouched);
  const av = draft.userAvatar || { type: 'initial', value: '', color: '#2962ff' };
  const isLeek = av.type === 'image' && av.value === 'icons/leek.png';

  // 1. 什麼都沒填也沒選頭像 → 韭菜 + leek.png
  if (!hasName && !touchedAvatar) {
    return { userName: '韭菜', userAvatar: defaultLeekAvatar };
  }
  // 2. 只設定稱呼 → 該稱呼 + 稱呼首字
  if (hasName && !touchedAvatar) {
    return { userName: rawName, userAvatar: { type: 'initial', value: '', color: av.color || '#2962ff' } };
  }
  // 3. 只設定頭像（選到 leek.png）→ 韭菜 + leek.png
  if (!hasName && touchedAvatar && isLeek) {
    return { userName: '韭菜', userAvatar: av };
  }
  // 4. 只設定頭像（leek.png 以外）→ 使用者 + 所選頭像
  if (!hasName && touchedAvatar) {
    return { userName: '使用者', userAvatar: av };
  }
  // 5. 稱呼與頭像皆有設定
  return { userName: rawName, userAvatar: av };
}

async function handleOnboardingNext() {
  if (!obDraft) return;
  const { userName, userAvatar } = resolveOnboardingIdentity(obDraft, false);
  obDraft.userName = userName;
  obDraft.userAvatar = userAvatar;
  prefs = await savePreferences({
    userName,
    chatFontSize: obDraft.chatFontSize,
    uiFontSize: obDraft.uiFontSize,
    accentColor: obDraft.accentColor,
    userAvatar,
  });
  applyFontSizesToDom(prefs.chatFontSize, prefs.uiFontSize);
  applyAccentColorToDom(prefs.accentColor);
  applyProfileToUi();
  setOnboardingStep(2);
}

async function handleOnboardingTestApi() {
  syncOnboardingApiDraft();
  const ep = getActiveEndpoint(obDraft.api);
  if (!ep.baseUrl || !ep.model) {
    el.obTestResult.hidden = false;
    el.obTestResult.className = 'cp-test-result err';
    el.obTestResult.textContent = '請先填寫 API 地址與模型名稱。';
    return;
  }
  el.obTestBtn.disabled = true;
  el.obTestBtn.textContent = '連線測試中…';
  el.obTestResult.hidden = true;

  const res = await testEndpointConnection(ep);
  el.obTestBtn.disabled = false;
  el.obTestBtn.textContent = '⚡ 測試連線';
  el.obTestResult.hidden = false;
  if (res.ok) {
    el.obTestResult.className = 'cp-test-result ok';
    el.obTestResult.textContent = `✓ 連線成功（耗時 ${res.latencyMs} ms）— 模型回應：「${res.reply}」`;
  } else {
    el.obTestResult.className = 'cp-test-result err';
    el.obTestResult.textContent = `✗ ${res.error}`;
  }
}

async function handleOnboardingFinish() {
  if (!obDraft) return;
  syncOnboardingApiDraft();
  const { userName, userAvatar } = resolveOnboardingIdentity(obDraft, false);
  apiConfig = obDraft.api;
  await saveApiConfig(apiConfig);
  prefs = await savePreferences({
    userName,
    chatFontSize: obDraft.chatFontSize,
    uiFontSize: obDraft.uiFontSize,
    accentColor: obDraft.accentColor,
    userAvatar,
    onboardingDone: true,
  });
  applyFontSizesToDom(prefs.chatFontSize, prefs.uiFontSize);
  applyAccentColorToDom(prefs.accentColor);
  applyProfileToUi();
  updateHeaderApiStatus();
  obDraft = null;
  el.obModal.hidden = true;
  syncModels();
}

async function handleOnboardingSkip() {
  const patch = { onboardingDone: true };
  if (obDraft) {
    const { userName, userAvatar } = resolveOnboardingIdentity(obDraft, false);
    patch.userName = userName;
    patch.chatFontSize = obDraft.chatFontSize;
    patch.uiFontSize = obDraft.uiFontSize;
    patch.accentColor = obDraft.accentColor;
    patch.userAvatar = userAvatar;
  } else {
    patch.userName = '韭菜';
    patch.userAvatar = { type: 'image', value: 'icons/leek.png', color: '#2962ff' };
  }
  prefs = await savePreferences(patch);
  applyFontSizesToDom(prefs.chatFontSize, prefs.uiFontSize);
  applyAccentColorToDom(prefs.accentColor);
  applyProfileToUi();
  updateHeaderApiStatus();
  obDraft = null;
  el.obModal.hidden = true;
}

// ── 4. 模式切換與新對話範本首頁 ──────────────────────────────
function updatePromptPlaceholder() {
  const isPine = activeMode === 'pine';
  const isMinimal = Boolean(prefs.minimalMode);
  if (transcriptMode) {
    el.promptInput.placeholder = isMinimal
      ? '貼上交易影片逐字稿…'
      : '貼上 YouTube 交易影片逐字稿（或輸入補充條件）…';
  } else if (isPine) {
    el.promptInput.placeholder = isMinimal
      ? '輸入 Pine Script v6 需求…'
      : '描述想寫或修改的 Pine Script v6 策略／指標…';
  } else {
    el.promptInput.placeholder = isMinimal
      ? '輸入盤面問題或畫線指令…'
      : '詢問盤面或下達畫線指令，例如：「標出支撐壓力區並畫做多規劃」…';
  }
}

function renderWelcomeAndMode() {
  const isPine = activeMode === 'pine';
  el.tabCopilot.classList.toggle('active', !isPine);
  el.tabCopilot.setAttribute('aria-selected', String(!isPine));
  el.tabPine.classList.toggle('active', isPine);
  el.tabPine.setAttribute('aria-selected', String(isPine));

  el.captureBtn.hidden = isPine;
  el.transcriptBtn.hidden = !isPine;
  // P5：Pine 模式一律顯示自動檢查迴圈開關；離開 Pine 模式就停止進行中的迴圈
  if (el.pineLoopBar) el.pineLoopBar.hidden = !isPine;
  void tunePanel?.setMode(activeMode);
  if (!isPine && pineLoop) endPineLoop('mode-changed');
  if (!isPine && transcriptMode) {
    setTranscriptMode(false);
  }

  updatePromptPlaceholder();
  void renderTemplatesList();
}

function setTranscriptMode(on) {
  transcriptMode = !!on;
  el.transcriptBtn.classList.toggle('active', transcriptMode);
  el.transcriptBanner.hidden = !transcriptMode;
  renderWelcomeAndMode();
}

// ── 5. 附件處理（截圖、圖片上傳、長文收折）────────────────────
function compressImageDataUrl(dataUrl, maxDim = 1280) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        const scale = maxDim / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      const out = canvas.toDataURL('image/jpeg', 0.84);
      // 一律以 canvas 重新編碼為 JPEG；萬一輸出不是支援的格式就拒收，絕不原樣送出
      if (isSupportedImageDataUrl(out)) resolve(out);
      else {
        showDrawToast('這張圖片無法轉成 JPEG，已略過', 'warn');
        resolve(null);
      }
    };
    // 瀏覽器無法解碼（例如 HEIC、TIFF）：拒收並提示，不把原始格式送給模型
    img.onerror = () => {
      showDrawToast('不支援這種圖片格式（例如 HEIC、TIFF），請先轉成 PNG 或 JPEG 再附加', 'warn');
      resolve(null);
    };
    img.src = dataUrl;
  });
}

/** 附加圖片（追加；超過上限只保留前面的並提示略過張數） */
function addAttachedImages(dataUrls) {
  const list = (Array.isArray(dataUrls) ? dataUrls : [dataUrls]).filter(Boolean);
  if (list.length === 0) return;
  const room = Math.max(0, MAX_IMAGES_PER_MESSAGE - attachedImages.length);
  const accepted = list.slice(0, room);
  const skipped = list.length - accepted.length;
  if (accepted.length) attachedImages = [...attachedImages, ...accepted];
  if (skipped > 0) {
    showDrawToast(`最多 ${MAX_IMAGES_PER_MESSAGE} 張圖片，已略過 ${skipped} 張`, 'warn');
  }
  renderAttachmentBar();
}

/** 讀取多個圖片檔、壓縮後依序追加 */
async function attachImageFiles(files) {
  const imgs = Array.from(files || []).filter((f) => f?.type?.startsWith('image/'));
  if (imgs.length === 0) return false;
  const room = Math.max(0, MAX_IMAGES_PER_MESSAGE - attachedImages.length);
  const take = imgs.slice(0, room);
  const skippedFiles = imgs.length - take.length;
  const urls = [];
  for (const file of take) {
    const raw = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(file);
    });
    if (raw) {
      const url = await compressImageDataUrl(raw);
      if (url) urls.push(url);
    }
  }
  addAttachedImages(urls);
  if (skippedFiles > 0) {
    showDrawToast(`最多 ${MAX_IMAGES_PER_MESSAGE} 張圖片，已略過 ${skippedFiles} 張`, 'warn');
  }
  return true;
}

/** 單一文字檔讀取上限（位元組）；再大的檔案直接拒絕，避免整檔讀進記憶體 */
const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** 讀取文字／JSON 檔、解碼後追加為檔案附件（不支援、二進位、超量都會用提示說明） */
async function attachTextFiles(files) {
  const list = Array.from(files || []);
  if (list.length === 0) return false;
  const made = [];
  for (const file of list) {
    const name = file?.name || '(未命名)';
    if (!isTextAttachment(name, file?.type)) {
      showDrawToast(`「${name}」不是支援的檔案類型，已略過`, 'warn');
      continue;
    }
    if (file.size > MAX_FILE_BYTES) {
      showDrawToast(`「${name}」超過 20 MB，已略過`, 'warn');
      continue;
    }
    let bytes = null;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      showDrawToast(`「${name}」讀取失敗，已略過`, 'warn');
      continue;
    }
    const dec = decodeTextFile(bytes);
    if (!dec.ok) {
      showDrawToast(`「${name}」看起來是二進位檔或不是 UTF-8 文字，無法附加`, 'warn');
      continue;
    }
    if (!dec.text.trim()) {
      showDrawToast(`「${name}」是空檔案，已略過`, 'warn');
      continue;
    }
    const att = makeAttachment(name, dec.text);
    if (att.truncated) {
      showDrawToast(`「${name}」內容過長，只保留前 ${MAX_FILE_CHARS.toLocaleString()} 字`, 'warn');
    }
    made.push(att);
  }
  if (made.length === 0) return true;
  const { accepted, skipped } = fitFilesToLimits(attachedFiles, made);
  if (accepted.length) attachedFiles = [...attachedFiles, ...accepted];
  if (skipped.length > 0) {
    showDrawToast(
      `最多 ${MAX_FILES_PER_MESSAGE} 個檔案、合計 ${MAX_TOTAL_FILE_CHARS.toLocaleString()} 字，已略過：${skipped.map((f) => f.name).join('、')}`,
      'warn'
    );
  }
  renderAttachmentBar();
  return true;
}

/** 檔案選擇／拖放／貼上的共同入口：圖片走原本的附圖流程，其餘交給文字檔流程 */
async function attachFiles(files) {
  const all = Array.from(files || []).filter(Boolean);
  if (all.length === 0) return false;
  const imgs = all.filter((f) => f.type?.startsWith('image/'));
  const others = all.filter((f) => !f.type?.startsWith('image/'));
  if (imgs.length) await attachImageFiles(imgs);
  if (others.length) await attachTextFiles(others);
  return true;
}

function formatFileChars(n) {
  return `${Number(n || 0).toLocaleString()} 字`;
}

function renderAttachmentBar() {
  if (attachedImages.length === 0 && !attachedText && attachedFiles.length === 0) {
    el.attachmentBar.hidden = true;
    el.attachmentBar.innerHTML = '';
    updateSendButtonState();
    return;
  }

  el.attachmentBar.hidden = false;
  el.attachmentBar.innerHTML = '';

  if (attachedImages.length > 0) {
    const grid = document.createElement('div');
    grid.className = 'cp-attach-grid';
    attachedImages.forEach((url, i) => {
      const item = document.createElement('div');
      item.className = 'cp-attach-item';
      const thumb = document.createElement('img');
      thumb.src = url;
      thumb.className = 'cp-attach-thumb';
      thumb.alt = `附加圖片 ${i + 1}`;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'cp-attach-rm';
      rm.textContent = '✕';
      rm.title = `移除第 ${i + 1} 張`;
      rm.setAttribute('aria-label', `移除第 ${i + 1} 張圖片`);
      rm.addEventListener('click', () => {
        attachedImages = attachedImages.filter((_, k) => k !== i);
        renderAttachmentBar();
      });
      item.append(thumb, rm);
      grid.append(item);
    });
    const info = document.createElement('span');
    info.className = 'cp-attach-info cp-attach-count';
    info.textContent = `${attachedImages.length}/${MAX_IMAGES_PER_MESSAGE}`;
    info.title = '已附加圖表畫面（將連同問題傳送給視覺模型）';
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'cp-icon-btn';
    clearBtn.textContent = '✕';
    clearBtn.title = attachedFiles.length ? '移除全部圖片與檔案' : '移除全部圖片';
    clearBtn.setAttribute('aria-label', clearBtn.title);
    clearBtn.addEventListener('click', () => {
      attachedImages = [];
      attachedFiles = [];
      renderAttachmentBar();
    });
    el.attachmentBar.append(grid, info, clearBtn);
  } else if (attachedText) {
    const info = document.createElement('span');
    info.className = 'cp-attach-info';
    info.textContent = `${transcriptMode ? '📄 已貼上逐字稿' : '📋 已貼上長文內容'}（共 ${attachedText.length.toLocaleString()} 字）`;
    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'cp-icon-btn';
    rmBtn.textContent = '✕';
    rmBtn.addEventListener('click', () => {
      attachedText = null;
      renderAttachmentBar();
    });
    el.attachmentBar.append(info, rmBtn);
  }

  if (attachedFiles.length > 0) {
    const chips = document.createElement('div');
    chips.className = 'cp-attach-files';
    attachedFiles.forEach((f, i) => {
      const chip = document.createElement('span');
      chip.className = 'cp-attach-file';
      chip.title = f.truncated
        ? `${f.name}（${formatFileChars(f.chars)}，內容過長已截斷）`
        : `${f.name}（${formatFileChars(f.chars)}）`;
      const nm = document.createElement('span');
      nm.className = 'cp-attach-file-name';
      nm.textContent = `📄 ${f.name}`;
      const sz = document.createElement('span');
      sz.className = 'cp-attach-file-size';
      sz.textContent = f.truncated ? `${formatFileChars(f.chars)}・已截斷` : formatFileChars(f.chars);
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'cp-attach-file-rm';
      rm.textContent = '✕';
      rm.title = `移除 ${f.name}`;
      rm.setAttribute('aria-label', `移除檔案 ${f.name}`);
      rm.addEventListener('click', () => {
        attachedFiles = attachedFiles.filter((_, k) => k !== i);
        renderAttachmentBar();
      });
      chip.append(nm, sz, rm);
      chips.append(chip);
    });
    el.attachmentBar.append(chips);
    if (attachedImages.length === 0) {
      // 只有檔案時沒有圖片區的「全部移除」鈕，這裡補一顆
      const clearAll = document.createElement('button');
      clearAll.type = 'button';
      clearAll.className = 'cp-icon-btn';
      clearAll.textContent = '✕';
      clearAll.title = '移除全部檔案';
      clearAll.setAttribute('aria-label', '移除全部檔案');
      clearAll.addEventListener('click', () => {
        attachedFiles = [];
        renderAttachmentBar();
      });
      el.attachmentBar.append(clearAll);
    }
  }
  updateSendButtonState();
}

function showComposerAlert(text) {
  if (!text) {
    el.composerAlert.hidden = true;
    el.composerAlert.textContent = '';
    return;
  }
  el.composerAlert.hidden = false;
  el.composerAlert.textContent = text;
}

// ── 6. 訊息串流渲染與破壞性確認框 ────────────────────────────
function scrollToBottom(force = false) {
  const sc = el.mainScroll;
  const nearBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 110;
  if (force || nearBottom) {
    requestAnimationFrame(() => {
      sc.scrollTop = sc.scrollHeight;
    });
  }
}

function renderMessages() {
  if (uiMessages.length === 0) {
    el.welcome.hidden = false;
    el.messages.hidden = true;
    el.messages.innerHTML = '';
    void renderPinnedBar();
    return;
  }

  el.welcome.hidden = true;
  el.messages.hidden = false;
  void renderPinnedBar();

  el.messages.innerHTML = uiMessages
    .map((m) => {
      if (m.role === 'user') {
        const hasText = Boolean(m.text && m.text.trim());
        const userActsHtml = `
          <div class="cp-msg-acts">
            ${hasText ? `<button type="button" class="cp-msg-act-btn" data-save-msg-tpl="${m.id}" title="存成常用範本" aria-label="存成常用範本">${ICON_MSG_SAVE}</button>` : ''}
            ${hasText ? `<button type="button" class="cp-msg-act-btn" data-copy-msg="${m.id}" title="複製訊息" aria-label="複製訊息">${ICON_MSG_COPY}</button>` : ''}
            ${m.injectState ? '' : `<button type="button" class="cp-msg-act-btn" data-regen-msg="${m.id}" ${isGenerating ? 'disabled' : ''} title="重新生成回覆" aria-label="重新生成回覆">${ICON_MSG_REGEN}</button>`}
          </div>
        `;
        return `
          <article class="cp-msg${m.injectState === 'pending' ? ' cp-msg-pending' : ''}" data-id="${m.id}">
            <div class="cp-msg-head">
              ${buildUserAvatarHtml(prefs.userAvatar, prefs.userName)}
              <span class="cp-msg-who">${escapeHtml(getUserDisplayName(prefs.userName))}</span>
              ${userActsHtml}
            </div>
            ${(() => {
              const imgs = msgImages(m);
              if (imgs.length === 0) return '';
              return `<div class="cp-msg-imgs">${imgs.map((u, n) => `<img src="${u}" class="cp-msg-img" alt="附圖 ${n + 1}" />`).join('')}</div>`;
            })()}
            ${
              m.pasted
                ? `<div class="cp-pasted-badge"><span>${escapeHtml(m.pasted.label)}</span><span>${m.pasted.chars.toLocaleString()} 字</span></div>`
                : ''
            }
            ${
              Array.isArray(m.files) && m.files.length
                ? `<div class="cp-file-badges">${m.files
                    .map(
                      (f) =>
                        `<div class="cp-pasted-badge cp-file-badge"><span>📄 ${escapeHtml(f.name)}</span><span>${Number(f.chars || 0).toLocaleString()} 字${f.truncated ? ' · 已截斷' : ''}</span></div>`
                    )
                    .join('')}</div>`
                : ''
            }
            ${m.text ? `<div class="cp-msg-user-bubble">${escapeHtml(m.text)}</div>` : ''}
            ${m.injectState ? injectBarHtml(m) : ''}
          </article>
        `;
      }

      const tools = m.tools || [];
      const hasDetails = tools.length > 0 || (m.thinking && m.thinking.trim().length > 0);
      const errCount = tools.filter((t) => t.status === 'error').length;
      const detailsLabel = [
        m.showDetails ? '收合執行細節' : '展開執行細節',
        tools.length ? `${tools.length} 個步驟` : '',
        errCount ? `${errCount} 個失敗` : '',
        m.elapsedMs ? formatDuration(m.elapsedMs) : '',
      ]
        .filter(Boolean)
        .join(' · ');

      const liveBar = m.streaming
        ? `<div class="cp-live-status">
             <span class="cp-pulse-dot"></span>
             <span>${escapeHtml(
               tools.length && tools[tools.length - 1].status === 'running'
                 ? tools[tools.length - 1].label
                 : m.phase || '思考生成中…'
             )}</span>
             ${m.startedAt ? `<span class="cp-live-elapsed" data-started="${m.startedAt}">${escapeHtml(formatElapsed(Date.now() - m.startedAt))}</span>` : ''}
           </div>`
        : '';

      const detailsHtml =
        !m.streaming && hasDetails
          ? `<div class="cp-details-box">
               <button type="button" class="cp-details-toggle" data-toggle-details="${m.id}">
                 <span>${m.showDetails ? '▾' : '▸'}</span>
                 <span>✓ ${escapeHtml(detailsLabel)}</span>
               </button>
               ${
                 m.showDetails
                   ? `<div class="cp-details-body">
                        ${
                          m.thinking?.trim()
                            ? `<div class="cp-details-label">AI 思考過程</div>
                               <pre class="cp-thinking-pre">${escapeHtml(m.thinking)}</pre>`
                            : ''
                        }
                        ${
                          tools.length
                            ? `<div class="cp-details-label">已執行的圖表／程式碼工具</div>
                               <div class="cp-tool-list">
                                 ${tools
                                   .map(
                                     (t) => `<div class="cp-tool-item">
                                       <span class="cp-tool-icon ${t.status}">${
                                         t.status === 'ok' ? '✓' : t.status === 'error' ? '✗' : '○'
                                       }</span>
                                       <span>${escapeHtml(t.label)}${
                                         t.detail ? ` <small style="opacity:0.75">(${escapeHtml(t.detail)})</small>` : ''
                                       }${t.note ? `<div class="cp-tool-note">${escapeHtml(t.note)}</div>` : ''}</span>
                                     </div>`
                                   )
                                   .join('')}
                               </div>`
                            : ''
                        }
                      </div>`
                   : ''
               }
             </div>`
          : '';

      const bodyHtml = m.failed
        ? `<div class="cp-msg-error">${escapeHtml(m.text || '請求失敗')}${
            m.errDetail ? `<small class="cp-test-detail">${escapeHtml(m.errDetail)}</small>` : ''
          }${
            m.settingsHint ? `<div><button type="button" class="cp-link-btn" data-open-settings="1">開啟設定</button></div>` : ''
          }</div>`
        : m.text
          ? `<div class="cp-ai-body">${renderMarkdown(m.text)}</div>${
              m.settingsHint ? `<div><button type="button" class="cp-link-btn" data-open-settings="1">開啟設定</button></div>` : ''
            }`
          : '';

      const aiCopyHtml = !m.streaming && m.text && m.text.trim()
        ? `<div class="cp-msg-acts">
             <button type="button" class="cp-msg-act-btn" data-copy-msg="${m.id}" title="複製整則回覆" aria-label="複製整則回覆">${ICON_MSG_COPY}</button>
             ${m.failed ? '' : `<button type="button" class="cp-msg-act-btn" data-export-analysis="${m.id}" title="匯出分析（截圖、Pine 程式碼、繪圖規格、AI 文字）" aria-label="匯出分析">${ICON_MSG_EXPORT}</button>`}
           </div>`
        : '';

      return `
        <article class="cp-msg" data-id="${m.id}">
          <div class="cp-msg-head">
            <img src="icons/logo.png" class="cp-msg-avatar" width="20" height="20" alt="" />
            <span class="cp-msg-who">ChartPilot</span>
            ${m.via ? `<span class="cp-msg-via">${escapeHtml(m.via)}</span>` : ''}
            ${aiCopyHtml}
          </div>
          ${liveBar}
          ${bodyHtml}
          ${detailsHtml}
        </article>
      `;
    })
    .join('');
}

/** AI 訊息上的小標籤：廠商 · 模型 · 強度 */
function endpointViaText(ep) {
  if (!ep) return '';
  const eff = EFFORT_SHORT[ep.reasoningEffort] || '';
  if (ep.protocol === 'cli') {
    return [CLI_VENDORS[ep.cliVendor]?.label || 'CLI', ep.model, eff].filter(Boolean).join(' · ');
  }
  return [ep.providerName, ep.model, eff].filter(Boolean).join(' · ');
}

/** 繪圖工具結果的 refine 欄位 → 一行 zh-TW 說明；沒有就回傳空字串（欄位名稱依後端約定，缺少時不顯示） */
function refineNoteText(r) {
  if (!r || typeof r !== 'object') return '';
  if (typeof r.note === 'string' && r.note.trim()) return `ℹ ${r.note.trim().slice(0, 120)}`;
  const parts = [];
  if (r.refined) parts.push('大時框繪圖已重新校正錨點');
  const hidden = Number(r.hidden ?? r.hiddenCount ?? (r.visibility === 'hidden' ? 1 : 0));
  if (hidden > 0) parts.push(`${hidden} 個繪圖在此時框過小已隱藏`);
  return parts.length ? `ℹ ${parts.join('；')}` : '';
}

function askUserDestructiveConfirm(label, params) {
  return new Promise((resolve) => {
    el.confirmTitle.textContent = `確認執行：${label}`;
    if (params && Object.keys(params).length > 0) {
      el.confirmParams.hidden = false;
      el.confirmParams.textContent = JSON.stringify(params, null, 2);
    } else {
      el.confirmParams.hidden = true;
    }
    el.confirmCard.hidden = false;
    scrollToBottom(true);

    const cleanup = (ans) => {
      el.confirmCard.hidden = true;
      el.confirmApprove.onclick = null;
      el.confirmCancel.onclick = null;
      resolve(ans);
    };
    el.confirmApprove.onclick = () => cleanup(true);
    el.confirmCancel.onclick = () => cleanup(false);
  });
}

// ── 7. 發送對話與執行多輪 Agent ──────────────────────────────
function updateSendButtonState() {
  const hasContent =
    el.promptInput.value.trim().length > 0 ||
    attachedImages.length > 0 ||
    attachedFiles.length > 0 ||
    !!attachedText;
  // 執行中送出鈕照常可用（訊息排入插入佇列）；停止改由獨立的停止鈕負責
  el.sendBtn.disabled = !hasContent;
  el.sendBtn.title = isGenerating ? '補充指令（會在下一個工具步驟插入，或於本輪結束後送出）(Enter)' : '送出訊息 (Enter)';
  el.sendBtn.setAttribute('aria-label', isGenerating ? '補充指令' : '送出');
  // Pine 自動檢查迴圈的檢查階段（不在回合內）也顯示停止鍵
  if (el.stopBtn) el.stopBtn.hidden = !(isGenerating || pineLoopBusy);
  if (el.pinnedBar) {
    for (const chip of el.pinnedBar.querySelectorAll('.cp-pinned-chip')) {
      chip.disabled = isGenerating;
    }
  }
}

function autoResizePrompt() {
  if (!el.promptInput.value) {
    el.promptInput.style.height = '';
    updateSendButtonState();
    return;
  }
  const maxHeight = prefs.minimalMode ? 65 : 130;
  el.promptInput.style.height = 'auto';
  el.promptInput.style.height = `${Math.min(el.promptInput.scrollHeight, maxHeight)}px`;
  updateSendButtonState();
}

async function persistCurrentSession() {
  // 等待插入的補充指令尚未送出，不存檔
  const finishedMsgs = uiMessages.filter((m) => !m.streaming && m.injectState !== 'pending');
  if (finishedMsgs.length === 0) return;
  if (chartState.symbol) {
    sessionLastSymbol = chartState.symbol;
  }
  const firstUser = finishedMsgs.find((m) => m.role === 'user');
  const title = (firstUser?.text || '圖表對話').slice(0, 48);
  try {
    await upsertSession({
      id: sessionId,
      title,
      mode: activeMode,
      lastSymbol: sessionLastSymbol || '',
      updatedAt: Date.now(),
      uiMessages: finishedMsgs.map((m) => ({ ...m, streaming: false })),
      llmHistory: llmHistory.slice(-24),
    });
  } catch (err) {
    // 儲存空間不足等錯誤不可中斷對話：改以提示告知
    showDrawToast(`對話紀錄儲存失敗：${err?.message || String(err)}`, 'warn');
  }
}

// ── 執行中補充指令（插入佇列）──────────────────────────────
/** 補充指令訊息下方的狀態列；已送給 CLI 的不能收回，所以沒有 ✕ */
function injectBarHtml(m) {
  if (m.injectState !== 'pending') {
    return '<div class="cp-msg-inject-bar"><span class="cp-inject-chip injected">已插入</span></div>';
  }
  const sent = injectQueue.list().some((it) => it.id === m.injectId && it.sent);
  const remove = sent
    ? ''
    : `<button type="button" class="cp-inject-rm" data-inject-rm="${escapeHtml(m.injectId)}" title="移除這則補充指令" aria-label="移除這則補充指令">✕</button>`;
  const label = injectChipLabel({ sent, deferred: liveInject?.deferred });
  return `<div class="cp-msg-inject-bar"><span class="cp-inject-chip pending">${label}</span>${remove}</div>`;
}

/** 執行中按送出：把輸入框內容排入插入佇列，立刻顯示為使用者訊息；CLI 回合會立刻送出 */
function queueInjectFromComposer() {
  if (!isGenerating) return;
  if (attachedText) {
    showComposerAlert('執行中補充指令不支援貼上的長文內容，請等本輪結束後再送出。');
    return;
  }
  if (attachedFiles.length > 0) {
    showComposerAlert('執行中補充指令不支援附加檔案，請等本輪結束後再送出（檔案會保留在附件列）。');
    return;
  }
  const typed = el.promptInput.value.trim();
  const imgs = attachedImages.slice(0, MAX_IMAGES_PER_MESSAGE);
  if (!typed && imgs.length === 0) return;
  if (totalImageBase64Bytes(imgs) > MAX_TOTAL_IMAGE_BYTES) {
    showDrawToast('圖片總大小超過 40 MB，請減少張數後再送出', 'warn');
    return;
  }
  const item = injectQueue.push({ text: typed, images: imgs });
  if (!item) return;
  showComposerAlert('');
  el.promptInput.value = '';
  attachedImages = [];
  renderAttachmentBar();
  autoResizePrompt();
  uiMessages.push({
    id: createId(),
    role: 'user',
    text: typed || '請分析附加內容',
    images: imgs.length ? imgs : undefined,
    injectId: item.id,
    injectState: 'pending',
  });
  liveInject?.flush();
  renderMessages();
  scrollToBottom(true);
}

/** 移除一則尚未插入的補充指令（✕） */
function removePendingInject(itemId) {
  if (!injectQueue.remove(itemId)) return;
  uiMessages = uiMessages.filter((m) => !(m.injectId === itemId && m.injectState === 'pending'));
  renderMessages();
}

/** AI 已讀到（工具邊界插入或 CLI 確認）：狀態改為「已插入」，並把訊息移到本輪 AI 回覆之前（存檔順序：提問 → 補充 → 回覆） */
function markInjectedBubbles(items, aiMsg) {
  for (const it of items) {
    const idx = uiMessages.findIndex((m) => m.injectId === it.id);
    if (idx < 0) continue;
    const [bubble] = uiMessages.splice(idx, 1);
    bubble.injectState = 'injected';
    const aiIdx = uiMessages.indexOf(aiMsg);
    if (aiIdx >= 0) uiMessages.splice(aiIdx, 0, bubble);
    else uiMessages.push(bubble);
  }
}

/** 從畫面移除指定（尚未送出的）補充指令訊息 */
function dropPendingBubbles(items) {
  const ids = new Set(items.map((it) => it.id));
  uiMessages = uiMessages.filter((m) => !(m.injectState === 'pending' && ids.has(m.injectId)));
}

/** 把補充指令退回輸入框與附圖列（停止、錯誤、開新對話等情況），不自動送出 */
function restoreInjectItemsToComposer(items, notice = '尚未插入的補充指令已退回輸入框') {
  if (!items?.length) return;
  dropPendingBubbles(items);
  const { text, images } = combineItems(items);
  const current = el.promptInput.value.trim();
  el.promptInput.value = [text, current].filter(Boolean).join('\n\n');
  const merged = [...images, ...attachedImages];
  if (merged.length > MAX_IMAGES_PER_MESSAGE) {
    showDrawToast(`最多 ${MAX_IMAGES_PER_MESSAGE} 張圖片，已略過 ${merged.length - MAX_IMAGES_PER_MESSAGE} 張`, 'warn');
  }
  attachedImages = merged.slice(0, MAX_IMAGES_PER_MESSAGE);
  renderAttachmentBar();
  autoResizePrompt();
  renderMessages();
  if (notice) showDrawToast(notice, 'warn');
}

/** 清空插入佇列並退回輸入框（重新生成、開新對話、切換對話時使用，避免之後「幽靈送出」） */
function restorePendingInjects() {
  restoreInjectItemsToComposer(injectQueue.takeRest());
}

/** 圖表正被市場監控或自動調參使用時的提示；可以用就回傳 '' */
function chartHeldNotice() {
  if (monitor?.isBusy()) return '市場監控正在更新圖表，請等它完成（約數十秒）再試，或先到「市場監控」停止。';
  if (isTuneRunning()) return '自動調參正在使用圖表，請等它完成，或先按「停止」。';
  return '';
}

async function sendUserMessage(overrideText = null, options = {}) {
  if (isGenerating) return;
  const held = chartHeldNotice();
  if (held) {
    showComposerAlert(held);
    return;
  }
  showComposerAlert('');

  const endpoint = getActiveEndpoint(apiConfig);
  if (!isEndpointConfigured(endpoint)) {
    openSettingsModal();
    return;
  }

  const typed = (overrideText !== null ? overrideText : el.promptInput.value).trim();
  const rawImgs = (
    options?.overrideImages ?? (overrideText !== null ? [] : attachedImages)
  ).slice(0, MAX_IMAGES_PER_MESSAGE);
  // 不支援的格式（例如舊存檔裡未轉檔的 HEIC）一律不送出
  const imgs = rawImgs.filter(isSupportedImageDataUrl);
  if (imgs.length < rawImgs.length) {
    showDrawToast(`已略過 ${rawImgs.length - imgs.length} 張不支援格式的圖片`, 'warn');
  }
  const pasted = overrideText !== null ? null : attachedText;
  // 文字／JSON 檔案：一般送出取目前附件；重試／補送由 options.overrideFiles 帶入
  const files = (
    options?.overrideFiles ?? (overrideText !== null ? [] : attachedFiles)
  ).slice(0, MAX_FILES_PER_MESSAGE);
  if (!typed && imgs.length === 0 && !pasted && files.length === 0) return;
  if (totalImageBase64Bytes(imgs) > MAX_TOTAL_IMAGE_BYTES) {
    showDrawToast('圖片總大小超過 40 MB，請減少張數後再送出', 'warn');
    return;
  }

  // P4：自動檢查迴圈送出的回合帶 pineLoopAuto；其他任何送出（使用者訊息、重新生成、範本）都會停止迴圈
  const isAutoLoop = Boolean(options?.pineLoopAuto);
  // 重新生成自動檢查回合：當一般回合重送（照樣停止進行中的迴圈），泡泡仍顯示短標籤，且不開新迴圈
  const isAutoReplay = !isAutoLoop && Boolean(options?.autoLoopReplay);
  if (!isAutoLoop && pineLoop) endPineLoop('user-message');

  await refreshChartContext();

  // 清除輸入欄與暫存附件
  if (overrideText === null) {
    el.promptInput.value = '';
    attachedImages = [];
    attachedText = null;
    attachedFiles = [];
    renderAttachmentBar();
    autoResizePrompt();
  }

  let actualPromptForLlm = typed;
  let pastedMeta = null;

  if (pasted) {
    if (transcriptMode && activeMode === 'pine') {
      actualPromptForLlm = buildTranscriptToPinePrompt(pasted.slice(0, 32000), typed);
      pastedMeta = { label: '📄 影片逐字稿／策略文章', chars: pasted.length };
      setTranscriptMode(false);
    } else {
      actualPromptForLlm = typed ? `${pasted}\n\n${typed}` : pasted;
      pastedMeta = { label: '📋 已貼上長文內容', chars: pasted.length };
    }
  }
  if (files.length > 0) {
    // 檔案內容放在使用者訊息文字最前面（<attached_file> 區塊）；只附檔案沒打字時補一句預設指令
    actualPromptForLlm = buildFilesPrompt(files, actualPromptForLlm || '請分析附加內容');
  }

  const userMsg = {
    id: createId(),
    role: 'user',
    text: typed || (transcriptMode ? '請將此逐字稿轉換為 Pine Script v6' : '請分析附加內容'),
    images: imgs.length ? imgs : undefined,
    pasted: pastedMeta || undefined,
    files: files.length ? files.map((f) => ({ ...f })) : undefined,
  };
  // P4：自動檢查回合在對話中只顯示標籤（🔁 自動檢查 n/5…），完整提示另存 llmText（重新生成用）
  if ((isAutoLoop || isAutoReplay) && options?.displayText) {
    userMsg.text = String(options.displayText);
    userMsg.llmText = actualPromptForLlm;
    userMsg.autoLoop = true;
  }
  const loopStartText = typed || actualPromptForLlm;

  const aiMsg = {
    id: createId(),
    role: 'ai',
    text: '',
    thinking: '',
    phase: '思考規劃中…',
    tools: [],
    streaming: true,
    startedAt: Date.now(),
    showDetails: false,
    via: endpointViaText(endpoint),
    // 匯出分析用：這則回覆對應的商品與時框（回合開始時的圖表狀態）
    symbol: chartState.symbol || '',
    interval: chartState.interval || '',
  };
  const turnStartSymbol = chartState.symbol || '';

  uiMessages.push(userMsg, aiMsg);
  const userHistEntry = {
    role: 'user',
    text: actualPromptForLlm,
    images: imgs.length ? imgs : undefined,
  };
  llmHistory.push(userHistEntry);

  isGenerating = true;
  if (isAutoLoop && pineLoop) pineLoop.pendingAuto = false; // 自動回合確實開始了
  const startedAt = Date.now();
  activeAbortController = new AbortController();
  const injectedTexts = []; // 本輪中途插入的補充指令（回合結束後寫回 llmHistory）
  const injectedImages = [];
  let turnOutcome = 'ok';
  // CLI 模式：補充指令立刻送給執行中的 CLI；codex／agy 不支援，等本輪結束
  liveInject =
    endpoint.protocol === 'cli'
      ? createLiveInject({
          queue: injectQueue,
          supported: !['codex', 'agy'].includes(endpoint.cliVendor),
          onChange: () => renderMessages(),
          onInjected: (item) => {
            injectedTexts.push(item.text || '請分析附加內容');
            injectedImages.push(...item.images);
            markInjectedBubbles([item], aiMsg);
            renderMessages();
          },
        })
      : null;
  updateSendButtonState();
  renderMessages();
  scrollToBottom(true);

  try {
    const out = await runAgentTurn({
      endpoint,
      mode: activeMode,
      chartContext: {
        symbol: chartState.symbol,
        interval: chartState.interval,
      },
      conversationHistory: llmHistory,
      confirmDestructive: prefs.confirmDestructive,
      autoVerifyPine: prefs.autoVerifyPine,
      signal: activeAbortController.signal,
      execOnChart,
      onPhase: (ph) => {
        aiMsg.phase = ph;
        renderMessages();
      },
      onThinkingDelta: (delta) => {
        aiMsg.thinking = (aiMsg.thinking || '') + delta;
      },
      onTextDelta: (delta) => {
        aiMsg.text = (aiMsg.text || '') + delta;
        renderMessages();
        scrollToBottom(false);
      },
      onReplaceText: (newFullText) => {
        aiMsg.text = newFullText;
        renderMessages();
      },
      onToolStart: (toolInfo) => {
        aiMsg.tools.push({
          id: toolInfo.id,
          name: toolInfo.name,
          label: toolInfo.label,
          status: 'running',
        });
        renderMessages();
        scrollToBottom(false);
      },
      onToolEnd: (toolInfo) => {
        const found = aiMsg.tools.find((t) => t.id === toolInfo.id);
        if (found) {
          found.status = toolInfo.status;
          if (toolInfo.status === 'error' && toolInfo.result?.error) {
            found.detail = String(toolInfo.result.error).slice(0, 120);
          } else if (toolInfo.status === 'ok' && toolInfo.result?.drawnCount != null) {
            found.detail = `已繪製 ${toolInfo.result.drawnCount} 個物件`;
          }
          const note = refineNoteText(toolInfo.result?.refine);
          if (note) found.note = note;
        }
        if (toolInfo.name === 'change_symbol' || toolInfo.name === 'set_resolution') {
          void refreshChartContext();
        } else if (DRAWING_TOOL_NAMES.has(toolInfo.name)) {
          void refreshDrawBarState();
        }
        renderMessages();
      },
      onRequestConfirm: askUserDestructiveConfirm,
      liveInject,
      // 工具邊界：取出等待中的純文字補充指令（帶圖片的留到本輪結束後送出）
      takeInjected: () => {
        const items = injectQueue.drainText();
        if (items.length === 0) return '';
        const text = items.map((it) => it.text).join('\n\n');
        injectedTexts.push(text);
        markInjectedBubbles(items, aiMsg);
        renderMessages();
        return text;
      },
    });

    aiMsg.streaming = false;
    aiMsg.elapsedMs = Date.now() - startedAt;
    if (!aiMsg.text.trim()) {
      const anyOk = aiMsg.tools.some((t) => t.status === 'ok');
      const firstErr = aiMsg.tools.find((t) => t.status === 'error' && t.detail)?.detail;
      if (anyOk) {
        aiMsg.text = '已完成圖表操作。';
      } else if (firstErr) {
        aiMsg.failed = true;
        aiMsg.text = `圖表工具執行失敗：${firstErr}`;
      } else {
        aiMsg.text = '（模型未回傳文字內容）';
      }
    }
    llmHistory.push({ role: 'assistant', text: out.text || aiMsg.text });
  } catch (err) {
    turnOutcome = err?.name === 'AbortError' ? 'abort' : 'error';
    // 中途送過補充時，前一段回答可能已經完成：之後出錯也要保留
    const answered = liveInject?.used || injectedTexts.length ? aiMsg.text.trim() : '';
    aiMsg.streaming = false;
    aiMsg.elapsedMs = Date.now() - startedAt;
    if (err?.name === 'AbortError') {
      aiMsg.text = aiMsg.text ? `${aiMsg.text}\n\n*(已手動停止生成)*` : '*(已停止生成)*';
      llmHistory.push({ role: 'assistant', text: aiMsg.text });
    } else {
      aiMsg.failed = true;
      aiMsg.settingsHint = true;
      if (endpoint?.protocol === 'cli' && err?.code) {
        aiMsg.errCode = String(err.code);
        aiMsg.text = cliErrorText(err.code, endpoint.cliVendor, endpoint.model, err.message, err.logDir);
        if (err.detail) aiMsg.errDetail = String(err.detail).slice(0, 300);
        if (err.code === 'SAFEGUARD_FLAGGED') {
          // 被擋的提問留在歷史裡會在之後每一輪重送、一再被擋：從對話記憶移除
          const hi = llmHistory.lastIndexOf(userHistEntry);
          if (hi >= 0) llmHistory.splice(hi, 1);
        }
        if (err.code === 'CLI_OUTDATED') {
          // 告訴使用者目前版本、需要的版本與手動指令（設定內有「一鍵更新」）
          const parts = [];
          if (err.cliVersion) parts.push(`目前 ${err.cliVersion}`);
          if (err.requiredVersion) parts.push(`需要 ${err.requiredVersion} 或更新`);
          if (err.updateCommand) parts.push(`手動指令：${err.updateCommand}`);
          if (parts.length) aiMsg.text += `（${parts.join('；')}）`;
        }
      } else {
        aiMsg.text = err?.message || String(err);
      }
      if (answered) {
        aiMsg.failed = false;
        aiMsg.text = `${answered}\n\n---\n\n⚠️ 後續回覆失敗：${aiMsg.text}`;
        // 提問已因安全機制移出歷史時，不能只留下回覆
        const keep = llmHistory.includes(userHistEntry);
        if (keep) llmHistory.push({ role: 'assistant', text: answered });
        aiMsg.historyText = keep ? answered : ''; // 重建歷史時用：不含錯誤訊息
      }
    }
  } finally {
    // 停止時若 runAgentTurn 正常返回（例如 Pine 自動驗證中途被停止）也視為中止，避免把佇列自動送出
    if (turnOutcome === 'ok' && activeAbortController?.signal?.aborted) turnOutcome = 'abort';
    isGenerating = false;
    activeAbortController = null;
    // 已插入的補充指令接在本輪提問之後寫回歷史（user → assistant 仍交錯，順序：提問、補充、回覆）
    if (injectedTexts.length) llmHistory = mergeInjectedIntoHistory(llmHistory, userHistEntry, injectedTexts, injectedImages);
    liveInject = null;
    // 尚未插入（含已送出但未確認）的：正常結束 → 合併成下一則訊息自動送出；停止或錯誤 → 退回輸入框
    const restItems = injectQueue.takeRest();
    if (turnOutcome === 'ok') dropPendingBubbles(restItems);
    else restoreInjectItemsToComposer(restItems);
    updateSendButtonState();
    renderMessages();
    scrollToBottom(false);
    await persistCurrentSession();
    await autoSaveAiDrawingsAfterTurn(aiMsg.tools, turnStartSymbol, {
      preCleared: Boolean(options?.drawingsPreCleared),
    });
    if (turnOutcome === 'ok' && restItems.length) {
      // 使用者在回合中送了補充指令：交給使用者的訊息，自動檢查迴圈停止
      if (pineLoop) endPineLoop('user-message');
      await sendQueuedFollowUp(restItems);
    } else {
      // P4：Pine loop back（開始或繼續自動檢查迴圈；失敗只結束迴圈，不影響對話）
      await continuePineLoopAfterTurn({
        aiMsg,
        turnOutcome,
        auto: isAutoLoop,
        autoReplay: isAutoReplay,
        startText: loopStartText,
        userInterrupted: isAutoLoop && injectedTexts.length > 0,
      });
    }
  }
}

// ── P4：Pine loop back 自動檢查迴圈（改完程式碼 → 存本機版本 → 查編譯錯誤 → 加到圖表 → 再查一次錯誤 → 截圖（可多時框）→ AI 判斷，最多 10 輪）──
// 判斷規則都在 src/lib/pine-loop.js；這裡只負責呼叫圖表、存版本與送出自動回合。
// 任何失敗只結束迴圈並提示，不會中斷對話。使用者開啟 pineAutoSave（預設關閉）時，加到圖表後仍無錯的輪次才呼叫 pine_save。

function applyPineLoopPref() {
  const on = prefs.pineLoopBack !== false;
  if (el.pineLoopCheck) el.pineLoopCheck.checked = on;
  if (el.prefPineLoop) el.prefPineLoop.checked = on;
  if (!on && pineLoop) endPineLoop('disabled');
  renderPineLoopStatus();
}

async function setPineLoopPref(on) {
  prefs = await savePreferences({ pineLoopBack: Boolean(on) });
  applyPineLoopPref();
}

function renderPineLoopStatus() {
  if (!el.pineLoopStatus) return;
  let t = pineLoopLastResult;
  if (pineLoop) {
    t = pineLoopBusy
      ? `⏳ 檢查中…（已 ${pineLoop.round}/${pineLoop.maxRounds} 輪）`
      : `第 ${pineLoop.round}/${pineLoop.maxRounds} 輪進行中`;
  }
  el.pineLoopStatus.textContent = t;
  el.pineLoopStatus.title = t;
}

function setPineLoopBusy(on) {
  pineLoopBusy = Boolean(on);
  updateSendButtonState();
  renderPineLoopStatus();
}

/** 結束迴圈：取消等待中的步驟、顯示一行結果（提示 + 接在最後一則 AI 回覆後）、存最終版本 */
function endPineLoop(reason, detail = '') {
  const st = pineLoop;
  pineLoop = null;
  if (pineLoopAbort) {
    try {
      pineLoopAbort.abort();
    } catch (_) {}
    pineLoopAbort = null;
  }
  if (pineLoopBusy) setPineLoopBusy(false);
  if (!st) return;
  const text = loopResultText(reason, st.round, st.maxRounds, detail);
  pineLoopLastResult = text;
  renderPineLoopStatus();
  showDrawToast(text, reason === 'passed' ? 'ok' : 'warn');
  const last = uiMessages[uiMessages.length - 1];
  if (last && last.role === 'ai' && !last.streaming) {
    last.text = `${last.text || ''}\n\n${text}`;
    renderMessages();
    void persistCurrentSession();
  }
  void saveFinalPineVersion(st, reason);
}

/** 讀出編輯器完整程式碼（大腳本分頁讀取） */
async function readFullPineCode() {
  let res = await execOnChart('pine_read_script', {});
  if (res.status !== 'ok') throw new Error(res.result?.error || '無法讀取 Pine 編輯器程式碼');
  let r = res.result || {};
  const parts = [String(r.code ?? '')];
  for (let i = 0; i < 40 && r.truncated && r.next_start_line; i++) {
    res = await execOnChart('pine_read_script', { start_line: r.next_start_line });
    if (res.status !== 'ok') throw new Error(res.result?.error || '無法讀取 Pine 編輯器程式碼');
    r = res.result || {};
    parts.push(String(r.code ?? ''));
  }
  return parts.join('\n');
}

/** 最終結果也存一版：程式碼與本迴圈最後一版相同就只更新狀態（換商品／切模式／新訊息時不再讀編輯器） */
async function saveFinalPineVersion(st, reason) {
  try {
    const readCode = !['user-message', 'mode-changed', 'symbol-changed'].includes(reason) && chartState.connected;
    const code = readCode ? await readFullPineCode().catch(() => null) : null;
    await finalizePineLoopVersions({
      loopId: st.id,
      status: reason,
      code: code || undefined,
      symbol: chartState.symbol || st.symbol,
      round: st.round,
      errors: [],
    });
  } catch (_) {
    // 版本紀錄失敗不打擾使用者
  }
}

/** sendUserMessage 結束時呼叫：使用者回合可能開始迴圈；自動回合決定下一步 */
async function continuePineLoopAfterTurn({ aiMsg, turnOutcome, auto, autoReplay, startText, userInterrupted }) {
  try {
    const wroteCode = turnWroteCode(aiMsg?.tools);
    if (!auto) {
      if (
        !shouldStartLoop({
          enabled: prefs.pineLoopBack !== false,
          mode: activeMode,
          outcome: turnOutcome,
          wroteCode,
          autoReplay,
        })
      ) {
        return;
      }
      pineLoop = createLoopState({ originalRequest: startText, symbol: chartState.symbol, maxRounds: PINE_LOOP_MAX_ROUNDS });
      pineLoopLastResult = '';
    }
    const st = pineLoop;
    if (!st) return;
    const d = decideAfterTurn(st, {
      outcome: turnOutcome,
      enabled: prefs.pineLoopBack !== false,
      mode: activeMode,
      symbol: chartState.symbol,
      wroteCode,
      text: aiMsg?.text || '',
      userInterrupted,
    });
    if (d.action === 'none') {
      if (pineLoop === st) pineLoop = null;
      return;
    }
    if (d.action === 'stop') {
      endPineLoop(d.reason, d.detail || '');
      return;
    }
    st.timeframes = Array.isArray(d.timeframes) ? d.timeframes : []; // AI 在這則回覆指定的截圖時框（下一次檢查用）
    await runPineLoopCheck(st.id);
  } catch (err) {
    if (err?.name === 'AbortError') return; // 停止鍵已結束迴圈
    endPineLoop('error', err?.message || String(err));
  }
}

/** 檢查一輪：存版本 → 編譯錯誤 → （無錯）加到圖表、等待、截圖 → 送出自動回合 */
async function runPineLoopCheck(loopId) {
  const ac = new AbortController();
  pineLoopAbort = ac;
  setPineLoopBusy(true);
  const alive = () => Boolean(pineLoop && pineLoop.id === loopId && !ac.signal.aborted);
  try {
    await refreshChartContext();
    if (!alive()) return;
    const ctxStop = checkLoopContext(pineLoop, {
      enabled: prefs.pineLoopBack !== false,
      mode: activeMode,
      symbol: chartState.symbol,
    });
    if (ctxStop) return void endPineLoop(ctxStop);

    // 1. 讀程式碼  2. 編譯錯誤
    const code = await readFullPineCode();
    if (!alive()) return;
    const er = await execOnChart('pine_get_errors', {});
    if (!alive()) return;
    if (er.status !== 'ok') throw new Error(er.result?.error || '無法讀取編譯錯誤');
    const errors = Array.isArray(er.result?.errors) ? er.result.errors : [];
    const warnings = Array.isArray(er.result?.warnings) ? er.result.warnings : [];
    const before = pineLoop;
    // 程式碼改過、token 數卻和上一輪一模一樣：是還沒更新的舊標記，等加到圖表後再讀一次才算數
    const staleToken = errors.length > 0 && errors.every((e) => tokenCountFromErrors([e])) && errorsKey(errors) === before.lastErrorsKey;
    const dec = decideAfterCheck(before, { errors: staleToken ? [] : errors });
    pineLoop = { ...dec.state, versions: (dec.state.versions || 0) + 1 };
    const st = pineLoop;

    // 每一輪都存一個本機版本
    await addPineVersion(
      makeVersionEntry({
        code,
        symbol: chartState.symbol || st.symbol,
        round: st.round,
        errors,
        status: errors.length ? 'compile-error' : 'checking',
        loopId: st.id,
      })
    ).catch(() => {});
    if (!alive()) return;

    if (dec.action === 'stop') return void endPineLoop(dec.reason, dec.detail || '');
    const sendFix = async (errs, warns) => {
      const round = st.round + 1;
      // token 超量：記下實測值校正本機預檢，並把最大的函式放進修正提示
      const preflight = tokenCountFromErrors(errs) ? await recordTokenCount(code, errs).catch(() => null) : null;
      if (!alive()) return;
      const prompt = buildCompileFixPrompt({
        preflight,
        originalRequest: st.originalRequest,
        round,
        maxRounds: st.maxRounds,
        errors: errs,
        warnings: warns,
      });
      await sendPineLoopTurn('fix', prompt, null, ac);
    };
    if (dec.action === 'fix-errors') return void (await sendFix(errors, warnings));

    // 3. 沒有編譯錯誤：加到圖表 → 等圖表繪製 → 截圖 + 指標數值
    const add = await execOnChart('pine_add_to_chart', {});
    if (!alive()) return;
    const addInfo =
      add.status === 'ok' && add.result && typeof add.result === 'object'
        ? add.result
        : { clicked: false, reason: add.result?.error || '無法執行加到圖表' };
    await loopSleep(addInfo.clicked ? 2500 : 600, ac.signal);
    if (!alive()) return;
    // token 超量等錯誤要到加入圖表時才會出現：再讀一次，有錯就走修正，不拿去做截圖判斷
    const late = await execOnChart('pine_get_errors', {});
    if (!alive()) return;
    const lateOk = late.status === 'ok' && Array.isArray(late.result?.errors);
    const lateErrors = lateOk ? late.result.errors : staleToken ? errors : []; // 讀不到就沿用先前的 token 錯誤，不當作通過
    if (lateErrors.length) {
      const lateDec = decideAfterCheck(before, { errors: lateErrors }); // 用檢查前的狀態，才認得出「和上一輪相同的錯誤」
      pineLoop = { ...lateDec.state, versions: st.versions };
      if (lateDec.action === 'stop') return void endPineLoop(lateDec.reason, lateDec.detail || '');
      return void (await sendFix(lateErrors, Array.isArray(late.result?.warnings) ? late.result.warnings : []));
    }
    // 使用者開啟了自動儲存才存；確定加到圖表後也沒有錯誤才存（失敗不中斷迴圈）
    const saveInfo = prefs.pineAutoSave === true && addInfo.clicked && lateOk ? await maybeAutoSave(dec, () => autoSavePineScript(st)) : null; // 閘門在 pine-loop.js（有測試）
    if (!alive()) return;
    const { images: shotImages, shots } = await captureJudgeShots(st, ac, alive);
    if (!alive()) return;
    const shot = shotImages.length > 0;
    const sv = await execOnChart('get_all_study_values', {});
    if (!alive()) return;
    // 最終確認（已達上限）：同一輪號、只判斷不修正
    const final = Boolean(st.finalJudge);
    const prompt = buildScreenshotJudgePrompt({
      originalRequest: st.originalRequest,
      round: final ? st.round : st.round + 1,
      maxRounds: st.maxRounds,
      addToChart: addInfo,
      screenshotOk: shot,
      shots,
      save: saveInfo,
      studyValues: sv.status === 'ok' ? summarizeStudyValues(sv.result) : '',
      warnings,
      final,
    });
    await sendPineLoopTurn(final ? 'final' : 'judge', prompt, shot ? shotImages : null, ac);
  } finally {
    if (pineLoopAbort === ac) pineLoopAbort = null;
    if (pineLoopBusy && !pineLoopAbort) setPineLoopBusy(false);
  }
}

/** 自動儲存腳本到 TradingView（pine_save）；任何失敗都回傳 {saved:false, reason}，不丟錯 */
async function autoSavePineScript(st) {
  const name = autoScriptName(chartState.symbol || st?.symbol);
  try {
    const r = await execOnChart('pine_save', { name });
    if (r.status === 'ok' && r.result && typeof r.result === 'object') return r.result;
    return { saved: false, name, reason: r.result?.error || '無法執行儲存' };
  } catch (err) {
    return { saved: false, name, reason: err?.message || String(err) };
  }
}

/** 截一張目前圖表的圖（壓縮後的 dataUrl；失敗回傳 null） */
async function captureChartShot() {
  const cap = await chrome.runtime.sendMessage({ type: 'CAPTURE_CHART' }).catch(() => null);
  return cap?.ok && cap.dataUrl ? await compressImageDataUrl(cap.dataUrl).catch(() => null) : null;
}

/**
 * 截圖：AI 沒指定時框 → 只截目前時框（舊行為）。有指定 → 目前時框先截，其餘逐一切換（最多 3 次）後截圖，
 * 最後（含中止、出錯）一定用 finally 切回使用者原本的時框（1 次切回）。
 * 回傳 { images: dataUrl[], shots: [{tf, ok}] }；images 與 shots 中 ok 的項目順序一致。
 */
async function captureJudgeShots(st, ac, alive) {
  const origTf = String(chartState.interval || '').trim(); // 使用者原本的時框（切回用，原字串）
  const plan = origTf ? planScreenshotTimeframes(st.timeframes, origTf).slice(0, PINE_LOOP_MAX_TIMEFRAMES) : [];
  if (!plan.length) {
    const one = await captureChartShot();
    return { images: one ? [one] : [], shots: [] };
  }
  // 切換／截圖／finally 切回的邏輯在 pine-loop.js（captureTimeframeShots，有測試）；切換未 settled 的時框不截圖、標 ok:false
  return await captureTimeframeShots({
    plan,
    origTf,
    switchTo: (tf) => execOnChart('set_resolution', { resolution: tf }),
    capture: () => captureChartShot(),
    alive,
    wait: (ms) => loopSleep(ms, ac.signal),
    onRestoreFail: (tf) => showDrawToast(`無法自動切回原本的時框 ${tf}，請手動切回`, 'warn'),
  });
}

/** 送出一個自動回合（走一般 sendUserMessage：停止、歷史、保存都照常） */
async function sendPineLoopTurn(kind, prompt, images, ac) {
  if (!pineLoop || ac.signal.aborted) return;
  pineLoop = autoSendState(pineLoop, kind); // 'final' 不加輪數
  const st = pineLoop;
  st.pendingAuto = true;
  if (pineLoopAbort === ac) pineLoopAbort = null;
  setPineLoopBusy(false);
  await sendUserMessage(prompt, {
    overrideImages: Array.isArray(images) ? images : [],
    pineLoopAuto: true,
    displayText: buildAutoTurnLabel(kind, st.round, st.maxRounds),
  });
  // 回合沒有真的開始（例如 API 未設定、監控忙碌）→ 結束迴圈，避免卡住
  if (pineLoop && pineLoop.id === st.id && pineLoop.pendingAuto) endPineLoop('error', '自動檢查訊息無法送出');
}

// ── P5：Pine 版本紀錄（還原到編輯器／下載 .pine）──────────────
async function openPineVersions() {
  el.pineVersionsModal.hidden = false;
  await renderPineVersions();
}

async function renderPineVersions() {
  const list = await getPineVersions().catch(() => []);
  pineVersionsCache = list;
  if (!list.length) {
    el.pineVersionsList.innerHTML =
      '<div class="cp-pref-sub">目前沒有版本紀錄。開啟「🔁 自動檢查迴圈」後，AI 每次修改 Pine 程式碼都會自動存一份。</div>';
    return;
  }
  el.pineVersionsList.innerHTML = list
    .slice()
    .reverse()
    .map((v) => {
      const time = new Date(Number(v.createdAt) || 0).toLocaleString('zh-TW', { hour12: false });
      const status = VERSION_STATUS_TEXT[v.status] || String(v.status || '');
      const lines = String(v.code || '').split('\n').length;
      const errN = Array.isArray(v.errors) ? v.errors.length : 0;
      const id = escapeHtml(v.id);
      return `<div class="cp-pine-ver-item">
        <div class="cp-pine-ver-meta">
          <span>${escapeHtml(time)} · ${escapeHtml(shortSymbol(v.symbol) || '—')} · 第 ${escapeHtml(v.round)} 輪</span>
          <span class="cp-pine-ver-sub">${escapeHtml(status)} · ${lines} 行${errN ? ` · ${errN} 個編譯錯誤` : ''}</span>
        </div>
        <div class="cp-pine-ver-actions">
          <button type="button" class="cp-link-btn" data-ver-restore="${id}">還原</button>
          <button type="button" class="cp-link-btn" data-ver-download="${id}">下載 .pine</button>
        </div>
      </div>`;
    })
    .join('');
}

/** 還原：用既有的 pine_set_script 寫回編輯器（只改編輯器，不存到雲端） */
async function restorePineVersion(id) {
  const v = pineVersionsCache.find((x) => x && x.id === id);
  if (!v) return;
  if (isGenerating || pineLoopBusy) {
    showDrawToast('AI 正在執行中，請先停止或等它完成再還原', 'warn');
    return;
  }
  const when = new Date(Number(v.createdAt) || 0).toLocaleString('zh-TW', { hour12: false });
  if (!confirm(`要把 Pine 編輯器的程式碼還原成 ${when}（第 ${v.round} 輪）的版本嗎？\n只會改編輯器內容，不會存到 TradingView 雲端。`)) {
    return;
  }
  const res = await execOnChart('pine_set_script', { code: String(v.code || '') });
  if (res.status === 'ok') {
    showDrawToast('✓ 已還原到 Pine 編輯器（尚未加到圖表、也未存到雲端）', 'ok');
  } else {
    showDrawToast(`還原失敗：${res.result?.error || '無法寫入 Pine 編輯器'}`, 'warn');
  }
}

function downloadPineVersion(id) {
  const v = pineVersionsCache.find((x) => x && x.id === id);
  if (!v) return;
  downloadBlobFile(new Blob([String(v.code || '')], { type: 'text/plain;charset=utf-8' }), pineVersionFilename(v));
}

/** 回合結束後把沒插入的補充指令合併成一則訊息送出；無法送出時退回輸入框 */
async function sendQueuedFollowUp(items) {
  const { text, images, droppedImages } = combineItems(items);
  if (
    isGenerating ||
    monitor?.isBusy() ||
    isTuneRunning() ||
    !isEndpointConfigured(getActiveEndpoint(apiConfig)) ||
    totalImageBase64Bytes(images) > MAX_TOTAL_IMAGE_BYTES
  ) {
    restoreInjectItemsToComposer(items, '補充指令無法自動送出，已退回輸入框');
    return;
  }
  if (droppedImages > 0) {
    showDrawToast(`補充指令最多 ${MAX_IMAGES_PER_MESSAGE} 張圖片，已略過 ${droppedImages} 張`, 'warn');
  }
  try {
    await sendUserMessage(text, images.length ? { overrideImages: images } : {});
  } catch (err) {
    console.warn('[ChartPilot] 補充指令送出失敗', err);
    restoreInjectItemsToComposer(items, '補充指令送出失敗，已退回輸入框');
  }
}

function stopGeneration() {
  if (activeAbortController) {
    activeAbortController.abort();
  }
  // P4：檢查階段（加到圖表／等待／截圖）按停止 → 立即結束迴圈；回合中按停止由回合結束時判定為 stopped
  if (pineLoop && !isGenerating) endPineLoop('stopped');
}

async function regenerateFromUserMessage(msgId) {
  if (isGenerating) return;
  // 要在截斷對話之前擋下，否則舊回覆沒了、新的也送不出去
  const held = chartHeldNotice();
  if (held) {
    showComposerAlert(held);
    return;
  }
  restorePendingInjects();
  const idx = uiMessages.findIndex((m) => m.id === msgId && m.role === 'user');
  if (idx < 0) return;
  const target = uiMessages[idx];
  const promptText = target.llmText || target.text || '';
  const promptImages = msgImages(target);
  const promptFiles = Array.isArray(target.files) ? target.files : [];
  if (!promptText && promptImages.length === 0 && promptFiles.length === 0) return;

  // 截斷該則提問與其後的回覆，並重建對齊的 llmHistory
  const priorMsgs = uiMessages.slice(0, idx);
  uiMessages = priorMsgs;
  llmHistory = [];
  for (let k = 0; k < priorMsgs.length; k++) {
    const m = priorMsgs[k];
    if (m.role === 'user' && m.injectState === 'injected') {
      // 執行中插入的補充指令：接回前一則提問（與當時送出的歷史一致，不產生連續兩則 user）
      const prevUser = llmHistory[llmHistory.length - 1];
      if (prevUser?.role === 'user') {
        llmHistory = mergeInjectedIntoHistory(llmHistory, prevUser, m.text, msgImages(m));
      }
      continue;
    }
    if (m.role === 'user' && m.injectState === 'pending') continue;
    if (m.role === 'user') {
      // 被安全機制擋下的提問不放回歷史（否則之後每一輪都會再被擋）
      // 提問與回覆之間可能夾著中途補充的訊息
      const reply = priorMsgs.slice(k + 1).find((x) => x.role === 'ai' || !x.injectState);
      if (reply?.errCode === 'SAFEGUARD_FLAGGED') continue;
      llmHistory.push({
        role: 'user',
        // 自動檢查回合（P4）顯示的是標籤，送給模型的完整提示存在 llmText
        text: m.llmText || buildFilesPrompt(m.files, m.text || ''),
        images: msgImages(m).length ? msgImages(m) : undefined,
      });
    } else if (m.role === 'ai' && !m.failed && (m.historyText ?? m.text)) {
      llmHistory.push({
        role: 'assistant',
        text: m.historyText ?? m.text,
      });
    }
  }
  const retryOpts = {};
  if (promptImages.length) retryOpts.overrideImages = promptImages;
  if (promptFiles.length) retryOpts.overrideFiles = promptFiles;
  if (target.autoLoop) {
    // 自動檢查回合（P4）：用完整提示重送一次一般回合，泡泡保留短標籤；不以隱藏提示當原始需求開新迴圈
    retryOpts.autoLoopReplay = true;
    retryOpts.displayText = target.text || '';
  }
  await sendUserMessage(promptText, retryOpts);
}

function startNewChat() {
  if (pineLoop) endPineLoop('stopped');
  if (isGenerating) stopGeneration();
  sessionId = createId();
  sessionLastSymbol = '';
  uiMessages = [];
  llmHistory = [];
  attachedImages = [];
  attachedText = null;
  attachedFiles = [];
  editingTemplateId = null;
  activeTemplateCategory = 'pinned';
  templateSearchQuery = '';
  el.tplEditor.hidden = true;
  el.tplSearchInput.value = '';
  el.tplSearchClear.hidden = true;
  showComposerAlert('');
  // 舊對話中等待插入的補充指令不帶進新對話自動送出：退回輸入框
  restorePendingInjects();
  renderAttachmentBar();
  renderMessages();
  void renderTemplatesList();
}

// ── 8. 內嵌常用範本與歷史紀錄抽屜 ────────────────────────────
function getCategoryMap(mode = activeMode) {
  return mode === 'pine' ? PINE_TEMPLATE_CATEGORIES : TEMPLATE_CATEGORIES;
}

function syncTemplateTabsUi() {
  const isPine = activeMode === 'pine';
  const catMap = getCategoryMap();
  const validTabs = new Set(['pinned', 'all', ...Object.keys(catMap).filter((k) => k !== 'custom')]);
  if (!validTabs.has(activeTemplateCategory)) {
    activeTemplateCategory = 'pinned';
  }

  // 動態同步上方「新增範本」分類下拉選單
  if (el.tplCategorySelect) {
    el.tplCategorySelect.hidden = false;
    const prevVal = el.tplCategorySelect.value;
    const desiredKeys = Object.keys(catMap);
    const curKeys = Array.from(el.tplCategorySelect.options).map((o) => o.value);
    if (desiredKeys.join(',') !== curKeys.join(',')) {
      el.tplCategorySelect.innerHTML = desiredKeys
        .map((k) => `<option value="${k}">${escapeHtml(catMap[k])}</option>`)
        .join('');
    }
    el.tplCategorySelect.value = catMap[prevVal] ? prevVal : 'custom';
  }

  if (el.tplOpts) {
    el.tplOpts.hidden = isPine;
  }
  for (const btn of el.tplTabs.querySelectorAll('.cp-tpl-tab')) {
    const cat = btn.dataset.tplCat;
    const tabMode = btn.dataset.tplMode || 'both';
    btn.hidden = tabMode !== 'both' && tabMode !== activeMode;
    const isActive = cat === activeTemplateCategory;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
  }
}

function fillTemplateIntoInput(tpl) {
  el.tplEditor.hidden = true;
  el.promptInput.value = tpl.body;
  autoResizePrompt();
  el.promptInput.focus();
  const len = el.promptInput.value.length;
  el.promptInput.setSelectionRange(len, len);
}

async function executeTemplate(tpl) {
  if (isGenerating) return;
  const held = chartHeldNotice();
  if (held) {
    showComposerAlert(held);
    return;
  }
  el.tplEditor.hidden = true;
  const isCopilot = activeMode === 'copilot';

  // F3 前置動作 1：畫圖前先清除舊 AI 繪圖（只刪 AI 圖，不動使用者原圖）
  // P8 D2：清除在回合工具清單之外，要告訴回合結束的自動保留「已先清除」→ 以圖上為準取代存檔
  let drawingsPreCleared = false;
  if (isCopilot && tpl.clearAiBefore && chartState.connected) {
    const clr = await execOnChart('clear_ai_drawings', {}).catch(() => null);
    drawingsPreCleared = clr?.status === 'ok';
  }

  // F3 前置動作 2：執行前自動擷取圖表截圖
  let overrideImages = null;
  if (isCopilot && tpl.autoCapture) {
    showComposerAlert('');
    const res = await chrome.runtime.sendMessage({ type: 'CAPTURE_CHART' });
    if (!res?.ok || !res.dataUrl) {
      showComposerAlert(res?.error || '無法擷取圖表畫面，請確認 TradingView 圖表分頁已打開。');
      return;
    }
    const shot = await compressImageDataUrl(res.dataUrl);
    if (!shot) return;
    overrideImages = [shot];
  }

  const sendOpts = overrideImages ? { overrideImages } : {};
  if (drawingsPreCleared) sendOpts.drawingsPreCleared = true;
  await sendUserMessage(tpl.body, sendOpts);

  // F3 後置動作 3（autoSaveLocal）：sendUserMessage 的 finally 已呼叫 autoSaveAiDrawingsAfterTurn，
  // 每個畫過圖的回合都會自動存本機（且與已存的合併），這裡不再重複存一次。
  // （原本此處呼叫一個未定義的函式會丟 ReferenceError。）
}

// F4：對話進行中於輸入框上方顯示釘選範本快捷列
async function renderPinnedBar() {
  if (!el.pinnedBar) return;
  if (uiMessages.length === 0) {
    el.pinnedBar.hidden = true;
    el.pinnedBar.innerHTML = '';
    return;
  }
  const list = await getTemplates(activeMode);
  const pinned = list.filter((t) => t.pinned);
  if (pinned.length === 0) {
    el.pinnedBar.hidden = true;
    el.pinnedBar.innerHTML = '';
    return;
  }

  el.pinnedBar.innerHTML = '';
  for (const tpl of pinned) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'cp-pinned-chip';
    chip.disabled = isGenerating;
    chip.title = tpl.body;
    chip.innerHTML = `<span class="cp-pinned-chip-star">★</span><span>${escapeHtml(tpl.name)}</span>`;
    chip.addEventListener('click', () => {
      void executeTemplate(tpl);
    });
    el.pinnedBar.appendChild(chip);
  }
  el.pinnedBar.hidden = false;
}

async function renderTemplatesList() {
  syncTemplateTabsUi();
  const list = await getTemplates(activeMode);
  const query = templateSearchQuery.trim().toLowerCase();
  const isPine = activeMode === 'pine';
  const catMap = getCategoryMap();

  const filtered = list.filter((tpl) => {
    if (activeTemplateCategory === 'pinned') {
      if (!tpl.pinned) return false;
    } else if (activeTemplateCategory !== 'all') {
      if (tpl.category !== activeTemplateCategory) return false;
    }
    if (!query) return true;
    const catLabel = catMap[tpl.category] || '';
    return (
      tpl.name.toLowerCase().includes(query) ||
      tpl.body.toLowerCase().includes(query) ||
      catLabel.toLowerCase().includes(query)
    );
  });

  el.tplList.innerHTML = '';
  if (list.length === 0) {
    el.tplList.innerHTML = '<div class="cp-empty-note">尚無範本，點擊右上角「+ 新增範本」建立專屬指令。</div>';
    void renderPinnedBar();
    return;
  }
  if (filtered.length === 0) {
    const emptyMsg = activeTemplateCategory === 'pinned' && !query
      ? '尚未釘選任何範本，可點擊範本旁的「☆」加入常用釘選。'
      : '找不到符合條件的範本，請調整分類頁籤或搜尋關鍵字。';
    el.tplList.innerHTML = `<div class="cp-empty-note">${emptyMsg}</div>`;
    void renderPinnedBar();
    return;
  }

  for (const tpl of filtered) {
    const item = document.createElement('div');
    item.className = 'cp-drawer-item cp-tpl-card';
    item.dataset.tplId = tpl.id;

    // 原地編輯模式：直接在該張卡片位置展開編輯輸入框
    if (editingTemplateId === tpl.id) {
      item.classList.remove('cp-tpl-card');
      const curCat = catMap[tpl.category] ? tpl.category : 'custom';
      const catOptionsHtml = Object.entries(catMap)
        .map(([k, label]) => `<option value="${k}" ${curCat === k ? 'selected' : ''}>${escapeHtml(label)}</option>`)
        .join('');
      const catSelectHtml = `<select class="cp-input cp-tpl-cat-select" data-ie-cat aria-label="範本分類">${catOptionsHtml}</select>`;
      const optsHtml = !isPine
        ? `<div class="cp-tpl-opts">
             <label class="cp-tpl-opt-check">
               <input type="checkbox" data-ie-clear ${tpl.clearAiBefore ? 'checked' : ''} />
               <span>執行前先清除舊 AI 繪圖</span>
             </label>
             <label class="cp-tpl-opt-check">
               <input type="checkbox" data-ie-capture ${tpl.autoCapture ? 'checked' : ''} />
               <span>執行前自動擷取圖表截圖</span>
             </label>
             <label class="cp-tpl-opt-check">
               <input type="checkbox" data-ie-save ${tpl.autoSaveLocal ? 'checked' : ''} />
               <span>執行後自動將 AI 繪圖存到本機</span>
             </label>
           </div>`
        : '';
      item.innerHTML = `
        <div class="cp-tpl-inline-edit">
          <div class="cp-tpl-editor-row">
            <input type="text" class="cp-input" data-ie-name value="${escapeHtml(tpl.name)}" placeholder="範本標題" />
            ${catSelectHtml}
          </div>
          <textarea class="cp-textarea" rows="4" data-ie-body placeholder="輸入要傳給 AI 的完整指令內容…">${escapeHtml(tpl.body)}</textarea>
          ${optsHtml}
          <div class="cp-tpl-editor-btns">
            <button type="button" class="cp-btn-ghost cp-btn-sm" data-ie-cancel>取消</button>
            <button type="button" class="cp-btn-primary cp-btn-sm" data-ie-submit>儲存變更</button>
          </div>
        </div>
      `;
      item.querySelector('[data-ie-cancel]').addEventListener('click', () => {
        editingTemplateId = null;
        void renderTemplatesList();
      });
      item.querySelector('[data-ie-submit]').addEventListener('click', async () => {
        const name = item.querySelector('[data-ie-name]').value.trim() || '自訂指令範本';
        const body = item.querySelector('[data-ie-body]').value.trim();
        if (!body) return;
        const catEl = item.querySelector('[data-ie-cat]');
        const category = catEl && catMap[catEl.value] ? catEl.value : 'custom';
        const clearAiBefore = !isPine && Boolean(item.querySelector('[data-ie-clear]')?.checked);
        const autoCapture = !isPine && Boolean(item.querySelector('[data-ie-capture]')?.checked);
        const autoSaveLocal = !isPine && Boolean(item.querySelector('[data-ie-save]')?.checked);
        const next = list.map((t) => (t.id === tpl.id
          ? { ...t, name, body, category, clearAiBefore, autoCapture, autoSaveLocal }
          : t));
        editingTemplateId = null;
        await saveTemplates(activeMode, next);
        await renderTemplatesList();
      });
      el.tplList.appendChild(item);
      requestAnimationFrame(() => {
        item.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        const nameInput = item.querySelector('[data-ie-name]');
        if (nameInput) nameInput.focus();
      });
      continue;
    }

    const catLabel = catMap[tpl.category] || '自訂';
    const badgeHtml = `<span class="cp-tpl-badge">${escapeHtml(catLabel)}</span>`;
    const optBadges = !isPine
      ? [
          tpl.clearAiBefore ? '<span class="cp-tpl-badge cp-tpl-badge-cap" title="執行前先清除舊 AI 繪圖">🧹 清舊圖</span>' : '',
          tpl.autoCapture ? '<span class="cp-tpl-badge cp-tpl-badge-cap" title="執行前自動擷取圖表畫面">📷 截圖</span>' : '',
          tpl.autoSaveLocal ? '<span class="cp-tpl-badge cp-tpl-badge-cap" title="執行後自動將 AI 繪圖存到本機">💾 存本機</span>' : '',
        ].join('')
      : '';
    item.innerHTML = `
      <div class="cp-tpl-drag-handle" title="拖曳調整排序" aria-label="拖曳調整排序">
        <svg viewBox="0 0 12 20" fill="currentColor" width="10" height="16" aria-hidden="true">
          <circle cx="3.5" cy="4" r="1.3"/><circle cx="8.5" cy="4" r="1.3"/>
          <circle cx="3.5" cy="10" r="1.3"/><circle cx="8.5" cy="10" r="1.3"/>
          <circle cx="3.5" cy="16" r="1.3"/><circle cx="8.5" cy="16" r="1.3"/>
        </svg>
      </div>
      <div class="cp-tpl-card-main">
        <div class="cp-drawer-item-top">
          <div class="cp-drawer-item-heading">
            <button type="button" class="cp-icon-btn cp-tpl-pin-btn ${tpl.pinned ? 'pinned' : ''}" data-pin-tpl="${tpl.id}" title="${tpl.pinned ? '取消釘選' : '釘選範本'}" aria-label="${tpl.pinned ? '取消釘選' : '釘選範本'}">${tpl.pinned ? '★' : '☆'}</button>
            <button type="button" class="cp-drawer-item-title cp-tpl-title-btn" data-run-tpl="${tpl.id}" title="${escapeHtml(tpl.name)}">${escapeHtml(tpl.name)}</button>
          </div>
          <div class="cp-drawer-item-acts">
            ${badgeHtml}${optBadges}
            <button type="button" class="cp-icon-btn" data-fill-tpl="${tpl.id}" title="填入輸入框微調" aria-label="填入輸入框微調">
              <svg viewBox="0 0 24 24" fill="none" width="14" height="14" aria-hidden="true">
                <path d="M12 3v11m0 0l-4-4m4 4l4-4" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>
                <path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
            <button type="button" class="cp-icon-btn" data-edit-tpl="${tpl.id}" title="編輯範本" aria-label="編輯範本">
              <svg viewBox="0 0 24 24" fill="none" width="14" height="14" aria-hidden="true">
                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
                <path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
            <button type="button" class="cp-icon-btn" data-dup-tpl="${tpl.id}" title="複製範本" aria-label="複製範本">
              <svg viewBox="0 0 24 24" fill="none" width="14" height="14" aria-hidden="true">
                <rect x="9" y="9" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.8"/>
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
              </svg>
            </button>
            <button type="button" class="cp-icon-btn cp-icon-btn-danger" data-del-tpl="${tpl.id}" title="刪除範本" aria-label="刪除範本">
              <svg viewBox="0 0 24 24" fill="none" width="14" height="14" aria-hidden="true">
                <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6h14z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
          </div>
        </div>
        <div class="cp-drawer-item-body">${escapeHtml(tpl.body)}</div>
      </div>
    `;

    // F9：左側垂直置中拖曳手把排序
    const handle = item.querySelector('.cp-tpl-drag-handle');
    handle.addEventListener('mousedown', () => { item.draggable = true; });
    handle.addEventListener('mouseup', () => { item.draggable = false; });
    item.addEventListener('dragstart', (e) => {
      draggingTemplateId = tpl.id;
      item.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', tpl.id);
      }
    });
    item.addEventListener('dragend', () => {
      item.draggable = false;
      draggingTemplateId = null;
      item.classList.remove('dragging');
      for (const elCard of el.tplList.querySelectorAll('.cp-tpl-card')) {
        elCard.classList.remove('cp-drag-over-top', 'cp-drag-over-bottom');
      }
    });
    item.addEventListener('dragover', (e) => {
      if (!draggingTemplateId || draggingTemplateId === tpl.id) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      const rect = item.getBoundingClientRect();
      const isTopHalf = e.clientY < rect.top + rect.height / 2;
      item.classList.toggle('cp-drag-over-top', isTopHalf);
      item.classList.toggle('cp-drag-over-bottom', !isTopHalf);
    });
    item.addEventListener('dragleave', () => {
      item.classList.remove('cp-drag-over-top', 'cp-drag-over-bottom');
    });
    item.addEventListener('drop', async (e) => {
      e.preventDefault();
      const placeBefore = item.classList.contains('cp-drag-over-top');
      item.classList.remove('cp-drag-over-top', 'cp-drag-over-bottom');
      const sourceId = draggingTemplateId || e.dataTransfer?.getData('text/plain');
      if (!sourceId || sourceId === tpl.id) return;
      const fromIdx = list.findIndex((x) => x.id === sourceId);
      const targetIdx = list.findIndex((x) => x.id === tpl.id);
      if (fromIdx < 0 || targetIdx < 0) return;
      const next = [...list];
      const [moved] = next.splice(fromIdx, 1);
      let insertIdx = next.findIndex((x) => x.id === tpl.id);
      if (!placeBefore) insertIdx += 1;
      next.splice(insertIdx, 0, moved);
      await saveTemplates(activeMode, next);
      await renderTemplatesList();
    });

    item.querySelector(`[data-pin-tpl="${tpl.id}"]`).addEventListener('click', async () => {
      const next = list.map((x) => (x.id === tpl.id ? { ...x, pinned: !x.pinned } : x));
      await saveTemplates(activeMode, next);
      await renderTemplatesList();
    });
    item.querySelector(`[data-run-tpl="${tpl.id}"]`).addEventListener('click', () => {
      void executeTemplate(tpl);
    });
    item.querySelector(`[data-fill-tpl="${tpl.id}"]`).addEventListener('click', () => {
      fillTemplateIntoInput(tpl);
    });
    item.querySelector(`[data-edit-tpl="${tpl.id}"]`).addEventListener('click', () => {
      el.tplEditor.hidden = true;
      editingTemplateId = tpl.id;
      void renderTemplatesList();
    });
    item.querySelector(`[data-dup-tpl="${tpl.id}"]`).addEventListener('click', async () => {
      const copy = {
        ...tpl,
        id: `tpl_${createId()}`,
        name: `${tpl.name} (副本)`,
      };
      const idx = list.findIndex((x) => x.id === tpl.id);
      const next = [...list];
      next.splice(idx + 1, 0, copy);
      el.tplEditor.hidden = true;
      editingTemplateId = copy.id;
      await saveTemplates(activeMode, next);
      await renderTemplatesList();
    });
    item.querySelector(`[data-del-tpl="${tpl.id}"]`).addEventListener('click', async () => {
      const next = list.filter((x) => x.id !== tpl.id);
      await saveTemplates(activeMode, next);
      await renderTemplatesList();
    });
    el.tplList.appendChild(item);
  }
  void renderPinnedBar();
}

function inferSessionLastSymbol(s) {
  if (s?.lastSymbol) return String(s.lastSymbol).trim();
  const msgs = Array.isArray(s?.uiMessages) ? s.uiMessages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const tools = Array.isArray(msgs[i]?.tools) ? msgs[i].tools : [];
    for (let j = tools.length - 1; j >= 0; j -= 1) {
      const t = tools[j];
      const sym = t?.args?.symbol || t?.result?.symbol || t?.result?.newSymbol;
      if (typeof sym === 'string' && sym.trim()) return sym.trim();
    }
  }
  return '';
}

async function openHistoryDrawer() {
  historySearchQuery = '';
  historySymbolFilter = 'all';
  if (el.historySearchInput) el.historySearchInput.value = '';
  if (el.historySearchClear) el.historySearchClear.hidden = true;
  await renderHistoryList();
  el.historyDrawer.hidden = false;
}

async function renderHistoryList() {
  const sessions = await getSessions();
  const enriched = sessions.map((s) => {
    const lastSym = inferSessionLastSymbol(s);
    const shortSym = lastSym ? shortSymbol(lastSym) : '';
    return { s, lastSym, shortSym };
  });

  // 動態產生商品篩選膠囊（全部 + 各不重複商品）
  const uniqueSyms = [];
  const seenSyms = new Set();
  for (const item of enriched) {
    if (item.shortSym && !seenSyms.has(item.shortSym)) {
      seenSyms.add(item.shortSym);
      uniqueSyms.push(item.shortSym);
    }
  }
  if (historySymbolFilter !== 'all' && !seenSyms.has(historySymbolFilter)) {
    historySymbolFilter = 'all';
  }
  if (el.historySymChips) {
    if (uniqueSyms.length > 0) {
      el.historySymChips.hidden = false;
      el.historySymChips.innerHTML = [
        `<button type="button" class="cp-tpl-tab ${historySymbolFilter === 'all' ? 'active' : ''}" data-his-sym="all" role="tab" aria-selected="${historySymbolFilter === 'all'}">全部</button>`,
        ...uniqueSyms.map((sym) => {
          const active = historySymbolFilter === sym;
          return `<button type="button" class="cp-tpl-tab ${active ? 'active' : ''}" data-his-sym="${escapeHtml(sym)}" role="tab" aria-selected="${active}">${escapeHtml(sym)}</button>`;
        }),
      ].join('');
    } else {
      el.historySymChips.hidden = true;
      el.historySymChips.innerHTML = '';
    }
  }

  const query = historySearchQuery.trim().toLowerCase();
  const filtered = enriched.filter(({ s, lastSym, shortSym }) => {
    if (historySymbolFilter !== 'all' && shortSym !== historySymbolFilter) return false;
    if (!query) return true;
    const titleMatch = (s.title || '').toLowerCase().includes(query);
    const symMatch = lastSym.toLowerCase().includes(query) || shortSym.toLowerCase().includes(query);
    const modeMatch = (s.mode === 'pine' ? 'pine 工作室' : '圖表 copilot').includes(query);
    const msgMatch = Array.isArray(s.uiMessages) && s.uiMessages.some((m) => (m?.text || '').toLowerCase().includes(query));
    return titleMatch || symMatch || modeMatch || msgMatch;
  });

  el.historyList.innerHTML = '';
  if (sessions.length === 0) {
    el.historyList.innerHTML = '<div class="cp-empty-note">目前尚無儲存的對話紀錄。</div>';
    return;
  }
  if (filtered.length === 0) {
    el.historyList.innerHTML = '<div class="cp-empty-note">找不到符合條件的歷史對話，請調整商品篩選或搜尋關鍵字。</div>';
    return;
  }

  for (const { s, lastSym, shortSym } of filtered) {
    const item = document.createElement('div');
    item.className = 'cp-drawer-item';
    const dateStr = s.updatedAt ? new Date(s.updatedAt).toLocaleString('zh-TW', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    const symMeta = shortSym ? ` · ${escapeHtml(shortSym)}` : '';
    item.innerHTML = `
      <div class="cp-drawer-item-top">
        <span class="cp-drawer-item-title">${escapeHtml(s.title || '未命名對話')}</span>
        <div class="cp-drawer-item-acts">
          <button type="button" class="cp-btn-ghost cp-btn-sm" data-load-ses="${s.id}">開啟</button>
          <button type="button" class="cp-icon-btn" data-del-ses="${s.id}" title="刪除">🗑</button>
        </div>
      </div>
      <div class="cp-drawer-item-body">${s.mode === 'pine' ? 'Pine 工作室' : '圖表 Copilot'}${symMeta} · ${escapeHtml(dateStr)}</div>
    `;
    item.querySelector(`[data-load-ses="${s.id}"]`).addEventListener('click', async () => {
      // 開啟舊對話會切換商品，調參途中不可以
      if (isTuneRunning()) return showDrawToast(chartHeldNotice(), 'warn');
      if (pineLoop) endPineLoop('stopped');
      if (isGenerating) stopGeneration();
      restorePendingInjects();
      // 市場監控紀錄由監控器獨佔寫入；開啟後繼續對話會另存成新對話，避免混進監控紀錄
      sessionId = s.id === MONITOR_SESSION_ID ? createId() : s.id;
      sessionLastSymbol = lastSym;
      activeMode = s.mode === 'pine' ? 'pine' : 'copilot';
      uiMessages = Array.isArray(s.uiMessages) ? s.uiMessages : [];
      llmHistory = Array.isArray(s.llmHistory) ? s.llmHistory : [];
      el.historyDrawer.hidden = true;
      renderWelcomeAndMode();
      renderMessages();
      scrollToBottom(true);

      // 自動切換回該歷史對話最後使用的商品
      if (lastSym) {
        await refreshChartContext();
        if (chartState.connected && chartState.symbol !== lastSym) {
          const res = await execOnChart('change_symbol', { symbol: lastSym }).catch(() => null);
          if (res?.status === 'ok') {
            await refreshChartContext();
            showDrawToast(`✓ 已自動切換回該對話最後商品：${shortSymbol(lastSym)}`, 'ok');
          }
        }
      }
    });
    item.querySelector(`[data-del-ses="${s.id}"]`).addEventListener('click', async () => {
      await deleteSession(s.id);
      if (s.id === sessionId) startNewChat();
      await renderHistoryList();
    });
    el.historyList.appendChild(item);
  }
}

// ── 9. 中文語音輸入 (Web Speech API) ─────────────────────────
function toggleVoiceInput() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    showComposerAlert('此瀏覽器環境不支援原生語音辨識。');
    return;
  }
  if (isListening && speechRec) {
    speechRec.stop();
    return;
  }

  showComposerAlert('');
  speechRec = new SpeechRecognition();
  speechRec.lang = 'zh-TW';
  speechRec.interimResults = true;
  speechRec.continuous = false;

  const baseText = el.promptInput.value.trim();

  speechRec.onstart = () => {
    isListening = true;
    el.voiceBtn.classList.add('listening');
    el.voiceBtn.title = '正在聆聽…點擊即可停止';
  };

  speechRec.onresult = (event) => {
    let transcript = '';
    for (let i = 0; i < event.results.length; i++) {
      transcript += event.results[i][0].transcript;
    }
    el.promptInput.value = baseText ? `${baseText} ${transcript}` : transcript;
    autoResizePrompt();
  };

  speechRec.onerror = (event) => {
    if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
      showComposerAlert('需要麥克風權限，正在為您開啟授權頁面…');
      chrome.runtime.sendMessage({ type: 'OPEN_MIC_PERMISSION' }).catch(() => {});
    } else if (event.error !== 'no-speech' && event.error !== 'aborted') {
      showComposerAlert(`語音辨識錯誤：${event.error}`);
    }
  };

  speechRec.onend = () => {
    isListening = false;
    el.voiceBtn.classList.remove('listening');
    el.voiceBtn.title = '中文語音輸入';
  };

  try {
    speechRec.start();
  } catch (_) {}
}

// ── 10. 事件綁定與初始化 ─────────────────────────────────────
function bindEvents() {
  // 極簡模式與主題切換
  el.minimalToggleBtn?.addEventListener('click', () => void handleToggleMinimalMode());
  el.themeToggleBtn.addEventListener('click', () => void handleToggleTheme());

  // AI 繪圖工具列
  el.saveTvBtn.addEventListener('click', () => void handleSaveToTvCloud());
  el.saveLocalBtn.addEventListener('click', () => void handleSaveToLocal());
  el.loadLocalBtn.addEventListener('click', () => void handleLoadFromLocal());
  el.clearAiBtn.addEventListener('click', () => void handleClearAiDrawings());
  el.drawToast.addEventListener('click', () => {
    el.drawToast.hidden = true;
  });

  // 設定彈窗（API 連線 ＋ 外觀與個人設定）
  el.apiPillBtn.addEventListener('click', () => openSettingsModal('api'));
  el.openSettingsBtn.addEventListener('click', () => openSettingsModal('api'));
  el.calloutOpenApi.addEventListener('click', () => openSettingsModal('api'));
  el.profileBtn.addEventListener('click', () => openSettingsModal('personal'));
  el.settingsCloseBtn.addEventListener('click', closeSettingsModal);
  el.checkUpdateBtn?.addEventListener('click', () => void runUpdateCheck(true));
  el.updateNoticeLink?.addEventListener('click', (e) => {
    const href = el.updateNoticeLink.href;
    if (chrome.tabs?.create && href.startsWith('https://github.com/')) {
      e.preventDefault();
      void chrome.tabs.create({ url: href });
    }
  });
  el.settingsModal.addEventListener('click', (e) => {
    if (e.target === el.settingsModal) closeSettingsModal();
  });

  el.stabApi.addEventListener('click', () => switchSettingsTab('api'));
  el.stabPersonal.addEventListener('click', () => switchSettingsTab('personal'));

  // 對話框字體大小即時預覽
  el.chatFontPresets.querySelectorAll('.cp-font-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!draftPersonal) return;
      draftPersonal.chatFontSize = Number(btn.dataset.size) || 13;
      renderPersonalSettingsDraft();
    });
  });

  el.chatFontSlider.addEventListener('input', () => {
    if (!draftPersonal) return;
    draftPersonal.chatFontSize = Number(el.chatFontSlider.value) || 13;
    renderPersonalSettingsDraft();
  });

  // 介面字體大小即時預覽
  el.uiFontPresets.querySelectorAll('.cp-font-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!draftPersonal) return;
      draftPersonal.uiFontSize = Number(btn.dataset.size) || 12;
      renderPersonalSettingsDraft();
    });
  });

  el.uiFontSlider.addEventListener('input', () => {
    if (!draftPersonal) return;
    draftPersonal.uiFontSize = Number(el.uiFontSlider.value) || 12;
    renderPersonalSettingsDraft();
  });

  // 主色切換（預設色塊／自訂調色盤／還原預設藍）
  el.accentColors.querySelectorAll('.cp-color-swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!draftPersonal) return;
      draftPersonal.accentColor = safeAvatarColor(btn.dataset.accent);
      renderPersonalSettingsDraft();
    });
  });

  el.accentCustom.addEventListener('input', () => {
    if (!draftPersonal) return;
    draftPersonal.accentColor = safeAvatarColor(el.accentCustom.value);
    renderPersonalSettingsDraft();
  });

  el.accentResetBtn.addEventListener('click', () => {
    if (!draftPersonal) return;
    draftPersonal.accentColor = '#2962ff';
    renderPersonalSettingsDraft();
  });

  // 重新開啟新手引導精靈
  el.replayOnboardingBtn.addEventListener('click', () => {
    closeSettingsModal();
    openOnboarding();
  });

  // 新手引導精靈事件
  el.obNameInput.addEventListener('input', () => {
    if (!obDraft) return;
    obDraft.userName = el.obNameInput.value.slice(0, 30);
  });

  el.obChatFontPresets.querySelectorAll('.cp-font-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!obDraft) return;
      obDraft.chatFontSize = Number(btn.dataset.size) || 13;
      renderOnboardingStep1();
    });
  });

  el.obUiFontPresets.querySelectorAll('.cp-font-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!obDraft) return;
      obDraft.uiFontSize = Number(btn.dataset.size) || 12;
      renderOnboardingStep1();
    });
  });

  el.obAccentColors.querySelectorAll('.cp-color-swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!obDraft) return;
      obDraft.accentColor = safeAvatarColor(btn.dataset.accent);
      renderOnboardingStep1();
    });
  });
  if (el.obAvatarEmojis) {
    el.obAvatarEmojis.querySelectorAll('.cp-emoji-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!obDraft) return;
        obDraft.avatarTouched = true;
        const type = btn.dataset.avatarType;
        if (type === 'image' && btn.dataset.avatarSrc) {
          obDraft.userAvatar = { type: 'image', value: btn.dataset.avatarSrc, color: obDraft.userAvatar?.color || '#2962ff' };
        } else if (type === 'emoji') {
          obDraft.userAvatar = { type: 'emoji', value: btn.dataset.emoji || '📈', color: obDraft.userAvatar?.color || '#2962ff' };
        } else {
          obDraft.userAvatar = { type: 'initial', value: '', color: obDraft.userAvatar?.color || '#2962ff' };
        }
        renderOnboardingStep1();
      });
    });
  }

  el.obProviderTabs.querySelectorAll('.cp-provider-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      syncOnboardingApiDraft();
      renderOnboardingProvider(btn.dataset.provider);
    });
  });

  el.obToggleKeyVis.addEventListener('click', () => {
    const isPwd = el.obApiKeyInput.type === 'password';
    el.obApiKeyInput.type = isPwd ? 'text' : 'password';
    el.obToggleKeyVis.textContent = isPwd ? '隱藏' : '顯示';
  });

  el.obNextBtn.addEventListener('click', () => void handleOnboardingNext());
  el.obBackBtn.addEventListener('click', () => {
    syncOnboardingApiDraft();
    renderOnboardingStep1();
    setOnboardingStep(1);
  });
  el.obTestBtn.addEventListener('click', () => void handleOnboardingTestApi());
  el.obFinishBtn.addEventListener('click', () => void handleOnboardingFinish());
  el.obSkipBtn.addEventListener('click', () => void handleOnboardingSkip());
  el.obLaterBtn.addEventListener('click', () => void handleOnboardingSkip());

  // 使用者稱呼即時預覽
  el.userNameInput.addEventListener('input', () => {
    if (!draftPersonal) return;
    draftPersonal.userName = el.userNameInput.value.slice(0, 30);
    el.avatarPreviewName.textContent = getUserDisplayName(draftPersonal.userName);
    renderAvatarIntoElement(el.avatarPreview, draftPersonal.userAvatar, draftPersonal.userName);
  });

  // 頭像底色切換
  el.avatarColors.querySelectorAll('.cp-color-swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!draftPersonal) return;
      const color = safeAvatarColor(btn.dataset.color);
      if (draftPersonal.userAvatar.type === 'image') {
        draftPersonal.userAvatar = { type: 'initial', value: '', color };
      } else {
        draftPersonal.userAvatar = { ...draftPersonal.userAvatar, color };
      }
      renderPersonalSettingsDraft();
    });
  });

  // 文字縮寫／內建 Emoji 頭像切換
  if (el.avatarColorCustom) {
    el.avatarColorCustom.addEventListener('input', () => {
      if (!draftPersonal) return;
      draftPersonal.userAvatar = {
        ...(draftPersonal.userAvatar || { type: 'initial', value: '' }),
        color: safeAvatarColor(el.avatarColorCustom.value),
      };
      renderPersonalSettingsDraft();
    });
  }

  el.avatarEmojis.querySelectorAll('.cp-emoji-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!draftPersonal) return;
      const color = safeAvatarColor(draftPersonal.userAvatar?.color);
      if (btn.dataset.avatarType === 'image' && btn.dataset.avatarSrc) {
        draftPersonal.userAvatar = { type: 'image', value: btn.dataset.avatarSrc, color };
      } else if (btn.dataset.avatarType === 'emoji' && btn.dataset.emoji) {
        draftPersonal.userAvatar = { type: 'emoji', value: btn.dataset.emoji, color };
      } else {
        draftPersonal.userAvatar = { type: 'initial', value: '', color };
      }
      renderPersonalSettingsDraft();
    });
  });

  // 自訂上傳頭像圖片（自動裁切置中壓縮至 128x128）
  el.avatarUploadBtn.addEventListener('click', () => el.avatarFileInput.click());
  el.avatarFileInput.addEventListener('change', () => {
    const file = el.avatarFileInput.files?.[0];
    el.avatarFileInput.value = '';
    if (!file || !file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = async () => {
      if (!draftPersonal || typeof reader.result !== 'string') return;
      const cropped = await cropAvatarImageToDataUrl(reader.result, 128);
      draftPersonal.userAvatar = {
        type: 'image',
        value: cropped,
        color: safeAvatarColor(draftPersonal.userAvatar?.color),
      };
      renderPersonalSettingsDraft();
    };
    reader.readAsDataURL(file);
  });

  // 還原預設頭像
  el.avatarResetBtn.addEventListener('click', () => {
    if (!draftPersonal) return;
    draftPersonal.userAvatar = { type: 'initial', value: '', color: '#2962ff' };
    renderPersonalSettingsDraft();
  });

  el.providerTabs.querySelectorAll('.cp-provider-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      syncCurrentProviderDraftFromInputs();
      renderSettingsModalProvider(btn.dataset.provider);
    });
  });

  el.modeToggle.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => setMode(btn.dataset.mode));
  });
  el.cliVendor.addEventListener('change', () => {
    // 換廠商：先把目前廠商的模型／強度存進暫存，再畫新廠商自己的設定（不清掉任何一方）
    syncCurrentProviderDraftFromInputs();
    renderSettingsModalProvider('cli');
  });
  el.cliModel.addEventListener('change', () => {
    el.cliModelCustom.hidden = el.cliModel.value !== CLI_CUSTOM_MODEL;
    if (!el.cliModelCustom.hidden) el.cliModelCustom.focus();
  });
  el.cliUpdateBtn.addEventListener('click', () => { void handleCliUpdate(); });
  el.cliUpdateCheck.addEventListener('click', () => { void handleCliVersionCheck(); });
  el.cliAccountRefresh.addEventListener('click', () => { void loadCliAccount(); });
  el.cliUpdateCopy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(el.cliUpdateCmd.value);
      el.cliUpdateCopy.textContent = '已複製';
    } catch (_) {
      el.cliUpdateCmd.select();
      el.cliUpdateCopy.textContent = '請按 Ctrl+C';
    }
    setTimeout(() => { el.cliUpdateCopy.textContent = '複製'; }, 1500);
  });
  el.cliCopy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(el.cliInstall.value);
      el.cliCopy.textContent = '已複製';
    } catch (_) {
      el.cliInstall.select();
      el.cliCopy.textContent = '請按 Ctrl+C';
    }
    setTimeout(() => { el.cliCopy.textContent = '複製'; }, 1500);
  });

  el.protocolSelect.addEventListener('change', updateResolvedUrlPreview);
  el.baseUrlInput.addEventListener('input', updateResolvedUrlPreview);
  el.modelInput.addEventListener('input', updateResolvedUrlPreview);

  el.resetUrlBtn.addEventListener('click', () => {
    const preset = PROVIDER_PRESETS[draftApiConfig?.activeProvider] || PROVIDER_PRESETS.custom;
    el.baseUrlInput.value = preset.defaultBaseUrl;
    el.protocolSelect.value = preset.protocol;
    updateResolvedUrlPreview();
  });

  el.toggleKeyVis.addEventListener('click', () => {
    const isPwd = el.apiKeyInput.type === 'password';
    el.apiKeyInput.type = isPwd ? 'text' : 'password';
    el.toggleKeyVis.textContent = isPwd ? '隱藏' : '顯示';
  });

  el.tempSlider.addEventListener('input', () => {
    el.tempVal.textContent = Number(el.tempSlider.value).toFixed(1);
  });

  el.testApiBtn.addEventListener('click', () => void handleTestApi());
  el.saveApiBtn.addEventListener('click', () => void handleSaveApi());

  // 模式切換（若目前已有對話，點擊任一模式頁籤皆如同開啟新對話並顯示範本首頁）
  function switchModeTab(mode) {
    const modeChanged = activeMode !== mode;
    const inConversation = uiMessages.length > 0 || isGenerating;
    if (!modeChanged && !inConversation) return;

    if (modeChanged) {
      activeMode = mode;
      void savePreferences({ defaultMode: mode });
    }
    if (inConversation) {
      startNewChat();
    }
    if (modeChanged) {
      renderWelcomeAndMode();
    }
  }
  el.tabCopilot.addEventListener('click', () => switchModeTab('copilot'));
  el.tabPine.addEventListener('click', () => switchModeTab('pine'));

  // 新對話、範本、歷史紀錄
  el.newChatBtn.addEventListener('click', startNewChat);
  el.tplTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.cp-tpl-tab');
    if (!btn) return;
    activeTemplateCategory = btn.dataset.tplCat || 'all';
    void renderTemplatesList();
  });
  el.tplSearchInput.addEventListener('input', () => {
    templateSearchQuery = el.tplSearchInput.value;
    el.tplSearchClear.hidden = !templateSearchQuery;
    void renderTemplatesList();
  });
  el.tplSearchClear.addEventListener('click', () => {
    templateSearchQuery = '';
    el.tplSearchInput.value = '';
    el.tplSearchClear.hidden = true;
    el.tplSearchInput.focus();
    void renderTemplatesList();
  });
  el.resetTplBtn.addEventListener('click', async () => {
    const modeLabel = activeMode === 'pine' ? 'Pine 工作室' : '圖表 Copilot';
    if (!confirm(`確定要還原「${modeLabel}」的內建預設範本嗎？（您自訂新增的範本會保留）`)) return;
    await restoreDefaultTemplates(activeMode);
    await renderTemplatesList();
    showDrawToast('✓ 已還原內建預設範本（已保留自訂項目）', 'ok');
  });
  el.addTplBtn.addEventListener('click', () => {
    const hadInlineEdit = Boolean(editingTemplateId);
    editingTemplateId = null;
    if (hadInlineEdit) void renderTemplatesList();
    syncTemplateTabsUi();
    const catMap = getCategoryMap();
    el.tplNameInput.value = '';
    el.tplCategorySelect.value = catMap[activeTemplateCategory] && activeTemplateCategory !== 'custom'
      ? activeTemplateCategory
      : 'custom';
    el.tplBodyInput.value = el.promptInput.value.trim();
    el.tplOptClear.checked = false;
    el.tplOptCapture.checked = false;
    el.tplOptSave.checked = false;
    el.tplEditor.hidden = false;
    el.tplNameInput.focus();
  });
  el.tplCancelBtn.addEventListener('click', () => { el.tplEditor.hidden = true; });
  el.tplSaveBtn.addEventListener('click', async () => {
    const name = el.tplNameInput.value.trim() || '自訂指令範本';
    const body = el.tplBodyInput.value.trim();
    const isPine = activeMode === 'pine';
    const catMap = getCategoryMap();
    const category = catMap[el.tplCategorySelect.value] ? el.tplCategorySelect.value : 'custom';
    const clearAiBefore = !isPine && el.tplOptClear.checked;
    const autoCapture = !isPine && el.tplOptCapture.checked;
    const autoSaveLocal = !isPine && el.tplOptSave.checked;
    if (!body) return;
    const list = await getTemplates(activeMode);
    let next;
    if (editingTemplateId) {
      next = list.map((t) => (t.id === editingTemplateId
        ? { ...t, name, body, category, clearAiBefore, autoCapture, autoSaveLocal }
        : t));
    } else {
      next = [{
        id: `tpl_${createId()}`,
        name,
        body,
        category,
        pinned: false,
        clearAiBefore,
        autoCapture,
        autoSaveLocal,
      }, ...list];
    }
    await saveTemplates(activeMode, next);
    el.tplEditor.hidden = true;
    await renderTemplatesList();
  });

  el.historyBtn.addEventListener('click', () => void openHistoryDrawer());
  el.closeHistoryBtn.addEventListener('click', () => { el.historyDrawer.hidden = true; });
  if (el.historySymChips) {
    el.historySymChips.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-his-sym]');
      if (!btn) return;
      historySymbolFilter = btn.getAttribute('data-his-sym') || 'all';
      void renderHistoryList();
    });
  }
  if (el.historySearchInput) {
    el.historySearchInput.addEventListener('input', () => {
      historySearchQuery = el.historySearchInput.value;
      if (el.historySearchClear) el.historySearchClear.hidden = !historySearchQuery;
      void renderHistoryList();
    });
  }
  if (el.historySearchClear) {
    el.historySearchClear.addEventListener('click', () => {
      historySearchQuery = '';
      if (el.historySearchInput) {
        el.historySearchInput.value = '';
        el.historySearchInput.focus();
      }
      el.historySearchClear.hidden = true;
      void renderHistoryList();
    });
  }
  el.clearHistoryBtn.addEventListener('click', async () => {
    if (confirm('確定要清空所有本機歷史對話紀錄嗎？')) {
      await clearAllSessions();
      startNewChat();
      await renderHistoryList();
    }
  });

  // 圖表狀態列與多圖表切換
  el.reconnectBtn.addEventListener('click', async () => {
    el.chartLabel.textContent = '正在重新連線…';
    await chrome.runtime.sendMessage({ type: 'PANEL_RECONNECT' });
    setTimeout(() => void refreshChartContext(), 1800);
  });

  el.chartPickerBtn.addEventListener('click', () => {
    if (chartState.charts.length <= 1) return;
    const willOpen = el.chartMenu.hidden;
    if (!willOpen) {
      el.chartMenu.hidden = true;
      return;
    }
    el.chartMenu.innerHTML = chartState.charts
      .map(
        (c) => `
          <button type="button" class="cp-chart-menu-item${c.is_active ? ' active' : ''}" data-pane-idx="${c.index}">
            <span>${escapeHtml(c.symbol || `圖表 ${c.index + 1}`)}</span>
            <span>${escapeHtml(c.interval || '')}</span>
          </button>
        `
      )
      .join('');
    el.chartMenu.querySelectorAll('[data-pane-idx]').forEach((b) => {
      b.addEventListener('click', async () => {
        const idx = Number(b.dataset.paneIdx);
        el.chartMenu.hidden = true;
        if (isTuneRunning()) return showDrawToast(chartHeldNotice(), 'warn');
        await execOnChart('set_active_chart', { index: idx });
        await refreshChartContext();
      });
    });
    el.chartMenu.hidden = false;
  });

  // 擷取圖表視覺分析與逐字稿模式
  el.captureBtn.addEventListener('click', async () => {
    showComposerAlert('');
    el.captureBtn.disabled = true;
    const res = await chrome.runtime.sendMessage({ type: 'CAPTURE_CHART' });
    el.captureBtn.disabled = false;
    if (!res?.ok || !res.dataUrl) {
      showComposerAlert(res?.error || '無法擷取圖表畫面，請確認 TradingView 圖表分頁已打開。');
      return;
    }
    addAttachedImages([await compressImageDataUrl(res.dataUrl)]);
    if (!el.promptInput.value.trim()) {
      el.promptInput.value = '請結合這張圖表截圖與 K 線數據，分析目前的趨勢結構、關鍵支撐壓力位與交易規劃。';
      autoResizePrompt();
    }
    el.promptInput.focus();
  });

  el.transcriptBtn.addEventListener('click', () => setTranscriptMode(!transcriptMode));
  el.transcriptExit.addEventListener('click', () => setTranscriptMode(false));

  // P5：Pine 自動檢查迴圈開關（與設定視窗同步、存在 prefs.pineLoopBack）與版本紀錄
  el.pineLoopCheck?.addEventListener('change', () => void setPineLoopPref(el.pineLoopCheck.checked));
  el.pineVersionsBtn?.addEventListener('click', () => void openPineVersions());
  el.pineVersionsClose?.addEventListener('click', () => {
    el.pineVersionsModal.hidden = true;
  });
  el.pineVersionsModal?.addEventListener('click', (e) => {
    if (e.target === el.pineVersionsModal) el.pineVersionsModal.hidden = true;
  });
  el.pineVersionsList?.addEventListener('click', (e) => {
    const r = e.target.closest('[data-ver-restore]');
    if (r) return void restorePineVersion(r.getAttribute('data-ver-restore'));
    const d = e.target.closest('[data-ver-download]');
    if (d) downloadPineVersion(d.getAttribute('data-ver-download'));
  });

  // 附加檔案、剪貼簿貼圖／長文與語音輸入
  el.fileInput.accept = FILE_INPUT_ACCEPT;
  el.attachBtn.addEventListener('click', () => el.fileInput.click());
  el.fileInput.addEventListener('change', async () => {
    const files = Array.from(el.fileInput.files || []);
    el.fileInput.value = '';
    if (files.length === 0) return;
    if (!(await attachFiles(files))) {
      showComposerAlert('請選擇圖片或文字檔案。');
    }
  });

  // 拖放圖片檔到輸入區：追加為附圖
  const dropZone = el.promptInput.closest('.cp-composer') || el.promptInput.parentElement;
  // 拖放時只讀得到 MIME（.py／.pine 常為空字串），所以任何檔案都先接受，放下後再逐一判斷並提示
  const hasImageFile = (e) => Array.from(e.dataTransfer?.items || []).some((it) => it.kind === 'file');
  if (dropZone) {
    dropZone.addEventListener('dragover', (e) => {
      if (!hasImageFile(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    dropZone.addEventListener('drop', (e) => {
      const files = Array.from(e.dataTransfer?.files || []);
      if (files.length === 0) return;
      e.preventDefault();
      void attachFiles(files);
    });
  }

  el.voiceBtn.addEventListener('click', toggleVoiceInput);

  el.promptInput.addEventListener('input', autoResizePrompt);
  el.promptInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      // 執行中按 Enter：排入插入佇列（下一個工具步驟插入，或本輪結束後送出）
      if (isGenerating) queueInjectFromComposer();
      else void sendUserMessage();
    }
  });

  el.promptInput.addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const pastedFiles = items
      .filter((it) => it.kind === 'file')
      .map((it) => it.getAsFile())
      .filter((f) => f && (f.type.startsWith('image/') || isTextAttachment(f.name, f.type)));
    if (pastedFiles.length > 0) {
      e.preventDefault();
      void attachFiles(pastedFiles);
      return;
    }

    const text = e.clipboardData?.getData('text') || '';
    if (transcriptMode && text.trim().length >= 160) {
      e.preventDefault();
      attachedText = text.trim();
      renderAttachmentBar();
      return;
    }
    if (!attachedText && text.length > 1200) {
      e.preventDefault();
      attachedText = text;
      renderAttachmentBar();
    }
  });

  el.sendBtn.addEventListener('click', () => {
    if (isGenerating) queueInjectFromComposer();
    else void sendUserMessage();
  });

  el.stopBtn?.addEventListener('click', () => {
    // P4：Pine 自動檢查迴圈的檢查階段（不在回合內）也可停止
    if (isGenerating || pineLoop) stopGeneration();
  });

  // 訊息區委派點擊：存成範本、複製整則訊息、重新生成、複製程式碼、載入至編輯器、展開／收合執行細節
  el.messages.addEventListener('click', async (e) => {
    if (e.target.closest('[data-open-settings]')) {
      openSettingsModal('api');
      return;
    }
    const saveMsgTplBtn = e.target.closest('[data-save-msg-tpl]');
    if (saveMsgTplBtn) {
      const id = saveMsgTplBtn.getAttribute('data-save-msg-tpl');
      const msg = uiMessages.find((m) => m.id === id);
      const body = (msg?.text || '').trim();
      if (!body) return;
      const list = await getTemplates(activeMode);
      const exists = list.find((t) => t.body.trim() === body);
      if (exists) {
        saveMsgTplBtn.innerHTML = ICON_MSG_CHECK;
        saveMsgTplBtn.classList.add('done');
        showDrawToast(`此指令已存在於範本：「${exists.name}」`, 'warn');
        setTimeout(() => {
          saveMsgTplBtn.innerHTML = ICON_MSG_SAVE;
          saveMsgTplBtn.classList.remove('done');
        }, 1500);
        return;
      }
      const firstLine = body.split(/\r?\n/)[0].trim();
      const autoTitle = firstLine.length > 20 ? `${firstLine.slice(0, 20)}…` : firstLine;
      const next = [{
        id: `tpl_${createId()}`,
        name: autoTitle || '自訂指令範本',
        body,
        category: 'custom',
        pinned: false,
      }, ...list];
      await saveTemplates(activeMode, next);
      await renderTemplatesList();
      saveMsgTplBtn.innerHTML = ICON_MSG_CHECK;
      saveMsgTplBtn.classList.add('done');
      showDrawToast(`✓ 已存成常用範本：「${autoTitle}」`, 'ok');
      setTimeout(() => {
        saveMsgTplBtn.innerHTML = ICON_MSG_SAVE;
        saveMsgTplBtn.classList.remove('done');
      }, 1500);
      return;
    }

    const copyMsgBtn = e.target.closest('[data-copy-msg]');
    if (copyMsgBtn) {
      const id = copyMsgBtn.getAttribute('data-copy-msg');
      const msg = uiMessages.find((m) => m.id === id);
      const text = (msg?.text || '').trim();
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        copyMsgBtn.innerHTML = ICON_MSG_CHECK;
        copyMsgBtn.classList.add('done');
        setTimeout(() => {
          copyMsgBtn.innerHTML = ICON_MSG_COPY;
          copyMsgBtn.classList.remove('done');
        }, 1500);
      } catch {
        showDrawToast('無法存取剪貼簿，請手動選取複製。', 'err');
      }
      return;
    }

    const exportBtn = e.target.closest('[data-export-analysis]');
    if (exportBtn) {
      const id = exportBtn.getAttribute('data-export-analysis');
      const msg = uiMessages.find((m) => m.id === id);
      if (msg) await exportAnalysisForMessage(msg, exportBtn);
      return;
    }

    const regenMsgBtn = e.target.closest('[data-regen-msg]');
    if (regenMsgBtn) {
      const id = regenMsgBtn.getAttribute('data-regen-msg');
      if (id) void regenerateFromUserMessage(id);
      return;
    }

    const injectRmBtn = e.target.closest('[data-inject-rm]');
    if (injectRmBtn) {
      const id = injectRmBtn.getAttribute('data-inject-rm');
      if (id) removePendingInject(id);
      return;
    }

    const toggleBtn = e.target.closest('[data-toggle-details]');
    if (toggleBtn) {
      const id = toggleBtn.getAttribute('data-toggle-details');
      const msg = uiMessages.find((m) => m.id === id);
      if (msg) {
        msg.showDetails = !msg.showDetails;
        renderMessages();
      }
      return;
    }

    const copyBtn = e.target.closest('.cp-copy-code-btn');
    if (copyBtn) {
      const code = decodeURIComponent(copyBtn.getAttribute('data-code') || '');
      try {
        await navigator.clipboard.writeText(code);
        const orig = copyBtn.textContent;
        copyBtn.textContent = '✓ 已複製';
        setTimeout(() => { copyBtn.textContent = orig; }, 1600);
      } catch (_) {}
      return;
    }

    const loadBtn = e.target.closest('.cp-load-pine-btn');
    if (loadBtn) {
      const code = decodeURIComponent(loadBtn.getAttribute('data-code') || '');
      const card = loadBtn.closest('.cp-pine-card');
      const statusBox = card?.querySelector('.cp-pine-status');
      loadBtn.disabled = true;
      loadBtn.textContent = '載入中…';
      if (statusBox) {
        statusBox.className = 'cp-pine-status';
        statusBox.textContent = '正在開啟新的 Pine 腳本並載入程式碼…';
      }

      const res = await execOnChart('load_pine', { code });
      loadBtn.disabled = false;
      if (res.status === 'ok' && res.result?.loaded) {
        loadBtn.textContent = '✓ 已載入';
        const errs = res.result?.errors || [];
        if (statusBox) {
          if (errs.length > 0) {
            statusBox.className = 'cp-pine-status err';
            statusBox.textContent = `已載入至新腳本，但偵測到 ${errs.length} 個語法紅字（第 ${errs[0].line} 行：${errs[0].message}）。`;
          } else {
            statusBox.className = 'cp-pine-status ok';
            statusBox.textContent =
              `✓ ${res.result?.note || '已開啟新的 Pine 腳本並載入程式碼！請按 Ctrl+S 命名儲存或點擊「加入圖表」。'}`;
          }
        }
        setTimeout(() => { loadBtn.textContent = '載入編輯器'; }, 2000);
      } else {
        loadBtn.textContent = '載入編輯器';
        if (statusBox) {
          statusBox.className = 'cp-pine-status err';
          statusBox.textContent = res.result?.error || '載入失敗，請確認已開啟 TradingView 圖表。';
        }
      }
    }
  });

  // 接收來自背景腳本的訊息（關閉面板、開啟 API 設定、麥克風授權完成）
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'SHOW_API_SETTINGS') {
      openSettingsModal();
    } else if (msg.type === 'MIC_PERMISSION_GRANTED') {
      showComposerAlert('');
      toggleVoiceInput();
    } else if (msg.type === 'CLOSE_SIDE_PANEL') {
      if (msg.windowId == null || msg.windowId === currentWindowId) {
        window.close();
      }
    }
  });

  chrome.tabs?.onActivated?.addListener(() => void refreshChartContext());
}

// ── 市場監控：定時自動重新分析目前圖表（邏輯在 src/lib/monitor.js；預設關閉）──────────
const mon = {
  btn: document.getElementById('cp-monitor-btn'),
  strip: document.getElementById('cp-monitor-strip'),
  stripText: document.getElementById('cp-mon-strip-text'),
  stripOff: document.getElementById('cp-mon-strip-off'),
  drawer: document.getElementById('cp-monitor-drawer'),
  close: document.getElementById('cp-mon-close'),
  enabled: document.getElementById('cp-mon-enabled'),
  value: document.getElementById('cp-mon-value'),
  unit: document.getElementById('cp-mon-unit'),
  ivMsg: document.getElementById('cp-mon-iv-msg'),
  promptSrc: document.getElementById('cp-mon-prompt-src'),
  promptText: document.getElementById('cp-mon-prompt-text'),
  gate: document.getElementById('cp-mon-gate'),
  moveRow: document.getElementById('cp-mon-move-row'),
  move: document.getElementById('cp-mon-move'),
  replace: document.getElementById('cp-mon-replace'),
  status: document.getElementById('cp-mon-status'),
};
let monitor = null;
let monitorDismissedErrAt = 0;
// 模擬帳戶（不是真實下單）：整頁只有一個，市場監控與「模擬交易」分頁共用；一般對話不給
const paperRuntime = createPaperRuntime();

function monitorErrorText(err, endpoint) {
  if (endpoint?.protocol === 'cli' && err?.code) {
    return cliErrorText(err.code, endpoint.cliVendor, endpoint.model, err.message, err.logDir);
  }
  return err?.message || String(err);
}

async function resolveMonitorPrompt(cfg) {
  if (cfg.source === 'custom') return cfg.text || '';
  if (!cfg.templateId) return '';
  const list = await getTemplates('copilot');
  return list.find((t) => t.id === cfg.templateId)?.body || '';
}

function monitorClock(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function renderMonitorStatus(s) {
  if (!mon.strip) return;
  mon.btn.classList.toggle('active', s.enabled);
  if (mon.enabled.checked !== s.enabled) mon.enabled.checked = s.enabled;

  const err = s.lastError;
  const showStoppedErr = !s.enabled && err && err.at !== monitorDismissedErrAt;
  mon.strip.hidden = !s.enabled && !showStoppedErr;
  mon.strip.classList.toggle('cp-mon-error', Boolean(showStoppedErr || (s.enabled && err)));
  mon.strip.classList.toggle('cp-mon-paused', s.enabled && s.blocked);
  mon.stripOff.textContent = s.enabled ? '關閉' : '知道了';

  let line = '';
  if (!s.enabled) {
    line = showStoppedErr ? `監控已自動關閉：${err.text}` : '';
  } else if (s.blocked) {
    line = '監控待命 · 另一個視窗正在監控';
  } else if (s.inFlight) {
    line = `監控中 · 更新中${s.phase ? `（${s.phase}）` : ''} · #${s.runCount + 1}`;
  } else {
    const parts = ['監控中'];
    if (s.nextRunAt != null) parts.push(`下次 ${formatCountdown(s.nextRunAt - Date.now())}`);
    if (s.lastRunAt != null) parts.push(`上次 ${monitorClock(s.lastRunAt)}`);
    parts.push(`#${s.runCount}`);
    if (s.resumed) parts.push('已恢復');
    if (s.skipReason) parts.push(`略過：${s.skipReason}`);
    if (err) parts.push(`錯誤：${err.text}`);
    line = parts.join(' · ');
  }
  mon.stripText.textContent = line;
  mon.stripText.title = line ? `${line}\n（點擊開啟市場監控設定）` : '開啟市場監控設定';
  if (!mon.drawer.hidden) mon.status.textContent = line || '市場監控目前關閉。';
}

async function fillMonitorPromptOptions() {
  const cfg = monitor.getConfig();
  let list = [];
  try {
    list = await getTemplates('copilot');
  } catch (_) {}
  mon.promptSrc.textContent = '';
  const add = (value, label) => {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    mon.promptSrc.appendChild(o);
  };
  add('', '預設：精簡盤面更新');
  for (const t of list) if (t.id) add(`tpl:${t.id}`, `範本：${t.name}`);
  add('custom', '自訂指令…');
  mon.promptSrc.value =
    cfg.source === 'custom' ? 'custom' : cfg.templateId && list.some((t) => t.id === cfg.templateId) ? `tpl:${cfg.templateId}` : '';
  mon.promptText.value = cfg.text;
  mon.promptText.hidden = mon.promptSrc.value !== 'custom';
}

function applyMonitorConfigToForm() {
  const cfg = monitor.getConfig();
  mon.enabled.checked = cfg.enabled;
  mon.value.value = String(cfg.value);
  mon.unit.value = cfg.unit;
  mon.gate.value = cfg.gate;
  mon.move.value = String(cfg.movePct);
  mon.moveRow.hidden = cfg.gate !== 'move';
  mon.replace.checked = cfg.mode === 'replace';
  showMonitorIntervalMsg();
}

/** 間隔欄下方：無效 → 錯誤；有效但偏短 → 成本提醒 */
function showMonitorIntervalMsg() {
  const p = parseInterval(mon.value.value, mon.unit.value);
  const msgs = p.ok ? intervalWarnings(p.ms) : [p.error];
  mon.ivMsg.textContent = msgs.join('\n');
  mon.ivMsg.style.whiteSpace = 'pre-line';
  mon.ivMsg.hidden = msgs.length === 0;
  return p;
}

async function commitMonitorConfig(patch) {
  const r = await monitor.setConfig(patch);
  if (!r.ok) {
    applyMonitorConfigToForm();
    mon.ivMsg.textContent = r.error || '設定無效';
    mon.ivMsg.hidden = false;
  }
  return r;
}

async function openMonitorDrawer() {
  await fillMonitorPromptOptions();
  applyMonitorConfigToForm();
  mon.drawer.hidden = false;
  renderMonitorStatus(monitor.getStatus());
}

async function initMonitor() {
  if (!mon.strip || !mon.drawer) return;
  monitor = createMonitor({
    storage: chrome.storage.local,
    getEndpoint: () => getActiveEndpoint(apiConfig),
    isEndpointConfigured,
    isUserBusy: () => isGenerating || isTuneRunning(),
    getChart: () => chartState,
    execOnChart,
    runAgentTurn,
    getSessions,
    upsertSession,
    resolvePrompt: resolveMonitorPrompt,
    errorText: monitorErrorText,
    createId,
    paper: paperRuntime,
  });
  monitor.subscribe(renderMonitorStatus);

  mon.btn.addEventListener('click', () => void openMonitorDrawer());
  mon.stripText.addEventListener('click', () => void openMonitorDrawer());
  mon.close.addEventListener('click', () => {
    mon.drawer.hidden = true;
  });
  mon.stripOff.addEventListener('click', () => {
    const s = monitor.getStatus();
    if (s.enabled) void commitMonitorConfig({ enabled: false });
    else monitorDismissedErrAt = s.lastError?.at || 0;
    renderMonitorStatus(monitor.getStatus());
  });
  mon.enabled.addEventListener('change', () => {
    // 開啟時一併帶入表單目前的間隔，無效就拒絕並顯示原因
    if (mon.enabled.checked) {
      void commitMonitorConfig({ enabled: true, value: mon.value.value, unit: mon.unit.value });
    } else {
      void commitMonitorConfig({ enabled: false });
    }
  });
  const onInterval = () => showMonitorIntervalMsg();
  mon.value.addEventListener('input', onInterval);
  const commitInterval = () => {
    const p = showMonitorIntervalMsg();
    if (p.ok) void commitMonitorConfig({ value: Number(mon.value.value), unit: mon.unit.value });
  };
  mon.value.addEventListener('change', commitInterval);
  mon.unit.addEventListener('change', commitInterval);
  mon.promptSrc.addEventListener('change', () => {
    const v = mon.promptSrc.value;
    mon.promptText.hidden = v !== 'custom';
    if (v === 'custom') void commitMonitorConfig({ source: 'custom', text: mon.promptText.value });
    else void commitMonitorConfig({ source: 'template', templateId: v.startsWith('tpl:') ? v.slice(4) : '' });
  });
  mon.promptText.addEventListener('change', () => void commitMonitorConfig({ text: mon.promptText.value }));
  mon.gate.addEventListener('change', () => {
    mon.moveRow.hidden = mon.gate.value !== 'move';
    void commitMonitorConfig({ gate: mon.gate.value });
  });
  mon.move.addEventListener('change', () => {
    const n = Number(mon.move.value);
    if (Number.isFinite(n) && n > 0) void commitMonitorConfig({ movePct: n });
    else applyMonitorConfigToForm();
  });
  mon.replace.addEventListener('change', () => void commitMonitorConfig({ mode: mon.replace.checked ? 'replace' : 'add' }));

  await monitor.init();
  applyMonitorConfigToForm();
  renderMonitorStatus(monitor.getStatus());
}

async function init() {
  const [savedTheme, savedApiCfg, savedPrefs, savedSessions] = await Promise.all([
    getTheme(),
    getApiConfig(),
    getPreferences(),
    getSessions(),
  ]);

  apiConfig = savedApiCfg;
  prefs = savedPrefs;
  activeMode = prefs.defaultMode || 'copilot';

  applyThemeToDom(savedTheme);
  applyFontSizesToDom(prefs.chatFontSize, prefs.uiFontSize);
  applyAccentColorToDom(prefs.accentColor);
  applyProfileToUi();
  applyMinimalModeToDom(prefs.minimalMode);
  updateHeaderApiStatus();
  if (el.settingsVersion) {
    const ver = chrome.runtime.getManifest?.()?.version;
    if (ver) el.settingsVersion.textContent = `v${ver}`;
  }
  bindEvents();
  applyPineLoopPref();
  updateSendButtonState();
  void runUpdateCheck(false); // 開啟側邊欄時自動檢查（24 小時內最多連網一次，失敗靜默）
  bindModelCatalogEvents();
  await reloadCatalog();

  // 全新使用者自動啟動 2 步驟引導（先設定稱呼與文字大小，再引導設定 API）
  if (!prefs.onboardingDone) {
    const alreadyUsed = isEndpointConfigured(getActiveEndpoint(apiConfig)) || savedSessions.length > 0;
    if (alreadyUsed) {
      prefs = await savePreferences({ onboardingDone: true });
    } else {
      openOnboarding();
    }
  }

  syncModels(); // 模型清單過期就在背景更新（不阻塞；引導精靈開著時等關閉才套用）

  // 通知背景腳本側邊欄已開啟
  chrome.windows?.getCurrent?.().then((win) => {
    currentWindowId = win?.id ?? null;
    chrome.runtime.sendMessage({ type: 'SIDE_PANEL_OPENED', windowId: currentWindowId }).catch(() => {});
  }).catch(() => {});

  window.addEventListener('pagehide', () => {
    if (isGenerating) stopGeneration();
    void monitor?.dispose(); // 側邊欄關閉 → 監控停止（設定保留，下次開啟會恢復）
    chrome.runtime.sendMessage({ type: 'SIDE_PANEL_CLOSED', windowId: currentWindowId }).catch(() => {});
  });

  await refreshChartContext();
  await initMonitor();
  try {
    initLearningPanel({ execOnChart }); // 設定視窗的「自我學習」分頁（失敗不影響主流程）
  } catch (err) {
    console.warn('learning panel init failed', err);
  }
  try {
    initPaperPanel({ runtime: paperRuntime, monitor, execOnChart }); // 「模擬交易」分頁（失敗不影響主流程）
  } catch (err) {
    console.warn('paper panel init failed', err);
  }
  try {
    const host = document.getElementById('cp-tune-host');
    tunePanel = mountTunePanel(host, {
      execOnChart,
      getEndpoint: () => {
        const ep = getActiveEndpoint(apiConfig);
        return isEndpointConfigured(ep) ? ep : null;
      },
      isBusy: () => isGenerating || !!pineLoop || !!monitor?.isBusy(),
    });
    host.hidden = false; // 面板自己依模式顯示；未還原的備份在任何模式都要看得到
    void tunePanel.setMode(activeMode);
  } catch (err) {
    console.warn('tune panel init failed', err);
  }
  setInterval(() => {
    if (document.visibilityState === 'visible') {
      void refreshChartContext();
    }
  }, 4000);
}

void init();
