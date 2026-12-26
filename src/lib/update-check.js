/**
 * 應用程式更新檢查（純邏輯，可在 node 以注入的 fetch / storage 測試）
 *
 * 更新來源只有一個：UPDATE_REPO（GitHub「擁有者/倉庫」）。要換來源只改這一行。
 * 只送出兩種 GET（無 token、無使用者資料）：
 *   1. releases/latest（首選，取 tag_name 與 html_url）
 *   2. 該倉庫 main 分支的 manifest.json（尚無 Release 時 API 回 404 的備援）
 */

export const UPDATE_REPO = 'WilliamFangCA/ChartPilot-AI';

export const UPDATE_STORAGE_KEY = 'cp_update_check';
export const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_TIMEOUT_MS = 8000;

const API_LATEST_URL = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
const RAW_MANIFEST_URL = `https://raw.githubusercontent.com/${UPDATE_REPO}/main/manifest.json`;
const REPO_PAGE_URL = `https://github.com/${UPDATE_REPO}`;
const MAIN_ZIP_URL = `https://github.com/${UPDATE_REPO}/archive/refs/heads/main.zip`;

/** 去掉開頭 v/V 與空白；只接受純數字點號版本（1、1.5、1.5.2），其餘回傳 null */
export function parseVersion(v) {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).trim().replace(/^[vV]/, '');
  if (!/^\d+(\.\d+)*$/.test(s)) return null;
  return s.split('.').map((n) => Number(n));
}

/** 數字點號比較：a>b → 1、a<b → -1、相等 → 0；缺少的段視為 0；無法解析一律回 0（不算較新） */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

export function stripVersionPrefix(v) {
  return String(v ?? '').trim().replace(/^[vV]/, '');
}

class HttpStatusError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

async function fetchJson(fetchImpl, url, headers, timeoutMs) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers,
      cache: 'no-store',
      credentials: 'omit',
      signal: ctrl ? ctrl.signal : undefined,
    });
    if (!res || !res.ok) throw new HttpStatusError(res ? res.status : 0);
    return await res.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function errorText(e) {
  if (e && e.name === 'AbortError') return '連線逾時';
  if (e instanceof HttpStatusError) return e.message;
  return (e && e.message) ? String(e.message) : '網路錯誤';
}

function fail(current, error) {
  return {
    ok: false, hasUpdate: false, current, latest: null,
    url: REPO_PAGE_URL, downloadUrl: MAIN_ZIP_URL, source: null, error,
  };
}

/**
 * 向更新來源查詢最新版本（不讀不寫快取、不丟例外）
 * @param {{currentVersion:string, fetchImpl?:Function, timeoutMs?:number}} opts
 */
export async function checkForUpdate(opts = {}) {
  const current = stripVersionPrefix(opts.currentVersion);
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const timeoutMs = opts.timeoutMs ?? UPDATE_TIMEOUT_MS;
  if (!fetchImpl) return fail(current, '環境不支援 fetch');
  if (!parseVersion(current)) return fail(current, '無法判讀目前版本');

  let latest;
  let url;
  let downloadUrl;
  let source;
  try {
    try {
      const rel = await fetchJson(fetchImpl, API_LATEST_URL, { Accept: 'application/vnd.github+json' }, timeoutMs);
      latest = stripVersionPrefix(rel && rel.tag_name);
      const page = rel && typeof rel.html_url === 'string' ? rel.html_url : '';
      url = page.startsWith(`${REPO_PAGE_URL}/`) ? page : REPO_PAGE_URL;
      downloadUrl = url;
      source = 'release';
    } catch (e) {
      if (!(e instanceof HttpStatusError) || e.status !== 404) throw e;
      // 尚未發佈 Release：改讀 main 分支的 manifest.json
      const mf = await fetchJson(fetchImpl, RAW_MANIFEST_URL, { Accept: 'application/json' }, timeoutMs);
      latest = stripVersionPrefix(mf && mf.version);
      url = REPO_PAGE_URL;
      downloadUrl = MAIN_ZIP_URL;
      source = 'manifest';
    }
  } catch (e) {
    return fail(current, errorText(e));
  }

  if (!parseVersion(latest)) return fail(current, '無法判讀最新版本');
  return {
    ok: true,
    hasUpdate: compareVersions(latest, current) > 0,
    current, latest, url, downloadUrl, source, error: null,
  };
}

/**
 * 含 24 小時快取的檢查。成功結果與 checkedAt 存進 storage（chrome.storage.local 形式）。
 * force=true（手動）一律重新查詢；失敗不寫快取。
 * @param {{currentVersion:string, storage?:object, fetchImpl?:Function, now?:number, force?:boolean, timeoutMs?:number, intervalMs?:number}} opts
 */
export async function getUpdateStatus(opts = {}) {
  const current = stripVersionPrefix(opts.currentVersion);
  const storage = opts.storage || null;
  const now = opts.now ?? Date.now();
  const intervalMs = opts.intervalMs ?? UPDATE_INTERVAL_MS;

  let cached = null;
  if (storage) {
    try {
      const data = await storage.get(UPDATE_STORAGE_KEY);
      cached = data ? data[UPDATE_STORAGE_KEY] : null;
    } catch (_) { cached = null; }
  }
  const cacheOk = cached && cached.ok && typeof cached.checkedAt === 'number' && parseVersion(cached.latest);
  if (!opts.force && cacheOk && cached.checkedAt <= now && now - cached.checkedAt < intervalMs) {
    // 以目前版本重新計算（使用者可能已更新過）
    return { ...cached, current, hasUpdate: compareVersions(cached.latest, current) > 0, fromCache: true };
  }

  const result = await checkForUpdate({
    currentVersion: current, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs,
  });
  if (result.ok && storage) {
    try { await storage.set({ [UPDATE_STORAGE_KEY]: { ...result, checkedAt: now } }); } catch (_) { /* 快取寫入失敗不影響結果 */ }
  }
  return { ...result, fromCache: false };
}

/** 只讀快取（不發網路）：開設定視窗時用來決定是否顯示新版本提示 */
export async function readCachedUpdate(opts = {}) {
  const current = stripVersionPrefix(opts.currentVersion);
  if (!opts.storage) return null;
  try {
    const data = await opts.storage.get(UPDATE_STORAGE_KEY);
    const c = data ? data[UPDATE_STORAGE_KEY] : null;
    if (!c || !c.ok || !parseVersion(c.latest)) return null;
    return { ...c, current, hasUpdate: compareVersions(c.latest, current) > 0, fromCache: true };
  } catch (_) {
    return null;
  }
}
