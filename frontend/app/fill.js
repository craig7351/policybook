'use strict';
// 從文字版補齊欄位（AI 建議，逐項勾選後套用）。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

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
