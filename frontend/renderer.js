'use strict';

(() => {

const $ = selector => document.querySelector(selector);
const deskApi = window.desk;
const diag = code => window.deskDiagnostics?.mark(code);
diag('renderer_loaded');
const opts = {
  type: ['醫療險', '壽險', '意外險', '車險', '其他'],
  frequency: ['月繳', '季繳', '半年繳', '年繳', '躉繳'],
  policyStatus: ['生效中', '已失效', '已終止'],
  claimStatus: ['準備中', '已送件', '待補件', '已結案'],
};
const state = {
  root: null, page: 'overview', policies: [], claims: [], images: [], chat: [],
  mode: 'ask', engine: 'claude', allowDownload: false, question: '', withHistory: true, allowWeb: true, withPdf: false, withNotes: false, filter: '', query: '', busyAI: false,
  chats: [], chatsLoaded: false, chatId: null, chatTitle: '', chatQuery: '', confirmDelete: null, renaming: null,
};
let editing = null, removing = null, preview = null;
const twd = new Intl.NumberFormat('zh-TW', {style: 'currency', currency: 'TWD', maximumFractionDigits: 2});

function el(tag, text = '', className = '') {
  const e = document.createElement(tag);
  if (text !== '') e.textContent = text;
  if (className) e.className = className;
  return e;
}
function item(tag, className, ...children) {
  const e = el(tag, '', className);
  e.append(...children);
  return e;
}
function button(text, fn, className = '') {
  const b = el('button', text, className);
  b.type = 'button';
  b.addEventListener('click', fn);
  return b;
}
const titleOf = (kind, record) => kind === 'policies' ? record.name : record.title;
// 主約／附約: a rider has parentId pointing at its main policy.
const mainOf = p => p?.parentId ? state.policies.find(m => m.id === p.parentId && !m.parentId) : null;
const ridersOf = id => state.policies.filter(r => r.parentId === id);
const policyLabel = p => { const m = mainOf(p); return m ? `${m.name} › ${p.name}` : p.name; };
const PER_YEAR = {月繳: 12, 季繳: 4, 半年繳: 2, 年繳: 1};
const yearly = list => list.reduce((sum, p) => sum + (p.premium != null && PER_YEAR[p.frequency] ? p.premium * PER_YEAR[p.frequency] : 0), 0);
const sameRider = (a, b) => (a.policyNumber && b.policyNumber && a.policyNumber === b.policyNumber) || a.name === b.name;
/** Saves AI-drafted riders under main policy `main`; returns the saved names. */
async function saveRiders(main, riders) {
  const saved = [];
  for (const r of riders) {
    if (!r?.name) continue;
    const record = {parentId: main.id, name: r.name, member: r.member || main.member, insurer: main.insurer, holder: main.holder || '', agent: main.agent || '',
      policyNumber: r.policyNumber || '', term: r.term || '', sumAssured: r.sumAssured ?? null, type: r.type || '其他', premium: r.premium ?? null, frequency: r.frequency || main.frequency,
      status: r.status || '生效中', expiry: r.expiry || '', notes: r.notes || ''};
    saved.push((await deskApi.save('policies', record)).name);
  }
  return saved;
}
const dialog = id => document.getElementById(id);
const empty = text => el('p', text, 'empty');
const nextDay = d => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
const showStatus = (text, error = false) => {
  if (error) diag('ui_error_shown');
  const s = $('#status');
  s.textContent = text;
  s.hidden = !text;
  s.dataset.error = String(error);
};
function errorText(error) {
  // Rust commands return plain strings. Expose human-readable Traditional Chinese messages
  // only when they contain no absolute paths, raw command output, or control characters.
  const reason=typeof error==='string' ? error : error instanceof Error ? error.message : '';
  return reason.length<=250 && /[\u3400-\u9fff]/u.test(reason) && !/[\\/\u0000-\u001f]/u.test(reason) ? reason : '操作未完成。請開啟 Debug 查看狀況。';
}

async function reload() {
  const [policies, claims] = await Promise.all([deskApi.list('policies'), deskApi.list('claims')]);
  state.policies = policies;
  state.claims = claims;
  assignColors();
  await loadValues();
}
/** 每張主約的保單價值表（從文字版解析），用來算「今年」的保額與解約金。 */
async function loadValues() {
  if (typeof deskApi?.valueTables !== 'function') return;
  try { const v = await deskApi.valueTables(); state.values = v && typeof v === 'object' ? v : {}; }
  catch { state.values = {}; }
}

async function enter(selected) {
  Object.assign(state, {root: selected.root, page: 'overview', policies: [], claims: [], images: [], chat: [], mode: 'ask', question: '', filter: '', progressFilter: '', pick: null, query: '',
    chats: [], chatsLoaded: false, chatId: null, chatTitle: '', chatQuery: '', confirmDelete: null, focus: null});
  Object.assign(notesUI, {list: [], loaded: false, id: null, title: '', body: '', dirty: false, query: '', confirmDelete: null, picker: null});
  preview = null;
  state.userName = typeof selected.name === 'string' ? selected.name : '';
  paintUser();
  $('#welcome').hidden = true;
  $('#shell').hidden = false;
  // Only speak up when a remembered AI executable has gone missing.
  const missing = Array.isArray(selected.missingExe) ? selected.missingExe.filter(x => typeof x === 'string') : [];
  showStatus(missing.length ? `之前設定的 ${missing.join('、')} 執行檔找不到了（可能已移動或更新）。請到「設定 → AI」重新檢查或選擇。` : '', missing.length > 0);
  try { await reload(); } catch (e) { diag('vault_list_error'); showStatus(errorText(e), true); }
  await loadPrefs();
  await loadNotes();
  render();
  $('#main').focus();
}

async function openLast() {
  if (typeof deskApi?.openLastVault !== 'function') return;
  try {
    const o = await deskApi.startOptions?.();
    if (o?.askOnStart && o.users >= 2 && await showUserPick()) return;
  } catch {}
  const first = $('#pick-first');
  first.disabled = true;
  try {
    const selected = await deskApi.openLastVault();
    if (selected && !state.root) { diag('auto_open_done'); await enter(selected); }
    else diag('auto_open_skipped');
  } catch { diag('auto_open_skipped'); }
  finally { first.disabled = false; }
}

async function choose(buttonEl) {
  if (typeof deskApi?.pickVault !== 'function') return;
  buttonEl.disabled = true;
  $('#welcome-status').textContent = '';
  diag('pick_requested');
  const notice = '仍在等系統的資料夾視窗。如果沒看到，請試著按 Alt+Tab 切換視窗。';
  const waiting = setTimeout(() => {
    diag('pick_still_waiting');
    if ($('#shell').hidden) $('#welcome-status').textContent = notice;
    else showStatus(notice);
  }, 4500);
  try {
    const selected = await deskApi.pickVault();
    if (!selected) { diag('pick_cancelled'); return; }
    diag('pick_opened');
    await enter(selected);
  } catch (e) {
    diag('pick_error');
    if ($('#shell').hidden) $('#welcome-status').textContent = '無法開啟資料夾。請確認資料夾可讀寫，或複製診斷記錄。';
    else showStatus(errorText(e), true);
  } finally {
    clearTimeout(waiting);
    if ($('#welcome-status').textContent === notice) $('#welcome-status').textContent = '';
    if ($('#status').textContent === notice) showStatus('');
    buttonEl.disabled = false;
  }
}

// ---------- 使用者（每人一個資料夾） ----------
const baseName = root => String(root || '').split(/[\\/]/).filter(Boolean).pop() || String(root || '');
const userLabel = (name, root) => name || baseName(root);
const userHue = name => { let h = 0; for (const c of name || '') h = (h * 31 + c.codePointAt(0)) % 360; return String(h); };
function avatar(name, cls = 'avatar') {
  const a = el('span', [...(name || '?')][0], cls);
  a.style.setProperty('--hue', userHue(name));
  a.setAttribute('aria-hidden', 'true');
  return a;
}

function paintUser() {
  const name = userLabel(state.userName, state.root);
  $('#user-name').textContent = name;
  const a = $('#user-avatar');
  a.textContent = [...name][0] || '?';
  a.style.setProperty('--hue', userHue(name));
  $('#user-switch').title = `切換使用者（目前資料夾：${state.root}）`;
}

async function userMenu(anchor) {
  let list = [];
  try { list = await deskApi.recentVaults(); } catch {}
  const r = anchor.getBoundingClientRect();
  showCtx([
    ...list.map(u => ({label: userLabel(u.name, u.root), hint: u.current ? '使用中' : u.exists ? '' : '找不到資料夾',
      disabled: u.current || !u.exists || state.busyAI, run: () => switchUser(u.index)})),
    'sep',
    state.userName ? null : {label: '替目前的使用者命名…', run: () => nameUser()},
    {label: '＋ 新增使用者…', disabled: state.busyAI, run: () => addUser(anchor)},
    {label: '管理使用者…', run: () => openSettings('folder')},
  ], r.left, r.bottom + 4, anchor);
}

async function switchUser(index) {
  if (state.busyAI) { showStatus('AI 還在處理中，完成後再切換使用者。', true); return; }
  const selected = await deskApi.openRecentVault(index);
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  diag('user_switched');
  await enter(selected);
}

/** Opens Settings → 使用者 with the name field focused. */
function nameUser(message = '') {
  settingsUI.focusName = true;
  openSettings('folder');
  if (message) settingsStatus(message);
}

/** A new person = a new (or someone's existing) folder, then ask for a name. */
async function addUser(btn) {
  const before = state.root;
  await choose(btn);
  if (state.root && state.root !== before && !state.userName) nameUser('已新增。替這位使用者取個名字，切換時比較好認。');
}

/** Startup: when asked to, show everyone's card instead of opening the last folder. */
async function showUserPick() {
  let list = [];
  try { list = (await deskApi.recentVaults()).filter(u => u.exists); } catch { return false; }
  if (list.length < 2) return false;
  const box = $('#user-pick');
  const lock = on => { for (const b of box.querySelectorAll('button')) b.disabled = on; $('#pick-first').disabled = on; };
  const cards = list.map(u => {
    const label = userLabel(u.name, u.root);
    const b = button('', async () => {
      lock(true);
      $('#welcome-status').textContent = '';
      try { const selected = await deskApi.openRecentVault(u.index); diag('user_pick_opened'); await enter(selected); }
      catch (e) { $('#welcome-status').textContent = errorText(e); lock(false); }
    }, 'user-card');
    b.append(avatar(label, 'avatar big'), el('strong', label));
    b.title = u.root;
    return b;
  });
  const ask = checkOf(true, v => { deskApi.setAskOnStart(v).catch(() => {}); }, '每次啟動都先選擇使用者');
  box.replaceChildren(el('h2', '要開啟誰的保單？'), item('div', 'user-cards', ...cards), ask);
  $('#welcome-intro').hidden = true;
  const first = $('#pick-first');
  first.textContent = '開啟其他資料夾…';
  first.classList.remove('primary');
  box.hidden = false;
  cards[0].focus();
  diag('user_pick_shown');
  return true;
}

function pageHead(title, line, action, cls = 'page-head') {
  const wrap = item('header', cls, item('div', '', el('h1', title), el('p', line, 'muted')));
  if (action) wrap.append(action);
  return wrap;
}
function renderOverview() {
  const today = nextDay(new Date());
  const active = state.policies.filter(p => p.status === '生效中');
  const open = state.claims.filter(c => c.status !== '已結案');
  const reminders = active.flatMap(p => [
    {p, kind: '繳費', date: p.nextPayment}, {p, kind: '到期', date: p.expiry},
  ]).filter(r => r.date).map(r => ({...r, days: (Date.parse(r.date) - today) / 86400000}))
    .filter(r => Number.isInteger(r.days) && r.days >= -prefs.remindDays && r.days <= prefs.remindDays).sort((a,b) => a.days - b.days);
  const counts = item('div', 'stats', ...[[active.length, '生效中保單'], [reminders.length, '近期或逾期提醒'], [open.length, '未結案理賠']].map(([n,t]) =>
    item('div', 'card stat', el('strong', String(n)), el('span', t))));
  const deadlineList = el('ul', '', 'rows');
  for (const r of reminders) deadlineList.append(ctx(item('li', '',
    item('div', '', el('strong', r.p.name), el('small', [r.p.member, r.kind, r.date].join(' · '))),
    el('span', r.days < 0 ? `逾期 ${-r.days} 天` : r.days === 0 ? '今天' : `${r.days} 天後`, r.days <= prefs.warnDays ? 'pill warn' : 'pill neutral')),
    () => [{label: '開啟保單', run: () => openDrawer(mainOf(r.p) ? r.p.parentId : r.p.id)}, {label: '編輯', run: () => openEditor('policies', r.p)}]));
  const claimList = el('ul', '', 'rows');
  for (const claim of open) claimList.append(item('li', '', item('div', '',
    el('strong', claim.title), el('small', claim.nextAction || '未填寫下一步')),
    el('span', claim.status, claim.status === '待補件' ? 'pill warn' : 'pill neutral')));
  return [
    pageHead('家庭保障總覽', '保單、繳費、到期和理賠，一次看清楚。', button('＋ 新增保單', () => openEditor('policies'), 'primary'), 'hero'),
    counts, item('div', 'panels',
      item('section', 'panel', el('h2','繳費與到期'), el('p','顯示前後 30 天內的日期，不會主動發出通知。','muted'), reminders.length ? deadlineList : empty('沒有近期或最近逾期的期限。')),
      item('section', 'panel', el('h2','待處理理賠'), open.length ? claimList : empty('沒有待處理的理賠。'))),
  ];
}

function rowActions(kind, r) {
  const actions = item('div','actions', button('編輯', () => openEditor(kind, r)), button('刪除', () => confirmDelete(kind, r)));
  if (kind === 'policies' && !r.parentId) {
    actions.prepend(button('＋附約', () => openEditor('policies', null, null, [],
      {parentId: r.id, member: r.member, insurer: r.insurer, holder: r.holder, agent: r.agent, frequency: r.frequency, status: '生效中'})));
  }
  if (kind === 'policies' && typeof deskApi?.listPhotos === 'function') {
    actions.prepend(button('附件', () => openPhotos(r)));
  }
  if (kind === 'policies' && typeof deskApi?.prepareAI === 'function') {
    const fill = button('補齊欄位', () => fillFromDocs(r), 'ghost');
    fill.title = '請 AI 讀這張保單的文字版，列出可以補上或更正的欄位，由你逐項勾選';
    actions.prepend(fill);
    const ask = button('✦ 問 AI', () => askAbout(r), 'ask-ai');
    ask.title = '只針對這張保單（含主約／附約）問 AI';
    actions.prepend(ask);
  }
  if (kind === 'policies' && typeof deskApi?.openPolicyFolder === 'function') {
    actions.prepend(button('開啟資料夾', async () => {
      try { if (!await deskApi.openPolicyFolder(r.id)) showStatus('找不到這張保單的資料夾。', true); }
      catch (e) { showStatus(errorText(e), true); }
    }));
  }
  return actions;
}
// ---------- 保單清單：大卡／小卡／清單，可依成員分組 ----------
const VIEWS = [['large', '大卡'], ['small', '小卡'], ['table', '清單']];
const listUI = {view: 'large', byMember: false, sort: {key: '', dir: 1}, collapsed: new Set(), drawer: null};
try {
  const v = localStorage.getItem('policyView'); if (VIEWS.some(([k]) => k === v)) listUI.view = v;
  listUI.byMember = localStorage.getItem('policyByMember') === '1';
} catch {}
const remember = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const money = p => p.premium == null ? '未填' : twd.format(p.premium);
/** 壽險的身故受益人寫明「未指定／法定繼承」時提醒。 */
const noBeneficiary = p => isLife(p) && /未指定|未填|法定繼承/.test(p.beneficiary || '');
const statusPill = p => el('span', p.status, p.status === '生效中' ? 'pill' : 'pill neutral');
// 資料完整度: 空白＝待整理
const PROGRESS = ['待整理', '整理中', '已完成'];
const PROGRESS_CLS = {待整理: 'todo', 整理中: 'doing', 已完成: 'done'};
const progressOf = p => PROGRESS.includes(p.progress) ? p.progress : '待整理';
const progressPill = p => { const s = el('span', progressOf(p), 'pill prog prog-' + PROGRESS_CLS[progressOf(p)]); s.title = '資料完整度'; return s; };
// ---------- 保險公司／保險員的顏色 ----------
const HUES = 8;
const WHO = {insurer: '保險公司', agent: '保險員'};
let prefsReady = false;
/** Gives every new insurer / agent a colour slot (the most-used first) and keeps old ones. */
function assignColors() {
  if (!prefsReady || !state.policies.length || typeof deskApi?.savePrefs !== 'function') return;
  const colors = {insurer: {...(prefs.colors?.insurer || {})}, agent: {...(prefs.colors?.agent || {})}};
  let changed = false;
  for (const kind of Object.keys(WHO)) {
    const map = colors[kind], count = new Map();
    for (const p of state.policies) { const n = (p[kind] || '').trim(); if (n) count.set(n, (count.get(n) || 0) + 1); }
    const fresh = [...count].filter(([n]) => !Object.hasOwn(map, n))
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hant'));
    for (const [n] of fresh) {
      const used = Array(HUES).fill(0);
      for (const i of Object.values(map)) if (i >= 0 && i < HUES) used[i]++;
      map[n] = used.indexOf(Math.min(...used));
      changed = true;
    }
  }
  if (changed) savePrefs({colors});
}
const hueOf = (kind, name) => { const i = prefs.colors?.[kind]?.[name]; return Number.isInteger(i) && i >= 0 && i < HUES ? i : 0; };
/** A coloured insurer chip or agent dot; a click shows only that one's policies. */
function whoTag(kind, name, focusable = true) {
  if (!name) return el('span', '—', 'fact-muted');
  const active = state.pick?.kind === kind && state.pick.name === name;
  const t = el('span', name, `${kind === 'insurer' ? 'co-chip' : 'ag-dot'} hue-${hueOf(kind, name)}${active ? ' active' : ''}`);
  t.setAttribute('role', 'button');
  if (focusable) t.tabIndex = 0;
  t.title = active ? '再點一次取消篩選' : `只顯示${WHO[kind]}「${name}」的保單`;
  const go = ev => { ev.stopPropagation(); ev.preventDefault(); pickFilter(kind, name); };
  t.addEventListener('click', go);
  t.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') go(ev); });
  return t;
}
function pickFilter(kind, name) {
  const same = state.pick?.kind === kind && state.pick.name === name;
  state.pick = same ? null : {kind, name};
  const d = dialog('policy-drawer');
  if (d.open) { listUI.drawer = null; d.close(); }
  state.page = 'policies';
  render();
}

/** 清單裡直接改資料完整度的下拉。 */
function progressSelect(p) {
  const s = el('select', '', 'prog-select prog-' + PROGRESS_CLS[progressOf(p)]);
  for (const v of PROGRESS) { const o = el('option', v); o.value = v; s.append(o); }
  s.value = progressOf(p);
  s.setAttribute('aria-label', `${p.name} 的資料完整度`);
  s.title = '資料是否都已輸入完全';
  for (const t of ['click', 'keydown']) s.addEventListener(t, ev => ev.stopPropagation());
  s.addEventListener('change', () => { s.disabled = true; setPolicy(p, {progress: s.value}, `「${p.name}」資料完整度改為「${s.value}」。`); });
  return s;
}
const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const addYears = (date, n) => `${Number(date.slice(0, 4)) + n}${date.slice(4)}`;
/** 保障型態: 一年一約／定期／終身; guessed from the name (marked) when not filled in. */
function termInfo(p) {
  const guess = !p.term && /終身/.test(p.name) ? '終身' : !p.term && /一年/.test(p.name) ? '一年一約' : '';
  const term = p.term || guess;
  const mark = guess ? '？' : '';
  if (term === '終身') return {label: '終身' + mark, cls: 'term life', guess, sort: '9999-終身'};
  if (term === '一年一約') return {label: '一年一約' + mark, cls: 'term yearly', guess, sort: '0000-' + (p.expiry || '')};
  if (p.expiry) return {label: `至 ${p.expiry}`, cls: 'term', guess, sort: p.expiry};
  return {label: term || '—', cls: 'term', guess, sort: '5000'};
}
/** 繳費: when the premiums are fully paid. */
function payInfo(p) {
  if (p.frequency === '躉繳') return {label: '已繳清（躉繳）', cls: 'paid done', sort: '0000'};
  if ((p.term || termInfo(p).guess) === '一年一約') return {label: '每年續繳', cls: 'paid yearly', sort: '9998'};
  if (p.payYears && p.startDate) {
    const end = addYears(p.startDate, Math.ceil(p.payYears));
    if (end <= localToday()) return {label: `已繳清 ${end.slice(0, 4)}`, cls: 'paid done', sort: end, end};
    const left = Math.ceil((Date.parse(end) - Date.now()) / (365.25 * 86400000));
    return {label: `繳至 ${end.slice(0, 7)}（剩 ${left} 年）`, cls: 'paid', sort: end, end};
  }
  if (p.payYears) return {label: `${p.payYears} 年期（缺生效日）`, cls: 'paid', sort: '9000'};
  return {label: '—', cls: 'paid', sort: '9999'};
}
const isLife = p => p.type === '壽險';
const twd0 = new Intl.NumberFormat('zh-TW', {style: 'currency', currency: 'TWD', maximumFractionDigits: 0});
/** 保單年度（第 1 年起算），以契約生效日為準。 */
function policyYear(start, now = new Date()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(start || '');
  if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const years = now.getFullYear() - y - ((now.getMonth() + 1 < mo || (now.getMonth() + 1 === mo && now.getDate() < d)) ? 1 : 0);
  return years >= 0 ? years + 1 : null;
}
/** 依保單價值表算出今年（本保單年度末）的保險金額與解約金。 */
function valueNow(p) {
  const t = !p.parentId && state.values?.[p.id];
  const year = t && policyYear(p.startDate);
  if (!t || !year || !Array.isArray(t.rows) || !Array.isArray(t.columns)) return null;
  const row = t.rows.find(r => r[0] === year) || (year > t.rows.at(-1)?.[0] ? t.rows.at(-1) : null);
  const sumIdx = t.columns.findIndex(c => /保險金額/.test(c) && !/減額|繳清/.test(c));
  const cashIdx = t.columns.findIndex(c => /解約金|解約退還金/.test(c));
  if (!row || cashIdx < 0) return null;
  const val = i => (i >= 0 && Number.isFinite(row[i + 1]) ? row[i + 1] : null);
  return {year, sum: val(sumIdx), cash: val(cashIdx), doc: String(t.doc || ''), table: t, sumIdx, cashIdx};
}
/** 到本保單年度為止大約繳了多少保費（依保費 × 已繳期數估算）。 */
function paidSoFar(p, year) {
  if (p.premium == null || !year) return null;
  if (p.frequency === '躉繳') return p.premium;
  const per = PER_YEAR[p.frequency];
  if (!per) return null;
  return p.premium * per * (p.payYears ? Math.min(year, p.payYears) : year);
}
const curSum = p => valueNow(p)?.sum ?? p.sumAssured;
const sumText = p => curSum(p) == null ? '' : twd0.format(curSum(p));
/** 抽屜裡的保單價值曲線：保險金額、解約金、已繳保費，標出今年。 */
function valueChart(p) {
  const v = valueNow(p);
  if (!v) return '';
  const rows = v.table.rows, W = 640, H = 220, L = 64, R = 12, T = 14, B = 28;
  const series = [[v.sumIdx, '保險金額', 'vc-sum'], [v.cashIdx, '解約金', 'vc-cash']].filter(([i]) => i >= 0);
  const paid = rows.map(r => paidSoFar(p, r[0]));
  const max = Math.max(1, ...rows.flatMap(r => series.map(([i]) => r[i + 1] || 0)), ...paid.filter(Number.isFinite));
  const x = yr => L + (W - L - R) * (yr - 1) / Math.max(1, rows.at(-1)[0] - 1);
  const y = n => T + (H - T - B) * (1 - n / max);
  const ns = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs, text) => { const e = document.createElementNS(ns, tag); for (const [k, val] of Object.entries(attrs)) e.setAttribute(k, val); if (text) e.textContent = text; return e; };
  const svg = svgEl('svg', {viewBox: `0 0 ${W} ${H}`, class: 'value-chart', role: 'img', 'aria-label': `${p.name} 保單價值曲線`});
  for (const f of [0, .5, 1]) {
    svg.append(svgEl('line', {x1: L, x2: W - R, y1: y(max * f), y2: y(max * f), class: 'vc-grid'}));
    svg.append(svgEl('text', {x: L - 6, y: y(max * f) + 4, class: 'vc-axis', 'text-anchor': 'end'}, (max * f / 10000).toFixed(0) + ' 萬'));
  }
  const last = rows.at(-1)[0];
  for (const yr of [1, Math.round(last / 2), last]) svg.append(svgEl('text', {x: x(yr), y: H - 8, class: 'vc-axis', 'text-anchor': yr === 1 ? 'start' : yr === last ? 'end' : 'middle'}, `第${yr}年`));
  const line = (vals, cls) => svg.append(svgEl('polyline', {points: rows.map((r, k) => Number.isFinite(vals[k]) ? `${x(r[0]).toFixed(1)},${y(vals[k]).toFixed(1)}` : '').filter(Boolean).join(' '), class: cls}));
  if (paid.some(Number.isFinite)) line(paid, 'vc-paid');
  for (const [i, , cls] of series) line(rows.map(r => r[i + 1]), cls);
  svg.append(svgEl('line', {x1: x(v.year), x2: x(v.year), y1: T, y2: H - B, class: 'vc-now'}));
  svg.append(svgEl('text', {x: x(v.year) + 4, y: T + 10, class: 'vc-axis'}, '今年'));
  const legend = item('div', 'vc-legend', ...series.map(([, name, cls]) => el('span', name, 'vc-key ' + cls)), paid.some(Number.isFinite) ? el('span', '已繳保費（估算）', 'vc-key vc-paid') : '');
  // 滑鼠移到圖上（或用方向鍵）顯示該保單年度的每一欄數值。
  const guide = svgEl('line', {y1: T, y2: H - B, class: 'vc-guide', visibility: 'hidden'});
  const dots = [...(paid.some(Number.isFinite) ? [[null, 'vc-paid']] : []), ...series.map(([i, , cls]) => [i, cls])]
    .map(([i, cls]) => [i, svgEl('circle', {r: 4, class: 'vc-dot ' + cls, visibility: 'hidden'})]);
  svg.append(guide, ...dots.map(([, c]) => c));
  const tip = el('div', '', 'vc-tip'); tip.hidden = true; tip.setAttribute('role', 'status');
  const plot = item('div', 'vc-plot', svg, tip);
  const span = yr => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(p.startDate || '');
    if (!m) return '';
    const from = new Date(+m[1] + yr - 1, +m[2] - 1, +m[3]), to = new Date(+m[1] + yr, +m[2] - 1, +m[3] - 1);
    const f = d => `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
    return `${f(from)}–${f(to)}`;
  };
  let at = -1;
  const show = k => {
    k = Math.max(0, Math.min(rows.length - 1, k));
    at = k;
    const r = rows[k], yr = r[0], px = x(yr);
    guide.setAttribute('x1', px); guide.setAttribute('x2', px); guide.setAttribute('visibility', 'visible');
    for (const [i, c] of dots) {
      const val = i == null ? paid[k] : r[i + 1];
      if (Number.isFinite(val)) { c.setAttribute('cx', px); c.setAttribute('cy', y(val)); c.setAttribute('visibility', 'visible'); }
      else c.setAttribute('visibility', 'hidden');
    }
    // 主線（保額、解約金）一定顯示；其他欄位是 0 或空白就略過。「年限／期間」類不是金額。
    const lines = v.table.columns.map((c, i) => [c, r[i + 1], i === v.sumIdx ? 'vc-sum' : i === v.cashIdx ? 'vc-cash' : ''])
      .filter(([, val, cls]) => Number.isFinite(val) && (cls || val !== 0))
      .map(([c, val, cls]) => [c.replace(/^年度末/, ''), /年限|期間|年數|天數/.test(c) ? String(val) : twd0.format(val), cls]);
    const cash = r[v.cashIdx + 1];
    tip.replaceChildren(
      item('div', 'vc-tip-head', el('strong', `第 ${yr} 保單年度${yr === v.year ? '（今年）' : ''}`), span(yr) ? el('small', span(yr)) : ''),
      ...lines.map(([c, val, cls]) => item('div', 'vc-tip-row', el('span', c, cls ? 'vc-key ' + cls : ''), el('b', val))),
      Number.isFinite(paid[k]) ? item('div', 'vc-tip-row', el('span', '已繳保費（估算）', 'vc-key vc-paid'), el('b', twd0.format(paid[k]))) : '',
      Number.isFinite(paid[k]) && paid[k] > 0 && Number.isFinite(cash) ? item('div', 'vc-tip-row vc-tip-ratio', el('span', '解約金 ÷ 已繳'), el('b', Math.round(cash / paid[k] * 100) + '%')) : '');
    tip.hidden = false;
    const left = px / W * 100;
    tip.style.left = left + '%';
    tip.classList.toggle('flip', left > 55);
  };
  const hide = () => { at = -1; tip.hidden = true; guide.setAttribute('visibility', 'hidden'); for (const [, c] of dots) c.setAttribute('visibility', 'hidden'); };
  const nearest = clientX => {
    const box = svg.getBoundingClientRect();
    const yr = 1 + ((clientX - box.left) * W / box.width - L) / (W - L - R) * Math.max(1, last - 1);
    let best = 0;
    rows.forEach((r, k) => { if (Math.abs(r[0] - yr) < Math.abs(rows[best][0] - yr)) best = k; });
    return best;
  };
  svg.addEventListener('pointermove', e => show(nearest(e.clientX)));
  svg.addEventListener('pointerleave', () => { if (document.activeElement !== svg) hide(); });
  svg.tabIndex = 0;
  svg.setAttribute('aria-label', `${p.name} 保單價值曲線；用左右方向鍵查看每年數值`);
  svg.addEventListener('focus', () => show(at >= 0 ? at : Math.max(0, rows.findIndex(r => r[0] === v.year))));
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', e => {
    const step = {ArrowLeft: -1, ArrowRight: 1, PageDown: 5, PageUp: -5}[e.key];
    if (step) { e.preventDefault(); show((at < 0 ? 0 : at) + step); }
    else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); show(e.key === 'Home' ? 0 : rows.length - 1); }
    else if (e.key === 'Escape' && at >= 0) { e.stopPropagation(); hide(); }
  });
  return item('section', 'value-box', el('h3', '保單價值（依附件「' + v.doc.replace(/\.md$/, '') + '」）'), legend, plot,
    el('small', '數值取自保單價值表的「年度末」金額；已繳保費依「保費 × 已繳期數」估算，實際以保險公司為準。', 'muted'));
}
const chip = x => x.label === '—' ? el('span', '—', 'fact-muted') : el('span', x.label, x.cls);
const shortType = t => ({醫療險: '醫', 壽險: '壽', 意外險: '意', 車險: '車', 其他: '他'})[t] || '他';

/** Long text shown on two lines; a click expands it. */
function clamp(text) {
  const s = el('small', text, 'preserve clamp');
  s.title = '點一下展開／收合';
  s.addEventListener('click', () => s.classList.toggle('open'));
  return s;
}

/** The full card: every field, riders and actions (大卡 and the detail drawer). */
function policyCard(p, riders) {
  const e = item('article','record policy-card',
    item('div','record-head',
      item('div','title-line', riders.length ? el('span','主約','role-tag') : '', el('h2',p.name)), item('div','head-pills', progressPill(p), statusPill(p))),
    item('p', 'co-line', whoTag('insurer', p.insurer), [p.type,p.policyNumber].filter(Boolean).map(t => ' · ' + t).join('')),
    item('small', 'who-line', [`被保險人：${p.member}`, p.holder ? `要保人：${p.holder}` : ''].filter(Boolean).join('　'),
      ...(p.agent ? ['　保險員：', whoTag('agent', p.agent)] : [])),
    el('small', `每期保費：${money(p)} · ${p.frequency}`),
    el('small', `下次繳費：${p.nextPayment || '未填'}　保障到期：${p.expiry || '未填'}`));
  const t = termInfo(p), pay = payInfo(p);
  const facts = item('div', 'fact-row', el('span', '保障 ' + t.label, t.cls), el('span', pay.label === '—' ? '繳費期未填' : pay.label, pay.cls));
  if (t.guess) facts.firstChild.title = '依保單名稱推測，請到「編輯」填入保障型態';
  const now = valueNow(p);
  if (curSum(p) != null) {
    const s = el('span', `${now?.sum != null ? '今年' : ''}${isLife(p) ? '身故保額' : '保額'} ${sumText(p)}`, isLife(p) ? 'sum life' : 'sum');
    if (now?.sum != null) s.title = `第 ${now.year} 保單年度末的保險金額（基本保額 ${p.sumAssured == null ? '未填' : twd0.format(p.sumAssured)}），取自「${now.doc}」的保單價值表`;
    facts.append(s);
  }
  if (now?.cash != null) {
    const c = el('span', `解約金 ${twd0.format(now.cash)}`, 'sum cash');
    c.title = `第 ${now.year} 保單年度末的解約金，取自「${now.doc}」`;
    facts.append(c);
  }
  if (p.startDate) facts.append(el('span', `生效 ${p.startDate}`, 'fact-muted'));
  if (noBeneficiary(p)) { const w = el('span', '⚠ 受益人未指定', 'pill warn'); w.title = '身故受益人未指定，將依法定繼承順序給付；如需指定請洽保險公司辦理變更。'; facts.append(w); }
  e.insertBefore(facts, e.children[3]);
  e.dataset.type = p.type;
  ctx(e, () => policyMenu(p));
  const paid = now && paidSoFar(p, now.year);
  if (now?.cash != null && paid) e.append(el('small', `第 ${now.year} 保單年度 · 已繳保費約 ${twd0.format(paid)}（估算）· 解約金為已繳的 ${Math.round(now.cash / paid * 100)}%`, 'value-line'));
  const extra = [p.beneficiary ? `受益人：${p.beneficiary}` : '', p.rate != null ? `預定利率：${p.rate}%` : ''].filter(Boolean);
  if (extra.length) e.append(el('small', extra.join('　')));
  if (p.contacts) e.append(el('small', '☎ ' + p.contacts, 'contacts-line'));
  if (p.location) e.append(clamp(`人工備註：${p.location}`));
  if (p.notes) e.append(clamp(`AI 備註：${p.notes}`));
  if (riders.length) {
    const ul = el('ul','','rider-list');
    for (const r of riders) {
      const li = item('li','rider',
        item('div','rider-main', el('span','附約','role-tag rider-tag'), el('strong', r.name),
          r.status !== '生效中' ? el('span', r.status, 'pill neutral') : ''),
        el('small', [r.type, r.premium == null ? '' : `${twd.format(r.premium)} ${r.frequency}`, r.policyNumber,
          r.member !== p.member ? `被保險人：${r.member}` : '', termInfo(r).label !== '—' ? termInfo(r).label : '',
          r.sumAssured != null ? `保額 ${sumText(r)}` : ''].filter(Boolean).join(' · ')),
        item('div','rider-actions', button('編輯', () => openEditor('policies', r)), button('刪除', () => confirmDelete('policies', r))));
      li.dataset.type = r.type;
      ctx(li, () => riderMenu(r));
      if (r.notes) li.title = 'AI 備註：' + r.notes;
      ul.append(li);
    }
    e.append(ul);
    const total = yearly([p, ...riders]);
    if (total) e.append(el('small', `主約＋${riders.length} 張附約，年化保費合計約 ${twd.format(total)}（躉繳不計）`, 'rider-total'));
  }
  e.append(rowActions('policies',p));
  return e;
}

/** 小卡: the key facts; a click opens the detail drawer. */
function smallCard(p, riders) {
  const c = item('button','mini-card',
    item('div','mini-head', el('span', p.type, 'type-chip'), item('span','head-pills', progressPill(p), statusPill(p))),
    el('strong', p.name, 'mini-name'),
    item('small', 'co-line', whoTag('insurer', p.insurer, false), ' · ' + p.member),
    p.agent ? item('small', 'mini-agent', whoTag('agent', p.agent, false)) : '',
    el('small', [p.premium == null ? '' : `${money(p)} ${p.frequency}`, p.expiry ? `到期 ${p.expiry.slice(0, 4)}` : ''].filter(Boolean).join(' · ') || '保費、到期未填'),
    item('div', 'fact-row', ...[termInfo(p), payInfo(p)].filter(x => x.label !== '—').map(x => el('span', x.label, x.cls)),
      isLife(p) && curSum(p) != null ? el('span', '身故 ' + sumText(p), 'sum life') : ''),
    riders.length ? el('small', `＋${riders.length} 附約`, 'mini-riders') : '');
  c.type = 'button';
  c.dataset.type = p.type;
  ctx(c, () => policyMenu(p));
  c.title = '點一下查看詳情與操作';
  c.addEventListener('click', () => openDrawer(p.id));
  return c;
}

const lifeSum = gs => gs.flatMap(g => [g.m, ...g.riders]).filter(p => isLife(p) && p.status === '生效中')
  .reduce((n, p) => n + (curSum(p) || 0), 0);
const COLUMNS = [
  ['type', '險種', p => p.type, ''], ['name', '保單名稱', p => p.name, ''], ['member', '被保險人', p => p.member, ''],
  ['insurer', '公司', p => p.insurer, 'col-wide'], ['agent', '保險員', p => p.agent || '', 'col-wide'], ['term', '保障', p => termInfo(p).sort, ''],
  ['pay', '繳費', p => payInfo(p).sort, ''], ['sum', '保額', p => curSum(p) ?? -1, 'num'],
  ['premium', '保費／期', p => p.premium ?? -1, 'num col-mid'], ['status', '狀態', p => p.status, 'col-wide'],
  ['progress', '資料完整度', p => PROGRESS.indexOf(progressOf(p)), 'col-wide'],
];

/** 清單: one row per policy, riders indented under their main policy. */
function policyTable(sections) {
  const head = el('tr');
  for (const [key, label, , cls] of COLUMNS) {
    const th = el('th', '', cls);
    const sorted = listUI.sort.key === key;
    const b = button(label + (sorted ? (listUI.sort.dir > 0 ? ' ▲' : ' ▼') : ''), () => {
      listUI.sort = sorted ? {key, dir: -listUI.sort.dir} : {key, dir: 1};
      render();
    }, 'th-sort');
    if (sorted) th.setAttribute('aria-sort', listUI.sort.dir > 0 ? 'ascending' : 'descending');
    th.append(b); head.append(th);
  }
  head.append(el('th', '', 'col-menu'));
  const body = el('tbody');
  const row = (p, rider, riders) => {
    const tr = el('tr', '', rider ? 'rider-row' : 'main-row');
    tr.dataset.type = p.type;
    ctx(tr, () => policyMenu(p));
    const typeCell = item('td', 'type-cell', el('span', shortType(p.type), 'type-dot'));
    typeCell.title = p.type;
    const nameCell = el('td', '', 'name-cell');
    if (!rider && riders.length) {
      const open = !listUI.collapsed.has(p.id);
      const t = button(open ? '▾' : '▸', ev => { ev.stopPropagation(); open ? listUI.collapsed.add(p.id) : listUI.collapsed.delete(p.id); render(); }, 'twisty');
      t.setAttribute('aria-label', open ? '收合附約' : '展開附約');
      t.setAttribute('aria-expanded', String(open));
      nameCell.append(t);
    } else if (rider) nameCell.append(el('span', '↳', 'rider-arrow'));
    nameCell.append(el('span', p.name, 'cell-name'));
    if (!rider && riders.length) nameCell.append(el('span', `主約 · ${riders.length} 附約`, 'role-tag'));
    const menu = item('details', 'row-menu', el('summary', '⋯'));
    menu.querySelector('summary').setAttribute('aria-label', '更多操作');
    menu.append(rider ? item('div', 'actions', button('編輯', () => openEditor('policies', p)), button('刪除', () => confirmDelete('policies', p)))
      : rowActions('policies', p));
    menu.addEventListener('click', ev => ev.stopPropagation());
    tr.append(typeCell, nameCell, el('td', p.member), item('td', 'col-wide', whoTag('insurer', p.insurer)), item('td', 'col-wide', whoTag('agent', p.agent)),
      item('td', '', chip(termInfo(p))), item('td', '', chip(payInfo(p))),
      item('td', 'num', curSum(p) == null ? el('span', '—', 'fact-muted') : el('span', sumText(p), isLife(p) ? 'sum life' : 'sum')),
      el('td', p.premium == null ? '—' : `${twd0.format(p.premium)} ${p.frequency}`, 'num col-mid'),
      item('td', 'col-wide', statusPill(p)), item('td', 'col-wide', progressSelect(p)), item('td', 'col-menu', menu));
    if (termInfo(p).guess) tr.children[5].title = '依保單名稱推測，請到「編輯」填入保障型態';
    if (payInfo(p).end) tr.children[5].title = `${p.startDate} 生效，繳 ${p.payYears} 年`;
    tr.tabIndex = 0;
    const open = () => openDrawer(rider ? p.parentId : p.id);
    tr.addEventListener('click', open);
    tr.addEventListener('keydown', ev => { if (ev.key === 'Enter' && ev.target === tr) open(); });
    return tr;
  };
  for (const s of sections) {
    if (s.title) {
      const tr = el('tr', '', 'group-row');
      tr.append(item('td', '', el('strong', s.title), el('small', s.summary)));
      tr.firstChild.colSpan = COLUMNS.length + 1;
      body.append(tr);
    }
    for (const {m, riders} of s.groups) {
      body.append(row(m, false, riders));
      if (!listUI.collapsed.has(m.id)) for (const r of riders) body.append(row(r, true, []));
    }
  }
  return item('div', 'table-wrap', item('table', 'policy-table', item('thead', '', head), body));
}

/** Detail drawer for 小卡 and 清單: the full card. */
function openDrawer(id) {
  listUI.drawer = id;
  paintDrawer();
  const d = dialog('policy-drawer');
  if (!d.open) d.showModal();
}
function paintDrawer() {
  const d = dialog('policy-drawer');
  const p = state.policies.find(x => x.id === listUI.drawer);
  if (!p) { listUI.drawer = null; if (d.open) d.close(); return; }
  const card = policyCard(p, ridersOf(p.id));
  // Editing, attachments and delete open their own dialogs; step aside for them.
  card.addEventListener('click', ev => { if (ev.target.closest('button')) setTimeout(() => d.open && d.close()); });
  const related = notesFor(p);
  const notesBox = item('section', 'drawer-notes', el('h3', '相關筆記'),
    related.length ? item('div', 'drawer-note-list', ...related.map(n => button('📝 ' + n.title, () => { d.close(); openNote(n.id, 'preview'); })))
      : el('small', '還沒有筆記連結這張保單。在筆記裡輸入 @ 就能連結。', 'muted'),
    button('＋ 為這張保單寫筆記', () => { d.close(); state.page = 'notes'; createNote(`${p.name} 筆記`, `相關保單：${policyLink(p)}\n\n`); }, 'ghost'));
  const chart = valueChart(p);
  const chartHint = !chart && !p.parentId && (isLife(p) || p.term === '終身')
    ? item('p', 'help-hint', el('span', state.values?.[p.id] && !p.startDate ? '有保單價值表，填上「契約生效日」就會顯示價值曲線。' : '沒有看到保單價值曲線？'), helpLink('看說明', 'value', () => d.close()))
    : '';
  $('#drawer-body').replaceChildren(card, chart, chartHint, notesBox);
}

function renderPolicies() {
  const search = el('input');
  search.type = 'search';
  search.value = state.query;
  search.placeholder = '搜尋成員、保單、保險公司、保險員或保單號碼';
  search.setAttribute('aria-label','搜尋保單');
  const type = el('select');
  type.setAttribute('aria-label','篩選險種');
  for (const t of ['', ...opts.type]) { const o = el('option', t || '全部險種'); o.value = t; type.append(o); }
  type.value = state.filter;
  const prog = el('select');
  prog.setAttribute('aria-label','篩選資料完整度');
  for (const t of ['', ...PROGRESS]) { const o = el('option', t || '全部完整度'); o.value = t; prog.append(o); }
  prog.value = state.progressFilter || '';
  const views = item('div', 'segmented', ...VIEWS.map(([k, label]) => {
    const b = button(label, () => { listUI.view = k; remember('policyView', k); render(); });
    b.setAttribute('aria-pressed', String(listUI.view === k));
    return b;
  }));
  views.setAttribute('role', 'group'); views.setAttribute('aria-label', '檢視方式');
  const byMember = el('input'); byMember.type = 'checkbox'; byMember.checked = listUI.byMember;
  byMember.addEventListener('change', () => { listUI.byMember = byMember.checked; remember('policyByMember', byMember.checked ? '1' : '0'); render(); });
  const list = el('div');
  function filter() {
    const q = state.query.trim().toLocaleLowerCase();
    const hit = p => (!state.filter || p.type === state.filter) && (!state.progressFilter || progressOf(p) === state.progressFilter) &&
      (!state.pick || p[state.pick.kind] === state.pick.name) &&
      [p.name,p.member,p.insurer,p.type,p.holder,p.agent,p.policyNumber,p.beneficiary].some(t => t?.toLocaleLowerCase().includes(q));
    // A rider whose main policy is missing is shown on its own.
    let groups = state.policies.filter(p => !mainOf(p)).map(m => ({m, riders: ridersOf(m.id)}))
      .filter(g => hit(g.m) || g.riders.some(hit));
    if (!groups.length) { list.className = ''; list.replaceChildren(empty(q || state.filter || state.progressFilter || state.pick ? '沒有符合條件的保單。' : '尚未新增保單。')); return; }
    const {key, dir} = listUI.sort;
    const col = COLUMNS.find(c => c[0] === key);
    if (listUI.view === 'table' && col) {
      const val = col[2];
      groups = [...groups].sort((a, b) => { const x = val(a.m), y = val(b.m);
        return dir * (typeof x === 'number' ? x - y : String(x).localeCompare(String(y), 'zh-Hant')); });
    }
    let sections = [{title: '', summary: '', groups}];
    if (listUI.byMember) {
      const members = [...new Set(groups.map(g => g.m.member))].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
      sections = members.map(name => {
        const gs = groups.filter(g => g.m.member === name);
        const riders = gs.reduce((n, g) => n + g.riders.length, 0);
        const total = yearly(gs.flatMap(g => [g.m, ...g.riders]));
        return {title: name, groups: gs,
          summary: [`${gs.length} 張保單`, riders ? `${riders} 張附約` : '', total ? `年化保費約 ${twd.format(total)}` : '',
            lifeSum(gs) ? `壽險身故保額合計 ${twd0.format(lifeSum(gs))}` : ''].filter(Boolean).join(' · ')};
      });
    }
    if (listUI.view === 'table') { list.className = ''; list.replaceChildren(policyTable(sections)); return; }
    const make = listUI.view === 'small' ? smallCard : policyCard;
    const grid = gs => item('div', listUI.view === 'small' ? 'mini-grid' : 'record-list', ...gs.map(g => make(g.m, g.riders)));
    list.className = 'policy-sections';
    list.replaceChildren(...sections.map(s => s.title
      ? item('section', 'member-section', item('header', 'member-head', el('h2', s.title), el('small', s.summary)), grid(s.groups))
      : grid(s.groups)));
  }
  search.addEventListener('input', () => { state.query = search.value; filter(); });
  type.addEventListener('change', () => { state.filter = type.value; filter(); });
  prog.addEventListener('change', () => { state.progressFilter = prog.value; filter(); });
  filter();
  if (dialog('policy-drawer').open) paintDrawer();
  return [pageHead('保單清單','每張主約一個資料夾（成員 - 保單名稱），附約、照片與理賠都放在裡面；可用成員、公司、險種或保單號碼查找。',button('＋ 新增保單', () => openEditor('policies'),'primary')),
    item('div','filters',search,type,prog), item('div','view-bar', views, item('label','checkline',byMember,document.createTextNode('依成員分組')),
      state.pick ? item('span','pick-chip', `只看${WHO[state.pick.kind]}：`, whoTag(state.pick.kind, state.pick.name),
        button('✕ 取消', () => { state.pick = null; render(); }, 'ghost')) : ''), list];
}

function renderClaims() {
  return [
    pageHead('理賠追蹤','記錄案件狀態與下一步，不會替你送件。',
      state.policies.length ? button('＋ 新增理賠',() => openEditor('claims'),'primary') : button('＋ 先新增保單',() => openEditor('policies'),'primary')),
    state.claims.length ? item('div','record-list',...state.claims.map(c => {
      const p = state.policies.find(r => r.id === c.policyId);
      const e = item('article','record',item('div','record-head',el('h2',c.title),el('span',c.status,c.status==='待補件'?'pill warn':'pill neutral')),
        el('p', [p ? policyLabel(p) : '未找到保單', c.date || '未填日期'].join(' · ')),
        el('small', `下一步：${c.nextAction || '未填寫'}`, 'preserve'));
      if (c.notes) e.append(el('small', c.notes, 'preserve'));
      e.append(rowActions('claims',c));
      ctx(e, () => claimMenu(c));
      return e;
    })) : empty('尚未新增理賠。'),
  ];
}

function field(name, caption, value, config={}) {
  const {type='text', required=false, wide=false, choices, limit=120}=config;
  let f;
  if (choices) {
    f = el('select');
    for (let c of choices) {
      if (typeof c==='string') c = [c,c];
      const o = el('option',c[1]);
      o.value = c[0]; f.append(o);
    }
  } else if (type==='textarea') { f = el('textarea'); f.maxLength = limit; }
  else {
    f = el('input');
    f.type = type;
    if (type==='number') { f.min='0'; f.max='1000000000'; f.step='.01'; }
    if (type==='text') f.maxLength=limit;
  }
  f.name=name; f.required=required;
  if (value != null) f.value=String(value);
  return item('label',wide?'wide':'',document.createTextNode(caption),f);
}

/** The agent (保險員) named on the most policies, or ''. */
function commonAgent() {
  const n = new Map();
  for (const p of state.policies) if (p.agent) n.set(p.agent, (n.get(p.agent) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}

function openEditor(kind, record=null, draft=null, photos=[], preset=null) {
  const initial = kind === 'policies' ? {type:prefs.type||'醫療險', frequency:prefs.frequency||'年繳', status:'生效中', ...preset} : {policyId:state.policies[0]?.id,status:'準備中'};
  // Blank or uncertain extracted values stay blank; never silently guess an enum.
  const obj = draft ? Object.fromEntries(Object.entries(draft.policy ?? draft).filter(([k]) => k !== 'id' && k !== 'riders')) : record ?? initial;
  const draftRiders = kind === 'policies' && Array.isArray(draft?.riders) ? draft.riders.filter(r => r?.name) : [];
  // New policies start with the agent most policies already use.
  if (kind === 'policies' && !record && !obj.agent) obj.agent = prefs.agent || commonAgent();
  editing = {kind,id:record?.id,photos:draft && Array.isArray(photos) ? photos : [], riders: draftRiders.map(r => ({r, keep: true}))};
  const isRider = !!(obj.parentId);
  $('#record-title').textContent = draft ? '確認照片匯入草稿' :
    `${record ? '編輯' : '新增'}${kind==='policies' ? (isRider ? '附約' : '保單') : '理賠'}`;
  const F = (name, caption, config) => field(name, caption, obj[name], config);
  const E = (choices, name, caption) => field(name, caption, obj[name] ?? '', {required:true, choices:[['','請選擇'], ...choices]});
  const req={required:true};
  const hasRiders = !!record?.id && ridersOf(record.id).length > 0;
  const parentChoices = [['','（這是主約）'], ...state.policies.filter(p => !p.parentId && p.id !== record?.id).map(p => [p.id, `${p.member} · ${p.name}`])];
  const parentField = field('parentId', hasRiders ? '所屬主約（底下有附約，不能改成附約）' : '所屬主約', obj.parentId ?? '', {choices: parentChoices});
  if (hasRiders) parentField.querySelector('select').disabled = true;
  const fields = kind==='policies' ? [
    F('name','保單名稱',{...req,limit:160}), parentField, F('policyNumber','保單號碼',{limit:60}),
    F('member','被保險人（成員）',{...req,limit:80}), F('holder','要保人',{limit:80}), F('agent','保險員',{limit:80}),
    F('insurer','保險公司',req), E(opts.type,'type','險種'), F('premium','每期保費（NT$）',{type:'number'}),
    E(opts.frequency,'frequency','繳費頻率'),F('nextPayment','下次繳費日',{type:'date'}),
    field('term','保障型態',obj.term ?? '',{choices:[['','未填'],'一年一約','定期','終身']}), F('expiry','保障到期日（終身可不填）',{type:'date'}),
    F('startDate','契約生效日',{type:'date'}), F('payYears','繳費年期（年，例如 6、20）',{type:'number'}),
    F('sumAssured','保額（壽險＝身故理賠金額，NT$）',{type:'number'}), E(opts.policyStatus,'status','保單狀態'),
    field('progress','資料完整度',progressOf(obj),{choices:PROGRESS}),
    F('beneficiary','受益人（身故）',{limit:120}), F('rate','預定利率（%，例如 2.25）',{type:'number'}),
    F('contacts','客服／急難救援電話',{wide:true,limit:200}),
    F('location','人工備註',{type:'textarea',wide:true,limit:500}),
  ] : [F('title','案件名稱',{...req,wide:true,limit:160}),
    F('policyId','關聯保單',{...req,choices:state.policies.map(p=>[p.id,`${policyLabel(p)} · ${p.member}`])}),
    E(opts.claimStatus,'status','理賠狀態'),F('date','案件日期',{type:'date'}),F('nextAction','下一步',{wide:true,limit:500})];
  fields.push(F('notes',kind==='policies'?'AI 備註':'備註',{type:'textarea',wide:true,limit:2000}));
  if (editing.riders.length) {
    const box = item('fieldset','wide rider-drafts', el('legend',`照片中的附約（${editing.riders.length} 張，儲存主約後一起建立）`));
    for (const entry of editing.riders) {
      const c = el('input'); c.type = 'checkbox'; c.checked = true;
      c.addEventListener('change', () => entry.keep = c.checked);
      const r = entry.r;
      box.append(item('label','checkline', c, document.createTextNode(
        [r.name, r.type, r.premium == null ? '' : twd.format(r.premium) + (r.frequency ? ' ' + r.frequency : ''), r.policyNumber].filter(Boolean).join(' · '))));
    }
    box.append(el('small','建立後可在保單清單個別編輯。若這是附約自己的照片，先把上方「所屬主約」設好。','muted'));
    fields.push(box);
  }
  $('#record-fields').replaceChildren(...fields);
  $('#record-error').textContent='';
  const n=$('#draft-notice');
  n.hidden=!draft;
  const warnings = Array.isArray(draft?.warnings) ? draft.warnings.filter(w=>typeof w==='string') : [];
  n.textContent=draft ? ['這是 AI 草稿。請核對原圖；按「儲存」前不會改動檔案。', ...warnings].join(' ') : '';
  dialog('record-dialog').showModal();
}

async function saveRecord(event) {
  event.preventDefault();
  if (!editing) return;
  const {kind,id,photos,riders}=editing;
  const form=event.currentTarget;
  const submit=form.querySelector('button[type="submit"]');
  if (submit.disabled) return;
  submit.disabled=true;
  const record=Object.fromEntries([...new FormData(form)].map(([k,v])=>[k,v.trim()]));
  if (id) record.id=id;
  if (kind==='policies') for (const k of ['premium','payYears','sumAssured','rate']) record[k]=record[k] === '' || record[k] == null ? null : Number(record[k]);
  let saved;
  try {
    saved = await deskApi.save(kind,record);
  } catch (e) { $('#record-error').textContent=errorText(e); submit.disabled=false; return; }
  let photoNote = '';
  if (kind==='policies' && !id && photos?.length && saved?.id && typeof deskApi.attachPhotos==='function') {
    try { const names = await deskApi.attachPhotos(saved.id, photos); if (names?.length) photoNote = `已將 ${names.length} 張照片轉成 WebP 存進保單資料夾。`; }
    catch (e) { photoNote = '照片未能複製到保單資料夾：' + errorText(e); }
  }
  const keep = (riders || []).filter(x => x.keep).map(x => x.r);
  if (kind==='policies' && !id && keep.length && saved?.id) {
    // Riders hang under a main policy; if this draft itself became a rider, use its main policy.
    const main = saved.parentId ? state.policies.find(p => p.id === saved.parentId) : saved;
    try { const names = main ? await saveRiders(main, keep) : []; photoNote += ` 已建立 ${names.length} 張附約。`; }
    catch (e) { photoNote += ' 附約未全部建立：' + errorText(e); }
  }
  editing=null; submit.disabled=false;
  if (dialog('record-dialog').open) dialog('record-dialog').close();
  try {
    await reload();
    if (state.page!=='ai') state.page=kind;
    render(); showStatus('已儲存 Markdown。' + photoNote);
  } catch (e) { showStatus('已寫入，但重新讀取時出錯：'+errorText(e),true); }
}

function confirmDelete(kind, r) {
  if (kind==='policies' && state.claims.some(c=>c.policyId===r.id)) {
    showStatus('這張保單仍有關聯理賠。請先刪除理賠紀錄或改為關聯其他保單。',true);
    return;
  }
  const riders = kind==='policies' ? ridersOf(r.id) : [];
  removing={kind,id:r.id,riders};
  $('#delete-text').textContent=`「${titleOf(kind,r)}」會移到「最近刪除」，30 天內可以還原。` +
    (riders.length ? `它有 ${riders.length} 張附約（${riders.map(x=>x.name).join('、')}）：可以一起刪除，或把附約改成獨立保單後只刪主約。` : '');
  $('#delete-confirmed').textContent = riders.length ? '連同附約一起刪除' : '刪除紀錄';
  $('#delete-detach').hidden = !riders.length;
  $('#delete-error').textContent='';
  dialog('delete-dialog').showModal();
}
async function deleteRecord(event) {
  if (!removing) return;
  const b=event.currentTarget; b.disabled=true;
  const {kind,id,riders=[]}=removing;
  const detach = b.id === 'delete-detach';
  try {
    for (const r of riders) {
      if (detach) await deskApi.save('policies', {...r, parentId: ''});
      else await deskApi.remove('policies', r.id);
    }
    await deskApi.remove(kind,id);
    removing=null;
    dialog('delete-dialog').close();
    await reload(); render(); showStatus(TRASH_NOTE);
  } catch (e) {
    if (dialog('delete-dialog').open) $('#delete-error').textContent=errorText(e);
    else showStatus('已刪除，但重新讀取時出錯：'+errorText(e),true);
  } finally { b.disabled=false; }
}

const CHAT_TIME = new Intl.DateTimeFormat('zh-TW', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'});
function chatAge(ms) {
  if (!ms) return '';
  const diff = Date.now() - ms, min = 60000, hour = 60 * min, day = 24 * hour;
  if (diff < hour) return Math.max(1, Math.round(diff / min)) + ' 分';
  if (diff < day) return Math.round(diff / hour) + ' 小時';
  if (diff < 30 * day) return Math.round(diff / day) + ' 天';
  return Math.round(diff / (30 * day)) + ' 個月';
}
function chatGroup(ms) {
  const d = new Date();
  const today = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (ms >= today) return '今天';
  if (ms >= today - 86400000) return '昨天';
  if (ms >= today - 7 * 86400000) return '7 天內';
  if (ms >= today - 30 * 86400000) return '30 天內';
  return '更早';
}

async function loadChats() {
  if (typeof deskApi?.listChats !== 'function' || !state.root) return;
  try { state.chats = await deskApi.listChats(); }
  catch (e) { state.chats = []; showStatus(errorText(e), true); }
  state.chatsLoaded = true;
}

async function persistChat() {
  if (typeof deskApi?.saveChat !== 'function' || !state.chat.length) return;
  const root = state.root;
  const first = state.chat.find(m => m.question)?.question || '新對話';
  const title = state.chatTitle || first.replace(/\s+/g, ' ').slice(0, 40);
  try {
    const saved = await deskApi.saveChat({...(state.chatId ? {id: state.chatId} : {}), title, messages: state.chat});
    if (state.root !== root) return;
    state.chatId = saved.id; state.chatTitle = saved.title;
    await loadChats();
  } catch (e) { showStatus('對話未能存檔：' + errorText(e), true); }
}

function newChat() {
  if (state.busyAI) return;
  Object.assign(state, {chat: [], chatId: null, chatTitle: '', question: '', images: [], confirmDelete: null});
  showStatus('');
  render();
  $('#chat-input')?.focus();
}

async function openChat(id) {
  if (state.busyAI || id === state.chatId) return;
  try {
    const chat = await deskApi.getChat(id);
    if (!chat) { showStatus('找不到這段對話。', true); await loadChats(); render(); return; }
    Object.assign(state, {chat: Array.isArray(chat.messages) ? chat.messages : [], chatId: id, chatTitle: chat.title || '', question: '', images: [], confirmDelete: null});
    showStatus('');
    render();
  } catch (e) { showStatus(errorText(e), true); }
}

async function deleteChat(id) {
  if (state.busyAI) return;
  if (state.confirmDelete !== id) { state.confirmDelete = id; render(); return; }
  try {
    await deskApi.removeChat(id);
    if (state.chatId === id) Object.assign(state, {chat: [], chatId: null, chatTitle: ''});
    state.confirmDelete = null;
    await loadChats();
    render();
  } catch (e) { showStatus(errorText(e), true); }
}

function renderChatList() {
  const side = el('aside', '', 'chat-side'); side.setAttribute('aria-label', '對話紀錄');
  const fresh = button('＋ 新對話', newChat, 'chat-new'); fresh.disabled = state.busyAI;
  const search = el('input'); search.type = 'search'; search.placeholder = '搜尋對話'; search.value = state.chatQuery;
  search.setAttribute('aria-label', '搜尋對話');
  const list = el('nav', '', 'chat-list');
  const fill = () => {
    const q = state.chatQuery.trim().toLowerCase();
    const shown = state.chats.filter(c => !q || String(c.title).toLowerCase().includes(q));
    list.replaceChildren();
    if (!shown.length) list.append(el('p', state.chats.length ? '沒有符合的對話。' : '尚無對話紀錄。', 'chat-empty'));
    let group = '';
    for (const c of shown) {
      const g = chatGroup(c.updated);
      if (g !== group) { group = g; list.append(el('h3', g, 'chat-group')); }
      const row = item('div', 'chat-row' + (c.id === state.chatId ? ' active' : ''));
      if (state.renaming === c.id && c.id !== state.chatId) {
        row.append(titleEditor(c.id, c.title, 'title-edit small'));
        list.append(row);
        continue;
      }
      const open = button('', () => openChat(c.id), 'chat-open');
      open.append(el('span', c.title, 'chat-title'), el('small', chatAge(c.updated)));
      open.addEventListener('dblclick', () => { if (!state.busyAI) { state.renaming = c.id; render(); } });
      open.title = c.title + (c.updated ? ' · ' + CHAT_TIME.format(c.updated) : '');
      open.disabled = state.busyAI;
      if (c.id === state.chatId) open.setAttribute('aria-current', 'true');
      const confirming = state.confirmDelete === c.id;
      const del = button(confirming ? '刪除?' : '×', () => deleteChat(c.id), 'chat-del' + (confirming ? ' confirming' : ''));
      del.setAttribute('aria-label', '刪除對話 ' + c.title); del.disabled = state.busyAI;
      row.append(open, del);
      ctx(row, () => chatMenu(c));
      list.append(row);
    }
  };
  search.addEventListener('input', () => { state.chatQuery = search.value; fill(); });
  fill();
  side.append(fresh, search, list, paneResizer('--list-w', '調整對話清單寬度'));
  return side;
}

async function renameChat(id, title) {
  title = title.replace(/\s+/g, ' ').trim().slice(0, 80);
  state.renaming = null;
  if (!title || state.busyAI) { render(); return; }
  try {
    const chat = id === state.chatId ? {title, messages: state.chat} : await deskApi.getChat(id);
    if (!chat) { await loadChats(); render(); return; }
    const saved = await deskApi.saveChat({id, title, messages: Array.isArray(chat.messages) ? chat.messages : []});
    if (id === state.chatId) state.chatTitle = saved.title;
    await loadChats();
  } catch (e) { showStatus('改名失敗：' + errorText(e), true); }
  render();
}

function titleEditor(id, current, className) {
  const input = el('input', '', className); input.value = current; input.maxLength = 80;
  input.setAttribute('aria-label', '對話名稱');
  let done = false;
  const finish = save => {
    if (done) return; done = true;
    if (save && input.value.trim() && input.value.trim() !== current) renameChat(id, input.value);
    else { state.renaming = null; render(); }
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  requestAnimationFrame(() => { input.focus(); input.select(); });
  return input;
}

function renderChatTitle() {
  if (!state.chatId) return el('h2', '新對話');
  if (state.renaming === state.chatId) return titleEditor(state.chatId, state.chatTitle, 'title-edit');
  const h = el('h2', state.chatTitle); h.title = '按兩下改名';
  h.addEventListener('dblclick', () => { if (!state.busyAI) { state.renaming = state.chatId; render(); } });
  const edit = button('✎', () => { state.renaming = state.chatId; render(); }, 'icon-btn rename');
  edit.setAttribute('aria-label', '重新命名對話'); edit.title = '重新命名'; edit.disabled = state.busyAI;
  return item('div', 'chat-title-wrap', h, edit);
}

// ---------- 從文字版補齊欄位 ----------
const FILL_FIELDS = [
  ['policyNumber', '保單號碼', 'text', 60], ['holder', '要保人', 'text', 80], ['insurer', '保險公司', 'text', 120],
  ['startDate', '契約生效日', 'date'], ['payYears', '繳費年期', 'num', 100], ['premium', '每期保費', 'num', 1e9],
  ['frequency', '繳費頻率', 'enum', opts.frequency], ['sumAssured', '基本保額', 'num', 1e11], ['expiry', '保障到期日', 'date'],
  ['term', '保障型態', 'enum', ['一年一約', '定期', '終身']], ['beneficiary', '受益人', 'text', 120], ['rate', '預定利率（%）', 'num', 20],
  ['contacts', '客服／急難救援電話', 'text', 200],
];
/** The AI's JSON reply as {field: value}, keeping only well-formed values. */
function parseFill(answer) {
  const text = String(answer || '');
  const block = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1] ?? text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  let raw; try { raw = JSON.parse(block); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [k, , kind, rule] of FILL_FIELDS) {
    let v = raw[k];
    if (v == null || v === '') continue;
    if (kind === 'num') { v = typeof v === 'string' ? Number(v.replace(/[,%\s]/g, '')) : v; if (!Number.isFinite(v) || v < 0 || v > rule) continue; }
    else if (kind === 'date') { if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) continue; }
    else if (kind === 'enum') { if (!rule.includes(v)) continue; }
    else { if (typeof v !== 'string') continue; v = v.trim().slice(0, rule); if (!v) continue; }
    out[k] = v;
  }
  return out;
}
/** 補齊欄位用哪個 AI（預設跟問 AI 一樣；這次工作階段內記住上次的選擇）。 */
const fillUI = {engine: ''};
/** 第一步：選 AI 與模型，按「開始整理」。 */
function fillFromDocs(p) {
  if (state.busyAI) { showStatus('請先等目前的 AI 工作結束。', true); return; }
  const d = dialog('policy-drawer'); if (d.open) { listUI.drawer = null; d.close(); }
  fillCloseText(false);
  const paint = () => {
    const eng = ENGINES.some(e => e.key === fillUI.engine) ? fillUI.engine : state.engine;
    const engSel = selectOf(ENGINES.map(e => [e.key, e.label]), eng, v => { fillUI.engine = v; paint(); }, '補齊欄位用的 AI');
    const modelSel = modelSelect(eng, modelFor(eng), v => { state.models = {...state.models, [eng]: v}; }, '補齊欄位用的模型');
    $('#fill-body').replaceChildren(
      el('p', `AI 會讀「${p.name}」的文字版（保單面頁、要保書、聯絡方式等段落），列出可以補上或不一致的欄位，由你逐項勾選。`),
      item('div', 'conv-pick fill-pick', el('small', '用'), engSel, modelSel),
      item('small', 'muted', document.createTextNode('三個 AI 都可以用；送出前仍會先讓你確認要分享的內容。'), helpLink('說明', 'fill', () => dialog('fill-dialog').close())));
    const save = $('#fill-save');
    save.hidden = false; save.disabled = false; save.textContent = '開始整理';
    save.onclick = () => prepareFill(p, eng);
  };
  paint();
  const f = dialog('fill-dialog'); if (!f.open) f.showModal();
}
/** 第二步：整理要送出的內容，接著顯示送出前的確認畫面。 */
async function prepareFill(p, eng) {
  fillWorking(`正在整理「${p.name}」要送出的內容…`);
  $('#fill-pending .progress-steps').replaceChildren(el('li', '讀取這張保單和它的文字版', 'current'));
  try {
    const prepared = await deskApi.prepareAI({mode: 'ask', question: '補齊欄位', fill: true, policyId: p.id, history: [], web: false,
      engine: eng, model: modelFor(eng), mask: prefs.ai.maskPii !== false});
    if (!prepared?.token) throw new Error('未取得有效的 AI 預覽。');
    preview = {mode: 'ask', prepared, displayQuestion: `從文字版補齊「${p.name}」的欄位`, fill: p.id};
    renderPreview(preview);
    dialog('fill-dialog').close();
    dialog('consent-dialog').showModal();
  } catch (e) { fillError(errorText(e)); }
}
/** 底部按鈕：執行中只能關掉視窗（AI 會在背景繼續），平常是「取消」。 */
const fillCloseText = working => { const b = $('#fill-dialog footer [data-close]'); if (b) b.textContent = working ? '關閉（背景繼續）' : '取消'; };
/** 補齊欄位進行中：直接在補齊視窗裡顯示狀態、AI 的進度步驟與已等待秒數。 */
function fillWorking(title, note) {
  fillCloseText(true);
  const body = $('#fill-body'), save = $('#fill-save');
  const pending = item('div', 'fill-pending',
    item('div', 'fill-pending-head', el('span', '', 'spinner'), el('strong', title)),
    el('ol', '', 'progress-steps'), el('small', '', 'progress-time muted'),
    note ? el('small', note, 'muted') : '');
  pending.id = 'fill-pending';
  body.replaceChildren(pending);
  paintProgress(pending);
  save.hidden = true;
  const d = dialog('fill-dialog'); if (!d.open) d.showModal();
}
function fillError(message) {
  fillCloseText(false);
  $('#fill-body').replaceChildren(el('p', message, 'error'), helpLink('補齊欄位怎麼用？', 'fill', () => dialog('fill-dialog').close()));
  $('#fill-save').hidden = true;
  const d = dialog('fill-dialog'); if (!d.open) d.showModal();
}
const fillShow = (k, v) => v == null || v === '' ? '（空白）' : k === 'premium' || k === 'sumAssured' ? twd0.format(v) : k === 'rate' ? v + '%' : String(v);
/** 「目前 → 建議」逐項勾選；目前空白的預設勾選，會覆蓋舊值的預設不勾。 */
function openFill(policyId, answer, engineKey, model) {
  const p = state.policies.find(x => x.id === policyId);
  if (!p) { showStatus('找不到這張保單，可能已被刪除。', true); return; }
  fillCloseText(false);
  const got = parseFill(answer);
  const body = $('#fill-body'), save = $('#fill-save');
  save.textContent = '套用勾選的欄位';
  const who = engineOf(engineKey).label + (model ? `（${modelName(engineKey, model)}）` : '');
  if (!got) {
    body.replaceChildren(el('p', `${who} 沒有回傳可讀的欄位資料。可以再試一次，或改用其他引擎。`, 'error'), item('details', 'source-card', el('summary', 'AI 的原始回覆'), el('pre', String(answer || '').slice(0, 4000))));
    save.hidden = true; if (!dialog('fill-dialog').open) dialog('fill-dialog').showModal(); return;
  }
  const rows = FILL_FIELDS.filter(([k]) => k in got && String(got[k]) !== String(p[k] ?? ''));
  const picks = new Map();
  const table = item('table', 'fill-table', item('thead', '', item('tr', '', el('th', '套用'), el('th', '欄位'), el('th', '目前'), el('th', `${who} 建議`))));
  const tb = el('tbody');
  for (const [k, label] of rows) {
    const c = el('input'); c.type = 'checkbox'; c.checked = p[k] == null || p[k] === '';
    c.setAttribute('aria-label', '套用 ' + label);
    picks.set(k, c);
    tb.append(item('tr', c.checked ? '' : 'fill-change', item('td', '', c), el('td', label), el('td', fillShow(k, p[k]), 'fill-old'), el('td', fillShow(k, got[k]), 'fill-new')));
  }
  table.append(tb);
  body.replaceChildren(
    el('p', rows.length ? `${who} 從「${p.name}」的文字版找到 ${rows.length} 個可以補上或不一致的欄位。目前空白的已預設勾選；會蓋掉現有內容的請自行確認再勾。` : '文字版裡的資料和目前欄位一致，沒有需要補的。', 'muted'),
    rows.length ? table : '',
    item('small', 'muted', document.createTextNode('AI 可能看錯，請對照保單原文；儲存前不會改動任何檔案。'), helpLink('說明', 'fill', () => dialog('fill-dialog').close())));
  save.hidden = !rows.length;
  save.onclick = async () => {
    const change = {};
    for (const [k, c] of picks) if (c.checked) change[k] = got[k];
    if (!Object.keys(change).length) { dialog('fill-dialog').close(); return; }
    save.disabled = true;
    try {
      await deskApi.save('policies', {...p, ...change});
      dialog('fill-dialog').close();
      await reload(); render();
      showStatus(`已更新「${p.name}」的 ${Object.keys(change).length} 個欄位。`);
    } catch (e) { showStatus(errorText(e), true); }
    finally { save.disabled = false; }
  };
  if (!dialog('fill-dialog').open) dialog('fill-dialog').showModal();
}

// ---------- 只問一張保單 ----------
const QUICK_QUESTIONS = ['這張保單保障什麼？', '什麼情況不理賠？', '要怎麼申請理賠、要準備什麼文件？', '繳費和到期要注意什麼？'];
/** 「只問」的保單（可能已被刪除，就自動取消）。 */
function focusPolicy() {
  const p = state.focus && state.policies.find(x => x.id === state.focus.id);
  if (state.focus && !p) state.focus = null;
  return p || null;
}
function focusText(p) {
  const extra = p.parentId ? '（含主約）' : ridersOf(p.id).length ? '（含附約）' : '';
  return `${p.member} · ${p.name}${extra}`;
}
function askAbout(p) {
  state.focus = {id: p.id};
  state.mode = 'ask';
  state.page = 'ai';
  showStatus('');
  render();
  requestAnimationFrame(() => $('#chat-input')?.focus());
}

function renderAI() {
  if (!state.chatsLoaded) { state.chatsLoaded = true; loadChats().then(() => { if (state.page === 'ai') render(); }); }

  const inventory=button('列出全部保單',()=>{
    state.chat.push({question:'列出全部保單',answer:state.policies.length ?
      state.policies.map(p=>[p.member,p.name,p.insurer,p.type,p.status].filter(Boolean).join(' · ')).join('\n') :
      '此資料夾目前沒有保單。',local:true,at:Date.now()});
    render();
    persistChat().then(()=>{ if(state.page==='ai') render(); });
  },'ghost');
  inventory.disabled=state.busyAI;
  const tools=item('div','chat-tools',inventory);
  tools.append(button('AI 設定',()=>openSettings('ai'),'ghost'));
  const head=item('header','chat-head',renderChatTitle(),tools);

  // Messages
  const log = el('section','','chat-log'); log.setAttribute('aria-label','對話內容'); log.id='chat-log';
  const thread = el('div','','chat-thread');
  for (const m of state.chat) {
    const when = m.at ? CHAT_TIME.format(m.at) : '';
    const meta = [m.focusLabel ? '只問：'+m.focusLabel : '', when].filter(Boolean).join(' · ');
    thread.append(ctx(item('article','msg user', el('p',m.question), meta ? el('small',meta,'msg-meta') : ''), () => questionMenu(m)));
    const a=item('article','msg assistant',
      item('div','msg-who',el('span',m.local?'本':engineOf(m.engine).short,'avatar'+(m.local?' local':' engine-'+engineOf(m.engine).key)),el('strong',m.local?'家保簿 · 本機':engineOf(m.engine).label),m.model&&!m.local?el('small',modelName(m.engine,m.model),'msg-model'):''),
      el('p',m.answer));
    if (m.sources?.length) a.append(el('small','來源：'+m.sources.join('、'),'msg-meta preserve'));
    if (m.downloads?.length && typeof deskApi.downloadFiles === 'function') a.append(downloadCard(m));
    if (!m.proposal && typeof deskApi.saveNote === 'function') a.append(saveToNoteMenu(m));
    ctx(a, () => answerMenu(m));
    if (m.proposal) {
      const hitPolicy = m.match && state.policies.find(x=>x.id===m.match.policyId);
      const target = hitPolicy && (mainOf(hitPolicy) || hitPolicy);
      const known = target ? ridersOf(target.id) : [];
      const newRiders = target ? (m.proposal.riders || []).filter(r => r?.name && !known.some(k => sameRider(k, r))) : [];
      if (target) {
        a.append(item('div','match-card',
          el('strong',`看起來屬於：${target.member} · ${target.name}`),
          m.match.reason ? el('small','判斷依據：'+m.match.reason) : '',
          m.attached ? el('small','✓ 已加入這張保單的附件：'+m.attached.join('、'),'match-done') : '',
          m.ridersAdded ? el('small','✓ 已新增附約：'+m.ridersAdded.join('、'),'match-done') : ''));
      }
      const acts = item('div','msg-actions');
      if (target && !m.attached) {
        const add = button('加入這張保單的附件', async () => {
          add.disabled = true;
          try {
            const names = await deskApi.attachPhotos(target.id, m.photos || []);
            m.attached = names; showStatus(`已把 ${names.length} 張照片轉成 WebP，存入「${target.name}」。`);
            await persistChat();
          } catch (e) { showStatus(errorText(e), true); }
          render();
        }, 'primary');
        add.disabled = state.busyAI;
        acts.append(add);
      }
      if (target && newRiders.length && !m.ridersAdded) {
        const addRiders = button(`新增 ${newRiders.length} 張附約到這張主約`, async () => {
          addRiders.disabled = true;
          try {
            m.ridersAdded = await saveRiders(target, newRiders);
            await reload(); await persistChat();
            showStatus(`已在「${target.name}」底下新增附約：${m.ridersAdded.join('、')}`);
          } catch (e) { showStatus(errorText(e), true); }
          render();
        }, m.attached ? 'primary' : '');
        addRiders.disabled = state.busyAI;
        acts.append(addRiders);
      }
      const draftButton = button(target ? '仍建立新保單' : '檢視匯入草稿',()=>openEditor('policies',null,m.proposal,m.photos));
      draftButton.disabled = state.busyAI;
      acts.append(draftButton);
      a.append(acts);
    }
    thread.append(a);
  }
  if (state.busyAI) {
    if (state.pendingQuestion) thread.append(item('article','msg user', el('p',state.pendingQuestion)));
    const pending = item('article','msg assistant pending',
      item('div','msg-who',el('span',engineOf(state.runningEngine||state.engine).short,'avatar engine-'+engineOf(state.runningEngine||state.engine).key),el('strong',engineOf(state.runningEngine||state.engine).label),el('small','','progress-time')),
      el('ol','','progress-steps'));
    pending.id = 'ai-pending';
    thread.append(pending);
    paintProgress(pending);
  }
  if (!state.chat.length && !state.busyAI) thread.append(item('div','chat-welcome',
    document.querySelector('.brand .monogram').cloneNode(true),el('h2','今天想查什麼保單？'),
    el('p','例如「哪張保單快到期？」「爸爸有哪些醫療險？」，或切換到「照片匯入」：選任何位置的照片，AI 會判斷是新保單還是現有保單的資料。','muted'),
    el('p',`目前使用 ${engineOf(state.engine).label}（可在輸入框下方切換）；送出前會預覽要分享的內容。手動管理不需要 AI。`,'muted')));
  log.append(thread);

  // Composer
  const q = el('textarea'); q.id='chat-input'; q.maxLength=4000; q.value=state.question; q.disabled=state.busyAI; q.rows=2;
  q.setAttribute('aria-label', state.mode==='ask'?'問題':'補充說明（選填）');
  const fp = state.mode==='ask' ? focusPolicy() : null;
  q.placeholder=state.mode==='ask'?(fp?`問「${fp.name}」…（Enter 送出，Shift+Enter 換行）`:'問家保簿…（Enter 送出，Shift+Enter 換行）'):'可補充成員暱稱或希望辨識的欄位（選填）';
  const autoSize=()=>{ q.style.height='auto'; q.style.height=Math.min(q.scrollHeight,200)+'px'; };
  q.addEventListener('input',()=>{state.question=q.value; autoSize();});
  q.addEventListener('keydown',e=>{ if(e.key==='Enter' && !e.shiftKey && !e.isComposing){ e.preventDefault(); prepareAI(); }});
  const mode = el('select','','pill-select'); mode.setAttribute('aria-label','對話功能');
  for (const [value,label] of [['ask','問保單問題'],['import','照片匯入新保單']]) {
    const o=el('option',label);o.value=value;mode.append(o);
  }
  mode.value=state.mode;mode.disabled=state.busyAI;
  mode.addEventListener('change',()=> { state.mode=mode.value; render(); });
  const check=el('input'); check.type='checkbox'; check.checked=state.withHistory; check.disabled=state.busyAI;
  check.addEventListener('change',()=>state.withHistory=check.checked);
  const pdfCheck=el('input'); pdfCheck.type='checkbox'; pdfCheck.checked=state.withPdf && state.engine==='claude'; pdfCheck.disabled=state.busyAI || state.engine!=='claude';
  pdfCheck.addEventListener('change',()=>state.withPdf=pdfCheck.checked);
  const noteCheck=el('input'); noteCheck.type='checkbox'; noteCheck.checked=state.withNotes; noteCheck.disabled=state.busyAI;
  noteCheck.addEventListener('change',()=>state.withNotes=noteCheck.checked);
  const webCheck=el('input'); webCheck.type='checkbox'; webCheck.checked=state.allowWeb||state.allowDownload; webCheck.disabled=state.busyAI||state.allowDownload;
  webCheck.addEventListener('change',()=>state.allowWeb=webCheck.checked);
  const dlCheck=el('input'); dlCheck.type='checkbox'; dlCheck.checked=state.allowDownload; dlCheck.disabled=state.busyAI;
  dlCheck.addEventListener('change',()=>{ state.allowDownload=dlCheck.checked; if (dlCheck.checked) state.allowWeb=true; render(); });
  const dlLabel=item('label','checkline',dlCheck,document.createTextNode('允許下載檔案到附件'));
  dlLabel.title='AI 可以建議要下載的檔案（例如條款 PDF）；實際下載前會逐筆請你確認，檔名加「【待審核】」';
  const att=el('div','','attachment-list');
  for (const a of state.images) {
    const b=button(a.name+' ×',()=> { state.images=state.images.filter(i=>i.id!==a.id); render(); });
    b.disabled=state.busyAI; b.setAttribute('aria-label','移除 '+a.name);att.append(b);
  }
  const pick=button('＋ 照片',async ()=>{
    pick.disabled=true;
    const root = state.root;
    try {
      const images=await deskApi.pickImages();
      if (state.root === root && images?.length) state.images=images;
      if (state.page === 'ai') render();
    } catch (e) { showStatus(errorText(e),true); }
    finally {pick.disabled=false;}
  },'ghost');
  pick.disabled=state.busyAI;
  const send=button('↑',prepareAI,'primary send'); send.disabled=state.busyAI;
  send.setAttribute('aria-label','預覽並確認送出'); send.title='預覽並確認送出';
  const engineSel = selectOf(ENGINES.map(e=>[e.key,e.label]), state.engine, v=>{ state.engine=v; render(); }, 'AI 引擎');
  engineSel.className='pill-select'; engineSel.disabled=state.busyAI; engineSel.title='這次要用哪個 AI 引擎（預設值在 設定 → AI）';
  const modelSel = modelSelect(state.engine, modelFor(state.engine), v=>{ state.models={...state.models,[state.engine]:v}; }, 'AI 模型');
  modelSel.className='pill-select model-select'; modelSel.disabled=state.busyAI; modelSel.title='這次要用哪個模型（預設值在 設定 → AI）';
  const pdfLabel=item('label','checkline',pdfCheck,document.createTextNode('附上原始 PDF'));
  if (state.engine!=='claude') pdfLabel.title='只有 Claude 能讀 PDF';
  const bar=item('div','compose-bar',mode,engineSel,modelSel,quotaBadge(state.engine),
    ...(state.mode==='import' ? [pick] : [
      item('label','checkline',webCheck,document.createTextNode('允許上網查詢')),
      dlLabel,
      item('label','checkline',check,document.createTextNode(`附上最近 ${prefs.ai.historyTurns} 組問答`)),
      pdfLabel,
      fp ? '' : item('label','checkline',noteCheck,document.createTextNode('參考我的筆記'))]),
    el('span','','spacer'),send);
  let focusBar='';
  if (fp) {
    const clear=button('✕',()=>{ state.focus=null; render(); },'chip-x');
    clear.disabled=state.busyAI; clear.setAttribute('aria-label','取消只問這張保單，改問全部保單'); clear.title='改問全部保單';
    const chip=item('span','focus-chip',el('span','只問：'+focusText(fp)),clear);
    chip.title='只會送出這張保單（含主約／附約）、它的理賠、AI 文字版條款和連結它的筆記';
    const quick=QUICK_QUESTIONS.map(t=>{ const b=button(t,()=>{ state.question=t; prepareAI(); },'quick-q'); b.disabled=state.busyAI; return b; });
    focusBar=item('div','focus-bar',chip,...quick);
  }
  const compose=item('div','composer',focusBar,state.mode==='import' && state.images.length ? att : '',q,bar,quotaWarn(state.engine));
  freshenQuota();
  const foot=el('p',`送出前會列出引用的保單及內容，確認後才傳給 ${engineOf(state.engine).label}。AI 結果僅供參考，以保險公司文件為準。`,'compose-note');

  const pane=item('section','chat-pane',head,log,item('div','composer-wrap',compose,foot));
  requestAnimationFrame(()=>{ autoSize(); const l=$('#chat-log'); if(l) l.scrollTop=l.scrollHeight; });
  return [item('div','chat-app',renderChatList(),pane)];
}

let progressTimer = null;
let lastProgress = {running:false, elapsed:0, limit:0, steps:['啟動 AI']};
function paintProgress(node = document.getElementById('ai-pending')) {
  if (!node) return;
  const p = lastProgress;
  const steps = Array.isArray(p.steps) && p.steps.length ? p.steps.slice(-8) : ['啟動 AI'];
  node.querySelector('.progress-steps').replaceChildren(...steps.map((t, i) =>
    el('li', String(t), i === steps.length - 1 ? 'current' : 'done')));
  const time = node.querySelector('.progress-time');
  time.textContent = p.elapsed ? `已等待 ${p.elapsed} 秒` + (p.limit ? `（上限 ${p.limit} 秒）` : '') : '';
}
function watchProgress(on) {
  clearInterval(progressTimer); progressTimer = null;
  lastProgress = {running:false, elapsed:0, limit:0, steps:['啟動 AI']};
  if (!on || typeof deskApi?.aiProgress !== 'function') return;
  const tick = async () => {
    try { lastProgress = await deskApi.aiProgress(); paintProgress(); paintProgress(document.getElementById('fill-pending')); } catch {}
  };
  progressTimer = setInterval(tick, 700);
  tick();
}

function toggleAI(busy) {
  state.busyAI=busy;
  if(state.page==='ai') render();
}

async function prepareAI() {
  if (state.busyAI) return;
  const mode=state.mode, question=state.question.trim();
  if (mode==='ask' && !question) { showStatus('請先輸入問題。',true); return; }
  if (mode==='import' && !state.images.length) { showStatus('請先選擇要辨識的照片。',true); return; }
  toggleAI(true);
  try {
    const focusId = mode==='ask' ? (focusPolicy()?.id || '') : '';
    const history = mode==='ask' && state.withHistory
      ? state.chat.filter(m=>!m.local && !m.proposal && (m.focusId||'')===focusId).slice(-prefs.ai.historyTurns).map(({question,answer})=>({question,answer})) : [];
    const prepared=await deskApi.prepareAI({mode,question,
      imageIds:mode==='import'?state.images.map(i=>i.id):[],history,web:mode==='ask'&&(state.allowWeb||state.allowDownload),download:mode==='ask'&&state.allowDownload,withPdf:mode==='ask'&&state.withPdf&&state.engine==='claude',withNotes:mode==='ask'&&state.withNotes&&!focusId,engine:state.engine,model:modelFor(state.engine),policyId:focusId,mask:prefs.ai.maskPii!==false});
    if (!prepared?.token) throw new Error('未取得有效的 AI 預覽。');
    const fp = focusId && state.policies.find(x=>x.id===focusId);
    preview={mode,prepared,displayQuestion:prepared.question || question || '從照片匯入保單',focusId:prepared.focus?focusId:'',focusLabel:prepared.focus&&fp?focusText(fp):''};
    renderPreview(preview);
    dialog('consent-dialog').showModal();
  } catch (e) { showStatus(errorText(e),true); }
  finally { toggleAI(false); }
}

function renderPreview({prepared:p,displayQuestion}) {
  const out=$('#consent-body');
  out.replaceChildren(item('section','source-card',el('h3','這次的提問'),el('p',displayQuestion,'preserve')));
  const eng = engineOf(p.engine);
  $('#consent-title').textContent = `確認送給 ${eng.label}${p.model ? `（${modelName(eng.key, p.model)}）` : ''} 的內容`;
  $('#consent-lead').textContent = `以下內容會透過你電腦上的 ${eng.label} 送給 ${eng.maker} 處理，並非離線辨識。請確認不含你不想分享的個資。`;
  if (p.fill) out.append(el('p','補齊欄位：只送出這張保單目前的資料，以及文字版中保單面頁、要保書、聯絡方式等段落，不送整份條款。AI 的建議會先列給你勾選，不會自動存檔。','callout'));
  if (p.masked>0) out.append(el('p',`已自動遮蔽 ${p.masked} 處個資（身分證字號、電話、地址），下方內容就是實際送出的樣子。可在「設定 → AI」關閉。`,'callout'));
  if (p.focus) out.append(el('p',`範圍：只問「${p.focus}」這張保單（含主約／附約）。只送出它的資料、理賠、AI 文字版條款和連結它的筆記，其他保單不會送出。`,'callout focus-callout'));
  if (p.web) out.append(el('p',`已允許上網查詢：${eng.label} 可能搜尋公開網頁，搜尋關鍵字會送到搜尋服務。`,'callout'));
  else if (eng.key==='agy') out.append(el('p','Antigravity 的網路搜尋無法完全關閉；已要求它這次不要上網。','callout'));
  if (eng.key==='agy') out.append(el('p','Antigravity 會把這次對話存進它自己的紀錄，本軟體無法關閉。','callout'));
  if (p.download) out.append(el('p',`已允許下載：${eng.label} 只能「建議」要下載的檔案，不會自己存檔；實際下載前會在回答下方逐筆請你確認，存進保單資料夾時檔名加「【待審核】」。為了讓它對應保單，會一併送出所有保單的名稱、保險公司與成員。`,'callout'));
  for (const h of p.history || []) {
    const d=item('details','source-card',el('summary','先前提問：'+h.question),el('pre',h.answer));
    out.append(d);
  }
  if (p.images?.length) out.append(item('section','source-card',el('h3','附上的照片（將傳送檔案內容）'),el('p',p.images.map(i=>i.name).join('、'),'preserve')));
  if (p.existing?.length) out.append(item('details','source-card',
    el('summary',`現有保單清單（${p.existing.length} 筆，只含成員、名稱、公司、險種、保單號碼，用來判斷照片是否屬於其中一張）`),
    el('pre',p.existing.map(x=>[x.member,x.name,x.insurer,x.type,x.policyNumber,x.parentId?'附約':''].filter(Boolean).join(' · ')).join('\n'))));
  if (p.pdfs?.length) out.append(item('section','source-card',el('h3','附上的原始 PDF（將傳送整份檔案）'),el('p',p.pdfs.join('、'),'preserve')));
  for (const s of p.sources || []) {
    const label = s.kind==='doc' ? 'AI 文字版條文：'+s.id : s.kind==='note' ? '我的筆記：'+s.id.replace(/^筆記 /,'') : s.file;
    const d=item('details','source-card',el('summary',label),el('pre',s.markdown));
    out.append(d);
  }
  if (p.omitted>0) out.append(el('p',`有 ${p.omitted} 筆本機紀錄未附上。答案只會依據上面列出的內容。`,'muted'));
}
async function sendAI() {
  if(!preview || state.busyAI) return;
  const {mode,prepared:p,displayQuestion:question,focusId,focusLabel,fill}=preview;
  preview=null;
  state.runningEngine = p.engine || 'claude';
  dialog('consent-dialog').close();
  state.pendingQuestion = fill ? '' : question;
  toggleAI(true);
  showStatus('');
  watchProgress(true);
  if (fill) {
    const who = engineOf(p.engine).label + (p.model ? `（${modelName(p.engine, p.model)}）` : '');
    const name = state.policies.find(x => x.id === fill)?.name || '這張保單';
    fillWorking(`正在請 ${who} 從「${name}」的文字版整理欄位…`, '通常一分鐘內完成。可以先關掉這個視窗，完成後會自動跳出結果。');
  }
  try {
    const response=await deskApi.runAI(p.token);
    const sources=[...new Set((p.sources||[]).map(s=>s.kind==='doc'||s.kind==='note'?s.id:s.file).concat(p.pdfs||[]))];
    if(mode==='import') {
      if (!response?.proposal || typeof response.proposal!=='object') throw new Error('未收到可預覽的保單草稿。');
      const photos=(p.images||[]).map(i=>i.id).filter(n=>typeof n==='string');
      const names=(p.images||[]).map(i=>i.name).join('、');
      const match=response.match && state.policies.find(x=>x.id===response.match.policyId) ? response.match : null;
      const answer = match
        ? `這些照片（${names}）看起來屬於現有保單，可直接加入它的附件；若其實是另一張保單，也可以建立新保單。`
        : `已收到新保單草稿（${names}）。請核對每個欄位後再儲存；儲存後照片會轉成 WebP 存進新保單的資料夾。`;
      state.chat.push({question,answer,proposal:response.proposal,photos,match,sources,engine:p.engine,model:p.model||'',at:Date.now()});
      showStatus('');
      if(!match && state.page==='ai' && !dialog('record-dialog').open) openEditor('policies',null,response.proposal,photos);
      state.images=[];
    } else if (fill) {
      showStatus('');
      openFill(fill, response?.answer, p.engine, p.model);
    } else {
      if (typeof response?.answer!=='string' || !response.answer.trim()) throw new Error('AI 未回傳文字答案。');
      const downloads=(Array.isArray(response.downloads)?response.downloads:[]).slice(0,10)
        .filter(d=>typeof d?.url==='string'&&d.url.startsWith('https://')&&typeof d.policyId==='string')
        .map(d=>({policyId:d.policyId,url:d.url,fileName:String(d.fileName||''),reason:String(d.reason||''),pick:true,status:null}));
      state.chat.push({question,answer:response.answer,sources,engine:p.engine,model:p.model||'',downloads,...(focusId?{focusId,focusLabel}:{}),at:Date.now()});
      showStatus('');
    }
    if (!fill) state.question='';
  } catch(e) { if (fill) fillError(errorText(e)); else showStatus(errorText(e),true); }
  finally { state.pendingQuestion = ''; watchProgress(false); toggleAI(false); loadQuota(state.runningEngine); }
  await persistChat();
  if(state.page==='ai') render();
}

// ---------- 筆記：多本 Markdown 筆記，可連結保單 ----------
const notesUI = {list: [], loaded: false, id: null, title: '', body: '', pinned: false, mode: 'edit', query: '',
  dirty: false, saving: false, again: false, savedAt: 0, error: '', timer: 0, confirmDelete: null, picker: null, refs: {}};
const POLICY_LINK = /@\[([^\]\n]{1,160})\]\(policy:([a-z0-9][a-z0-9_-]{0,79})\)/g;
const linkedPolicies = body => [...new Set([...body.matchAll(POLICY_LINK)].map(m => m[2]))];
const policyLink = p => `@[${p.name.replace(/[\[\]]/g, '')}](policy:${p.id})`;
const NOTE_TIME = new Intl.DateTimeFormat('zh-TW', {hour: '2-digit', minute: '2-digit'});

async function loadNotes() {
  if (typeof deskApi?.listNotes !== 'function' || !state.root) return;
  try { notesUI.list = await deskApi.listNotes(); notesUI.loaded = true; }
  catch (e) { showStatus('無法讀取筆記：' + errorText(e), true); }
}

function noteTemplates() {
  const by = {};
  for (const p of state.policies.filter(x => x.status === '生效中')) (by[p.member] ||= []).push(p);
  const kinds = [['壽險', '壽險'], ['醫療險', '醫療／癌症'], ['意外險', '意外'], ['車險', '車險'], ['其他', '其他']];
  const checkup = Object.entries(by).map(([member, list]) => [`## ${member}`,
    ...kinds.map(([t, label]) => {
      const ps = list.filter(p => p.type === t);
      return `- ${label}：` + (ps.length ? ps.map(p => policyLink(p) + (p.sumAssured != null ? `（保額 ${twd0.format(p.sumAssured)}）` : '')).join('、') : '（無）');
    }), '- [ ] 缺口：', ''].join('\n')).join('\n') || '## 成員\n- 壽險：\n- 醫療／癌症：\n- 意外：\n- [ ] 缺口：\n';
  const pays = state.policies.filter(p => p.status === '生效中' && !p.parentId).map(p =>
    `| ${policyLink(p)} | ${p.frequency} | ${p.premium == null ? '' : twd0.format(p.premium)} | ${payInfo(p).label} |`);
  return [
    ['空白筆記', '新筆記', ''],
    ['家庭保障健檢', '家庭保障健檢', `> 依目前生效中的保單整理，請補上缺口與想法。\n\n${checkup}`],
    ['繳費計畫', `${new Date().getFullYear()} 繳費計畫`, `| 保單 | 繳別 | 每期保費 | 繳費狀況 |\n|---|---|---|---|\n${pays.join('\n') || '| | | | |'}\n\n## 提醒\n- [ ] `],
    ['理賠經驗', '理賠經驗', '## 事件\n- 日期：\n- 被保險人：\n- 保單：\n\n## 送件文件\n- [ ] 理賠申請書\n- [ ] 診斷證明書\n- [ ] 醫療收據\n\n## 結果與心得\n'],
    ['比較保單', '比較保單', '## 想比較的商品\n| 商品 | 公司 | 保費 | 保障內容 | 備註 |\n|---|---|---|---|---|\n| | | | | |\n\n## 結論\n'],
  ];
}

