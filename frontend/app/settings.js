'use strict';
// 設定視窗：使用者、外觀、保單與提醒、最近刪除。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

// ---------- 設定 ----------
const PREF_DEFAULTS = {agent: '', frequency: '', type: '', remindDays: 30, warnDays: 7,
  ai: {engine: 'claude', allowWeb: true, withHistory: true, withPdf: false, withNotes: false, allowDownload: false, maskPii: true, historyTurns: 4,
    models: {claude: '', codex: '', agy: ''}}};
let prefs = structuredClone(PREF_DEFAULTS);
let appVersion = '';
const settingsUI = {tab: 'folder', status: '', error: false, recent: [], engines: {}, claudeChecked: false};
const SETTINGS_TABS = [['folder', '使用者'], ['look', '外觀'], ['policy', '保單與提醒'], ['trash', '最近刪除'], ['ai', 'AI'], ['help', '使用說明'], ['diag', '診斷'], ['about', '關於']];
const THEMES = [['system', '跟隨系統'], ['light', '淺色'], ['dark', '深色']];
const FONT_SIZES = [['s', '小'], ['m', '中'], ['l', '大'], ['xl', '特大']];

/** Per-computer look: theme and text size live in this app's local storage. */
function applyLook() {
  let theme = 'system', font = 'm';
  try { theme = localStorage.getItem('theme') || 'system'; font = localStorage.getItem('fontSize') || 'm'; } catch {}
  const root = document.documentElement;
  if (theme === 'light' || theme === 'dark') root.dataset.theme = theme; else delete root.dataset.theme;
  if (FONT_SIZES.some(([k]) => k === font) && font !== 'm') root.dataset.font = font; else delete root.dataset.font;
}
applyLook();

/** Loads this folder's preferences and applies the AI defaults to the composer. */
async function loadPrefs() {
  prefsReady = false;
  prefs = structuredClone(PREF_DEFAULTS);
  if (typeof deskApi?.getPrefs !== 'function') return;
  try {
    const r = await deskApi.getPrefs();
    if (r?.prefs) prefs = {...PREF_DEFAULTS, ...r.prefs, ai: {...PREF_DEFAULTS.ai, ...r.prefs.ai}};
    if (typeof r?.version === 'string') appVersion = r.version;
  } catch { diag('ui_prefs_load_error'); }
  Object.assign(state, {engine: prefs.ai.engine || 'claude', allowWeb: prefs.ai.allowWeb, withHistory: prefs.ai.withHistory, withPdf: prefs.ai.withPdf, withNotes: prefs.ai.withNotes, allowDownload: prefs.ai.allowDownload,
    models: {...PREF_DEFAULTS.ai.models, ...(prefs.ai.models || {})}});
  prefsReady = true;
  assignColors();
}

let prefsTimer = null;
/** Saves preferences shortly after the last change (number fields fire often). */
function savePrefs(change, later = false) {
  prefs = {...prefs, ...change, ai: {...prefs.ai, ...(change.ai || {})}};
  clearTimeout(prefsTimer);
  const run = async () => {
    try {
      prefs = await deskApi.savePrefs(prefs);
      settingsStatus('已儲存。');
      if (state.page !== 'ai') render();
    } catch (e) { settingsStatus(errorText(e), true); }
  };
  if (later) prefsTimer = setTimeout(run, 600); else run();
}

function settingsStatus(text, error = false) {
  settingsUI.status = text; settingsUI.error = error;
  const s = $('#settings-status');
  if (s) { s.textContent = text; s.dataset.error = String(error); }
}

function openSettings(tab, topic) {
  if ($('#shell').hidden) return;
  closeCtx();
  if (tab) settingsUI.tab = tab;
  settingsUI.helpTopic = topic || '';
  settingsUI.helpQuery = '';
  settingsUI.claudeChecked = false; // re-check Claude each time Settings opens
  settingsStatus('');
  paintSettings();
  const d = dialog('settings-dialog');
  if (!d.open) d.showModal();
  $('#settings-tabs [aria-selected="true"]')?.focus();
}

