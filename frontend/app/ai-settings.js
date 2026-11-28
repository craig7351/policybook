'use strict';
// AI 引擎與模型、免責聲明、下載建議卡、AI 額度、設定 → AI 與診斷。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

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