async function createNote(title, body) {
  await saveNoteNow();
  try {
    const saved = await deskApi.saveNote({title, body, pinned: false, policies: linkedPolicies(body)});
    await loadNotes();
    await openNote(saved.id, body ? 'preview' : 'edit');
  } catch (e) { showStatus('無法建立筆記：' + errorText(e), true); }
}

async function openNote(id, mode) {
  await saveNoteNow();
  try {
    const n = await deskApi.getNote(id);
    if (!n) { await loadNotes(); render(); return; }
    Object.assign(notesUI, {id: n.id, title: n.title, body: n.body, pinned: !!n.pinned, dirty: false, error: '',
      savedAt: 0, confirmDelete: null, picker: null, mode: mode || (n.body.trim() ? 'preview' : 'edit')});
    state.page = 'notes';
    render();
  } catch (e) { showStatus(errorText(e), true); }
}

function scheduleNoteSave() {
  notesUI.dirty = true; notesUI.error = '';
  clearTimeout(notesUI.timer);
  notesUI.timer = setTimeout(saveNoteNow, 900);
  paintNoteStatus();
}

async function saveNoteNow() {
  clearTimeout(notesUI.timer);
  if (!notesUI.dirty || !notesUI.id) return;
  if (notesUI.saving) { notesUI.again = true; return; }
  notesUI.saving = true; notesUI.dirty = false; paintNoteStatus();
  const snap = {id: notesUI.id, title: notesUI.title, body: notesUI.body, pinned: notesUI.pinned, policies: linkedPolicies(notesUI.body)};
  try {
    const saved = await deskApi.saveNote(snap);
    notesUI.savedAt = Date.now();
    const i = notesUI.list.findIndex(n => n.id === saved.id);
    if (i >= 0) notesUI.list[i] = saved; else notesUI.list.unshift(saved);
    notesUI.list.sort((a, b) => (b.pinned - a.pinned) || (b.updated - a.updated));
    if (saved.id === notesUI.id && document.activeElement !== notesUI.refs.title) notesUI.title = saved.title;
    paintNoteList();
  } catch (e) { notesUI.dirty = true; notesUI.error = errorText(e); }
  finally {
    notesUI.saving = false; paintNoteStatus();
    if (notesUI.again) { notesUI.again = false; saveNoteNow(); }
  }
}

