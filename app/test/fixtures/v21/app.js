import {initLoras,setLoras,values} from './lora.js'
import {buildPayload,initMemory} from './memory.js'
import {candidateOf,displayModelName,mountModels} from './p2-models.js'
import {projectModelKnowledge,projectAuthorCard} from './p2-models.js'
const $=id=>document.getElementById(id)
const MODEL_ID=/^[0-9a-f]{64}$/
const MODEL_FAMILIES=new Set(['sdxl','sd15','flux','krea2','moss'])
const MODEL_KINDS=new Set(['base','lora'])
const MODEL_SOURCES=new Set(['metadata','manual','unknown'])
export const MODEL_WEIGHT_LIMITS=Object.freeze({min:-20,max:20})
export const RENDER_PARAMETER_LIMITS=Object.freeze({
 width:Object.freeze({min:64,max:8192,step:8}),
 height:Object.freeze({min:64,max:8192,step:8}),
 steps:Object.freeze({min:1,max:200,step:1}),
})

function stringList(value){
 return Array.isArray(value)?value.filter(item=>typeof item==='string'&&item.trim()).map(item=>item.trim()):[]
}

/** Keep the display projection path-free even if a service or test double is careless. */
export function sanitizeModels(value){
 if(!Array.isArray(value))throw Error('模型服务返回格式无效')
 return value.filter(model=>model&&typeof model==='object'&&!Array.isArray(model)).map(model=>{
  const knowledge=projectModelKnowledge(model.knowledge)
  const authorCard=projectAuthorCard(model.authorCard)
  return {
   id:typeof model.id==='string'?model.id:'',
   sha256:typeof model.sha256==='string'?model.sha256:'',
   kind:MODEL_KINDS.has(model.kind)?model.kind:'unknown',
   name:displayModelName(model.name),
   family:typeof model.family==='string'&&model.family.trim()?model.family.trim().toLowerCase():'unknown',
   available:model.available===true,
   tags:stringList(model.tags),
   triggerWords:stringList(model.triggerWords),
   source:MODEL_SOURCES.has(model.source)?model.source:'unknown',
   ...(knowledge?{knowledge}:{}),
   ...(authorCard?{authorCard}:{}),
  }
 })
}

function candidateProblem(model,kind){
 const label=kind==='base'?'底模':'LoRA'
 if(!model)return '尚未锁定'+label
 if(model.kind!==kind||!MODEL_ID.test(model.id)||model.sha256!==model.id||!MODEL_FAMILIES.has(model.family))return '锁定的'+label+'版本或架构未确认，请重新选择'
 if(model.available!==true)return '锁定的'+label+'当前不可用，请重新选择'
 if(candidateOf(model)?.kind!==kind)return '锁定的'+label+'不是可绑定候选，请重新选择'
 return ''
}

function explicitStrength(value){
 if(typeof value==='number'){
  if(!Number.isFinite(value))throw Error('LoRA 强度必须是有限数字')
  if(value<MODEL_WEIGHT_LIMITS.min||value>MODEL_WEIGHT_LIMITS.max)throw Error('LoRA 强度必须在 -20 至 20 之间')
  return value===0?0:value
 }
 const raw=typeof value==='string'?value.trim():''
 if(!raw)throw Error('请明确填写 LoRA 强度（-20 至 20），不会自动采用默认权重')
 if(!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw))throw Error('LoRA 强度必须是明确数字')
 const number=Number(raw)
 if(!Number.isFinite(number))throw Error('LoRA 强度必须是有限数字')
 if(number<MODEL_WEIGHT_LIMITS.min||number>MODEL_WEIGHT_LIMITS.max)throw Error('LoRA 强度必须在 -20 至 20 之间')
 return number===0?0:number
}

export function parseRenderParameters(values={}){
 const result={}
 for(const [key,label] of [['width','宽度'],['height','高度'],['steps','步数']]){
  const raw=values?.[key]
  if(raw===undefined||raw===null)continue
  const text=typeof raw==='string'?raw.trim():raw
  if(text==='')continue
  const number=typeof text==='number'?text:Number(text)
  const limits=RENDER_PARAMETER_LIMITS[key]
  if(!Number.isFinite(number))throw Error(label+'必须是有限数字')
  if(!Number.isInteger(number))throw Error(label+'必须是整数')
  if(number<limits.min||number>limits.max||limits.step>1&&number%limits.step!==0){
   throw Error(key==='steps'
    ?`${label}必须是 ${limits.min} 至 ${limits.max} 之间的整数`
    :`${label}必须是 ${limits.min} 至 ${limits.max} 之间的整数，且为 ${limits.step} 的倍数`)
  }
  result[key]=number===0?0:number
 }
 return result
}

export function buildPresetRecord(title,payload={}){
 const name=String(title??'').trim()
 if(!name)throw Error('请输入未使用的预设名称')
 if(payload.id===undefined||payload.hash===undefined)throw Error('预设缺少有效工作流')
 const record={id:payload.id,hash:payload.hash,seed:payload.seed??null,count:payload.count,loras:payload.loras,name}
 for(const key of ['width','height','steps','modelSelection']){
  if(payload[key]!==undefined)record[key]=payload[key]
 }
 return record
}

/**
 * Build the optional wire selection. No P2 locks means undefined for P1
 * compatibility. A lone LoRA and an unspecified weight are never guessed.
 */
export function buildModelSelection(choice={}){
 const base=choice?.base||null
 const rawItems=Array.isArray(choice?.loras)&&choice.loras.length
  ?choice.loras
  :choice?.lora?[{lora:choice.lora,strength:choice.strength}]:[]
 if(!base&&!rawItems.length)return undefined
 if(!base)throw Error('尚未锁定底模：仅锁定 LoRA 不能绑定，请先锁定一个兼容底模')
 const problem=candidateProblem(base,'base')
 if(problem)throw Error(problem)
 if(!rawItems.length)return {baseId:base.id,loras:[]}
 const loras=[],seen=new Set()
 for(const item of rawItems){
  let lora=item?.lora||item?.profile||item?.model||null
  if(!lora&&item&&typeof item==='object'&&item.kind==='lora')lora=item
  if(!lora&&item&&typeof item==='object'&&item.id&&item.sha256&&item.family){
   lora={...item,kind:'lora'}
  }
  if(!lora&&item?.id){
   const pool=Array.isArray(choice?.models)?choice.models:Array.isArray(choice?.records)?choice.records:[]
   lora=pool.find(candidate=>candidate?.kind==='lora'&&candidate.id===item.id)||null
  }
  const loraProblem=candidateProblem(lora,'lora')
  if(loraProblem)throw Error(loraProblem)
  if(seen.has(lora.id))throw Error('已锁定的 LoRA 重复，请先解除重复项')
  seen.add(lora.id)
  if(lora.family!==base.family)throw Error('已锁定的 LoRA 与底模架构不一致，请重新选择')
  const strength=explicitStrength(item?.strength)
  if(strength<MODEL_WEIGHT_LIMITS.min||strength>MODEL_WEIGHT_LIMITS.max)throw Error('LoRA 强度必须在 -20 至 20 之间')
  loras.push({id:lora.id,strength})
 }
 return {baseId:base.id,loras}
}

export function workbenchPayload(form,choice){
 const modelSelection=buildModelSelection(choice)
 if(modelSelection!==undefined&&form.loras!==undefined)throw Error('手动 LoRA 已有修改，与模型档案锁定同时存在时不会提交。请恢复手动 LoRA 默认值，或解除模型锁定。')
 return buildPayload({...form,modelSelection})
}