function paintSettings() {
  const tabs = $('#settings-tabs');
  tabs.replaceChildren(...SETTINGS_TABS.map(([k, label]) => {
    const b = button(label, () => { settingsUI.tab = k; settingsStatus(''); paintSettings(); $('#settings-tabs [aria-selected="true"]')?.focus(); });
    b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(settingsUI.tab === k));
    return b;
  }));
  const paint = {folder: folderSettings, look: lookSettings, policy: policySettings, trash: trashSettings, ai: aiSettings, help: helpSettings, diag: diagSettings, about: aboutSettings}[settingsUI.tab];
  $('#settings-pane').replaceChildren(...paint());
}

const setRow = (title, hint, ...controls) => item('div', 'set-row',
  item('div', 'set-label', el('strong', title), hint ? el('small', hint) : ''), item('div', 'set-control', ...controls));
const segmented = (choices, current, pick, label) => {
  const g = item('div', 'segmented', ...choices.map(([k, text]) => {
    const b = button(text, () => pick(k));
    b.setAttribute('aria-pressed', String(current === k));
    return b;
  }));
  g.setAttribute('role', 'group'); g.setAttribute('aria-label', label);
  return g;
};
const selectOf = (choices, value, onChange, label) => {
  const s = el('select');
  for (const [k, text] of choices) { const o = el('option', text); o.value = k; s.append(o); }
  s.value = value; s.setAttribute('aria-label', label);
  s.addEventListener('change', () => onChange(s.value));
  return s;
};
const numberOf = (value, min, max, onChange, label) => {
  const n = el('input'); n.type = 'number'; n.min = String(min); n.max = String(max); n.step = '1'; n.value = String(value);
  n.setAttribute('aria-label', label); n.className = 'set-num';
  n.addEventListener('input', () => {
    const v = Number(n.value);
    if (Number.isInteger(v) && v >= min && v <= max) onChange(v); else settingsStatus(`${label}請填 ${min} 至 ${max} 的整數。`, true);
  });
  return n;
};
const checkOf = (checked, onChange, text) => {
  const c = el('input'); c.type = 'checkbox'; c.checked = checked;
  c.addEventListener('change', () => onChange(c.checked));
  return item('label', 'checkline', c, document.createTextNode(text));
};

