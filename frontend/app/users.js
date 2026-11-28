'use strict';
// 使用者（每人一個資料夾）：切換、命名、新增、啟動時選人。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

// ---------- 使用者（每人一個資料夾） ----------
const baseName = root => String(root || '').split(/[\\/]/).filter(Boolean).pop() || String(root || '');
const userLabel = (name, root) => name || baseName(root);
const userHue = name => { let h = 0; for (const c of name || '') h = (h * 31 + c.codePointAt(0)) % 360; return String(h); };
function avatar(name, cls = 'avatar') {
  const a = el('span', [...(name || '?')][0], cls);
  a.style.setProperty('--hue', userHue(name));
  a.setAttribute('aria-hidden', 'true');
  return a;
}

function paintUser() {
  const name = userLabel(state.userName, state.root);
  $('#user-name').textContent = name;
  const a = $('#user-avatar');
  a.textContent = [...name][0] || '?';
  a.style.setProperty('--hue', userHue(name));
  $('#user-switch').title = `切換使用者（目前資料夾：${state.root}）`;
}

async function userMenu(anchor) {
  let list = [];
  try { list = await deskApi.recentVaults(); } catch {}
  const r = anchor.getBoundingClientRect();
  showCtx([
    ...list.map(u => ({label: userLabel(u.name, u.root), hint: u.current ? '使用中' : u.exists ? '' : '找不到資料夾',
      disabled: u.current || !u.exists || state.busyAI, run: () => switchUser(u.index)})),
    'sep',
    state.userName ? null : {label: '替目前的使用者命名…', run: () => nameUser()},
    {label: '＋ 新增使用者…', disabled: state.busyAI, run: () => addUser(anchor)},
    {label: '管理使用者…', run: () => openSettings('folder')},
  ], r.left, r.bottom + 4, anchor);
}

async function switchUser(index) {
  if (state.busyAI) { showStatus('AI 還在處理中，完成後再切換使用者。', true); return; }
  const selected = await deskApi.openRecentVault(index);
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  diag('user_switched');
  await enter(selected);
}

/** Opens Settings → 使用者 with the name field focused. */
function nameUser(message = '') {
  settingsUI.focusName = true;
  openSettings('folder');
  if (message) settingsStatus(message);
}

/** A new person = a new (or someone's existing) folder, then ask for a name. */
async function addUser(btn) {
  const before = state.root;
  await choose(btn);
  if (state.root && state.root !== before && !state.userName) nameUser('已新增。替這位使用者取個名字，切換時比較好認。');
}

/** Startup: when asked to, show everyone's card instead of opening the last folder. */
async function showUserPick() {
  let list = [];
  try { list = (await deskApi.recentVaults()).filter(u => u.exists); } catch { return false; }
  if (list.length < 2) return false;
  const box = $('#user-pick');
  const lock = on => { for (const b of box.querySelectorAll('button')) b.disabled = on; $('#pick-first').disabled = on; };
  const cards = list.map(u => {
    const label = userLabel(u.name, u.root);
    const b = button('', async () => {
      lock(true);
      $('#welcome-status').textContent = '';
      try { const selected = await deskApi.openRecentVault(u.index); diag('user_pick_opened'); await enter(selected); }
      catch (e) { $('#welcome-status').textContent = errorText(e); lock(false); }
    }, 'user-card');
    b.append(avatar(label, 'avatar big'), el('strong', label));
    b.title = u.root;
    return b;
  });
  const ask = checkOf(true, v => { deskApi.setAskOnStart(v).catch(() => {}); }, '每次啟動都先選擇使用者');
  box.replaceChildren(el('h2', '要開啟誰的保單？'), item('div', 'user-cards', ...cards), ask);
  $('#welcome-intro').hidden = true;
  const first = $('#pick-first');
  first.textContent = '開啟其他資料夾…';
  first.classList.remove('primary');
  box.hidden = false;
  cards[0].focus();
  diag('user_pick_shown');
  return true;
}
