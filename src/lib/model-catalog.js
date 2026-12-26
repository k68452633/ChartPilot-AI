/**
 * 模型清單：自動抓取各 API 供應商與訂閱制 CLI 的可用模型，並換到「同系列」的最新版本。
 *
 * - 金鑰只送到它自己的 baseUrl（帶金鑰的請求不跟隨轉址）。
 * - 清單快取在 chrome.storage.local（每個供應商／CLI 廠商各一份，24 小時）；抓取失敗保留上一份。
 * - 升級規則（upgradeCandidates）是純函式：只在同一系列內挑版本更高者，永不降級。
 */

import { PROVIDER_PRESETS, CLI_VENDORS, getActiveEndpoint } from './storage.js';
import { NATIVE_HOST, disconnectError, testCliConnection } from './cli-bridge.js';

export const CATALOG_KEY = 'cp_model_catalog';
export const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
export const TEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const FETCH_TIMEOUT_MS = 20000;
export const CLI_MODELS_TIMEOUT_MS = 45000;
export const MAX_CHIPS = 12;
const MAX_CLI_MODELS = 60;
const MAX_PAGES = 10;
const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

/** 直連廠商 → 它在 OpenRouter 上的前綴（沒填金鑰時改抓公開清單） */
const DIRECT_PREFIX = { openai: 'openai/', anthropic: 'anthropic/', gemini: 'google/', deepseek: 'deepseek/' };
/** 清單本身是公開的聚合服務 */
const PUBLIC_LIST = new Set(['openrouter', 'orcarouter']);

const SOURCE_LABELS = {
  api: '供應商 API',
  openrouter: 'OpenRouter 公開清單',
  helper: '本機 CLI',
  'helper+openrouter': '本機 CLI＋OpenRouter',
};

// ── 模型 ID 解析與升級規則 ─────────────────────────────

const DATE_RE = /[-_@](?:20\d{2}-?\d{2}-?\d{2}|\d{2}-20\d{2}|(?:0[1-9]|1[0-2])-\d{2}|\d{3,4})(?=$|[-_])/g;

/**
 * 拆出「系列」（去掉版本號與日期的 ID）與版本。
 * @returns {{family:string, version:number[], preview:boolean, dated:boolean, alias:boolean}}
 */
export function parseModelId(id) {
  let s = String(id || '').trim().toLowerCase();
  const slash = s.lastIndexOf('/');
  const prefix = s.slice(0, slash + 1);
  s = s.slice(slash + 1);
  const colon = s.indexOf(':');
  const variant = colon >= 0 ? s.slice(colon) : '';
  if (colon >= 0) s = s.slice(0, colon);
  let dated = false;
  s = s.replace(DATE_RE, () => {
    dated = true;
    return '';
  });
  const words = [];
  const version = [];
  let preview = false;
  let alias = false;
  const addVersion = (v) => version.push(...v.split('.').map(Number));
  for (const tok of s.split(/[-_]/)) {
    let m;
    if (!tok) continue;
    if (/^(preview|exp|experimental|beta|rc\d*)$/.test(tok)) preview = true;
    else if (tok === 'latest') alias = true;
    else if ((m = /^v?(\d+(?:\.\d+)*)$/.exec(tok))) addVersion(m[1]);
    else if ((m = /^(\d+(?:\.\d+)*)o$/.exec(tok))) {
      addVersion(m[1]);
      words.push('o');
    } else if (/^(\d+x)?\d+(\.\d+)?[bkm]$/.test(tok)) words.push(tok); // 參數量／上下文長度，不是版本
    else if ((m = /^([a-z]+)(\d+(?:\.\d+)*)$/.exec(tok))) {
      words.push(m[1]);
      addVersion(m[2]);
    } else words.push(tok);
  }
  return { family: prefix + words.join('-') + variant, version, preview, dated, alias };
}

