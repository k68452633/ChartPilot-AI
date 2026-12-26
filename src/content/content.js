/**
 * ChartPilot AI — TradingView Content Script (Isolated World)
 * 負責：
 *  1. 產生安全隨機 Nonce 並注入 page-bridge.js 至 MAIN World。
 *  2. 橋接擴充功能側邊欄與 TradingView 內部圖表／編輯器引擎。
 *  3. 注入右側工具列快捷按鈕、Pine 編輯器「AI 修改」對話框、以及紅字錯誤彈窗「AI 一鍵修復」按鈕（全繁體中文，支援亮/暗主題）。
 */

;(function () {
  'use strict';

  const BRIDGE_NONCE = crypto.randomUUID();
  const pendingCalls = new Map();
  let callSeq = 0;
  let bridgeReady = false;
  let sidePanelOpen = false;
  let currentTheme = 'light';
  const LOGO_URL = chrome.runtime.getURL('icons/logo.png');

  // ── 1. 注入樣式（支援亮色／暗色主題，TradingView 藍綠專業配色）────────────────
  const styleEl = document.createElement('style');
  styleEl.textContent = `
    #cp-sidebar-btn {
      display: flex !important; align-items: center !important; justify-content: center !important;
      width: 30px !important; height: 30px !important; margin: 4px auto !important; padding: 0 !important;
      border: none !important; border-radius: 6px !important; background: transparent !important;
      cursor: pointer !important; position: relative !important; flex-shrink: 0 !important;
      transition: background 0.15s, box-shadow 0.15s !important;
    }
    #cp-sidebar-btn:hover { background: rgba(41, 98, 255, 0.12) !important; }
    #cp-sidebar-btn.active {
      background: rgba(41, 98, 255, 0.18) !important;
      box-shadow: inset 0 0 0 1px rgba(41, 98, 255, 0.45) !important;
    }
    #cp-sidebar-btn img {
      width: 22px; height: 22px; border-radius: 5px; display: block; object-fit: cover; pointer-events: none;
    }

    /* Pine 編輯器標題列「AI 修改」按鈕 */
    #cp-pine-ai-btn {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 4px 10px; border-radius: 5px; cursor: pointer;
      background: rgba(41, 98, 255, 0.12); border: 1px solid rgba(41, 98, 255, 0.35);
      color: #2962ff; font-size: 12px; font-weight: 600;
      font-family: -apple-system, BlinkMacSystemFont, "Noto Sans TC", "PingFang TC", sans-serif;
      transition: background 0.15s, border-color 0.15s; white-space: nowrap; margin-left: 8px; line-height: 1;
    }
    #cp-pine-ai-btn:hover { background: rgba(41, 98, 255, 0.2); border-color: rgba(41, 98, 255, 0.55); }
    #cp-pine-ai-btn img { width: 14px; height: 14px; border-radius: 3px; display: block; }

    /* 行內 AI 修改浮動對話框（跟隨亮／暗主題） */
    #cp-inline-edit-dialog {
      --cp-dlg-bg: #1e222d;
      --cp-dlg-surface: #131722;
      --cp-dlg-border: #2a2e39;
      --cp-dlg-text: #e2e8f0;
      --cp-dlg-muted: #868993;
      position: fixed; z-index: 999999; width: 390px;
      background: var(--cp-dlg-bg); color: var(--cp-dlg-text);
      border: 1px solid var(--cp-dlg-border); border-radius: 10px;
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.42);
      font-family: -apple-system, BlinkMacSystemFont, "Noto Sans TC", "PingFang TC", sans-serif;
      overflow: hidden;
    }
    #cp-inline-edit-dialog[data-theme="light"] {
      --cp-dlg-bg: #ffffff;
      --cp-dlg-surface: #f8fafc;
      --cp-dlg-border: #e2e8f0;
      --cp-dlg-text: #131722;
      --cp-dlg-muted: #64748b;
      box-shadow: 0 12px 32px rgba(15, 23, 42, 0.16);
    }
    .cp-ied-header {
      display: flex; align-items: center; gap: 8px; padding: 10px 12px;
      border-bottom: 1px solid var(--cp-dlg-border); font-size: 12.5px; font-weight: 700;
    }
    .cp-ied-header img { width: 16px; height: 16px; border-radius: 4px; }
    .cp-ied-header span { flex: 1; }
    .cp-ied-close {
      background: none; border: none; cursor: pointer; color: var(--cp-dlg-muted);
      font-size: 17px; line-height: 1; padding: 2px 5px; border-radius: 4px;
    }
    .cp-ied-close:hover { color: var(--cp-dlg-text); background: rgba(127,127,127,0.12); }
    .cp-ied-body { padding: 12px; display: flex; flex-direction: column; gap: 8px; }
    .cp-ied-textarea {
      width: 100%; min-height: 74px; max-height: 150px; resize: vertical;
      background: var(--cp-dlg-surface); color: var(--cp-dlg-text);
      border: 1px solid var(--cp-dlg-border); border-radius: 7px; padding: 8px 10px;
      font-size: 12.5px; line-height: 1.5; outline: none; box-sizing: border-box; font-family: inherit;
    }
    .cp-ied-textarea:focus { border-color: #2962ff; }
    .cp-ied-submit {
      width: 100%; padding: 7px 12px; border-radius: 6px; border: none;
      background: #2962ff; color: #ffffff; font-size: 12.5px; font-weight: 600;
      cursor: pointer; transition: background 0.15s; font-family: inherit;
    }
    .cp-ied-submit:hover:not(:disabled) { background: #1e53e5; }
    .cp-ied-submit:disabled { opacity: 0.5; cursor: wait; }
    .cp-ied-status {
      font-size: 12px; color: var(--cp-dlg-muted); padding: 0 12px 8px; line-height: 1.5;
    }
    .cp-ied-diff {
      margin: 0 12px 10px; border-radius: 6px; overflow: auto; max-height: 160px;
      border: 1px solid var(--cp-dlg-border); background: var(--cp-dlg-surface);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px;
    }
    .cp-diff-line { display: block; padding: 2px 8px; white-space: pre; line-height: 1.45; }
    .cp-diff-line.removed { background: rgba(242, 54, 69, 0.15); color: #f23645; }
    .cp-diff-line.added { background: rgba(8, 153, 129, 0.15); color: #089981; }
    .cp-ied-actions { display: flex; gap: 8px; padding: 0 12px 12px; }
    .cp-ied-accept {
      flex: 1; padding: 6px 12px; border-radius: 6px; border: none;
      background: #089981; color: #ffffff; font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .cp-ied-accept:hover { background: #067f6b; }
    .cp-ied-discard {
      padding: 6px 14px; border-radius: 6px; border: 1px solid var(--cp-dlg-border);
      background: transparent; color: var(--cp-dlg-muted); font-size: 12px; cursor: pointer;
    }
    .cp-ied-discard:hover { color: var(--cp-dlg-text); }

    /* Monaco 紅字編譯錯誤彈窗內的「AI 一鍵修復」按鈕列 */
    .cp-fix-wrap {
      display: block; padding: 5px 8px 7px; position: relative; z-index: 100; pointer-events: all;
      font-family: -apple-system, BlinkMacSystemFont, "Noto Sans TC", "PingFang TC", sans-serif;
    }
    .cp-fix-row { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .cp-pine-fix-btn {
      display: inline-flex; align-items: center; gap: 5px; padding: 3px 11px; border-radius: 5px;
      background: #2962ff; color: #ffffff; border: none; font-size: 12px; font-weight: 600;
      cursor: pointer; transition: background 0.15s; white-space: nowrap;
    }
    .cp-pine-fix-btn:hover:not(:disabled) { background: #1e53e5; }
    .cp-pine-fix-btn:disabled { opacity: 0.6; cursor: wait; }
    .cp-pine-fix-btn img { width: 13px; height: 13px; border-radius: 3px; }
    .cp-fix-secondary {
      padding: 0; border: none; background: none; font-size: 11.5px;
      color: #868993; text-decoration: underline; cursor: pointer;
    }
    .cp-fix-secondary:hover { color: #2962ff; }
    .cp-fix-apply-btn {
      display: inline-flex; align-items: center; gap: 4px; padding: 3px 11px; border-radius: 5px;
      background: #089981; color: #ffffff; border: none; font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .cp-fix-cancel-btn {
      padding: 3px 10px; border-radius: 5px; background: transparent;
      border: 1px solid rgba(127,127,127,0.35); color: inherit; font-size: 12px; cursor: pointer;
    }
    .cp-fix-summary { font-size: 12px; font-weight: 600; color: #089981; margin-bottom: 5px; }
  `;
  (document.head || document.documentElement).appendChild(styleEl);

  // 同步使用者主題設定
  chrome.storage.local.get('cp_theme', (d) => {
    if (d?.cp_theme === 'light' || d?.cp_theme === 'dark') currentTheme = d.cp_theme;
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.cp_theme?.newValue) {
      currentTheme = changes.cp_theme.newValue;
      const dlg = document.getElementById('cp-inline-edit-dialog');
      if (dlg) dlg.setAttribute('data-theme', currentTheme);
    }
  });

  // ── 2. 注入 page-bridge.js 並建立 Nonce 驗證通道 ───────────────────────────
  function injectPageBridge() {
    const script = document.createElement('script');
    script.id = 'cp-page-bridge-script';
    script.src = chrome.runtime.getURL('src/content/page-bridge.js');
    script.dataset.cpNonce = BRIDGE_NONCE;
    script.onload = () => script.remove();
    (document.head || document.documentElement).appendChild(script);
  }

  function callBridge(action, payload = {}, timeoutMs = 22000) {
    return new Promise((resolve, reject) => {
      const id = ++callSeq;
      const timer = setTimeout(() => {
        if (pendingCalls.has(id)) {
          pendingCalls.delete(id);
          reject(new Error(`圖表橋接回應逾時 (${action})`));
        }
      }, timeoutMs);

      pendingCalls.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      window.postMessage(
        {
          source: 'chartpilot-content',
          nonce: BRIDGE_NONCE,
          id,
          action,
          payload,
        },
        '*'
      );
    });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== 'chartpilot-page' || data.nonce !== BRIDGE_NONCE) return;

    if (data.action === 'ready') {
      bridgeReady = true;
      return;
    }
    if (data.id != null && pendingCalls.has(data.id)) {
      const { resolve, reject } = pendingCalls.get(data.id);
      pendingCalls.delete(data.id);
      if (data.error) reject(new Error(data.error));
      else resolve(data.result);
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return false;
    if (msg.type === 'SIDE_PANEL_STATE') {
      sidePanelOpen = !!msg.open;
      document.getElementById('cp-sidebar-btn')?.classList.toggle('active', sidePanelOpen);
      return false;
    }
    if (msg.type === 'BRIDGE_EXEC') {
      // 存檔／載入會依繪圖原時框逐一切換重畫，耗時較長
      // 繪圖工具會暫時切換時框（細化錨點、在細時框建立圖形、載入歷史），可能超過 22 秒
      const slowTools = new Set([
        'save_ai_drawings_to_tv_cloud', 'restore_ai_drawings',
        'create_shape', 'create_multipoint_shape', 'draw_fib', 'draw_position', 'draw_batch',
      ]);
      callBridge(msg.tool, msg.params || {}, slowTools.has(msg.tool) ? 90000 : 22000)
        .then((res) => sendResponse({ ok: true, status: 'ok', result: res }))
        .catch((err) =>
          sendResponse({
            ok: false,
            status: 'error',
            result: { error: err?.message || String(err) },
          })
        );
      return true;
    }
    return false;
  });

  // ── 3. LCS 最小行級差異演算法（用於預覽與原子化替換修改行）──────────────────
  function computeLineEdits(oldCode, newCode) {
    const a = oldCode.split('\n');
    const b = newCode.split('\n');
    if (oldCode === newCode) return null;
    const n = a.length;
    const m = b.length;
    // 若腳本極長（> 600 行），退回整份替換避免 O(N*M) 記憶體開銷
    if (n * m > 360000) return null;

    const dp = Array.from({ length: n + 1 }, () => new Int16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }

    const steps = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        steps.push({ kind: 'eq', aLine: i + 1 });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        steps.push({ kind: 'del', aLine: i + 1, oldText: a[i] });
        i++;
      } else {
        steps.push({ kind: 'ins', text: b[j] });
        j++;
      }
    }
    while (i < n) { steps.push({ kind: 'del', aLine: i + 1, oldText: a[i] }); i++; }
    while (j < m) { steps.push({ kind: 'ins', text: b[j] }); j++; }

    const edits = [];
    const diffPreview = [];
    let k = 0;
    let lastEqLine = 0;

    while (k < steps.length) {
      if (steps[k].kind === 'eq') {
        lastEqLine = steps[k].aLine;
        k++;
        continue;
      }
      const dels = [];
      const ins = [];
      while (k < steps.length && steps[k].kind !== 'eq') {
        if (steps[k].kind === 'del') {
          dels.push(steps[k].aLine);
          if (diffPreview.length < 18) diffPreview.push({ type: 'removed', text: steps[k].oldText });
        } else {
          ins.push(steps[k].text);
          if (diffPreview.length < 18) diffPreview.push({ type: 'added', text: steps[k].text });
        }
        k++;
      }
      if (dels.length > 0) {
        edits.push({ startLine: dels[0], endLine: dels[dels.length - 1], text: ins.join('\n') });
      } else if (ins.length > 0) {
        if (lastEqLine >= 1) {
          edits.push({
            startLine: lastEqLine,
            endLine: lastEqLine,
            text: [a[lastEqLine - 1], ...ins].join('\n'),
          });
        } else {
          edits.push({ startLine: 1, endLine: 1, text: [...ins, a[0] || ''].join('\n') });
        }
      }
    }

    return { edits, diffPreview };
  }

  async function applyPineCodeSafely(edits, fullCode) {
    if (edits && edits.length > 0) {
      try {
        const ok = await callBridge('applyEdits', { edits });
        if (ok) return true;
      } catch (_) {}
    }
    try {
      return (await callBridge('replaceAll', { fullCode })) === true;
    } catch (_) {
      return false;
    }
  }

  // ── 4. 注入右側欄 ChartPilot 按鈕 ──────────────────────────────────────────
  function ensureSidebarButton() {
    if (document.getElementById('cp-sidebar-btn')) return;
    const anchor =
      document.querySelector('[data-name="object_tree"]') ||
      document.querySelector('[data-name="alerts"]') ||
      document.querySelector('[aria-label="Alerts"]') ||
      document.querySelector('[data-name="union_chats"]');
    if (!anchor || !anchor.parentNode) return;

    const btn = document.createElement('button');
    btn.id = 'cp-sidebar-btn';
    btn.title = '開啟／關閉 ChartPilot AI 側邊欄';
    const img = document.createElement('img');
    img.src = LOGO_URL;
    img.alt = 'ChartPilot AI';
    btn.appendChild(img);
    btn.addEventListener('click', () => {
      if (sidePanelOpen) {
        sidePanelOpen = false;
        btn.classList.remove('active');
        chrome.runtime.sendMessage({ type: 'REQUEST_CLOSE_SIDE_PANEL' }).catch(() => {});
      } else {
        sidePanelOpen = true;
        btn.classList.add('active');
        chrome.runtime.sendMessage({ type: 'OPEN_SIDE_PANEL' }).catch(() => {});
      }
    });
    anchor.parentNode.insertBefore(btn, anchor.nextSibling);
  }

  // ── 5. Pine 編輯器標題列「AI 修改」按鈕與浮動對話框 ─────────────────────────
  function openInlineEditDialog(anchorBtn) {
    document.getElementById('cp-inline-edit-dialog')?.remove();

    const dlg = document.createElement('div');
    dlg.id = 'cp-inline-edit-dialog';
    dlg.setAttribute('data-theme', currentTheme);
    const rect = anchorBtn.getBoundingClientRect();
    dlg.style.top = `${rect.bottom + 6}px`;
    dlg.style.left = `${Math.max(10, rect.right - 390)}px`;

    dlg.innerHTML = `
      <div class="cp-ied-header">
        <img src="${LOGO_URL}" alt="" />
        <span>AI 修改腳本 — ChartPilot</span>
        <button type="button" class="cp-ied-close" title="關閉">×</button>
      </div>
      <div class="cp-ied-body">
        <textarea class="cp-ied-textarea" placeholder="請用白話描述要修改的地方，例如：&#10;「幫我加上 1.5 倍 ATR 移動停損」或「改成只做多單並加上快訊條件」"></textarea>
        <button type="button" class="cp-ied-submit">產生修改預覽 (Ctrl+Enter)</button>
      </div>
      <div class="cp-ied-status"></div>
    `;

    document.body.appendChild(dlg);
    const closeBtn = dlg.querySelector('.cp-ied-close');
    const textarea = dlg.querySelector('.cp-ied-textarea');
    const submitBtn = dlg.querySelector('.cp-ied-submit');
    const statusEl = dlg.querySelector('.cp-ied-status');
    textarea.focus();

    let activeReq = null;
    const closeDialog = () => {
      activeReq?.cancel();
      document.removeEventListener('mousedown', outsideClick);
      dlg.remove();
    };
    const outsideClick = (e) => {
      if (!dlg.contains(e.target) && e.target !== anchorBtn) closeDialog();
    };
    setTimeout(() => document.addEventListener('mousedown', outsideClick), 80);
    closeBtn.addEventListener('click', closeDialog);

    async function runEdit() {
      const instruction = textarea.value.trim();
      if (!instruction) return;
      submitBtn.disabled = true;
      textarea.disabled = true;
      dlg.querySelector('.cp-ied-diff')?.remove();
      dlg.querySelector('.cp-ied-actions')?.remove();
      statusEl.textContent = '正在讀取 Pine 編輯器程式碼…';

      let currentCode = null;
      try {
        currentCode = await callBridge('getEditorValue');
      } catch (_) {}

      if (!currentCode || !currentCode.trim()) {
        statusEl.textContent = '無法讀取目前的 Pine Script，請確認編輯器內已有程式碼。';
        submitBtn.disabled = false;
        textarea.disabled = false;
        return;
      }

      const waitLabel = '正在呼叫您的 AI 模型產生修改…';
      statusEl.textContent = waitLabel;
      const editCancelBtn = document.createElement('button');
      editCancelBtn.type = 'button';
      editCancelBtn.className = 'cp-fix-cancel-btn';
      editCancelBtn.textContent = '取消';
      statusEl.after(editCancelBtn);
      const req = startInlinePineRequest(
        { type: 'INLINE_PINE_AI', kind: 'edit', currentCode, instruction },
        (sec) => {
          statusEl.textContent = `${waitLabel}（${sec} 秒）`;
        }
      );
      activeReq = req;
      editCancelBtn.addEventListener('click', () => {
        editCancelBtn.disabled = true;
        req.cancel();
      });
      const res = await req.promise;
      activeReq = null;
      editCancelBtn.remove();

      if (!res?.ok) {
        if (res?.cancelled) {
          statusEl.textContent = '已取消';
          submitBtn.disabled = false;
          textarea.disabled = false;
          return;
        }
        statusEl.textContent = res?.error || 'AI 修改失敗，請檢查 API 設定。';
        if (res?.needApiSetup) {
          chrome.runtime.sendMessage({ type: 'OPEN_SIDE_PANEL', openSettings: true }).catch(() => {});
        }
        submitBtn.disabled = false;
        textarea.disabled = false;
        return;
      }

      const newCode = res.code;
      const diffData = computeLineEdits(currentCode, newCode);
      statusEl.textContent = '修改完成！請確認下方差異預覽後套用：';

      const diffBox = document.createElement('div');
      diffBox.className = 'cp-ied-diff';
      const previewLines = diffData?.diffPreview || [];
      if (previewLines.length === 0) {
        diffBox.innerHTML = '<span class="cp-diff-line">（程式碼已重新整理，請點擊套用更新）</span>';
      } else {
        for (const item of previewLines) {
          const sp = document.createElement('span');
          sp.className = `cp-diff-line ${item.type}`;
          sp.textContent = `${item.type === 'removed' ? '- ' : '+ '}${item.text}`;
          diffBox.appendChild(sp);
        }
      }

      const actions = document.createElement('div');
      actions.className = 'cp-ied-actions';
      const acceptBtn = document.createElement('button');
      acceptBtn.className = 'cp-ied-accept';
      acceptBtn.textContent = '✓ 套用修改至編輯器';
      const discardBtn = document.createElement('button');
      discardBtn.className = 'cp-ied-discard';
      discardBtn.textContent = '放棄';

      acceptBtn.addEventListener('click', async () => {
        acceptBtn.disabled = true;
        const ok = await applyPineCodeSafely(diffData?.edits, newCode);
        if (ok) {
          closeDialog();
        } else {
          statusEl.textContent = '套用失敗，請確認目前腳本並非唯讀狀態。';
          acceptBtn.disabled = false;
        }
      });

      discardBtn.addEventListener('click', () => {
        diffBox.remove();
        actions.remove();
        statusEl.textContent = '';
        submitBtn.disabled = false;
        textarea.disabled = false;
      });

      actions.appendChild(acceptBtn);
      actions.appendChild(discardBtn);
      dlg.appendChild(diffBox);
      dlg.appendChild(actions);
    }

    submitBtn.addEventListener('click', () => { void runEdit(); });
    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void runEdit();
      }
    });
  }

  function ensurePineToolbarButton() {
    if (document.getElementById('cp-pine-ai-btn')) return;
    const dlg = document.querySelector('[data-qa-id="pine-editor-dialog"], #pine-editor-bottom');
    if (!dlg) return;
    const bar = dlg.querySelector('[class*="wrapperVertical"]');
    if (!bar) return;
    const target = bar.querySelector('[class*="right"]') || bar;

    const btn = document.createElement('button');
    btn.id = 'cp-pine-ai-btn';
    btn.type = 'button';
    btn.title = '使用您設定的 AI 模型直接修改目前 Pine 腳本';
    const img = document.createElement('img');
    img.src = LOGO_URL;
    img.alt = '';
    btn.appendChild(img);
    btn.appendChild(document.createTextNode('AI 修改'));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openInlineEditDialog(btn);
    });
    target.appendChild(btn);
  }

  // ── 頁內 Pine AI 請求：永不卡死（捕捉錯誤、逾時、可取消、回報經過秒數）─────────
  const INLINE_CLIENT_TIMEOUT_MS = 10 * 60 * 1000 + 30 * 1000; // 略長於背景端的 10 分鐘逾時

  function startInlinePineRequest(payload, onTick) {
    const requestId = `inl-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
    const t0 = Date.now();
    let tickTimer = null;
    let guardTimer = null;
    let settleLocal = null;
    const local = new Promise((resolve) => {
      settleLocal = resolve;
    });
    if (onTick) {
      tickTimer = setInterval(() => {
        try {
          onTick(Math.floor((Date.now() - t0) / 1000));
        } catch (_) {}
      }, 1000);
    }
    guardTimer = setTimeout(
      () => settleLocal({ ok: false, error: 'AI 回應逾時（10 分鐘）。請稍後再試，或改用側邊欄的 Pine 模式。' }),
      INLINE_CLIENT_TIMEOUT_MS
    );

    const remote = (async () => {
      try {
        const res = await chrome.runtime.sendMessage({ ...payload, requestId });
        return res || { ok: false, error: 'AI 沒有回應（背景服務可能已重新啟動），請再試一次。' };
      } catch (err) {
        return {
          ok: false,
          error: `與背景服務通訊失敗：${err?.message || err}。請重新整理分頁後再試。`,
        };
      }
    })();

    const promise = Promise.race([remote, local]).finally(() => {
      clearInterval(tickTimer);
      clearTimeout(guardTimer);
    });

    const cancel = () => {
      settleLocal({ ok: false, cancelled: true });
      try {
        const p = chrome.runtime.sendMessage({ type: 'INLINE_PINE_AI_CANCEL', requestId });
        p?.catch?.(() => {});
      } catch (_) {}
    };

    return { requestId, promise, cancel };
  }

  // ── 6. Monaco 編輯器紅字錯誤彈窗「AI 一鍵修復錯誤」按鈕 ──────────────────────
  function adjustZoneHeight(widget, deltaPx) {
    const body = widget.querySelector('.body') || widget;
    const container = widget.closest('.zone-widget-container');
    const zone = widget.closest('.zone-widget');
    const origBody = body.style.height;
    const origCont = container ? container.style.height : '';
    const origZone = zone ? zone.style.height : '';

    const bump = (el) => {
      if (!el) return;
      const cur = parseInt(el.style.height, 10) || 0;
      if (cur > 0) el.style.height = `${cur + deltaPx}px`;
    };
    bump(body);
    bump(container);
    bump(zone);

    return () => {
      body.style.height = origBody;
      if (container) container.style.height = origCont;
      if (zone) zone.style.height = origZone;
    };
  }

  function injectErrorFixWidget(markerEl) {
    if (markerEl.querySelector('.cp-fix-wrap')) return;
    const errMsg =
      markerEl.querySelector('.message div')?.textContent?.trim() || '修復 Pine Script 編譯錯誤';
    const host = markerEl.querySelector('.body') || markerEl;
    const wrap = document.createElement('div');
    wrap.className = 'cp-fix-wrap';
    let restoreHeight = null;

    function renderInitialButtons() {
      wrap.innerHTML = '';
      const row = document.createElement('div');
      row.className = 'cp-fix-row';

      const fixAllBtn = document.createElement('button');
      fixAllBtn.type = 'button';
      fixAllBtn.className = 'cp-pine-fix-btn';
      fixAllBtn.innerHTML = `<img src="${LOGO_URL}" alt="" /> AI 修復全部錯誤`;

      const fixOneBtn = document.createElement('button');
      fixOneBtn.type = 'button';
      fixOneBtn.className = 'cp-fix-secondary';
      fixOneBtn.textContent = '僅修復此錯誤';

      fixAllBtn.addEventListener('click', () => void runFix('all', fixAllBtn, fixOneBtn));
      fixOneBtn.addEventListener('click', () => void runFix('one', fixAllBtn, fixOneBtn));

      row.appendChild(fixAllBtn);
      row.appendChild(fixOneBtn);
      wrap.appendChild(row);
      if (!restoreHeight) restoreHeight = adjustZoneHeight(markerEl, 38);
    }

    async function runFix(scope, primaryBtn, secondaryBtn) {
      primaryBtn.disabled = true;
      if (secondaryBtn) secondaryBtn.disabled = true;
      const waitLabel = scope === 'all' ? 'AI 正在修復全部錯誤…' : 'AI 正在修復此錯誤…';
      primaryBtn.textContent = waitLabel;

      let currentCode = null;
      let markers = [];
      try {
        currentCode = await callBridge('getEditorValue');
        markers = (await callBridge('getMarkers')) || [];
      } catch (_) {}

      if (!currentCode || !currentCode.trim()) {
        primaryBtn.textContent = '✗ 無法讀取程式碼，請重新整理分頁';
        setTimeout(renderInitialButtons, 2800);
        return;
      }

      const compileErrs = markers
        .filter((m) => m.severity >= 8)
        .map((m) => ({ line: m.startLineNumber, message: m.message }));

      const targetErrors =
        scope === 'all' && compileErrs.length > 0 ? compileErrs : [{ line: 0, message: errMsg }];

      const fixCancelBtn = document.createElement('button');
      fixCancelBtn.type = 'button';
      fixCancelBtn.className = 'cp-fix-cancel-btn';
      fixCancelBtn.textContent = '取消';
      (primaryBtn.parentElement || wrap).appendChild(fixCancelBtn);
      const req = startInlinePineRequest(
        { type: 'INLINE_PINE_AI', kind: 'fix', scope, currentCode, errors: targetErrors },
        (sec) => {
          primaryBtn.textContent = `${waitLabel}（${sec} 秒）`;
        }
      );
      fixCancelBtn.addEventListener('click', () => {
        fixCancelBtn.disabled = true;
        req.cancel();
      });
      const res = await req.promise;
      fixCancelBtn.remove();

      if (res?.cancelled) {
        primaryBtn.textContent = '已取消';
        setTimeout(renderInitialButtons, 1200);
        return;
      }

      if (!res?.ok) {
        if (res?.needApiSetup) {
          chrome.runtime.sendMessage({ type: 'OPEN_SIDE_PANEL', openSettings: true }).catch(() => {});
        }
        primaryBtn.textContent = `✗ ${res?.error || '修復失敗'}`;
        setTimeout(renderInitialButtons, 3200);
        return;
      }

      const fixedCode = res.code;
      const diffData = computeLineEdits(currentCode, fixedCode);
      if (restoreHeight) {
        restoreHeight();
        restoreHeight = null;
      }

      wrap.innerHTML = '';
      const summary = document.createElement('div');
      summary.className = 'cp-fix-summary';
      summary.textContent = `✓ 已產生修正方案（共調整 ${diffData?.edits?.length || 1} 處區塊）`;
      wrap.appendChild(summary);

      const actionRow = document.createElement('div');
      actionRow.className = 'cp-fix-row';
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'cp-fix-apply-btn';
      applyBtn.textContent = '套用修復';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'cp-fix-cancel-btn';
      cancelBtn.textContent = '取消';

      applyBtn.addEventListener('click', async () => {
        applyBtn.disabled = true;
        const ok = await applyPineCodeSafely(diffData?.edits, fixedCode);
        if (ok) {
          applyBtn.textContent = '✓ 已套用！';
          setTimeout(() => {
            if (restoreHeight) restoreHeight();
            wrap.remove();
          }, 700);
        } else {
          applyBtn.textContent = '✗ 套用失敗（請確認非唯讀腳本）';
          applyBtn.disabled = false;
        }
      });

      cancelBtn.addEventListener('click', () => {
        if (restoreHeight) {
          restoreHeight();
          restoreHeight = null;
        }
        renderInitialButtons();
      });

      actionRow.appendChild(applyBtn);
      actionRow.appendChild(cancelBtn);
      wrap.appendChild(actionRow);
      restoreHeight = adjustZoneHeight(markerEl, 64);
    }

    host.appendChild(wrap);
    renderInitialButtons();
  }

  // ── 7. 啟動注入與 DOM 觀察器 ───────────────────────────────────────────────
  injectPageBridge();
  ensureSidebarButton();

  document.querySelectorAll('.marker-widget').forEach((el) => injectErrorFixWidget(el));

  const observer = new MutationObserver((mutations) => {
    ensureSidebarButton();
    ensurePineToolbarButton();
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.classList.contains('marker-widget')) {
          injectErrorFixWidget(node);
        } else {
          const found = node.querySelector?.('.marker-widget');
          if (found) injectErrorFixWidget(found);
        }
      }
    }
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }
})();
