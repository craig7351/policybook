// Fake Tauri IPC for the frontend smoke test. Every name, policy and number here is fictional.
// Injected before the page loads; `window.__SMOKE__` (set first) picks the scenario.
(() => {
  const opt = window.__SMOKE__ || {};
  const now = Date.now(), DAY = 86400000;
  const P = o => ({status: '生效中', frequency: '年繳', holder: '', policyNumber: '', parentId: '', premium: null, expiry: '', notes: '', term: '', startDate: '', payYears: null, sumAssured: null, ...o});
  const policies = [
    P({id: 'm1', agent: '張家豪', member: '陳志明', name: '幸福人生終身', insurer: '和平人壽', type: '壽險', premium: 32000, term: '終身', sumAssured: 1000000}),
    P({id: 'r1', agent: '張家豪', progress: '整理中', parentId: 'm1', member: '陳志明', name: '防癌終身－個人型', insurer: '和平人壽', type: '醫療險', premium: 5400, term: '終身'}),
    P({id: 'p1', agent: '林雅婷', beneficiary: '未指定（依法定繼承）', rate: 2.25, contacts: '客服 0800-000-123', member: '陳志明', name: '六年期增額終身壽險（範例）', insurer: '美好人壽', type: '壽險', premium: 300000, term: '終身', startDate: '2014-04-30', payYears: 6, sumAssured: 500000}),
    P({id: 'p2', agent: '林雅婷', progress: '已完成', member: '小安', name: '新住院醫療', insurer: '青山人壽', type: '醫療險', premium: 1500, frequency: '月繳', term: '一年一約'}),
    P({id: 'p3', agent: '張家豪', member: '小安', name: '安心意外險', insurer: '福星人壽', type: '意外險', premium: 2400}),
  ];
  const claims = [{id: 'c1', policyId: 'p2', member: '小安', title: '住院三天', status: '已送件', date: '2026-10-02', amount: 9000, nextAction: '等保險公司通知'}];
  const notes = [
    {id: 'n1', title: '家庭保障健檢', body: '## 爸爸\n- 壽險：@[幸福人生終身](policy:m1)\n- [ ] 補 **實支實付** 醫療\n\n| 項目 | 內容 |\n|---|---|\n| 壽險總額 | 150 萬 |', pinned: true, policies: ['m1'], created: now - DAY, updated: now - 3600000, preview: '壽險總額 150 萬'},
    {id: 'n2', title: '理賠經驗：住院', body: '## 事件', pinned: false, policies: [], created: now, updated: now - 3 * DAY, preview: '事件'},
  ];
  const chat = {id: 'k1', title: '保障缺口', messages: [{question: '爸爸的壽險保額夠嗎？', engine: 'claude', model: 'sonnet', answer: '目前生效中的壽險合計 150 萬。', sources: ['policies/a/policy.md'], at: now}]};
  const values = () => {
    const rows = [];
    for (let y = 1; y <= 30; y++) rows.push([y, 500000 + 50000 * y, 150000 * Math.min(y, 6) * (1 + y / 100), 0, 0, 0].map(Math.round));
    return {p1: {doc: '六年期增額終身壽險（範例）.md', columns: ['年度末保險金額', '年度末解約金', '年度末減額繳清保險金額', '年度末生存滿期保險金', '年度末展期保險展期年限'], rows}};
  };
  const calls = window.__SMOKE_CALLS__ = [];
  const handlers = {
    open_last_vault: () => opt.noVault ? null : {root: 'C:/demo/志明', name: '志明'},
    start_options: () => ({askOnStart: !!opt.askOnStart, users: 3}),
    recent_vaults: () => [{index: 0, root: 'C:/demo/志明', name: '志明', current: !opt.noVault, exists: true}, {index: 1, root: 'C:/demo/雅婷', name: '雅婷', current: false, exists: true}, {index: 2, root: 'C:/demo/爸媽', name: null, current: false, exists: true}],
    open_recent_vault: () => ({root: 'C:/demo/雅婷', name: '雅婷'}),
    list: a => a.kind === 'policies' ? policies : a.kind === 'claims' ? claims : [],
    get_prefs: () => ({prefs: {remindDays: 30, warnDays: 7, ai: {models: {claude: 'sonnet', codex: '', agy: ''}}}, version: '9.9.9'}),
    save_prefs: a => a.prefs,
    list_notes: () => notes, get_note: a => notes.find(n => n.id === a.id), save_note: a => ({...a.note, id: a.note.id || 'n9', updated: now}),
    list_chats: () => [{id: 'k1', title: chat.title, updated: now}], get_chat: () => chat, save_chat: a => ({...a.value, id: 'k1'}),
    list_photos: () => [{name: '幸福人生 保單條款.pdf', kind: 'pdf', size: 812000, modified: now}, {name: '幸福人生 保單條款.md', kind: 'doc', size: 42000, modified: now, by: 'Claude Code · sonnet'}],
    value_tables: values,
    list_trash: () => [{id: 't1', kind: 'note', label: '舊筆記', deletedAt: now - DAY, expiresAt: now + 29 * DAY}],
    probe_ai: a => a.engine === 'codex' ? {ok: false, code: 'not_found'} : {ok: true, version: '2.1.0', loggedIn: true},
    list_models: () => ({models: [{id: 'sonnet', name: 'Sonnet'}]}),
    ai_quota: () => ({unsupported: true}),
    prepare_ai: a => ({token: 't', sources: [{id: 'm1', kind: 'policies', file: 'policies/陳志明 - 幸福人生終身/policy.md', markdown: '# 幸福人生終身'}], question: a.input.question, history: [], omitted: 0, masked: 1, web: false, engine: 'claude', engineLabel: 'Claude Code'}),
    update_options: () => ({auto: true, kind: 'install', lastCheck: null}),
    check_update: () => opt.update ? {version: '9.9.10', current: '9.9.9', notes: '- 測試用更新', date: now, kind: 'install'} : null,
    get_diagnostics: () => ({events: []}),
  };
  window.__TAURI__ = {core: {invoke: async (cmd, args) => {
    calls.push(cmd);
    const h = handlers[cmd];
    return h ? h(args || {}) : null;
  }}};
})();