export function compareVersions(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** 同系列且版本更高的 ID，最好的排最前。沒有版本號的別名不升級；preview／帶日期的只在目前也是時才算。 */
export function upgradeCandidates(currentId, ids) {
  const cur = parseModelId(currentId);
  if (!cur.version.length || cur.alias) return [];
  return [...new Set(ids)]
    .map((id) => ({ id, p: parseModelId(id) }))
    .filter(({ p }) => p.family === cur.family && !p.alias && p.version.length
      && compareVersions(p.version, cur.version) > 0
      && (!p.preview || cur.preview) && (!p.dated || cur.dated))
    .sort((a, b) => compareVersions(b.p.version, a.p.version) || a.p.preview - b.p.preview || a.p.dated - b.p.dated)
    .map((c) => c.id);
}

/** 升級後的 ID；沒有可升的就回傳原 ID */
export function pickUpgrade(currentId, ids) {
  return upgradeCandidates(currentId, ids)[0] || currentId;
}

// ── 清單整理 ──────────────────────────────────────────

const NON_CHAT_RE = /(?:^|[-_/.: ])(?:embed(?:ding)?s?|images?|imagen|dall-?e|audio|tts|transcri(?:be|ption)|realtime|moderation|video|music|whisper|sora|veo|lyria|rerank|davinci|babbage|computer-use|search-api|gpt-3\.5-turbo-instruct)(?=$|[-_/.: \d])/i;

/** 丟掉非對話模型與重複項；直連廠商另丟 ':' 變體；新的排前面 */
export function cleanModelList(list, { direct = false } = {}) {
  const seen = new Set();
  const out = [];
  for (const m of list || []) {
    const id = typeof m?.id === 'string' ? m.id.trim() : '';
    if (!id || seen.has(id) || NON_CHAT_RE.test(id) || /:batch\b/i.test(id) || (direct && id.includes(':'))) continue;
    seen.add(id);
    out.push({ ...m, id, label: String(m.label || id), created: Number(m.created) || 0 });
  }
  const byVersion = (a, b) => compareVersions(parseModelId(b.id).version, parseModelId(a.id).version);
  const allDated = out.every((m) => m.created > 0);
  return out.sort((a, b) => (allDated ? b.created - a.created : 0) || byVersion(a, b));
}

/** OpenRouter 的 ID → 廠商自己的寫法（Anthropic 用橫線不用小數點） */
export function toVendorModelId(openRouterId, providerId) {
  const bare = String(openRouterId || '').replace(/^[^/]*\//, '');
  return providerId === 'anthropic' ? bare.replace(/\./g, '-') : bare;
}

// ── API 供應商 ────────────────────────────────────────

function modelsUrl(protocol, rawBase) {
  const base = String(rawBase || '').trim().replace(/\/+$/, '');
  if (protocol === 'anthropic') {
    const b = base.replace(/\/messages$/i, '');
    return /\/v\d+$/i.test(b) ? `${b}/models` : `${b}/v1/models`;
  }
  if (protocol === 'gemini') {
    const b = base.replace(/\/models(\/[^/]*)?$/i, '');
    return /\/v1(beta)?$/i.test(b) ? `${b}/models` : `${b}/v1beta/models`;
  }
  const b = base.replace(/\/chat\/completions$/i, '');
  return /\/(v\d+[a-z0-9]*|openai)$/i.test(b) ? `${b}/models` : `${b}/v1/models`;
}

async function getJson(url, headers, { fetchImpl, timeoutMs }) {
  const init = { method: 'GET', headers };
  if (Object.keys(headers).length) init.redirect = 'error'; // 金鑰不可跟著轉址跑到別的網域
  if (typeof AbortSignal?.timeout === 'function') init.signal = AbortSignal.timeout(timeoutMs);
  const res = await fetchImpl(url, init);
  if (!res.ok) {
    const err = new Error(res.status === 401 || res.status === 403
      ? `API 金鑰無效或沒有權限（HTTP ${res.status}）`
      : `端點回應 HTTP ${res.status}`);
    err.code = `HTTP_${res.status}`;
    throw err;
  }
  return res.json();
}

/** OpenAI 形狀的清單項目（含 OpenRouter）。有宣告輸出型態時，只留純文字輸出的 */
function fromOpenAi(data) {
  return (Array.isArray(data?.data) ? data.data : [])
    .filter((m) => {
      const out = m?.architecture?.output_modalities;
      return !Array.isArray(out) || (out.includes('text') && !out.some((t) => /image|audio|video/.test(t)));
    })
    .map((m) => ({ id: m?.id, label: m?.name, created: m?.created }));
}

async function listFromEndpoint({ protocol, baseUrl, apiKey }, io) {
  const url = modelsUrl(protocol, baseUrl);
  if (protocol === 'anthropic') {
    const headers = { 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' };
    if (apiKey) headers['x-api-key'] = apiKey;
    const out = [];
    let after = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await getJson(`${url}?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`, headers, io);
      for (const m of data?.data || []) {
        out.push({ id: m?.id, label: m?.display_name, created: Math.floor(Date.parse(m?.created_at || '') / 1000) });
      }
      if (!data?.has_more || !data.last_id || data.last_id === after) break;
      after = data.last_id;
    }
    return out;
  }
  if (protocol === 'gemini') {
    const headers = apiKey ? { 'x-goog-api-key': apiKey } : {};
    const out = [];
    let token = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await getJson(`${url}?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`, headers, io);
      for (const m of data?.models || []) {
        if (!m?.supportedGenerationMethods?.includes('generateContent')) continue;
        out.push({ id: String(m.name || '').replace(/^models\//, ''), label: m.displayName });
      }
      token = data?.nextPageToken || '';
      if (!token) break;
    }
    return out;
  }
  return fromOpenAi(await getJson(url, apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, io));
}

async function listFromOpenRouter(providerId, io) {
  const prefix = DIRECT_PREFIX[providerId];
  return fromOpenAi(await getJson(OPENROUTER_MODELS_URL, {}, io))
    .filter((m) => typeof m.id === 'string' && m.id.startsWith(prefix) && !m.id.includes(':'))
    .map((m) => ({ ...m, id: toVendorModelId(m.id, providerId) }));
}

/** 沒填金鑰、又是官方網址才改抓公開清單；自訂網址（本機代理等）只問它自己，免得換到它沒有的模型 */
const usesPublicFallback = (providerId, apiKey, baseUrl) => !!DIRECT_PREFIX[providerId] && !apiKey
  && String(baseUrl || '').replace(/\/+$/, '') === PROVIDER_PRESETS[providerId].defaultBaseUrl.replace(/\/+$/, '');

/** @returns {Promise<{ok:boolean, models:object[], source:string, code:string, reason:string}>} 永不 reject */
export async function fetchApiModels(target, { fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const io = { fetchImpl, timeoutMs };
  const { providerId } = target;
  const fallback = usesPublicFallback(providerId, target.apiKey, target.baseUrl);
  const source = fallback ? 'openrouter' : 'api';
  try {
    let raw;
    if (fallback) {
      raw = await listFromOpenRouter(providerId, io);
    } else {
      // OpenRouter／OrcaRouter 官方網址的清單是公開的，不必送金鑰
      const isPublic = PUBLIC_LIST.has(providerId)
        && target.baseUrl.replace(/\/+$/, '') === PROVIDER_PRESETS[providerId].defaultBaseUrl;
      raw = await listFromEndpoint(isPublic ? { ...target, apiKey: '' } : target, io);
    }
    const models = cleanModelList(raw, { direct: !!DIRECT_PREFIX[providerId] });
    if (!models.length) return { ok: false, models, source, code: 'EMPTY', reason: '端點沒有回傳任何對話模型' };
    return { ok: true, models, source, code: '', reason: '' };
  } catch (err) {
    const code = err?.code && typeof err.code === 'string' ? err.code : 'NETWORK';
    const reason = code.startsWith('HTTP_') ? err.message : '連不上模型清單端點或回應格式不符';
    return { ok: false, models: [], source, code, reason };
  }
}

// ── 訂閱制 CLI（helper 的 models 訊息）─────────────────

/** @returns {Promise<{ok:boolean, models:object[], code:string, reason:string}>} 永不 reject */
export function requestCliModels(vendor, { timeoutMs = CLI_MODELS_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let port = null;
    let done = false;
    let timer = null;
    const finish = (partial) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ ok: false, models: [], code: '', reason: '', ...partial });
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
      if (msg.type === 'modelsResult') {
        const models = (Array.isArray(msg.models) ? msg.models : []).slice(0, MAX_CLI_MODELS);
        if (msg.ok && models.length) finish({ ok: true, models });
        else finish({ code: String(msg.code || 'MODELS_ERROR'), reason: String(msg.reason || '讀不到模型清單') });
      } else if (msg.type === 'error') {
        if (msg.code === 'BAD_REQUEST') {
          finish({ code: 'HELPER_OUTDATED', reason: 'helper 版本太舊，請更新或重新啟動 helper' });
        } else {
          finish({ code: String(msg.code || 'CLI_ERROR'), reason: String(msg.message || '本機 CLI 發生錯誤') });
        }
      }
    });
    port.onDisconnect.addListener(() => {
      const err = disconnectError(chrome.runtime?.lastError?.message);
      finish({ code: err.code, reason: err.message });
    });
    timer = setTimeout(() => finish({ code: 'TIMEOUT', reason: '讀取模型清單逾時' }), timeoutMs);
    try {
      port.postMessage({ v: 1, type: 'models', vendor });
    } catch (_) {
      const err = disconnectError('');
      finish({ code: err.code, reason: err.message });
    }
  });
}

