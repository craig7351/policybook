'use strict';
// AI 對話頁：只問一張保單、送出前確認、進度與回答。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

// ---------- 只問一張保單 ----------
const QUICK_QUESTIONS = ['這張保單保障什麼？', '什麼情況不理賠？', '要怎麼申請理賠、要準備什麼文件？', '繳費和到期要注意什麼？'];
/** 「只問」的保單（可能已被刪除，就自動取消）。 */
function focusPolicy() {
  const p = state.focus && state.policies.find(x => x.id === state.focus.id);
  if (state.focus && !p) state.focus = null;
  return p || null;
}
function focusText(p) {
  const extra = p.parentId ? '（含主約）' : ridersOf(p.id).length ? '（含附約）' : '';
  return `${p.member} · ${p.name}${extra}`;
}
function askAbout(p) {
  state.focus = {id: p.id};
  state.mode = 'ask';
  state.page = 'ai';
  showStatus('');
  render();
  requestAnimationFrame(() => $('#chat-input')?.focus());
}

function renderAI() {
  if (!state.chatsLoaded) { state.chatsLoaded = true; loadChats().then(() => { if (state.page === 'ai') render(); }); }

  const inventory=button('列出全部保單',()=>{
    state.chat.push({question:'列出全部保單',answer:state.policies.length ?
      state.policies.map(p=>[p.member,p.name,p.insurer,p.type,p.status].filter(Boolean).join(' · ')).join('\n') :
      '此資料夾目前沒有保單。',local:true,at:Date.now()});
    render();
    persistChat().then(()=>{ if(state.page==='ai') render(); });
  },'ghost');
  inventory.disabled=state.busyAI;
  const tools=item('div','chat-tools',inventory);
  tools.append(button('AI 設定',()=>openSettings('ai'),'ghost'));
  const head=item('header','chat-head',renderChatTitle(),tools);

  // Messages
  const log = el('section','','chat-log'); log.setAttribute('aria-label','對話內容'); log.id='chat-log';
  const thread = el('div','','chat-thread');
  for (const m of state.chat) {
    const when = m.at ? CHAT_TIME.format(m.at) : '';
    const meta = [m.focusLabel ? '只問：'+m.focusLabel : '', when].filter(Boolean).join(' · ');
    thread.append(ctx(item('article','msg user', el('p',m.question), meta ? el('small',meta,'msg-meta') : ''), () => questionMenu(m)));
    const a=item('article','msg assistant',
      item('div','msg-who',el('span',m.local?'本':engineOf(m.engine).short,'avatar'+(m.local?' local':' engine-'+engineOf(m.engine).key)),el('strong',m.local?'家保簿 · 本機':engineOf(m.engine).label),m.model&&!m.local?el('small',modelName(m.engine,m.model),'msg-model'):''),
      el('p',m.answer));
    if (m.sources?.length) a.append(el('small','來源：'+m.sources.join('、'),'msg-meta preserve'));
    if (m.downloads?.length && typeof deskApi.downloadFiles === 'function') a.append(downloadCard(m));
    if (!m.proposal && typeof deskApi.saveNote === 'function') a.append(saveToNoteMenu(m));
    ctx(a, () => answerMenu(m));
    if (m.proposal) {
      const hitPolicy = m.match && state.policies.find(x=>x.id===m.match.policyId);
      const target = hitPolicy && (mainOf(hitPolicy) || hitPolicy);
      const known = target ? ridersOf(target.id) : [];
      const newRiders = target ? (m.proposal.riders || []).filter(r => r?.name && !known.some(k => sameRider(k, r))) : [];
      if (target) {
        a.append(item('div','match-card',
          el('strong',`看起來屬於：${target.member} · ${target.name}`),
          m.match.reason ? el('small','判斷依據：'+m.match.reason) : '',
          m.attached ? el('small','✓ 已加入這張保單的附件：'+m.attached.join('、'),'match-done') : '',
          m.ridersAdded ? el('small','✓ 已新增附約：'+m.ridersAdded.join('、'),'match-done') : ''));
      }
      const acts = item('div','msg-actions');
      if (target && !m.attached) {
        const add = button('加入這張保單的附件', async () => {
          add.disabled = true;
          try {
            const names = await deskApi.attachPhotos(target.id, m.photos || []);
            m.attached = names; showStatus(`已把 ${names.length} 張照片轉成 WebP，存入「${target.name}」。`);
            await persistChat();
          } catch (e) { showStatus(errorText(e), true); }
          render();
        }, 'primary');
        add.disabled = state.busyAI;
        acts.append(add);
      }
      if (target && newRiders.length && !m.ridersAdded) {
        const addRiders = button(`新增 ${newRiders.length} 張附約到這張主約`, async () => {
          addRiders.disabled = true;
          try {
            m.ridersAdded = await saveRiders(target, newRiders);
            await reload(); await persistChat();
            showStatus(`已在「${target.name}」底下新增附約：${m.ridersAdded.join('、')}`);
          } catch (e) { showStatus(errorText(e), true); }
          render();
        }, m.attached ? 'primary' : '');
        addRiders.disabled = state.busyAI;
        acts.append(addRiders);
      }
      const draftButton = button(target ? '仍建立新保單' : '檢視匯入草稿',()=>openEditor('policies',null,m.proposal,m.photos));
      draftButton.disabled = state.busyAI;
      acts.append(draftButton);
      a.append(acts);
    }
    thread.append(a);
  }
  if (state.busyAI) {
    if (state.pendingQuestion) thread.append(item('article','msg user', el('p',state.pendingQuestion)));
    const pending = item('article','msg assistant pending',
      item('div','msg-who',el('span',engineOf(state.runningEngine||state.engine).short,'avatar engine-'+engineOf(state.runningEngine||state.engine).key),el('strong',engineOf(state.runningEngine||state.engine).label),el('small','','progress-time')),
      el('ol','','progress-steps'));
    pending.id = 'ai-pending';
    thread.append(pending);
    paintProgress(pending);
  }
  if (!state.chat.length && !state.busyAI) thread.append(item('div','chat-welcome',
    document.querySelector('.brand .monogram').cloneNode(true),el('h2','今天想查什麼保單？'),
    el('p','例如「哪張保單快到期？」「爸爸有哪些醫療險？」，或切換到「照片匯入」：選任何位置的照片，AI 會判斷是新保單還是現有保單的資料。','muted'),
    el('p',`目前使用 ${engineOf(state.engine).label}（可在輸入框下方切換）；送出前會預覽要分享的內容。手動管理不需要 AI。`,'muted')));
  log.append(thread);

  // Composer
  const q = el('textarea'); q.id='chat-input'; q.maxLength=4000; q.value=state.question; q.disabled=state.busyAI; q.rows=2;
  q.setAttribute('aria-label', state.mode==='ask'?'問題':'補充說明（選填）');
  const fp = state.mode==='ask' ? focusPolicy() : null;
  q.placeholder=state.mode==='ask'?(fp?`問「${fp.name}」…（Enter 送出，Shift+Enter 換行）`:'問家保簿…（Enter 送出，Shift+Enter 換行）'):'可補充成員暱稱或希望辨識的欄位（選填）';
  const autoSize=()=>{ q.style.height='auto'; q.style.height=Math.min(q.scrollHeight,200)+'px'; };
  q.addEventListener('input',()=>{state.question=q.value; autoSize();});
  q.addEventListener('keydown',e=>{ if(e.key==='Enter' && !e.shiftKey && !e.isComposing){ e.preventDefault(); prepareAI(); }});
  const mode = el('select','','pill-select'); mode.setAttribute('aria-label','對話功能');
  for (const [value,label] of [['ask','問保單問題'],['import','照片匯入新保單']]) {
    const o=el('option',label);o.value=value;mode.append(o);
  }
  mode.value=state.mode;mode.disabled=state.busyAI;
  mode.addEventListener('change',()=> { state.mode=mode.value; render(); });
  const check=el('input'); check.type='checkbox'; check.checked=state.withHistory; check.disabled=state.busyAI;
  check.addEventListener('change',()=>state.withHistory=check.checked);
  const pdfCheck=el('input'); pdfCheck.type='checkbox'; pdfCheck.checked=state.withPdf && state.engine==='claude'; pdfCheck.disabled=state.busyAI || state.engine!=='claude';
  pdfCheck.addEventListener('change',()=>state.withPdf=pdfCheck.checked);
  const noteCheck=el('input'); noteCheck.type='checkbox'; noteCheck.checked=state.withNotes; noteCheck.disabled=state.busyAI;
  noteCheck.addEventListener('change',()=>state.withNotes=noteCheck.checked);
  const webCheck=el('input'); webCheck.type='checkbox'; webCheck.checked=state.allowWeb||state.allowDownload; webCheck.disabled=state.busyAI||state.allowDownload;
  webCheck.addEventListener('change',()=>state.allowWeb=webCheck.checked);
  const dlCheck=el('input'); dlCheck.type='checkbox'; dlCheck.checked=state.allowDownload; dlCheck.disabled=state.busyAI;
  dlCheck.addEventListener('change',()=>{ state.allowDownload=dlCheck.checked; if (dlCheck.checked) state.allowWeb=true; render(); });
  const dlLabel=item('label','checkline',dlCheck,document.createTextNode('允許下載檔案到附件'));
  dlLabel.title='AI 可以建議要下載的檔案（例如條款 PDF）；實際下載前會逐筆請你確認，檔名加「【待審核】」';
  const att=el('div','','attachment-list');
  for (const a of state.images) {
    const b=button(a.name+' ×',()=> { state.images=state.images.filter(i=>i.id!==a.id); render(); });
    b.disabled=state.busyAI; b.setAttribute('aria-label','移除 '+a.name);att.append(b);
  }
  const pick=button('＋ 照片',async ()=>{
    pick.disabled=true;
    const root = state.root;
    try {
      const images=await deskApi.pickImages();
      if (state.root === root && images?.length) state.images=images;
      if (state.page === 'ai') render();
    } catch (e) { showStatus(errorText(e),true); }
    finally {pick.disabled=false;}
  },'ghost');
  pick.disabled=state.busyAI;
  const send=button('↑',prepareAI,'primary send'); send.disabled=state.busyAI;
  send.setAttribute('aria-label','預覽並確認送出'); send.title='預覽並確認送出';
  const engineSel = selectOf(ENGINES.map(e=>[e.key,e.label]), state.engine, v=>{ state.engine=v; render(); }, 'AI 引擎');
  engineSel.className='pill-select'; engineSel.disabled=state.busyAI; engineSel.title='這次要用哪個 AI 引擎（預設值在 設定 → AI）';
  const modelSel = modelSelect(state.engine, modelFor(state.engine), v=>{ state.models={...state.models,[state.engine]:v}; }, 'AI 模型');
  modelSel.className='pill-select model-select'; modelSel.disabled=state.busyAI; modelSel.title='這次要用哪個模型（預設值在 設定 → AI）';
  const pdfLabel=item('label','checkline',pdfCheck,document.createTextNode('附上原始 PDF'));
  if (state.engine!=='claude') pdfLabel.title='只有 Claude 能讀 PDF';
  const bar=item('div','compose-bar',mode,engineSel,modelSel,quotaBadge(state.engine),
    ...(state.mode==='import' ? [pick] : [
      item('label','checkline',webCheck,document.createTextNode('允許上網查詢')),
      dlLabel,
      item('label','checkline',check,document.createTextNode(`附上最近 ${prefs.ai.historyTurns} 組問答`)),
      pdfLabel,
      fp ? '' : item('label','checkline',noteCheck,document.createTextNode('參考我的筆記'))]),
    el('span','','spacer'),send);
  let focusBar='';
  if (fp) {
    const clear=button('✕',()=>{ state.focus=null; render(); },'chip-x');
    clear.disabled=state.busyAI; clear.setAttribute('aria-label','取消只問這張保單，改問全部保單'); clear.title='改問全部保單';
    const chip=item('span','focus-chip',el('span','只問：'+focusText(fp)),clear);
    chip.title='只會送出這張保單（含主約／附約）、它的理賠、AI 文字版條款和連結它的筆記';
    const quick=QUICK_QUESTIONS.map(t=>{ const b=button(t,()=>{ state.question=t; prepareAI(); },'quick-q'); b.disabled=state.busyAI; return b; });
    focusBar=item('div','focus-bar',chip,...quick);
  }
  const compose=item('div','composer',focusBar,state.mode==='import' && state.images.length ? att : '',q,bar,quotaWarn(state.engine));
  freshenQuota();
  const foot=el('p',`送出前會列出引用的保單及內容，確認後才傳給 ${engineOf(state.engine).label}。AI 結果僅供參考，以保險公司文件為準。`,'compose-note');

  const pane=item('section','chat-pane',head,log,item('div','composer-wrap',compose,foot));
  requestAnimationFrame(()=>{ autoSize(); const l=$('#chat-log'); if(l) l.scrollTop=l.scrollHeight; });
  return [item('div','chat-app',renderChatList(),pane)];
}

