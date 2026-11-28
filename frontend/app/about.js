'use strict';
// 設定 → 使用說明、更新、關於。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

// ---------- 使用說明 ----------
const helpSeen = () => { try { return localStorage.getItem('helpSeen') === HELP_VERSION; } catch { return true; } };
function paintHelpDot() { $('#open-help')?.classList.toggle('has-new', typeof HELP_VERSION === 'string' && !helpSeen()); }
/** 打開「設定 → 使用說明」，可直接展開某個主題。 */
const openHelp = topic => openSettings('help', topic);
/** 「沒看到？看說明」這類放在功能旁的小連結。 */
const helpLink = (text, topic, before) => {
  const b = button(text, () => { before?.(); openHelp(topic); }, 'help-link');
  b.type = 'button';
  return b;
};
function helpBlock([kind, a, b]) {
  if (kind === 'p') return el('p', a);
  if (kind === 'tip') return el('p', a, 'callout help-tip');
  if (kind === 'img') {
    const img = el('img'); img.src = a; img.alt = b || ''; img.loading = 'lazy'; img.decoding = 'async';
    img.title = '點一下放大／縮小';
    const fig = item('figure', 'help-shot', img, b ? el('figcaption', b) : '');
    img.addEventListener('click', () => fig.classList.toggle('big'));
    return fig;
  }
  if (kind === 'steps' || kind === 'list') return item(kind === 'steps' ? 'ol' : 'ul', 'help-list', ...a.map(t => el('li', t)));
  if (kind === 'go') {
    const tab = String(b).replace(/^set:/, '');
    return button(a + ' →', () => { settingsUI.tab = tab; settingsStatus(''); paintSettings(); $('#settings-tabs [aria-selected="true"]')?.focus(); }, 'ghost help-go');
  }
  return '';
}
function helpSettings() {
  try { localStorage.setItem('helpSeen', HELP_VERSION); } catch {}
  paintHelpDot();
  const topics = typeof HELP_TOPICS === 'undefined' ? [] : HELP_TOPICS;
  const list = item('div', 'help-topics');
  const textOf = t => [t.title, t.summary, ...t.blocks.flatMap(([, a]) => Array.isArray(a) ? a : [a])].join(' ').toLowerCase();
  const paintList = () => {
    const q = (settingsUI.helpQuery || '').trim().toLowerCase();
    const shown = topics.filter(t => !q || q.split(/\s+/).every(w => textOf(t).includes(w)));
    list.replaceChildren(...shown.map(t => {
      const shot = t.blocks.find(([k]) => k === 'img');
      const thumb = shot ? el('img', '', 'help-thumb') : '';
      if (thumb) { thumb.src = shot[1]; thumb.alt = ''; thumb.loading = 'lazy'; }
      const d = item('details', 'help-topic', item('summary', '', item('span', 'help-sum', el('strong', t.title), el('small', t.summary, 'muted')), thumb), item('div', 'help-body', ...t.blocks.map(helpBlock)));
      d.id = 'help-' + t.id;
      d.open = t.id === settingsUI.helpTopic || (q && shown.length <= 2);
      return d;
    }));
    if (!shown.length) list.append(el('p', '找不到相關說明，換個關鍵字試試。', 'muted'));
  };
  const search = el('input');
  search.type = 'search'; search.placeholder = '搜尋說明，例如：解約金、PDF、遮蔽'; search.value = settingsUI.helpQuery || '';
  search.setAttribute('aria-label', '搜尋說明');
  search.addEventListener('input', () => { settingsUI.helpQuery = search.value; settingsUI.helpTopic = ''; paintList(); });
  paintList();
  if (settingsUI.helpTopic) requestAnimationFrame(() => document.getElementById('help-' + settingsUI.helpTopic)?.scrollIntoView({block: 'start'}));
  return [el('h3', '使用說明'), el('small', '點主題展開；隨時可按 F1 或右上角「說明」打開這裡。', 'muted'), search, list];
}

// ---------- 更新 ----------
const updateUI = {info: null, checking: false, installing: false, result: '', error: false};
const UPDATE_HOW = {
  install: '會下載新版安裝檔、驗證簽章後安裝，完成後自動重新啟動。',
  portable: '會下載新版免安裝執行檔、驗證簽章後直接替換這個檔案，完成後自動重新啟動。',
  manual: '這個安裝方式（例如 Linux 的 .deb）無法自動更新，請到下載頁下載新版。'};

function showUpdate(info) {
  updateUI.info = info || null;
  const b = $('#update-btn');
  if (!b) return;
  b.hidden = !info;
  b.textContent = info ? `⬆ 新版本 ${info.version}` : '';
}

