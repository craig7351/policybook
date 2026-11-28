'use strict';
// AI 對話紀錄：清單、開啟、改名、刪除。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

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