/** Error text is also display content; remove filesystem-looking paths before rendering. */
export function safeMessage(value){
 return String(value??'')
  .replace(/(?:[a-zA-Z]:[\\/]|\\\\|\/)[^\s"'<>|，。；;：:]*/g,'［路径已隐藏］')
  .replace(/\b(?:[^\s\\/]+[\\/])+(?:[^\s\\/]+)?\.(?:safetensors|ckpt|pt|pth|bin)\b/gi,'［模型路径已隐藏］')
}

/**
 * Wire the optional P2 catalog into the existing workbench. Requests, mounting
 * and timeouts are injected so tests can exercise it without a real service.
 */
export function initModelArchive(api,{models=mountModels,dialog,open,close,host,source,scanInfo,scanButton,statusBox,lockPanel,lockDetail,strengthField,strengthLabel,strengthInput,lockHint,lockBlock,unlockAll,summary,notify=()=>{},warn=message=>report(Error(message)),onChange=()=>{},select,getSelectedWorkflow=()=>'',multiLora=false,getManualLoras=()=>undefined}={}){
 const element=id=>typeof document==='undefined'?null:document.getElementById(id)
 dialog??=element('modelLibrary');open??=element('openModels');close??=element('modelLibraryClose');host??=element('modelLibraryHost')
 source??=element('modelSource');scanInfo??=element('modelScanInfo');scanButton??=element('modelScan');statusBox??=element('modelLibraryStatus')
 lockPanel??=element('modelLockPanel');lockDetail??=element('modelLockDetail');strengthField??=element('modelStrengthField');strengthLabel??=element('modelStrengthLabel');strengthInput??=element('modelStrength');lockHint??=element('modelLockHint');lockBlock??=element('modelLockBlock');unlockAll??=element('modelUnlockAll');summary??=element('modelLockSummary')
 const choice={base:null,lora:null,strength:'',loras:[]}
 let records=[],controller=null,loading=false,scanning=false,loaded=false,unmounted=false,message='',messageError=false
 let activeWorkflow=getSelectedWorkflow()
 let observed={baseId:null,loraId:null,loraIds:[]}
 let multiRows=null
 const stateListeners=new Set()

 function find(kind,id){return records.find(model=>model.kind===kind&&model.id===id)||null}
 function syncChoiceCompat(){
  const first=multiLora?choice.loras[0]:null
  choice.lora=first?.lora||null
  choice.strength=first?.strength??''
 }
 function resetChoice(){
  choice.base=null;choice.lora=null;choice.strength='';choice.loras=[]
 }
 function choiceSnapshot(){
  return multiLora
   ?{base:choice.base,lora:choice.lora,strength:choice.strength,loras:choice.loras.map(entry=>({lora:entry.lora,strength:entry.strength}))}
   :{base:choice.base,lora:choice.lora,strength:choice.strength}
 }
 function emitState(){
  if(!stateListeners.size)return
  const snapshot={choice:choiceSnapshot(),records,loading,loaded,problem:problemNow()}
  for(const listener of [...stateListeners]){
   try{listener(snapshot)}catch{}
  }
 }
 function selectionNow(){return buildModelSelection(choice)}
 function problemNow(){
  try{selectionNow()}catch(error){return error.message}
  if(multiLora){
   for(let index=0;index<choice.loras.length;index+=1){
    const value=choice.loras[index].strength
    if(value==='')continue
    try{explicitStrength(value)}catch(error){return 'LoRA '+(index+1)+'：'+error.message}
   }
  }else if(choice.lora&&choice.strength!==''){
   try{explicitStrength(choice.strength)}catch(error){return error.message}
   if(!strengthInput?.checkValidity?.())return 'LoRA 强度必须是有效数字'
  }
  let manualLoras
  try{manualLoras=getManualLoras()}catch{}
  const hasLock=Boolean(choice.base||(multiLora?choice.loras.length:choice.lora))
  if(manualLoras!==undefined&&hasLock){
   return '手动 LoRA 已有修改，与模型档案锁定同时存在时不会提交。请恢复手动 LoRA 默认值，或解除模型锁定。'
  }
  return ''
 }
 function toggle(element,name,on){if(element.classList)element.classList.toggle(name,on);else{const classes=new Set((element.className||'').split(/\s+/).filter(Boolean));if(on)classes.add(name);else classes.delete(name);element.className=[...classes].join(' ')}}
 function setStatus(text,error=false){
  statusBox.textContent=text;toggle(statusBox,'error',error);statusBox.hidden=!text
 }
 function setNotice(text,error=false){
  text=safeMessage(text);message=text;messageError=error
  if(!controller)return
  const target=controller.element?.querySelector?.('[data-role="notice"]')
  if(!target)return
  target.textContent=text;toggle(target,'p2m-notice--error',error);toggle(target,'p2m-notice--ok',error?false:Boolean(text))
 }
 function ensureMultiRows(){
  if(!multiLora||!strengthField)return null
  if(multiRows&&(multiRows.parentNode===strengthField||multiRows.parent===strengthField))return multiRows
  const doc=strengthField.ownerDocument||globalThis.document
  if(!doc?.createElement)return null
  multiRows=doc.createElement('div')
  multiRows.className='v2c-multiStrength'
  multiRows.dataset.role='multiStrength'
  strengthField.append(multiRows)
  return multiRows
 }
 function syncControllerSelection(){
  if(!controller)return true
  const loras=multiLora?choice.loras.map(item=>item.lora.id):[choice.lora?.id].filter(Boolean)
  return controller.setSelection?.({baseId:choice.base?.id||'',loras})!==false
 }
 function releaseDirect(kind,id){
  if(kind==='base')choice.base=null
  else if(kind==='lora')choice.loras=choice.loras.filter(item=>item.lora.id!==id)
  else return false
  syncChoiceCompat()
  syncControllerSelection()
  changed()
  queueMicrotask(()=>{if(!unmounted)reconcile(controller?.getState?.(),false)})
  return true
 }
 function clearSelection(announce=false){
  const removed={base:choice.base,lora:choice.lora,loras:multiLora?choice.loras.map(item=>item.lora):(choice.lora?[choice.lora]:[])}
  const had=Boolean(removed.base||removed.loras.length)
  resetChoice()
  clearComponentLocks(removed)
  syncControllerSelection()
  if(announce&&had)setNotice('已解除全部候选锁定，当前为手动模式。')
  changed()
  return true
 }
 function renderMultiRows(){
  if(!multiLora)return
  const rows=ensureMultiRows()
  if(!rows)return
  rows.replaceChildren()
  const doc=rows.ownerDocument||globalThis.document
  const extras=choice.loras.slice(1)
  for(let offset=0;offset<extras.length;offset+=1){
   const entry=extras[offset],number=offset+2
   const row=doc.createElement('div')
   row.className='v2c-multiRow'
   row.dataset.loraId=entry.lora.id
   const label=doc.createElement('span')
   label.className='v2c-multiLabel'
   label.textContent='LoRA '+number+' · '+entry.lora.name
   const input=doc.createElement('input')
   input.type='number';input.min='-20';input.max='20';input.step='0.01'
   input.value=entry.strength
   input.dataset.role='loraStrength';input.dataset.loraId=entry.lora.id
   input.setAttribute('aria-label','LoRA '+number+' 强度：'+entry.lora.name)
   input.oninput=()=>{entry.strength=input.value;syncChoiceCompat();changed({skipRows:true})}
   input.onchange=input.oninput
   const remove=doc.createElement('button')
   remove.type='button';remove.className='v2c-multiRelease';remove.textContent='解除'
   remove.dataset.action='releaseLora';remove.dataset.loraId=entry.lora.id
   remove.setAttribute('aria-label','解除 LoRA 锁定：'+entry.lora.name)
   remove.onclick=()=>releaseDirect('lora',entry.lora.id)
   row.append(label,input,remove)
   rows.append(row)
  }
 }
 function changed(options={}){
  const problem=problemNow()
  const hasLora=multiLora?choice.loras.length>0:Boolean(choice.lora)
  const locked=Boolean(choice.base||hasLora)
  let manualLoras
  try{manualLoras=getManualLoras()}catch{}
  const manualConflict=manualLoras!==undefined&&locked
   ?'手动 LoRA 已有修改，与模型档案锁定同时存在时不会提交。请恢复手动 LoRA 默认值，或解除模型锁定。'
   :''
  const blocked=problem||manualConflict
  lockPanel.hidden=!choice.base&&!hasLora
  if(unlockAll&&unlockAll.hidden!==undefined)unlockAll.hidden=!choice.base&&!hasLora
  const parts=[]
  if(choice.base)parts.push('底模 '+choice.base.name+' · '+choice.base.family)
  if(multiLora)for(const item of choice.loras)parts.push('LoRA '+item.lora.name)
  else if(choice.lora)parts.push('LoRA '+choice.lora.name)
  lockDetail.textContent=parts.join('　+　')||'尚未锁定候选'
  strengthField.hidden=!hasLora
  if(hasLora){
   const first=multiLora?choice.loras[0].lora:choice.lora
   const firstStrength=multiLora?choice.loras[0].strength:choice.strength
   strengthLabel.textContent=(multiLora?'LoRA 1 强度 · ':'LoRA 强度 · ')+first.name+'（必填）'
   strengthInput.required=true
   if(strengthInput.value!==firstStrength)strengthInput.value=firstStrength
  }else{
   strengthInput.required=false
   strengthInput.value=''
   choice.strength=''
   if(multiLora)choice.loras=[]
  }
  if(!options.skipRows)renderMultiRows()
  lockHint.textContent=blocked
   ?'当前不能携带模型选择：'+blocked
   :hasLora
    ?(multiLora?'已满足多 LoRA 锁定与各自强度条件，将随预检、查经验和生成一并提交。':'已满足锁定与强度条件，将随预检、查经验和生成一并提交。')
    :'仅锁定底模，LoRA 列表明确为空，将按无普通 LoRA 绑定。'
  toggle(lockHint,'error',Boolean(blocked))
  lockBlock.textContent=blocked;lockBlock.hidden=!blocked
  let state,summaryText,summaryTitle
  if(multiLora){
   if(manualConflict){state='incomplete';summaryText='手动 LoRA 与模型锁定冲突 · 不会发送请求'}
   else if(problem){state=locked?'incomplete':'empty';summaryText='模型选择未完整 · 不会发送请求'}
   else if(!locked&&manualLoras!==undefined){state='manual';summaryText='完全手动模式 · 使用手动 LoRA 与工作流参数'}
   else if(!locked){state='auto';summaryText='全自动模式 · 使用工作流与本地经验'}
   else if(!hasLora){state='partial';summaryText='锁定部分 · 仅底模 '+choice.base.name}
   else {state='partial';summaryText='锁定部分 · 底模 + '+choice.loras.length+' 个 LoRA'}
   summaryTitle=blocked||(hasLora
    ?'预检、查经验和生成会携带当前底模与全部 LoRA 锁定及各自明确强度。'
    :choice.base
     ?'预检、查经验和生成会携带当前底模锁定，不启用普通 LoRA。'
     :manualLoras!==undefined
      ?'已修改手动 LoRA，不会自动套用模型档案选择。'
      :'未锁定模型时保持自动选择与原有 P1 行为。')
  }else{
   state=blocked?(locked?'incomplete':'empty'):hasLora?'pair':choice.base?'base':'empty'
   summaryText=state==='incomplete'?'模型选择未完整 · 不会发送请求':state==='manual'||state==='empty'?'手动模式 · 使用工作流原参数':state==='pair'?'P2 锁定 · 底模 + LoRA × '+String(explicitStrength(choice.strength)):'P2 锁定 · 仅底模'
   summaryTitle=blocked||(hasLora?'预检、查经验和生成会携带当前锁定和明确强度。':choice.base?'预检、查经验和生成会携带当前底模锁定，不启用额外 LoRA。':'手动模式保持原有 P1 行为。')
  }
  summary.textContent=summaryText
  summary.dataset.state=state==='empty'?'manual':state
  summary.title=summaryTitle
  let selection
  try{selection=selectionNow()}catch{}
  onChange(selection)
  emitState()
 }
 function fail(error,prefix=''){
  const text=prefix+(error?.message||String(error||'操作失败'))
  if(prefix)setStatus(text,true)
  else setNotice(text,true)
  return text
 }
 function choose(kind,id,options={}){
  const next=find(kind,id)
  if(!next||candidateProblem(next,kind)){
    const text='该候选已不可锁定，请刷新模型档案。'
    setNotice(text,true)
    throw Error(text)
  }
  if(kind==='base'){
   const familyConflict=multiLora
    ?choice.loras.find(item=>item.lora.family!==next.family)
    :choice.lora&&choice.lora.family!==next.family
   if(familyConflict){
     const text='所选底模与已锁 LoRA 架构不同，请先解除 LoRA 锁定。'
     setNotice(text,true)
     throw Error(text)
   }
   choice.base=next
  }else{
   if(multiLora){
    if(choice.loras.some(item=>item.lora.id===next.id)){
     const text='该 LoRA 已锁定，无需重复选择。'
     setNotice(text,true)
     throw Error(text)
    }
    if(choice.base&&choice.base.family!==next.family){
     const text='所选 LoRA 与已锁底模架构不同，请先解除底模锁定。'
     setNotice(text,true)
     throw Error(text)
    }
    if(!choice.base&&choice.loras.some(item=>item.lora.family!==next.family)){
     const text='所选 LoRA 与已锁 LoRA 架构不同，请先解除不兼容的 LoRA。'
     setNotice(text,true)
     throw Error(text)
    }
    choice.loras.push({lora:next,strength:''})
    syncChoiceCompat()
   }else{
    if(choice.lora?.id!==next.id)choice.strength=''
    if(choice.base&&choice.base.family!==next.family){
     const text='所选 LoRA 与已锁底模架构不同，请先解除底模锁定。'
     setNotice(text,true)
     throw Error(text)
    }
    choice.lora=next
   }
  }
  if(options.syncController)syncControllerSelection()
  changed()
 }
  function clearComponentLocks(removed={}){
   if(!controller)return
   const filters=controller.getState?.().filters||{}
   const patch={}
   if(removed.base&&filters.baseId===removed.base.id)patch.baseId=''
   const removedLoras=Array.isArray(removed.loras)?removed.loras:[removed.lora].filter(Boolean)
   if(removedLoras.some(lora=>filters.loraId===lora.id))patch.loraId=''
   controller.onSelect=null
   if(Object.keys(patch).length)controller.setFilters(patch)
   controller.onSelect=onCandidate
  }
 function reconcile(state,announce=true){
  const locked=state?.locked||{}
  const match=(kind,value)=>value&&records.some(model=>model.kind===kind&&model.id===value.id&&!candidateProblem(model,kind))
   const previousBase=choice.base?.id||null
   const previousLoras=(multiLora?choice.loras.map(item=>item.lora.id):[choice.lora?.id]).filter(Boolean)
   const previousStrengths=new Map((multiLora?choice.loras:choice.lora?[{lora:choice.lora,strength:choice.strength}]:[]).map(item=>[item.lora.id,item.strength]))
   const base=match('base',locked.base)?find('base',locked.base.id):null
   if(multiLora){
    const raw=Array.isArray(locked.loras)?locked.loras:locked.lora?[locked.lora]:[]
    const next=[]
    for(const lock of raw){
     if(!match('lora',lock))continue
     const lora=find('lora',lock.id)
     if(!lora||next.some(item=>item.lora.id===lora.id))continue
     if(base&&base.family!==lora.family)continue
     if(!base&&next.length&&next[0].lora.family!==lora.family)continue
     next.push({lora,strength:previousStrengths.has(lora.id)?previousStrengths.get(lora.id):''})
    }
    choice.base=base
    choice.loras=next
    syncChoiceCompat()
   }else{
    const matched=match('lora',locked.lora)?find('lora',locked.lora.id):null
    choice.base=base
    choice.lora=matched&&(!base||base.family===matched.family)?matched:null
    choice.strength=choice.lora&&previousStrengths.has(choice.lora.id)?previousStrengths.get(choice.lora.id):''
   }
   const currentLoras=(multiLora?choice.loras.map(item=>item.lora.id):[choice.lora?.id]).filter(Boolean)
   if(controller?.getState?.()!==undefined)observed={baseId:choice.base?.id||null,loraId:currentLoras[0]||null,loraIds:currentLoras}
   const changedLocks=previousBase!==(choice.base?.id||null)||previousLoras.length!==currentLoras.length||previousLoras.some(id=>!currentLoras.includes(id))
   if(announce&&changedLocks)setNotice('原锁定已失效，关联候选已自动解除。')
  changed()
 }
 function selectForWorkflow(){
  const nextWorkflow=getSelectedWorkflow()
  const switched=nextWorkflow!==activeWorkflow
  activeWorkflow=nextWorkflow
   if(switched){
    const locked=Boolean(choice.base||choice.lora||choice.loras.length)
    const removed={base:choice.base,lora:choice.lora,loras:multiLora?choice.loras.map(item=>item.lora):(choice.lora?[choice.lora]:[])}
    resetChoice()
    clearComponentLocks(removed)
    setNotice(locked?'工作流已切换，请按新工作流重新选择模型。':'')
  }
  if(controller&&typeof select==='function')select(controller,getSelectedWorkflow())
  reconcile(controller?.getState?.(),false)
  return switched
 }
 function onCandidate(candidate){
  if(!candidate){resetChoice();changed();return}
  if(candidate.kind==='refresh'){
   reconcile(controller?.getState?.(),true)
   return
  }
  if(multiLora&&candidate.action==='release'){
   releaseDirect(candidate.kind,candidate.id)
   return
  }
  choose(candidate.kind,candidate.id)
  queueMicrotask(()=>{if(!unmounted)reconcile(controller?.getState?.(),false)})
 }
 function mount(){
  if(controller||!host)return
  controller=models(host,{models:records,onSelect:onCandidate,multiLora})
  if(controller?.element){controller.element.dataset.p2mTheme='auto';controller.element.style.setProperty?.('--p2m-bg','transparent')}
  if(typeof select==='function')select(controller,getSelectedWorkflow())
  reconcile(controller?.getState?.(),false)
 }
 async function initial(){
  try{
   await load('initial')
  }catch{/* load reports its own failure and keeps manual mode available */}
 }
 async function load(kind){
  if(loading||scanning)return
  loading=true;if(scanButton)scanButton.disabled=true
  emitState()
  if(kind==='initial'){
   source.textContent='正在读取模型档案…';scanInfo.textContent='';setStatus('正在读取已保存的模型档案，不会扫描目录。')
  }else{
   statusBox.hidden=true;setNotice('正在请求手动扫描，请稍候…')
  }
  try{
   const data=await api('models',kind==='scan'?{action:'scan'}:undefined)
   const next=sanitizeModels(data?.models)
   records=next;loaded=true;message='';messageError=false
   if(!scanInfo)throw Error('模型库状态区不可用')
   scanInfo.textContent=''
   const previous={...observed}
   if(controller)controller.setModels(records)
   const switched=selectForWorkflow()
   if(!switched)setNotice('')
    const currentLoraIds=new Set((multiLora?choice.loras.map(item=>item.lora.id):[choice.lora?.id]).filter(Boolean))
    const previousLoraIds=Array.isArray(previous.loraIds)?previous.loraIds:previous.loraId?[previous.loraId]:[]
    const lostLora=previousLoraIds.some(id=>!currentLoraIds.has(id))
    if(kind==='scan'&&((previous.baseId&&!choice.base)||lostLora))setNotice('档案已刷新，原锁定已失效，关联候选已自动解除。')
   const bases=records.filter(model=>!candidateProblem(model,'base')).length,loras=records.filter(model=>!candidateProblem(model,'lora')).length
   source.textContent='档案 '+records.length+' 份 · 可锁定底模 '+bases+' · LoRA '+loras
   if(kind==='scan'){
    const warnings=Array.isArray(data?.warnings)?data.warnings.length:0,unavailable=records.filter(model=>!model.available).length
    scanInfo.textContent=['扫描已完成，档案已刷新',warnings?'扫描警告 '+warnings+' 条':'',unavailable?'不可用档案 '+unavailable+' 份':''].filter(Boolean).join(' · ')
    setStatus(records.length?'':(kind==='scan'?'扫描完成，但仍没有可显示的模型档案。':'已读取模型档案，当前没有档案。'),!records.length)
   }else if(!records.length){
    setStatus('尚未建立模型档案。请先在后端配置模型根目录，再点击“扫描本机模型”。未配置时不会扫描本机。')
   }else{
    statusBox.hidden=true
   }
  }catch(error){
   const text=safeMessage(fail(error))
   if(kind==='initial'){
    source.textContent='模型档案暂不可用 · 手动模式仍可使用'
    scanInfo.textContent='可稍后重试扫描，现有工作流未被修改'
    setStatus(text+'。未启用模型锁定时，原手动工作流仍可继续使用。',true)
   }else if(kind==='scan'){
    setStatus(text+'。已保留现有档案和锁定，不会清空选择。',true)
    if(scanInfo)scanInfo.textContent='本次扫描未生效'
   }
   if(!controller)mount()
   if(controller)setNotice(text,true)
  }finally{
   loading=false;if(scanButton)scanButton.disabled=scanning;emitState()
  }
 }
 if(controller)controller.onSelect=candidate=>{
  onCandidate(candidate)
 }
 if(open&&dialog)open.onclick=()=>{if(typeof dialog.showModal==='function'){if(!dialog.open)dialog.showModal()}else dialog.open=true}
 if(close&&dialog){
  const shut=()=>{if(typeof dialog.close==='function')dialog.close();else dialog.open=false}
  close.onclick=shut
 }
 if(scanButton)scanButton.onclick=()=>load('scan')
 if(strengthInput)strengthInput.oninput=()=>{
  if(multiLora){
   if(!choice.loras.length)return
   choice.loras[0].strength=strengthInput.value
   syncChoiceCompat()
   changed({skipRows:true})
  }else{
   choice.strength=strengthInput.value
   changed()
  }
 }
 if(strengthInput&&dialog)dialog.addEventListener?.('keydown',event=>{
  if(event?.key==='Escape'&&event.target===strengthInput&&dialog.open){event.preventDefault();event.stopPropagation?.();if(typeof dialog.close==='function')dialog.close();else dialog.open=false}
 })
 if(lockPanel){
  const release=event=>{
   const button=event?.target?.closest?.('[data-action="release"]')
   if(!button||!controller)return
   const kind=button.dataset.kind
   if(kind==='base'||kind==='lora'){
    const next=controller.element?.querySelector?.('[data-action="release"][data-kind="'+kind+'"]')
    if(next?.click)next.click()
   }
  }
  lockPanel.addEventListener?.('click',release)
 }
 if(unlockAll)unlockAll.onclick=()=>{
  clearSelection(true)
 }
 function setSelection(selection){
  const clear=()=>{
   resetChoice()
   controller?.setSelection?.({baseId:'',loras:[]})
   changed()
   return true
  }
  if(selection===undefined||selection===null)return clear()
  if(!selection||typeof selection!=='object'||Array.isArray(selection))return false
  const baseId=typeof selection.baseId==='string'?selection.baseId:''
  const items=Array.isArray(selection.loras)?selection.loras:[]
  if(!baseId&&!items.length)return clear()
  if(!baseId)return false
  const base=find('base',baseId)
  if(!base||candidateProblem(base,'base'))return false
  const next=[]
  for(const item of items){
   if(!item||typeof item!=='object'||Array.isArray(item))return false
   const id=typeof item.id==='string'?item.id:''
   if(!id||next.some(entry=>entry.lora.id===id))return false
   const lora=find('lora',id)
   if(!lora||candidateProblem(lora,'lora')||lora.family!==base.family)return false
   let strength
   try{strength=explicitStrength(item.strength)}catch{return false}
   next.push({lora,strength:String(strength)})
  }
  if(!multiLora&&next.length>1)return false
  choice.base=base
  choice.loras=next
  syncChoiceCompat()
  controller?.setSelection?.({baseId:base.id,loras:next.map(entry=>entry.lora.id)})
  changed()
  return true
 }
 changed()
 if(host)mount()
 const ready=initial()
 return {
  ready,
  scan:()=>load('scan'),
  selection:selectionNow,
  problem:problemNow,
  refreshSelection:selectForWorkflow,
  refreshMode:()=>changed({skipRows:true}),
  setSelection,
  lock:(kind,id)=>{choose(kind,id,{syncController:true});return true},
  release:(kind,id)=>kind==='base'||kind==='lora'?releaseDirect(kind,id):false,
  setLoraStrength(id,value){
   const text=value===undefined||value===null?'':String(value)
   if(multiLora){
    const entry=choice.loras.find(item=>item.lora.id===id)
    if(!entry)return false
    entry.strength=text
   }else{
    if(!choice.lora||choice.lora.id!==id)return false
    choice.strength=text
   }
   syncChoiceCompat()
   changed({skipRows:true})
   return true
  },
  clear:clearSelection,
  subscribe(listener){
   if(typeof listener!=='function')return()=>{}
   stateListeners.add(listener)
   return()=>stateListeners.delete(listener)
  },
  choice:choiceSnapshot,
  get controller(){return controller},
  get loading(){return loading},
  get busy(){return loading},
  get records(){return records},
  notice:()=>controller?.element?.querySelector?.('[data-role="notice"]')?.textContent??message,
  noticeIsError:()=>messageError,
  loaded:()=>loaded,
  unmount(){unmounted=true;stateListeners.clear();controller?.unmount?.();controller=null},
 }
}
function el(tag,text,cls){const e=document.createElement(tag);if(text!=null)e.textContent=text;if(cls)e.className=cls;return e}
function btn(text,fn,cls){const b=el('button',text,cls);b.onclick=()=>Promise.resolve().then(fn).catch(report);return b}
function report(e){$('msg').textContent=safeMessage(e?.message||e);$('msg').className='error'}
async function api(url,body,signal){
 const r=await fetch(url,body?{signal,method:'POST',headers:{'content-type':'application/json','x-studio':'1'},body:JSON.stringify(body)}:{})
 const x=await r.json();if(!r.ok)throw Error(x.error);return x
}
let catalog,jobs=[],current,source,revision=0,dirty=false,picked=new Set(),last='',running=false,historyMode=false,view='create',memory=null,modelArchive=null,gallery=null,createPanel=null
const model=()=>catalog.entries.find(e=>e.id===$('model').value)
const image=id=>'image?id='+encodeURIComponent(id)
function archiveSelection(){
 if(!modelArchive)return undefined
 const choice=modelArchive.choice()
 if(!choice.base&&!choice.lora&&!(choice.loras?.length))return undefined
 if(values()!==undefined)throw Error('手动 LoRA 已有修改，与模型档案锁定不能同时提交。请恢复手动 LoRA 默认值，或解除模型锁定。')
 if(!model()?.ready)throw Error('当前工作流模板不可用，不能把模型锁定交给预检或生成')
 return modelArchive.selection()
}
function readRenderParameters(){
 if(!$('v2c-width')&&!$('v2c-height')&&!$('v2c-steps'))return {}
 return parseRenderParameters({width:$('v2c-width')?.value,height:$('v2c-height')?.value,steps:$('v2c-steps')?.value})
}
function setRenderParameters(values={}){
 for(const key of ['width','height','steps']){
  const input=$('v2c-'+key)
  if(input)input.value=values?.[key]===undefined||values?.[key]===null?'':String(values[key])
 }
}
function ensureRenderControls(){
 if($('v2c-width')||typeof document==='undefined')return
 const editor=$('editor')
 if(!editor)return
 const section=el('div',null,'v2c-inline')
 section.id='v2cInline'
 const head=el('div',null,'v2c-inlineHead')
 head.append(el('strong','画幅与步数'),el('small','留空沿用模板默认；不适用时预检会明确提示。'))
 const fields=el('div',null,'v2c-inlineFields')
 const make=(key,label,min,max,step,placeholder)=>{
  const wrap=el('label');wrap.textContent=label
  const input=el('input');input.id='v2c-'+key;input.type='number';input.min=String(min);input.max=String(max);input.step=String(step)
  input.placeholder=placeholder;input.inputMode='numeric';input.autocomplete='off';input.setAttribute('aria-label',label)
  wrap.append(input);fields.append(wrap);return input
 }
 make('width','宽度',64,8192,8,'模板默认')
 make('height','高度',64,8192,8,'模板默认')
 make('steps','步数',1,200,1,'模板默认')
 const swap=el('button','交换宽高');swap.type='button';swap.className='v2c-swap'
 swap.onclick=()=>{
  const w=$('v2c-width'),h=$('v2c-height')
  if(!w||!h)return
  const value=w.value;w.value=h.value;h.value=value
 }
 fields.append(swap)
 section.append(head,fields)
 const row=$('count')?.closest?.('.row')
 if(row?.parentNode)row.parentNode.insertBefore(section,row)
 else if(typeof editor.insertBefore==='function')editor.insertBefore(section,$('count')||null)
 else editor.append(section)
}
function payload(){
 return workbenchPayload({model:model(),loras:values(),project:$('project')?.value,category:$('category')?.value,prompt:$('prompt').value,negative:$('negative').value,count:Number($('count').value),seed:$('seed').value===''?null:Number($('seed').value),...readRenderParameters()},modelArchive?modelArchive.choice():undefined)
}
function feedbackButton(j,a){
 const review=btn(memory.label(a.image_id),()=>memory.openFeedback(j,a))
 review.disabled=dirty
 review.title=dirty?'请先保存当前选片，再提交作品反馈':'采用、保留或拒绝这张成图，并记录原因与作用范围'
 review.setAttribute('aria-haspopup','dialog')
 return review
}
async function search(){
 const seq=++revision
 const data=await api('search?type='+source+'&q='+encodeURIComponent($('query').value))
 if(seq!==revision)return
 $('chips').replaceChildren(...data.map(t=>{
  const b=btn(t.zh||t.en,()=>{
   const v=t[$('lang').value]||t.zh||t.en,p=$('prompt')
   if(!p.value.split(/[,，]/).map(x=>x.trim()).includes(v))p.value+=(p.value.trim()?', ':'')+v
   p.dispatchEvent(new Event('input'));p.focus()
  });b.title=[t.en,t.group].filter(Boolean).join(' · ');return b
 }))
 if(!data.length)$('chips').textContent='没有匹配的词条'
}
let anchor=null,compare=null
function panel(id){
 for(const b of document.querySelectorAll('#railTabs button')){
  const active=b.dataset.panel===id
  b.classList.toggle('on',active);b.setAttribute('aria-pressed',active)
  $(b.dataset.panel).hidden=!active
 }
}
function layout(){
 const root=document.documentElement
 function theme(mode){
  root.dataset.theme=mode
  $('theme').textContent=mode==='dark'?'☀ 浅色':'☾ 深色'
  $('theme').setAttribute('aria-pressed',mode==='dark')
 }
 let initial
 try{initial=localStorage.getItem('studio:theme')}catch{}
 theme(initial||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'))
 $('theme').onclick=()=>{
  theme(root.dataset.theme==='dark'?'light':'dark')
  try{localStorage.setItem('studio:theme',root.dataset.theme)}catch{}
 }
 for(const b of document.querySelectorAll('#railTabs button'))b.onclick=()=>panel(b.dataset.panel)
 panel('history')
 $('jump').onclick=()=>{
  if(dirty)return alert('请先保存当前选片')
  $('create').click();focusJob(jobs.find(x=>!x.end)?.id)
 }
 for(const id of ['project','category','negative','seed','count'])$(id).addEventListener('input',()=>{if($('msg').textContent)$('msg').textContent=''})
 if($('planResult'))$('planResult').hidden=true
}
function activity(){
 const active=jobs.find(x=>!x.end)
 if(active&&current===active.id&&$('elapsed'))$('elapsed').textContent=Math.floor((Date.now()-active.start)/1000)+' 秒'
 $('jump').hidden=!active
 $('activity').textContent=active?'◉ '+active.stage+' · '+active.images.length+'/'+active.count+' 张 · '+Math.floor((Date.now()-active.start)/1000)+' 秒':'●  队列空闲'
 $('stats').textContent=jobs.length+' 个任务  ·  '+jobs.reduce((n,j)=>n+j.images.length,0)+' 张作品'
}
let references
function picture(a){
 const img=el('img');img.src=image(a.image_id);img.alt='种子 '+a.seed
 const view=btn('',()=>{$('large').src=img.src;$('viewer').showModal()},'picture');view.append(img)
 return view
}
function switchView(next){
 if(dirty&&view!==next){alert('请先保存当前选片');return false}
 const changed=view!==next
 panel('history');compare=null;view=next;historyMode=view==='tasks'
 $('filter').hidden=view!=='tasks';$('editor').hidden=view!=='create'
 $('canvas').hidden=view==='gallery';$('rail').hidden=view==='gallery';$('galleryView').hidden=view!=='gallery'
 $('create').classList.toggle('on',view==='create');$('library').classList.toggle('on',view!=='create')
 const main=document.querySelector('main')
 main.classList.toggle('wide',view==='tasks');main.classList.toggle('gallery',view==='gallery')
 if(changed){
  if(view==='gallery')gallery?.open()
  else gallery?.close()
 }
 render()
 return true
}
function switchTab(h){
 return switchView(h?'tasks':'create')
}
async function jumpToTask(jobId){
 const id=typeof jobId==='string'?jobId:''
 if(!id)return false
 let found=jobs.some(item=>item.id===id)
 if(!found){
  try{await sync()}catch{return false}
  found=jobs.some(item=>item.id===id)
 }
 if(!found||!switchTab(true))return false
 $('filterText').value='';$('filterStatus').value=''
 focusJob(id)
 return current===id
}
async function initGalleryView(){
 if(!$('galleryView'))return null
 try{
  const {initGallery}=await import('./gallery.js')
  return initGallery(api,{onOpenTasks:()=>{switchTab(true)},onJumpTask:jumpToTask})
 }catch(error){
  if($('galleryTasks'))$('galleryTasks').onclick=()=>{switchTab(true)}
  if($('galleryStatus'))$('galleryStatus').textContent='作品库界面暂不可用，仍可使用旧任务列表。'
  throw error
 }
}
function focusJob(id){
 if(dirty&&!confirm('切换后会放弃未保存的选择，继续吗？'))return
 dirty=false;if(memory&&typeof memory.cancel==='function')memory.cancel()
 current=id;compare=null;render()
}
function render(){
 activity()
 const visible=historyMode?filterJobs(jobs,$('filterText').value,$('filterStatus').value):jobs
 const j=visible.find(j=>j.id===current)||visible[0],g=$('grid'),s=$('summary'),bar=$('bar'),h=$('history')
 $('go').disabled=!online||running||submitting||!model()?.ready
 const opened=s.querySelector('details[open]')&&s.dataset.job===j?.id;s.dataset.job=j?.id||'';g.replaceChildren();s.replaceChildren();bar.replaceChildren();h.replaceChildren()
 document.querySelector('main').classList.toggle('comparing',!!compare)
 const info=$('compareInfo')
 info.replaceChildren();info.hidden=!anchor
 if(anchor){
  info.append(el('small',compare?'左右对比 · 点击图片查看原图':'已固定 A · 从当前或其他任务选择另一张图片'),btn('退出对比',()=>{anchor=compare=null;render()}))
 }
 if(!j){
  s.append(el('h2',historyMode?'旧任务列表':'画布'))
  g.append(el('div',historyMode?'没有符合条件的任务。':'准备创作\n选择工作流，写下提示词，先预检或直接生成。\n本机模式 · 不调用大语言模型','empty'));return
 }
 current=j.id
 if(!dirty)picked=new Set(j.images.filter(a=>a.selected).map(a=>a.image_id))
 const time=Math.floor(((j.end||Date.now())-j.start)/1000)
 const duration=el('span',time+' 秒');duration.id='elapsed'
 const stage=el('p',j.stage+'  ·  '+j.images.length+' / '+j.count+' 张  ·  ');stage.append(duration)
 s.append(el('small',new Date(j.start).toLocaleString()),el('h2',j.template),stage)
 if(!j.end){
  const meter=el('progress')
  meter.setAttribute('aria-label','当前生成进度')
  if(j.progress){
   meter.max=j.progress.max;meter.value=j.progress.value
   s.append(el('small','第 '+(j.images.length+1)+' 张 · 当前节点 '+meter.value+' / '+meter.max+' 步 · '+Math.round(100*meter.value/meter.max)+'%'))
  }else s.append(el('small','第 '+Math.min(j.count,j.images.length+1)+' 张 · 等待采样步数'))
  s.append(meter)
 }
 if(j.uncertain)s.append(btn('核对中断任务',async()=>{
  const result=await api('reconcile',{id:j.id})
  await sync()
  if(result.uncertain)report(Error(result.error||'结果未确认，未重新提交'))
 }))
 if(j.error)s.append(el('p',j.error+(j.current?' · '+j.current:''),'error'))
 const detail=el('details');detail.append(el('summary','查看提示词与种子'),el('p',j.prompt+'\n'+(j.negative?'负面：'+j.negative+'\n':'')+'种子：'+j.seed))
 const renderText=[j.width?'宽度 '+j.width:'',j.height?'高度 '+j.height:'',j.steps?'步数 '+j.steps:''].filter(Boolean).join(' · ')
 if(renderText)detail.append(el('p',renderText))
 for(const r of j.loras||[])if(r.enabled)detail.append(el('p',r.name+' × '+r.strength))
 detail.append(btn('复用参数',async()=>{
  if(dirty&&historyMode)return alert('请先保存当前选片')
  if(!catalog.entries.some(x=>x.ready&&x.id===j.template))throw Error('原模板不可用')
  $('model').value=j.template;$('model').dispatchEvent(new Event('change'));setRenderParameters(j)
  if(j.modelSelection&&typeof j.modelSelection==='object'){
   await modelArchive?.ready
   if(!modelArchive?.setSelection?.(j.modelSelection))throw Error('原任务的模型锁定已失效，请重新选择')
  }else{
   setLoras(model(),j.loras)
   modelArchive?.setSelection?.(null)
  }
  $('prompt').value=j.prompt;$('negative').value=j.negative;$('seed').value=j.seed;$('count').value=j.count;$('prompt').dispatchEvent(new Event('input'));switchTab(false)
  if($('project')){$('project').value=j.project||'studio';$('project').dispatchEvent(new Event('input'))}
  if($('category')){$('category').value=j.category||'';$('category').dispatchEvent(new Event('input'))}
 }));detail.open=!!opened;s.append(detail)
 g.classList.toggle('pair',!!compare)
 if(compare){
  for(const [label,a] of [['A',anchor],['B',compare]]){
   const card=el('article'),tools=el('div',null,'cardTools');card.append(picture(a),el('small',label+'  ·  种子 '+a.seed))
   if(memory)tools.append(feedbackButton(jobs.find(row=>row.images.some(i=>i.image_id===a.image_id))||j,a))
   if(tools.children.length)card.append(tools)
   g.append(card)
  }
 }else for(const a of j.images){
  const card=el('article'),view=picture(a)
  const pick=btn((picked.has(a.image_id)?'✓ 已选':'选择')+' · '+a.seed,()=>{
   if(picked.has(a.image_id))picked.delete(a.image_id);else picked.add(a.image_id)
   dirty=true;render()
  },picked.has(a.image_id)?'on':'');pick.disabled=!j.end
  const tools=el('div',null,'cardTools')
  const pinned=anchor?.image_id===a.image_id
  const pin=btn(!anchor?'对比':pinned?'已固定 A':'设为 B',()=>{
   if(!anchor)anchor=a
   else if(pinned)anchor=null
   else compare=a
   render()
  })
  tools.append(pick,pin)
  if(references)tools.append(btn('作参考',()=>references.open({id:a.image_id,name:'作品 · '+a.seed,url:image(a.image_id),role:'构图'})))
  if(memory)tools.append(feedbackButton(jobs.find(row=>row.images.some(i=>i.image_id===a.image_id))||j,a))
  card.append(view,tools);g.append(card)
 }
 if(!j.end&&!compare)g.append(el('div','正在处理第 '+Math.min(j.count,j.images.length+1)+' 张…','empty'))
 if(j.end&&j.images.length&&!compare){
  const save=btn('保存选择',async()=>{
   try{save.disabled=true;const result=await api('select',{id:j.id,selected:[...picked]})
    jobs[jobs.indexOf(j)]=result;dirty=false;render()
   }catch(e){bar.append(el('span',e.message,'error'));save.disabled=false}
  },'primary')
  save.disabled=!dirty
  bar.append(el('span','已选 '+picked.size+' 张 · 未选作品仍保留'),save)
 }
 h.append(el('h3',historyMode?'旧任务 · 筛选结果 '+visible.length:'最近任务'))
 if(running&&j.end)h.prepend(btn('查看进行中的任务',()=>{if(!dirty){$('filterText').value='';$('filterStatus').value='';focusJob(jobs.find(x=>!x.end)?.id)}}))
 for(const item of visible.slice(0,historyMode?visible.length:5)){
  const b=btn('',()=>{if($('atlas')&&!$('atlas').hidden)$('create').click();focusJob(item.id)},item.id===j.id?'task on':'task')
  if(item.images[0]){const img=el('img');img.src=image(item.images[0].image_id);img.loading='lazy';img.alt='';b.append(img)}
  b.append(el('span',item.prompt.slice(0,45)),el('small',item.stage+' · '+item.images.length+' 张 · '+new Date(item.start).toLocaleTimeString()));h.append(b)
 }
}
async function sync(){
 const stamp=++sync.id
 const data=await api('state');if(stamp!==sync.id)return
 const sig=JSON.stringify(data)
 if(sig!==last){if(!dirty&&!compare&&data.jobs[0]?.id!==jobs[0]?.id&&!historyMode){compare=null;current=data.jobs[0]?.id;}last=sig;jobs=data.jobs;running=data.busy;render()}
 else if(running)activity()
 return data
}
sync.id=0
let online=false
export function connection({request=api,show,refresh,now=Date.now}){
 let active=false,checking=false,since=null,queued=false
 async function check(start=false){
  if(checking){if(start)queued=true;return}
  checking=true
  try{
   let s=await request('health')
   const launch=start||queued;queued=false
   const legacy=s.independent===false?'旧版 Studio 服务仍在运行。保存工作后重启电脑，只打开 DSH。':''
   if(launch&&!s.online&&s.canStart&&s.state!=='starting'){
    show('启动中','正在启动本机 ComfyUI…',false)
    s=await request('service',{action:'start'})
   }
   if(s.online){
    const restored=!active
    active=true;since=null
    show('在线',legacy,false,s.managed)
    if(restored)refresh()
    return
   }
   active=false
   if(s.state==='starting'){
    since??=now()
    const elapsed=now()-since
    return show('启动中',elapsed>=300000?'已等待 5 分钟，请核对启动日志':'等待本机 8188 就绪 · '+Math.floor(elapsed/1000)+' 秒',false)
   }
   since=null
   show('离线',s.message||(s.canStart?legacy:'请完全退出并重新启动 DSH 和 Studio 以加载新版启动服务。'),!!s.canStart)
  }catch{active=false;since=null;show('未连接','Studio 服务未响应，请检查本机工作台。',false)}
  finally{checking=false;queued=false}
 }
 return {check:()=>check(),start:()=>check(true),starting:()=>since!==null}
}
function initConnection(){
 const status=$('health'),box=el('div',null,'serviceBox'),note=el('span'),start=el('button','启动 ComfyUI','primary')
 box.hidden=start.disabled=true
 start.id='startComfy';start.type='button'
 note.setAttribute('role','status')
 status.after(start);box.append(note);status.closest('header').append(box)
 const service=connection({
  refresh:()=>$('loraRefresh').click(),
  show:(state,message,canStart,managed)=>{
   online=state==='在线'
   status.textContent=(online?'● ':'○ ')+'ComfyUI '+state
   status.title=(online?(managed?'Studio 启动 · ':'已连接本机服务 · '):'')+'点击重新检查连接'
   if(online&&!message)status.textContent='● ComfyUI 在线 · 独立版'
   box.hidden=!message;note.textContent=message
   status.dataset.online=String(online)
   start.disabled=!canStart
   start.textContent=online?'已启动':state==='启动中'?'启动中…':'启动 ComfyUI'
   start.title=canStart?'启动本机 ComfyUI（8188）':online?'已连接，无需重复启动':message
   $('go').disabled=!online||running||!model()?.ready||submitting
   if(!online)$('loraInfo').textContent='连接后将自动刷新 LoRA 列表'
  }
 })
 start.onclick=()=>{start.disabled=true;return service.start()}
 status.onclick=service.check
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)service.check()})
 let ticks=0
 setInterval(()=>{if(!document.hidden&&(service.starting()||++ticks%5===0))service.check()},2000)
 service.check()
}
let submitting=false
function filterJobs(items,text,status){
 const q=text.trim().toLowerCase()
 return items.filter(j=>{
  const match=!status||({busy:!j.end,error:!!j.error,pending:j.stage==='待选片',picked:j.images.some(a=>a.selected)})[status]
  return match&&[j.template,j.prompt,j.seed,...j.images.map(i=>i.seed),...(j.loras||[]).filter(l=>l.enabled).map(l=>l.name)].join(' ').toLowerCase().includes(q)
 })
}
export function trackPrompt(p,length,clear,msg){
 function update(){
  const label=p.value.length+' 字'
  if(length.textContent!==label)length.textContent=label
  if(clear.disabled!==!p.value)clear.disabled=!p.value
 }
 function commit(){
  update()
  if(msg.textContent)msg.textContent=''
 }
 p.addEventListener('input',e=>{if(!e.isComposing)commit()})
 p.addEventListener('compositionend',commit)
 update()
}
function initEditor(){
 const key='dsh-studio:presets:1',list=$('saved'),p=$('prompt'),name=$('presetName')
 const read=()=>JSON.parse(localStorage.getItem(key)||'[]')
 const fill=()=>list.replaceChildren(new Option('选择预设',''),...read().map(v=>new Option(v.name,v.name)))
 const bind=(id,fn)=>$(id).onclick=async()=>{try{await fn()}catch(e){report(e)}}
 try{fill()}catch{report(Error('浏览器预设不可用'))}
 bind('savePreset',()=>{
  const title=name.value.trim(),all=read(),v=payload()
  if(!title||all.some(x=>x.name===title))throw Error('请输入未使用的预设名称')
  if(!model()||v.seed!==null&&(!Number.isSafeInteger(v.seed)||v.seed<0||v.seed>4294967292)||v.loras?.some(l=>!Number.isFinite(l.strength)))throw Error('请检查种子和强度')
  localStorage.setItem(key,JSON.stringify([buildPresetRecord(title,v),...all]))
  fill();list.value=title;name.value='';$('msg').textContent='预设已保存'
 })
 bind('usePreset',async()=>{
  const v=read().find(x=>x.name===list.value)
  if(!v||!catalog.entries.some(x=>x.id===v.id&&x.ready&&x.hash===v.hash))throw Error('请选择有效预设，工作流变更后需重新保存')
  $('model').value=v.id;$('model').dispatchEvent(new Event('change'));setLoras(model(),v.loras)
  setRenderParameters(v)
  if(v.modelSelection!==undefined){
   if(!modelArchive)throw Error('模型档案暂不可用，无法载入预设中的模型锁定')
   await modelArchive.ready
   if(!modelArchive.setSelection(v.modelSelection))throw Error('预设中的模型锁定已失效，请重新选择')
  }else modelArchive?.setSelection?.(null)
  $('seed').value=v.seed??'';$('count').value=v.count;$('msg').textContent='已载入参数，提示词保留'
 })
 bind('dropPreset',()=>{
  if(!list.value||!confirm('删除预设「'+list.value+'」？'))return
  localStorage.setItem(key,JSON.stringify(read().filter(x=>x.name!==list.value)));fill()
 })
 let old=''
 const change=()=>{p.dispatchEvent(new Event('input'));p.focus()}
 trackPrompt(p,$('length'),$('clearText'),$('msg'))
 bind('copyText',async()=>{await navigator.clipboard.writeText(p.value);$('msg').textContent='已复制'})
 bind('clearText',()=>{old=p.value;p.value='';$('undoText').disabled=false;change()})
 bind('undoText',()=>{if(p.value&&!confirm('用清空前的提示词替换当前内容？'))return;p.value=old;$('undoText').disabled=true;change()})
 let text='',status=''
 $('filterText').oninput=$('filterStatus').onchange=()=>{
  if(dirty){$('filterText').value=text;$('filterStatus').value=status;$('bar').title='请先保存选片';alert('请先保存当前选片');return}
  text=$('filterText').value;status=$('filterStatus').value;compare=null;render()
 }
}
async function initResearch(){
 if(!$('openResearch')||!$('researchLab'))return
 const {initResearch:mountResearch}=await import('./p4-lab.js')
 const research=mountResearch(api,{
  catalog,
  getManual:()=>({
   project:$('project').value,
   workflow:$('model').value,
   prompt:$('prompt').value,
   baseId:modelArchive?.choice().base?.id||'',
   loraId:modelArchive?.choice().lora?.id||'',
  }),
 })
 window.addEventListener('pagehide',()=>research.destroy())
}
async function initDiscovery(){
 if(!$('openDiscovery')||!$('discoveryDialog'))return
 const {initDiscovery:mountDiscovery}=await import('./p5-discovery.js')
 const discovery=mountDiscovery(api,{getProject:()=>$('project')?.value||'studio'})
 window.addEventListener('pagehide',()=>discovery.destroy())
}
async function initIterate(){
 if(!$('openIterate')||!$('iterateDialog'))return
 const {initLoop}=await import('./p6-loop.js')
 const loop=initLoop(api,{getProject:()=>$('project')?.value||'studio'})
 window.addEventListener('pagehide',()=>loop.destroy())
}
async function init(){
 layout();catalog=await api('catalog');ensureRenderControls();initLoras(api,()=>modelArchive?.refreshMode?.())
 function fillCatalog(next){
  if(catalog&&next&&catalog!==next)Object.assign(catalog,next)
  else catalog=next
  const projects=$('knownProjects')
  if(projects)projects.replaceChildren(...(catalog.projects||[]).map(project=>{const opt=el('option');opt.value=project;return opt}))
  const select=$('model'),previous=select.value
  select.replaceChildren()
  for(const t of catalog.entries){const opt=el('option',t.id+(t.ready?'':' · 暂不支持'));opt.disabled=!t.ready;opt.value=t.id;select.append(opt)}
  if(catalog.entries.some(entry=>entry.id===previous))select.value=previous
 }
 fillCatalog(catalog)
 $('model').addEventListener('change',()=>{setLoras(model());modelArchive?.refreshMode?.();$('neg').hidden=!model()?.negative;$('msg').textContent='';memory?.invalidatePlan();modelArchive?.refreshSelection()})
 try{modelArchive=initModelArchive(api,{multiLora:true,getManualLoras:()=>values(),onChange:()=>{if(memory)memory.invalidatePlan()},notify:message=>report(Error(message)),getSelectedWorkflow:()=>$('model').value})}catch(error){report(Error('模型档案暂不可用：'+(error?.message||error)))}
 $('model').dispatchEvent(new Event('change'))
 initEditor()
 try{gallery=await initGalleryView()}catch(error){report(Error('作品库界面暂不可用：'+(error?.message||error)))}
  memory=initMemory(api,{refresh:()=>sync(),isDirty:()=>dirty,notify:message=>report(Error(message)),getModelSelection:archiveSelection,getCategory:()=>$('category')?.value,onChange:()=>{if(catalog&&jobs.length)render()}})
 if($('feedback'))$('feedback').addEventListener('close',()=>{if(catalog&&jobs.length)render()})
 $('refOpen').onclick=()=>alert('请在任务结束后重新启动 Studio 后台，以加载参考图库。')
 if(catalog.references){
  references=(await import('./references.js')).initReferences(api,()=>dirty)
  $('refOpen').onclick=()=>references.open()
 }
 $('create').onclick=()=>switchTab(false);$('library').onclick=()=>{if(view==='gallery')return;switchView('gallery')}
 initConnection()
 $('close').onclick=()=>$('viewer').close()
 $('large').onclick=()=>$('large').classList.toggle('zoom')
 $('viewer').onclose=()=>$('large').classList.remove('zoom')
 for(const t of catalog.sources){
  const b=btn({style:'画风',atlas:'图鉴',tag:'标签'}[t],()=>{source=t;for(const n of $('sources').children)n.classList.toggle('on',n===b);$('query').value='';return search()})
  $('sources').append(b)
 }
 if(catalog.sources.length)$('sources').firstChild.click();else $('chips').textContent='未找到本机素材库'
 let timer;$('query').oninput=()=>{clearTimeout(timer);timer=setTimeout(()=>search().catch(report),180)}
 $('check').onclick=()=>preview()
 let checking=false
 async function preview(){
  if(checking)return
  let input
  try{input=payload()}catch(e){return report(e)}
  checking=true;$('check').disabled=true
  try{const p=await api('preview',input);$('msg').className='';$('msg').textContent='参数预检通过 · '+p.recipe+' · LoRA '+p.loras.filter(r=>r.enabled).length+' 个'+(input.modelSelection?' · 已携带模型锁定':'')+' · 未提交'}catch(e){report(e)}finally{checking=false;$('check').disabled=false}
 }
 $('go').ondblclick=e=>e.preventDefault()
 $('go').onclick=()=>submit()
 async function submit(count){
  if(submitting||running||!online)return
  if(dirty)return report(Error('请先保存当前选片'))
  let input
  try{input=payload();if(count)input.count=count}catch(e){return report(e)}
  if(submitting||running||!online)return
  submitting=true;$('go').disabled=true
  try{
   const j=await api('generate',input);if($('atlas')&&!$('atlas').hidden)$('create').click();compare=null;panel('history');current=j.id;$('msg').textContent='';last='';await sync()}catch(e){report(e)}finally{submitting=false;$('go').disabled=!online||running||!model()?.ready}
 }
 window.onbeforeunload=e=>{if(dirty){e.preventDefault();e.returnValue=true}}
 window.addEventListener('pagehide',()=>gallery?.destroy())
 if(catalog.presets){
  const css=el('link');css.rel='stylesheet';css.href='assist.css';document.head.append(css)
  const {initAssist}=await import('./assist-ui.js')
  initAssist(api,catalog,()=>submit(1),references)
 }
 try{await initDiscovery()}catch(error){report(Error('LoRA 发现面板暂不可用：'+(error?.message||error)))}
 try{await initResearch()}catch(error){report(Error('研究工作台暂不可用：'+(error?.message||error)))}
 try{await initIterate()}catch(error){report(Error('多轮创作面板暂不可用：'+(error?.message||error)))}
 const tools={api,catalog,submit,references}
 await import('./v2-tools.js').then(m=>m.initStudioTools(tools)).catch(e=>report(e))
 try{
  const {init:initCreate}=await import('./v2-create.js')
  createPanel=initCreate({
   api,catalog,submit,references,button:null,
   modelArchive,
   getWorkflowId:()=>$('model')?.value||'',
   getPrompt:()=>$('prompt')?.value||'',
   getNegative:()=>$('negative')?.value||'',
   getSelection:()=>archiveSelection(),
   getManualLoras:()=>values(),
   getRenderParameters:()=>readRenderParameters(),
   setRenderParameters,
   onSaved:async()=>{fillCatalog(await api('catalog'))},
  })
 }catch(error){report(Error('创作面板暂不可用：'+(error?.message||error)))}
 await sync();document.body.dataset.ready="1";setInterval(()=>{if(!document.hidden||running)sync().catch(report)},2000)
}
if(typeof document!=='undefined')init().catch(report)