let progressTimer = null;
let lastProgress = {running:false, elapsed:0, limit:0, steps:['啟動 AI']};
function paintProgress(node = document.getElementById('ai-pending')) {
  if (!node) return;
  const p = lastProgress;
  const steps = Array.isArray(p.steps) && p.steps.length ? p.steps.slice(-8) : ['啟動 AI'];
  node.querySelector('.progress-steps').replaceChildren(...steps.map((t, i) =>
    el('li', String(t), i === steps.length - 1 ? 'current' : 'done')));
  const time = node.querySelector('.progress-time');
  time.textContent = p.elapsed ? `已等待 ${p.elapsed} 秒` + (p.limit ? `（上限 ${p.limit} 秒）` : '') : '';
}
function watchProgress(on) {
  clearInterval(progressTimer); progressTimer = null;
  lastProgress = {running:false, elapsed:0, limit:0, steps:['啟動 AI']};
  if (!on || typeof deskApi?.aiProgress !== 'function') return;
  const tick = async () => {
    try { lastProgress = await deskApi.aiProgress(); paintProgress(); paintProgress(document.getElementById('fill-pending')); } catch {}
  };
  progressTimer = setInterval(tick, 700);
  tick();
}

function toggleAI(busy) {
  state.busyAI=busy;
  if(state.page==='ai') render();
}

