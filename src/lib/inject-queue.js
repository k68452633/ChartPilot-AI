/**
 * 執行中插入新指令的佇列（純模組，不碰 DOM，可單元測試）。
 *
 * 使用者在 AI 執行中送出的訊息先排進佇列：
 *  - API 模式：只有純文字項目會在下一個工具邊界插入（drainText）；帶圖片的項目不在回合中途插入。
 *  - Claude CLI 模式：文字與圖片立刻送給執行中的 CLI（createLiveInject）；收到 helper 的確認才移出佇列。
 *  - 回合正常結束後，剩下的項目（takeRest）合併成一則訊息自動送出；停止／錯誤時退回輸入框。
 */

import { MAX_IMAGES_PER_MESSAGE } from './msg-images.js';

/** 插入到模型面前的固定前綴（API 與 CLI 路徑共用） */
export const INJECT_FRAME = '[使用者在執行中補充的新指令，請優先納入]';

/** 把使用者補充的文字加上前綴；空字串回傳空字串 */
export function frameInjected(text) {
  const t = String(text ?? '').trim();
  return t ? `${INJECT_FRAME}\n${t}` : '';
}

/** 把插入的文字接在原本使用者提問之後（存檔與下一回合的歷史用，保持 user → assistant 交錯） */
export function appendInjectedText(baseText, injectedText) {
  const framed = frameInjected(injectedText);
  if (!framed) return String(baseText ?? '');
  const base = String(baseText ?? '');
  return base ? `${base}\n\n${framed}` : framed;
}

/**
 * 把回合中已插入的文字（與圖片）寫回歷史：以新物件取代 entry（不修改原物件，避免影響仍在使用它的請求）。
 * 找不到 entry（例如被安全機制擋下的提問已移出歷史）時不改動，避免產生連續兩則 user 訊息。
 * @returns {Array} 新的歷史陣列
 */
export function mergeInjectedIntoHistory(history, entry, texts, images = []) {
  const list = Array.isArray(history) ? [...history] : [];
  const joined = (Array.isArray(texts) ? texts : [texts])
    .map((t) => String(t ?? '').trim())
    .filter(Boolean)
    .join('\n\n');
  if (!joined) return list;
  const idx = entry ? list.lastIndexOf(entry) : -1;
  if (idx < 0) return list;
  const next = { ...entry, text: appendInjectedText(entry.text, joined) };
  if (images.length) next.images = [...(entry.images || []), ...images];
  list[idx] = next;
  return list;
}

/** 合併多個項目成一則訊息：文字以空行相接，圖片依序最多 maxImages 張 */
export function combineItems(items, maxImages = MAX_IMAGES_PER_MESSAGE) {
  const list = Array.isArray(items) ? items : [];
  const text = list
    .map((it) => String(it?.text ?? '').trim())
    .filter(Boolean)
    .join('\n\n');
  const images = list.flatMap((it) => (Array.isArray(it?.images) ? it.images : [])).filter(Boolean);
  return { text, images: images.slice(0, maxImages), droppedImages: Math.max(0, images.length - maxImages) };
}

let seq = 0;
function defaultId() {
  seq += 1;
  return `inj-${Date.now().toString(36)}-${seq}`;
}

/**
 * 建立佇列。項目為 { id, text, images }；已送給 CLI、尚未確認的另有 sent: true。
 * @param {{ idFn?: () => string }} [opts]
 */
export function createInjectQueue({ idFn = defaultId } = {}) {
  let pending = [];
  const copy = (it) => ({ id: it.id, text: it.text, images: [...it.images], ...(it.sent ? { sent: true } : {}) });

  return {
    /** 加入一項；文字與圖片都空則回傳 null */
    push({ text = '', images = [] } = {}) {
      const t = String(text ?? '').trim();
      const imgs = (Array.isArray(images) ? images : []).filter((u) => typeof u === 'string' && u);
      if (!t && imgs.length === 0) return null;
      const item = { id: idFn(), text: t, images: imgs };
      pending.push(item);
      return copy(item);
    },
    /** 移除尚未送出的項目（已送給 CLI 的無法收回）；成功回傳 true */
    remove(id) {
      const before = pending.length;
      pending = pending.filter((it) => it.id !== id || it.sent);
      return pending.length !== before;
    },
    /** 標記為已送給 CLI、等待確認 */
    markSent(id) {
      const item = pending.find((it) => it.id === id);
      if (item) item.sent = true;
    },
    /** CLI 已讀到：移出佇列並回傳該項目；不在佇列中回傳 null */
    confirm(id) {
      const item = pending.find((it) => it.id === id && it.sent);
      if (!item) return null;
      pending = pending.filter((it) => it !== item);
      return copy(item);
    },
    /** 回合結束仍未確認的項目改回「未送出」（之後當下一則訊息送出或退回輸入框） */
    resetSent() {
      for (const it of pending) delete it.sent;
    },
    /** 取出所有純文字項目（視為已插入，從佇列移除）；帶圖片的項目留在佇列 */
    drainText() {
      const taken = pending.filter((it) => it.images.length === 0);
      if (taken.length === 0) return [];
      pending = pending.filter((it) => it.images.length > 0);
      return taken.map(copy);
    },
    /** 取出剩下的全部項目並清空佇列 */
    takeRest() {
      const rest = pending.map(copy);
      pending = [];
      return rest;
    },
    /** 目前等待中的項目（副本） */
    list() {
      return pending.map(copy);
    },
    get size() {
      return pending.length;
    },
  };
}

/**
 * 單一回合的即時插入通道（CLI 模式）。佇列項目送出後仍留在佇列，helper 回 injected（confirm）才移除，
 * 所以沒確認的項目不會遺失。supported=false：這個 CLI 不支援（codex、agy），只能等本輪結束。
 * @param {{ queue: object, supported?: boolean, onChange?: () => void, onInjected?: (item: object) => void }} opts
 */
export function createLiveInject({ queue, supported = true, onChange, onInjected }) {
  let send = null;
  let deferred = !supported;
  let used = false;
  /** 把還沒送出的項目依序送出（通道未就緒時什麼都不做，attach 時再送） */
  const flush = () => {
    if (!send) return;
    let changed = false;
    for (const item of queue.list()) {
      if (item.sent || !send(item)) continue;
      queue.markSent(item.id);
      used = true;
      changed = true;
    }
    if (changed) onChange?.();
  };
  return {
    flush,
    /** helper 回 ready 且支援插入；sendFn(item) 回傳是否送出成功 */
    attach(sendFn) {
      send = sendFn;
      deferred = false;
      flush();
      onChange?.();
    },
    confirm(id) {
      const item = queue.confirm(id);
      if (item) onInjected?.(item);
    },
    /** 回合結束，或 helper／CLI 不支援插入 */
    close() {
      send = null;
      deferred = true;
      queue.resetSent();
      onChange?.();
    },
    /** true：現在加入的項目要等本輪結束才會送出 */
    get deferred() {
      return deferred;
    },
    /** true：本輪送出過補充，這則回覆可能含不只一段回答 */
    get used() {
      return used;
    },
  };
}

/** 尚未插入的補充指令訊息上顯示的狀態 */
export function injectChipLabel({ sent = false, deferred = false } = {}) {
  if (sent) return '已送達，AI 完成目前步驟後讀取';
  return deferred ? '本輪結束後送出' : '等待插入';
}
