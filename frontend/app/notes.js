'use strict';
// 筆記：多本 Markdown 筆記，可用 @ 連結保單。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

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