function folderSettings() {
  const busy = state.busyAI;
  const me = userLabel(state.userName, state.root);
  const name = el('input'); name.type = 'text'; name.maxLength = 20; name.value = state.userName || '';
  name.placeholder = baseName(state.root); name.className = 'user-name-input'; name.setAttribute('aria-label', '使用者名字');
  const saveName = async () => {
    if (name.value.trim() === (state.userName || '')) return;
    try {
      state.userName = await deskApi.setProfileName(name.value);
      paintUser(); paintSettings(); settingsStatus('已儲存。');
    } catch (e) { settingsStatus(errorText(e), true); }
  };
  name.addEventListener('change', saveName);
  name.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveName(); } });
  if (settingsUI.focusName) { settingsUI.focusName = false; setTimeout(() => name.focus(), 0); }
  const add = button('＋ 新增使用者…', () => { dialog('settings-dialog').close(); addUser($('#user-switch')); }, 'primary');
  add.disabled = busy;
  const list = el('ul', '', 'recent-list user-list');
  const fill = () => {
    list.replaceChildren();
    if (!settingsUI.recent.length) list.append(el('li', '還沒有其他使用者。', 'muted'));
    for (const r of settingsUI.recent) {
      const label = userLabel(r.name, r.root);
      const open = r.current ? el('span', '使用中', 'pill neutral') : button('切換', async () => {
        open.disabled = true;
        try { await switchUser(r.index); } catch (e) { settingsStatus(errorText(e), true); open.disabled = false; }
      }, 'ghost');
      if (!r.current) open.disabled = !r.exists || busy;
      const forget = button('移除', async () => {
        try { await deskApi.forgetRecentVault(r.index); await loadRecent(); fill(); } catch (e) { settingsStatus(errorText(e), true); }
      }, 'ghost');
      forget.title = '只從清單移除，不會刪除資料夾或任何檔案';
      forget.hidden = r.current;
      list.append(item('li', r.current ? 'current' : '', avatar(label),
        item('div', 'recent-path', el('strong', label), el('small', r.root), r.exists ? '' : el('small', '找不到這個資料夾', 'warn-text')), open, forget));
    }
  };
  const loadRecent = async () => { try { settingsUI.recent = await deskApi.recentVaults(); } catch { settingsUI.recent = []; } };
  if (typeof deskApi.recentVaults === 'function') loadRecent().then(fill); else fill();
  const ask = el('input'); ask.type = 'checkbox';
  deskApi.startOptions?.().then(o => { ask.checked = !!o?.askOnStart; }).catch(() => {});
  ask.addEventListener('change', async () => {
    try { await deskApi.setAskOnStart(ask.checked); settingsStatus('已儲存。'); } catch (e) { settingsStatus(errorText(e), true); }
  });
  const reveal = button('在檔案總管開啟', async () => { try { await deskApi.openVaultFolder(); } catch (e) { settingsStatus(errorText(e), true); } }, 'ghost');
  const notes = button('開啟筆記資料夾', async () => { try { await deskApi.openNotesFolder(); } catch (e) { settingsStatus(errorText(e), true); } }, 'ghost');
  return [el('h3', '目前使用者'),
    item('div', 'folder-card',
      item('div', 'user-row', avatar(me, 'avatar big'), item('label', 'user-name-field', el('small', '名字'), name)),
      el('code', state.root, 'set-path'),
      el('small', '這位使用者的保單、理賠、筆記與 AI 對話都以 Markdown 檔存在這個資料夾。'), item('div', 'set-actions', reveal, notes)),
    el('h3', '所有使用者'),
    el('p', '每位使用者各用一個資料夾，資料不會混在一起。保單依「被保險人」放進那個人的資料夾。', 'muted set-note'),
    list,
    item('div', 'set-actions user-actions', add, helpLink('怎麼新增？', 'users')),
    item('label', 'checkline', ask, document.createTextNode('每次啟動都先選擇使用者（有兩位以上時）'))];
}

// ---------- 最近刪除 ----------
const TRASH_KIND = {policy: '保單', rider: '附約', claim: '理賠', note: '筆記', chat: 'AI 對話', file: '附件'};
const TRASH_NOTE = '已移到「最近刪除」，30 天內可在「設定 → 最近刪除」還原。';

/** Reloads whatever a restore may have brought back. */
async function afterRestore() {
  try { await reload(); } catch (e) { showStatus(errorText(e), true); }
  await loadNotes();
  await loadChats();
  render();
}

function trashSettings() {
  const list = el('ul', '', 'recent-list trash-list');
  const empty = button('清空最近刪除…', async () => {
    if (!await confirmAsk('永久刪除「最近刪除」裡的全部項目？這一步無法復原。', '全部永久刪除')) return;
    try { const n = await deskApi.deleteTrash(null); settingsStatus(`已永久刪除 ${n} 項。`); load(); }
    catch (e) { settingsStatus(errorText(e), true); }
  }, 'ghost danger-text');
  const fill = items => {
    empty.disabled = !items.length;
    list.replaceChildren();
    if (!items.length) { list.append(el('li', '沒有最近刪除的項目。', 'muted')); return; }
    const now = Date.now();
    for (const t of items) {
      const left = Math.max(0, Math.ceil((t.expiresAt - now) / 86400000));
      const back = button('還原', async () => {
        back.disabled = true;
        try {
          const label = await deskApi.restoreTrash(t.id);
          settingsStatus(`已還原「${label || TRASH_KIND[t.kind] || '項目'}」。`);
          await afterRestore(); load();
        } catch (e) { settingsStatus(errorText(e), true); back.disabled = false; }
      }, 'ghost');
      back.disabled = state.busyAI;
      const drop = button('永久刪除', async () => {
        if (!await confirmAsk(`永久刪除「${t.label || TRASH_KIND[t.kind]}」？這一步無法復原。`, '永久刪除')) return;
        try { await deskApi.deleteTrash(t.id); load(); } catch (e) { settingsStatus(errorText(e), true); }
      }, 'ghost');
      list.append(item('li', '', el('span', TRASH_KIND[t.kind] || '其他', 'pill neutral'),
        item('div', 'recent-path', el('strong', t.label || '（未命名）'),
          el('small', `${chatAge(t.deletedAt)}前刪除 · ${left} 天後自動清除`)), back, drop));
    }
  };
  const load = async () => { try { fill(await deskApi.listTrash()); } catch (e) { settingsStatus(errorText(e), true); fill([]); } };
  if (typeof deskApi.listTrash === 'function') load(); else fill([]);
  return [el('h3', '最近刪除'),
    el('p', '刪掉的保單、理賠、筆記、AI 對話與附件會先放在這裡 30 天，之後自動清除。保單連同它的附件與文字版一起保存。附約要等主約還原後才能還原。', 'muted set-note'),
    list, item('div', 'set-actions user-actions', empty)];
}