/** Claude CLI 只列得出它那個版本知道的模型：另外把 OpenRouter 上更新的同系列標成 unverified */
async function newerClaudeModels(listed, io) {
  const maxByFamily = (ids) => {
    const max = new Map();
    for (const id of ids) {
      const p = parseModelId(id);
      if (!p.version.length || p.dated || p.preview) continue;
      if (!max.has(p.family) || compareVersions(p.version, max.get(p.family)) > 0) max.set(p.family, p.version);
    }
    return max;
  };
  const known = new Map([...maxByFamily(CLI_VENDORS.claude.models), ...maxByFamily(listed.map((m) => m.id))]);
  const pub = cleanModelList(await listFromOpenRouter('anthropic', io), { direct: true });
  return pub
    .filter((m) => {
      const p = parseModelId(m.id);
      return known.has(p.family) && !p.dated && !p.preview && compareVersions(p.version, known.get(p.family)) > 0;
    })
    .map((m) => ({ ...m, unverified: true }));
}

async function listCliCatalog(vendor, { listCli = requestCliModels, fetchImpl = globalThis.fetch } = {}) {
  let res;
  try {
    res = await listCli(vendor);
  } catch (_) {
    res = { ok: false, code: 'HELPER_ERROR', reason: 'helper 未啟動或異常結束' };
  }
  if (!res?.ok) return { ok: false, models: [], source: 'helper', code: res?.code || '', reason: res?.reason || '讀不到模型清單' };
  // helper 的項目沒有建立時間：cleanModelList 依版本排序
  let models = cleanModelList(res.models);
  let source = 'helper';
  if (vendor === 'claude') {
    try {
      const extra = await newerClaudeModels(models, { fetchImpl, timeoutMs: FETCH_TIMEOUT_MS });
      const have = new Set(models.map((m) => m.id));
      const add = extra.filter((m) => !have.has(m.id)).map((m) => ({ ...m, created: 0 }));
      if (add.length) {
        models = cleanModelList([...add, ...models]);
        source = 'helper+openrouter';
      }
    } catch (_) { /* OpenRouter 抓不到：只用 CLI 自己的清單 */ }
  }
  return { ok: models.length > 0, models, source, code: models.length ? '' : 'EMPTY', reason: models.length ? '' : 'CLI 沒有回傳任何模型' };
}

