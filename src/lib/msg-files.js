/**
 * 對話訊息的文字 / JSON 檔案附件工具（純函式，無 DOM、無 chrome API；側欄與測試共用）。
 * 檔案內容以 <attached_file> 區塊放進送給 AI 的使用者訊息文字中；
 * 訊息本身只存 `files: [{ name, chars, truncated, text }]`，重新載入或重試時可用同一份內容重送。
 */

export const MAX_FILES_PER_MESSAGE = 10;
/** 單一檔案最多保留的字元數（超過則截斷並標記 truncated） */
export const MAX_FILE_CHARS = 200000;
/** 同一則訊息所有檔案的字元數合計上限 */
export const MAX_TOTAL_FILE_CHARS = 500000;

/** 依副檔名（小寫、含點）判定為文字檔 */
export const TEXT_FILE_EXTENSIONS = [
  '.json', '.txt', '.csv', '.tsv', '.md', '.pine', '.js', '.mjs', '.ts', '.py',
  '.log', '.xml', '.yaml', '.yml', '.ini', '.sql', '.html', '.css',
];

/** 檔案選擇器的 accept 屬性：圖片 + 文字副檔名 */
export const FILE_INPUT_ACCEPT = ['image/*', ...TEXT_FILE_EXTENSIONS].join(',');

/** 取副檔名（小寫、含點）；沒有副檔名回傳空字串 */
function extOf(name) {
  const base = String(name ?? '').split(/[\\/]/).pop() || '';
  const i = base.lastIndexOf('.');
  return i > 0 || (i === 0 && base.length > 1) ? base.slice(i).toLowerCase() : '';
}

/** 是否為可附加的文字檔：副檔名在清單內，或 MIME 為 text/* 或 application/json */
export function isTextAttachment(name, mime) {
  if (TEXT_FILE_EXTENSIONS.includes(extOf(name))) return true;
  const t = String(mime ?? '').split(';')[0].trim().toLowerCase();
  return t.startsWith('text/') || t === 'application/json';
}

/**
 * 解碼檔案位元組為文字：UTF-8、移除 BOM；含 NUL 字元或大量 U+FFFD（亂碼）則拒絕。
 * @returns {{ok: boolean, text: string, reason?: string}}
 */
export function decodeTextFile(bytes) {
  let u8;
  if (bytes instanceof Uint8Array) u8 = bytes;
  else if (bytes instanceof ArrayBuffer) u8 = new Uint8Array(bytes);
  else if (bytes && ArrayBuffer.isView(bytes)) u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  else return { ok: false, text: '', reason: 'invalid' };
  let text = new TextDecoder('utf-8').decode(u8);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.includes('\u0000')) return { ok: false, text: '', reason: 'binary' };
  let bad = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0xfffd) bad++;
  // 超過 1% 為替代字元（至少 3 個）視為非 UTF-8 / 二進位內容
  if (bad >= 3 && bad / text.length > 0.01) return { ok: false, text: '', reason: 'binary' };
  return { ok: true, text };
}

/** 建立附件物件；內容超過 MAX_FILE_CHARS 時截斷並標記 truncated，chars 為保留的字元數 */
export function makeAttachment(name, text) {
  const full = String(text ?? '');
  const truncated = full.length > MAX_FILE_CHARS;
  const kept = truncated ? full.slice(0, MAX_FILE_CHARS) : full;
  return { name: String(name ?? ''), chars: kept.length, truncated, text: kept };
}

function escAttr(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 檔案內容中的 </attached_file 會提早關閉區塊：改成 <\/attached_file（不分大小寫） */
function escContent(s) {
  return String(s ?? '').replace(/<\/(attached_file)/gi, '<\\/$1');
}

/**
 * 把檔案內容組成送給 AI 的文字：每個檔案一個 <attached_file> 區塊，區塊之間空一行，最後接 text。
 * 沒有檔案時原樣回傳 text。
 */
export function buildFilesPrompt(files, text) {
  const list = Array.isArray(files) ? files.filter((f) => f && typeof f.text === 'string') : [];
  if (list.length === 0) return text;
  const blocks = list.map((f) => {
    const chars = Number.isFinite(f.chars) ? f.chars : f.text.length;
    const trunc = f.truncated ? ' truncated="true"' : '';
    return `<attached_file name="${escAttr(f.name)}" chars="${chars}"${trunc}>\n${escContent(f.text)}\n</attached_file>`;
  });
  const tail = text == null ? '' : String(text);
  return tail ? `${blocks.join('\n\n')}\n\n${tail}` : blocks.join('\n\n');
}

/**
 * 依上限挑選可加入的檔案：回傳 { accepted, skipped }。
 * existing 為已附加的檔案；超過 MAX_FILES_PER_MESSAGE 或合計超過 MAX_TOTAL_FILE_CHARS 的後面檔案略過。
 */
export function fitFilesToLimits(existing, incoming) {
  const base = Array.isArray(existing) ? existing : [];
  let count = base.length;
  let total = base.reduce((n, f) => n + (f?.chars || 0), 0);
  const accepted = [];
  const skipped = [];
  for (const f of Array.isArray(incoming) ? incoming : []) {
    if (count + 1 > MAX_FILES_PER_MESSAGE || total + f.chars > MAX_TOTAL_FILE_CHARS) {
      skipped.push(f);
      continue;
    }
    accepted.push(f);
    count++;
    total += f.chars;
  }
  return { accepted, skipped };
}