function lookSettings() {
  let theme = 'system', font = 'm';
  try { theme = localStorage.getItem('theme') || 'system'; font = localStorage.getItem('fontSize') || 'm'; } catch {}
  const setLocal = (k, v) => { try { localStorage.setItem(k, v); } catch {} applyLook(); paintSettings(); };
  return [el('h3', '外觀'), el('small', '這些設定只存在這台電腦。', 'muted'),
    setRow('主題', '', segmented(THEMES, theme, v => setLocal('theme', v), '主題')),
    setRow('字體大小', '整個畫面的文字一起放大縮小。', segmented(FONT_SIZES, font, v => setLocal('fontSize', v), '字體大小')),
    setRow('保單清單檢視', '', segmented(VIEWS, listUI.view, v => { listUI.view = v; remember('policyView', v); paintSettings(); render(); }, '保單清單檢視'),
      checkOf(listUI.byMember, v => { listUI.byMember = v; remember('policyByMember', v ? '1' : '0'); render(); }, '依成員分組')),
    setRow('照片縮圖大小', '', segmented(Object.entries(PHOTO_SIZES).map(([k, v]) => [k, v.label]), photoUI.size,
      v => { photoUI.size = v; remember('photoSize', v); paintSettings(); }, '照片縮圖大小')),
    setRow('欄寬', '左側欄與清單欄拖曳後的寬度。', button('重設欄寬', () => {
      for (const name of Object.keys(PANE_SIZES)) { setPaneWidth(name, PANE_SIZES[name][2]); try { localStorage.removeItem('pane' + name); } catch {} }
      settingsStatus('已還原預設欄寬。');
    }, 'ghost'))];
}

function policySettings() {
  const agent = el('input'); agent.type = 'text'; agent.maxLength = 80; agent.value = prefs.agent;
  agent.placeholder = commonAgent() ? `留空＝自動（目前是 ${commonAgent()}）` : '留空＝自動用最多保單的保險員';
  agent.setAttribute('aria-label', '預設保險員');
  agent.addEventListener('input', () => savePrefs({agent: agent.value.trim()}, true));
  const opt = (list, none) => [['', none], ...list.map(v => [v, v])];
  return [el('h3', '新增保單的預設值'),
    setRow('預設保險員', '新增保單或照片匯入時帶入。', agent),
    setRow('預設險種', '', selectOf(opt(['醫療險', '壽險', '意外險', '車險', '其他'], '醫療險（內建）'), prefs.type, v => savePrefs({type: v}), '預設險種')),
    setRow('預設繳費頻率', '', selectOf(opt(['月繳', '季繳', '半年繳', '年繳', '躉繳'], '年繳（內建）'), prefs.frequency, v => savePrefs({frequency: v}), '預設繳費頻率')),
    el('h3', '總覽提醒'),
    setRow('提醒範圍', '總覽列出前後幾天內的繳費日與到期日（7–365）。', numberOf(prefs.remindDays, 7, 365, v => savePrefs({remindDays: v}, true), '提醒範圍'), el('span', '天')),
    setRow('紅色警示', '剩幾天內標成警示（0–60）。', numberOf(prefs.warnDays, 0, 60, v => savePrefs({warnDays: v}, true), '紅色警示'), el('span', '天內'))];
}
