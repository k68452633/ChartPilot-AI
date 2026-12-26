/**
 * 「匯出分析」純函式（無 DOM、無 chrome API；側欄與測試共用）。
 * 一次匯出 = chartpilot-<商品>-<yyyyMMdd-HHmm>.json（含 AI 文字、Pine 區塊、繪圖規格、截圖 data URL），
 * 另附截圖 .jpg 與每個 Pine 區塊各一個 .pine。
 */

export const EXPORT_FORMAT = 'chartpilot-analysis';
export const EXPORT_VERSION = 1;

/** 圍欄語言是否為 Pine（```pine、```pinescript、```pine-script、```pine_script；不分大小寫） */
function isPineLang(info) {
  const first = String(info || '').trim().split(/\s+/)[0].toLowerCase();
  return /^pine(?:[-_]?script)?$/.test(first);
}

/**
 * 取出文字中所有 Pine 程式碼區塊（依出現順序）。
 * 以逐行掃描處理圍欄：關閉圍欄需至少與開啟圍欄一樣多的反引號，因此區塊內的較短圍欄不會提早結束。
 * 沒有關閉圍欄（回覆被截斷）時，保留已收到的內容。空區塊略過。
 * @param {string} text
 * @returns {string[]} 每個區塊的程式碼（去掉前後空白行，保留內部縮排）
 */
export function extractPineBlocks(text) {
  const out = [];
  if (typeof text !== 'string' || !text) return out;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let open = null; // { len, pine, buf }
  const flush = () => {
    if (open && open.pine) {
      const code = open.buf.join('\n').replace(/^\n+|\s+$/g, '');
      if (code.trim()) out.push(code);
    }
    open = null;
  };
  for (const line of lines) {
    if (!open) {
      const m = /^ {0,3}(`{3,})([^`]*)$/.exec(line);
      if (m) open = { len: m[1].length, pine: isPineLang(m[2]), buf: [] };
      continue;
    }
    const close = /^ {0,3}(`{3,})\s*$/.exec(line);
    if (close && close[1].length >= open.len) {
      flush();
    } else {
      open.buf.push(line);
    }
  }
  flush();
  return out;
}

const pad2 = (n) => String(n).padStart(2, '0');

/** yyyyMMdd-HHmm（本地時間） */
export function formatStamp(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '00000000-0000';
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

/** 商品代號轉成可放進檔名的字串（"TWSE:2330" → "TWSE-2330"）；空值回 "chart" */
export function sanitizeSymbolForFile(symbol) {
  const s = String(symbol || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\\/:*?"<>|\s]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60);
  return s || 'chart';
}

/**
 * 匯出的所有檔名。
 * @param {{symbol?: string, date?: Date|number, pineCount?: number}} p
 * @returns {{base: string, json: string, jpg: string, pine: string[]}}
 */
export function buildExportFilenames({ symbol, date, pineCount = 0 } = {}) {
  const base = `chartpilot-${sanitizeSymbolForFile(symbol)}-${formatStamp(date ?? new Date())}`;
  const n = Math.max(0, Math.floor(Number(pineCount) || 0));
  const pine = [];
  for (let i = 0; i < n; i++) pine.push(n === 1 ? `${base}.pine` : `${base}-${i + 1}.pine`);
  return { base, json: `${base}.json`, jpg: `${base}.jpg`, pine };
}

/**
 * 組出匯出的 JSON 物件。
 * @param {object} p
 * @param {string} p.symbol
 * @param {string} [p.interval]       已知的時框（空字串／未知則不寫入 timeframe）
 * @param {string} p.text             AI 回覆全文
 * @param {{symbol?:string,updatedAt?:number,specs?:object[]}|null} [p.drawings]  cp_local_drawings 該商品的紀錄
 * @param {string|null} [p.screenshot] data URL；擷取失敗給 null
 * @param {string} [p.screenshotNote]  沒有截圖時的原因
 * @param {Date|number} [p.now]        分析產生時間（createdAt）；預設現在
 * @param {Date|number} [p.exportedAt] 匯出時間；預設現在
 */
export function buildAnalysisExport({ symbol, interval, text, drawings, screenshot, screenshotNote, now, exportedAt } = {}) {
  const created = now instanceof Date ? now : new Date(now ?? Date.now());
  const exported = exportedAt instanceof Date ? exportedAt : new Date(exportedAt ?? Date.now());
  const specs = Array.isArray(drawings?.specs) ? drawings.specs : [];
  const out = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    symbol: String(symbol || ''),
  };
  if (interval) out.timeframe = String(interval);
  out.createdAt = Number.isNaN(created.getTime()) ? null : created.toISOString();
  out.exportedAt = Number.isNaN(exported.getTime()) ? null : exported.toISOString();
  out.text = typeof text === 'string' ? text : '';
  out.pineBlocks = extractPineBlocks(out.text);
  out.drawings = {
    count: specs.length,
    updatedAt: drawings?.updatedAt ?? null,
    specs,
  };
  if (typeof screenshot === 'string' && screenshot.startsWith('data:')) {
    out.screenshot = screenshot;
  } else {
    out.screenshot = null;
    out.screenshotNote = screenshotNote || '沒有截圖';
  }
  return out;
}

/** data URL → { mime, bytes }；格式不符回 null（支援 base64 與百分比編碼） */
export function dataUrlToBytes(dataUrl) {
  const m = /^data:([^;,]*)((?:;[^;,]*)*),(.*)$/s.exec(String(dataUrl || ''));
  if (!m) return null;
  const mime = m[1] || 'application/octet-stream';
  const isB64 = /;base64/i.test(m[2]);
  try {
    if (isB64) {
      const bin = atob(m[3]);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return { mime, bytes };
    }
    return { mime, bytes: new TextEncoder().encode(decodeURIComponent(m[3])) };
  } catch (_) {
    return null;
  }
}