async function prepareAI() {
  if (state.busyAI) return;
  const mode=state.mode, question=state.question.trim();
  if (mode==='ask' && !question) { showStatus('請先輸入問題。',true); return; }
  if (mode==='import' && !state.images.length) { showStatus('請先選擇要辨識的照片。',true); return; }
  toggleAI(true);
  try {
    const focusId = mode==='ask' ? (focusPolicy()?.id || '') : '';
    const history = mode==='ask' && state.withHistory
      ? state.chat.filter(m=>!m.local && !m.proposal && (m.focusId||'')===focusId).slice(-prefs.ai.historyTurns).map(({question,answer})=>({question,answer})) : [];
    const prepared=await deskApi.prepareAI({mode,question,
      imageIds:mode==='import'?state.images.map(i=>i.id):[],history,web:mode==='ask'&&(state.allowWeb||state.allowDownload),download:mode==='ask'&&state.allowDownload,withPdf:mode==='ask'&&state.withPdf&&state.engine==='claude',withNotes:mode==='ask'&&state.withNotes&&!focusId,engine:state.engine,model:modelFor(state.engine),policyId:focusId,mask:prefs.ai.maskPii!==false});
    if (!prepared?.token) throw new Error('未取得有效的 AI 預覽。');
    const fp = focusId && state.policies.find(x=>x.id===focusId);
    preview={mode,prepared,displayQuestion:prepared.question || question || '從照片匯入保單',focusId:prepared.focus?focusId:'',focusLabel:prepared.focus&&fp?focusText(fp):''};
    renderPreview(preview);
    dialog('consent-dialog').showModal();
  } catch (e) { showStatus(errorText(e),true); }
  finally { toggleAI(false); }
}

