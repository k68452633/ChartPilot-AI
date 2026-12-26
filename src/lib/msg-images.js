/**
 * 對話訊息的圖片工具（側欄 / llm.js / cli-bridge.js 共用）。
 * 新格式：訊息帶 `images: [dataUrl...]`（最多 MAX_IMAGES_PER_MESSAGE 張）；
 * 舊版存檔只有單一 `image`，一律經 msgImages() 讀取，舊工作階段仍能顯示與送出。
 */

export const MAX_IMAGES_PER_MESSAGE = 20;
/** 單次 API 請求最多帶幾張圖（由新到舊計算，更舊的圖改為文字 [image]） */
export const MAX_IMAGES_PER_REQUEST = 20;

/** 取得訊息的所有圖片（相容舊版單張 `image` 欄位） */
export function msgImages(m) {
  if (!m) return [];
  if (Array.isArray(m.images)) return m.images.filter((u) => typeof u === 'string' && u);
  return typeof m.image === 'string' && m.image ? [m.image] : [];
}

/**
 * 套用單次請求的圖片額度：由最新往最舊走，累計到 maxImages 張為止；
 * 超出的圖片從訊息中移除，並在該訊息文字後加上 "[image]"（保留原文字）。
 * 不修改傳入的歷史，回傳新陣列（沒有超出時原物件原樣保留）。
 */
export function applyImageBudget(history, maxImages = MAX_IMAGES_PER_REQUEST) {
  const list = Array.isArray(history) ? history : [];
  let remaining = maxImages;
  const out = new Array(list.length);
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    const imgs = m && m.role === 'user' ? msgImages(m) : [];
    if (imgs.length === 0) {
      out[i] = m;
      continue;
    }
    if (imgs.length <= remaining) {
      remaining -= imgs.length;
      out[i] = m;
      continue;
    }
    const keep = imgs.slice(0, Math.max(0, remaining));
    const dropped = imgs.length - keep.length;
    remaining -= keep.length;
    const marks = Array(dropped).fill('[image]').join(' ');
    const { image: _legacy, ...rest } = m;
    out[i] = { ...rest, images: keep, text: `${m.text ? `${m.text} ` : ''}${marks}` };
  }
  return out;
}

/** 送出前的圖片總量上限（base64 字元數合計，40 MiB） */
export const MAX_TOTAL_IMAGE_BYTES = 40 * 1024 * 1024;

/** 各家 API 都接受的圖片格式 */
export const SUPPORTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

/** dataUrl 是否為支援的圖片格式（png / jpeg / webp / gif，base64 編碼） */
export function isSupportedImageDataUrl(url) {
  const m = /^data:([^;,]+);base64,/i.exec(typeof url === 'string' ? url : '');
  return !!m && SUPPORTED_IMAGE_TYPES.includes(m[1].toLowerCase());
}

/** 圖片清單的 base64 字元數合計（只算逗號後的資料部分） */
export function totalImageBase64Bytes(urls) {
  let total = 0;
  for (const u of Array.isArray(urls) ? urls : []) {
    if (typeof u !== 'string') continue;
    const comma = u.indexOf(',');
    total += comma >= 0 ? u.length - comma - 1 : u.length;
  }
  return total;
}
