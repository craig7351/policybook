'use strict';
// 共用工具、全域狀態、開啟資料夾與啟動流程。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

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