function paintNoteStatus() {
  const s = notesUI.refs.status;
  if (!s) return;
  s.dataset.error = String(!!notesUI.error);
  s.textContent = notesUI.error ? '未儲存：' + notesUI.error : notesUI.saving ? '儲存中…' : notesUI.dirty ? '編輯中…' :
    notesUI.savedAt ? '已儲存 · ' + NOTE_TIME.format(notesUI.savedAt) : '自動儲存';
}

async function deleteNote(id) {
  if (notesUI.confirmDelete !== id) { notesUI.confirmDelete = id; paintNoteList(); return; }
  notesUI.confirmDelete = null;
  try {
    if (id === notesUI.id) { clearTimeout(notesUI.timer); Object.assign(notesUI, {id: null, dirty: false, title: '', body: ''}); }
    await deskApi.removeNote(id);
    await loadNotes(); render(); showStatus(TRASH_NOTE);
  } catch (e) { showStatus(errorText(e), true); }
}

function paintNoteList() {
  const list = notesUI.refs.list;
  if (!list) return;
  const q = notesUI.query.trim().toLowerCase();
  const shown = notesUI.list.filter(n => !q || (n.title + ' ' + n.preview).toLowerCase().includes(q));
  list.replaceChildren();
  if (!shown.length) list.append(el('p', notesUI.list.length ? '沒有符合的筆記。' : '還沒有筆記，按「＋ 新筆記」開始。', 'chat-empty'));
  let group = '';
  for (const n of shown) {
    const g = n.pinned ? '釘選' : '最近';
    if (g !== group) { group = g; list.append(el('h3', g, 'chat-group')); }
    const row = item('div', 'chat-row note-row' + (n.id === notesUI.id ? ' active' : ''));
    const open = button('', () => openNote(n.id), 'chat-open note-open');
    open.append(item('span', 'note-line', el('span', n.title, 'chat-title'), el('small', chatAge(n.updated))),
      n.preview ? el('small', n.preview, 'note-preview') : '');
    if (n.id === notesUI.id) open.setAttribute('aria-current', 'true');
    const confirming = notesUI.confirmDelete === n.id;
    const del = button(confirming ? '刪除?' : '×', () => deleteNote(n.id), 'chat-del' + (confirming ? ' confirming' : ''));
    del.setAttribute('aria-label', '刪除筆記 ' + n.title);
    row.append(open, del);
    ctx(row, () => noteMenu(n));
    list.append(row);
  }
}

