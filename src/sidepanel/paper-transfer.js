/**
 * 模擬帳戶「匯出／匯入」按鈕：mountPaperTransfer(el, runtime) 把內容接在 el 後面。
 * 檔案內容一律以 textContent 顯示，不經 innerHTML。
 */
import { exportAccount, exportFileName, validateImport, importAccount } from '../lib/paper/transfer.js';
import { DEFAULT_SETTINGS } from '../lib/paper/engine.js';

const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const LIMITS = [
  ['maxRiskPct', '單筆風險上限', '%'],
  ['autoPauseDdPct', '回撤自動暫停', '%'],
  ['maxLeverage', '槓桿上限', ' 倍'],
  ['maxPositions', '持倉數上限', ''],
  ['maxOrdersPerTurn', '每回合下單上限', ''],
];

/** 檔案會帶入的風險設定；比目前寬鬆的標出來 */
function limitLines(current, next) {
  const now = current ? current.settings : DEFAULT_SETTINGS;
  return [
    '檔案的風險設定也會一併套用：',
    ...LIMITS.map(([k, name, unit]) => {
      const looser = next.settings[k] > now[k];
      return `・${name} ${next.settings[k]}${unit}${looser ? `  ⚠️ 比${current ? '目前' : '預設'}的 ${now[k]}${unit} 寬鬆` : ''}`;
    }),
  ];
}

const clip = (v) => String(v ?? '').replace(/\s+/g, ' ').slice(0, 30);

function summary(s) {
  const open = s.orders.filter((o) => o.status === 'open').length;
  return `餘額 ${Number(s.balance.toFixed(2))} ${clip(s.currency)}，持倉 ${s.positions.length}，掛單 ${open}，已平倉交易 ${s.trades.length} 筆`;
}

function confirmText(current, next, exportedAt) {
  return [
    '要用檔案內容覆蓋目前的模擬帳戶嗎？目前的帳戶會被取代（建議先匯出備份）。',
    '',
    `目前：${current ? summary(current) : '資料損毀，無法讀取（原值已另存備份）'}`,
    `檔案：${summary(next)}${exportedAt ? `（匯出時間 ${clip(exportedAt)}）` : ''}`,
    '',
    ...limitLines(current, next),
    '',
    '匯入後帳戶是「暫停」狀態：AI 不會下新單，請檢查後自行恢復。',
    '檔案裡原有的持倉與掛單仍會依之後的 K 線照常停損、停利或成交。',
  ].join('\n');
}

/**
 * @param {HTMLElement} el 掛載點
 * @param {ReturnType<import('../lib/paper/tools.js').createPaperRuntime>} runtime 使用 load() 與 replaceAccount()
 * @param {{confirm?: (text:string)=>boolean, now?: ()=>Date}} [opts]
 * @returns {{root:HTMLElement, btnExport:HTMLElement, btnImport:HTMLElement, file:HTMLElement, msg:HTMLElement, idle:()=>Promise<void>}}
 */
export function mountPaperTransfer(el, runtime, { confirm = (text) => globalThis.confirm(text), now = () => new Date() } = {}) {
  const doc = el.ownerDocument || globalThis.document;
  const make = (tag, props = {}) => Object.assign(doc.createElement(tag), props);
  const root = make('div', { className: 'cp-form-group' });
  const btnExport = make('button', { type: 'button', className: 'cp-btn-ghost cp-btn-sm', textContent: '匯出帳戶' });
  const btnImport = make('button', { type: 'button', className: 'cp-btn-ghost cp-btn-sm', textContent: '匯入帳戶' });
  const file = make('input', { type: 'file', accept: 'application/json,.json', hidden: true });
  const hint = make('p', {
    className: 'cp-field-hint',
    textContent: '模擬帳戶只存在這個瀏覽器裡；匯出的檔案是唯一的備份與搬移方式。',
  });
  const msg = make('div', { className: 'cp-field-hint' });
  msg.setAttribute('aria-live', 'polite');
  root.append(btnExport, btnImport, file, hint, msg);
  el.append(root);

  const say = (...lines) => msg.replaceChildren(...lines.map((textContent) => make('div', { textContent })));

  async function doExport() {
    const cur = await runtime.load();
    if (!cur.ok) return say(`未匯出：${cur.error}`);
    const at = now();
    const blob = new Blob([JSON.stringify(exportAccount(cur.state, at), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = make('a', { href: url, download: exportFileName(at) });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return say(`已匯出 ${a.download}`);
  }

  async function doImport() {
    const picked = file.files?.[0];
    file.value = ''; // 同一個檔案可以再選一次
    if (!picked) return;
    if (picked.size > MAX_IMPORT_BYTES) return say('匯入失敗：檔案超過 5 MB，不是正常的帳戶檔。帳戶未變更。');
    let data;
    try {
      data = JSON.parse(await picked.text());
    } catch (_) {
      return say('匯入失敗：不是有效的 JSON 檔案。帳戶未變更。');
    }
    const checked = validateImport(data);
    if (!checked.ok) {
      const more = checked.problems.length - 3;
      return say(
        '匯入失敗，帳戶未變更：',
        ...checked.problems.slice(0, 3),
        ...(more > 0 ? [`（另有 ${more} 項問題）`] : []),
      );
    }
    const cur = await runtime.load();
    if (!cur.ok && !cur.corrupt) return say(`匯入失敗：${cur.error}`);
    if (!confirm(confirmText(cur.ok ? cur.state : null, checked.state, data.exportedAt))) return say('已取消匯入，帳戶未變更。');
    const res = await importAccount(data, runtime);
    return say(res.ok ? '已匯入。帳戶目前為暫停狀態，檢查後請自行恢復交易。' : `匯入失敗：${res.error}`);
  }

  let last = Promise.resolve();
  const run = (fn) => () => {
    last = last.then(fn).catch((err) => say(`操作失敗：${err?.message || err}`));
  };
  btnExport.addEventListener('click', run(doExport));
  btnImport.addEventListener('click', () => file.click());
  file.addEventListener('change', run(doImport));

  return { root, btnExport, btnImport, file, msg, idle: () => last };
}
