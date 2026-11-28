'use strict';
// 右鍵選單與各種項目的選單內容。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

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