// --- Markdown preview (built as DOM nodes; nothing is parsed as HTML) ---
function inlineMd(text) {
  const out = document.createDocumentFragment();
  const re = /@\[([^\]\n]{1,160})\]\(policy:([a-z0-9][a-z0-9_-]{0,79})\)|\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.append(text.slice(last, m.index));
    if (m[2]) {
      const p = state.policies.find(x => x.id === m[2]);
      const chip = button('📄 ' + (p ? p.name : m[1]), () => p ? openDrawer(p.parentId && mainOf(p) ? p.parentId : p.id) : showStatus('找不到這張保單，可能已刪除。', true),
        'policy-chip' + (p ? '' : ' missing'));
      if (p) { chip.dataset.type = p.type; chip.title = [p.member, p.insurer, p.type].join(' · '); ctx(chip, () => chipMenu(p)); }
      out.append(chip);
    } else if (m[3]) out.append(el('strong', m[3]));
    else if (m[4]) out.append(el('code', m[4]));
    else { const a = el('span', m[5], 'md-link'); a.title = m[6]; out.append(a, el('small', ` (${m[6]})`, 'md-url')); }
    last = re.lastIndex;
  }
  if (last < text.length) out.append(text.slice(last));
  return out;
}

function renderMd(body, onToggle) {
  const root = el('div', '', 'md');
  const lines = body.replace(/\r/g, '').split('\n');
  let list = null, para = [];
  const flush = () => { if (para.length) { const p = el('p'); para.forEach((l, i) => { if (i) p.append(el('br')); p.append(inlineMd(l)); }); root.append(p); para = []; } };
  const endList = () => { list = null; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if (!line.trim()) { flush(); endList(); continue; }
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { flush(); endList(); const h = el('h' + Math.min(4, m[1].length + 1)); h.append(inlineMd(m[2])); root.append(h); continue; }
    if (/^\s*(---|\*\*\*)\s*$/.test(line)) { flush(); endList(); root.append(el('hr')); continue; }
    if (line.startsWith('|') && lines[i + 1] && /^\|?[\s:|-]+\|?$/.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      flush(); endList();
      const cells = l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      const table = el('table', '', 'md-table'), head = el('tr');
      for (const c of cells(line)) { const th = el('th'); th.append(inlineMd(c)); head.append(th); }
      const tbody = el('tbody');
      i += 2;
      for (; i < lines.length && lines[i].trim().startsWith('|'); i++) {
        const tr = el('tr');
        for (const c of cells(lines[i])) { const td = el('td'); td.append(inlineMd(c)); tr.append(td); }
        tbody.append(tr);
      }
      i--;
      table.append(item('thead', '', head), tbody);
      root.append(item('div', 'md-table-wrap', table));
      continue;
    }
    if ((m = line.match(/^>\s?(.*)$/))) { flush(); endList(); const q = el('blockquote'); q.append(inlineMd(m[1])); root.append(q); continue; }
    if ((m = line.match(/^(\s*)([-*]|\d+\.)\s+(\[( |x|X)\]\s+)?(.*)$/))) {
      flush();
      const ordered = /\d/.test(m[2]);
      if (!list || list.ordered !== ordered) { list = el(ordered ? 'ol' : 'ul'); list.ordered = ordered; root.append(list); }
      const li = el('li');
      if (m[1].length >= 2) li.classList.add('md-sub');
      if (m[3]) {
        li.classList.add('md-task');
        const box = el('input'); box.type = 'checkbox'; box.checked = m[4] !== ' ';
        const at = i;
        box.addEventListener('change', () => onToggle(at, box.checked));
        const label = el('label'); label.append(box, inlineMd(m[5]));
        if (box.checked) label.classList.add('done');
        li.append(label);
      } else li.append(inlineMd(m[5]));
      list.append(li);
      continue;
    }
    endList(); para.push(line);
  }
  flush();
  if (!root.childNodes.length) root.append(el('p', '（空白筆記，切到「編輯」開始寫。）', 'muted'));
  return root;
}

