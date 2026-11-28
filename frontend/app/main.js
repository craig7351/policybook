'use strict';
// 把按鈕與對話框接上事件，然後開啟上次的資料夾。最後載入。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

$('#pick-first').addEventListener('click',event=>choose(event.currentTarget));
$('#open-settings').addEventListener('click',()=>openSettings());
$('#open-help').addEventListener('click',()=>openHelp());
$('#user-switch').addEventListener('click',event=>userMenu(event.currentTarget));
paintHelpDot();
for(const b of document.querySelectorAll('nav [data-view]')) {
  b.addEventListener('click',()=>{ state.page=b.dataset.view; showStatus(''); render(); $('#main').focus(); });
}
for(const b of document.querySelectorAll('[data-close]')) {
  b.addEventListener('click',()=>{
    const d=dialog(b.dataset.close);
    if (d.querySelector('button[type="submit"]:disabled, #delete-confirmed:disabled')) return;
    if(d.id==='consent-dialog') preview=null;
    if(d.id==='record-dialog') editing=null;
    if(d.id==='delete-dialog') removing=null;
    if(d.id==='policy-drawer') listUI.drawer=null;
    d.close();
  });
}
for(const d of document.querySelectorAll('dialog')) d.addEventListener('cancel',e=>{
  if(d.querySelector('button[type="submit"]:disabled, #delete-confirmed:disabled')) e.preventDefault();
  else if(d.id==='consent-dialog') preview=null;
  else if(d.id==='record-dialog') editing=null;
  else if(d.id==='delete-dialog') removing=null;
});
$('#record-form').addEventListener('submit', saveRecord);
$('#delete-confirmed').addEventListener('click', deleteRecord);
$('#delete-detach').addEventListener('click', deleteRecord);
$('#send-confirmed').addEventListener('click', sendAI);

diag('renderer_ready');
openLast();
$('#update-btn')?.addEventListener('click', () => openSettings('about'));
setTimeout(startupUpdateCheck, 4000);
