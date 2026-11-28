'use strict';

(() => {
  const core = window.__TAURI__?.core;
  if (typeof core?.invoke !== 'function') return;
  // Polled or per-thumbnail commands would flood the Debug log.
  const quiet = new Set(['get_diagnostics', 'copy_diagnostics', 'ai_progress', 'photo_preview', 'update_progress']);
  const invoke = (command, args) => {
    const result = core.invoke(command, args);
    if (quiet.has(command)) return result;
    const started = Date.now();
    const note = outcome => window.deskDiagnostics?.mark(`ipc_${command}_${outcome}`, Date.now() - started);
    Promise.resolve(result).then(() => note('ok'), () => note('error'));
    return result;
  };
  const desk = Object.freeze({
    pickVault: () => invoke('pick_vault'),
    openLastVault: () => invoke('open_last_vault'),
    list: kind => invoke('list', {kind}),
    save: (kind, value) => invoke('save', {kind, value}),
    remove: (kind, id) => invoke('remove', {kind, id}),
    pickImages: () => invoke('pick_images'),
    attachPhotos: (id, photos) => invoke('attach_photos', {id, photos}),
    openPolicyFolder: id => invoke('open_policy_folder', {id}),
    listPhotos: id => invoke('list_photos', {id}),
    photoPreview: (id, name, size) => invoke('photo_preview', {id, name, size}),
    uploadPhotos: id => invoke('upload_photos', {id}),
    addPhotoData: (id, name, data) => invoke('add_photo_data', {id, name, data}),
    attachDoc: (id, pdf) => invoke('attach_doc', {id, pdf}),
    addDocData: (id, pdf, name, data) => invoke('add_doc_data', {id, pdf, name, data}),
    downloadPhoto: (id, name) => invoke('download_photo', {id, name}),
    renamePhoto: (id, name, newName) => invoke('rename_photo', {id, name, newName}),
    deletePhoto: (id, name) => invoke('delete_photo', {id, name}),
    openAttachment: (id, name) => invoke('open_attachment', {id, name}),
    convertPdf: (id, name, engine, model) => invoke('convert_pdf', {id, name, engine: engine || 'claude', model: model || ''}),
    listChats: () => invoke('list_chats'),
    getChat: id => invoke('get_chat', {id}),
    saveChat: value => invoke('save_chat', {value}),
    removeChat: id => invoke('remove_chat', {id}),
    listNotes: () => invoke('list_notes'),
    getNote: id => invoke('get_note', {id}),
    saveNote: note => invoke('save_note', {note}),
    removeNote: id => invoke('remove_note', {id}),
    openNotesFolder: () => invoke('open_notes_folder'),
    recentVaults: () => invoke('recent_vaults'),
    openRecentVault: index => invoke('open_recent_vault', {index}),
    forgetRecentVault: index => invoke('forget_recent_vault', {index}),
    startOptions: () => invoke('start_options'),
    setAskOnStart: ask => invoke('set_ask_on_start', {ask}),
    setProfileName: name => invoke('set_profile_name', {name}),
    listTrash: () => invoke('list_trash'),
    restoreTrash: id => invoke('restore_trash', {id}),
    deleteTrash: id => invoke('delete_trash', {id: id ?? null}),
    updateOptions: () => invoke('update_options'),
    setAutoUpdate: on => invoke('set_auto_update', {on: !!on}),
    checkUpdate: startup => invoke('check_update', {startup: !!startup}),
    updateProgress: () => invoke('update_progress'),
    installUpdate: () => invoke('install_update'),
    openReleasePage: () => invoke('open_release_page'),
    getPrefs: () => invoke('get_prefs'),
    savePrefs: prefs => invoke('save_prefs', {prefs}),
    openVaultFolder: () => invoke('open_vault_folder'),
    downloadFiles: items => invoke('download_files', {items}),
    prepareAI: input => invoke('prepare_ai', {input}),
    runAI: token => invoke('run_ai', {token}),
    aiProgress: () => invoke('ai_progress'),
    probeAI: engine => invoke('probe_ai', {engine}),
    aiQuota: engine => invoke('ai_quota', {engine}),
    valueTables: () => invoke('value_tables'),
    refreshClaudeQuota: () => invoke('refresh_claude_quota'),
    listModels: engine => invoke('list_models', {engine}),
    chooseClaude: engine => invoke('choose_claude', {engine}),
    getDiagnostics: rendererEvents => invoke('get_diagnostics', {rendererEvents}),
    copyDiagnostics: rendererEvents => invoke('copy_diagnostics', {rendererEvents}),
  });
  Object.defineProperty(window, 'desk', {value: desk});
})();