// --- editor helpers ---
function insertAround(area, before, after = '', placeholder = '') {
  const {selectionStart: a, selectionEnd: b, value} = area;
  const mid = value.slice(a, b) || placeholder;
  area.setRangeText(before + mid + after, a, b, 'end');
  if (!value.slice(a, b) && placeholder) area.setSelectionRange(a + before.length, a + before.length + mid.length);
  area.focus();
  area.dispatchEvent(new Event('input'));
}
function prefixLines(area, prefix) {
  const {selectionStart: a, selectionEnd: b, value} = area;
  const start = value.lastIndexOf('\n', a - 1) + 1;
  const block = value.slice(start, b).split('\n').map(l => prefix + l).join('\n');
  area.setRangeText(block, start, b, 'end');
  area.focus();
  area.dispatchEvent(new Event('input'));
}

/** Policy picker for "@": filters by name, member, insurer. */
function policyPicker(area, query, replaceFrom) {
  const box = notesUI.refs.picker;
  if (!box) return;
  const q = query.toLowerCase();
  const hits = state.policies.filter(p => !q || [p.name, p.member, p.insurer, p.type].some(t => t?.toLowerCase().includes(q))).slice(0, 8);
  notesUI.picker = hits.length ? {replaceFrom, index: 0, hits} : null;
  const paint = () => {
    box.hidden = !notesUI.picker;
    if (!notesUI.picker) return;
    box.replaceChildren(el('small', '連結保單（↑↓ 選擇、Enter 插入、Esc 取消）', 'picker-hint'), ...notesUI.picker.hits.map((p, i) => {
      const b = button('', () => pickPolicy(area, p), 'picker-item' + (i === notesUI.picker.index ? ' active' : ''));
      b.dataset.type = p.type;
      b.append(el('span', shortType(p.type), 'type-dot'), el('span', (p.parentId ? '↳ ' : '') + p.name, 'picker-name'), el('small', `${p.member} · ${p.insurer}`));
      b.addEventListener('mousedown', ev => ev.preventDefault());
      return b;
    }));
  };
  notesUI.refs.paintPicker = paint;
  paint();
}
function pickPolicy(area, p) {
  const from = notesUI.picker?.replaceFrom ?? area.selectionStart;
  area.setRangeText(policyLink(p) + ' ', from, area.selectionStart, 'end');
  notesUI.picker = null; notesUI.refs.paintPicker?.();
  area.focus();
  area.dispatchEvent(new Event('input'));
}

function renderNotes() {
  if (!notesUI.loaded) loadNotes().then(() => { if (state.page === 'notes') render(); });
  // Side: list
  const side = el('aside', '', 'chat-side'); side.setAttribute('aria-label', '筆記清單');
  const make = item('details', 'note-new');
  const sum = el('summary', '＋ 新筆記', 'chat-new'); make.append(sum);
  make.append(item('div', 'note-templates', ...noteTemplates().map(([label, title, body]) =>
    button(label, () => { make.open = false; createNote(title, body); }))));
  const search = el('input'); search.type = 'search'; search.placeholder = '搜尋筆記'; search.value = notesUI.query;
  search.setAttribute('aria-label', '搜尋筆記');
  search.addEventListener('input', () => { notesUI.query = search.value; paintNoteList(); });
  const list = el('nav', '', 'chat-list');
  notesUI.refs.list = list;
  const folder = button('開啟筆記資料夾', async () => {
    try { await deskApi.openNotesFolder(); } catch (e) { showStatus(errorText(e), true); }
  }, 'note-folder');
  side.append(make, search, list, folder, paneResizer('--list-w', '調整筆記清單寬度'));
  paintNoteList();

  // Main: editor / preview
  const pane = el('section', '', 'chat-pane note-pane');
  if (!notesUI.id) {
    pane.append(item('header', 'chat-head', el('h2', '筆記')), item('div', 'note-empty',
      el('h2', '替家裡的保險做筆記'),
      el('p', '每本筆記都是資料夾 notes/ 裡的一個 Markdown 檔，App 以外也能用記事本或 Obsidian 打開。輸入 @ 可以連結保單；在 AI 對話勾選「參考我的筆記」時，AI 才會讀到相關段落。', 'muted'),
      item('div', 'note-start', ...noteTemplates().map(([label, title, body]) => button(label, () => createNote(title, body), label === '空白筆記' ? 'primary' : '')))),
      el('div'));
    notesUI.refs.status = null;
    return [item('div', 'chat-app notes-app', side, pane)];
  }
  const title = el('input', '', 'note-title'); title.value = notesUI.title; title.maxLength = 80;
  title.setAttribute('aria-label', '筆記標題'); title.placeholder = '筆記標題';
  title.addEventListener('input', () => { notesUI.title = title.value; scheduleNoteSave(); });
  title.addEventListener('blur', () => { if (!notesUI.dirty && !notesUI.saving) title.value = notesUI.title; });
  notesUI.refs.title = title;
  const pin = button(notesUI.pinned ? '📌 已釘選' : '📌 釘選', () => { notesUI.pinned = !notesUI.pinned; scheduleNoteSave(); saveNoteNow(); render(); }, 'ghost note-pin' + (notesUI.pinned ? ' on' : ''));
  const modes = item('div', 'segmented', ...[['edit', '編輯'], ['preview', '預覽']].map(([k, label]) => {
    const b = button(label, () => { notesUI.mode = k; notesUI.picker = null; render(); });
    b.setAttribute('aria-pressed', String(notesUI.mode === k));
    return b;
  }));
  const head = item('header', 'chat-head note-head', title, item('div', 'chat-tools', pin, modes));
  const body = el('div', '', 'note-body');
  const status = el('small', '', 'note-status'); notesUI.refs.status = status;
  const linked = linkedPolicies(notesUI.body).map(id => state.policies.find(p => p.id === id)).filter(Boolean);
  const foot = item('footer', 'note-foot',
    linked.length ? item('div', 'note-linked', el('small', '相關保單：'), ...linked.map(p => {
      const b = button(p.name, () => openDrawer(p.parentId && mainOf(p) ? p.parentId : p.id), 'policy-chip'); b.dataset.type = p.type; return b;
    })) : el('small', '輸入 @ 可以連結保單', 'muted'),
    status);
  if (notesUI.mode === 'edit') {
    const area = el('textarea', '', 'note-area');
    area.value = notesUI.body;
    area.placeholder = '用 Markdown 寫筆記：## 標題、- 清單、- [ ] 待辦、**粗體**、| 表格 |。輸入 @ 連結保單。';
    area.setAttribute('aria-label', '筆記內容');
    area.spellcheck = false;
    ctx(area, () => [...editableMenu(area), 'sep',
      {label: '插入保單連結', run: () => { area.focus(); policyPicker(area, '', area.selectionStart); }},
      {label: '插入待辦', run: () => prefixLines(area, '- [ ] ')},
      {label: '插入表格', run: () => insertAround(area, '\n| 項目 | 內容 |\n|---|---|\n| ', ' |  |\n', '')},
      {label: '切換到預覽', run: () => { notesUI.mode = 'preview'; render(); }}]);
    const picker = el('div', '', 'policy-picker'); picker.hidden = true; notesUI.refs.picker = picker;
    const at = () => {
      const upto = area.value.slice(0, area.selectionStart);
      const m = upto.match(/(^|[^A-Za-z0-9])@([^\s@\[\]()]{0,20})$/);
      if (m) policyPicker(area, m[2], area.selectionStart - m[2].length - 1);
      else if (notesUI.picker) { notesUI.picker = null; notesUI.refs.paintPicker?.(); }
    };
    area.addEventListener('input', () => { notesUI.body = area.value; scheduleNoteSave(); at(); });
    area.addEventListener('click', at);
    area.addEventListener('blur', () => { setTimeout(() => { if (notesUI.picker) { notesUI.picker = null; notesUI.refs.paintPicker?.(); } }, 150); saveNoteNow(); });
    area.addEventListener('keydown', ev => {
      const pk = notesUI.picker;
      if (pk && !ev.isComposing) {
        if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { ev.preventDefault(); pk.index = (pk.index + (ev.key === 'ArrowDown' ? 1 : pk.hits.length - 1)) % pk.hits.length; notesUI.refs.paintPicker(); return; }
        if (ev.key === 'Enter' || ev.key === 'Tab') { ev.preventDefault(); pickPolicy(area, pk.hits[pk.index]); return; }
        if (ev.key === 'Escape') { ev.preventDefault(); notesUI.picker = null; notesUI.refs.paintPicker(); return; }
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); saveNoteNow(); }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'b') { ev.preventDefault(); insertAround(area, '**', '**', '粗體'); }
    });
    const tool = (label, tip, fn) => { const b = button(label, fn, 'tool'); b.title = tip; b.setAttribute('aria-label', tip); b.addEventListener('mousedown', e => e.preventDefault()); return b; };
    const toolbar = item('div', 'note-toolbar',
      tool('H', '小標題', () => prefixLines(area, '## ')), tool('B', '粗體（Ctrl+B）', () => insertAround(area, '**', '**', '粗體')),
      tool('•', '清單', () => prefixLines(area, '- ')), tool('☐', '待辦勾選', () => prefixLines(area, '- [ ] ')),
      tool('▦', '表格', () => insertAround(area, '\n| 項目 | 內容 |\n|---|---|\n| ', ' |  |\n', '')),
      tool('@ 連結保單', '插入保單連結', () => { area.focus(); policyPicker(area, '', area.selectionStart); }));
    body.append(toolbar, item('div', 'note-edit', area, picker));
    requestAnimationFrame(() => { if (state.page === 'notes' && document.activeElement === document.body) area.focus(); });
  } else {
    body.append(renderMd(notesUI.body, (lineNo, checked) => {
      const lines = notesUI.body.split('\n');
      lines[lineNo] = lines[lineNo].replace(/\[( |x|X)\]/, checked ? '[x]' : '[ ]');
      notesUI.body = lines.join('\n');
      scheduleNoteSave();
      render();
    }));
    body.classList.add('preview');
    body.addEventListener('dblclick', ev => { if (!ev.target.closest('button,input,label')) { notesUI.mode = 'edit'; render(); } });
    body.title = '按兩下切換到編輯';
  }
  pane.append(head, body, foot);
  paintNoteStatus();
  return [item('div', 'chat-app notes-app', side, pane)];
}

