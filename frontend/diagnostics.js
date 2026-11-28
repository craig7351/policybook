'use strict';

(() => {
  const allowed = new Set([
    'diagnostics_loaded', 'renderer_loaded', 'renderer_ready', 'renderer_error',
    'renderer_resource_failed', 'renderer_promise_rejected', 'preload_available', 'preload_missing',
    'pick_clicked', 'pick_requested', 'pick_opened', 'pick_cancelled', 'pick_error',
    'pick_no_bridge', 'pick_not_ready', 'pick_still_waiting', 'vault_list_error',
    'clipboard_ipc_error', 'clipboard_fallback_used', 'auto_open_done', 'auto_open_skipped',
  ]);
  const events = [];
  let ready = false;
  let refreshOnEvent = () => {};
  // Fixed startup codes, or generated ones such as ipc_save_note_ok / page_notes.
  const pattern = /^(ipc|page|ui)_[a-z0-9_]{1,50}$/;
  const mark = (code, ms) => {
    if (!allowed.has(code) && !pattern.test(code)) return;
    if (code === 'renderer_ready') ready = true;
    if (events.length >= 200) events.shift();
    const entry = {code, at: Date.now()};
    if (Number.isFinite(ms)) entry.ms = Math.max(0, Math.round(ms));
    events.push(entry);
    refreshOnEvent();
  };
  Object.defineProperty(window, 'deskDiagnostics', {value: Object.freeze({mark})});
  mark('diagnostics_loaded');

  const hasPickBridge = () => typeof window.desk?.pickVault === 'function';
  mark(hasPickBridge() ? 'preload_available' : 'preload_missing');
  window.addEventListener('error', e => {
    if (e.target instanceof HTMLScriptElement && /^app\/[\w-]+\.js$/.test(e.target.getAttribute('src') || '')) {
      mark('renderer_resource_failed');
    } else if (e.target === window || e instanceof ErrorEvent) mark('renderer_error');
  }, true);
  window.addEventListener('unhandledrejection', () => mark('renderer_promise_rejected'));

  const fallbackText = () => ['家保簿 PolicyBook 啟動診斷', ...events.map(e => e.ms == null ? e.code : `${e.code} ${e.ms}ms`)].join('\n');
  const panel = document.getElementById('debug-panel');
  const output = document.getElementById('debug-output');
  const source = document.getElementById('debug-source');
  const triggers = Array.from(document.querySelectorAll('[data-toggle-debug]'));
  let generation = 0, timer = null, pending = false, again = false, opener = null;
  const announce = (msg, button) => {
    const id = panel.contains(button) ? 'debug-copy-status' :
      document.getElementById('welcome').hidden ? 'shell-copy-status' : 'welcome-copy-status';
    document.getElementById(id).textContent = msg;
  };
  const showDebug = (text, caption) => {
    if (output.textContent !== text) {
      const nearBottom = output.scrollHeight - output.scrollTop - output.clientHeight <= 24;
      output.textContent = text;
      if (nearBottom) output.scrollTop = output.scrollHeight;
    }
    if (source.textContent !== caption) source.textContent = caption;
  };
  async function refreshDebug() {
    if (panel.hidden) return;
    if (pending) { again = true; return; }
    clearTimeout(timer);
    timer = null;
    pending = true;
    const ownGeneration = generation;
    const local = events.slice();
    try {
      if (typeof window.desk?.getDiagnostics === 'function') {
        const result = await window.desk.getDiagnostics(local);
        if (ownGeneration !== generation || panel.hidden) return;
        if (typeof result?.text === 'string') {
          showDebug(result.text, '應用程式與介面事件 · 即時更新');
          return;
        }
      }
      if (ownGeneration === generation && !panel.hidden) showDebug(fallbackText(), '目前只顯示介面事件');
    } catch {
      if (ownGeneration === generation && !panel.hidden) showDebug(fallbackText(), '無法讀取應用程式事件，目前只顯示介面事件');
    } finally {
      pending = false;
      if (!panel.hidden) {
        const delay = again || ownGeneration !== generation ? 120 : 750;
        again = false;
        timer = setTimeout(refreshDebug, delay);
      }
    }
  }
  function setDebug(open, trigger = null) {
    ++generation;
    clearTimeout(timer);
    timer = null;
    again = false;
    panel.hidden = !open;
    for (const control of triggers) control.setAttribute('aria-expanded', String(open));
    if (open) {
      opener = trigger;
      showDebug(fallbackText(), '正在讀取診斷記錄…');
      output.focus();
      void refreshDebug();
    } else {
      if (opener && opener.getClientRects().length) opener.focus();
      opener = null;
    }
  }
  refreshOnEvent = () => {
    if (panel.hidden || pending) { if (pending && !panel.hidden) again = true; return; }
    clearTimeout(timer);
    timer = setTimeout(refreshDebug, 120);
  };
  for (const trigger of triggers) trigger.addEventListener('click', () => setDebug(panel.hidden, trigger));
  document.getElementById('debug-close').addEventListener('click', () => setDebug(false));
  panel.addEventListener('keydown', event => { if (event.key === 'Escape') setDebug(false); });
  function manualText(text) {
    const modal = document.getElementById('diagnostics-dialog');
    const box = document.getElementById('diagnostics-text');
    box.value = text;
    if (!modal.open) modal.showModal();
    box.focus();
    box.select();
    return box;
  }
  async function copy(event) {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      if (typeof window.desk?.copyDiagnostics === 'function') {
        try {
          const result = await window.desk.copyDiagnostics(events.slice());
          if (typeof result?.text === 'string' || result?.copied === true || result === true) {
            announce('已複製診斷記錄（不含檔案路徑或內容）。', button);
            return;
          }
          mark('clipboard_ipc_error');
        } catch { mark('clipboard_ipc_error'); }
      }
      mark('clipboard_fallback_used');
      const text = fallbackText();
      try {
        if (typeof navigator.clipboard?.writeText === 'function') {
          await navigator.clipboard.writeText(text);
          announce('已複製診斷記錄（不含檔案路徑或內容）。', button);
          return;
        }
      } catch {}
      manualText(text);
      announce('請手動複製診斷記錄。', button);
    } finally { button.disabled = false; }
  }

  document.getElementById('diagnostics-done').addEventListener('click', () => document.getElementById('diagnostics-dialog').close());
  const staticFallback = document.getElementById('diagnostics-static');
  const buttons = document.querySelectorAll('[data-copy-diagnostics]');
  for (const b of buttons) b.addEventListener('click', copy);
  staticFallback.hidden = true;
  document.getElementById('pick-first').addEventListener('click', () => {
    mark('pick_clicked');
    if (ready && hasPickBridge()) return;
    mark(hasPickBridge() ? 'pick_not_ready' : 'pick_no_bridge');
    document.getElementById('welcome-status').textContent =
      '資料夾選擇功能未能啟動。請按「複製診斷記錄」提供狀況。';
  });
  document.getElementById('pick-again')?.addEventListener('click', () => mark('pick_clicked'));
})();
