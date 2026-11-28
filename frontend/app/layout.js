'use strict';
// 可拖曳的分隔線與整頁重繪（render）。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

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