/** "存成筆記": appends an AI answer to a note (or a new one). */
async function saveAnswerToNote(m, noteId) {
  const date = new Date(m.at || Date.now()).toLocaleDateString('zh-TW');
  const block = `## AI 回答 · ${date}\n> 問：${m.question.replace(/\n+/g, ' ')}\n\n${m.answer.trim()}\n` +
    (m.sources?.length ? `\n來源：${m.sources.join('、')}\n` : '');
  try {
    if (noteId === notesUI.id) await saveNoteNow();
    let title;
    if (noteId) {
      const n = await deskApi.getNote(noteId);
      if (!n) throw new Error('找不到這本筆記。');
      const body = (n.body.trimEnd() ? n.body.trimEnd() + '\n\n' : '') + block;
      const saved = await deskApi.saveNote({id: n.id, title: n.title, body, pinned: n.pinned, policies: linkedPolicies(body)});
      title = saved.title;
      if (n.id === notesUI.id) { notesUI.body = body; notesUI.dirty = false; }
    } else {
      const saved = await deskApi.saveNote({title: 'AI 回答 ' + date, body: block, pinned: false, policies: []});
      title = saved.title;
    }
    m.savedTo = title;
    await loadNotes(); await persistChat();
    showStatus(`已存到筆記「${title}」。`);
  } catch (e) { showStatus('存成筆記失敗：' + errorText(e), true); }
  render();
}

function saveToNoteMenu(m) {
  const menu = item('details', 'save-note');
  const sum = el('summary', m.savedTo ? `✓ 已存到「${m.savedTo}」` : '存成筆記');
  menu.append(sum);
  menu.addEventListener('toggle', async () => {
    if (!menu.open) return;
    if (!notesUI.loaded) await loadNotes();
    const box = item('div', 'save-note-list',
      button('＋ 新筆記', () => saveAnswerToNote(m, null)),
      ...notesUI.list.slice(0, 10).map(n => button('加到「' + n.title + '」', () => saveAnswerToNote(m, n.id))));
    menu.querySelector('.save-note-list')?.remove();
    menu.append(box);
  });
  return menu;
}

/** Notes that link a policy (or one of its riders). */
function notesFor(p) {
  const ids = new Set([p.id, ...ridersOf(p.id).map(r => r.id)]);
  return notesUI.list.filter(n => (n.policies || []).some(id => ids.has(id)));
}

// ---------- 右鍵選單 ----------
// ctx(element, () => items) registers a menu; items are
// {label, run, hint, danger, disabled, sub: [...]} or 'sep'.
const ctxMenus = new WeakMap();
const ctx = (node, build) => { ctxMenus.set(node, build); return node; };
let ctxOpen = null;

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const t = el('textarea'); t.value = text; t.style.position = 'fixed'; t.style.opacity = '0';
    (document.querySelector('dialog[open]') || document.body).append(t); t.select();
    document.execCommand('copy'); t.remove();
  }
  showStatus('已複製。');
}

/** A yes/no confirmation that works above other dialogs. */
function confirmAsk(text, ok = '刪除') {
  const d = dialog('ask-dialog');
  $('#ask-text').textContent = text;
  const yes = $('#ask-yes'); yes.textContent = ok;
  return new Promise(resolve => {
    const done = v => { d.close(); yes.onclick = null; d.oncancel = null; $('#ask-no').onclick = null; resolve(v); };
    yes.onclick = () => done(true);
    $('#ask-no').onclick = () => done(false);
    d.oncancel = e => { e.preventDefault(); done(false); };
    d.showModal();
    $('#ask-no').focus();
  });
}

function editableMenu(field) {
  const sel = field.selectionStart !== field.selectionEnd;
  return [
    {label: '剪下', hint: 'Ctrl+X', disabled: !sel || field.readOnly, run: () => { field.focus(); document.execCommand('cut'); }},
    {label: '複製', hint: 'Ctrl+C', disabled: !sel, run: () => { field.focus(); document.execCommand('copy'); }},
    {label: '貼上', hint: 'Ctrl+V', disabled: field.readOnly, run: async () => {
      field.focus();
      try {
        const text = await navigator.clipboard.readText();
        field.setRangeText(text, field.selectionStart, field.selectionEnd, 'end');
        field.dispatchEvent(new Event('input', {bubbles: true}));
      } catch { showStatus('無法直接讀取剪貼簿，請按 Ctrl+V 貼上。'); }
    }},
    {label: '全選', hint: 'Ctrl+A', run: () => { field.focus(); field.select(); }},
  ];
}

function closeCtx() {
  if (!ctxOpen) return;
  const m = ctxOpen; ctxOpen = null;
  try { m.hidePopover(); } catch {}
  m.remove();
  m._restore?.focus?.({preventScroll: true});
}

function showCtx(items, x, y, restore) {
  closeCtx();
  items = items.filter(Boolean);
  while (items[0] === 'sep') items.shift();
  while (items.at(-1) === 'sep') items.pop();
  if (!items.length) return;
  const menu = buildCtx(items);
  menu._restore = restore;
  ctxOpen = menu;
  document.body.append(menu);
  try { menu.showPopover(); } catch {}
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 4)) + 'px';
  menu.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 4)) + 'px';
  menu.querySelector('button:not(:disabled)')?.focus({preventScroll: true});
}

function buildCtx(items, sub = false) {
  const menu = el('div', '', 'ctx-menu' + (sub ? ' ctx-sub' : ''));
  menu.setAttribute('role', 'menu');
  if (!sub) menu.popover = 'manual';
  for (const it of items) {
    if (it === 'sep') { if (menu.lastChild && !menu.lastChild.classList.contains('ctx-sep')) menu.append(el('div', '', 'ctx-sep')); continue; }
    const b = button('', () => {
      if (it.sub) { openSub(b, it.sub); return; }
      closeCtx();
      Promise.resolve().then(it.run).catch(e => showStatus(errorText(e), true));
    }, 'ctx-item' + (it.danger ? ' danger' : ''));
    b.setAttribute('role', 'menuitem');
    b.disabled = !!it.disabled || (it.sub && !it.sub.length);
    b.append(el('span', it.label), el('small', it.sub ? '▸' : it.hint || ''));
    if (it.sub) {
      b.setAttribute('aria-haspopup', 'menu');
      b.addEventListener('mouseenter', () => openSub(b, it.sub));
    } else b.addEventListener('mouseenter', () => { if (!sub) closeSub(menu); });
    menu.append(b);
  }
  return menu;
}
function closeSub(menu) { menu.querySelector(':scope > .ctx-sub')?.remove(); }
function openSub(anchor, items) {
  const menu = anchor.parentElement;
  if (menu._subFor === anchor && menu.querySelector(':scope > .ctx-sub')) return;
  closeSub(menu);
  const sub = buildCtx(items, true);
  menu._subFor = anchor;
  menu.append(sub);
  const a = anchor.getBoundingClientRect(), m = menu.getBoundingClientRect(), r = sub.getBoundingClientRect();
  const left = a.right + r.width > innerWidth - 4 ? -r.width + 4 : m.width - 4;
  sub.style.left = left + 'px';
  sub.style.top = Math.min(anchor.offsetTop, innerHeight - m.top - r.height - 4) + 'px';
  return sub;
}

document.addEventListener('contextmenu', ev => {
  ev.preventDefault();
  if (ev.target.closest?.('.ctx-menu')) return;
  const keyboard = ev.button !== 2 && ev.clientX === 0 && ev.clientY === 0;
  let x = ev.clientX, y = ev.clientY;
  if (keyboard) { const r = ev.target.getBoundingClientRect(); x = r.left + 12; y = r.top + Math.min(r.height, 28); }
  const restore = document.activeElement;
  let items = null;
  for (let n = ev.target; n && n !== document; n = n.parentNode) {
    if (ctxMenus.has(n)) { items = ctxMenus.get(n)(ev); if (items) break; }
    if (n.matches?.('input:not([type=checkbox]):not([type=radio]):not([type=button]), textarea')) { items = editableMenu(n); break; }
  }
  const selected = String(getSelection?.() || '').trim();
  const editing = ev.target.closest?.('input, textarea');
  if (selected && !editing) items = [{label: '複製', hint: 'Ctrl+C', run: () => copyText(selected)}, ...(items?.length ? ['sep', ...items] : [])];
  if (items?.length) showCtx(items, x, y, restore);
  else closeCtx();
});
document.addEventListener('pointerdown', ev => { if (ctxOpen && !ev.target.closest('.ctx-menu')) closeCtx(); }, true);
addEventListener('blur', closeCtx);
addEventListener('resize', closeCtx);
document.addEventListener('scroll', closeCtx, true);
document.addEventListener('keydown', ev => {
  // No browser-style reloads or history navigation inside the app.
  const k = ev.key.toLowerCase();
  if (ev.key === 'F5' || ((ev.ctrlKey || ev.metaKey) && k === 'r') || (ev.altKey && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) || ev.key === 'BrowserBack' || ev.key === 'BrowserForward') {
    if (!(ev.altKey && ev.target.closest?.('input, textarea'))) { ev.preventDefault(); if (ev.key === 'F5' || k === 'r') showStatus('已停用重新整理，以免未儲存的內容遺失。'); return; }
  }
  if ((ev.ctrlKey || ev.metaKey) && ev.key === ',') { ev.preventDefault(); openSettings(); return; }
  if (ev.key === 'F1') { ev.preventDefault(); openHelp(); return; }
  if (!ctxOpen) return;
  const menu = document.activeElement?.closest('.ctx-menu') || ctxOpen;
  const buttons = [...menu.querySelectorAll(':scope > .ctx-item:not(:disabled)')];
  const i = buttons.indexOf(document.activeElement);
  if (ev.key === 'Escape') {
    ev.preventDefault(); ev.stopPropagation();
    if (menu.classList.contains('ctx-sub')) { const a = menu.parentElement._subFor; menu.remove(); a?.focus(); } else closeCtx();
  } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    ev.preventDefault();
    buttons[(i + (ev.key === 'ArrowDown' ? 1 : buttons.length - 1) + (i < 0 && ev.key === 'ArrowDown' ? 0 : 0)) % buttons.length]?.focus();
  } else if (ev.key === 'ArrowRight' && document.activeElement?.getAttribute('aria-haspopup')) {
    ev.preventDefault(); document.activeElement.click(); menu.querySelector(':scope > .ctx-sub .ctx-item:not(:disabled)')?.focus();
  } else if (ev.key === 'ArrowLeft' && menu.classList.contains('ctx-sub')) {
    ev.preventDefault(); const a = menu.parentElement._subFor; menu.remove(); a?.focus();
  } else if (ev.key === 'Tab') { ev.preventDefault(); }
}, true);

// --- menus for each kind of thing ---
async function setPolicy(p, change, note) {
  try { await deskApi.save('policies', {...p, ...change}); await reload(); render(); showStatus(note); }
  catch (e) { showStatus(errorText(e), true); }
}
const statusSub = (rec, kind) => (kind === 'claims' ? opts.claimStatus : opts.policyStatus).map(s => ({
  label: (rec.status === s ? '✓ ' : '　') + s, disabled: rec.status === s,
  run: kind === 'claims'
    ? async () => { try { await deskApi.save('claims', {...rec, status: s}); await reload(); render(); showStatus(`已改為「${s}」。`); } catch (e) { showStatus(errorText(e), true); } }
    : () => setPolicy(rec, {status: s}, `「${rec.name}」已改為「${s}」。`),
}));
const progressSub = p => PROGRESS.map(s => ({
  label: (progressOf(p) === s ? '✓ ' : '　') + s, disabled: progressOf(p) === s,
  run: () => setPolicy(p, {progress: s}, `「${p.name}」資料完整度改為「${s}」。`),
}));
function writeNoteFor(p) {
  state.page = 'notes';
  createNote(`${p.name} 筆記`, `相關保單：${policyLink(p)}\n\n`);
}
function policyMenu(p) {
  if (p.parentId && mainOf(p)) return riderMenu(p);
  return [
    {label: '開啟詳情', run: () => openDrawer(p.id)},
    {label: '編輯', run: () => openEditor('policies', p)},
    {label: '附件', run: () => openPhotos(p)},
    {label: '開啟資料夾', run: async () => { if (!await deskApi.openPolicyFolder(p.id)) showStatus('找不到這張保單的資料夾。', true); }},
    'sep',
    {label: '＋ 附約', run: () => openEditor('policies', null, null, [], {parentId: p.id, member: p.member, insurer: p.insurer, holder: p.holder, agent: p.agent, frequency: p.frequency, status: '生效中'})},
    {label: '為這張保單寫筆記', run: () => writeNoteFor(p)},
    {label: '問 AI 這張保單', run: () => askAbout(p)},
    {label: '從文字版補齊欄位…', run: () => fillFromDocs(p)},
    {label: '複製保單號碼', disabled: !p.policyNumber, hint: p.policyNumber || '未填', run: () => copyText(p.policyNumber)},
    {label: '改狀態', sub: statusSub(p, 'policies')},
    {label: '改資料完整度', sub: progressSub(p)},
    'sep',
    {label: '刪除…', danger: true, run: () => confirmDelete('policies', p)},
  ];
}
function riderMenu(r) {
  const main = mainOf(r);
  return [
    {label: '編輯附約', run: () => openEditor('policies', r)},
    {label: '開啟主約詳情', disabled: !main, run: () => openDrawer(main.id)},
    {label: '為這張附約寫筆記', run: () => writeNoteFor(r)},
    {label: '問 AI 這張附約', run: () => askAbout(r)},
    {label: '從文字版補齊欄位…', run: () => fillFromDocs(r)},
    'sep',
    {label: '移到其他主約', sub: state.policies.filter(m => !m.parentId && m.id !== r.parentId).map(m => ({
      label: `${m.member} · ${m.name}`, run: () => setPolicy(r, {parentId: m.id}, `「${r.name}」已移到「${m.name}」。`)}))},
    {label: '改成獨立保單', run: () => setPolicy(r, {parentId: ''}, `「${r.name}」已改成獨立保單。`)},
    {label: '複製保單號碼', disabled: !r.policyNumber, hint: r.policyNumber || '未填', run: () => copyText(r.policyNumber)},
    {label: '改狀態', sub: statusSub(r, 'policies')},
    {label: '改資料完整度', sub: progressSub(r)},
    'sep',
    {label: '刪除…', danger: true, run: () => confirmDelete('policies', r)},
  ];
}
function noteMenu(n) {
  const flipPin = async () => {
    if (n.id === notesUI.id) { notesUI.pinned = !notesUI.pinned; notesUI.dirty = true; await saveNoteNow(); render(); return; }
    const full = await deskApi.getNote(n.id);
    await deskApi.saveNote({...full, pinned: !full.pinned});
    await loadNotes(); paintNoteList();
  };
  return [
    {label: '開啟', run: () => openNote(n.id)},
    {label: '重新命名', run: async () => { await openNote(n.id, 'edit'); const t = notesUI.refs.title; t?.focus(); t?.select(); }},
    {label: n.pinned ? '取消釘選' : '釘選', run: flipPin},
    {label: '建立副本', run: async () => {
      if (n.id === notesUI.id) await saveNoteNow();
      const full = await deskApi.getNote(n.id);
      const copy = await deskApi.saveNote({title: full.title + ' 副本', body: full.body, pinned: false, policies: linkedPolicies(full.body)});
      await loadNotes(); await openNote(copy.id);
    }},
    {label: '在資料夾中顯示', run: () => deskApi.openNotesFolder()},
    'sep',
    {label: '刪除…', danger: true, run: async () => {
      if (!await confirmAsk(`刪除筆記「${n.title}」？會移到「最近刪除」，30 天內可以還原。`)) return;
      notesUI.confirmDelete = n.id; await deleteNote(n.id);
    }},
  ];
}
function chipMenu(p) {
  return [
    {label: '開啟保單', run: () => openDrawer(p.parentId && mainOf(p) ? p.parentId : p.id)},
    {label: '編輯保單', run: () => openEditor('policies', p)},
    {label: '在筆記中尋找', run: () => { notesUI.query = p.name; state.page = 'notes'; render(); }},
  ];
}
function chatMenu(c) {
  return [
    {label: '開啟', disabled: state.busyAI, run: () => openChat(c.id)},
    {label: '重新命名', disabled: state.busyAI, run: () => { state.renaming = c.id; render(); }},
    'sep',
    {label: '刪除…', danger: true, disabled: state.busyAI, run: async () => {
      if (!await confirmAsk(`刪除對話「${c.title}」？會移到「最近刪除」，30 天內可以還原。`)) return;
      state.confirmDelete = c.id; await deleteChat(c.id);
    }},
  ];
}
function answerMenu(m) {
  const items = [{label: '複製回答', run: () => copyText(m.answer)}];
  if (!m.proposal) items.push({label: '存成筆記', sub: [{label: '＋ 新筆記', run: () => saveAnswerToNote(m, null)},
    ...notesUI.list.slice(0, 10).map(n => ({label: n.title, run: () => saveAnswerToNote(m, n.id)}))]});
  if (m.sources?.length) items.push({label: '複製來源清單', run: () => copyText(m.sources.join('\n'))});
  return items;
}
function questionMenu(m) {
  return [
    {label: '複製', run: () => copyText(m.question)},
    {label: '再問一次', disabled: state.busyAI, run: () => {
      state.question = m.question; state.mode = 'ask'; render();
      const q = document.querySelector('.composer textarea'); if (q) { q.value = m.question; q.focus(); }
    }},
  ];
}
function photoMenu(p) {
  const isPdf = p.kind === 'pdf', isImage = p.kind === 'image';
  return [
    ...(isImage ? [{label: '放大預覽', run: () => { photoUI.view = photoImages().findIndex(x => x.name === p.name); renderViewer(); }}] : []),
    ...(isPdf || p.kind === 'doc' ? [{label: '用預設程式開啟', run: () => openAttachment(p.name)}] : []),
    ...(isPdf ? [{label: hasDoc(p.name) ? '重新轉成 AI 文字' : '轉成 AI 文字', run: () => { photoUI.converting = null; convertPdf(p.name); }},
      {label: hasDoc(p.name) ? '換成我轉好的 .md…' : '上傳我轉好的 .md…', run: () => attachDoc(p.name)}] : []),
    ...(isPdf && hasDoc(p.name) ? [{label: '開啟 AI 文字版', run: () => openAttachment(docOf(p.name).name)}] : []),
    'sep',
    {label: '下載', run: () => downloadPhoto(p.name)},
    {label: '重新命名', run: () => { photoUI.renaming = p.name; photoUI.confirm = null; renderPhotos(); }},
    'sep',
    {label: '刪除…', danger: true, run: async () => {
      const withDoc = isPdf && hasDoc(p.name);
      if (!await confirmAsk(`刪除「${p.name}」${withDoc ? '和它的 AI 文字版' : ''}？會移到「最近刪除」，30 天內可以還原。`)) return;
      photoUI.confirm = p.name; await deletePhoto(p.name);
    }},
  ];
}
function claimMenu(c) {
  const p = state.policies.find(x => x.id === c.policyId);
  return [
    {label: '編輯', run: () => openEditor('claims', c)},
    {label: '改狀態', sub: statusSub(c, 'claims')},
    {label: '開啟關聯保單', disabled: !p, run: () => openDrawer(p.parentId && mainOf(p) ? p.parentId : p.id)},
    'sep',
    {label: '刪除…', danger: true, run: () => confirmDelete('claims', c)},
  ];
}
ctx($('#screen'), () => state.page === 'policies' ? [{label: '＋ 新增保單', run: () => openEditor('policies')}]
  : state.page === 'notes' ? [{label: '＋ 新筆記', sub: noteTemplates().map(([label, title, body]) => ({label, run: () => createNote(title, body)}))}]
  : state.page === 'claims' && state.policies.length ? [{label: '＋ 新增理賠', run: () => openEditor('claims')}] : null);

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

