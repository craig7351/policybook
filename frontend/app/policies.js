'use strict';
// 總覽、保單清單（大卡／小卡／清單）、顏色標籤、保單價值曲線、詳情抽屜、理賠頁。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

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
