/**
 * 「自我學習」設定分頁：自己把分頁按鈕與內容插進設定視窗，sidepanel.js 只需 import 並呼叫 initLearningPanel()。
 * 使用者資料（教訓文字等）一律以 textContent 顯示，不經 innerHTML。
 */

import {
  getLearningSettings,
  saveLearningSettings,
  getForecasts,
  getLessons,
  computeStats,
  updateLesson,
  deleteLesson,
  clearAllLearning,
  exportLearningData,
  importLearningData,
  scoreFromChart,
  helperStatus,
  openLearningFolder,
  ensureRestored,
  METHOD_ZH,
  DIRECTION_ZH,
} from '../lib/learning.js';

/** 「開啟資料夾」按鈕與提示文字的狀態（純函式，方便測試）。 */
export function folderButtonState(status) {
  if (status?.available) {
    return { disabled: false, label: '開啟資料夾', title: status.root || '', hint: `本機資料夾：${status.root || '%LOCALAPPDATA%\\ChartPilot\\learning'}（備份在 forecasts.jsonl、outcomes.jsonl、lessons.json）` };
  }
  return {
    disabled: true,
    label: '開啟資料夾（需安裝 helper）',
    title: '需安裝 helper',
    hint: '未偵測到 helper：資料目前只存在瀏覽器內（移除或重裝擴充功能後會消失）。安裝 helper 後會自動備份到本機資料夾 %LOCALAPPDATA%\\ChartPilot\\learning；沒有 helper 時請用「匯出 JSON」手動備份。',
  };
}

const STATUS_ZH = { hit: '命中', miss: '失誤', expired: '到期未達', no_fill: '未成交', unscorable: '無法評分', open: '待評分' };
const SOURCE_ZH = { rule: '規則', llm: 'AI', user: '手動', paper: '模擬交易' };

function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat()) if (kid != null) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return e;
}

const pctText = (r) => (r === null || r === undefined ? '—' : `${Math.round(r * 100)}%`);