const ENGINES = [
  {key: 'claude', label: 'Claude Code', short: 'C', maker: 'Anthropic', can: '問問題、照片匯入、PDF（附上原始 PDF、條款轉錄），上網可開關。',
    note: '所有工具關閉，只看得到你確認送出的內容。'},
  {key: 'codex', label: 'Codex', short: 'X', maker: 'OpenAI', can: '問問題、照片匯入、PDF 條款轉錄（逐頁轉成圖片），上網可開關。問問題時不能附上原始 PDF。',
    note: '以唯讀、不保存對話的模式執行，並關閉 shell、外掛、瀏覽器等工具，也不載入你的 Codex 個人設定。'},
  {key: 'agy', label: 'Antigravity', short: 'A', maker: 'Google', can: '問問題、照片匯入、PDF 條款轉錄（問問題時不能附上原始 PDF）。',
    note: '讀取檔案、執行指令、開啟網頁一律由本軟體拒絕。注意：Antigravity 會把對話存進它自己的紀錄（使用者資料夾 .gemini\\antigravity-cli\\conversations），本軟體無法關閉；它的網路搜尋也無法完全關閉，沒勾「允許上網查詢」時只會要求它不要搜尋。'},
];
const engineOf = k => ENGINES.find(e => e.key === k) || ENGINES[0];
// ---------- 模型清單 ----------
const MODEL_ID = /^(?!-)[A-Za-z0-9._:\/-]{1,80}$/;
const modelLists = {};     // engine -> [{id, name}] once loaded
const modelLoads = {};     // engine -> pending promise
const modelFor = k => state.models?.[k] || '';
const modelName = (k, id) => modelLists[k]?.find(m => m.id === id)?.name || id;
/** Loads an engine's model list once (retried next time when it fails). */
function loadModels(key) {
  if (modelLists[key]) return Promise.resolve(modelLists[key]);
  if (typeof deskApi?.listModels !== 'function') return Promise.resolve([]);
  return modelLoads[key] ??= deskApi.listModels(key).then(r => {
    const list = (Array.isArray(r?.models) ? r.models : [])
      .filter(m => typeof m?.id === 'string' && MODEL_ID.test(m.id))
      .map(m => ({id: m.id, name: String(m.name || m.id).slice(0, 60)}));
    modelLists[key] = list;
    return list;
  }).catch(() => []).finally(() => { delete modelLoads[key]; });
}
/** Fills a model <select> for an engine: 「預設模型」, the list, and the current value. */
function fillModels(sel, key, value) {
  const list = modelLists[key] || [];
  const opts = [['', '預設模型'], ...list.map(m => [m.id, m.name])];
  if (value && !list.some(m => m.id === value)) opts.push([value, value]);
  if (!modelLists[key]) opts.push(['', '（讀取模型清單中…）']);
  sel.replaceChildren(...opts.map(([v, t], i) => { const o = el('option', t); o.value = v; if (i === opts.length - 1 && !modelLists[key] && !v) o.disabled = true; return o; }));
  sel.value = value || '';
}
function modelSelect(key, value, onChange, label) {
  const sel = el('select'); sel.setAttribute('aria-label', label);
  fillModels(sel, key, value);
  sel.addEventListener('change', () => onChange(sel.value));
  loadModels(key).then(() => fillModels(sel, key, sel.value || value));
  return sel;
}
const DISCLAIMER = [
  'AI 的回答、照片辨識與保單比對可能出錯或遺漏，僅供參考，不構成保險、法律、醫療或理財建議。',
  '保障內容、理賠與各項權益，一律以保險公司的正式文件與通知為準；重要決定請洽保險公司或合格業務員。',
  '使用 AI 時，你確認過的內容會由你電腦上的 CLI 送到該 AI 服務商（Anthropic、OpenAI 或 Google），依其服務條款與隱私政策處理；本軟體無法控制服務商如何保存或使用這些資料。',
  '照片匯入產生的是草稿，請逐欄核對後再儲存。',
];
const disclaimerBox = () => item('div', 'disclaimer', el('strong', '免責聲明'), item('ul', '', ...DISCLAIMER.map(t => el('li', t))));

/** AI 建議的下載清單：逐筆勾選，由本軟體下載到保單資料夾。 */
function downloadCard(m) {
  const box = item('section', 'dl-card', el('strong', 'AI 建議下載的檔案'),
    el('small', '勾選要下載的檔案，會存進對應保單的資料夾，檔名前加「【待審核】」。請先確認網址來源可信；只接受 https 的 PDF 或圖片，單檔 30 MB 以內。', 'muted'));
  const list = el('ul', '', 'dl-list');
  for (const d of m.downloads) {
    const p = state.policies.find(x => x.id === d.policyId);
    const done = d.status?.ok === true;
    const c = el('input'); c.type = 'checkbox'; c.checked = !done && d.pick !== false; c.disabled = done || state.busyAI;
    c.addEventListener('change', () => { d.pick = c.checked; });
    let host = ''; try { host = new URL(d.url).host; } catch {}
    const name = d.fileName || decodeURIComponent(d.url.split('/').pop().split(/[?#]/)[0] || '檔案');
    const link = el('small', `${host} · 網址：${d.url}`, 'dl-url');
    const status = d.status ? el('small', done ? `已下載：${d.status.name}` : `失敗：${d.status.error}`, done ? 'dl-ok' : 'dl-err') : '';
    const open = done && p ? button('開啟附件', () => openPhotos(mainOf(p) || p), 'ghost') : '';
    list.append(item('li', done ? 'done' : '',
      item('label', 'dl-pick', c, item('span', 'dl-text', el('strong', name),
        el('small', p ? `${p.member} · ${policyLabel(p)}` : '（找不到這張保單）'), d.reason ? el('small', d.reason, 'muted') : '', link)),
      item('div', 'dl-side', status, open)));
  }
  const go = button('下載選取的檔案', async () => {
    const picks = m.downloads.filter(d => d.pick !== false && d.status?.ok !== true);
    if (!picks.length) { showStatus('請先勾選要下載的檔案。', true); return; }
    go.disabled = true; go.textContent = `下載中（${picks.length} 個）…`;
    try {
      const res = await deskApi.downloadFiles(picks.map(d => ({policyId: d.policyId, url: d.url, fileName: d.fileName})));
      picks.forEach((d, i) => { const r = res?.[i]; d.status = r?.ok ? {ok: true, name: String(r.name)} : {ok: false, error: errorText(r?.error)}; });
      const ok = picks.filter(d => d.status.ok).length;
      showStatus(`已下載 ${ok} 個檔案${ok < picks.length ? `，${picks.length - ok} 個失敗` : ''}。請到保單的照片／附件審核。`, ok < picks.length);
    } catch (e) { showStatus(errorText(e), true); }
    await persistChat();
    if (state.page === 'ai') render();
  }, 'primary');
  go.disabled = state.busyAI || !m.downloads.some(d => d.status?.ok !== true);
  box.append(list, item('div', 'actions', go));
  return box;
}

// ---------- AI 額度 ----------
const quota = {claude: null, codex: null};   // {windows:[{label, used, resetsAt}], limited, plan, resetCredits, at}
const quotaBusy = {}, quotaErr = {};
const validQuota = q => !!q && Array.isArray(q.windows) && q.windows.every(w => typeof w?.label === 'string' && Number.isFinite(w.used));
try {
  const saved = JSON.parse(localStorage.getItem('aiQuota') || '{}');
  for (const k of Object.keys(quota)) if (validQuota(saved[k])) quota[k] = saved[k];
} catch {}
function keepQuota(k, q) {
  if (!validQuota(q)) return;
  quota[k] = q;
  try { localStorage.setItem('aiQuota', JSON.stringify(quota)); } catch {}
}
const quotaMax = q => q?.windows?.length ? Math.max(...q.windows.map(w => w.used)) : null;
const quotaLevel = p => p >= 90 ? 'high' : p >= 70 ? 'mid' : 'low';
const PLAN_NAMES = {prolite: 'Pro Lite', pro: 'Pro', plus: 'Plus', free: 'Free', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu'};
function resetText(sec) {
  if (!Number.isFinite(sec)) return '';
  const at = new Date(sec * 1000), ms = at - Date.now();
  if (ms <= 0) return '已重置';
  if (ms < 3600000) return `約 ${Math.max(1, Math.round(ms / 60000))} 分鐘後重置`;
  if (ms < 86400000) return `約 ${Math.round(ms / 3600000)} 小時後重置（${at.toLocaleTimeString('zh-TW', {hour: '2-digit', minute: '2-digit', hour12: false})}）`;
  return at.toLocaleString('zh-TW', {month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false}) + ' 重置';
}
const quotaSummary = (k, q) => q.windows.map(w => `${w.label} 已用 ${Math.round(w.used)}%${w.resetsAt ? '，' + resetText(w.resetsAt) : ''}`).join('\n');
/** Reads an engine's quota. Codex: a free live read. Claude: what the last run reported,
 *  or — with refresh — a tiny Haiku request. Antigravity: not readable. */
async function loadQuota(k, refresh = false) {
  if (!(k in quota) || quotaBusy[k] || typeof deskApi?.aiQuota !== 'function') return;
  quotaBusy[k] = true; paintQuota();
  try {
    const q = refresh && k === 'claude' ? await deskApi.refreshClaudeQuota() : await deskApi.aiQuota(k);
    if (q) keepQuota(k, q);
    quotaErr[k] = '';
  } catch (e) { quotaErr[k] = errorText(e); }
  finally { quotaBusy[k] = false; paintQuota(); }
}
/** Codex is re-read when the last reading is over 5 minutes old; Claude only picks up what runs reported. */
const quotaPolled = {};
function freshenQuota() {
  const now = Date.now();
  if (now - (quotaPolled.claude || 0) > 30000) { quotaPolled.claude = now; loadQuota('claude'); }
  if ((!quota.codex || now - (quota.codex.at || 0) > 300000) && now - (quotaPolled.codex || 0) > 60000) { quotaPolled.codex = now; loadQuota('codex'); }
}
function paintQuota() {
  for (const n of document.querySelectorAll('[data-quota-block]')) n.replaceWith(quotaBlock(n.dataset.quotaBlock));
  for (const n of document.querySelectorAll('[data-quota-badge]')) n.replaceWith(quotaBadge(n.dataset.quotaBadge));
  for (const n of document.querySelectorAll('[data-quota-warn]')) n.replaceWith(quotaWarn(n.dataset.quotaWarn));
}
/** 設定 → AI：一個引擎的額度進度條。 */
function quotaBlock(k) {
  if (k === 'agy') return el('small', '額度：無法從本軟體讀取。請在終端機執行 agy，再輸入 /usage。', 'quota-note');
  const q = quota[k], box = el('div', '', 'quota');
  box.dataset.quotaBlock = k;
  const when = q?.at ? '最後更新 ' + new Date(q.at).toLocaleString('zh-TW', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false}) : '';
  const again = button(quotaBusy[k] ? '讀取中…' : '更新', () => loadQuota(k, true), 'ghost quota-refresh');
  again.disabled = !!quotaBusy[k] || state.busyAI;
  if (k === 'claude') again.title = '送出一個極小的 Haiku 請求來取得最新額度（只會用到一點點額度）';
  box.append(item('div', 'quota-head', el('strong', '額度' + (q?.plan ? `（${PLAN_NAMES[q.plan] || q.plan}）` : '')), el('small', when, 'muted'), again));
  if (!q) box.append(el('small', k === 'claude' ? '還沒有資料：用 Claude 問一次問題後就會顯示，或按「更新」。' : '還沒有資料。', 'muted'));
  for (const w of q?.windows || []) {
    const fill = el('span'); fill.style.width = Math.min(100, w.used) + '%';
    box.append(item('div', 'quota-row quota-' + quotaLevel(w.used), el('span', w.label, 'quota-label'),
      item('span', 'qbar', fill), el('span', Math.round(w.used) + '%', 'quota-pct'), el('small', resetText(w.resetsAt), 'quota-reset')));
  }
  if (q?.limited) box.append(el('small', '已達使用上限，請等重置後再用。', 'quota-limited'));
  if (q?.resetCredits) box.append(el('small', `另有 ${q.resetCredits} 次免費重置可用（在 Codex 裡使用）。`, 'muted'));
  if (quotaErr[k]) box.append(el('small', '讀取失敗：' + quotaErr[k], 'quota-limited'));
  return box;
}
/** 對話頁引擎選單旁的小標示。 */
function quotaBadge(k) {
  const q = quota[k], max = quotaMax(q);
  const b = el('span', max == null ? '' : `${Math.round(max)}%`, max == null ? 'q-badge empty' : 'q-badge quota-' + quotaLevel(max));
  b.dataset.quotaBadge = k;
  if (max != null) b.title = `${engineOf(k).label} 額度\n${quotaSummary(k, q)}${q.at ? '\n（' + new Date(q.at).toLocaleTimeString('zh-TW', {hour: '2-digit', minute: '2-digit', hour12: false}) + ' 更新）' : ''}`;
  return b;
}
/** 額度用到 90% 以上（或已達上限）時，在輸入框下方提醒。 */
function quotaWarn(k) {
  const q = quota[k], hot = (q?.windows || []).filter(w => w.used >= 90);
  const p = el('p', '', 'quota-warn');
  p.dataset.quotaWarn = k;
  if (q?.limited) p.textContent = `⚠ ${engineOf(k).label} 已達使用上限，請等重置或改用其他引擎。`;
  else if (hot.length) p.textContent = `⚠ ${engineOf(k).label} ` + hot.map(w => `${w.label}額度已用 ${Math.round(w.used)}%（${resetText(w.resetsAt) || '重置時間未知'}）`).join('；');
  else p.hidden = true;
  return p;
}

function aiSettings() {
  const rows = ENGINES.map(e => {
    const out = el('p', '', 'set-result');
    const show = () => {
      const r = settingsUI.engines[e.key];
      out.textContent = r?.busy ? '檢查中…' : r?.text || '尚未檢查。';
      out.dataset.state = r?.busy ? 'busy' : r?.text ? (r.error ? 'error' : 'ok') : 'idle';
    };
    const check = button('檢查', () => run(false), 'ghost');
    const pick = button('選擇執行檔…', () => run(true), 'ghost');
    check.disabled = pick.disabled = state.busyAI;
    async function run(choose) {
      check.disabled = pick.disabled = true;
      settingsUI.engines[e.key] = {...settingsUI.engines[e.key], busy: true}; show();
      const r = await checkEngine(e.key, choose);
      settingsUI.engines[e.key] = r ? {...r, busy: false} : {...settingsUI.engines[e.key], busy: false};
      show();
      check.disabled = pick.disabled = state.busyAI;
    }
    show();
    const model = modelSelect(e.key, prefs.ai.models?.[e.key] || '', v => {
      state.models = {...state.models, [e.key]: v};
      savePrefs({ai: {models: {...PREF_DEFAULTS.ai.models, ...prefs.ai.models, [e.key]: v}}});
    }, `${e.label} 預設模型`);
    model.disabled = state.busyAI;
    const modelRow = item('label', 'engine-model', el('small', '預設模型'), model);
    const radio = el('input'); radio.type = 'radio'; radio.name = 'default-engine'; radio.checked = prefs.ai.engine === e.key;
    radio.addEventListener('change', () => { state.engine = e.key; savePrefs({ai: {engine: e.key}}); });
    const row = item('div', 'engine-row',
      item('label', 'engine-pick', radio, el('span', e.short, 'avatar engine-' + e.key), item('span', 'engine-name', el('strong', e.label), el('small', e.maker))),
      item('div', 'engine-info', out, modelRow, quotaBlock(e.key), el('small', '可用：' + e.can), el('small', e.note, 'engine-note')),
      item('div', 'engine-actions', check, pick));
    row.run = run;
    return row;
  });
  freshenQuota();
  // Show every engine's state right away instead of waiting for a click.
  if (!settingsUI.claudeChecked && !state.busyAI && typeof deskApi.probeAI === 'function') {
    settingsUI.claudeChecked = true;
    for (const r of rows) r.run(false);
  }
  const ai = k => v => savePrefs({ai: {[k]: v}});
  const apply = (k, v) => { state[k] = v; ai(k)(v); };
  return [el('h3', 'AI 引擎'),
    el('small', '選一個預設引擎（左邊圓圈）和各引擎的預設模型；對話頁輸入框下方也可以臨時切換。「預設模型」就是該 CLI 自己的預設。開啟設定時自動檢查。手動管理保單不需要 AI。', 'muted'),
    item('div', 'engine-list', ...rows),
    el('h3', '問問題時的預設勾選'), el('small', '每次送出前仍可在輸入框下方改。', 'muted'),
    item('div', 'set-checks',
      checkOf(prefs.ai.allowWeb, v => apply('allowWeb', v), '允許上網查詢'),
      checkOf(prefs.ai.withHistory, v => apply('withHistory', v), '附上最近的問答'),
      checkOf(prefs.ai.withPdf, v => apply('withPdf', v), '附上原始 PDF（只有 Claude）'),
      checkOf(prefs.ai.withNotes, v => apply('withNotes', v), '參考我的筆記'),
      checkOf(prefs.ai.allowDownload, v => apply('allowDownload', v), '允許下載檔案到附件（下載前逐筆確認）'),
      checkOf(prefs.ai.maskPii !== false, v => savePrefs({ai: {maskPii: v}}), '送出前自動遮蔽個資（身分證字號、電話、地址）')),
    setRow('附上幾組問答', '勾選「附上最近的問答」時帶入的組數（1–10）。', numberOf(prefs.ai.historyTurns, 1, 10, v => savePrefs({ai: {historyTurns: v}}, true), '附上幾組問答'), el('span', '組')),
    disclaimerBox()];
}

const CLAUDE_ERRORS = {
  not_found: '找不到 Claude CLI。請先安裝，或手動選擇 Claude 執行檔。',
  wrapper_only: '找到 Claude 的指令捷徑，但沒有找到原生 claude.exe。請安裝官方 Windows 原生版，或手動選擇 claude.exe。',
  launch_failed: '無法啟動 Claude CLI。請確認它可以在終端機執行，再重新選擇。',
  timeout: 'Claude CLI 版本檢查逾時。請確認它可以在終端機正常啟動。',
  unsupported: '這個 Claude CLI 版本不支援必要的功能，請更新後再試。',
};
function engineErrors(key) {
  if (key === 'claude') return CLAUDE_ERRORS;
  const e = engineOf(key);
  return {
    not_found: key === 'codex' ? '找不到 Codex CLI。請先安裝（npm install -g @openai/codex），或手動選擇 codex.exe（npm 安裝的在 node_modules\\@openai\\codex 底下）。'
      : '找不到 Antigravity CLI（agy）。請先安裝，或手動選擇 agy.exe。',
    launch_failed: `無法啟動 ${e.label}。請確認它可以在終端機執行，再重新選擇。`,
    timeout: `${e.label} 版本檢查逾時。請確認它可以在終端機正常啟動。`,
    unsupported: `這個 ${e.label} 版本不支援必要的安全模式，請更新後再試。`,
  };
}
/** Probes or picks an engine's CLI; returns {text, error}, or null when the picker was cancelled. */
async function checkEngine(key, pick) {
  const errors = engineErrors(key), label = engineOf(key).label;
  const failure = code => Object.hasOwn(errors, code) ? errors[code] : `無法確認 ${label}。請在終端機檢查，或重新選擇執行檔。`;
  try {
    const r = await (pick ? deskApi.chooseClaude(key) : deskApi.probeAI(key));
    if (pick && r == null) return null;
    if (r?.ok !== true) return {text: failure(r?.code), error: true};
    // A CLI response is untrusted: expose only a canonical version, not its raw output.
    const version = typeof r.version === 'string' && /^v?\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[a-zA-Z0-9.]{1,20})?$/.test(r.version) ? ' ' + r.version : '';
    const status = r.loggedIn === true ? '本機顯示已登入。' :
      r.loggedIn === false ? '本機顯示未登入，請先在終端機登入。' : '登入狀態要實際使用時才知道。';
    return {text: `已確認 ${label} 可執行${version}。${status}`, error: r.loggedIn === false};
  } catch (e) { return {text: failure(typeof e === 'string' ? e : e?.code), error: true}; }
}

function diagSettings() {
  const debug = button('開啟 Debug 即時診斷', () => { dialog('settings-dialog').close(); $('#welcome [data-toggle-debug]')?.click(); });
  const copy = button('複製診斷記錄', () => {
    $('#welcome [data-copy-diagnostics]')?.click();
    setTimeout(() => { const t = $('#shell-copy-status')?.textContent; if (t) settingsStatus(t); }, 700);
  });
  return [el('h3', '診斷'), el('p', '遇到問題時，可以複製診斷記錄給協助你的人。記錄只包含程式事件，不包含檔案路徑、保單內容或憑證。', 'muted'),
    item('div', 'set-actions', debug, copy)];
}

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

// ---------- 可拖曳調整寬度的分隔線 ----------
const PANE_SIZES = {'--nav-w': [160, 420, 240], '--list-w': [180, 560, 264]};
function setPaneWidth(name, px) {
  const [min, max] = PANE_SIZES[name];
  const w = Math.round(Math.min(max, Math.max(min, px)));
  document.documentElement.style.setProperty(name, w + 'px');
  return w;
}
try { for (const name of Object.keys(PANE_SIZES)) { const v = Number(localStorage.getItem('pane' + name)); if (v) setPaneWidth(name, v); } } catch {}
/** A handle on the right edge of `pane` that drags CSS variable `name`. */
function paneResizer(name, label) {
  const h = el('div', '', 'pane-resizer');
  h.setAttribute('role', 'separator'); h.setAttribute('aria-orientation', 'vertical'); h.setAttribute('aria-label', label);
  h.tabIndex = 0; h.title = '拖曳調整寬度，按兩下恢復預設';
  const current = () => h.parentElement.getBoundingClientRect().width;
  const save = w => { try { localStorage.setItem('pane' + name, String(w)); } catch {} };
  h.addEventListener('pointerdown', ev => {
    ev.preventDefault();
    const start = ev.clientX, from = current();
    h.setPointerCapture(ev.pointerId);
    document.body.classList.add('resizing');
    let w = from;
    const move = e => { w = setPaneWidth(name, from + e.clientX - start); };
    const up = () => { h.removeEventListener('pointermove', move); document.body.classList.remove('resizing'); save(w); };
    h.addEventListener('pointermove', move);
    h.addEventListener('pointerup', up, {once: true});
    h.addEventListener('pointercancel', up, {once: true});
  });
  h.addEventListener('dblclick', () => { save(setPaneWidth(name, PANE_SIZES[name][2])); });
  h.addEventListener('keydown', ev => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    ev.preventDefault(); save(setPaneWidth(name, current() + (ev.key === 'ArrowRight' ? 16 : -16)));
  });
  return h;
}
document.querySelector('.sidebar')?.append(paneResizer('--nav-w', '調整選單寬度'));

let shownPage = '';
function render() {
  if (state.page !== shownPage) { shownPage = state.page; diag('page_' + state.page); }
  if (state.page !== 'notes' && notesUI.dirty) saveNoteNow();
  const choices={overview:renderOverview,policies:renderPolicies,claims:renderClaims,notes:renderNotes,ai:renderAI};
  for(const b of document.querySelectorAll('nav [data-view]')) {
    if(b.dataset.view===state.page) b.setAttribute('aria-current','page');
    else b.removeAttribute('aria-current');
  }
  $('#main').dataset.page=state.page;
  $('#screen').replaceChildren(...choices[state.page]());
}

// ---------- 附件管理（圖片＋PDF） ----------
const PHOTO_SIZES = {s: {px: 140, gen: 300, label: '小'}, m: {px: 220, gen: 460, label: '中'}, l: {px: 340, gen: 720, label: '大'}};
const photoUI = {id: null, title: '', list: [], filter: 'all', converting: null, size: 'm', cache: new Map(), view: -1, confirm: null, renaming: null, busy: false, token: 0};
const fmtBytes = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
try { const saved = localStorage.getItem('photoSize'); if (PHOTO_SIZES[saved]) photoUI.size = saved; } catch {}

async function openPhotos(policy) {
  Object.assign(photoUI, {id: policy.id, title: `${policy.member} · ${policy.name}`, list: [], filter: 'all', converting: null, view: -1, confirm: null, renaming: null});
  photoUI.cache.clear();
  dialog('photo-dialog').showModal();
  await refreshPhotos();
}

async function refreshPhotos() {
  try { photoUI.list = await deskApi.listPhotos(photoUI.id); }
  catch (e) { photoUI.list = []; photoStatus(errorText(e), true); }
  renderPhotos();
  // A new or replaced text version may carry a value table.
  loadValues().then(() => { if (state.page === 'policies') render(); });
}

function photoStatus(text, error = false) {
  const s = $('#photo-status'); if (!s) return;
  s.textContent = text; s.hidden = !text; s.dataset.error = String(error);
}

const photoImages = () => photoUI.list.filter(p => p.kind === 'image');
const stemOf = name => name.replace(/\.[^.]+$/, '');
const docOf = name => photoUI.list.find(p => p.kind === 'doc' && stemOf(p.name) === stemOf(name));
const pdfOf = name => photoUI.list.find(p => p.kind === 'pdf' && stemOf(p.name) === stemOf(name));
const hasDoc = name => !!docOf(name);

/** PDF 轉文字用的引擎（預設跟 AI 頁目前選的一樣）。 */
const convEngine = () => photoUI.convEngine || state.engine || 'claude';
function convertNote() {
  const eng = convEngine();
  const engSel = selectOf(ENGINES.map(e => [e.key, e.label]), eng, v => { photoUI.convEngine = v; renderPhotos(); }, '轉換用的 AI');
  const modelSel = modelSelect(eng, modelFor(eng), v => { state.models = {...state.models, [eng]: v}; }, '轉換用的模型');
  const note = item('div', 'callout photo-note conv-note',
    item('div', 'conv-pick', el('small', '用'), engSel, modelSel),
    item('p', '', document.createTextNode(`會把整份 PDF 送給 ${engineOf(eng).label} 轉成文字（約 1～3 分鐘），結果存成同名 .md 並與這份 PDF 綁在一起。再按一次確定按鈕開始。`), helpLink('文字版能做什麼？', 'docs', () => dialog('photo-dialog')?.close?.())));
  if (eng === 'agy') note.append(el('p', 'Antigravity 會在一個只放這份 PDF 副本的暫存資料夾裡讀取它，其他檔案與指令一律拒絕；這次轉換也會存進 Antigravity 自己的對話紀錄。'));
  if (eng === 'codex') note.append(el('p', `Codex 只能看圖片：本軟體會先用 Windows 內建的 PDF 功能把每一頁轉成圖片（最多 40 頁）再送出，頁數多時會比較久。`));
  if (eng === 'claude') note.append(el('p', 'Claude 一次最多收 20 MB 的 PDF；更大的檔案請改選 Antigravity 或 Codex（最多 200 MB）。'));
  return note;
}

async function convertPdf(name) {
  if (photoUI.busy || state.busyAI) { photoStatus('請先等目前的 AI 工作結束。', true); return; }
  if (photoUI.converting !== name) { photoUI.converting = name; renderPhotos(); return; }
  photoUI.busy = true; photoUI.converting = null;
  const started = Date.now();
  const conv = convEngine(), label = engineOf(conv).label + (modelFor(conv) ? `（${modelName(conv, modelFor(conv))}）` : '（預設模型）');
  photoStatus(`正在把 PDF 送給 ${label} 轉成文字…`);
  const timer = setInterval(async () => {
    try {
      const p = await deskApi.aiProgress();
      const step = Array.isArray(p.steps) && p.steps.length ? p.steps[p.steps.length - 1] : '處理中';
      photoStatus(`轉換「${name}」：${step} · 已 ${p.elapsed || Math.round((Date.now() - started) / 1000)} 秒（通常 1～3 分鐘）`);
    } catch {}
  }, 1000);
  renderPhotos();
  try {
    const r = await deskApi.convertPdf(photoUI.id, name, conv, modelFor(conv));
    const md = typeof r === 'string' ? r : r?.name, by = typeof r?.by === 'string' ? r.by : '';
    photoStatus(`已用 ${by || label} 產生「${md}」。之後問答會自動挑選相關條文。`);
  } catch (e) { photoStatus('轉換失敗：' + errorText(e), true); }
  finally { clearInterval(timer); photoUI.busy = false; loadQuota(conv); }
  await refreshPhotos();
}
async function openAttachment(name) {
  try { await deskApi.openAttachment(photoUI.id, name); } catch (e) { photoStatus(errorText(e), true); }
}

function forgetPhoto(name) {
  for (const key of [...photoUI.cache.keys()]) if (key.endsWith('|' + name)) photoUI.cache.delete(key);
}

function renderPhotos() {
  const body = $('#photo-body');
  const count = k => photoUI.list.filter(p => p.kind === k).length;
  const images = count('image'), pdfs = count('pdf');
  const paired = photoUI.list.filter(p => p.kind === 'pdf' && docOf(p.name)).length;
  const visible = photoUI.list.filter(p => !(p.kind === 'doc' && pdfOf(p.name)));
  const docsAlone = visible.filter(p => p.kind === 'doc').length;
  $('#photo-title').textContent = photoUI.title;
  $('#photo-count').textContent = photoUI.list.length
    ? `${images} 張圖片 · ${pdfs} 份 PDF` + (paired ? `（${paired} 份已有文字版）` : '') + (docsAlone ? ` · ${docsAlone} 份獨立文字檔` : '') : '';
  const filters = $('#photo-filter');
  filters.replaceChildren(...[['all', `全部 ${visible.length}`], ['image', `圖片 ${images}`], ['pdf', `文件 ${pdfs + docsAlone}`]].map(([k, label]) => {
    const b = button(label, () => { photoUI.filter = k; photoUI.confirm = null; renderPhotos(); });
    b.setAttribute('aria-pressed', String(photoUI.filter === k));
    return b;
  }));
  const shown = visible.filter(p => photoUI.filter === 'all' || p.kind === photoUI.filter || (photoUI.filter === 'pdf' && p.kind === 'doc'));
  const n = shown.length;
  const sizes = $('#photo-sizes');
  sizes.replaceChildren(...Object.entries(PHOTO_SIZES).map(([k, v]) => {
    const b = button(v.label, () => { photoUI.size = k; try { localStorage.setItem('photoSize', k); } catch {} renderPhotos(); });
    b.setAttribute('aria-pressed', String(photoUI.size === k)); b.title = `${v.label}預覽`;
    return b;
  }));
  if (!n) {
    body.replaceChildren(item('div', 'photo-empty', el('p', photoUI.list.length ? '這個分類沒有檔案。' : '這張保單還沒有附件。'), el('p', '按「上傳」選擇檔案，或把 JPG／PNG／PDF／.md 直接拖進這個視窗。', 'muted')));
    renderViewer();
    return;
  }
  const grid = el('div', '', 'photo-grid');
  grid.style.setProperty('--tile', PHOTO_SIZES[photoUI.size].px + 'px');
  shown.forEach(p => {
    const isPdf = p.kind === 'pdf', isDoc = p.kind === 'doc';
    let thumb;
    if (isDoc) {
      thumb = button('', () => openAttachment(p.name), 'photo-thumb doc');
      thumb.append(item('span', 'pdf-icon', el('strong', p.uploaded ? '文字檔' : 'AI 文字'), el('small', p.uploaded ? '自行上傳' : '找不到同名 PDF')));
      thumb.setAttribute('aria-label', '開啟 ' + p.name);
    } else if (isPdf) {
      thumb = button('', () => openAttachment(p.name), 'photo-thumb pdf');
      thumb.append(item('span', 'pdf-icon', el('strong', 'PDF'), el('small', '點一下開啟')));
      if (docOf(p.name)) thumb.append(el('span', docOf(p.name).uploaded ? '＋文字版' : '＋AI 文字版', 'thumb-badge'));
      thumb.setAttribute('aria-label', '用預設程式開啟 ' + p.name);
    } else {
      const img = el('img'); img.alt = p.name; img.loading = 'lazy'; img.decoding = 'async';
      const key = photoUI.size + '|' + p.name;
      if (photoUI.cache.has(key)) img.src = photoUI.cache.get(key);
      thumb = button('', () => { photoUI.view = photoImages().findIndex(x => x.name === p.name); renderViewer(); }, 'photo-thumb');
      thumb.append(img); thumb.setAttribute('aria-label', '放大檢視 ' + p.name);
    }
    let caption;
    if (photoUI.renaming === p.name) {
      const input = el('input', '', 'photo-rename'); input.value = p.name.replace(/\.[^.]+$/, ''); input.maxLength = 80;
      input.setAttribute('aria-label', '新檔名');
      let done = false;
      const finish = async save => {
        if (done) return; done = true; photoUI.renaming = null;
        if (save && input.value.trim()) {
          try {
            const doc = p.kind === 'pdf' && docOf(p.name);
            const to = await deskApi.renamePhoto(photoUI.id, p.name, input.value.trim()); forgetPhoto(p.name);
            if (doc && to !== p.name) await deskApi.renamePhoto(photoUI.id, doc.name, stemOf(to));
            photoStatus(to === p.name ? '' : `已改名為 ${to}` + (doc ? '（AI 文字版一併改名）' : ''));
          }
          catch (e) { photoStatus(errorText(e), true); }
        }
        await refreshPhotos();
      };
      input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); } });
      input.addEventListener('blur', () => finish(true));
      requestAnimationFrame(() => { input.focus(); input.select(); });
      caption = item('div', 'photo-caption', input);
    } else {
      caption = item('div', 'photo-caption', el('span', p.name, 'photo-name'), el('small', fmtBytes(p.size)));
      caption.title = p.name + (p.modified ? ' · ' + new Date(p.modified).toLocaleString('zh-TW') : '');
    }
    const confirming = photoUI.confirm === p.name;
    const acts = item('div', 'photo-actions',
      ...(isPdf || isDoc ? [button('開啟', () => openAttachment(p.name), 'ghost')] : []),
      ...(isPdf && !hasDoc(p.name) ? [photoUI.converting === p.name ? button('確定送出轉換？', () => convertPdf(p.name), 'primary') : docMenu(p)] : []),
      button('下載', () => downloadPhoto(p.name), 'ghost'),
      button('改名', () => { photoUI.renaming = p.name; photoUI.confirm = null; renderPhotos(); }, 'ghost'),
      button(confirming ? (isPdf && hasDoc(p.name) ? '確定刪除（含文字版）？' : '確定刪除？') : '刪除', () => deletePhoto(p.name), 'ghost' + (confirming ? ' danger' : '')));
    const tile = ctx(item('figure', 'photo-tile' + (confirming ? ' confirming' : ''), thumb, caption, acts), () => photoMenu(p));
    if (photoUI.converting === p.name) tile.append(convertNote());
    const doc = isPdf && docOf(p.name);
    if (doc) {
      const when = doc.modified ? new Date(doc.modified).toLocaleDateString('zh-TW') + (doc.uploaded ? ' 上傳' : ' 轉換') : '';
      const again = button(photoUI.converting === p.name ? '確定重新轉換？' : (doc.uploaded ? '用 AI 轉換' : '重新轉換'), () => { photoUI.replacing = null; convertPdf(p.name); }, photoUI.converting === p.name ? 'primary' : 'ghost');
      const replacing = photoUI.replacing === p.name;
      const replace = button(replacing ? '確定換掉目前的文字版？' : '換成我的檔案…', () => {
        if (!replacing) { photoUI.replacing = p.name; photoUI.converting = null; renderPhotos(); return; }
        attachDoc(p.name);
      }, replacing ? 'primary' : 'ghost');
      replace.title = '上傳你自己轉好的 .md 或 .txt，取代目前的文字版（也可以直接把檔案拖到這張卡片上）';
      const source = doc.uploaded ? `來源：自行上傳（${doc.by}）` : doc.by ? '轉換模型：' + doc.by : '';
      const row = item('div', 'doc-pair',
        item('div', 'doc-pair-info', el('strong', doc.uploaded ? '↳ 文字版（自行上傳）' : '↳ AI 文字版'), el('small', [fmtBytes(doc.size), when].filter(Boolean).join(' · ')),
          source ? el('small', source, 'doc-by') : ''),
        item('div', 'doc-pair-actions', button('開啟文字版', () => openAttachment(doc.name), 'ghost'), again, replace));
      row.title = `${doc.name}${source ? '\n' + source : ''}\n問答時會自動引用其中相關條文；內容以 PDF 為準。`;
      tile.append(row);
    }
    const pending = photoUI.pendingDrop?.pdf === p.name && photoUI.pendingDrop;
    if (pending) tile.append(item('div', 'callout photo-note doc-confirm', el('p', `要用「${pending.file.name}」取代目前的文字版嗎？`),
      item('div', 'actions', button('取代', () => dropDoc(p.name, pending.file, true), 'primary'), button('取消', () => { photoUI.pendingDrop = null; renderPhotos(); }, 'ghost'))));
    if (isPdf) {
      // Drop a .md / .txt on a PDF to make it that PDF's text version; anything else uploads as usual.
      tile.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); tile.classList.add('doc-drop'); });
      tile.addEventListener('dragleave', () => tile.classList.remove('doc-drop'));
      tile.addEventListener('drop', e => {
        e.preventDefault(); e.stopPropagation(); tile.classList.remove('doc-drop');
        $('#photo-dialog')?.classList.remove('dropping');
        const files = [...(e.dataTransfer?.files || [])];
        const text = files.find(isTextFile);
        if (text) dropDoc(p.name, text); else if (files.length) dropPhotos(files);
      });
      tile.title = '可以把自己轉好的 .md 拖到這裡，當作這份 PDF 的文字版';
    }
    grid.append(tile);
  });
  body.replaceChildren(grid);
  loadThumbs();
  renderViewer();
}