function renderPreview({prepared:p,displayQuestion}) {
  const out=$('#consent-body');
  out.replaceChildren(item('section','source-card',el('h3','這次的提問'),el('p',displayQuestion,'preserve')));
  const eng = engineOf(p.engine);
  $('#consent-title').textContent = `確認送給 ${eng.label}${p.model ? `（${modelName(eng.key, p.model)}）` : ''} 的內容`;
  $('#consent-lead').textContent = `以下內容會透過你電腦上的 ${eng.label} 送給 ${eng.maker} 處理，並非離線辨識。請確認不含你不想分享的個資。`;
  if (p.fill) out.append(el('p','補齊欄位：只送出這張保單目前的資料，以及文字版中保單面頁、要保書、聯絡方式等段落，不送整份條款。AI 的建議會先列給你勾選，不會自動存檔。','callout'));
  if (p.masked>0) out.append(el('p',`已自動遮蔽 ${p.masked} 處個資（身分證字號、電話、地址），下方內容就是實際送出的樣子。可在「設定 → AI」關閉。`,'callout'));
  if (p.focus) out.append(el('p',`範圍：只問「${p.focus}」這張保單（含主約／附約）。只送出它的資料、理賠、AI 文字版條款和連結它的筆記，其他保單不會送出。`,'callout focus-callout'));
  if (p.web) out.append(el('p',`已允許上網查詢：${eng.label} 可能搜尋公開網頁，搜尋關鍵字會送到搜尋服務。`,'callout'));
  else if (eng.key==='agy') out.append(el('p','Antigravity 的網路搜尋無法完全關閉；已要求它這次不要上網。','callout'));
  if (eng.key==='agy') out.append(el('p','Antigravity 會把這次對話存進它自己的紀錄，本軟體無法關閉。','callout'));
  if (p.download) out.append(el('p',`已允許下載：${eng.label} 只能「建議」要下載的檔案，不會自己存檔；實際下載前會在回答下方逐筆請你確認，存進保單資料夾時檔名加「【待審核】」。為了讓它對應保單，會一併送出所有保單的名稱、保險公司與成員。`,'callout'));
  for (const h of p.history || []) {
    const d=item('details','source-card',el('summary','先前提問：'+h.question),el('pre',h.answer));
    out.append(d);
  }
  if (p.images?.length) out.append(item('section','source-card',el('h3','附上的照片（將傳送檔案內容）'),el('p',p.images.map(i=>i.name).join('、'),'preserve')));
  if (p.existing?.length) out.append(item('details','source-card',
    el('summary',`現有保單清單（${p.existing.length} 筆，只含成員、名稱、公司、險種、保單號碼，用來判斷照片是否屬於其中一張）`),
    el('pre',p.existing.map(x=>[x.member,x.name,x.insurer,x.type,x.policyNumber,x.parentId?'附約':''].filter(Boolean).join(' · ')).join('\n'))));
  if (p.pdfs?.length) out.append(item('section','source-card',el('h3','附上的原始 PDF（將傳送整份檔案）'),el('p',p.pdfs.join('、'),'preserve')));
  for (const s of p.sources || []) {
    const label = s.kind==='doc' ? 'AI 文字版條文：'+s.id : s.kind==='note' ? '我的筆記：'+s.id.replace(/^筆記 /,'') : s.file;
    const d=item('details','source-card',el('summary',label),el('pre',s.markdown));
    out.append(d);
  }
  if (p.omitted>0) out.append(el('p',`有 ${p.omitted} 筆本機紀錄未附上。答案只會依據上面列出的內容。`,'muted'));
}
async function sendAI() {
  if(!preview || state.busyAI) return;
  const {mode,prepared:p,displayQuestion:question,focusId,focusLabel,fill}=preview;
  preview=null;
  state.runningEngine = p.engine || 'claude';
  dialog('consent-dialog').close();
  state.pendingQuestion = fill ? '' : question;
  toggleAI(true);
  showStatus('');
  watchProgress(true);
  if (fill) {
    const who = engineOf(p.engine).label + (p.model ? `（${modelName(p.engine, p.model)}）` : '');
    const name = state.policies.find(x => x.id === fill)?.name || '這張保單';
    fillWorking(`正在請 ${who} 從「${name}」的文字版整理欄位…`, '通常一分鐘內完成。可以先關掉這個視窗，完成後會自動跳出結果。');
  }
  try {
    const response=await deskApi.runAI(p.token);
    const sources=[...new Set((p.sources||[]).map(s=>s.kind==='doc'||s.kind==='note'?s.id:s.file).concat(p.pdfs||[]))];
    if(mode==='import') {
      if (!response?.proposal || typeof response.proposal!=='object') throw new Error('未收到可預覽的保單草稿。');
      const photos=(p.images||[]).map(i=>i.id).filter(n=>typeof n==='string');
      const names=(p.images||[]).map(i=>i.name).join('、');
      const match=response.match && state.policies.find(x=>x.id===response.match.policyId) ? response.match : null;
      const answer = match
        ? `這些照片（${names}）看起來屬於現有保單，可直接加入它的附件；若其實是另一張保單，也可以建立新保單。`
        : `已收到新保單草稿（${names}）。請核對每個欄位後再儲存；儲存後照片會轉成 WebP 存進新保單的資料夾。`;
      state.chat.push({question,answer,proposal:response.proposal,photos,match,sources,engine:p.engine,model:p.model||'',at:Date.now()});
      showStatus('');
      if(!match && state.page==='ai' && !dialog('record-dialog').open) openEditor('policies',null,response.proposal,photos);
      state.images=[];
    } else if (fill) {
      showStatus('');
      openFill(fill, response?.answer, p.engine, p.model);
    } else {
      if (typeof response?.answer!=='string' || !response.answer.trim()) throw new Error('AI 未回傳文字答案。');
      const downloads=(Array.isArray(response.downloads)?response.downloads:[]).slice(0,10)
        .filter(d=>typeof d?.url==='string'&&d.url.startsWith('https://')&&typeof d.policyId==='string')
        .map(d=>({policyId:d.policyId,url:d.url,fileName:String(d.fileName||''),reason:String(d.reason||''),pick:true,status:null}));
      state.chat.push({question,answer:response.answer,sources,engine:p.engine,model:p.model||'',downloads,...(focusId?{focusId,focusLabel}:{}),at:Date.now()});
      showStatus('');
    }
    if (!fill) state.question='';
  } catch(e) { if (fill) fillError(errorText(e)); else showStatus(errorText(e),true); }
  finally { state.pendingQuestion = ''; watchProgress(false); toggleAI(false); loadQuota(state.runningEngine); }
  await persistChat();
  if(state.page==='ai') render();
}
