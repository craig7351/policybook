'use strict';
// 新增／編輯保單與理賠的表單，以及刪除確認。
// 與其他 app/*.js 共用全域範圍，載入順序見 index.html。

function field(name, caption, value, config={}) {
  const {type='text', required=false, wide=false, choices, limit=120}=config;
  let f;
  if (choices) {
    f = el('select');
    for (let c of choices) {
      if (typeof c==='string') c = [c,c];
      const o = el('option',c[1]);
      o.value = c[0]; f.append(o);
    }
  } else if (type==='textarea') { f = el('textarea'); f.maxLength = limit; }
  else {
    f = el('input');
    f.type = type;
    if (type==='number') { f.min='0'; f.max='1000000000'; f.step='.01'; }
    if (type==='text') f.maxLength=limit;
  }
  f.name=name; f.required=required;
  if (value != null) f.value=String(value);
  return item('label',wide?'wide':'',document.createTextNode(caption),f);
}

/** The agent (保險員) named on the most policies, or ''. */
function commonAgent() {
  const n = new Map();
  for (const p of state.policies) if (p.agent) n.set(p.agent, (n.get(p.agent) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}

function openEditor(kind, record=null, draft=null, photos=[], preset=null) {
  const initial = kind === 'policies' ? {type:prefs.type||'醫療險', frequency:prefs.frequency||'年繳', status:'生效中', ...preset} : {policyId:state.policies[0]?.id,status:'準備中'};
  // Blank or uncertain extracted values stay blank; never silently guess an enum.
  const obj = draft ? Object.fromEntries(Object.entries(draft.policy ?? draft).filter(([k]) => k !== 'id' && k !== 'riders')) : record ?? initial;
  const draftRiders = kind === 'policies' && Array.isArray(draft?.riders) ? draft.riders.filter(r => r?.name) : [];
  // New policies start with the agent most policies already use.
  if (kind === 'policies' && !record && !obj.agent) obj.agent = prefs.agent || commonAgent();
  editing = {kind,id:record?.id,photos:draft && Array.isArray(photos) ? photos : [], riders: draftRiders.map(r => ({r, keep: true}))};
  const isRider = !!(obj.parentId);
  $('#record-title').textContent = draft ? '確認照片匯入草稿' :
    `${record ? '編輯' : '新增'}${kind==='policies' ? (isRider ? '附約' : '保單') : '理賠'}`;
  const F = (name, caption, config) => field(name, caption, obj[name], config);
  const E = (choices, name, caption) => field(name, caption, obj[name] ?? '', {required:true, choices:[['','請選擇'], ...choices]});
  const req={required:true};
  const hasRiders = !!record?.id && ridersOf(record.id).length > 0;
  const parentChoices = [['','（這是主約）'], ...state.policies.filter(p => !p.parentId && p.id !== record?.id).map(p => [p.id, `${p.member} · ${p.name}`])];
  const parentField = field('parentId', hasRiders ? '所屬主約（底下有附約，不能改成附約）' : '所屬主約', obj.parentId ?? '', {choices: parentChoices});
  if (hasRiders) parentField.querySelector('select').disabled = true;
  const fields = kind==='policies' ? [
    F('name','保單名稱',{...req,limit:160}), parentField, F('policyNumber','保單號碼',{limit:60}),
    F('member','被保險人（成員）',{...req,limit:80}), F('holder','要保人',{limit:80}), F('agent','保險員',{limit:80}),
    F('insurer','保險公司',req), E(opts.type,'type','險種'), F('premium','每期保費（NT$）',{type:'number'}),
    E(opts.frequency,'frequency','繳費頻率'),F('nextPayment','下次繳費日',{type:'date'}),
    field('term','保障型態',obj.term ?? '',{choices:[['','未填'],'一年一約','定期','終身']}), F('expiry','保障到期日（終身可不填）',{type:'date'}),
    F('startDate','契約生效日',{type:'date'}), F('payYears','繳費年期（年，例如 6、20）',{type:'number'}),
    F('sumAssured','保額（壽險＝身故理賠金額，NT$）',{type:'number'}), E(opts.policyStatus,'status','保單狀態'),
    field('progress','資料完整度',progressOf(obj),{choices:PROGRESS}),
    F('beneficiary','受益人（身故）',{limit:120}), F('rate','預定利率（%，例如 2.25）',{type:'number'}),
    F('contacts','客服／急難救援電話',{wide:true,limit:200}),
    F('location','人工備註',{type:'textarea',wide:true,limit:500}),
  ] : [F('title','案件名稱',{...req,wide:true,limit:160}),
    F('policyId','關聯保單',{...req,choices:state.policies.map(p=>[p.id,`${policyLabel(p)} · ${p.member}`])}),
    E(opts.claimStatus,'status','理賠狀態'),F('date','案件日期',{type:'date'}),F('nextAction','下一步',{wide:true,limit:500})];
  fields.push(F('notes',kind==='policies'?'AI 備註':'備註',{type:'textarea',wide:true,limit:2000}));
  if (editing.riders.length) {
    const box = item('fieldset','wide rider-drafts', el('legend',`照片中的附約（${editing.riders.length} 張，儲存主約後一起建立）`));
    for (const entry of editing.riders) {
      const c = el('input'); c.type = 'checkbox'; c.checked = true;
      c.addEventListener('change', () => entry.keep = c.checked);
      const r = entry.r;
      box.append(item('label','checkline', c, document.createTextNode(
        [r.name, r.type, r.premium == null ? '' : twd.format(r.premium) + (r.frequency ? ' ' + r.frequency : ''), r.policyNumber].filter(Boolean).join(' · '))));
    }
    box.append(el('small','建立後可在保單清單個別編輯。若這是附約自己的照片，先把上方「所屬主約」設好。','muted'));
    fields.push(box);
  }
  $('#record-fields').replaceChildren(...fields);
  $('#record-error').textContent='';
  const n=$('#draft-notice');
  n.hidden=!draft;
  const warnings = Array.isArray(draft?.warnings) ? draft.warnings.filter(w=>typeof w==='string') : [];
  n.textContent=draft ? ['這是 AI 草稿。請核對原圖；按「儲存」前不會改動檔案。', ...warnings].join(' ') : '';
  dialog('record-dialog').showModal();
}

async function saveRecord(event) {
  event.preventDefault();
  if (!editing) return;
  const {kind,id,photos,riders}=editing;
  const form=event.currentTarget;
  const submit=form.querySelector('button[type="submit"]');
  if (submit.disabled) return;
  submit.disabled=true;
  const record=Object.fromEntries([...new FormData(form)].map(([k,v])=>[k,v.trim()]));
  if (id) record.id=id;
  if (kind==='policies') for (const k of ['premium','payYears','sumAssured','rate']) record[k]=record[k] === '' || record[k] == null ? null : Number(record[k]);
  let saved;
  try {
    saved = await deskApi.save(kind,record);
  } catch (e) { $('#record-error').textContent=errorText(e); submit.disabled=false; return; }
  let photoNote = '';
  if (kind==='policies' && !id && photos?.length && saved?.id && typeof deskApi.attachPhotos==='function') {
    try { const names = await deskApi.attachPhotos(saved.id, photos); if (names?.length) photoNote = `已將 ${names.length} 張照片轉成 WebP 存進保單資料夾。`; }
    catch (e) { photoNote = '照片未能複製到保單資料夾：' + errorText(e); }
  }
  const keep = (riders || []).filter(x => x.keep).map(x => x.r);
  if (kind==='policies' && !id && keep.length && saved?.id) {
    // Riders hang under a main policy; if this draft itself became a rider, use its main policy.
    const main = saved.parentId ? state.policies.find(p => p.id === saved.parentId) : saved;
    try { const names = main ? await saveRiders(main, keep) : []; photoNote += ` 已建立 ${names.length} 張附約。`; }
    catch (e) { photoNote += ' 附約未全部建立：' + errorText(e); }
  }
  editing=null; submit.disabled=false;
  if (dialog('record-dialog').open) dialog('record-dialog').close();
  try {
    await reload();
    if (state.page!=='ai') state.page=kind;
    render(); showStatus('已儲存 Markdown。' + photoNote);
  } catch (e) { showStatus('已寫入，但重新讀取時出錯：'+errorText(e),true); }
}

function confirmDelete(kind, r) {
  if (kind==='policies' && state.claims.some(c=>c.policyId===r.id)) {
    showStatus('這張保單仍有關聯理賠。請先刪除理賠紀錄或改為關聯其他保單。',true);
    return;
  }
  const riders = kind==='policies' ? ridersOf(r.id) : [];
  removing={kind,id:r.id,riders};
  $('#delete-text').textContent=`「${titleOf(kind,r)}」會移到「最近刪除」，30 天內可以還原。` +
    (riders.length ? `它有 ${riders.length} 張附約（${riders.map(x=>x.name).join('、')}）：可以一起刪除，或把附約改成獨立保單後只刪主約。` : '');
  $('#delete-confirmed').textContent = riders.length ? '連同附約一起刪除' : '刪除紀錄';
  $('#delete-detach').hidden = !riders.length;
  $('#delete-error').textContent='';
  dialog('delete-dialog').showModal();
}
async function deleteRecord(event) {
  if (!removing) return;
  const b=event.currentTarget; b.disabled=true;
  const {kind,id,riders=[]}=removing;
  const detach = b.id === 'delete-detach';
  try {
    for (const r of riders) {
      if (detach) await deskApi.save('policies', {...r, parentId: ''});
      else await deskApi.remove('policies', r.id);
    }
    await deskApi.remove(kind,id);
    removing=null;
    dialog('delete-dialog').close();
    await reload(); render(); showStatus(TRASH_NOTE);
  } catch (e) {
    if (dialog('delete-dialog').open) $('#delete-error').textContent=errorText(e);
    else showStatus('已刪除，但重新讀取時出錯：'+errorText(e),true);
  } finally { b.disabled=false; }
}