// ── 目標（目前的供應商／廠商）與快取 ─────────────────────

/** 某供應商（預設：使用中的）目前對應到哪一份清單、用哪個模型 */
export function catalogTarget(apiConfig, providerId = apiConfig?.activeProvider || 'custom') {
  const ep = getActiveEndpoint({ ...apiConfig, activeProvider: providerId });
  if (ep.protocol === 'cli') {
    return {
      kind: 'cli', key: `cli:${ep.cliVendor}`, sig: 'cli', providerId, vendor: ep.cliVendor,
      model: ep.model, bypassLocalProxy: ep.bypassLocalProxy,
    };
  }
  // sig：端點換了，舊清單就不能沿用（只記有沒有金鑰，絕不記金鑰本身）
  const sig = usesPublicFallback(providerId, ep.apiKey, ep.baseUrl)
    ? 'openrouter'
    : `${ep.protocol}|${ep.baseUrl.replace(/\/+$/, '')}|${ep.apiKey ? 1 : 0}`;
  return {
    kind: 'api', key: `api:${providerId}`, sig, providerId, protocol: ep.protocol,
    baseUrl: ep.baseUrl, apiKey: ep.apiKey, model: ep.model,
  };
}

const defaultStorage = () => globalThis.chrome.storage.local;

export async function readCatalog(storage = defaultStorage()) {
  let saved = null;
  try {
    saved = (await storage.get(CATALOG_KEY))?.[CATALOG_KEY];
  } catch (_) { /* 讀不到就當沒有快取 */ }
  return { entries: { ...saved?.entries }, tests: { ...saved?.tests }, notices: { ...saved?.notices } };
}

