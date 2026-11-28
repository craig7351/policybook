'use strict';
// 附件管理（圖片與 PDF、AI 文字版、檢視器）。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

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
