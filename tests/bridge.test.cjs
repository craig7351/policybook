'use strict';
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');
const source = readFileSync(path.join(__dirname, '../frontend/bridge.js'), 'utf8');
test('only curated IPC methods, with exact names and argument shapes', () => {
  const seen = [];
  const sandbox = {window: {__TAURI__: {core: {invoke: (cmd, args) => seen.push(JSON.stringify([cmd, args]))}}}};
  vm.runInNewContext(source, sandbox);
  const d = sandbox.window.desk;
  d.pickVault(); d.openLastVault(); d.list('policies'); d.save('claims', {fake: true}); d.remove('claims','123');
  d.pickImages(); d.attachPhotos('p1',['a.jpg']); d.openPolicyFolder('p1'); d.listPhotos('p1'); d.photoPreview('p1','a.jpg',320); d.uploadPhotos('p1'); d.addPhotoData('p1','a.jpg','AA=='); d.downloadPhoto('p1','a.jpg'); d.renamePhoto('p1','a.jpg','b'); d.deletePhoto('p1','b.jpg'); d.openAttachment('p1','c.pdf'); d.convertPdf('p1','c.pdf','agy','gemini-3.8-flash-low'); d.attachDoc('p1','c.pdf'); d.addDocData('p1','c.pdf','c.md','AA=='); d.listChats(); d.getChat('c1'); d.saveChat({title:'t',messages:[]}); d.removeChat('c1'); d.listNotes(); d.getNote('n1'); d.saveNote({title:'t',body:''}); d.removeNote('n1'); d.openNotesFolder(); d.recentVaults(); d.openRecentVault(2); d.forgetRecentVault(1); d.startOptions(); d.setAskOnStart(true); d.setProfileName('小明'); d.listTrash(); d.restoreTrash('t1'); d.deleteTrash('t1'); d.deleteTrash(); d.updateOptions(); d.setAutoUpdate(false); d.checkUpdate(true); d.checkUpdate(); d.installUpdate(); d.openReleasePage(); d.getPrefs(); d.savePrefs({remindDays:30}); d.openVaultFolder(); d.downloadFiles([{policyId:'p1',url:'https://a/b.pdf'}]); d.prepareAI({mode: 'ask', question: 'synthetic'}); d.runAI('token'); d.aiProgress();
  d.probeAI('codex'); d.aiQuota('codex'); d.valueTables(); d.refreshClaudeQuota(); d.listModels('agy'); d.chooseClaude('agy'); d.getDiagnostics([]); d.copyDiagnostics(['renderer_ready']);
  assert.deepEqual(seen.map(JSON.parse), [
    ['pick_vault',null], ['open_last_vault',null], ['list',{kind:'policies'}], ['save',{kind:'claims',value:{fake:true}}],
    ['remove',{kind:'claims',id:'123'}], ['pick_images',null], ['attach_photos',{id:'p1',photos:['a.jpg']}], ['open_policy_folder',{id:'p1'}],
    ['list_photos',{id:'p1'}], ['photo_preview',{id:'p1',name:'a.jpg',size:320}], ['upload_photos',{id:'p1'}],
    ['add_photo_data',{id:'p1',name:'a.jpg',data:'AA=='}], ['download_photo',{id:'p1',name:'a.jpg'}],
    ['rename_photo',{id:'p1',name:'a.jpg',newName:'b'}], ['delete_photo',{id:'p1',name:'b.jpg'}], ['open_attachment',{id:'p1',name:'c.pdf'}], ['convert_pdf',{id:'p1',name:'c.pdf',engine:'agy',model:'gemini-3.8-flash-low'}], ['attach_doc',{id:'p1',pdf:'c.pdf'}], ['add_doc_data',{id:'p1',pdf:'c.pdf',name:'c.md',data:'AA=='}], ['list_chats',null], ['get_chat',{id:'c1'}],
    ['save_chat',{value:{title:'t',messages:[]}}], ['remove_chat',{id:'c1'}], ['list_notes',null], ['get_note',{id:'n1'}], ['save_note',{note:{title:'t',body:''}}], ['remove_note',{id:'n1'}], ['open_notes_folder',null], ['recent_vaults',null], ['open_recent_vault',{index:2}], ['forget_recent_vault',{index:1}], ['start_options',null], ['set_ask_on_start',{ask:true}], ['set_profile_name',{name:'小明'}], ['list_trash',null], ['restore_trash',{id:'t1'}], ['delete_trash',{id:'t1'}], ['delete_trash',{id:null}], ['update_options',null], ['set_auto_update',{on:false}], ['check_update',{startup:true}], ['check_update',{startup:false}], ['install_update',null], ['open_release_page',null], ['get_prefs',null], ['save_prefs',{prefs:{remindDays:30}}], ['open_vault_folder',null], ['download_files',{items:[{policyId:'p1',url:'https://a/b.pdf'}]}], ['prepare_ai',{input:{mode:'ask',question:'synthetic'}}],
    ['run_ai',{token:'token'}], ['ai_progress',null], ['probe_ai',{engine:'codex'}], ['ai_quota',{engine:'codex'}], ['value_tables',null], ['refresh_claude_quota',null], ['list_models',{engine:'agy'}], ['choose_claude',{engine:'agy'}],
    ['get_diagnostics',{rendererEvents:[]}], ['copy_diagnostics',{rendererEvents:['renderer_ready']}],
  ]);
  assert.equal(Object.getOwnPropertyDescriptor(sandbox.window,'desk').configurable,false);
  assert.equal(Object.isFrozen(d),true);
});
test('plain browser gains no dummy filesystem bridge', () => {
  const ctx = {window:{}};
  vm.runInNewContext(source,ctx);
  assert.equal(ctx.window.desk,undefined);
});