let writeChain = Promise.resolve();
function updateCatalog(storage, mutate) {
  writeChain = writeChain.then(async () => {
    const state = await readCatalog(storage);
    mutate(state);
    await storage.set({ [CATALOG_KEY]: state });
  }).catch(() => {}); // 快取寫入失敗不影響功能
  return writeChain;
}

export function entryFor(state, target) {
  const e = state?.entries?.[target.key];
  return e && e.sig === target.sig && Array.isArray(e.models) ? e : null;
}

/**
 * 取得某目標的清單；24 小時內直接用快取（force 重抓）。失敗時保留上一份好的清單並記下原因。永不 reject。
 * @returns {Promise<{sig:string, models:object[], source:string, fetchedAt:number, error:string, code:string}>}
 */
export async function refreshCatalog(target, { force = false, storage = defaultStorage(), now = Date.now, fetchImpl, listCli } = {}) {
  const old = entryFor(await readCatalog(storage), target);
  if (!force && old?.models.length && now() - old.fetchedAt < CATALOG_TTL_MS) return old;
  const res = target.kind === 'cli'
    ? await listCliCatalog(target.vendor, { listCli, fetchImpl })
    : await fetchApiModels(target, { fetchImpl });
  const entry = res.ok
    ? { sig: target.sig, models: res.models, source: res.source, fetchedAt: now(), error: '', code: '' }
    : {
      sig: target.sig, models: old?.models || [], source: old?.source || res.source,
      fetchedAt: old?.fetchedAt || 0, error: res.reason, code: res.code,
    };
  await updateCatalog(storage, (s) => { s.entries[target.key] = entry; });
  return entry;
}

// ── 自動選用最新 ──────────────────────────────────────

export function isAutoLatest(apiConfig, target) {
  const prof = apiConfig?.profiles?.[target.providerId];
  return target.kind === 'cli' ? prof?.autoLatest?.[target.vendor] !== false : prof?.autoLatest !== false;
}

export function setAutoLatest(apiConfig, target, on) {
  const prof = apiConfig.profiles[target.providerId] || (apiConfig.profiles[target.providerId] = {});
  if (target.kind === 'cli') prof.autoLatest = { ...prof.autoLatest, [target.vendor]: !!on };
  else prof.autoLatest = !!on;
}

function applyModel(apiConfig, target, model) {
  const prof = apiConfig.profiles[target.providerId] || (apiConfig.profiles[target.providerId] = {});
  if (target.kind === 'cli') {
    prof.models = { ...prof.models, [target.vendor]: model };
    if ((prof.cliVendor || 'claude') === target.vendor) prof.model = model;
  } else {
    prof.model = model;
  }
}

/** 連不到 helper、額度用完、沒登入、逾時：不是模型本身的測試結果，不記錄（否則會擋 7 天） */
const NOT_A_VERDICT = new Set([
  'HELPER_MISSING', 'HELPER_ERROR', 'HELPER_FORBIDDEN', 'EXT_RELOAD_NEEDED',
  'QUOTA', 'NOT_SIGNED_IN', 'TIMEOUT', 'CLI_MISSING', 'BAD_REQUEST',
]);

/**
 * 依清單決定要換成哪個模型（沒有回傳 null）。unverified 的要先 testModel 成功才算，結果每個 ID 記 7 天。
 */
