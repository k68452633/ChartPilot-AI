/**
 * ChartPilot AI — page-bridge.js
 * 注入於 TradingView 頁面 MAIN World（真實 window 環境）。
 * 特色：
 *  1. 啟動時綁定一次性隨機 Nonce，防止外部網頁腳本偽造 postMessage 指令。
 *  2. 直接存取 window.TradingViewApi 與 Webpack 內部 Monaco Editor，達成毫秒級「秒讀 K 線、秒畫線」。
 *  3. 所有 AI 繪圖預設加上 lock / disableSelection / disableSave / disableUndo，零卡頓且對伺服器零存檔流量。
 *  4. 內建 draw_batch 批次繪圖引擎，一次完成整組支撐壓力區間、水平線、斐波那契與多空倉位框繪製。
 */

;(function () {
  'use strict';

  const currentScript = document.currentScript || document.getElementById('cp-page-bridge-script');
  const BRIDGE_NONCE = (currentScript && currentScript.dataset && currentScript.dataset.cpNonce) || '';
  if (currentScript && currentScript.dataset) {
    delete currentScript.dataset.cpNonce;
  }

  let monacoApi = null;
  let webpackRequire = null;
  const BRIDGE_ERR_TAG = '__cpBridgeError';

  function bridgeError(result, error) {
    return { [BRIDGE_ERR_TAG]: true, result, error };
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function normUnixSec(t) {
    const n = Number(t);
    if (!Number.isFinite(n)) return null;
    return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
  }

  function hexToRgba(hex, alpha = 0.18) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || '').trim());
    if (!m) return hex;
    return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${alpha})`;
  }

  // ── 1. 取得 Webpack Runtime 與內部 Monaco Editor ─────────────────────────────
  function captureWebpackRequire() {
    return new Promise((resolve, reject) => {
      try {
        const chunks = window.webpackChunktradingview;
        if (!chunks) {
          reject(new Error('找不到 webpackChunktradingview'));
          return;
        }
        const chunkId = 'cp_bridge_' + Date.now();
        chunks.push([
          [chunkId],
          {
            [chunkId]: function (_mod, _exp, req) {
              webpackRequire = req;
              resolve(req);
            },
          },
          function (req) {
            webpackRequire = req;
            try { req(chunkId); } catch (_) {}
          },
        ]);
        setTimeout(() => {
          if (!webpackRequire) reject(new Error('擷取 webpack runtime 逾時'));
        }, 3500);
      } catch (e) {
        reject(e);
      }
    });
  }

  function findMonacoInCache(req) {
    const cache = req && req.c;
    if (!cache) return null;
    for (const id in cache) {
      try {
        const exp = cache[id] && cache[id].exports;
        if (!exp) continue;
        if (
          exp.editor &&
          typeof exp.editor.create === 'function' &&
          typeof exp.editor.getModels === 'function' &&
          typeof exp.editor.getEditors === 'function'
        ) {
          return exp;
        }
        if (
          exp.default &&
          exp.default.editor &&
          typeof exp.default.editor.create === 'function' &&
          typeof exp.default.editor.getEditors === 'function'
        ) {
          return exp.default;
        }
      } catch (_) {}
    }
    return null;
  }

  const PINE_CONTAINER_SELECTORS =
    '.pine-editor-monaco, [data-qa-id="pine-editor-dialog"], [data-name="pine-dialog"], #pine-editor-bottom, [class*="pineEditor"]';

  function pineEditor() {
    try {
      if (!monacoApi && webpackRequire) {
        monacoApi = findMonacoInCache(webpackRequire);
      }
      const api = monacoApi || window.monaco;
      if (!(api && api.editor && typeof api.editor.getEditors === 'function')) return null;
      const eds = api.editor.getEditors();
      if (!eds || !eds.length) return null;

      // 優先選擇錨定在 Pine Editor 容器內且在畫面可見的編輯器實例
      for (let i = 0; i < eds.length; i++) {
        try {
          const dom = eds[i].getDomNode && eds[i].getDomNode();
          if (dom && dom.closest(PINE_CONTAINER_SELECTORS) && dom.offsetParent !== null) {
            return eds[i];
          }
        } catch (_) {}
      }
      for (let i = 0; i < eds.length; i++) {
        try {
          const dom = eds[i].getDomNode && eds[i].getDomNode();
          if (dom && dom.closest(PINE_CONTAINER_SELECTORS)) return eds[i];
        } catch (_) {}
      }
      for (let i = 0; i < eds.length; i++) {
        try {
          if ((eds[i].getValue() || '').includes('//@version')) return eds[i];
        } catch (_) {}
      }
      return eds[eds.length - 1];
    } catch (_) {
      return null;
    }
  }

  async function ensurePineOpen(maxWaitMs = 10000) {
    if (pineEditor() && document.querySelector('.monaco-mouse-cursor-text')) {
      return { opened: true, method: 'already_open' };
    }
    const btn =
      document.querySelector('[data-name="pine-dialog-button"]') ||
      document.querySelector('[data-name="scripteditor"]') ||
      document.querySelector('[data-name="show-pine-editor-button"]');
    if (btn) btn.click();

    let waited = 0;
    while (waited < maxWaitMs) {
      if (
        document.querySelector(
          '.monaco-mouse-cursor-text, [data-name="pine-dialog"] .monaco-editor, [data-qa-id="pine-editor-dialog"] .monaco-editor'
        )
      ) {
        if (!monacoApi && webpackRequire) {
          try { monacoApi = findMonacoInCache(webpackRequire); } catch (_) {}
        }
        if (pineEditor()) return { opened: true, method: btn ? 'clicked_button' : 'detected' };
      }
      await sleep(120);
      waited += 120;
    }
    return { opened: false, method: 'timeout' };
  }

  function pineEditorState() {
    const domOpen = !!document.querySelector(
      '#pine-editor-bottom .monaco-editor, [data-qa-id="pine-editor-dialog"] .monaco-editor, [data-name="pine-dialog"] .monaco-editor'
    );
    const state = { is_open: domOpen, is_read_only: null, script_name: null };
    try {
      const dlg = document.querySelector(
        '[data-qa-id="pine-editor-dialog"], [data-name="pine-dialog"], #pine-editor-bottom'
      );
      if (dlg) {
        const txt = (dlg.textContent || '').toLowerCase();
        if (txt.includes('read-only') || txt.includes('create a working copy') || txt.includes('唯讀')) {
          state.is_read_only = true;
        } else if (domOpen) {
          state.is_read_only = false;
        }
        const titleEl = dlg.querySelector('[class*="title"], [data-qa-id*="title"]');
        if (titleEl) state.script_name = (titleEl.textContent || '').trim() || null;
      }
    } catch (_) {}
    return state;
  }

  function backupPush() {
    try {
      const ed = pineEditor();
      const cur = ed ? ed.getValue() || '' : '';
      if (!cur.trim()) return;
      const stack = window.__cp_pine_backups || [];
      if (stack.length >= 20) stack.shift();
      stack.push(cur);
      window.__cp_pine_backups = stack;
    } catch (_) {}
  }

  // ── 自動儲存的防覆寫追蹤：記住 AI 開始寫入前編輯器裡是哪支腳本 ──
  // 用整支新程式碼蓋掉使用者原本開著的「另一支」腳本時標為 foreign，pine_save 就不存，以免蓋掉它的雲端版本。
  const normCode = (s) => String(s || '').replace(/\r\n?/g, '\n').trim();
  function declaredTitle(code) {
    const m = /^[ \t]*(?:indicator|strategy|library)\s*\(\s*(?:title\s*=\s*)?(["'])((?:\\.|(?!\1).)*)\1/m.exec(normCode(code));
    return m ? m[2].trim() : '';
  }
  const RE_GENERIC_TITLE = /^(my |untitled|unnamed|我的|未命名|無標題|无标题)/i; // 很多腳本共用的預設名稱，不能當作同一支的證據
  /** 空白或 TradingView 新腳本範本：蓋掉它不會損失任何東西 */
  function isBlankScript(code) {
    const lines = normCode(code).split('\n').filter((l) => l.trim() && !l.trim().startsWith('//'));
    return lines.length === 0 || (lines.length <= 4 && /^(my script|my strategy|untitled|我的腳本|我的脚本)/i.test(declaredTitle(code)));
  }
  /** 編輯器目前的內容是否仍是追蹤中的那支腳本（使用者可能手動改過，或換開別的腳本） */
  function isTrackedScript(t, current, name) {
    if (!t) return false;
    if (normCode(current) === t.last) return true;
    if (name && t.name) return name === t.name;
    const title = declaredTitle(current);
    return Boolean(title) && title === declaredTitle(t.last);
  }
  function currentScriptName() {
    try { return pineEditorState().script_name || ''; } catch (_) { return ''; }
  }
  function isMostlyRewritten(prev, next) {
    const lines = (s) => normCode(s).split('\n').map((l) => l.trim()).filter(Boolean);
    const a = lines(prev);
    const kept = new Set(lines(next));
    return a.length > 0 && a.filter((l) => kept.has(l)).length < a.length / 2;
  }
  /** edit：局部修改（同一支腳本，標題改了也算）；否則是整支換掉 */
  function trackWrite(prev, next, edit) {
    const isEdit = edit && !isMostlyRewritten(prev, next); // 用局部修改換掉大半內容，等於換了一支腳本
    const name = currentScriptName();
    let t = window.__cp_pine_track;
    if (!isTrackedScript(t, prev, name)) t = { base: normCode(prev), foreign: false };
    if (isEdit) {
      if (!t.foreign) t = { ...t, base: normCode(next) };
    } else {
      const title = declaredTitle(t.base);
      const same = normCode(next) === t.base || (title && !RE_GENERIC_TITLE.test(title) && title === declaredTitle(next));
      t = { ...t, foreign: !same && !isBlankScript(t.base) };
    }
    window.__cp_pine_track = { ...t, last: normCode(next), name };
  }
  /** 可以自動儲存回傳 ''，否則回傳原因 */
  function autoSaveBlockReason(current) {
    const t = window.__cp_pine_track;
    if (!isTrackedScript(t, current, currentScriptName())) return '無法確認編輯器裡是 AI 剛寫入的腳本，為避免覆蓋其他腳本，未自動儲存';
    if (!t.foreign) return '';
    const title = declaredTitle(t.base);
    return `編輯器原本開著另一支腳本${title ? `「${title.slice(0, 40)}」` : ''}，為避免覆蓋它的雲端版本，未自動儲存；請用「建立副本」或新腳本另存`;
  }
  /** 存檔成功後，編輯器內容就是一支真正的雲端腳本，不再當作空白新腳本 */
  function trackSaved(current) {
    const t = window.__cp_pine_track;
    if (t) window.__cp_pine_track = { ...t, base: normCode(current), last: normCode(current), name: currentScriptName(), foreign: false };
  }
  // ── 防覆寫追蹤結束 ──

  function writeIntoEditor(ed, code, isEdit = false) {
    try { trackWrite(ed.getValue ? ed.getValue() : '', code, isEdit); } catch (_) { window.__cp_pine_track = null; }
    const model = ed.getModel ? ed.getModel() : null;
    if (model && model.getFullModelRange && ed.executeEdits) {
      const fullRange = model.getFullModelRange();
      if (ed.focus) ed.focus();
      ed.executeEdits('chartpilot', [{ range: fullRange, text: code, forceMoveMarkers: true }]);
      try { ed.setPosition && ed.setPosition({ lineNumber: 1, column: 1 }); } catch (_) {}
      return true;
    }
    if (model && model.setValue) {
      model.setValue(code);
      return true;
    }
    if (ed.setValue) {
      ed.setValue(code);
      return true;
    }
    return false;
  }

  function applyEdits(edits) {
    const ed = pineEditor();
    if (!ed || !monacoApi) return false;
    const model = ed.getModel();
    if (!model || !Array.isArray(edits) || edits.length === 0) return false;
    const lineCount = model.getLineCount();
    const ops = [];
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i];
      const s = e.startLine;
      const en = e.endLine;
      if (s < 1 || en < s || en > lineCount) return false;
      const endCol = model.getLineContent(en).length + 1;
      const range = new monacoApi.Range(s, 1, en, endCol);
      ops.push({ range, text: e.text != null ? e.text : '', forceMoveMarkers: true });
    }
    ed.executeEdits('chartpilot-diff', ops);
    return true;
  }

  function getMarkers() {
    if (!monacoApi && webpackRequire) {
      try { monacoApi = findMonacoInCache(webpackRequire); } catch (_) {}
    }
    const ed = pineEditor();
    try {
      if (ed && typeof ed.getCurrentModelMarkers === 'function') {
        return ed.getCurrentModelMarkers().map((m) => ({
          message: m.message,
          startLineNumber: m.startLineNumber,
          endLineNumber: m.endLineNumber,
          startColumn: m.startColumn,
          severity: m.severity,
        }));
      }
      if (monacoApi && monacoApi.editor && typeof monacoApi.editor.getModelMarkers === 'function') {
        return monacoApi.editor.getModelMarkers({}).map((m) => ({
          message: m.message,
          startLineNumber: m.startLineNumber,
          endLineNumber: m.endLineNumber,
          startColumn: m.startColumn,
          severity: m.severity,
        }));
      }
    } catch (_) {}
    return [];
  }

  // 單次 pine_read_script 回傳的程式碼預算（以 JSON 編碼後的 UTF-8 位元組估算）。
  // Claude CLI 會把超過約 50K 字元（或 MAX_MCP_OUTPUT_TOKENS，預設 25K tokens）的 MCP 結果
  // 存成檔案、只給模型看約 2KB 預覽；20,000 位元組 ≤ 20,000 字元，CJK 註解最多約 6.7K 字，
  // 兩個上限都留有 2 倍以上餘裕。
  const PINE_READ_MAX_BYTES = 20000;

  function utf8Len(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }

  /**
   * 純函式：依行號（1 起算、含頭尾）切出程式碼片段，且片段在 JSON 編碼後不超過 maxBytes。
   * 片段一定以完整行結束；至少回傳一行（即使單行超過預算）。行首不加行號，
   * 讓模型可直接把原文複製到 pine_edit_script 的 old_text。
   */
  function pageScriptLines(code, startLine, endLine, maxBytes) {
    const budget = Number(maxBytes) > 0 ? Number(maxBytes) : PINE_READ_MAX_BYTES;
    const src = String(code == null ? '' : code);
    const all = src.split(/\r\n|\r|\n/);
    const total = all.length;
    const hasStart = startLine !== undefined && startLine !== null && startLine !== '';
    const hasEnd = endLine !== undefined && endLine !== null && endLine !== '';
    const s0 = hasStart ? Math.trunc(Number(startLine)) : 1;
    const e0 = hasEnd ? Math.trunc(Number(endLine)) : total;
    if (!Number.isFinite(s0) || !Number.isFinite(e0)) {
      return { error: `start_line／end_line 必須是整數（腳本共 ${total} 行）。`, total_lines: total };
    }
    const start = Math.max(1, s0);
    if (start > total) {
      return { error: `start_line ${s0} 超出範圍：腳本共 ${total} 行。`, total_lines: total };
    }
    const end = Math.min(total, e0);
    if (end < start) {
      return { error: `end_line ${e0} 小於 start_line ${start}（腳本共 ${total} 行）。`, total_lines: total };
    }
    let used = 2; // JSON 字串的雙引號
    let last = start - 1;
    for (let i = start; i <= end; i++) {
      // JSON.stringify 會跳脫引號、反斜線與控制字元；行與行之間的換行在 JSON 中是 "\n"（2 字元）
      const cost = utf8Len(JSON.stringify(all[i - 1])) - 2 + (i > start ? 2 : 0);
      if (i > start && used + cost > budget) break;
      used += cost;
      last = i;
    }
    const truncated = last < end;
    return {
      code: all.slice(start - 1, last).join('\n'),
      total_lines: total,
      returned: { start, end: last },
      truncated,
      next_start_line: truncated ? last + 1 : null,
      whole: start === 1 && last === total,
    };
  }

  function pineReadResult(code, p) {
    const args = p && typeof p === 'object' ? p : {};
    const ranged = args.start_line != null || args.end_line != null;
    const pg = pageScriptLines(code, args.start_line, args.end_line, PINE_READ_MAX_BYTES);
    const state = pineEditorState();
    if (pg.error) return bridgeError({ total_lines: pg.total_lines, lines: pg.total_lines, state }, pg.error);
    // 沒指定範圍且整份腳本放得下：維持原本的回傳格式
    if (!ranged && pg.whole) return { code, lines: code.split('\n').length, state };
    const out = {
      code: pg.code,
      lines: pg.total_lines,
      total_lines: pg.total_lines,
      returned: pg.returned,
      truncated: pg.truncated,
      next_start_line: pg.next_start_line,
      state,
    };
    if (pg.truncated) {
      out.note =
        `腳本共 ${pg.total_lines} 行，本次只回傳第 ${pg.returned.start}-${pg.returned.end} 行。` +
        `請再呼叫 pine_read_script 並只帶 start_line=${pg.next_start_line}（不要帶 end_line）讀取後續內容，` +
        '直到 truncated 為 false，讀完整份腳本後再修改。code 欄位為原文（行首沒有行號）。';
    }
    return out;
  }

  async function pineReadScript(p) {
    await ensurePineOpen(6000);
    const ed = pineEditor();
    if (ed) {
      return pineReadResult(ed.getValue() || '', p);
    }
    const domLines = document.querySelectorAll('.monaco-editor .view-line');
    if (domLines.length > 0) {
      const code = Array.from(domLines).map((el) => el.textContent || '').join('\n');
      return pineReadResult(code, p);
    }
    return bridgeError({ code: '', lines: 0 }, '無法讀取 Pine 編輯器內容，請先展開底部 Pine 編輯器面板。');
  }

  async function pineSetScript(p) {
    const code = p && typeof p.code === 'string' ? p.code : '';
    if (!code.trim()) return bridgeError(false, '未提供程式碼內容。');

    const openRes = await ensurePineOpen(8000);
    if (!openRes.opened) {
      return bridgeError(false, '無法自動開啟 Pine 編輯器，請先點擊底部「Pine 編輯器」分頁後再試。');
    }

    const st = pineEditorState();
    if (st.is_read_only === true) {
      return bridgeError(
        false,
        `目前編輯器載入的腳本${st.script_name ? `「${st.script_name}」` : ''}為唯讀狀態。請先在 Pine 編輯器點擊「建立工作副本」或從左上角選單建立全新的「指標 / 策略」後再載入。`
      );
    }

    const ed = pineEditor();
    if (!ed) return bridgeError(false, 'Pine 編輯器尚未就緒，請稍候再試。');

    backupPush();
    writeIntoEditor(ed, code);

    // 確認寫入是否未被 TradingView 雲端追蹤機制還原
    const sig = code.trim().slice(0, 60);
    let stuck = false;
    for (let i = 0; i < 8; i++) {
      await sleep(140);
      const cur = (pineEditor()?.getValue() || '').trim().slice(0, 60);
      if (cur === sig) {
        stuck = true;
        break;
      }
    }

    if (!stuck) {
      return bridgeError(
        false,
        'TradingView 拒絕覆寫目前已儲存的雲端腳本。請在 Pine 編輯器左上角選單點選「建立新腳本 (Create new) → 指標／策略」開啟空白腳本後，再按一次「載入編輯器」。'
      );
    }

    await sleep(350);
    const errs = getMarkers().filter((m) => m.severity >= 8);
    return {
      loaded: true,
      lines: code.split('\n').length,
      errors: errs.map((m) => ({ line: m.startLineNumber, message: m.message })),
    };
  }

  // ── 「載入編輯器」：一律開啟全新腳本再寫入，絕不覆蓋使用者原本開著的腳本 ──────────
  function currentEditorCode() {
    try {
      const ed = pineEditor();
      return ed ? ed.getValue() || '' : '';
    } catch (_) {
      return '';
    }
  }

  function countBodyLines(code) {
    return String(code || '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('//')).length;
  }

  function resolveScriptKind(code) {
    if (/(^|\n)\s*strategy\s*\(/.test(code)) return 'strategy';
    if (/(^|\n)\s*library\s*\(/.test(code)) return 'library';
    return 'indicator';
  }

  // 多語系選單文字（英文／繁中／簡中／日文／韓文）
  const RE_CREATE_NEW = /^(create new|new|新建|建立新的?|創建新的?|创建新的?|新增|新規作成|새로 만들기)(\s|…|\.{3}|$)/i;
  const RE_KIND = {
    indicator: /(indicator|指標|指标|インジケーター|지표)/i,
    strategy: /(strategy|策略|ストラテジー|전략)/i,
    library: /(library|程式庫|函式庫|库|ライブラリ|라이브러리)/i,
  };
  const RE_NEW_WORD = /(new|新建|建立|創建|创建|新增|新規|새로)/i;

  function menuItems() {
    return Array.from(
      document.querySelectorAll(
        '[role="menuitem"], [data-role="menuitem"], [class*="menuItem"], [class*="menu-item"], [class*="item-"][class*="menu"]'
      )
    ).filter((el) => el.offsetParent !== null);
  }

  function itemText(el) {
    return (el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function fireHover(el) {
    const r = el.getBoundingClientRect();
    const cx = Math.round(r.left + r.width / 2);
    const cy = Math.round(r.top + r.height / 2);
    const target = document.elementFromPoint(cx, cy) || el;
    const opts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: window };
    ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove'].forEach((t) => {
      try {
        const Ctor = t.startsWith('pointer') && window.PointerEvent ? PointerEvent : MouseEvent;
        target.dispatchEvent(new Ctor(t, { ...opts, pointerType: 'mouse' }));
      } catch (_) {}
    });
    return target;
  }

  function closeMenus() {
    try {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    } catch (_) {}
  }

  function findPineMenuButton() {
    const dlg =
      document.querySelector('[data-qa-id="pine-editor-dialog"], [data-name="pine-dialog"], #pine-editor-bottom') ||
      document;
    let btn =
      dlg.querySelector('[data-qa-id="pine-script-title-button"]') ||
      dlg.querySelector('[data-name="scriptTitle"]') ||
      dlg.querySelector('[class*="titleWrapper"] [class*="arrow"]') ||
      dlg.querySelector('[class*="scriptName"]');
    if (!btn) {
      const wrap = dlg.querySelector('[class*="titlesWrapper"], [class*="titleWrapper"]');
      if (wrap) btn = wrap.querySelector('button, [role="button"]');
    }
    return btn;
  }

  /**
   * 透過 Pine 編輯器標題列選單「建立新的 → 指標／策略／程式庫」開啟空白腳本。
   * 只操作 TradingView 本身的選單，不會在伺服器上建立或儲存任何腳本。
   */
  async function openNewBlankScript(kind) {
    const want = RE_KIND[kind] ? kind : 'indicator';
    const menuBtn = findPineMenuButton();
    if (!menuBtn) return { clicked: false, reason: 'no_menu_button' };

    closeMenus();
    await sleep(120);
    menuBtn.click();
    await sleep(450);

    const findKindLeaf = (list) =>
      list.find((el) => {
        const t = itemText(el);
        return t.length < 24 && RE_KIND[want].test(t);
      });

    let items = menuItems();

    // 情況 A：選單直接有「New indicator / 新建指標」
    const direct = items.find((el) => {
      const t = itemText(el);
      return t.length < 30 && RE_NEW_WORD.test(t) && RE_KIND[want].test(t);
    });
    if (direct) {
      direct.click();
      return { clicked: true, path: 'direct' };
    }

    // 情況 B：「Create new / 建立新的」父選單 → 懸停或點擊展開子選單 → 點「指標／策略」
    const parent = items.find((el) => {
      const t = itemText(el);
      return t.length < 16 && RE_CREATE_NEW.test(t);
    });
    if (parent) {
      const row = parent.closest('[role="menuitem"], [class*="item-"], [class*="menuItem"]') || parent;
      fireHover(row);
      let leaf = null;
      for (let i = 0; i < 10 && !leaf; i++) {
        await sleep(200);
        leaf = findKindLeaf(menuItems().filter((el) => el !== row && !row.contains(el)));
        if (!leaf && i === 4) {
          try { row.click(); } catch (_) {}
        }
        if (!leaf) fireHover(row);
      }
      if (leaf) {
        leaf.click();
        return { clicked: true, path: 'submenu' };
      }
    }

    // 情況 C：部分版面把「建立新的」放在右上角「⋯」更多選項選單中
    const moreBtn = document.querySelector('[data-qa-id="script-more-options"]');
    if (moreBtn) {
      closeMenus();
      await sleep(120);
      moreBtn.click();
      await sleep(450);
      const mItems = menuItems();
      const mDirect = mItems.find((el) => {
        const t = itemText(el);
        return t.length < 30 && RE_NEW_WORD.test(t) && RE_KIND[want].test(t);
      });
      if (mDirect) {
        mDirect.click();
        return { clicked: true, path: 'more_direct' };
      }
      const mParent = mItems.find((el) => {
        const t = itemText(el);
        return t.length < 16 && RE_CREATE_NEW.test(t);
      });
      if (mParent) {
        const mRow = mParent.closest('[role="menuitem"], [class*="item-"], [class*="menuItem"]') || mParent;
        fireHover(mRow);
        let mLeaf = null;
        for (let i = 0; i < 8 && !mLeaf; i++) {
          await sleep(200);
          mLeaf = findKindLeaf(menuItems().filter((el) => el !== mRow && !mRow.contains(el)));
          if (!mLeaf && i === 3) {
            try { mRow.click(); } catch (_) {}
          }
          if (!mLeaf) fireHover(mRow);
        }
        if (mLeaf) {
          mLeaf.click();
          return { clicked: true, path: 'more_submenu' };
        }
      }
    }

    closeMenus();
    return { clicked: false, reason: 'menu_item_not_found', items: items.map(itemText).slice(0, 15) };
  }

  function isUntouchedBlankTemplate(code, state) {
    if (state && state.is_read_only === true) return false;
    const trimmed = String(code || '').trim();
    if (!trimmed) return true;
    const bodyCount = countBodyLines(trimmed);
    // TradingView 預設新建空白指標範本（indicator("My script") + plot(close)）
    if (bodyCount <= 3 && /indicator\s*\(\s*["'](My script|我的腳本|我的脚本)["']\s*\)/.test(trimmed)) {
      return true;
    }
    // TradingView 預設新建空白策略範本（strategy("My strategy", ...)）
    if (
      bodyCount <= 12 &&
      /strategy\s*\(\s*["'](My strategy|我的策略)["']/.test(trimmed) &&
      trimmed.includes('ta.crossover') &&
      trimmed.includes('ta.sma')
    ) {
      return true;
    }
    // TradingView 預設新建空白程式庫範本（library("My library")）
    if (bodyCount <= 6 && /library\s*\(\s*["'](My library|我的程式庫|我的库)["']/.test(trimmed)) {
      return true;
    }
    return false;
  }

  function unsavedPromptVisible() {
    const dlgs = document.querySelectorAll('[role="dialog"], [data-name*="dialog"], [class*="dialog"]');
    for (const d of dlgs) {
      if (d.offsetParent === null) continue;
      const t = (d.textContent || '').toLowerCase();
      if (/unsaved|save changes|儲存變更|保存更改|未儲存|未保存|変更を保存/.test(t)) return true;
    }
    return false;
  }

  async function loadPineAsNewScript(p) {
    const code = p && typeof p.code === 'string' ? p.code : '';
    if (!code.trim()) return bridgeError(false, '未提供程式碼內容。');

    const openRes = await ensurePineOpen(8000);
    if (!openRes.opened) {
      return bridgeError(false, '無法自動開啟 Pine 編輯器，請先點擊底部「Pine 編輯器」分頁後再試。');
    }

    const before = currentEditorCode();
    const beforeState = pineEditorState();
    const sig = code.trim().slice(0, 60);

    // 編輯器是空白／尚未改動的預設新建範本，或已經是同一段程式碼 → 直接寫入即可
    const alreadyOurs = before.trim() && before.trim().slice(0, 60) === sig;
    if (isUntouchedBlankTemplate(before, beforeState) || alreadyOurs) {
      const r = await pineSetScript({ code });
      return r && r[BRIDGE_ERR_TAG]
        ? r
        : {
            ...r,
            newScript: false,
            note: alreadyOurs
              ? '編輯器目前已經是這段程式碼，已更新完成。'
              : '編輯器目前為空白新建範本，已直接載入程式碼。請按 Ctrl+S 命名儲存或點擊「加入圖表」。',
          };
    }

    // 其餘情況一律先開新腳本，保護使用者原本的腳本
    const kind = resolveScriptKind(code);
    const kindZh = kind === 'strategy' ? '策略' : kind === 'library' ? '程式庫' : '指標';
    const opened = await openNewBlankScript(kind);

    // 等待編輯器內容切換成新的空白範本
    let switched = false;
    for (let i = 0; i < 30; i++) {
      await sleep(200);
      const now = currentEditorCode();
      if (now !== before) {
        switched = true;
        break;
      }
      if (unsavedPromptVisible()) break;
    }

    if (!switched && unsavedPromptVisible()) {
      return bridgeError(
        false,
        'TradingView 詢問是否儲存目前腳本的變更。請先在畫面上選擇「儲存」或「不儲存」，再按一次「載入編輯器」。（本擴充功能不會替您決定，避免遺失您的程式碼）'
      );
    }

    // 安全閘：確認現在開著的是全新的空白範本才寫入，否則什麼都不寫
    const after = currentEditorCode();
    const st = pineEditorState();
    const isFresh = switched && after !== before && countBodyLines(after) <= 12 && st.is_read_only !== true;
    if (!isFresh) {
      return bridgeError(
        false,
        `無法自動開啟新的空白腳本，為避免覆蓋您目前的腳本${st.script_name ? `「${st.script_name}」` : ''}，本次沒有寫入任何內容。請在 Pine 編輯器左上角腳本名稱選單點選「建立新的 → ${kindZh}」後，再按一次「載入編輯器」。` +
          (opened.clicked ? '' : '（找不到建立新腳本的選單）')
      );
    }

    const r = await pineSetScript({ code });
    if (r && r[BRIDGE_ERR_TAG]) return r;
    return {
      ...r,
      newScript: true,
      kind,
      note: `已開啟新的${kindZh}腳本並載入程式碼，您原本的腳本未被更動。新腳本尚未儲存，請按 Ctrl+S 命名儲存。`,
    };
  }

  async function pineEditScript(p) {
    const oldText = p && p.old_text;
    const newText = p && p.new_text != null ? p.new_text : '';
    if (!oldText) return bridgeError(false, '必須提供 old_text。');
    if (oldText === newText) return bridgeError(false, 'old_text 與 new_text 內容相同。');

    await ensurePineOpen(6000);
    const st = pineEditorState();
    if (st.is_read_only === true) {
      return bridgeError(false, '目前腳本為唯讀狀態，請先建立工作副本或新腳本。');
    }

    const ed = pineEditor();
    if (!ed) return bridgeError(false, '無法存取 Pine 編輯器。');

    backupPush();
    const lf = (s) => String(s).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const src = lf(ed.getValue() || '');
    const target = lf(oldText);
    const replacement = lf(newText);

    if (!src.includes(target)) {
      return bridgeError(
        false,
        '在目前腳本中找不到完全相符的 old_text 區塊，請先呼叫 pine_read_script 確認最新程式碼內容。'
      );
    }
    const updated = src.replace(target, replacement);
    writeIntoEditor(ed, updated, true);
    return { edited: true, lines: updated.split('\n').length };
  }

  function pineGetErrors() {
    const ms = getMarkers();
    return {
      errors: ms
        .filter((m) => m.severity >= 8)
        .map((m) => ({ line: m.startLineNumber, column: m.startColumn, message: m.message })),
      warnings: ms
        .filter((m) => m.severity >= 4 && m.severity < 8)
        .map((m) => ({ line: m.startLineNumber, message: m.message })),
    };
  }

  // ── P3：Pine 編輯器的「加到圖表／更新圖表」按鈕（loop back 用；這個函式只點這顆按鈕，儲存另由 pine_save 處理）──
  // 不在 AI 工具清單內，只由側邊欄的自動檢查迴圈呼叫。
  const RE_ADD_TO_CHART =
    /(add to chart|update on chart|加到圖表|加入圖表|添加到圖表|添加至圖表|新增到圖表|新增至圖表|在圖表上更新|更新圖表|加到图表|加入图表|添加到图表|添加至图表|在图表上更新|更新图表)/i;
  const RE_NOT_ADD = /(remove|移除|刪除|删除|save|儲存|保存|存檔|存档|publish|發佈|发布)/i;
  const ADD_TO_CHART_SELECTORS = [
    '[data-qa-id="add-script-to-chart"]',
    '[data-name="add-script-to-chart"]',
    '[data-qa-id*="add-to-chart" i]',
    '[data-name*="add-to-chart" i]',
    '[data-qa-id*="update-on-chart" i]',
    '[data-name*="update-on-chart" i]',
  ];

  function addToChartLabel(el) {
    const cands = [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-tooltip'), itemText(el)];
    for (const c of cands) {
      const t = String(c || '').replace(/\s+/g, ' ').trim();
      if (t && t.length <= 40 && RE_ADD_TO_CHART.test(t) && !RE_NOT_ADD.test(t)) return t;
    }
    return '';
  }

  /** 搜尋範圍：Pine 編輯器容器（沿用 PINE_CONTAINER_SELECTORS）＋ Monaco 編輯器往上 10 層祖先（工具列就在附近） */
  function addToChartScopes() {
    const scopes = Array.from(document.querySelectorAll(PINE_CONTAINER_SELECTORS));
    const mon = document.querySelector(
      '[data-name="pine-dialog"] .monaco-editor, [data-qa-id="pine-editor-dialog"] .monaco-editor, #pine-editor-bottom .monaco-editor, .monaco-editor'
    );
    let p = mon ? mon.parentElement : null;
    for (let i = 0; p && i < 10; i++, p = p.parentElement) {
      if (p === document.body || p === document.documentElement) break;
      scopes.push(p);
    }
    return scopes;
  }

  function findAddToChartButton() {
    const usable = (el) => el && el.offsetParent !== null && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    const scopes = addToChartScopes();
    // 1) 明確的 data-qa-id / data-name（整頁都找：屬性本身已經夠明確）
    for (const sel of ADD_TO_CHART_SELECTORS) {
      for (const el of document.querySelectorAll(sel)) {
        const btn = el.closest('button, [role="button"]') || el;
        if (usable(btn)) return { btn, label: addToChartLabel(btn) || itemText(btn) || sel, via: 'selector' };
      }
    }
    // 2) aria-label / title / 按鈕文字（英文、繁中、簡中），只在 Pine 編輯器範圍內找
    for (const scope of scopes) {
      for (const el of scope.querySelectorAll('button, [role="button"]')) {
        if (!usable(el)) continue;
        const label = addToChartLabel(el);
        if (label) return { btn: el, label, via: 'label' };
      }
    }
    return null;
  }

  async function pineAddToChart() {
    const openRes = await ensurePineOpen(6000);
    if (!openRes.opened) return { clicked: false, reason: 'Pine 編輯器未開啟' };
    const found = findAddToChartButton();
    if (!found) return { clicked: false, reason: '找不到「加到圖表／更新圖表」按鈕' };
    try {
      found.btn.click();
    } catch (e) {
      return { clicked: false, reason: `點擊失敗：${e?.message || e}` };
    }
    await sleep(300);
    return { clicked: true, label: found.label, via: found.via };
  }

  async function pineRestoreBackup() {
    const stack = window.__cp_pine_backups || [];
    if (!stack.length) {
      return bridgeError(false, '目前沒有可還原的腳本備份。');
    }
    await ensurePineOpen(5000);
    const ed = pineEditor();
    if (!ed) return bridgeError(false, '無法存取 Pine 編輯器。');
    const prev = stack.pop();
    window.__cp_pine_backups = stack;
    writeIntoEditor(ed, prev);
    return { restored: true, remainingBackups: stack.length };
  }

  // ── pine_save：自動檢查迴圈在「編譯無錯」的輪次把腳本存到 TradingView（不在 AI 工具清單內，只由側邊欄迴圈呼叫）──
  // 這些 DOM 選擇器與文字都是依 TradingView 現行介面「推測」的，找不到時一律回傳 {saved:false, reason}，絕不丟錯。
  const RE_SAVE_LABEL = /(\bsave\b|儲存|保存|存檔|存档)/i;
  const RE_NOT_SAVE = /(save as|save a copy|copy|另存|儲存為|保存为|儲存副本|副本|version|版本|publish|發佈|发布|share|分享)/i;
  const SAVE_BUTTON_SELECTORS = [
    '[data-qa-id="save-script"]',
    '[data-name="save-script"]',
    '[data-qa-id*="save-script" i]',
    '[data-name*="save-script" i]',
  ];
  // 名稱太籠統（圖表版面的儲存鈕也可能叫這個），只在 Pine 編輯器範圍內找
  const SCOPED_SAVE_SELECTORS = '[data-qa-id="save"], [data-name="save"]';
  const RE_LAYOUT_SAVE = /(layout|chart|版面|佈局|布局|圖表|图表)/i;
  const RE_SAVE_CONFIRM = /^(save|ok|確定|确定|確認|确认|儲存|保存|存檔|存档|create|建立|創建|创建)$/i;
  const RE_CANCEL = /(cancel|取消|close|關閉|关闭)/i;
  // 整個值都符合預設名稱（可帶數字尾巴）才算「預設名稱」；"My script for gold" 之類使用者自取的名字不算
  const RE_DEFAULT_NAME = /^(untitled|unnamed|無標題|无标题|未命名|my script|我的腳本|我的脚本|我的指標|我的指标|我的策略)(\s*\d+)?$/i; // 預設名稱才會被自動名稱覆蓋
  const RE_SAVED_TOAST = /(script saved|saved|已儲存|已保存|儲存成功|保存成功)/i;
  const SAVE_DIALOG_SELECTORS = '[role="dialog"], [data-name*="dialog" i], [class*="dialog" i]';
  const SAVE_TOAST_SELECTORS = '[data-name="toast-container"], [class*="toast" i], [role="alert"]';
  const SAVE_DIRTY_SELECTORS = '[class*="unsaved" i], [class*="dirty" i], [data-name*="unsaved" i]';

  function saveButtonLabel(el) {
    const cands = [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-tooltip'), el.getAttribute('data-name'), itemText(el)];
    for (const c of cands) {
      const t = String(c || '').replace(/\s+/g, ' ').trim();
      if (t && t.length <= 40 && RE_SAVE_LABEL.test(t) && !RE_NOT_SAVE.test(t)) return t;
    }
    return '';
  }

  function findSaveButton() {
    const usable = (el) => el && el.offsetParent !== null && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    // 1) 明確的 data-qa-id / data-name（仍需通過「不是另存／發佈」的檢查）
    for (const sel of SAVE_BUTTON_SELECTORS) {
      for (const el of document.querySelectorAll(sel)) {
        const btn = el.closest('button, [role="button"]') || el;
        if (usable(btn) && !RE_NOT_SAVE.test(`${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('title') || ''} ${btn.getAttribute('data-name') || ''}`)) {
          return { btn, label: saveButtonLabel(btn) || sel, via: 'button' };
        }
      }
    }
    // 2) 籠統的屬性，再來是 aria-label / title / 文字（英文、繁中、簡中），只在 Pine 編輯器範圍內找；圖表版面的儲存鈕不算
    const isLayoutSave = (el) =>
      Boolean(el.closest('[id*="header-toolbar" i], [class*="layout__area--top" i]')) ||
      RE_LAYOUT_SAVE.test(`${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${el.getAttribute('data-tooltip') || ''} ${itemText(el)}`);
    const scopes = addToChartScopes();
    for (const scope of scopes) {
      for (const el of scope.querySelectorAll(SCOPED_SAVE_SELECTORS)) {
        const btn = el.closest('button, [role="button"]') || el;
        if (!usable(btn) || isLayoutSave(btn) || RE_NOT_SAVE.test(`${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('title') || ''} ${itemText(btn)}`)) continue;
        return { btn, label: saveButtonLabel(btn) || 'save', via: 'button' };
      }
    }
    for (const scope of scopes) {
      for (const el of scope.querySelectorAll('button, [role="button"]')) {
        if (!usable(el) || isLayoutSave(el)) continue;
        const label = saveButtonLabel(el);
        if (label) return { btn: el, label, via: 'button' };
      }
    }
    return null;
  }

  /** Pine 編輯器的儲存狀態：dirty = true（有未儲存標記）／false（有標題但沒有標記）／null（看不出來）＋標題文字 */
  function pineSaveStatus() {
    let title = null;
    try { title = pineEditorState().script_name || null; } catch (_) {}
    let marker = false;
    for (const scope of addToChartScopes()) {
      try { if (scope.querySelector(SAVE_DIRTY_SELECTORS)) { marker = true; break; } } catch (_) {}
    }
    if (!marker && title && /(\*|●|\(unsaved\)|未儲存|未保存)\s*$/i.test(title)) marker = true;
    return { dirty: marker ? true : title ? false : null, title };
  }

  function savedToastText() {
    let out = '';
    try {
      for (const el of document.querySelectorAll(SAVE_TOAST_SELECTORS)) {
        if (el.offsetParent !== null) out += ` ${itemText(el)}`;
      }
    } catch (_) {}
    return out;
  }

  /** 畫面上的「儲存／命名」對話框：可見、含文字輸入框、不是 Pine 編輯器本身 */
  // PURE-HELPERS-BEGIN（不依賴 DOM 以外的東西；tests/ext/pine-loop.test.mjs 會單獨載入這一段測試）
  const RE_SAVE_DIALOG_TEXT = /(save|script name|name your|儲存|保存|存檔|存档|名稱|名称|命名)/i;
  const RE_FOREIGN_DIALOG_TEXT = /(alert|警報|警报|警示|提醒|watchlist|觀察清單|观察列表|template|範本|模板|layout|版面|佈局|布局|screener|篩選|筛选)/i;
  /** 這段對話框文字像不像「儲存／命名腳本」對話框：要有儲存／名稱字樣，且不是警報、清單、模板、版面等其他對話框 */
  function isSaveDialogText(text) {
    const t = String(text || '');
    return RE_SAVE_DIALOG_TEXT.test(t) && !RE_FOREIGN_DIALOG_TEXT.test(t);
  }
  /** 名稱輸入框現在的值能不能被自動名稱覆蓋：只有空白，或「整個值」就是預設名稱；其他任何值都不動 */
  function shouldFillName(current, name) {
    if (!String(name || '').trim()) return false;
    const cur = String(current == null ? '' : current).trim();
    return !cur || RE_DEFAULT_NAME.test(cur);
  }
  /** dlg 是不是（或在／包住）儲存前就已開著的對話框；pre 是 Set／陣列 */
  function isPreexistingDialog(dlg, pre) {
    for (const p of pre || []) {
      if (p === dlg) return true;
      try {
        if ((p.contains && p.contains(dlg)) || (dlg.contains && dlg.contains(p))) return true;
      } catch (_) {}
    }
    return false;
  }
  // PURE-HELPERS-END

  /** 目前可見的對話框（含 Pine 編輯器以外的任何對話框）：儲存前先拍一張快照 */
  function visibleDialogs() {
    const out = [];
    try {
      for (const dlg of document.querySelectorAll(SAVE_DIALOG_SELECTORS)) {
        if (dlg.offsetParent !== null) out.push(dlg);
      }
    } catch (_) {}
    return out;
  }

  /** 對話框標題／標籤／輸入框屬性的文字（拿來判斷是不是儲存對話框） */
  function saveDialogText(dlg, input) {
    const bits = [];
    try {
      bits.push(dlg.getAttribute('aria-label') || '', dlg.getAttribute('data-name') || '', dlg.getAttribute('data-dialog-name') || '');
      bits.push(input.getAttribute('aria-label') || '', input.getAttribute('placeholder') || '', input.getAttribute('name') || '');
      bits.push(String(dlg.textContent || '').replace(/\s+/g, ' ').slice(0, 400));
    } catch (_) {}
    return bits.join(' ');
  }

  /**
   * 儲存後才出現、且像儲存／命名腳本的對話框。pre = pineSave 在點儲存前拍下的可見對話框。
   * 回傳 { dlg, input, qualifies:true }；出現了新的文字輸入對話框但不像儲存對話框 → { dlg, input, qualifies:false }
   * （呼叫端不得填寫也不得點擊）；都沒有 → null。
   */
  function findSaveDialog(pre) {
    let rejected = null;
    for (const dlg of document.querySelectorAll(SAVE_DIALOG_SELECTORS)) {
      if (dlg.offsetParent === null) continue;
      try {
        if (dlg.querySelector('.monaco-editor')) continue;
        if (isPreexistingDialog(dlg, pre)) continue;
        const input = Array.from(dlg.querySelectorAll('input')).find(
          (i) => i.offsetParent !== null && (!i.getAttribute('type') || i.getAttribute('type') === 'text')
        );
        if (!input) continue;
        if (isSaveDialogText(saveDialogText(dlg, input))) return { dlg, input, qualifies: true };
        if (!rejected) rejected = { dlg, input, qualifies: false };
      } catch (_) {}
    }
    return rejected;
  }

  function setNativeValue(input, value) {
    const proto = Object.getPrototypeOf(input);
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (desc && desc.set) desc.set.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /** 填名稱（輸入框是空的或預設「Untitled」才覆蓋；使用者自己取的名字不動）並按確認鈕 */
  function confirmSaveDialog(found, name) {
    const { dlg, input } = found;
    const cur = String(input.value || '').trim();
    if (shouldFillName(cur, name)) setNativeValue(input, name);
    let btn = null;
    for (const b of dlg.querySelectorAll('button, [role="button"]')) {
      if (b.offsetParent === null || b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
      const t = itemText(b) || b.getAttribute('aria-label') || '';
      if (RE_CANCEL.test(t)) continue;
      if (RE_SAVE_CONFIRM.test(t.trim()) || b.getAttribute('type') === 'submit' || /submit/i.test(b.getAttribute('data-name') || '')) {
        btn = b;
        break;
      }
    }
    if (btn) {
      btn.click();
      return { clicked: true, label: itemText(btn) };
    }
    try {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      return { clicked: true, label: 'Enter' };
    } catch (_) {
      return { clicked: false, label: '' };
    }
  }

  function sendCtrlS() {
    const ed = pineEditor();
    if (!ed) return false;
    try { if (ed.focus) ed.focus(); } catch (_) {}
    let target = null;
    try {
      const dom = ed.getDomNode && ed.getDomNode();
      target = (dom && dom.querySelector('textarea')) || dom || null;
    } catch (_) {}
    if (!target) target = document.activeElement || document.body;
    const init = { key: 's', code: 'KeyS', keyCode: 83, which: 83, ctrlKey: true, bubbles: true, cancelable: true };
    target.dispatchEvent(new KeyboardEvent('keydown', init));
    target.dispatchEvent(new KeyboardEvent('keyup', init));
    return true;
  }

  /** 最多等 steps × 150ms：看對話框（填名＋確認）與「已儲存」的跡象；回傳 {saved, dialog, reason} */
  async function waitSaveEvidence(before, name, state, steps) {
    for (let i = 0; i < steps; i++) {
      await sleep(150);
      const dlg = findSaveDialog(state.preexisting);
      if (dlg && !dlg.qualifies) {
        // 儲存後冒出別的對話框（例如警報）：不填、不點，直接放棄
        state.dialogSeen = true;
        return { saved: false, rejected: true, reason: '儲存後出現的對話框看起來不是儲存／命名對話框，未填寫也未點擊（請使用者手動儲存）' };
      }
      if (dlg) {
        state.dialogSeen = true;
        if (!state.dialogHandled) {
          const r = confirmSaveDialog(dlg, name);
          state.dialogHandled = r.clicked;
          if (!r.clicked) return { saved: false, reason: '出現儲存對話框但找不到確認按鈕' };
        }
        continue; // 對話框還在：繼續等它關閉
      }
      if (state.dialogHandled) return { saved: true, via: 'dialog' };
      if (state.dialogSeen) continue;
      const now = pineSaveStatus();
      if (before.dirty === true && now.dirty === false) return { saved: true, via: 'marker' };
      if (before.title && now.title && before.title !== now.title && now.dirty !== true) return { saved: true, via: 'title' };
      if (RE_SAVED_TOAST.test(savedToastText()) && !RE_SAVED_TOAST.test(before.toast || '')) return { saved: true, via: 'toast' };
    }
    return { saved: false };
  }

  async function pineSave(p) {
    const name = String((p && p.name) || '').trim().slice(0, 100);
    const fail = (reason, via = '') => ({ saved: false, name, via, reason });
    try {
      const openRes = await ensurePineOpen(6000);
      if (!openRes.opened) return fail('Pine 編輯器未開啟');
      const edNow = pineEditor();
      const blocked = autoSaveBlockReason(edNow && edNow.getValue ? edNow.getValue() : '');
      if (blocked) return fail(blocked);
      const before = { ...pineSaveStatus(), toast: savedToastText() };
      const state = { dialogSeen: false, dialogHandled: false, preexisting: visibleDialogs() }; // 儲存前已開著的對話框一律不碰
      const found = findSaveButton();
      let via = '';
      let r = { saved: false };
      if (found) {
        via = 'button';
        found.btn.click();
        r = await waitSaveEvidence(before, name, state, 13);
      }
      if (r.rejected) return fail(r.reason, via);
      if (!r.saved && !state.dialogSeen) {
        if (!sendCtrlS()) return fail(found ? '按下儲存鈕後沒有看到已儲存的跡象，且無法送出 Ctrl+S' : '找不到「儲存」按鈕，也無法送出 Ctrl+S（編輯器未就緒）', via);
        via = found ? 'button+shortcut' : 'shortcut';
        r = await waitSaveEvidence(before, name, state, found ? 13 : 26);
      }
      if (r.rejected) return fail(r.reason, via);
      if (r.saved) trackSaved(edNow.getValue());
      if (r.saved) return { saved: true, name: name || before.title || '', via: `${via}:${r.via}`, reason: '' };
      if (state.dialogSeen) return fail('儲存對話框沒有關閉（可能名稱重複或需要手動確認）', via);
      return fail('已送出儲存，但沒有看到已儲存的跡象（找不到未儲存標記變化或成功提示）', via);
    } catch (e) {
      return fail(`儲存時發生錯誤：${(e && e.message) || e}`);
    }
  }

  /**
   * 輕量語法編譯檢查（僅限呼叫 pine-facade/translate_light，絕不儲存或修改雲端檔案）
   */
  async function pineCheck(p) {
    const source = p && typeof p.source === 'string' ? p.source : '';
    if (!source.trim()) throw new Error('未提供要檢查的 Pine 程式碼。');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10000);
    try {
      const body = 'source=' + encodeURIComponent(source) + '&version=last&pine_id=new';
      const res = await fetch('https://pine-facade.tradingview.com/pine-facade/translate_light?v=3', {
        method: 'POST',
        credentials: 'include',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
        signal: ctl.signal,
      });
      if (!res.ok) {
        return { skipped: true, status: res.status };
      }
      return await res.json();
    } catch (_) {
      return { skipped: true };
    } finally {
      clearTimeout(timer);
    }
  }

  // ── 2. TradingView 圖表讀取與控制 API ───────────────────────────────────────
  function tvApi() {
    const api = window.TradingViewApi;
    if (!api) throw new Error('TradingViewApi 尚未就緒，請確認目前已打開圖表頁面。');
    return api;
  }

  function getActiveChart() {
    const api = window.TradingViewApi;
    if (!api) return null;
    try {
      if (typeof api.activeChart === 'function') return api.activeChart();
    } catch (_) {}
    try {
      return api._chartWidgetCollection.activeChartWidget._value;
    } catch (_) {}
    return null;
  }

  function getChartWidget() {
    const api = window.TradingViewApi;
    if (!api) return null;
    try {
      return api._chartWidgetCollection.activeChartWidget._value;
    } catch (_) {
      return null;
    }
  }

  function getSymbolInterval() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    let symbol = '';
    let interval = '';
    try { symbol = chart.symbol ? chart.symbol() : ''; } catch (_) {}
    try { interval = chart.resolution ? chart.resolution() : ''; } catch (_) {}
    return { symbol, interval };
  }

  function getAllCharts() {
    const api = window.TradingViewApi;
    if (!api || typeof api.chartsCount !== 'function') {
      const c = getActiveChart();
      if (!c) return { charts: [], activeIndex: 0, count: 0 };
      const si = getSymbolInterval();
      return {
        charts: [{ index: 0, symbol: si.symbol, interval: si.interval, is_active: true }],
        activeIndex: 0,
        count: 1,
      };
    }
    const count = api.chartsCount();
    const active = api.activeChartIndex();
    const list = [];
    for (let i = 0; i < count; i++) {
      try {
        api.setActiveChart(i);
        const m = api.activeChart();
        list.push({
          index: i,
          symbol: m.symbol(),
          interval: m.resolution(),
          is_active: i === active,
        });
      } catch (_) {
        list.push({ index: i, symbol: 'chart', interval: '', is_active: i === active });
      }
    }
    try { api.setActiveChart(active); } catch (_) {}
    return { charts: list, activeIndex: active, count };
  }

  function setActiveChartPane(p) {
    const api = tvApi();
    if (typeof api.setActiveChart !== 'function') return { activeIndex: 0 };
    const idx = Number(p?.index ?? 0);
    api.setActiveChart(idx);
    return { activeIndex: idx, ...getSymbolInterval() };
  }

  function readOhlcvBarsSync(p) {
    const widget = getChartWidget();
    if (!widget) throw new Error('找不到圖表元件，請確認 TradingView 圖表已開啟。');
    const bars = widget.model().mainSeries().bars();
    const last = bars.lastIndex();
    if (last == null) throw new Error('圖表 K 線尚未載入完成。');
    const first = bars.firstIndex() ?? 0;
    const want = Math.min(Math.max(Number(p?.count) || 100, 1), 500);
    const start = Math.max(first, last - want + 1);

    const out = [];
    for (let i = start; i <= last; i++) {
      const v = bars.valueAt(i);
      if (!v) continue;
      out.push({
        time: normUnixSec(v[0]) ?? v[0],
        open: v[1],
        high: v[2],
        low: v[3],
        close: v[4],
        volume: v[5] || 0,
      });
    }
    if (out.length === 0) throw new Error('無法讀取指定範圍的 K 線數據。');

    if (p && p.summary) {
      const f = out[0];
      const l = out[out.length - 1];
      let hi = -Infinity;
      let lo = Infinity;
      let vol = 0;
      for (const b of out) {
        if (b.high > hi) hi = b.high;
        if (b.low < lo) lo = b.low;
        vol += b.volume || 0;
      }
      return {
        bars: out.length,
        from: f.time,
        to: l.time,
        open: f.open,
        high: hi,
        low: lo,
        close: l.close,
        volume: vol,
        changePct: f.open ? Number((((l.close - f.open) / f.open) * 100).toFixed(2)) : null,
      };
    }
    return { bars: out, count: out.length };
  }

  /**
   * 模擬帳戶入帳用的讀取。剛換商品時圖表已回報新商品，K 線卻還是舊的（實測約 0.2 秒，期間 isLoading 為 true），
   * 所以載入中一律不讀；商品、時框與 K 線在同一刻取得。不更新 AI 讀過的 K 棒範圍。
   */
  async function getSyncBars(p) {
    for (let waited = 0; waited < 8000; waited += 200) {
      try {
        const ms = getChartWidget().model().mainSeries();
        if (ms.isLoading?.() !== true && ms.bars().lastIndex() != null) {
          return { ...readOhlcvBarsSync(p), ...getSymbolInterval() };
        }
      } catch (_) {}
      await sleep(200);
    }
    throw new Error('圖表 K 線仍在載入，這次不入帳。');
  }

  async function getOhlcvBars(p) {
    if (p?.for_sync === true) return getSyncBars(p);
    let waited = 0;
    while (waited < 8000) {
      try {
        const w = getChartWidget();
        if (w && w.model().mainSeries().bars().lastIndex() != null) break;
      } catch (_) {}
      await sleep(200);
      waited += 200;
    }
    const res = readOhlcvBarsSync(p);
    // 記住 AI 讀到的 K 棒範圍（細化錨點時用；只記 AI 的讀取，不記內部 ATR 等讀取）
    try { if (res && Array.isArray(res.bars)) rememberBarsRead(res.bars); } catch (_) {}
    return res;
  }

  function getVisibleRange() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const r = chart.getVisibleRange();
    if (!r) throw new Error('無法取得可視時間範圍。');
    const out = {
      from: r.from,
      to: r.to,
      from_iso: typeof r.from === 'number' ? new Date(r.from * 1000).toISOString() : null,
      to_iso: typeof r.to === 'number' ? new Date(r.to * 1000).toISOString() : null,
    };
    try {
      const pr = chart.getPanes()[0].getMainSourcePriceScale().getVisiblePriceRange();
      if (pr) {
        out.price_from = pr.from;
        out.price_to = pr.to;
      }
    } catch (_) {}
    return out;
  }

  function getStudies() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const list = chart.getAllStudies() || [];
    return { studies: list.map((s) => ({ id: String(s.id), name: s.name })) };
  }

  function getAllStudyValues() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const studies = chart.getAllStudies() || [];
    const out = studies.map((s) => {
      let values = null;
      try {
        const sb = chart.getStudyById(s.id);
        const pl = sb?._study?.data?.();
        const li = pl?.lastIndex?.();
        if (li != null) {
          const v = pl.valueAt(li);
          if (Array.isArray(v)) {
            values = v
              .slice(1)
              .filter((x) => typeof x === 'number' && Number.isFinite(x))
              .map((x) => Number(x.toFixed(4)));
          }
        }
      } catch (_) {}
      return values ? { id: String(s.id), name: s.name, values } : { id: String(s.id), name: s.name };
    });
    return { studies: out, count: out.length };
  }

  async function addStudy(p) {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    if (!p?.name) throw new Error('請提供指標名稱。');
    const beforeCount = (chart.getAllStudies() || []).length;
    try {
      const studyId = await Promise.resolve(
        chart.createStudy(p.name, !!p.force_overlay, false, p.inputs || {})
      );
      return { studyId: String(studyId), name: p.name };
    } catch (err) {
      const msg = err?.message || String(err);
      if (beforeCount >= 2) {
        throw new Error(
          `無法新增指標「${p.name}」：目前圖表已有 ${beforeCount} 個指標，可能已達您目前 TradingView 方案的指標數量上限（${msg}）。`
        );
      }
      throw new Error(`無法新增指標「${p.name}」：${msg}`);
    }
  }

  function removeStudy(p) {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    if (!p?.study_id) throw new Error('請提供 study_id。');
    chart.removeEntity(p.study_id);
    return { removed: p.study_id };
  }

  function removeAllStudies() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    chart.removeAllStudies();
    return { removedAll: true };
  }

  async function changeSymbol(p) {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    if (!p?.symbol) throw new Error('請提供商品代號 symbol。');
    const target = String(p.symbol).trim().toUpperCase();
    const tickerOf = (s) => (s.includes(':') ? s.split(':').pop() : s);
    const lastBarFingerprint = () => {
      try {
        const b = getChartWidget().model().mainSeries().bars();
        const li = b.lastIndex();
        const v = li != null ? b.valueAt(li) : null;
        return v ? v.slice(1, 5).join('|') : null;
      } catch (_) {
        return null;
      }
    };
    const beforeFp = lastBarFingerprint();
    const startSym = String(chart.symbol() || '').toUpperCase();
    const sameTicker = tickerOf(startSym) === tickerOf(target);

    chart.setSymbol(String(p.symbol));
    let waited = 0;
    while (waited < 15000) {
      await sleep(120);
      waited += 120;
      const cur = String(chart.symbol() || '').toUpperCase();
      if (cur === target || tickerOf(cur) === tickerOf(target)) {
        const nowFp = lastBarFingerprint();
        if (nowFp && (sameTicker || nowFp !== beforeFp)) {
          await sleep(150);
          return { symbol: chart.symbol(), settled: true };
        }
      }
    }
    return { symbol: chart.symbol() || p.symbol, settled: false };
  }

  // PURE-TF-BEGIN（tests/ext/pine-loop.test.mjs 會單獨載入這一段；規則需與 pine-loop.js 的 normalizeTimeframe 一致）
  /** 時框字串 → 可比較的正規形："1D"="D"、"1W"="W"、"4H"="240"、大小寫不拘；無法辨識 → ''（永遠不相等） */
  function tfKey(raw) {
    const s = String(raw == null ? '' : raw).trim().toUpperCase();
    if (!s) return '';
    let m = /^(\d{1,4})$/.exec(s);
    if (m) return Number(m[1]) > 0 ? String(Number(m[1])) : '';
    m = /^(\d{1,3})?([SDWM])$/.exec(s);
    if (m) {
      const n = m[1] === undefined ? 1 : Number(m[1]);
      return n > 0 ? `${n}${m[2]}` : '';
    }
    m = /^(\d{1,2})H$/.exec(s);
    if (m && Number(m[1]) > 0) return String(Number(m[1]) * 60);
    return '';
  }
  function sameResolution(a, b) {
    const x = tfKey(a);
    return Boolean(x) && x === tfKey(b);
  }
  // PURE-TF-END

  async function setResolution(p) {
    const widget = getChartWidget();
    if (!widget) throw new Error('找不到作用中的圖表。');
    const target = String(p?.resolution || '').trim();
    if (!target) throw new Error('請提供時框代碼 resolution。');
    widget.setResolution(target);

    let waited = 0;
    while (waited < 8000) {
      await sleep(120);
      waited += 120;
      try {
        const resOk = sameResolution(widget.getResolution(), target);
        const barsOk = widget.model().mainSeries().bars().lastIndex() != null;
        if (resOk && barsOk) {
          await sleep(150);
          return { resolution: target, settled: true };
        }
      } catch (_) {}
    }
    return { resolution: target, settled: false };
  }

  // ── 3. 毫秒級「秒畫線」繪圖引擎（非互動鎖定模式，零雲端存檔副作用）────────────
  function toEntityId(v) {
    if (v == null) return null;
    if (typeof v === 'string' || typeof v === 'number') return String(v);
    try {
      if (typeof v.toString === 'function') {
        const s = v.toString();
        if (s && s !== '[object Object]') return s;
      }
    } catch (_) {}
    return v.id !== undefined ? String(v.id) : String(v);
  }

  function pruneUndefined(obj) {
    const out = {};
    if (!obj) return out;
    for (const k of Object.keys(obj)) {
      if (obj[k] !== undefined) out[k] = obj[k];
    }
    return out;
  }

  function anchorTimeInView(chart, fractionFromRight = 0.28, sess = null) {
    try {
      // 工作階段中可能已切到細時框：一律以使用者原本時框的可視範圍為準
      const vr = (sess && sess.srcVr) || (chart.getVisibleRange && chart.getVisibleRange());
      if (vr && Number.isFinite(vr.from) && Number.isFinite(vr.to) && vr.to > vr.from) {
        return Math.floor(vr.to - (vr.to - vr.from) * fractionFromRight);
      }
    } catch (_) {}
    try {
      const bars = readOhlcvBarsSync({ count: 5 }).bars;
      if (bars.length) return bars[bars.length - 1].time;
    } catch (_) {}
    return Math.floor(Date.now() / 1000);
  }

  function baseNonInteractiveFlags(p = {}) {
    return {
      lock: p.lock !== undefined ? p.lock : true,
      disableSelection: p.disableSelection !== undefined ? p.disableSelection : true,
      disableSave: p.disableSave !== undefined ? p.disableSave : true,
      disableUndo: p.disableUndo !== undefined ? p.disableUndo : true,
      showInObjectsTree: p.showInObjectsTree !== undefined ? p.showInObjectsTree : false,
    };
  }

  // 追蹤「僅由本擴充功能畫出」的暫存繪圖清單（絕不包含使用者原本在 TradingView 雲端自己畫的圖）
  // 每筆結構：{ entityIds: string[], symbol: string, spec: { action: string, payload: object } }
  const trackedAiDrawings = [];

  function currentSymbolKey() {
    try {
      const c = getActiveChart();
      return c && c.symbol ? String(c.symbol()).trim().toUpperCase() : '';
    } catch (_) {
      return '';
    }
  }

  function sameTicker(symA, symB) {
    if (!symA || !symB) return true;
    if (symA === symB) return true;
    const tA = symA.includes(':') ? symA.split(':').pop() : symA;
    const tB = symB.includes(':') ? symB.split(':').pop() : symB;
    return tA === tB;
  }

  function currentResolutionKey() {
    try {
      const w = getChartWidget();
      return w && typeof w.getResolution === 'function' ? String(w.getResolution() || '') : '';
    } catch (_) {
      return '';
    }
  }

  function recordAiDrawing(entityIds, spec, res) {
    const cleanIds = (entityIds || []).filter(Boolean);
    if (!cleanIds.length) return;
    // 記錄建立圖形的時框（綁定時框，通常是細化後的 15m）：之後重播（存到 TV 雲端／載入本機存檔）需回到同一時框，
    // 否則錨點會被綁到其他時框的 K 棒（大時框 → 開盤時間；小時框歷史不足 → 擠到同一根 K 棒）。
    const resolution = res || currentResolutionKey();
    trackedAiDrawings.push({
      entityIds: cleanIds,
      symbol: currentSymbolKey(),
      spec: resolution ? { ...spec, resolution } : spec,
    });
  }

  /**
   * D1：剔除「幽靈」追蹤項目。切換商品後 TradingView 會丟掉 disableSave 的暫存圖形，但 trackedAiDrawings 仍留著舊 entityId，
   * 會讓 get_ai_drawings 的 count 虛增（擋住自動載入）、也會把已不在圖上的規格存進本機。
   * 只檢查「屬於目前商品」的項目（其他商品的項目此刻無法在這張圖上驗證，原樣保留）；
   * 圖表尚未就緒（取不到商品代號或沒有 getShapeById）時不動任何項目，避免誤刪。
   * 每筆項目只保留仍存在於圖上的 entityId；全數不在了就整筆移除。
   * @returns {number} 被移除的整筆項目數
   */
  function pruneGhostAiDrawings() {
    let chart = null;
    try { chart = getActiveChart(); } catch (_) { chart = null; }
    if (!chart || typeof chart.getShapeById !== 'function') return 0;
    const curSym = currentSymbolKey();
    if (!curSym) return 0;
    let dropped = 0;
    for (let i = trackedAiDrawings.length - 1; i >= 0; i--) {
      const entry = trackedAiDrawings[i];
      if (!sameTicker(entry.symbol, curSym)) continue;
      const alive = entry.entityIds.filter((id) => {
        try { return !!chart.getShapeById(id); } catch (_) { return false; }
      });
      if (alive.length === 0) {
        trackedAiDrawings.splice(i, 1);
        dropped++;
      } else if (alive.length !== entry.entityIds.length) {
        entry.entityIds = alive;
      }
    }
    return dropped;
  }

  // ── 3a. 錨點時間細化 ─────────────────────────────────────────────────────────
  // 問題：AI 從 12D／3D 等大時框取得的時間是「K 棒開盤時間」，但真正的高低點可能發生在該棒內任一天，
  // 切到 15m 後錨點會偏移數百～上千根 K 棒。作法：繪圖前先用 1D、60m 的 K 棒把錨點時間修正到極值發生的時間，
  // 並依達成的精度（precision）限制圖形可見的時框（intervalsVisibilities）。水平價位線一律不細化、不隱藏。
  let REFINE_ANCHORS_ENABLED = true; // 模組開關；單次呼叫也可傳 refine_anchors:false 關閉
  const REFINE_CACHE_TTL_MS = 120000;
  const REFINE_MAX_HISTORY_BARS = 20000;
  const REFINE_VISIBILITY_DIVISOR = 4; // 圖形只顯示在時框長度 >= precision / 4 的圖表
  const PRICE_ONLY_SHAPES = new Set(['horizontal_line']);
  const refineBarsCache = new Map(); // `${symbol}|${resolution}` -> { at, bars: [{t,h,l}], attemptedFrom }
  let refineTail = Promise.resolve();

  function nowMs() {
    return Date.now();
  }

  /** TradingView 時框代碼 → 秒數；無法判斷（例如 tick）回傳 null。 */
  function resolutionSeconds(res) {
    const m = /^(\d*)([A-Za-z]?)$/.exec(String(res || '').trim());
    if (!m) return null;
    const n = m[1] === '' ? 1 : Number(m[1]);
    if (!(n > 0)) return null;
    const u = m[2].toUpperCase();
    if (u === '') return n * 60;
    if (u === 'S') return n;
    if (u === 'H') return n * 3600;
    if (u === 'D') return n * 86400;
    if (u === 'W') return n * 604800;
    if (u === 'M') return n * 2592000;
    return null;
  }

  function formatDuration(sec) {
    if (!(sec > 0)) return '';
    if (sec >= 2592000 && sec % 2592000 === 0) return `${sec / 2592000}M`;
    if (sec >= 604800 && sec % 604800 === 0) return `${sec / 604800}W`;
    if (sec >= 86400 && sec % 86400 === 0) return `${sec / 86400}D`;
    if (sec >= 3600 && sec % 3600 === 0) return `${sec / 3600}h`;
    if (sec >= 60 && sec % 60 === 0) return `${sec / 60}m`;
    return `${Number(sec.toFixed(2))}s`;
  }

  /** 細化層級：來源 > 1D：1D→60→15；(60m, 1D]：60→15；(15m, 60m]：只用 15；<= 15m：不細化。 */
  function refineLadder(srcSec) {
    if (!(srcSec > 0)) return [];
    if (srcSec > 86400) return ['1D', '60', '15'];
    if (srcSec > 3600) return ['60', '15'];
    if (srcSec > 900) return ['15'];
    return [];
  }

  async function withRefineLock(fn) {
    const prev = refineTail;
    let release;
    refineTail = new Promise((r) => { release = r; });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** 讀取目前主序列「已載入」的全部 K 棒（只取 time/high/low，時間由舊到新）。 */
  function readSeriesBarsRaw() {
    const widget = getChartWidget();
    if (!widget) throw new Error('找不到圖表元件。');
    const bars = widget.model().mainSeries().bars();
    const last = bars.lastIndex();
    if (last == null) return [];
    const first = bars.firstIndex() ?? 0;
    const out = [];
    for (let i = first; i <= last; i++) {
      const v = bars.valueAt(i);
      if (!v) continue;
      const t = normUnixSec(v[0]);
      if (t == null) continue;
      out.push({ t, h: v[2], l: v[3] });
    }
    return out;
  }

  function lastSeriesBarTime() {
    try {
      const bars = getChartWidget().model().mainSeries().bars();
      const li = bars.lastIndex();
      const v = li != null ? bars.valueAt(li) : null;
      return v ? normUnixSec(v[0]) : null;
    } catch (_) {
      return null;
    }
  }

  function readVisibleRangeSafe() {
    try {
      const r = getActiveChart().getVisibleRange();
      return r && Number.isFinite(r.from) && Number.isFinite(r.to) ? { from: r.from, to: r.to } : null;
    } catch (_) {
      return null;
    }
  }

  /** bars（由舊到新）中第一根開盤時間 > t 的 K 棒開盤時間；沒有則 Infinity（t 在最後一根之內）。 */
  function nextBarOpenAfter(bars, t) {
    let lo = 0;
    let hi = bars.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (bars[mid].t <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo < bars.length ? bars[lo].t : Infinity;
  }

  /** bars 中開盤時間 <= t 的最後一根索引；沒有則 -1。 */
  function barIndexAtOrBefore(bars, t) {
    let lo = 0;
    let hi = bars.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (bars[mid].t <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  // AI 最近一次透過 get_ohlcv_bars 讀到的 K 棒（時框秒數與每根的實際範圍）。AI 若在大時框讀資料、
  // 切到小時框後才畫，傳入的時間是大 K 棒的開盤時間，細化視窗要用那根大 K 棒的真實範圍。
  let lastBarsRead = null; // { symbol, sec, spans: Map<開盤時間, 下一根開盤時間> }
  function rememberBarsRead(rows) {
    if (!Array.isArray(rows) || !rows.length) return;
    const sec = resolutionSeconds(currentResolutionKey());
    if (!(sec > 0)) return;
    const spans = new Map();
    for (let i = 0; i < rows.length; i++) {
      const t = normUnixSec(rows[i].time);
      if (t == null) continue;
      const nx = i + 1 < rows.length ? normUnixSec(rows[i + 1].time) : null;
      spans.set(t, nx != null ? nx : Infinity);
    }
    lastBarsRead = { symbol: currentSymbolKey(), sec, spans };
  }

  // ── 3b. 繪圖工作階段（draw session）──────────────────────────────────────────
  // 一次繪圖（或整批 draw_batch／重播）共用一個工作階段：細化與建立圖形期間可切換多個時框，
  // 最後只切回原時框一次並還原可視範圍。呼叫端必須持有 withRefineLock。
  function newDrawSession() {
    const srcRes = currentResolutionKey();
    let srcBars = [];
    try { srcBars = readSeriesBarsRaw(); } catch (_) {}
    return {
      srcRes,
      srcSec: resolutionSeconds(srcRes),
      srcBars,
      srcVr: readVisibleRangeSafe(),
      orig: null,
      scrolled: false,
      switched: [],
    };
  }

  /** 在工作階段內切到時框 res（已在該時框則不動）；切換失敗拋錯。 */
  async function sessSwitch(sess, res) {
    if (!res || currentResolutionKey() === res) return;
    if (!sess.orig) sess.orig = sess.srcRes || currentResolutionKey();
    const sw = await setResolution({ resolution: res });
    if (!sw.settled) throw new Error(`無法切換到時框 ${res}`);
    sess.switched.push(res);
  }

  /** 結束工作階段：切回原時框（最多試 2 次）並還原可視範圍；回傳 warning 字串或 null。 */
  async function endDrawSession(sess) {
    if (!sess || (!sess.orig && !sess.scrolled)) return null;
    const orig = sess.orig || sess.srcRes;
    for (let k = 0; k < 2 && orig && currentResolutionKey() !== orig; k++) {
      try { await setResolution({ resolution: orig }); } catch (_) {}
    }
    if (orig && currentResolutionKey() !== orig) return `無法切回原時框 ${orig}，請手動切換。`;
    if (sess.srcVr) {
      try { await Promise.resolve(getActiveChart().setVisibleRange({ from: sess.srcVr.from, to: sess.srcVr.to })); } catch (_) {}
    }
    return null;
  }

  /**
   * 以工作階段執行 fn：p._cpSess 已存在（批次／重播內部呼叫，呼叫端已持鎖）就直接執行；
   * 否則取得 withRefineLock、開新工作階段，結束時切回原時框一次。
   */
  async function withDrawSession(p, fn) {
    if (p && p._cpSess) return fn(p);
    return withRefineLock(async () => {
      const sess = newDrawSession();
      let res;
      let endWarn = null;
      try {
        res = await fn({ ...(p || {}), _cpSess: sess });
      } finally {
        endWarn = await endDrawSession(sess);
      }
      if (endWarn && res && typeof res === 'object') {
        if (res.refine) res.refine.warnings = [...(res.refine.warnings || []), endWarn];
        else res.warnings = [...(res.warnings || []), endWarn];
      }
      return res;
    });
  }

  /** 已切到目標時框後，盡力把歷史載入到 minT（以 setVisibleRange 觸發 TV 載入）；失敗就用現有資料。 */
  async function ensureHistoryBack(dL, minT, sess) {
    let bars = readSeriesBarsRaw();
    if (!bars.length || bars[0].t <= minT) return bars;
    const chart = getActiveChart();
    if (!chart || typeof chart.setVisibleRange !== 'function') return bars;
    const lastT = bars[bars.length - 1].t;
    if ((lastT - minT) / dL > REFINE_MAX_HISTORY_BARS) return bars;
    try {
      if (sess) sess.scrolled = true;
      await Promise.resolve(chart.setVisibleRange({ from: minT, to: lastT }));
    } catch (_) {
      return bars;
    }
    let waited = 0;
    let prevCount = -1;
    let stable = 0;
    while (waited < 5000) {
      await sleep(200);
      waited += 200;
      bars = readSeriesBarsRaw();
      if (bars.length && bars[0].t <= minT) break;
      if (bars.length === prevCount) {
        stable++;
        if (stable >= 3) break;
      } else {
        stable = 0;
        prevCount = bars.length;
      }
    }
    return bars;
  }

  /** 取得某細化層級（1D／60／15）的 K 棒：先查 120 秒快取，沒有才在工作階段內切時框讀取。 */
  async function getRefineBars(L, dL, minT, sess) {
    const key = `${currentSymbolKey()}|${L}`;
    const hit = refineBarsCache.get(key);
    if (hit && nowMs() - hit.at < REFINE_CACHE_TTL_MS && hit.attemptedFrom <= minT) return hit.bars;
    try {
      await sessSwitch(sess, L);
      const bars = await ensureHistoryBack(dL, minT, sess);
      refineBarsCache.set(key, {
        at: nowMs(),
        bars,
        attemptedFrom: Math.min(minT, bars.length ? bars[0].t : minT),
      });
      return bars;
    } catch (err) {
      // 負快取：短時間內不重複嘗試同一個失敗的層級
      refineBarsCache.set(key, { at: nowMs(), bars: [], attemptedFrom: -Infinity });
      throw err;
    }
  }

  /**
   * 在 finer bars 內，找出 [t, end) 視窗中最貼近價格 price 的極值 K 棒時間（end = 該粗 K 棒的下一根開盤時間，
   * 因此跨週末／日夜盤休市的 K 棒也涵蓋完整）。price 靠近視窗最高點就比對 high，否則比對 low；
   * 容許誤差 = max(價格的 0.3%, 視窗振幅的 15%)。找不到 → 回傳 null（保留原時間）。同分取最早。
   */
  function refineOnePoint(bars, t, price, end) {
    let lo = 0;
    let hi = bars.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (bars[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    let H = -Infinity;
    let Lw = Infinity;
    const win = [];
    for (let i = lo; i < bars.length && bars[i].t < end; i++) {
      const b = bars[i];
      if (!Number.isFinite(b.h) || !Number.isFinite(b.l)) continue;
      win.push(b);
      if (b.h > H) H = b.h;
      if (b.l < Lw) Lw = b.l;
    }
    if (!win.length) return null;
    const tol = Math.max(Math.abs(price) * 0.003, (H - Lw) * 0.15);
    const useHigh = Math.abs(price - H) <= Math.abs(price - Lw);
    if (Math.abs(price - (useHigh ? H : Lw)) > tol + 1e-9) return null;
    let best = null;
    let bestD = Infinity;
    for (const b of win) {
      const d = Math.abs(price - (useHigh ? b.h : b.l));
      if (d < bestD) {
        bestD = d;
        best = b;
      }
    }
    return best && bestD <= tol + 1e-9 ? best.t : null;
  }

  /**
   * 細化一組錨點。points: [{ time, price, exact? }]。exact:true（時間是自動補的）與未來時間的點不會移動，也不限制精度。
   * opts.sess：在呼叫端的工作階段內執行（不切回原時框）；沒給就自開工作階段並在結束時切回。
   * 回傳 { points, detail, refinedCount, anchoredCount, precisionSec, sourceRes, switched, warnings, enabled }。
   * 呼叫端必須已持有 withRefineLock（避免平行呼叫同時切換時框）。
   */
  async function refinePoints(points, opts = {}) {
    const enabled = REFINE_ANCHORS_ENABLED && opts.enabled !== false;
    const own = !opts.sess;
    const sess = opts.sess || newDrawSession();
    const sw0 = sess.switched.length;
    const srcRes = sess.srcRes;
    const srcSec = sess.srcSec;
    const out = {
      points: [],
      detail: [],
      refinedCount: 0,
      anchoredCount: 0,
      precisionSec: null,
      sourceRes: srcRes,
      switched: [],
      warnings: [],
      enabled,
    };
    if (!enabled) {
      out.points = points.map((x) => ({ time: x.time, price: x.price }));
      return out;
    }
    const srcBars = sess.srcBars || [];
    const lastT = srcBars.length ? srcBars[srcBars.length - 1].t : lastSeriesBarTime();
    const seen = lastBarsRead && lastBarsRead.symbol === currentSymbolKey() && lastBarsRead.sec > (srcSec || 0)
      ? lastBarsRead
      : null;
    const st = points.map((x) => {
      const exact = !!x.exact || !Number.isFinite(x.time) || (lastT != null && x.time > lastT) || srcSec == null;
      const s = { time: x.time, price: x.price, exact, future: lastT != null && x.time > lastT, levelSec: srcSec, winEnd: null, refined: false, done: false };
      if (!exact) {
        if (seen && seen.spans.has(x.time)) {
          // AI 傳入的是較大時框（剛讀取的 K 棒）的開盤時間 → 視窗用那根大 K 棒的真實範圍
          s.levelSec = seen.sec;
          s.winEnd = seen.spans.get(x.time);
        } else if (srcBars.length && x.time >= srcBars[0].t) {
          s.winEnd = nextBarOpenAfter(srcBars, x.time);
        } else {
          s.winEnd = x.time + srcSec;
        }
      }
      return s;
    });
    const anchoredLevels = st.filter((s) => !s.exact).map((s) => s.levelSec);
    const ladder = refineLadder(anchoredLevels.length ? Math.max(...anchoredLevels) : srcSec);
    try {
      for (const L of ladder) {
        const dL = resolutionSeconds(L);
        const need = st.filter((s) => !s.exact && !s.done && Number.isFinite(s.price) && s.levelSec > dL);
        if (!need.length) continue;
        const minT = Math.min(...need.map((s) => s.time));
        const bars = await getRefineBars(L, dL, minT, sess);
        for (const s of need) {
          // 細時框歷史沒涵蓋到這根大 K 棒的開頭 → 視窗不完整，不細化（保留目前精度）
          if (!bars.length || bars[0].t > s.time) {
            s.done = true;
            continue;
          }
          const t2 = refineOnePoint(bars, s.time, s.price, s.winEnd);
          if (t2 == null) {
            s.done = true;
            continue;
          }
          s.time = t2;
          s.winEnd = nextBarOpenAfter(bars, t2);
          s.levelSec = dL;
          s.refined = true;
        }
      }
    } catch (err) {
      out.warnings.push(`錨點時間細化失敗，未細化的點保留原時間：${err?.message || String(err)}`);
    } finally {
      if (own) {
        const w = await endDrawSession(sess);
        if (w) out.warnings.push(w);
      }
    }
    out.detail = st;
    out.switched = sess.switched.slice(sw0);
    out.points = st.map((s) => ({ time: s.time, price: s.price }));
    out.refinedCount = st.filter((s) => s.refined).length;
    const anchored = st.filter((s) => !s.exact);
    out.anchoredCount = anchored.length;
    out.precisionSec = anchored.length ? Math.max(...anchored.map((s) => s.levelSec)) : null;
    return out;
  }

  /** 確認時框 res 已載入到 minT 的歷史（會在工作階段內切過去）；涵蓋則回傳 true 並停在該時框。 */
  async function coverHistoryOn(res, minT, sess) {
    const sec = resolutionSeconds(res);
    if (!(sec > 0)) return false;
    const key = `${currentSymbolKey()}|${res}`;
    const hit = refineBarsCache.get(key);
    if (hit && nowMs() - hit.at < REFINE_CACHE_TTL_MS && hit.attemptedFrom <= minT && !(hit.bars.length && hit.bars[0].t <= minT)) {
      return false; // 剛試過，這個時框載不到那麼早的歷史
    }
    await sessSwitch(sess, res);
    const bars = await ensureHistoryBack(sec, minT, sess);
    if (!hit || nowMs() - hit.at >= REFINE_CACHE_TTL_MS || hit.attemptedFrom > minT) {
      refineBarsCache.set(key, { at: nowMs(), bars, attemptedFrom: Math.min(minT, bars.length ? bars[0].t : minT) });
    }
    return bars.length > 0 && bars[0].t <= minT;
  }

  /**
   * 建立圖形前選定「綁定時框」並切過去：TradingView 會把錨點綁到建立當下時框的 K 棒（向下取整到該棒開盤），
   * 在 3D 上建立的點即使時間已細化，切到 15m／45m 也會落在 3D 棒開盤處。因此改在已載入歷史涵蓋全部錨點的
   * 最細細化時框上建立；都不涵蓋才回到原時框（並以 precision 限制可見時框）。
   */
  async function bindForCreate(r, sess) {
    const detail = r.detail || [];
    const timed = detail.filter((s) => Number.isFinite(s.time) && !s.future);
    if (!timed.length) return;
    const minT = Math.min(...timed.map((s) => s.time));
    const srcSec = sess.srcSec || 0;
    const refined = detail.filter((s) => s.refined);
    const cur = currentResolutionKey();
    const curSec = resolutionSeconds(cur);
    let candidates;
    if (refined.length) {
      const finest = Math.min(...refined.map((s) => s.levelSec));
      candidates = ['15', '60', '1D'].filter((x) => {
        const sec = resolutionSeconds(x);
        return sec >= finest && sec < srcSec;
      });
    } else {
      // 沒有細化的點：已在更細的細化時框上（批次中）且歷史涵蓋就留在原地，否則回原時框
      candidates = cur !== sess.srcRes && curSec > 0 && curSec < srcSec && ['15', '60', '1D'].includes(cur) ? [cur] : [];
    }
    let bound = null;
    for (const c of candidates) {
      try {
        if (await coverHistoryOn(c, minT, sess)) {
          bound = c;
          break;
        }
      } catch (err) {
        r.warnings.push(`無法在 ${c} 建立圖形：${err?.message || String(err)}`);
      }
    }
    if (!bound) {
      await sessSwitch(sess, sess.srcRes);
      // 留在原時框也要把歷史載入到最早的錨點，否則載入範圍外的點會被擠到第一根 K 棒，
      // 之後「存到 TV 雲端」重播時（會載入歷史）圖形位置就會不同。
      const sec = resolutionSeconds(currentResolutionKey());
      if (sec > 0) {
        try {
          const bars = await ensureHistoryBack(sec, minT, sess);
          if (bars.length && bars[0].t > minT) {
            r.warnings.push(`歷史只載入到 ${fmtUtc(bars[0].t)}，更早的錨點（${fmtUtc(minT)}）可能偏移。`);
          }
        } catch (_) {}
      }
      return;
    }
    // 休市缺口對齊：點落在綁定時框的休市缺口（日夜盤之間、週末）時，TradingView 會往前綁到上一根，
    // 若那根已屬於上一根原時框 K 棒，就改用缺口後第一根（仍在同一根原時框 K 棒內）。
    const bars = readSeriesBarsRaw();
    const bSec = resolutionSeconds(bound);
    const srcBars = sess.srcBars || [];
    for (const s of timed) {
      const i = barIndexAtOrBefore(bars, s.time);
      if (i < 0 || i + 1 >= bars.length || s.time < bars[i].t + bSec) continue;
      const next = bars[i + 1].t;
      if (srcBars.length && s.time >= srcBars[0].t) {
        const si = barIndexAtOrBefore(srcBars, s.time);
        const srcOpen = srcBars[si].t;
        const srcEnd = nextBarOpenAfter(srcBars, s.time);
        if (bars[i].t < srcOpen && next < srcEnd) s.time = next;
      } else {
        s.time = next;
      }
    }
  }

  /**
   * 統一入口：重播（payload._replay）不再細化、沿用已存的 precision／可見性（重播端負責切到記錄的時框）；
   * 其餘呼叫先細化、再切到綁定時框（需 p._cpSess）。回傳 refinePoints 的結果並加上
   * visFromSec（圖形最小可見時框秒數，null = 所有時框）、bindRes／bindSec（建立圖形的時框）。
   */
  async function resolveAnchors(points, p) {
    const sess = p && p._cpSess;
    if (p && p._replay) {
      const prec = Number(p._cpPrecisionSec);
      const vis = Number(p._cpVisFromSec);
      const bindRes = currentResolutionKey();
      return {
        points: points.map((x) => ({ time: x.time, price: x.price })),
        refinedCount: 0,
        anchoredCount: 0,
        precisionSec: Number.isFinite(prec) && prec > 0 ? prec : null,
        visFromSec: Number.isFinite(vis) && vis > 0 ? vis : null,
        sourceRes: bindRes,
        bindRes,
        bindSec: resolutionSeconds(bindRes),
        switched: [],
        warnings: [],
        enabled: false,
        skipped: 'replay',
      };
    }
    const sw0 = sess ? sess.switched.length : 0;
    const r = await refinePoints(points, { enabled: p?.refine_anchors !== false, sess });
    if (sess && r.enabled) {
      try {
        await bindForCreate(r, sess);
      } catch (err) {
        r.warnings.push(`無法切到綁定時框，改在目前時框建立：${err?.message || String(err)}`);
      }
      r.points = r.detail.map((s) => ({ time: s.time, price: s.price }));
    }
    r.bindRes = currentResolutionKey();
    r.bindSec = resolutionSeconds(r.bindRes);
    if (sess) r.switched = sess.switched.slice(sw0);
    if (r.enabled && r.precisionSec > 0 && r.bindSec > r.precisionSec) {
      // 綁在比精度粗的時框（細時框歷史不足）→ 圖形實際只精確到綁定時框
      r.precisionSec = r.bindSec;
    }
    r.visFromSec = r.enabled && r.precisionSec > 0 ? r.precisionSec / REFINE_VISIBILITY_DIVISOR : null;
    return r;
  }

  function fmtUtc(t) {
    try {
      return new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
    } catch (_) {
      return String(t);
    }
  }

  /** C3：建立後讀回 TradingView 實際儲存的錨點時間；與要求相差超過一根綁定時框 K 棒就加警告。 */
  function readBackCheck(chart, id, requested, rf) {
    if (!rf || rf.skipped === 'price-only' || !id) return;
    let actual = null;
    try {
      const sh = chart.getShapeById(id);
      if (sh && typeof sh.getPoints === 'function') actual = sh.getPoints();
    } catch (_) {}
    if (!Array.isArray(actual) || !actual.length) {
      rf.readBack = 'unavailable';
      return;
    }
    const tol = Math.max(rf.bindSec || 0, 60);
    const bad = [];
    const n = Math.min(actual.length, requested.length);
    for (let i = 0; i < n; i++) {
      const want = normUnixSec(requested[i] && requested[i].time);
      const got = normUnixSec(actual[i] && actual[i].time);
      if (want == null || got == null) continue;
      if (Math.abs(got - want) > tol) bad.push(`#${i + 1} 要求 ${fmtUtc(want)} 實際 ${fmtUtc(got)}`);
    }
    rf.readBack = bad.length ? 'mismatch' : 'ok';
    if (bad.length) {
      rf.warnings = [...(rf.warnings || []), `讀回檢查：TradingView 實際錨點與要求不符（${bad.join('；')}），在小時框上可能偏移。`];
    }
  }

  const VISIBILITY_CATEGORIES = [
    ['seconds', 1, 59],
    ['minutes', 60, 59],
    ['hours', 3600, 24],
    ['days', 86400, 366],
    ['weeks', 604800, 52],
    ['months', 2592000, 12],
  ];

  /** 最小可見時框秒數 → TradingView intervalsVisibilities 物件。 */
  function buildIntervalsVisibilities(minSec) {
    const out = { ticks: false };
    for (const [name, unit, max] of VISIBILITY_CATEGORIES) {
      if (unit * max < minSec) {
        out[name] = false;
        continue;
      }
      out[name] = true;
      if (name !== 'seconds') {
        out[`${name}From`] = Math.max(1, Math.ceil(minSec / unit));
        out[`${name}To`] = max;
      }
    }
    return out;
  }

  /** 對圖形套用可見時框限制。失敗不拋錯，改回傳 warning（API 屬 TradingView 內部屬性，行為未保證）。 */
  function applyShapeVisibility(chart, ids, minSec) {
    const vis = buildIntervalsVisibilities(minSec);
    const failed = [];
    for (const id of (ids || []).filter(Boolean)) {
      let ok = false;
      try {
        chart.getShapeById(id).setProperties({ intervalsVisibilities: vis });
        ok = true;
      } catch (_) {}
      if (!ok) {
        try {
          const iv = chart.getShapeById(id).getProperties().intervalsVisibilities;
          for (const k of Object.keys(vis)) iv[k].setValue(vis[k]);
          ok = true;
        } catch (_) {}
      }
      if (!ok) failed.push(id);
    }
    return failed.length
      ? { applied: false, warning: `無法設定圖形 ${failed.join(',')} 的可見時框（intervalsVisibilities），小時框上可能仍會顯示。` }
      : { applied: true };
  }

  function summarizeRefine(rf, visRes) {
    const priceOnly = rf.skipped === 'price-only';
    const s = {
      refinedPoints: rf.refinedCount || 0,
      anchoredPoints: rf.anchoredCount || 0,
      precision: priceOnly
        ? '價格線（無時間錨點）'
        : rf.precisionSec
          ? formatDuration(rf.precisionSec)
          : '精確（無需細化）',
      visible: rf.visFromSec ? `≥${formatDuration(rf.visFromSec)}` : '所有時框',
    };
    if (rf.skipped) s.skipped = rf.skipped;
    if (rf.readBack) s.readBack = rf.readBack;
    if (!priceOnly && rf.bindRes && rf.sourceRes && rf.bindRes !== rf.sourceRes) s.createdOn = rf.bindRes;
    if (rf.switched && rf.switched.length) {
      const bindNote = s.createdOn ? `，在 ${s.createdOn} 建立圖形以綁定真實 K 棒` : '';
      s.note = `為還原真實高低點時間，已暫時切換時框 ${rf.sourceRes}→${rf.switched.join('→')}${bindNote}，並已切回 ${rf.sourceRes}。`;
    }
    const w = [...(rf.warnings || [])];
    if (visRes && visRes.warning) w.push(visRes.warning);
    if (w.length) s.warnings = w;
    return s;
  }

  function createShape(p) {
    return withDrawSession(p, createShapeLocked);
  }

  async function createShapeLocked(p) {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    if (!p?.point || p.point.price === undefined) throw new Error('point.price 為必填。');
    if (!p?.shape) throw new Error('shape 為必填。');

    const opts = {
      shape: p.shape,
      ...baseNonInteractiveFlags(p),
    };
    const ov = pruneUndefined(p.overrides || {});
    if (Object.keys(ov).length) opts.overrides = ov;
    if (typeof p.text === 'string' && p.text) opts.text = p.text;

    const isBody = /position|box|rect|range/i.test(p.shape);
    const pt = {
      price: Number(p.point.price),
      time:
        p.point.time != null
          ? normUnixSec(p.point.time)
          : anchorTimeInView(chart, isBody ? 0.3 : 0.06, p._cpSess),
    };

    // 水平線等純價格圖形：不細化、永遠可見；其餘依錨點細化時間並決定可見時框
    let rf;
    if (PRICE_ONLY_SHAPES.has(p.shape)) {
      rf = {
        points: [pt],
        refinedCount: 0,
        anchoredCount: 0,
        precisionSec: null,
        visFromSec: null,
        switched: [],
        warnings: [],
        skipped: 'price-only',
        bindRes: p._cpSess ? p._cpSess.srcRes : undefined, // 純價格線不綁 K 棒：記錄原時框，重播時不必切換
      };
    } else {
      const timeGiven = p.point.time != null && Number.isFinite(pt.time);
      rf = await resolveAnchors([{ time: pt.time, price: pt.price, exact: !timeGiven }], p);
      pt.time = rf.points[0].time;
    }

    const rawId = await chart.createShape(pt, opts);
    const id = toEntityId(rawId);
    if (!id) throw new Error(`TradingView 無法建立圖形 "${p.shape}"。`);
    readBackCheck(chart, id, [pt], rf);

    const visRes = rf.visFromSec ? applyShapeVisibility(chart, [id], rf.visFromSec) : null;

    if (!p._skipTrack) {
      recordAiDrawing([id], {
        action: 'create_shape',
        payload: {
          shape: p.shape,
          point: pt,
          text: typeof p.text === 'string' && p.text ? p.text : undefined,
          overrides: Object.keys(ov).length ? ov : undefined,
          _cpPrecisionSec: rf.precisionSec || undefined,
          _cpVisFromSec: rf.visFromSec || undefined,
        },
      }, rf.bindRes);
    }
    return { entityId: id, shape: p.shape, point: pt, refine: summarizeRefine(rf, visRes) };
  }

  function createMultipointShape(p) {
    return withDrawSession(p, createMultipointShapeLocked);
  }

  async function createMultipointShapeLocked(p) {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    if (!Array.isArray(p?.points) || p.points.length < 2) {
      throw new Error('points 至少需要 2 個座標點。');
    }
    const flags = baseNonInteractiveFlags(p);
    const opts = {
      shape: p.shape || 'trend_line',
      ...flags,
    };
    if (typeof p.text === 'string' && p.text) opts.text = p.text;
    const ov = pruneUndefined(p.overrides || {});
    if (Object.keys(ov).length) opts.overrides = ov;

    const givenTimes = p.points.map((pt) => normUnixSec(pt.time));
    const cleanPts = p.points.map((pt, i) => ({
      time: givenTimes[i] ?? anchorTimeInView(chart, 0.3, p._cpSess),
      price: Number(pt.price),
    }));

    // 依錨點細化時間（pt.exact === true 或時間為自動補上者不細化）
    const rf = await resolveAnchors(
      cleanPts.map((x, i) => ({ time: x.time, price: x.price, exact: givenTimes[i] == null || p.points[i].exact === true })),
      p
    );
    rf.points.forEach((x, i) => { cleanPts[i].time = x.time; });

    const rawId = await chart.createMultipointShape(cleanPts, opts);
    const mainId = toEntityId(rawId);
    if (!mainId) throw new Error(`TradingView 無法建立圖形 "${opts.shape}"。`);
    readBackCheck(chart, mainId, cleanPts, rf);
    const result = { entityId: mainId, shape: opts.shape };

    // 若為矩形區間且附帶 zoneLabel，自動在矩形正中央疊加文字標籤（繼承相同鎖定／存檔旗標）
    if (opts.shape === 'rectangle' && typeof p.zoneLabel === 'string' && p.zoneLabel.trim()) {
      try {
        const prices = cleanPts.map((x) => x.price);
        const times = cleanPts.map((x) => x.time);
        const midPrice = (Math.min(...prices) + Math.max(...prices)) / 2;
        const midTime = Math.floor((Math.min(...times) + Math.max(...times)) / 2);
        const labelOpts = {
          shape: 'text',
          text: p.zoneLabel.trim(),
          ...flags,
        };
        if (ov.color || ov.linecolor) {
          labelOpts.overrides = { color: ov.color || ov.linecolor, fontsize: 12 };
        }
        const labelId = await chart.createShape({ time: midTime, price: midPrice }, labelOpts);
        result.labelEntityId = toEntityId(labelId);
      } catch (_) {}
    }

    // 文字標籤（zoneLabel）與矩形共用同一個可見時框
    const visRes = rf.visFromSec
      ? applyShapeVisibility(chart, [mainId, result.labelEntityId], rf.visFromSec)
      : null;
    result.refine = summarizeRefine(rf, visRes);

    if (!p._skipTrack) {
      recordAiDrawing([mainId, result.labelEntityId], {
        action: 'create_multipoint_shape',
        payload: {
          shape: opts.shape,
          points: cleanPts,
          text: typeof p.text === 'string' && p.text ? p.text : undefined,
          zoneLabel: typeof p.zoneLabel === 'string' && p.zoneLabel.trim() ? p.zoneLabel.trim() : undefined,
          overrides: Object.keys(ov).length ? ov : undefined,
          _cpPrecisionSec: rf.precisionSec || undefined,
          _cpVisFromSec: rf.visFromSec || undefined,
        },
      }, rf.bindRes);
    }
    return result;
  }

  function drawHline(p) {
    if (p?.price === undefined || p?.price === null) throw new Error('price 為必填。');
    return createShape({
      point: { price: Number(p.price) },
      shape: 'horizontal_line',
      overrides: pruneUndefined({
        linecolor: p.color || '#2962FF',
        linewidth: p.width || 2,
        linestyle: p.style ?? 0,
        showPrice: p.show_price !== false,
      }),
      _cpSess: p._cpSess,
    });
  }

  function drawFib(p) {
    if (!p?.start || !p?.end) throw new Error('start 與 end 錨點為必填。');
    return createMultipointShape({
      shape: 'fib_retracement', refine_anchors: p.refine_anchors, _cpSess: p._cpSess,
      points: [
        { time: normUnixSec(p.start.time), price: Number(p.start.price) },
        { time: normUnixSec(p.end.time), price: Number(p.end.price) },
      ],
      overrides: pruneUndefined(p.overrides || {}),
    });
  }

  function recentAtr14() {
    try {
      const rows = readOhlcvBarsSync({ count: 16 }).bars;
      if (rows.length < 2) return 0;
      let sum = 0;
      for (let i = 1; i < rows.length; i++) {
        const b = rows[i];
        const pv = rows[i - 1];
        sum += Math.max(b.high - b.low, Math.abs(b.high - pv.close), Math.abs(b.low - pv.close));
      }
      return sum / (rows.length - 1);
    } catch (_) {
      return 0;
    }
  }

  function priceToTicks() {
    try {
      const si = getChartWidget()?.model()?.mainSeries()?.symbolInfo?.();
      if (si?.pricescale && si?.minmov) return si.pricescale / si.minmov;
    } catch (_) {}
    return 100;
  }

  function drawPosition(p) {
    return withDrawSession(p, drawPositionLocked);
  }

  async function drawPositionLocked(p) {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const entry = Number(p?.entry);
    if (!Number.isFinite(entry)) throw new Error('entry 進場價為必填。');
    const isLong = p?.direction !== 'short';
    let stop = Number(p?.stop);
    let target = Number(p?.target);
    let defaulted = false;

    if (!Number.isFinite(stop) || !Number.isFinite(target)) {
      // 批次中圖表可能已切到細時框：用批次在原時框預先算好的 ATR
      const atr = Number.isFinite(p._cpAtr) ? p._cpAtr : recentAtr14();
      if (atr > 0) {
        if (!Number.isFinite(stop)) stop = isLong ? entry - atr * 1.5 : entry + atr * 1.5;
        if (!Number.isFinite(target)) target = isLong ? entry + atr * 3.0 : entry - atr * 3.0;
        defaulted = true;
      }
    }

    const pt = {
      price: entry,
      time: p?.time != null ? normUnixSec(p.time) : anchorTimeInView(chart, 0.28, p._cpSess),
    };
    const rf = await resolveAnchors([{ time: pt.time, price: pt.price, exact: p?.time == null }], p);
    pt.time = rf.points[0].time;
    const rawId = await chart.createShape(pt, {
      shape: isLong ? 'long_position' : 'short_position',
      ...baseNonInteractiveFlags(p),
    });
    const id = toEntityId(rawId);
    if (!id) throw new Error('無法在圖表上建立多空倉位框。');
    readBackCheck(chart, id, [pt], rf);
    const visRes = rf.visFromSec ? applyShapeVisibility(chart, [id], rf.visFromSec) : null;

    const tickScale = priceToTicks();
    const props = {};
    if (Number.isFinite(stop)) {
      props.stopLevel = Math.round(Math.abs(entry - stop) * tickScale);
    }
    if (Number.isFinite(target)) {
      props.profitLevel = Math.round(Math.abs(target - entry) * tickScale);
    }
    if (Object.keys(props).length > 0) {
      try { chart.getShapeById(id).setProperties(props); } catch (_) {}
    }

    const rr =
      props.stopLevel && props.profitLevel
        ? Number((props.profitLevel / props.stopLevel).toFixed(2))
        : null;

    if (!p._skipTrack) {
      recordAiDrawing([id], {
        action: 'draw_position',
        payload: {
          direction: isLong ? 'long' : 'short',
          entry,
          stop: Number.isFinite(stop) ? stop : undefined,
          target: Number.isFinite(target) ? target : undefined,
          time: pt.time,
          _cpPrecisionSec: rf.precisionSec || undefined,
          _cpVisFromSec: rf.visFromSec || undefined,
        },
      }, rf.bindRes);
    }

    return {
      entityId: id,
      direction: isLong ? 'long' : 'short',
      entry,
      stop: Number.isFinite(stop) ? stop : null,
      target: Number.isFinite(target) ? target : null,
      riskReward: rr,
      levelsDefaultedFromAtr: defaulted,
      refine: summarizeRefine(rf, visRes),
    };
  }

  /**
   * 批次毫秒級繪圖工具：單一指令瞬間畫出整組支撐壓力線、區間矩形、趨勢線、斐波那契與倉位框
   */
  async function drawBatch(p) {
    const items = Array.isArray(p?.items) ? p.items : [];
    if (!items.length) throw new Error('items 不可為空陣列。');
    if (!getActiveChart()) throw new Error('找不到作用中的圖表。');
    // 整批共用一把鎖與一個工作階段：各圖形在綁定時框建立，最後只切回原時框一次
    const { _cpSess: _ignored, ...rest } = p || {};
    return withDrawSession(rest, drawBatchLocked);
  }

  async function drawBatchLocked(p) {
    const items = p.items;
    const sess = p._cpSess;
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');

    // 預設時間與 ATR 一律以使用者原本的時框為準（之後圖表可能已切到細時框）
    const vr = sess.srcVr;
    const defaultStart = vr ? Math.floor(vr.from + (vr.to - vr.from) * 0.22) : anchorTimeInView(chart, 0.6);
    const defaultEnd = vr ? vr.to : anchorTimeInView(chart, 0.02);
    const needAtr = items.some((it) => it && it.kind === 'position' && (it.stop == null || it.target == null));
    const atr = needAtr ? recentAtr14() : undefined;
    const S = { _cpSess: sess };

    // 預熱：一次對全部時間錨點細化，使每個細化層級最多切換一次（結果存入 refineBarsCache，
    // 後續各圖形呼叫直接命中快取、不再切時框）。失敗不影響後續繪製。
    try {
      const primePts = [];
      for (const it0 of items) {
        const it = it0 || {};
        const sec = (v) => normUnixSec(v);
        if (it.kind === 'zone' || it.kind === 'rectangle' || it.kind === 'trend_line' || it.kind === 'fib') {
          const a = sec(it.startTime), b = sec(it.endTime);
          primePts.push({ time: a || defaultStart, price: Number(it.startPrice ?? it.zoneLow ?? it.low ?? it.bottom), exact: !a });
          primePts.push({ time: b || defaultEnd, price: Number(it.endPrice ?? it.zoneHigh ?? it.high ?? it.top), exact: !b });
        } else if ((it.kind === 'position' || it.kind === 'text') && it.time != null) {
          primePts.push({ time: sec(it.time), price: Number(it.entry ?? it.price ?? it.startPrice), exact: false });
        }
      }
      const valid = primePts.filter((x) => Number.isFinite(x.time) && Number.isFinite(x.price));
      if (valid.length && p?.refine_anchors !== false) {
        await refinePoints(valid, { enabled: true, sess });
      }
    } catch (_) {}

    const created = [];
    const errors = [];

    for (let i = 0; i < items.length; i++) {
      const it = items[i] || {};
      try {
        if (it.kind === 'hline') {
          const priceVal = it.price ?? it.midPrice ?? it.startPrice;
          const r = await drawHline({
            price: priceVal,
            color: it.color || '#2962FF',
            width: it.width || 2,
            style: it.style ?? 0, ...S,
          });
          created.push({ index: i, kind: 'hline', entityId: r.entityId });
        } else if (it.kind === 'zone' || it.kind === 'rectangle') {
          const col = it.color || '#089981';
          const pLow = Number(it.startPrice ?? it.zoneLow ?? it.low ?? it.bottom);
          const pHigh = Number(it.endPrice ?? it.zoneHigh ?? it.high ?? it.top);
          if (!Number.isFinite(pLow) || !Number.isFinite(pHigh)) {
            throw new Error('zone 必須提供 startPrice 與 endPrice。');
          }
          const r = await createMultipointShape({
            shape: 'rectangle', refine_anchors: p?.refine_anchors, ...S,
            points: [
              { time: normUnixSec(it.startTime) || defaultStart, price: pLow, exact: !normUnixSec(it.startTime) },
              { time: normUnixSec(it.endTime) || defaultEnd, price: pHigh, exact: !normUnixSec(it.endTime) },
            ],
            zoneLabel: it.label || it.zoneLabel || it.text || '',
            overrides: {
              color: col,
              backgroundColor: hexToRgba(col, 0.18),
              fillBackground: true,
              transparency: 82,
              linewidth: 1,
            },
          });
          created.push({ index: i, kind: 'zone', entityId: r.entityId, labelId: r.labelEntityId, refine: r.refine });
        } else if (it.kind === 'trend_line') {
          const r = await createMultipointShape({
            shape: 'trend_line', refine_anchors: p?.refine_anchors, ...S,
            points: [
              { time: normUnixSec(it.startTime) || defaultStart, price: Number(it.startPrice), exact: !normUnixSec(it.startTime) },
              { time: normUnixSec(it.endTime) || defaultEnd, price: Number(it.endPrice), exact: !normUnixSec(it.endTime) },
            ],
            overrides: {
              linecolor: it.color || '#2962FF',
              linewidth: it.width || 2,
              linestyle: it.style ?? 0,
            },
          });
          created.push({ index: i, kind: 'trend_line', entityId: r.entityId, refine: r.refine });
        } else if (it.kind === 'fib') {
          const r = await drawFib({ refine_anchors: p?.refine_anchors, ...S,
            start: { time: normUnixSec(it.startTime) || defaultStart, price: Number(it.startPrice) },
            end: { time: normUnixSec(it.endTime) || defaultEnd, price: Number(it.endPrice) },
          });
          created.push({ index: i, kind: 'fib', entityId: r.entityId, refine: r.refine });
        } else if (it.kind === 'position') {
          const r = await drawPosition({
            direction: it.direction || 'long',
            entry: it.entry,
            stop: it.stop,
            target: it.target,
            time: it.time, refine_anchors: p?.refine_anchors, ...S, _cpAtr: atr,
          });
          created.push({ index: i, kind: 'position', entityId: r.entityId, riskReward: r.riskReward, refine: r.refine });
        } else if (it.kind === 'text') {
          const r = await createShape({
            shape: 'text',
            point: { price: Number(it.price ?? it.startPrice), time: it.time },
            text: it.label || it.text || '', refine_anchors: p?.refine_anchors, ...S,
            overrides: it.color ? { color: it.color, fontsize: 12 } : { fontsize: 12 },
          });
          created.push({ index: i, kind: 'text', entityId: r.entityId, refine: r.refine });
        }
      } catch (err) {
        errors.push({ index: i, kind: it.kind, error: err?.message || String(err) });
      }
    }

    if (created.length === 0 && errors.length > 0) {
      throw new Error(`批次繪圖失敗：${errors[0].error}`);
    }

    return { drawnCount: created.length, created, errors };
  }

  // 每次 TradingView 頁面重新載入都會產生新的工作階段 ID（側邊欄用來判斷是否需要自動載入本機繪圖）
  const BRIDGE_SESSION_ID = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  /**
   * 取得目前圖表上「由本擴充功能畫出」的繪圖清單與可重播規格
   */
  function getAiDrawings() {
    const curSym = currentSymbolKey();
    pruneGhostAiDrawings();
    const matched = trackedAiDrawings.filter((d) => sameTicker(d.symbol, curSym));
    return {
      symbol: curSym,
      bridgeSession: BRIDGE_SESSION_ID,
      count: matched.length,
      totalTracked: trackedAiDrawings.length,
      specs: matched.map((d) => d.spec),
    };
  }

  /**
   * 僅清除「由本擴充功能畫出」的圖形，絕不刪除使用者原本在 TradingView 雲端版面的繪圖
   */
  async function clearAiDrawings() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const curSym = currentSymbolKey();

    // 優先移除符合當前商品的 AI 繪圖；若找不到同商品記錄但有追蹤項目，安全比對後處理
    const toRemove = [];
    const remaining = [];
    for (const entry of trackedAiDrawings) {
      if (sameTicker(entry.symbol, curSym)) {
        toRemove.push(entry);
      } else {
        remaining.push(entry);
      }
    }

    let removedEntities = 0;
    for (const entry of toRemove) {
      for (const id of entry.entityIds) {
        try {
          const sh = chart.getShapeById(id);
          const props = sh?.getProperties?.();
          if (props?.lock?.setValue) props.lock.setValue(false);
        } catch (_) {}
        try {
          chart.removeEntity(id);
          removedEntities++;
        } catch (_) {}
      }
    }

    trackedAiDrawings.length = 0;
    for (const item of remaining) trackedAiDrawings.push(item);

    return {
      removedDrawings: toRemove.length,
      removedEntities,
      remainingTracked: trackedAiDrawings.length,
    };
  }

  /**
   * 依規格重播繪製（用於「載入本機 Chrome 擴充功能存檔」或「轉換存至 TV 雲端」）
   */
  async function replayDrawingSpec(spec, extraFlags = {}) {
    if (!spec || !spec.action || !spec.payload) return null;
    // _replay：不再細化，沿用存檔時的 _cpPrecisionSec／_cpVisFromSec
    const merged = { ...spec.payload, ...extraFlags, _replay: true };
    if (spec.action === 'create_shape') {
      return createShape(merged);
    }
    if (spec.action === 'create_multipoint_shape') {
      return createMultipointShape(merged);
    }
    if (spec.action === 'draw_position') {
      return drawPosition(merged);
    }
    return null;
  }

  /** 精度秒數 → 可涵蓋該精度的細化時框（15／60／1D）。 */
  function precisionToRes(sec) {
    if (!(sec > 0)) return null;
    if (sec <= 900) return '15';
    if (sec <= 3600) return '60';
    return '1D';
  }

  /**
   * 決定一筆存檔要在哪個時框重播：
   * - 純價格線：原時框（不綁 K 棒，免切換）。
   * - 記錄的時框比精度粗（舊版存檔：在 3D 上建立、時間已細化到 60m）→ 改用精度對應的細時框，
   *   否則重播時錨點又會被綁回大 K 棒開盤時間。
   * - 其餘：記錄的時框；舊版存檔沒有 resolution 者，在目前時框重播（與舊行為相同）。
   */
  function replayResolution(spec, original) {
    const pl = (spec && spec.payload) || {};
    if (spec && spec.action === 'create_shape' && PRICE_ONLY_SHAPES.has(pl.shape)) return original;
    const rec = (spec && spec.resolution) || original;
    const prec = Number(pl._cpPrecisionSec);
    const recSec = resolutionSeconds(rec);
    if (prec > 0 && recSec > prec) return precisionToRes(prec) || rec;
    return rec;
  }

  /** 一筆存檔中所有錨點時間（秒）。 */
  function specTimes(spec) {
    const pl = (spec && spec.payload) || {};
    const out = [];
    if (pl.point) out.push(normUnixSec(pl.point.time));
    if (Array.isArray(pl.points)) for (const x of pl.points) out.push(normUnixSec(x && x.time));
    if (pl.time != null) out.push(normUnixSec(pl.time));
    return out.filter((t) => t != null);
  }

  /**
   * 依各繪圖的綁定時框分組重播：先畫目前時框的，再逐一切到其他時框（並載入足夠歷史）重畫，最後切回原時框一次。
   * @returns {Promise<{ count: number, errors: Array<{index:number, error:string}>, switchedResolutions: string[], warnings: string[] }>}
   */
  function replaySpecsByResolution(specs, extraFlags = {}) {
    return withRefineLock(() => replaySpecsByResolutionLocked(specs, extraFlags));
  }

  /**
   * 呼叫端必須已持有 withRefineLock（withRefineLock 不可重入）。
   * 只有實際拿到 TradingView entityId 的才算成功；回傳 ids[index] = 新建立的 entityId 陣列（失敗為 null）。
   */
  async function replaySpecsByResolutionLocked(specs, extraFlags = {}) {
    {
      const sess = newDrawSession();
      const original = sess.srcRes;
      const groups = new Map();
      specs.forEach((spec, index) => {
        const r = replayResolution(spec, original);
        if (!groups.has(r)) groups.set(r, []);
        groups.get(r).push({ spec, index });
      });
      const order = [...groups.keys()].sort((a, b) => (a === original ? -1 : b === original ? 1 : 0));

      let count = 0;
      const errors = [];
      const warnings = [];
      const ids = specs.map(() => null);
      try {
        for (const r of order) {
          const items = groups.get(r);
          try {
            await sessSwitch(sess, r);
          } catch (_) {
            for (const it of items) {
              errors.push({ index: it.index, error: `無法切換到時框 ${r}，此繪圖未重畫（避免畫在錯誤位置）。` });
            }
            continue;
          }
          // 先把歷史載入到這組最早的錨點，否則 TradingView 會把載入範圍外的點擠到同一根 K 棒
          const times = items.flatMap((it) => specTimes(it.spec));
          const sec = resolutionSeconds(r);
          if (times.length && sec > 0) {
            const minT = Math.min(...times);
            try {
              const bars = await ensureHistoryBack(sec, minT, sess);
              if (bars.length && bars[0].t > minT) {
                warnings.push(`${r} 時框的歷史只載入到 ${fmtUtc(bars[0].t)}，更早的錨點（${fmtUtc(minT)}）可能偏移。`);
              }
            } catch (_) {}
          }
          for (const it of items) {
            try {
              const res = await replayDrawingSpec(it.spec, { ...extraFlags, _cpSess: sess });
              if (!res || !res.entityId) {
                errors.push({ index: it.index, error: '未建立圖形：TradingView 沒有回傳圖形 id。' });
                continue;
              }
              ids[it.index] = [res.entityId, res.labelEntityId].filter(Boolean);
              count++;
              const w = res && res.refine && res.refine.warnings;
              if (Array.isArray(w)) for (const x of w) warnings.push(`#${it.index + 1} ${x}`);
            } catch (err) {
              errors.push({ index: it.index, error: err?.message || String(err) });
            }
          }
        }
      } finally {
        const w = await endDrawSession(sess);
        if (w) warnings.push(w);
      }
      return { count, errors, ids, switchedResolutions: sess.switched.slice(), warnings };
    }
  }

  async function restoreAiDrawings(p) {
    const specs = Array.isArray(p?.specs) ? p.specs : [];
    if (!specs.length) return { restoredCount: 0, errors: [] };

    if (p?.replaceExisting !== false) {
      try { await clearAiDrawings(); } catch (_) {}
    }

    const { count: restoredCount, errors, warnings } = await replaySpecsByResolution(specs, {});
    return warnings && warnings.length ? { restoredCount, errors, warnings } : { restoredCount, errors };
  }

  /**
   * 將目前本擴充功能畫出的暫存圖形轉換為「可編輯、可存檔」的正式 TradingView 物件並同步儲存至 TV 雲端版面
   */
  function saveAiDrawingsToTvCloud() {
    // 整個流程持有繪圖鎖：期間不會有其他繪圖指令新增／清除追蹤中的暫存圖形
    return withRefineLock(saveAiDrawingsToTvCloudLocked);
  }

  async function saveAiDrawingsToTvCloudLocked() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const curSym = currentSymbolKey();
    pruneGhostAiDrawings();
    const matched = trackedAiDrawings.filter((d) => sameTicker(d.symbol, curSym));
    if (matched.length === 0) {
      return {
        savedCount: 0,
        cloudSaved: false,
        error: '目前圖表上沒有尚未儲存的 AI 繪圖。',
      };
    }

    const specsCopy = matched.map((d) => JSON.parse(JSON.stringify(d.spec)));

    // 1. 先重畫正式物件；暫存物件此時仍在圖上（只有重畫成功者才會在步驟 2b 移除，失敗者保留為暫存）
    // 2. 以可編輯、可存檔、顯示於物件樹的正式物件重新繪製（_skipTrack: true 表示此後歸屬於使用者的 TV 雲端繪圖）
    const cloudFlags = {
      _skipTrack: true,
      lock: false,
      disableSelection: false,
      disableSave: false,
      disableUndo: false,
      showInObjectsTree: true,
    };

    // 依各繪圖原本的時框重畫（在小時框按存檔時，會暫時切到大時框重畫再切回來）
    const replay = await replaySpecsByResolutionLocked(specsCopy, cloudFlags);
    const savedCount = replay.count;
    const errors = replay.errors.map((e) => ({
      index: e.index,
      shape: specsCopy[e.index]?.payload?.shape || specsCopy[e.index]?.action || '',
      error: e.error,
    }));

    // 2b. 只移除「已成功重畫」的暫存物件並停止追蹤；失敗者留在圖上且仍追蹤，可再按一次存檔
    const succeeded = new Set(matched.filter((_, i) => replay.ids[i]));
    for (const entry of succeeded) {
      for (const id of entry.entityIds) {
        try {
          const props = chart.getShapeById(id)?.getProperties?.();
          if (props?.lock?.setValue) props.lock.setValue(false);
        } catch (_) {}
        try { chart.removeEntity(id); } catch (_) {}
      }
    }
    const kept = trackedAiDrawings.filter((d) => !succeeded.has(d));
    trackedAiDrawings.length = 0;
    for (const d of kept) trackedAiDrawings.push(d);

    // 3. 嘗試呼叫 TradingViewApi.saveChartToServer() 立刻寫入雲端版面
    let cloudSaved = false;
    const api = window.TradingViewApi;
    if (savedCount > 0 && api && typeof api.saveChartToServer === 'function') {
      cloudSaved = await new Promise((resolve) => {
        let done = false;
        const timer = setTimeout(() => {
          if (!done) { done = true; resolve(false); }
        }, 6000);
        try {
          api.saveChartToServer(
            () => {
              if (!done) { done = true; clearTimeout(timer); resolve(true); }
            },
            () => {
              if (!done) { done = true; clearTimeout(timer); resolve(false); }
            }
          );
        } catch (_) {
          if (!done) { done = true; clearTimeout(timer); resolve(false); }
        }
      });
    }

    const failedCount = errors.length;
    return {
      savedCount,
      failedCount,
      cloudSaved,
      errors,
      note: (cloudSaved
        ? `已將 ${savedCount} 個 AI 繪圖轉為正式物件並儲存至 TradingView 雲端版面！`
        : `已將 ${savedCount} 個 AI 繪圖轉為可拖曳編輯的正式物件，請按 Ctrl+S 同步至 TradingView 雲端版面。`)
        + (failedCount ? ` ${failedCount} 個圖形未能存入雲端（仍保留為暫存）。` : ''),
    };
  }

  function listDrawings() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const shapes = chart.getAllShapes() || [];
    return { drawings: shapes.map((s) => ({ id: toEntityId(s.id), name: s.name })) };
  }

  function removeDrawing(p) {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const id = p?.id || p?.drawing_id;
    if (!id) throw new Error('請提供繪圖 ID。');
    chart.removeEntity(id);
    // 同步從追蹤清單移除
    for (let i = trackedAiDrawings.length - 1; i >= 0; i--) {
      trackedAiDrawings[i].entityIds = trackedAiDrawings[i].entityIds.filter((eid) => eid !== String(id));
      if (trackedAiDrawings[i].entityIds.length === 0) trackedAiDrawings.splice(i, 1);
    }
    return { removed: id };
  }

  async function removeAllDrawings() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const readShapes = () => {
      try { return chart.getAllShapes() || []; } catch (_) { return []; }
    };
    const before = readShapes();
    for (const item of before) {
      try {
        const sh = chart.getShapeById(toEntityId(item.id ?? item));
        const props = sh?.getProperties?.();
        if (props?.lock?.setValue) props.lock.setValue(false);
      } catch (_) {}
    }
    try { chart.removeAllShapes(); } catch (_) {}
    await sleep(120);
    let after = readShapes();
    if (after.length > 0) {
      for (const item of after) {
        try { chart.removeEntity(toEntityId(item.id ?? item)); } catch (_) {}
      }
      await sleep(120);
      after = readShapes();
    }
    return {
      removedAll: after.length === 0,
      removedCount: Math.max(0, before.length - after.length),
      remaining: after.length,
    };
  }

  async function clearChart() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    try { chart.removeAllStudies(); } catch (_) {}
    const drawRes = await removeAllDrawings();
    return {
      clearedStudies: true,
      clearedDrawings: drawRes.removedAll,
      drawingsRemaining: drawRes.remaining,
    };
  }

  /** max_edge：長邊超過時等比縮小（只縮不放大）；沒給就原尺寸 */
  async function takeScreenshot(p = {}) {
    const api = tvApi();
    if (typeof api.takeClientScreenshot === 'function') {
      const canvas = await api.takeClientScreenshot({ legendMode: 'compact' });
      if (canvas) {
        const maxEdge = Number(p.max_edge);
        let out = canvas;
        const edge = Math.max(canvas.width, canvas.height);
        if (maxEdge > 0 && edge > maxEdge) {
          out = document.createElement('canvas');
          out.width = Math.max(1, Math.round((canvas.width * maxEdge) / edge));
          out.height = Math.max(1, Math.round((canvas.height * maxEdge) / edge));
          out.getContext('2d').drawImage(canvas, 0, 0, out.width, out.height);
        }
        return { image: out.toDataURL('image/jpeg', 0.86), width: out.width, height: out.height };
      }
    }
    throw new Error('Client screenshot unavailable');
  }

  // ── 4. 唯讀策略回測報告讀取（純本地記憶體讀取，零伺服器流量）──────────────────
  function getStrategySource() {
    try {
      const model = getChartWidget()?.model()?.model?.();
      return model?.activeStrategySource?.()?.value?.() || null;
    } catch (_) {
      return null;
    }
  }

  async function getStrategyReport() {
    const api = window.TradingViewApi;
    if (api && typeof api.backtestingStrategyApi === 'function') {
      try {
        const bt = await api.backtestingStrategyApi();
        const rep = bt.activeStrategyReportData?.value?.();
        const act = bt.activeStrategy?.value?.();
        if (rep) {
          return {
            strategy: act?.shortDescription || 'Active Strategy',
            performance: rep.performance || {},
            currency: rep.currency,
            tradeCount: Array.isArray(rep.trades) ? rep.trades.length : 0,
          };
        }
      } catch (_) {}
    }

    const src = getStrategySource();
    if (!src || typeof src.reportData !== 'function') {
      return { error: '目前圖表上沒有掛載策略或回測報告尚未產生。' };
    }
    const rep = src.reportData();
    if (!rep) return { error: '回測數據載入中或無可用報告。' };
    return {
      strategy: src.metaInfo?.()?.shortDescription || 'Active Strategy',
      performance: rep.performance || {},
      currency: rep.currency,
      tradeCount: Array.isArray(rep.trades) ? rep.trades.length : 0,
    };
  }

  async function getStrategyInputs() {
    const src = getStrategySource();
    if (!src) return { error: '目前圖表上沒有作用中的策略。' };
    const defs = src.metaInfo?.()?.inputs || [];
    const vals = src.inputs?.() || {};
    const inputs = {};
    for (const d of defs) {
      if (d.groupId || d.isHidden || d.id === 'first_visible_bar_time' || d.id === 'last_visible_bar_time') {
        continue;
      }
      const raw = vals[d.id];
      const val = raw !== null && typeof raw === 'object' && 'v' in raw ? raw.v : raw;
      inputs[d.internalID || d.id] = {
        id: d.id,
        name: d.name,
        type: d.type,
        value: val,
        defval: d.defval,
        min: d.min,
        max: d.max,
      };
    }
    return {
      strategy: src.metaInfo?.()?.shortDescription || 'Active Strategy',
      inputs,
    };
  }

  // ── 4b. 指標歷史數值、參數讀寫、策略交易紀錄 ─────────────────────────────
  const STUDY_HISTORY_MAX_CHARS = 6000;
  const STUDY_LOAD_WAIT_MS = 5000; // 讀歷史時等指標載入的上限
  const STUDY_READY_WAIT_MS = 15000; // 改參數後等重算的上限
  const STUDY_SETTLE_MS = 4000; // 沒看到載入中、數值也沒變時，至少等這麼久才視為完成
  const STUDY_LOADING_MSG = '指標仍在載入中或尚無資料（TradingView 可能暫時停滯），請稍後再試。';
  // 腳本原始碼／內部識別用的參數，不列出也不可改
  const CODE_INPUT_IDS = new Set(['text', 'pineId', 'pineVersion', 'pineFeatures', 'first_visible_bar_time', 'last_visible_bar_time']);
  // 只有顏色或圖形記號、不是數值的 plot
  const NON_VALUE_PLOT_RE = /colorer|^shapes$|^chars$|^arrows$|^alertcondition$|offset/i;

  function requireChart() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    return chart;
  }

  function findStudy(chart, studyId) {
    const list = chart.getAllStudies() || [];
    const given = studyId !== undefined && studyId !== null && studyId !== '';
    const hit = given ? list.find((s) => String(s.id) === String(studyId)) : null;
    if (!hit) {
      const names = list.map((s) => `${s.id}（${s.name}）`).join('、') || '（圖表上沒有指標）';
      throw new Error(`${given ? `找不到指標 id "${studyId}"` : '必須指定 study_id'}。圖表上的指標：${names}`);
    }
    return hit;
  }

  function studyLoading(sb) {
    for (const target of [sb?._study, sb]) {
      try {
        if (typeof target?.isLoading === 'function') return !!target.isLoading();
      } catch (_) {}
    }
    return null;
  }

  function studyLastIndex(sb) {
    try {
      return sb?._study?.data?.()?.lastIndex?.() ?? null;
    } catch (_) {
      return null;
    }
  }

  function studyInputValues(sb) {
    return new Map((sb.getInputValues?.() || []).map((v) => [v.id, v.value]));
  }

  function isUserInput(d) {
    return !!d && !!d.id && !d.isHidden && !d.groupId && !CODE_INPUT_IDS.has(d.id);
  }

  function readStudyInputs(sb, meta) {
    const values = studyInputValues(sb);
    return (meta?.inputs || []).filter(isUserInput).map((d) =>
      pruneUndefined({
        id: d.id,
        name: d.name,
        type: d.type,
        value: values.get(d.id),
        defval: d.defval,
        min: d.min,
        max: d.max,
        step: d.step,
        options: d.options,
      })
    );
  }

  async function getStudyHistory(p) {
    const chart = requireChart();
    const count = Math.min(Math.max(Math.trunc(Number(p.count)) || 100, 1), 500);
    const wanted = [].concat(p.plots || []).map(String);
    // max_chars 只給擴充功能內部呼叫用；AI 的工具呼叫會先被 tools.js 濾掉
    const maxChars = Number(p.max_chars) > 0 ? Number(p.max_chars) : STUDY_HISTORY_MAX_CHARS;
    const given = p.study_id !== undefined && p.study_id !== null && p.study_id !== '';
    const list = given ? [findStudy(chart, p.study_id)] : chart.getAllStudies() || [];
    const entries = list.map((s) => {
      let sb = null;
      try { sb = chart.getStudyById(s.id); } catch (_) {}
      return { s, sb };
    });

    const t0 = Date.now();
    const pending = () => entries.some((e) => e.sb && studyLastIndex(e.sb) == null && studyLoading(e.sb) !== false);
    while (pending() && Date.now() - t0 < STUDY_LOAD_WAIT_MS) await sleep(200);

    const titles = [];
    let matched = 0;
    const studies = entries.map(({ s, sb }) => {
      const out = { id: String(s.id), name: s.name, inputs: [], plots: [], rows: [], truncated: false };
      try {
        const meta = sb._study.metaInfo();
        out.inputs = readStudyInputs(sb, meta).map(({ id, name, value }) => ({
          id,
          name,
          value: typeof value === 'string' && value.length > 60 ? `${value.slice(0, 60)}…` : value,
        }));
        const cols = [];
        (meta.plots || []).forEach((plot, k) => {
          if (NON_VALUE_PLOT_RE.test(String(plot.type || ''))) return;
          const title = meta.styles?.[plot.id]?.title || plot.id;
          titles.push(title);
          if (wanted.length && !wanted.includes(plot.id) && !wanted.includes(title)) return;
          let offset = 0;
          try { offset = Number(sb._study.offset?.(plot.id)) || 0; } catch (_) {}
          cols.push({ id: plot.id, title, offset, at: k + 1 }); // valueAt = [時間, plot0, plot1, ...]
        });
        matched += cols.length;
        // 數值留在計算當下的 K 棒（回測才不會偷看未來），位移另外標示
        out.plots = cols.map(({ id, title, offset }) => (offset ? { id, title, offset } : { id, title }));
        const last = studyLastIndex(sb);
        if (last == null) {
          out.error = STUDY_LOADING_MSG;
        } else if (cols.length) {
          const data = sb._study.data();
          for (let i = Math.max(data.firstIndex?.() ?? 0, last - count + 1); i <= last; i++) {
            const v = data.valueAt(i);
            if (!Array.isArray(v) || !Number.isFinite(v[0])) continue;
            out.rows.push([
              normUnixSec(v[0]),
              ...cols.map((c) => (Number.isFinite(v[c.at]) ? Number(v[c.at].toPrecision(8)) : null)),
            ]);
          }
        }
      } catch (err) {
        out.error = `讀取失敗：${err?.message || err}`;
      }
      return out;
    });

    if (studies.length && studies.every((x) => x.error)) {
      throw new Error(studies.map((x) => `${x.id}（${x.name}）：${x.error}`).join('；'));
    }
    if (wanted.length && studies.length && !matched) {
      throw new Error(`找不到指定的 plots。可用的名稱：${titles.join('、') || '（無）'}`);
    }

    // 超過字數上限：每個指標保留最新的 n 筆（從最舊的開始丟）
    const build = (n) => ({
      studies: studies.map((x) => (x.rows.length > n ? { ...x, rows: x.rows.slice(x.rows.length - n), truncated: true } : x)),
      truncated: studies.some((x) => x.rows.length > n),
    });
    const maxRows = studies.reduce((m, x) => Math.max(m, x.rows.length), 0);
    const fit = () => {
      let lo = -1;
      let hi = maxRows;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (JSON.stringify(build(mid)).length <= maxChars) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };
    let n = fit();
    if (n < Math.min(1, maxRows) || n < 0) {
      for (const x of studies) {
        x.inputs = [];
        x.inputs_omitted = true;
      }
      n = fit();
      if (n < 0) throw new Error('指標太多，結果超過字數上限；請指定 study_id 或 plots。');
    }
    return build(n);
  }

  function getStudyInputs(p) {
    const chart = requireChart();
    const s = findStudy(chart, p.study_id);
    const sb = chart.getStudyById(s.id);
    return { study_id: String(s.id), name: s.name, inputs: readStudyInputs(sb, sb._study.metaInfo()) };
  }

  /** 檢查型別與選項，數值夾在 min/max 內；不合格就丟出原因 */
  function checkInputValue(d, value) {
    const isNumber = ['integer', 'float', 'price', 'time'].includes(d.type);
    if (isNumber) {
      const integer = d.type === 'integer' || d.type === 'time';
      if (integer ? !Number.isInteger(value) : !Number.isFinite(value)) throw new Error(`需要${integer ? '整數' : '數字'}`);
    } else if (d.type === 'bool') {
      if (typeof value !== 'boolean') throw new Error('需要 true 或 false');
    } else if (['text', 'source', 'resolution', 'session', 'symbol', 'color'].includes(d.type)) {
      if (typeof value !== 'string') throw new Error('需要字串');
      if (d.type === 'text' && !d.options?.length) throw new Error('自由文字參數不可修改');
      if (d.type === 'source' && !d.options?.length) throw new Error('讀不到可用的資料來源清單，不可修改');
      if (d.type === 'resolution' && !/^(\d+[SDWMT]?|[DWM]?)$/.test(value)) throw new Error('時框格式錯誤，例如 60、240、1D');
    } else {
      throw new Error(`不支援修改型別 ${d.type}`);
    }
    if (Array.isArray(d.options) && d.options.length && !d.options.includes(value)) {
      throw new Error(`只能是 ${d.options.join(' / ')}`);
    }
    if (!isNumber) return value;
    let out = value;
    if (Number.isFinite(d.min) && out < d.min) out = d.min;
    if (Number.isFinite(d.max) && out > d.max) out = d.max;
    return out;
  }

  /** 取樣已收盤的資料列（不含最後一根，避免即時跳動被當成重算） */
  function studySample(sb) {
    const last = studyLastIndex(sb);
    if (last == null) return null;
    const data = sb._study.data();
    const first = data.firstIndex?.() ?? 0;
    const picks = new Set();
    for (let i = last - 1; i >= Math.max(first, last - 100); i--) picks.add(i);
    const step = Math.max(1, Math.floor((last - first) / 100));
    for (let i = first; i < last; i += step) picks.add(i);
    return [...picks].map((i) => [i, data.valueAt(i)]).filter(([, v]) => Array.isArray(v)).map(([i, v]) => [i, v[0], v.slice(1).join()]);
  }

  function sampleChanged(sb, before) {
    if (!before) return true; // 改之前沒有資料，現在有了
    const data = sb._study.data();
    return before.some(([i, time, values]) => {
      const v = data.valueAt(i);
      return Array.isArray(v) && v[0] === time && v.slice(1).join() !== values;
    });
  }

  async function waitStudyReady(sb, before, wantedValues, t0, wasLoading) {
    let sawLoading = false;
    let idleSeen = !wasLoading; // 改參數前就在載入：那次載入結束不算這次重算完成
    let changedSince = null;
    for (;;) {
      const elapsed = Date.now() - t0;
      const loading = studyLoading(sb);
      if (!loading) idleSeen = true;
      else if (idleSeen) sawLoading = true;
      try {
        const values = studyInputValues(sb);
        if (wantedValues.every(({ id, value }) => values.get(id) === value) && studyLastIndex(sb) != null) {
          if (sampleChanged(sb, before)) {
            if (changedSince === null) changedSince = Date.now();
            if (loading !== true || Date.now() - changedSince >= 1000) return true;
          } else {
            changedSince = null;
          }
          if (loading === false && (sawLoading || elapsed >= STUDY_SETTLE_MS)) return true;
        }
      } catch (_) {}
      if (elapsed >= STUDY_READY_WAIT_MS) return false;
      await sleep(100);
    }
  }

  async function setStudyInputs(p) {
    const chart = requireChart();
    const s = findStudy(chart, p.study_id);
    const values = p.values;
    if (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length) {
      throw new Error('values 必須是 {參數id: 新值} 物件。');
    }
    const sb = chart.getStudyById(s.id);
    const defs = sb._study.metaInfo()?.inputs || [];
    const current = studyInputValues(sb);
    const next = {};
    const previous = {};
    const clamped = [];
    const errors = [];
    for (const [id, requested] of Object.entries(values)) {
      const d = defs.find((x) => x.id === id);
      if (!d) errors.push(`${id}：沒有這個參數`);
      else if (!isUserInput(d)) errors.push(`${id}：隱藏或程式碼參數，不可修改`);
      else if (!current.has(id)) errors.push(`${id}：讀不到目前的值`);
      else {
        try {
          next[id] = checkInputValue(d, requested);
          previous[id] = current.get(id);
          if (next[id] !== requested) clamped.push(pruneUndefined({ id, requested, applied: next[id], min: d.min, max: d.max }));
        } catch (err) {
          errors.push(`${id}：${err.message}`);
        }
      }
    }
    if (errors.length) {
      const ids = defs.filter(isUserInput).map((d) => d.id).join('、');
      throw new Error(`參數未修改。${errors.join('；')}。可修改的參數 id：${ids || '（無）'}`);
    }

    const changes = Object.keys(next).filter((id) => next[id] !== previous[id]).map((id) => ({ id, value: next[id] }));
    const via = typeof sb.setInputValues === 'function' ? 'api' : 'none';
    const done = (applied, ready, ms, changed) => pruneUndefined({ applied, previous, ready, changed, ms, via, clamped: clamped.length ? clamped : undefined });
    if (!changes.length) return done(next, studyLastIndex(sb) != null, 0);
    if (via === 'none') return done({}, false, 0);

    const before = studySample(sb);
    const t0 = Date.now();
    const wasLoading = studyLoading(sb) === true;
    try {
      sb.setInputValues(changes);
      const ready = await waitStudyReady(sb, before, changes, t0, wasLoading);
      const now = studyInputValues(sb);
      const changed = studyLastIndex(sb) != null && sampleChanged(sb, before);
      return done(Object.fromEntries(Object.keys(next).map((id) => [id, now.get(id)])), ready, Date.now() - t0, changed);
    } catch (err) {
      // 改到一半失敗：盡量改回原值，並一律告知原值
      const same = () => {
        try {
          const now = studyInputValues(sb);
          return changes.every(({ id }) => now.get(id) === previous[id]);
        } catch (_) {
          return false;
        }
      };
      if (!same()) {
        try { sb.setInputValues(changes.map(({ id }) => ({ id, value: previous[id] }))); } catch (_) {}
      }
      throw new Error(`修改參數失敗：${err?.message || err}。${same() ? '參數仍是原值' : '參數可能已被改動，請還原'}，原值 previous=${JSON.stringify(previous)}`);
    }
  }

  function withTimeout(promise, ms) {
    return Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
    ]);
  }

  async function readStrategyReportData() {
    const api = window.TradingViewApi;
    if (api && typeof api.backtestingStrategyApi === 'function') {
      try {
        const bt = await withTimeout(api.backtestingStrategyApi(), 5000);
        const rep = bt.activeStrategyReportData?.value?.();
        if (rep) return { rep, name: bt.activeStrategy?.value?.()?.shortDescription };
      } catch (_) {}
    }
    const src = getStrategySource();
    const rep = src?.reportData?.();
    return rep ? { rep, name: src.metaInfo?.()?.shortDescription } : null;
  }

  // 成交紀錄的欄位名稱未在實機確認過：逐一嘗試，找不到進出場欄位就回報 shape:'unknown'
  function normalizeTrade(t) {
    const num = (...xs) => xs.find((x) => typeof x === 'number' && Number.isFinite(x)) ?? null;
    const entry = t?.e || t?.entry;
    const exit = t?.x || t?.exit;
    const kind = String(entry?.tp || entry?.type || t?.side || t?.direction || '').toLowerCase();
    const entryTime = num(entry?.tm, entry?.time, t?.entryTime);
    const exitTime = num(exit?.tm, exit?.time, t?.exitTime);
    return {
      side: /^(le$|long|buy)/.test(kind) ? 'long' : /^(se$|short|sell)/.test(kind) ? 'short' : null,
      entry_time: entryTime === null ? null : normUnixSec(entryTime),
      entry_price: num(entry?.p, entry?.price, t?.entryPrice),
      exit_time: exitTime === null ? null : normUnixSec(exitTime),
      exit_price: num(exit?.p, exit?.price, t?.exitPrice),
      qty: num(t?.q, t?.qty, t?.quantity),
      profit: num(t?.tp?.v, t?.profit?.value, t?.profit),
      profit_pct: num(t?.tp?.p, t?.profitPercent),
    };
  }

  function keyNames(obj) {
    return Object.entries(obj || {}).flatMap(([k, v]) =>
      v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).map((sub) => `${k}.${sub}`) : [k]
    );
  }

  async function getStrategyTrades(p) {
    const count = Math.min(Math.max(Math.trunc(Number(p.count)) || 200, 1), 5000);
    const found = await readStrategyReportData();
    if (!found) throw new Error('目前圖表上沒有掛載策略，或回測報告尚未產生。');
    const { rep, name } = found;
    const base = { strategy: name || 'Active Strategy', currency: rep.currency };
    if (!Array.isArray(rep.trades)) return { ...base, shape: 'unknown', total: null, report_keys: Object.keys(rep), trades: [] };
    const total = rep.trades.length;
    const all = rep.trades.map(normalizeTrade); // 用全部交易判斷格式：最新幾筆可能都還沒出場
    const trades = all.slice(-count);
    const hasEntry = all.every((t) => t.entry_time !== null && t.entry_price !== null);
    const hasExit = all.some((t) => t.exit_time !== null && t.exit_price !== null);
    if (total && hasEntry && !hasExit) {
      return { ...base, shape: 'open_only', total, count: trades.length, truncated: total > trades.length, trade_keys: keyNames(rep.trades[total - 1]), trades };
    }
    if (total && !hasEntry) {
      return { ...base, shape: 'unknown', total, trade_keys: keyNames(rep.trades[total - 1]), trades: [] };
    }
    return { ...base, shape: 'known', total, count: trades.length, truncated: total > trades.length, trades };
  }

  // ── 5. 註冊所有 Bridge Handlers 並監聽 Nonce 驗證訊息 ─────────────────────────
  const HANDLERS = {
    ping: () => ({ ready: !!monacoApi, editorFound: !!pineEditor() }),
    get_symbol_interval: () => getSymbolInterval(),
    get_all_charts: () => getAllCharts(),
    set_active_chart: (p) => setActiveChartPane(p),
    get_ohlcv_bars: (p) => getOhlcvBars(p),
    get_visible_range: () => getVisibleRange(),
    get_studies: () => getStudies(),
    get_all_study_values: () => getAllStudyValues(),
    add_study: (p) => addStudy(p),
    remove_study: (p) => removeStudy(p),
    remove_all_studies: () => removeAllStudies(),
    change_symbol: (p) => changeSymbol(p),
    set_resolution: (p) => setResolution(p),
    create_shape: (p) => createShape(p),
    create_multipoint_shape: (p) => createMultipointShape(p),
    draw_hline: (p) => drawHline(p),
    draw_fib: (p) => drawFib(p),
    draw_position: (p) => drawPosition(p),
    draw_batch: (p) => drawBatch(p),
    list_drawings: () => listDrawings(),
    get_ai_drawings: () => getAiDrawings(),
    clear_ai_drawings: () => clearAiDrawings(),
    restore_ai_drawings: (p) => restoreAiDrawings(p),
    save_ai_drawings_to_tv_cloud: () => saveAiDrawingsToTvCloud(),
    remove_drawing: (p) => removeDrawing(p),
    remove_all_drawings: async () => {
      const r = await removeAllDrawings();
      trackedAiDrawings.length = 0;
      return r;
    },
    clear_chart: () => clearChart(),
    take_screenshot: (p) => takeScreenshot(p),
    get_study_history: (p) => getStudyHistory(p),
    get_study_inputs: (p) => getStudyInputs(p),
    set_study_inputs: (p) => setStudyInputs(p),
    get_strategy_trades: (p) => getStrategyTrades(p),
    get_strategy_report: () => getStrategyReport(),
    get_strategy_inputs: () => getStrategyInputs(),
    // Pine 編輯器操作
    getEditorValue: () => (pineEditor() ? pineEditor().getValue() : null),
    replaceAll: (p) => {
      const ed = pineEditor();
      if (!ed) return false;
      backupPush();
      return writeIntoEditor(ed, p.fullCode || '', true);
    },
    applyEdits: (p) => {
      backupPush();
      return applyEdits(p.edits || []);
    },
    getMarkers: () => getMarkers(),
    pine_read_script: (p) => pineReadScript(p),
    pine_set_script: (p) => pineSetScript(p),
    load_pine: (p) => loadPineAsNewScript(p),
    pine_edit_script: (p) => pineEditScript(p),
    pine_get_errors: () => pineGetErrors(),
    pine_check: (p) => pineCheck(p),
    pine_restore_backup: () => pineRestoreBackup(),
    pine_add_to_chart: () => pineAddToChart(),
    pine_save: (p) => pineSave(p),
  };

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== 'chartpilot-content') return;
    if (BRIDGE_NONCE && data.nonce !== BRIDGE_NONCE) return;

    const { id, action, payload } = data;
    let result = null;
    let error = null;

    try {
      const fn = HANDLERS[action];
      if (!fn) {
        error = `未知的橋接指令：${action}`;
      } else {
        const out = await fn(payload || {});
        if (out && out[BRIDGE_ERR_TAG]) {
          result = out.result;
          error = out.error || null;
        } else {
          result = out;
        }
      }
    } catch (err) {
      error = err?.message || String(err);
    }

    try {
      result = result === undefined ? null : JSON.parse(JSON.stringify(result));
    } catch (serErr) {
      result = null;
      if (!error) error = `回傳資料序列化失敗：${serErr?.message || String(serErr)}`;
    }

    window.postMessage(
      {
        source: 'chartpilot-page',
        nonce: BRIDGE_NONCE,
        id,
        result,
        error,
      },
      '*'
    );
  });

  function notifyReady() {
    window.postMessage(
      {
        source: 'chartpilot-page',
        nonce: BRIDGE_NONCE,
        action: 'ready',
        result: true,
      },
      '*'
    );
  }

  captureWebpackRequire()
    .then((req) => {
      monacoApi = findMonacoInCache(req);
      if (monacoApi) {
        notifyReady();
        return;
      }
      // 若 Pine 編輯器尚未展開導致 Monaco 延遲載入，監聽 chunk push 即時捕獲
      const chunks = window.webpackChunktradingview;
      if (chunks && typeof chunks.push === 'function') {
        const origPush = chunks.push.bind(chunks);
        chunks.push = function (chunk) {
          const ret = origPush(chunk);
          if (!monacoApi) {
            monacoApi = findMonacoInCache(req);
            if (monacoApi) {
              chunks.push = origPush;
              notifyReady();
            }
          }
          return ret;
        };
      }
      notifyReady();
    })
    .catch(() => {
      // 即使 Monaco 尚未取得，TradingViewApi 圖表繪圖與 K 線工具仍可正常運作
      notifyReady();
    });
})();