export function initLearningPanel({ execOnChart } = {}) {
  const tabs = document.getElementById('cp-settings-tabs');
  const personalPane = document.getElementById('cp-settings-pane-personal');
  const apiPane = document.getElementById('cp-settings-pane-api');
  if (!tabs || !personalPane || !apiPane || document.getElementById('cp-settings-pane-learning')) return null;
  const otherTabs = [...tabs.querySelectorAll('.cp-settings-tab')];
  const otherPanes = [apiPane, personalPane];
  const testBtn = document.getElementById('cp-test-api-btn');

  tabs.classList.add('cp-has-learning');
  const tab = h('button', { type: 'button', role: 'tab', id: 'cp-stab-learning', class: 'cp-settings-tab', 'data-stab': 'learning', 'aria-selected': 'false', text: '自我學習' });
  tabs.append(tab);
  const pane = h('div', { id: 'cp-settings-pane-learning', class: 'cp-settings-pane cp-learn-pane', hidden: true });
  personalPane.parentElement.append(pane);

  const ui = {
    enabled: h('input', { type: 'checkbox', class: 'cp-checkbox', id: 'cp-learn-enabled' }),
    llm: h('input', { type: 'checkbox', class: 'cp-checkbox', id: 'cp-learn-llm' }),
    summary: h('div', { class: 'cp-learn-summary' }),
    stats: h('div', { class: 'cp-learn-stats' }),
    hint: h('p', { class: 'cp-field-hint cp-learn-hint' }),
    msg: h('p', { class: 'cp-field-hint cp-learn-msg', 'aria-live': 'polite' }),
    lessons: h('div', { class: 'cp-learn-lessons' }),
    file: h('input', { type: 'file', accept: 'application/json,.json', hidden: true }),
  };
  ui.btnScore = h('button', { type: 'button', class: 'cp-btn-ghost cp-btn-sm', text: '立即評分' });
  ui.btnExport = h('button', { type: 'button', class: 'cp-btn-ghost cp-btn-sm', text: '匯出 JSON' });
  ui.btnImport = h('button', { type: 'button', class: 'cp-btn-ghost cp-btn-sm', text: '匯入 JSON' });
  ui.btnFolder = h('button', { type: 'button', class: 'cp-btn-ghost cp-btn-sm', text: '開啟資料夾' });
  ui.btnClear = h('button', { type: 'button', class: 'cp-btn-ghost cp-btn-sm cp-learn-danger', text: '清除全部' });

  const prefRow = (title, sub, input) =>
    h('div', { class: 'cp-pref-row' }, h('div', { class: 'cp-pref-text' }, h('span', { class: 'cp-pref-title', text: title }), h('span', { class: 'cp-pref-sub', text: sub })), input);

  pane.append(
    h('div', { class: 'cp-form-group' },
      prefRow('啟用自我學習', '記錄 AI 的每次預測，之後對照真實 K 線評分，把失誤整理成教訓，下次分析時自動提醒 AI。關閉後與原本完全相同。', ui.enabled),
      prefRow('讓 AI 撰寫教訓（額外消耗 token）', '預設只用規則自動產生教訓（免費）。開啟後，失敗的預測會再請目前的模型用一句話總結教訓；失敗時自動退回規則教訓。', ui.llm)),
    h('hr', { class: 'cp-divider' }),
    h('div', { class: 'cp-form-group' }, h('label', { class: 'cp-field-label', text: '預測成績' }), ui.summary, ui.stats),
    h('hr', { class: 'cp-divider' }),
    h('div', { class: 'cp-form-group' }, h('label', { class: 'cp-field-label', text: '教訓清單' }), ui.lessons),
    h('hr', { class: 'cp-divider' }),
    h('div', { class: 'cp-form-group' },
      h('label', { class: 'cp-field-label', text: '資料' }),
      h('div', { class: 'cp-learn-btns' }, ui.btnScore, ui.btnExport, ui.btnImport, ui.btnFolder, ui.btnClear, ui.file),
      ui.hint, ui.msg),
  );

  const say = (t) => {
    ui.msg.textContent = t || '';
  };

  // ── 分頁切換（sidepanel.js 的 switchSettingsTab 只認得兩個分頁，這裡自行處理第三個） ──
  let showing = false;
  let guard = false;
  function showMine() {
    guard = true;
    for (const p of otherPanes) p.hidden = true;
    for (const t of otherTabs) {
      t.classList.remove('active');
      t.setAttribute('aria-selected', 'false');
    }
    pane.hidden = false;
    tab.classList.add('active');
    tab.setAttribute('aria-selected', 'true');
    if (testBtn) testBtn.hidden = true;
    showing = true;
    guard = false;
    void render({ probeHelper: true });
  }
  function hideMine() {
    if (!showing) return;
    showing = false;
    pane.hidden = true;
    tab.classList.remove('active');
    tab.setAttribute('aria-selected', 'false');
  }
  tab.addEventListener('click', showMine);
  const mo = new MutationObserver(() => {
    if (!guard && otherPanes.some((p) => !p.hidden)) hideMine();
  });
  for (const p of otherPanes) mo.observe(p, { attributes: true, attributeFilter: ['hidden'] });

  // ── 渲染 ──
  let helperCache = { at: 0, status: null };
  async function probe(force) {
    if (!force && helperCache.status && Date.now() - helperCache.at < 30000) return helperCache.status;
    const status = await helperStatus().catch(() => ({ available: false }));
    helperCache = { at: Date.now(), status };
    return status;
  }

  function renderStatsTable(stats) {
    ui.stats.replaceChildren();
    const rows = [
      ...Object.entries(stats.byMethod).map(([k, v]) => [METHOD_ZH[k] || k, v]),
      ...Object.entries(stats.byInterval).map(([k, v]) => [`時框 ${k}`, v]),
    ];
    if (!rows.length) return;
    const table = h('table', { class: 'cp-learn-table' }, h('thead', {}, h('tr', {}, h('th', { text: '分類' }), h('th', { text: '命中率' }), h('th', { text: '已評分' }), h('th', { text: '命中' }))));
    const body = h('tbody');
    for (const [name, v] of rows) body.append(h('tr', {}, h('td', { text: name }), h('td', { text: pctText(v.rate) }), h('td', { text: String(v.scored) }), h('td', { text: String(v.hit) })));
    table.append(body);
    ui.stats.append(table);
  }

  function lessonRow(l) {
    const meta = `證據 ${l.evidence} 次・${METHOD_ZH[l.method] || l.method}・${l.interval || '—'}・${DIRECTION_ZH[l.direction] || ''}・${SOURCE_ZH[l.source] || l.source}${l.enabled ? '' : '・已停用'}`;
    const text = h('div', { class: 'cp-learn-lesson-text', text: l.text });
    const row = h('div', { class: `cp-learn-lesson${l.enabled ? '' : ' disabled'}` }, text, h('div', { class: 'cp-learn-lesson-meta', text: meta }));
    const btns = h('div', { class: 'cp-learn-lesson-btns' });
    const edit = h('button', { type: 'button', class: 'cp-btn-ghost cp-btn-sm', text: '編輯' });
    const toggle = h('button', { type: 'button', class: 'cp-btn-ghost cp-btn-sm', text: l.enabled ? '停用' : '啟用' });
    const del = h('button', { type: 'button', class: 'cp-btn-ghost cp-btn-sm cp-learn-danger', text: '刪除' });
    edit.addEventListener('click', () => {
      const input = h('input', { type: 'text', class: 'cp-input', maxlength: '160', value: l.text });
      const ok = h('button', { type: 'button', class: 'cp-btn-primary cp-btn-sm', text: '儲存' });
      const cancel = h('button', { type: 'button', class: 'cp-btn-ghost cp-btn-sm', text: '取消' });
      text.replaceChildren(input);
      btns.replaceChildren(ok, cancel);
      ok.addEventListener('click', async () => {
        await updateLesson(l.id, { text: input.value });
        void render();
      });
      cancel.addEventListener('click', () => void render());
      input.focus();
    });
    toggle.addEventListener('click', async () => {
      await updateLesson(l.id, { enabled: !l.enabled });
      void render();
    });
    del.addEventListener('click', async () => {
      await deleteLesson(l.id);
      void render();
    });
    btns.append(edit, toggle, del);
    row.append(btns);
    return row;
  }

  async function render({ probeHelper = false } = {}) {
    try {
      const [settings, forecasts, lessons] = await Promise.all([getLearningSettings(), getForecasts(), getLessons()]);
      ui.enabled.checked = settings.enabled;
      ui.llm.checked = settings.llmLessons;
      ui.llm.disabled = !settings.enabled;
      const stats = computeStats(forecasts);
      const parts = [`預測 ${stats.total} 筆`, `已評分 ${stats.scored} 筆`, `命中率 ${pctText(stats.rate)}`];
      const extra = ['open', 'no_fill', 'unscorable'].filter((k) => stats[k]).map((k) => `${STATUS_ZH[k]} ${stats[k]}`);
      ui.summary.textContent = parts.join('・') + (extra.length ? `（${extra.join('、')}）` : '');
      renderStatsTable(stats);
      ui.lessons.replaceChildren();
      if (!lessons.length) ui.lessons.append(h('p', { class: 'cp-field-hint', text: '還沒有教訓。AI 的預測被評為失誤或到期未達後，會自動出現在這裡。' }));
      for (const l of [...lessons].sort((a, b) => b.updatedAt - a.updatedAt)) ui.lessons.append(lessonRow(l));
      if (probeHelper || helperCache.status) {
        const st = folderButtonState(await probe(probeHelper));
        ui.btnFolder.disabled = st.disabled;
        ui.btnFolder.textContent = st.label;
        ui.btnFolder.title = st.title;
        ui.hint.textContent = st.hint;
      }
    } catch (err) {
      say(`讀取失敗：${err?.message || err}`);
    }
  }
  // 還沒探測前先以「未偵測到」的保守狀態顯示
  {
    const st = folderButtonState(null);
    ui.btnFolder.disabled = st.disabled;
    ui.btnFolder.textContent = st.label;
    ui.hint.textContent = st.hint;
  }

  // ── 事件 ──
  ui.enabled.addEventListener('change', async () => {
    await saveLearningSettings({ enabled: ui.enabled.checked });
    void render();
  });
  ui.llm.addEventListener('change', async () => {
    await saveLearningSettings({ llmLessons: ui.llm.checked });
    void render();
  });
  ui.btnScore.addEventListener('click', async () => {
    if (!execOnChart) return say('目前無法讀取圖表。');
    ui.btnScore.disabled = true;
    say('評分中…');
    try {
      const r = await scoreFromChart(execOnChart);
      if (r.error) say('請先開啟 TradingView 圖表（需要該商品與時框的 K 線才能評分）。');
      else say(r.scored ? `已評分 ${r.scored} 筆，新增 ${r.newLessons} 則教訓。` : '這個商品與時框沒有可評分的預測（或尚未到期）。');
    } catch (err) {
      say(`評分失敗：${err?.message || err}`);
    }
    ui.btnScore.disabled = false;
    void render();
  });
  ui.btnExport.addEventListener('click', async () => {
    try {
      const data = await exportLearningData();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = h('a', { href: url, download: `chartpilot-learning-${new Date().toISOString().slice(0, 10)}.json` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      say(`已匯出 ${data.forecasts.length} 筆預測、${data.lessons.length} 則教訓。`);
    } catch (err) {
      say(`匯出失敗：${err?.message || err}`);
    }
  });
  ui.btnImport.addEventListener('click', () => ui.file.click());
  ui.file.addEventListener('change', async () => {
    const file = ui.file.files?.[0];
    ui.file.value = '';
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) return say('檔案太大（上限 20 MB）。');
    try {
      const r = await importLearningData(await file.text());
      say(r.ok ? `已匯入 ${r.forecasts} 筆預測、${r.lessons} 則教訓（依 id 合併）。` : r.error);
    } catch (err) {
      say(`匯入失敗：${err?.message || err}`);
    }
    void render();
  });
  ui.btnFolder.addEventListener('click', async () => {
    const r = await openLearningFolder();
    say(r.ok ? '已開啟資料夾。' : '無法開啟資料夾：helper 沒有回應。');
  });
  let clearTimer = null;
  ui.btnClear.addEventListener('click', async () => {
    if (!clearTimer) {
      ui.btnClear.textContent = '再按一次確認清除';
      clearTimer = setTimeout(() => {
        clearTimer = null;
        ui.btnClear.textContent = '清除全部';
      }, 4000);
      return;
    }
    clearTimeout(clearTimer);
    clearTimer = null;
    ui.btnClear.textContent = '清除全部';
    const r = await clearAllLearning();
    say(r.helperCleared ? '已清除瀏覽器內與本機資料夾的所有預測與教訓。' : '已清除瀏覽器內的預測與教訓（本機資料夾沒有回應，未動到）。');
    void render();
  });

  // 載入後稍晚才從本機資料夾還原（不拖慢啟動；沒有 helper 時什麼也不會發生）
  setTimeout(() => {
    void ensureRestored().then((changed) => changed && render());
  }, 1500);

  // 監控每次更新完成後順便評分（monitor.js 不存在或沒有該掛鉤時略過）
  if (execOnChart) {
    import('../lib/monitor.js')
      .then((m) => {
        if (typeof m.onMonitorTick !== 'function') return;
        m.onMonitorTick(async () => {
          const s = await getLearningSettings();
          if (!s.enabled) return;
          const f = await getForecasts();
          if (f.some((x) => x.status === 'open')) await scoreFromChart(execOnChart);
        });
      })
      .catch(() => {});
  }

  return { render, showMine };
}