async function loadThumbs() {
  const token = ++photoUI.token, size = photoUI.size, id = photoUI.id;
  for (const p of photoImages()) {
    const key = size + '|' + p.name;
    if (photoUI.cache.has(key)) continue;
    try {
      const url = await deskApi.photoPreview(id, p.name, PHOTO_SIZES[size].gen);
      if (token !== photoUI.token) return;
      photoUI.cache.set(key, url);
      const img = [...document.querySelectorAll('#photo-body img')].find(i => i.alt === p.name);
      if (img) img.src = url;
    } catch { if (token !== photoUI.token) return; }
  }
}

async function uploadPhotos() {
  if (photoUI.busy) return;
  photoUI.busy = true; photoStatus('');
  try {
    const added = await deskApi.uploadPhotos(photoUI.id);
    if (added?.length) photoStatus(`已加入 ${added.length} 張：${added.join('、')}`);
  } catch (e) { photoStatus(errorText(e), true); }
  finally { photoUI.busy = false; }
  await refreshPhotos();
}

const readBase64 = f => new Promise((ok, fail) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] || ''); r.onerror = fail; r.readAsDataURL(f); });
const isTextFile = f => /\.(md|txt)$/i.test(f?.name || '');

async function dropPhotos(files) {
  const picked = [...files].filter(f => /^(image\/(jpeg|png|webp)|application\/pdf)$/.test(f.type) || /\.(jpe?g|png|webp|pdf|md|txt)$/i.test(f.name));
  if (!picked.length) { photoStatus('只接受 JPG、PNG、WebP 圖片、PDF，或 .md／.txt 文字檔。', true); return; }
  photoStatus(`正在加入 ${picked.length} 個檔案…`);
  const added = [];
  for (const f of picked) {
    const limit = isTextFile(f) ? 2 : 50;
    if (f.size > limit * 1024 * 1024) { photoStatus(`${f.name} 超過 ${limit} MB。`, true); continue; }
    try { added.push(await deskApi.addPhotoData(photoUI.id, f.name, await readBase64(f))); }
    catch (e) { photoStatus(errorText(e), true); }
  }
  if (added.length) photoStatus(`已加入 ${added.length} 個檔案：${added.join('、')}`);
  await refreshPhotos();
}

/** 「取得文字版 ▾」：用 AI 轉換，或上傳自己轉好的 .md。 */
function docMenu(p) {
  const m = item('details', 'doc-menu', el('summary', '取得文字版 ▾'));
  m.append(item('div', 'doc-menu-list',
    button('用 AI 轉換…', () => { m.open = false; convertPdf(p.name); }, 'ghost'),
    button('上傳我轉好的 .md…', () => { m.open = false; attachDoc(p.name); }, 'ghost'),
    el('small', '也可以把 .md 直接拖到這張卡片上', 'muted')));
  m.querySelector('summary').title = '文字版讓 AI 問答能引用條文；可以用 AI 轉換，或用你自己的工具轉好再上傳';
  return m;
}
/** 上傳自己轉好的 .md／.txt，當作這份 PDF 的文字版。 */
async function attachDoc(pdf) {
  if (photoUI.busy || state.busyAI) { photoStatus('請先等目前的工作結束。', true); return; }
  photoUI.busy = true; photoUI.replacing = null; photoUI.converting = null;
  try {
    const name = await deskApi.attachDoc(photoUI.id, pdf);
    if (name) photoStatus(`已把你的檔案存成「${name}」，與「${pdf}」配對；之後問答會自動挑選相關條文。`);
  } catch (e) { photoStatus(errorText(e), true); }
  finally { photoUI.busy = false; }
  await refreshPhotos();
}
/** 把 .md／.txt 拖到 PDF 卡片上；已有文字版時先確認。 */
async function dropDoc(pdf, file, confirmed = false) {
  if (photoUI.busy || state.busyAI) { photoStatus('請先等目前的工作結束。', true); return; }
  if (file.size > 2 * 1024 * 1024) { photoStatus(`${file.name} 超過 2 MB。`, true); return; }
  if (hasDoc(pdf) && !confirmed) { photoUI.pendingDrop = {pdf, file}; renderPhotos(); return; }
  photoUI.pendingDrop = null; photoUI.busy = true;
  try {
    const name = await deskApi.addDocData(photoUI.id, pdf, file.name, await readBase64(file));
    photoStatus(`已把「${file.name}」存成「${name}」，與「${pdf}」配對；之後問答會自動挑選相關條文。`);
  } catch (e) { photoStatus(errorText(e), true); }
  finally { photoUI.busy = false; }
  await refreshPhotos();
}

async function downloadPhoto(name) {
  try { if (await deskApi.downloadPhoto(photoUI.id, name)) photoStatus(`已下載 ${name}`); }
  catch (e) { photoStatus(errorText(e), true); }
}

async function deletePhoto(name) {
  if (photoUI.confirm !== name) { photoUI.confirm = name; renderPhotos(); return; }
  photoUI.confirm = null;
  const doc = name.toLowerCase().endsWith('.pdf') && docOf(name);
  try {
    await deskApi.deletePhoto(photoUI.id, name); forgetPhoto(name); // the backend takes the PDF's text version along
    if (doc) forgetPhoto(doc.name);
    photoStatus(`已刪除 ${name}` + (doc ? '（含 AI 文字版）' : '') + '，30 天內可在「設定 → 最近刪除」還原。');
  }
  catch (e) { photoStatus(errorText(e), true); }
  photoUI.view = -1;
  await refreshPhotos();
}

function renderViewer() {
  const v = $('#photo-viewer');
  const list = photoImages();
  const p = list[photoUI.view];
  if (!p) { v.hidden = true; return; }
  v.hidden = false;
  const img = el('img'); img.alt = p.name;
  const key = 'xl|' + p.name;
  const small = photoUI.cache.get(photoUI.size + '|' + p.name);
  if (photoUI.cache.has(key)) img.src = photoUI.cache.get(key);
  else {
    if (small) img.src = small;
    const view = photoUI.view;
    deskApi.photoPreview(photoUI.id, p.name, 2000).then(url => {
      photoUI.cache.set(key, url);
      if (photoUI.view === view) img.src = url;
    }).catch(e => photoStatus(errorText(e), true));
  }
  const n = list.length;
  const go = d => { photoUI.view = (photoUI.view + d + n) % n; renderViewer(); };
  const prev = button('‹', () => go(-1), 'viewer-nav prev'); prev.setAttribute('aria-label', '上一張'); prev.disabled = n < 2;
  const next = button('›', () => go(1), 'viewer-nav next'); next.setAttribute('aria-label', '下一張'); next.disabled = n < 2;
  const close = button('×', () => { photoUI.view = -1; renderViewer(); }, 'icon-btn viewer-close'); close.setAttribute('aria-label', '關閉預覽');
  v.replaceChildren(
    item('header', 'viewer-bar', el('strong', p.name), el('small', `${photoUI.view + 1} / ${n} · ${fmtBytes(p.size)}`), el('span', '', 'spacer'),
      button('下載', () => downloadPhoto(p.name), 'ghost'), close),
    item('div', 'viewer-stage', prev, img, next));
  close.focus();
}

$('#photo-upload').addEventListener('click', uploadPhotos);
$('#photo-folder').addEventListener('click', async () => {
  try { await deskApi.openPolicyFolder(photoUI.id); } catch (e) { photoStatus(errorText(e), true); }
});
$('#photo-close').addEventListener('click', () => dialog('photo-dialog').close());
{
  const d = dialog('photo-dialog');
  d.addEventListener('cancel', e => { if (photoUI.view >= 0) { e.preventDefault(); photoUI.view = -1; renderViewer(); } });
  d.addEventListener('close', () => { photoUI.view = -1; photoUI.token++; photoStatus(''); });
  d.addEventListener('keydown', e => {
    if (photoUI.view < 0 || e.target.tagName === 'INPUT') return;
    const n = photoImages().length;
    if (e.key === 'ArrowLeft') { photoUI.view = (photoUI.view - 1 + n) % n; renderViewer(); }
    if (e.key === 'ArrowRight') { photoUI.view = (photoUI.view + 1) % n; renderViewer(); }
  });
  d.addEventListener('dragover', e => { e.preventDefault(); d.classList.add('dropping'); });
  d.addEventListener('dragleave', e => { if (e.target === d) d.classList.remove('dropping'); });
  d.addEventListener('drop', e => { e.preventDefault(); d.classList.remove('dropping'); if (e.dataTransfer?.files?.length) dropPhotos(e.dataTransfer.files); });
}

$('#pick-first').addEventListener('click',event=>choose(event.currentTarget));
$('#open-settings').addEventListener('click',()=>openSettings());
$('#open-help').addEventListener('click',()=>openHelp());
$('#user-switch').addEventListener('click',event=>userMenu(event.currentTarget));
paintHelpDot();
for(const b of document.querySelectorAll('nav [data-view]')) {
  b.addEventListener('click',()=>{ state.page=b.dataset.view; showStatus(''); render(); $('#main').focus(); });
}
for(const b of document.querySelectorAll('[data-close]')) {
  b.addEventListener('click',()=>{
    const d=dialog(b.dataset.close);
    if (d.querySelector('button[type="submit"]:disabled, #delete-confirmed:disabled')) return;
    if(d.id==='consent-dialog') preview=null;
    if(d.id==='record-dialog') editing=null;
    if(d.id==='delete-dialog') removing=null;
    if(d.id==='policy-drawer') listUI.drawer=null;
    d.close();
  });
}
for(const d of document.querySelectorAll('dialog')) d.addEventListener('cancel',e=>{
  if(d.querySelector('button[type="submit"]:disabled, #delete-confirmed:disabled')) e.preventDefault();
  else if(d.id==='consent-dialog') preview=null;
  else if(d.id==='record-dialog') editing=null;
  else if(d.id==='delete-dialog') removing=null;
});
$('#record-form').addEventListener('submit', saveRecord);
$('#delete-confirmed').addEventListener('click', deleteRecord);
$('#delete-detach').addEventListener('click', deleteRecord);
$('#send-confirmed').addEventListener('click', sendAI);

diag('renderer_ready');
openLast();
$('#update-btn')?.addEventListener('click', () => openSettings('about'));
setTimeout(startupUpdateCheck, 4000);

})();