async function startupUpdateCheck() {
  if (typeof deskApi?.checkUpdate !== 'function') return;
  try { const info = await deskApi.checkUpdate(true); if (info) showUpdate(info); } catch {}
}

async function installUpdate() {
  if ((notesUI.dirty || state.busyAI) && !await confirmAsk('更新會關閉家保簿，正在進行的 AI 工作或未儲存的筆記會中斷。要繼續嗎？', '繼續更新')) return;
  updateUI.installing = true; updateUI.result = ''; updateUI.error = false;
  if (settingsUI.tab === 'about') paintSettings();
  const timer = setInterval(async () => {
    try {
      const p = await deskApi.updateProgress();
      const mb = n => (n / 1048576).toFixed(1);
      const s = $('#update-progress');
      if (s && p?.done) s.textContent = p.total ? `下載中 ${mb(p.done)} / ${mb(p.total)} MB` : `下載中 ${mb(p.done)} MB`;
    } catch {}
  }, 500);
  try { await deskApi.installUpdate(); updateUI.result = '正在重新啟動…'; }
  catch (e) { updateUI.result = errorText(e); updateUI.error = true; updateUI.installing = false; }
  finally { clearInterval(timer); if (settingsUI.tab === 'about') paintSettings(); }
}

function updateSection() {
  const out = [el('h3', '更新')];
  const auto = el('input'); auto.type = 'checkbox'; auto.checked = true;
  deskApi.updateOptions?.().then(o => { auto.checked = o?.auto !== false; }).catch(() => {});
  auto.addEventListener('change', async () => {
    try { await deskApi.setAutoUpdate(auto.checked); settingsStatus('已儲存。'); } catch (e) { settingsStatus(errorText(e), true); }
  });
  const check = button(updateUI.checking ? '檢查中…' : '立即檢查', async () => {
    updateUI.checking = true; updateUI.result = ''; updateUI.error = false; paintSettings();
    try {
      const info = await deskApi.checkUpdate(false);
      showUpdate(info);
      if (!info) updateUI.result = `已是最新版本${appVersion ? `（${appVersion}）` : ''}。`;
    } catch (e) { updateUI.result = errorText(e); updateUI.error = true; }
    finally { updateUI.checking = false; if (settingsUI.tab === 'about') paintSettings(); }
  }, 'ghost');
  check.disabled = updateUI.checking || updateUI.installing || typeof deskApi.checkUpdate !== 'function';
  const page = button('到下載頁', () => deskApi.openReleasePage?.().catch(e => settingsStatus(errorText(e), true)), 'ghost');
  const info = updateUI.info;
  if (info) {
    const box = item('div', 'update-box', el('strong', `有新版本 ${info.version}`),
      el('small', `目前 ${info.current || appVersion}${info.date ? ` · 發佈於 ${new Date(info.date).toLocaleDateString('zh-TW')}` : ''}`));
    if (info.notes) box.append(el('p', info.notes, 'update-notes'));
    box.append(el('p', UPDATE_HOW[info.kind] || UPDATE_HOW.manual, 'muted'));
    const actions = item('div', 'set-actions');
    if (info.kind === 'install' || info.kind === 'portable') {
      const go = button(updateUI.installing ? '更新中…' : '下載並更新', installUpdate, 'primary');
      go.disabled = updateUI.installing;
      actions.append(go);
    }
    actions.append(page);
    const progress = el('small', updateUI.installing ? '準備下載…' : '', 'muted');
    progress.id = 'update-progress';
    box.append(actions, progress);
    out.push(box);
  }
  if (updateUI.result) { const r = el('p', updateUI.result, 'set-note'); r.dataset.error = String(updateUI.error); out.push(r); }
  out.push(item('div', 'set-actions', check, ...(info ? [] : [page])),
    item('label', 'checkline', auto, document.createTextNode('啟動時自動檢查更新（每天最多一次，只會向 GitHub 取得最新版本資訊）')));
  return out;
}

function aboutSettings() {
  return [item('div', 'about-head', document.querySelector('.brand .monogram').cloneNode(true),
      item('div', '', el('h3', '家保簿 PolicyBook'), el('small', appVersion ? `版本 ${appVersion}` : ''))),
    el('p', '在自己的電腦管理全家的保單、理賠與筆記。'),
    item('ul', 'about-list',
      el('li', '資料以 Markdown 檔存在你選的資料夾，可用任何文字編輯器開啟，也能直接備份整個資料夾。'),
      el('li', '手動管理完全離線，不需要登入。'),
      el('li', 'AI 功能透過你電腦上的 Claude Code、Codex 或 Antigravity 執行；每次送出前都會列出要分享的內容，經你確認才送出。')),
    ...updateSection(),
    disclaimerBox()];
}