export async function chooseUpgrade(current, entry, { vendor = 'claude', testModel, beforeTest, storage = defaultStorage(), now = Date.now } = {}) {
  const byId = new Map((entry?.models || []).map((m) => [m.id, m]));
  for (const id of upgradeCandidates(current, [...byId.keys()])) {
    if (!byId.get(id).unverified) return id;
    const key = `${vendor}:${id}`;
    const rec = (await readCatalog(storage)).tests[key];
    if (rec && now() - rec.at < TEST_TTL_MS) {
      if (rec.ok) return id;
      continue;
    }
    if (!testModel) continue;
    if (beforeTest) await beforeTest();
    let res;
    try {
      res = await testModel(id);
    } catch (err) {
      res = { ok: false, code: err?.code || '' };
    }
    if (!res?.ok && NOT_A_VERDICT.has(res?.code)) continue;
    await updateCatalog(storage, (s) => { s.tests[key] = { ok: !!res?.ok, at: now() }; });
    if (res?.ok) return id;
  }
  return null;
}

const defaultTestModel = (target, model) => testCliConnection({
  cliVendor: target.vendor, model, bypassLocalProxy: target.bypassLocalProxy,
});

/**
 * 背景流程：更新使用中供應商的清單 → 需要的話換到最新模型。
 * 只在 isIdle() 為真時測試／套用；套用的是「已儲存」的設定。永不 reject。
 * @returns {Promise<{entry:object|null, switched:{key:string, from:string, to:string}|null}>}
 */
export async function runModelSync({
  loadConfig, saveConfig, isIdle = () => true, pollMs = 1000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  testModel = defaultTestModel, storage = defaultStorage(), now = Date.now, fetchImpl, listCli, onEntry,
}) {
  let entry = null;
  const none = () => ({ entry, switched: null });
  const waitIdle = async () => {
    while (!isIdle()) await sleep(pollMs);
  };
  try {
    let cfg = await loadConfig();
    const target = catalogTarget(cfg);
    entry = await refreshCatalog(target, { storage, now, fetchImpl, listCli });
    onEntry?.(entry);
    if (!entry.models.length || !isAutoLatest(cfg, target)) return none();

    // 重新讀取設定；供應商／端點／勾選在這段期間變了就放棄
    const current = async () => {
      do {
        await waitIdle();
        cfg = await loadConfig();
      } while (!isIdle());
      const t = catalogTarget(cfg);
      return t.key === target.key && t.sig === target.sig && isAutoLatest(cfg, t) ? t : null;
    };
    const before = await current();
    if (!before) return none();
    const from = before.model;
    const to = await chooseUpgrade(from, entry, {
      vendor: before.vendor, testModel: (id) => testModel(before, id), beforeTest: waitIdle, storage, now,
    });
    if (!to) return none();
    const after = await current();
    if (!after || after.model !== from) return none();
    applyModel(cfg, after, to);
    await saveConfig(cfg);
    await updateCatalog(storage, (s) => { s.notices[target.key] = { from, to, at: now() }; });
    return { entry, switched: { key: target.key, from, to } };
  } catch (err) {
    console.warn('model sync failed', err?.message || err);
    return none();
  }
}

// ── 給介面用 ──────────────────────────────────────────

/** 抓到的清單 + 內建清單：各內建系列的最新版在前；最多 max 個，目前的模型一定看得到 */
export function mergeModelList({ models = [], builtins = [], current = '', max = MAX_CHIPS } = {}) {
  const ids = models.map((m) => m.id);
  const all = [...new Set([...builtins.map((b) => pickUpgrade(b, ids)), ...ids, ...builtins])];
  const out = all.slice(0, max);
  if (current && !out.includes(current)) {
    if (out.length >= max) out.pop();
    out.push(current);
  }
  return out;
}

export function switchNoticeText({ from, to }) {
  return `已自動改用 ${to}（原 ${from}）`;
}

export function catalogStatusText(entry) {
  if (!entry) return '模型清單：尚未更新（目前顯示內建清單）';
  const d = new Date(entry.fetchedAt);
  const two = (n) => String(n).padStart(2, '0');
  const time = `${two(d.getMonth() + 1)}/${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
  const count = entry.models.length;
  if (entry.error) {
    return count
      ? `更新失敗：${entry.error}（沿用 ${time} 的清單，共 ${count} 個）`
      : `更新失敗：${entry.error}（顯示內建清單）`;
  }
  return `模型清單：${time} 更新｜來源：${SOURCE_LABELS[entry.source] || entry.source}｜${count} 個`;
}
