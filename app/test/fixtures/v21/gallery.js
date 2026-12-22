export const GALLERY_PAGE_SIZE=24
export const GALLERY_SECTION_LABELS=Object.freeze({daily:'日常',experiment:'实验'})
export const GALLERY_SOURCE_LABELS=Object.freeze({comfy:'Comfy',studio:'Studio',experiment:'实验',legacy:'旧版资料'})
const FEEDBACK_LABELS=Object.freeze({adopted:'采用',kept:'保留',rejected:'拒绝'})
const MANUAL_VERDICT_LABELS=Object.freeze({adopted:'采用',kept:'保留',rejected:'拒绝',pending:'取消评价'})
const MANUAL_VERDICT_STATUS=Object.freeze({adopted:'采用',kept:'保留',rejected:'拒绝',pending:'已取消评价'})
const MANUAL_VERDICTS=Object.keys(MANUAL_VERDICT_LABELS)
const SHA256=/^[0-9a-f]{64}$/
const MAX_ITEMS=60
const MAX_TEXT=2000

const isRecord=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)
const own=(object,key)=>Object.prototype.hasOwnProperty.call(object,key)

function cleanText(value,limit=200,multiline=false){
 if(typeof value!=='string')return ''
 let text=value.normalize('NFC').replace(/\0/g,'')
 text=multiline
  ?text.replace(/\r\n?/g,'\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g,' ')
  :text.replace(/[\u0000-\u001f\u007f-\u009f]/g,' ')
 text=text.trim()
 if(text.length>limit)text=text.slice(0,limit).trimEnd()
 return text
}

function shortText(value,limit=110){
 const text=cleanText(value,limit*2).replace(/\s+/g,' ')
 return text.length>limit?text.slice(0,limit).trimEnd()+'…':text
}

function safeError(value){
 const raw=typeof value==='string'?value:value?.message
 const text=cleanText(raw,240)
 if(!text||/[\\/]/.test(text)||/^[a-z]:/i.test(text)||/[a-z][a-z0-9+.-]*:\/\//i.test(text))return '作品库请求失败'
 return text
}

function safeModelName(value,limit=160){
 if(typeof value!=='string')return ''
 const text=cleanText(value,limit*3).replaceAll('\\','/')
 if(!text||/(^|\/)\.\.?\/?$/.test(text)||text.endsWith('/'))return ''
 const absolute=text.startsWith('/')||/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)
 const parts=text.split('/').filter(part=>part&&part!=='.'&&part!=='..')
 if(!parts.length)return ''
 const safe=absolute||text.split('/').includes('..')?[parts.at(-1)]:parts
 return safe.join(' / ').slice(0,limit).trimEnd()
}

function finiteNumber(value){
 if(typeof value==='number'&&Number.isFinite(value))return Object.is(value,-0)?0:value
 if(typeof value==='string'){
  const raw=value.trim()
  if(!raw||raw.length>32||!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw))return null
  const number=Number(raw)
  return Number.isFinite(number)?(Object.is(number,-0)?0:number):null
 }
 return null
}

function seedValue(value){
 if(typeof value==='number'&&Number.isSafeInteger(value)&&value>=0)return value
 if(typeof value==='string'){
  const raw=value.trim()
  if(!/^\d{1,32}$/.test(raw))return null
  const number=Number(raw)
  if(Number.isSafeInteger(number)&&number>=0)return number
  return raw
 }
 return null
}

function normalizeMeta(value){
 if(!isRecord(value))return {}
 const meta={}
 const prompt=cleanText(value.prompt,MAX_TEXT,true)
 const negative=cleanText(value.negative,MAX_TEXT,true)
 const base=safeModelName(value.base,160)
 const sampler=safeModelName(value.sampler,120)
 const workflow=safeModelName(value.workflow,160)
 const seed=seedValue(value.seed)
 const steps=finiteNumber(value.steps)
 const cfg=finiteNumber(value.cfg)
 if(prompt)meta.prompt=prompt
 if(negative)meta.negative=negative
 if(base)meta.base=base
 if(sampler)meta.sampler=sampler
 if(workflow)meta.workflow=workflow
 if(seed!==null)meta.seed=seed
 if(steps!==null)meta.steps=steps
 if(cfg!==null)meta.cfg=cfg
 if(Array.isArray(value.loras)){
  const loras=[]
  for(const item of value.loras){
   if(loras.length>=16)break
   if(!isRecord(item))continue
   const name=safeModelName(item.name,160)
   const strength=finiteNumber(item.strength)
   if(!name)continue
   loras.push(strength===null?{name}:{name,strength})
  }
  if(loras.length)meta.loras=loras
 }
 return meta
}

function sourceKey(value){
 return typeof value==='string'&&own(GALLERY_SOURCE_LABELS,value)?value:''
}

export function galleryImageUrl(id){
 return typeof id==='string'&&SHA256.test(id)?'gallery-image?id='+encodeURIComponent(id):''
}

export function normalizeGalleryItem(value){
 if(!isRecord(value)||typeof value.id!=='string'||!SHA256.test(value.id))return null
 if(typeof value.section!=='string'||!own(GALLERY_SECTION_LABELS,value.section))return null
 const source=sourceKey(value.source)
 const sources=[]
 if(source)sources.push(source)
 if(Array.isArray(value.sources)){
  for(const item of value.sources){
   if(sources.length>=8)break
   const key=sourceKey(item)
   if(key&&!sources.includes(key))sources.push(key)
  }
 }
 const createdAt=typeof value.createdAt==='number'&&Number.isFinite(value.createdAt)&&value.createdAt>=0
  ?Math.floor(value.createdAt):null
 const manualVerdict=manualVerdictKey(value.manualVerdict)
 return {
  id:value.id,
  section:value.section,
  source:source||sources[0]||'',
  sources,
  createdAt,
  jobId:cleanText(value.jobId,256),
  imageId:cleanText(value.imageId,256),
  feedback:cleanText(value.feedback,200),
  meta:normalizeMeta(value.meta),
  ...(manualVerdict?{manualVerdict}:{}),
 }
}

export function normalizeGalleryPage(value){
 if(!isRecord(value))throw Error('作品库返回格式无效')
 const items=[],seen=new Set()
 if(Array.isArray(value.items)){
  for(const raw of value.items){
   if(items.length>=MAX_ITEMS)break
   const item=normalizeGalleryItem(raw)
   if(!item||seen.has(item.id))continue
   seen.add(item.id)
   items.push(item)
  }
 }
 const count=(key,fallback)=>Number.isSafeInteger(value[key])&&value[key]>=0?value[key]:fallback
 const total=count('total',items.length)
 const daily=count('daily',0)
 const experiment=count('experiment',0)
 const pending=Number.isSafeInteger(value.pending)&&value.pending>=0?value.pending:null
 const error=typeof value.error==='string'&&value.error.trim()?safeError(value.error):''
 return {items,total,daily,experiment,pending,scanning:value.scanning===true,error}
}

function feedbackText(value){
 const text=cleanText(value,120)
 if(!text)return ''
 return FEEDBACK_LABELS[text.toLowerCase()]||text
}

function manualVerdictKey(value){
 return typeof value==='string'&&own(MANUAL_VERDICT_LABELS,value)?value:''
}

function manualVerdictText(value){
 const key=manualVerdictKey(value)
 return key?MANUAL_VERDICT_STATUS[key]:''
}

function sourceText(item){
 const values=(item.sources||[]).map(key=>GALLERY_SOURCE_LABELS[key]||key).filter(Boolean)
 return values.length?values.join(' / '):'来源未知'
}

function dateText(value){
 if(!Number.isFinite(value))return ''
 try{return new Date(value).toLocaleString('zh-CN',{hour12:false})}catch{return ''}
}

function make(doc,tag,cls,text){
 const item=doc.createElement(tag)
 if(cls)item.className=cls
 if(text!=null)item.textContent=text
 return item
}

function toggleClass(item,name,on){
 if(!item)return
 if(item.classList&&typeof item.classList.toggle==='function')item.classList.toggle(name,on)
 else{
  const classes=new Set(String(item.className||'').split(/\s+/).filter(Boolean))
  if(on)classes.add(name)
  else classes.delete(name)
  item.className=[...classes].join(' ')
 }
}

export function initGallery(api,options={}){
 const doc=options.document||globalThis.document
 if(!doc||typeof doc.getElementById!=='function')return null
 const win=options.window??globalThis.window
 const $=id=>doc.getElementById(id)
 const els={
  view:$('galleryView'),grid:$('galleryGrid'),status:$('galleryStatus'),summary:$('gallerySummary'),
  daily:$('galleryDaily'),experiment:$('galleryExperiment'),dailyCount:$('galleryDailyCount'),experimentCount:$('galleryExperimentCount'),
  search:$('gallerySearch'),scan:$('galleryScan'),tasks:$('galleryTasks'),
  zoom:$('galleryZoom'),zoomValue:$('galleryZoomValue'),
  pager:$('galleryPager'),prev:$('galleryPrev'),next:$('galleryNext'),pageInfo:$('galleryPageInfo'),
  detail:$('galleryDetail'),detailSubtitle:$('galleryDetailSubtitle'),detailInfo:$('galleryDetailInfo'),
  detailImage:$('galleryDetailImage'),detailImageButton:$('galleryDetailImageButton'),detailOriginal:$('galleryDetailOriginal'),
  detailJump:$('galleryDetailJump'),detailClose:$('galleryDetailClose'),detailPrev:$('galleryDetailPrev'),detailNext:$('galleryDetailNext'),
  viewer:$('viewer'),large:$('large'),viewerPrev:$('viewerPrev'),viewerNext:$('viewerNext'),viewerZoom:$('viewerZoom'),
  viewerFull:$('viewerFull'),viewerCaption:$('viewerCaption'),viewerClose:$('close'),
 }
 if(!els.view||!els.grid)return null
 const onOpenTasks=typeof options.onOpenTasks==='function'?options.onOpenTasks:()=>{}
 const onJumpTask=typeof options.onJumpTask==='function'?options.onJumpTask:async()=>false
 const state={section:'daily',q:'',offset:0,limit:GALLERY_PAGE_SIZE,items:[],total:0,daily:0,experiment:0,pending:null,scanning:false,error:'',loading:false,manualScan:false,selected:null,verdictBusy:false,thumbSize:210,viewerIndex:-1}
 let sequence=0,verdictSequence=0,searchTimer=null,disposed=false,pollTimer=null

 function clampThumbSize(value){
  const number=Number(value)
  if(!Number.isFinite(number))return 210
  return Math.min(320,Math.max(120,Math.round(number/10)*10))
 }

 function applyThumbSize(value,persist=true){
  const size=clampThumbSize(value)
  state.thumbSize=size
  if(els.view?.style?.setProperty)els.view.style.setProperty('--gallery-thumb-size',size+'px')
  if(els.grid?.style?.setProperty)els.grid.style.setProperty('--gallery-thumb-size',size+'px')
  if(els.zoom)els.zoom.value=String(size)
  if(els.zoomValue)els.zoomValue.textContent=size+'px'
  if(persist)try{win?.localStorage?.setItem('studio:gallery-thumb-size',String(size))}catch{}
 }

 try{
  const saved=Number(win?.localStorage?.getItem('studio:gallery-thumb-size'))
  applyThumbSize(Number.isFinite(saved)&&saved>0?saved:210,false)
 }catch{applyThumbSize(210,false)}

 function setStatus(text,error=false){
  if(!els.status)return
  els.status.textContent=text||''
  toggleClass(els.status,'error',Boolean(error))
 }

 function updateSection(){
  for(const [key,button] of [['daily',els.daily],['experiment',els.experiment]]){
   if(!button)continue
   const active=state.section===key
   toggleClass(button,'on',active)
   button.setAttribute?.('aria-selected',String(active))
  }
 }

 function updateControls(){
  if(els.prev)els.prev.disabled=state.loading||state.offset<=0
  if(els.next)els.next.disabled=state.loading||state.offset+GALLERY_PAGE_SIZE>=state.total
  if(els.scan)els.scan.disabled=state.loading||state.manualScan
  if(els.pageInfo){
   const pages=Math.max(1,Math.ceil(state.total/GALLERY_PAGE_SIZE))
   const page=Math.min(pages,Math.floor(state.offset/GALLERY_PAGE_SIZE)+1)
   els.pageInfo.textContent=state.total?`第 ${page} / ${pages} 页 · 共 ${state.total} 张`:'共 0 张'
  }
  if(els.summary){
   const base=`共 ${state.total} 张 · 日常 ${state.daily} 张 · 实验 ${state.experiment} 张`
   els.summary.textContent=state.pending===null?base:base+` · 待选 ${state.pending} 张`
  }
 }

 function updateDetailControls(){
  const index=state.selected?state.items.findIndex(item=>item.id===state.selected.id):-1
  if(els.detailPrev)els.detailPrev.disabled=index<=0
  if(els.detailNext)els.detailNext.disabled=index<0||index>=state.items.length-1
 }

 function updateViewerControls(){
  const index=state.viewerIndex
  if(els.viewerPrev)els.viewerPrev.disabled=index<=0
  if(els.viewerNext)els.viewerNext.disabled=index<0||index>=state.items.length-1
  if(els.viewerFull){
   const fullscreen=Boolean(doc.fullscreenElement&&doc.fullscreenElement===els.viewer)
   els.viewerFull.textContent=fullscreen?'退出全屏':'全屏'
   els.viewerFull.setAttribute?.('aria-pressed',String(fullscreen))
  }
  if(els.viewerZoom){
   const zoomed=Boolean(els.large?.classList?.contains?.('zoom'))
   els.viewerZoom.textContent=zoomed?'适应窗口':'切换原大'
   els.viewerZoom.setAttribute?.('aria-pressed',String(zoomed))
  }
 }

 function showViewerAt(index){
  if(!els.viewer||!els.large||!state.items.length)return
  const next=Math.min(state.items.length-1,Math.max(0,index))
  const item=state.items[next]
  if(!item)return
  state.viewerIndex=next
  els.large.src=galleryImageUrl(item.id)
  els.large.alt=GALLERY_SECTION_LABELS[item.section]+'作品原图'
  els.large.classList?.remove?.('zoom')
  if(els.viewerCaption){
   const seed=item.meta.seed===undefined?'':' · 种子 '+String(item.meta.seed)
   els.viewerCaption.textContent=`${next+1} / ${state.items.length} · ${shortText(item.meta.prompt,60)||GALLERY_SECTION_LABELS[item.section]}${seed}`
  }
  updateViewerControls()
 }

 function openDefaultViewer(src,item){
  if(!els.viewer||!els.large)return
  const index=item?state.items.findIndex(entry=>entry.id===item.id):state.selected?state.items.findIndex(entry=>entry.id===state.selected.id):-1
  if(index>=0)showViewerAt(index)
  else{
   els.large.src=src
   els.large.alt='作品原图'
   els.large.classList?.remove?.('zoom')
  }
  if(typeof els.viewer.showModal==='function'){if(!els.viewer.open)els.viewer.showModal()}
  else els.viewer.open=true
  updateViewerControls()
 }

 const openViewer=typeof options.openViewer==='function'?options.openViewer:openDefaultViewer

 function stepViewer(delta){
  if(!els.viewer?.open)return
  const next=state.viewerIndex+delta
  if(next<0||next>=state.items.length)return
  showViewerAt(next)
 }

 function closeViewer(){
  if(!els.viewer)return
  if(doc.fullscreenElement===els.viewer&&typeof doc.exitFullscreen==='function'){
   try{
    const pending=doc.exitFullscreen()
    if(pending&&typeof pending.catch==='function')pending.catch(()=>{})
   }catch{}
  }
  if(typeof els.viewer.close==='function')els.viewer.close()
  else els.viewer.open=false
  state.viewerIndex=-1
  updateViewerControls()
 }

 function toggleViewerZoom(){
  if(!els.large)return
  els.large.classList?.toggle?.('zoom')
  updateViewerControls()
 }

 function onLargeClick(){
  if(typeof els.large?.onclick==='function')queueMicrotask(updateViewerControls)
  else toggleViewerZoom()
 }

 function onViewerClosed(){
  state.viewerIndex=-1
  updateViewerControls()
 }

 async function toggleViewerFullscreen(){
  if(!els.viewer)return
  try{
   if(doc.fullscreenElement){
    if(typeof doc.exitFullscreen==='function')await doc.exitFullscreen()
   }else if(typeof els.viewer.requestFullscreen==='function')await els.viewer.requestFullscreen()
   else if(typeof els.viewer.webkitRequestFullscreen==='function')els.viewer.webkitRequestFullscreen()
  }catch{
   setStatus('浏览器未允许全屏，可继续使用大图查看。',true)
   return
  }
  updateViewerControls()
 }

 function stepDetail(delta){
  if(!state.selected)return
  const index=state.items.findIndex(item=>item.id===state.selected.id)
  const next=state.items[index+delta]
  if(index<0||!next)return
  renderDetail(next)
 }

 function isEditableTarget(target){
  if(!target)return false
  const tag=String(target.tagName||'').toUpperCase()
  return tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT'||target.isContentEditable===true
 }

 function onDocumentKeydown(event){
  if(disposed||!event)return
  const key=String(event.key||'')
  if(els.viewer?.open){
   if(key==='ArrowLeft'){event.preventDefault?.();stepViewer(-1)}
   else if(key==='ArrowRight'){event.preventDefault?.();stepViewer(1)}
   else if(key==='+'||key==='='||key==='-'){event.preventDefault?.();toggleViewerZoom()}
   else if(key==='f'||key==='F'){event.preventDefault?.();void toggleViewerFullscreen()}
   return
  }
  if(isEditableTarget(event.target))return
  if(els.detail?.open&&state.selected){
   if(key==='ArrowLeft'){event.preventDefault?.();stepDetail(-1)}
   else if(key==='ArrowRight'){event.preventDefault?.();stepDetail(1)}
   else if(key>='1'&&key<='4'){
    const verdict=MANUAL_VERDICTS[Number(key)-1]
    if(verdict&&!state.verdictBusy){event.preventDefault?.();void setManualVerdict(state.selected.id,verdict)}
   }
   return
  }
  if(!els.view.hidden&&key==='/'){
   event.preventDefault?.()
   els.search?.focus?.()
  }
 }

 function onGridKeydown(event,index){
  if(!event||isEditableTarget(event.target))return
  if(event.key==='Enter'||event.key===' '){
   const tag=String(event.target?.tagName||'').toUpperCase()
   if(tag&&tag!=='ARTICLE')return
   event.preventDefault?.()
   const item=state.items[index]
   if(item)openDetail(item)
   return
  }
  const delta=event.key==='ArrowRight'||event.key==='ArrowDown'?1:event.key==='ArrowLeft'||event.key==='ArrowUp'?-1:0
  if(!delta)return
  const next=index+delta
  if(next<0||next>=state.items.length)return
  event.preventDefault?.()
  els.grid.children?.[next]?.focus?.()
 }

 function imageElement(id,alt){
  const img=doc.createElement('img')
  img.src=galleryImageUrl(id)
  img.alt=alt
  img.loading='lazy'
  img.decoding='async'
  img.onerror=()=>{
   img.onerror=null
   img.alt='图片不可用或已移除'
   img.removeAttribute?.('src')
  }
  return img
 }

 function closeDetail(){
  verdictSequence++
  state.verdictBusy=false
  state.selected=null
  if(!els.detail)return
  if(typeof els.detail.close==='function')els.detail.close()
  else els.detail.open=false
 }

 function detailLine(root,label,value){
  if(!value)return
  const row=make(doc,'div','galleryDetailRow')
  row.append(make(doc,'span','galleryDetailLabel',label),make(doc,'span','galleryDetailValue',value))
  root.append(row)
 }

 function renderDetail(item,options={}){
  if(state.selected?.id!==item.id){
   verdictSequence++
   state.verdictBusy=false
  }
  state.selected=item
  const sectionLabel=GALLERY_SECTION_LABELS[item.section]
  const verdictNotice=options.verdictNotice!==undefined?options.verdictNotice:''
  const verdictError=options.verdictError===true
  if(els.detailSubtitle){
   const date=dateText(item.createdAt)
   els.detailSubtitle.textContent=[sectionLabel,date].filter(Boolean).join(' · ')
  }
  if(els.detailImage){
   els.detailImage.src=galleryImageUrl(item.id)
   els.detailImage.alt=sectionLabel+'作品原图'
   els.detailImage.decoding='async'
  }
  if(els.detailInfo){
   els.detailInfo.replaceChildren()
   const basic=make(doc,'section','galleryDetailSection')
   basic.append(make(doc,'h3',null,'来源与收录'))
   detailLine(basic,'分类',sectionLabel)
   detailLine(basic,'来源',sourceText(item))
   detailLine(basic,'任务反馈',feedbackText(item.feedback))
   detailLine(basic,'收录时间',dateText(item.createdAt))
   els.detailInfo.append(basic)

   const verdict=make(doc,'section','galleryDetailSection galleryDetailVerdict')
   verdict.append(make(doc,'h3',null,'手动评价'))
   verdict.append(make(doc,'p','galleryVerdictHint','仅用于后续经验检索，与任务反馈分开保存。'))
   detailLine(verdict,'当前标注',manualVerdictText(item.manualVerdict)||'未标注')
   const verdictActions=make(doc,'div','galleryVerdictActions')
   for(const key of MANUAL_VERDICTS){
    const active=manualVerdictKey(item.manualVerdict)===key
    const button=make(doc,'button','galleryVerdictButton'+(active?' on':''),MANUAL_VERDICT_LABELS[key])
    button.type='button'
    button.disabled=state.verdictBusy
    button.dataset.verdict=key
    button.setAttribute?.('aria-pressed',String(active))
    button.onclick=()=>void setManualVerdict(item.id,key)
    verdictActions.append(button)
   }
   verdict.append(verdictActions)
   const notice=make(doc,'p','galleryVerdictStatus'+(verdictError?' error':''),verdictNotice)
   notice.setAttribute?.('role','status')
   notice.setAttribute?.('aria-live','polite')
   verdict.append(notice)
   els.detailInfo.append(verdict)

   const meta=item.meta
   if(meta.prompt||meta.negative){
    const prompts=make(doc,'section','galleryDetailSection')
    prompts.append(make(doc,'h3',null,'提示词'))
    if(meta.prompt){
     prompts.append(make(doc,'small','galleryDetailLabel','正向'))
     prompts.append(make(doc,'p','galleryDetailPrompt',meta.prompt))
    }
    if(meta.negative){
     prompts.append(make(doc,'small','galleryDetailLabel','负面'))
     prompts.append(make(doc,'p','galleryDetailPrompt',meta.negative))
    }
    els.detailInfo.append(prompts)
   }

   const params=make(doc,'section','galleryDetailSection')
   params.append(make(doc,'h3',null,'参数'))
   detailLine(params,'底模',meta.base)
   detailLine(params,'工作流',meta.workflow)
   detailLine(params,'种子',meta.seed===undefined?'':String(meta.seed))
   detailLine(params,'步数',meta.steps===undefined?'':String(meta.steps))
   detailLine(params,'CFG',meta.cfg===undefined?'':String(meta.cfg))
   detailLine(params,'采样器',meta.sampler)
   if(meta.loras?.length){
    const list=make(doc,'ul','galleryDetailLoras')
    for(const lora of meta.loras){
     const row=make(doc,'li',null,lora.name+(lora.strength===undefined?'':' × '+String(lora.strength)))
     list.append(row)
    }
    const loraBlock=make(doc,'div','galleryDetailLoraBlock')
    loraBlock.append(make(doc,'small','galleryDetailLabel','LoRA'),list)
    params.append(loraBlock)
   }
   if(params.children.length===1)params.append(make(doc,'p','galleryDetailEmpty','未记录可展示参数。'))
   els.detailInfo.append(params)
  }
  if(els.detailJump){
   els.detailJump.disabled=!item.jobId
   els.detailJump.title=item.jobId?'切换到旧任务列表并定位原任务':'该作品没有可跳转的原任务'
  }
  if(els.detailOriginal)els.detailOriginal.disabled=!galleryImageUrl(item.id)
  updateDetailControls()
  if(els.detail&&typeof els.detail.showModal==='function'){
   if(!els.detail.open)els.detail.showModal()
  }else if(els.detail)els.detail.open=true
 }

 function openDetail(item){
  if(!item)return
  renderDetail(item)
 }

 function applyManualVerdict(id,verdict){
  const update=item=>item.id===id?{...item,manualVerdict:verdict}:item
  state.items=state.items.map(update)
  if(state.selected?.id===id)state.selected={...state.selected,manualVerdict:verdict}
 }

 async function setManualVerdict(id,verdict){
  if(disposed||state.verdictBusy)return false
  const clean=manualVerdictKey(verdict)
  if(typeof id!=='string'||!SHA256.test(id)||!clean)return false
  const item=state.items.find(entry=>entry.id===id)||(state.selected?.id===id?state.selected:null)
  if(!item)return false
  const token=++verdictSequence
  state.verdictBusy=true
  if(state.selected?.id===id)renderDetail(item,{verdictNotice:'正在保存手动评价…'})
  try{
   const result=await api('gallery-verdict',{id,verdict:clean})
   if(disposed||token!==verdictSequence)return false
   if(!result||result.ok!==true)throw Error(typeof result?.error==='string'&&result.error.trim()?result.error:'作品库请求失败')
   applyManualVerdict(id,clean)
   state.verdictBusy=false
   render()
   if(state.selected?.id===id)renderDetail(state.selected,{verdictNotice:'手动评价已保存。'})
   return true
  }catch(error){
   if(disposed||token!==verdictSequence)return false
   state.verdictBusy=false
   if(state.selected?.id===id)renderDetail(state.selected,{verdictNotice:'手动评价保存失败：'+safeError(error),verdictError:true})
   return false
  }
 }

 async function jumpToTask(item){
  if(!item?.jobId)return
  closeDetail()
  try{
   const found=await onJumpTask(item.jobId)
   if(found===false)setStatus('当前任务列表中未找到原任务，作品仍保留在作品库。',true)
  }catch(error){
   setStatus('跳转原任务失败：'+safeError(error),true)
  }
 }

 function card(item,index){
  const article=make(doc,'article','galleryCard')
  article.dataset.id=item.id
  article.dataset.section=item.section
  article.setAttribute?.('role','listitem')
  article.tabIndex=index===0?0:-1
  article.onkeydown=event=>onGridKeydown(event,index)
  article.onfocus=()=>{
   for(const [childIndex,child] of Array.from(els.grid.children||[]).entries()){
    if(child?.dataset?.id)child.tabIndex=childIndex===index?0:-1
   }
  }
  const thumb=make(doc,'button','galleryThumb')
  thumb.type='button'
  thumb.setAttribute?.('aria-label','查看作品详情')
  thumb.append(imageElement(item.id,GALLERY_SECTION_LABELS[item.section]+'作品缩略图'))
  thumb.onclick=()=>openDetail(item)
  const body=make(doc,'div','galleryCardBody')
  body.append(make(doc,'p','galleryCardPrompt',shortText(item.meta.prompt,80)||'无提示词元数据'))
  const tags=make(doc,'div','galleryCardTags')
  tags.append(make(doc,'span','galleryTag galleryTag--section',GALLERY_SECTION_LABELS[item.section]))
  tags.append(make(doc,'span','galleryTag',sourceText(item)))
  const feedback=feedbackText(item.feedback)
  if(feedback)tags.append(make(doc,'span','galleryTag galleryTag--feedback','反馈 '+feedback))
  const manual=manualVerdictText(item.manualVerdict)
  if(manual)tags.append(make(doc,'span','galleryTag galleryTag--manual','手动 '+manual))
  body.append(tags)
  const actions=make(doc,'div','galleryCardActions')
  const details=make(doc,'button',null,'查看参数')
  details.type='button'
  details.onclick=()=>openDetail(item)
  actions.append(details)
  if(item.jobId){
   const jump=make(doc,'button',null,'跳转原任务')
   jump.type='button'
   jump.onclick=()=>void jumpToTask(item)
   actions.append(jump)
  }
  body.append(actions)
  article.append(thumb,body)
  return article
 }

 function render(){
  if(els.dailyCount)els.dailyCount.textContent=String(state.daily)
  if(els.experimentCount)els.experimentCount.textContent=String(state.experiment)
  updateSection()
  els.grid.replaceChildren()
  if(!state.items.length){
   els.grid.append(make(doc,'div','galleryEmpty',state.q?'没有匹配的作品。':'当前分类还没有作品。可点击刷新收录本机作品。'))
  }else for(const [index,item] of state.items.entries())els.grid.append(card(item,index))
  if(state.viewerIndex>=state.items.length)closeViewer()
  updateControls()
 }

 async function load(options={}){
  if(disposed)return null
  const ticket=++sequence
  state.loading=true
  updateControls()
  if(!options.quiet&&!state.items.length)setStatus('正在读取作品库…')
  const query=new URLSearchParams({
   section:state.section,
   q:state.q,
   offset:String(state.offset),
   limit:String(GALLERY_PAGE_SIZE),
  })
  try{
   const page=normalizeGalleryPage(await api('gallery?'+query.toString()))
   if(disposed||ticket!==sequence)return null
   if(options.poll && (els.view.hidden || state.selected || doc.hidden))return null
   if(options.poll && state.total===page.total && state.daily===page.daily &&
      state.pending===page.pending &&
      state.experiment===page.experiment && state.scanning===page.scanning &&
      state.error===page.error && JSON.stringify(state.items)===JSON.stringify(page.items))return page
   const selectedId=state.selected?.id||''
   state.items=page.items
   state.total=page.total
   state.daily=page.daily
   state.experiment=page.experiment
   state.pending=page.pending
   state.scanning=page.scanning
   state.error=page.error
   if(!page.items.length&&state.offset>0&&page.total>0){
    state.offset=Math.max(0,Math.floor((page.total-1)/GALLERY_PAGE_SIZE)*GALLERY_PAGE_SIZE)
    return load({quiet:true})
   }
   render()
   if(!options.poll&&els.grid.scrollTop)els.grid.scrollTop=0
   if(selectedId){
    const refreshed=page.items.find(item=>item.id===selectedId)
    if(refreshed)renderDetail(refreshed)
    else closeDetail()
   }
   if(page.error)setStatus(page.error,true)
   else if(page.scanning)setStatus('后台正在扫描本机作品，当前显示已收录结果。')
   else setStatus('')
   return page
  }catch(error){
   if(disposed||ticket!==sequence)return null
   setStatus('作品库暂不可用：'+safeError(error),true)
   return null
  }finally{
   if(!disposed&&ticket===sequence){
    state.loading=false
    updateControls()
   }
  }
 }

 async function refresh(){
  if(disposed||state.manualScan)return null
  state.manualScan=true
  updateControls()
  setStatus('正在请求刷新作品库…')
  try{
   const result=await api('gallery-scan',{})
   if(disposed)return null
   if(result&&result.ok===false){
    setStatus('刷新失败：'+safeError(result.error),true)
    return null
   }
   const page=await load({quiet:true})
   if(disposed)return page
   if(!page)return null
   if(result?.scanning===true||page?.scanning)setStatus('作品库正在后台扫描，当前显示已收录结果。')
   else if(!page?.error)setStatus('作品库已刷新。')
   return page
  }catch(error){
   if(!disposed)setStatus('刷新失败：'+safeError(error),true)
   return null
  }finally{
   if(!disposed){
    state.manualScan=false
    updateControls()
   }
  }
 }

 function open(){
  if(disposed)return Promise.resolve(null)
  els.view.hidden=false
  clearInterval(pollTimer)
  pollTimer=setInterval(()=>{
   if(disposed||els.view.hidden||doc.hidden||state.loading||state.manualScan||state.selected)return
   void load({quiet:true,poll:true})
  },12000)
  pollTimer.unref?.()
  return load()
 }

 function close(){
  clearInterval(pollTimer)
  els.view.hidden=true
  closeDetail()
  closeViewer()
  clearTimeout(searchTimer)
 }

 if(els.daily)els.daily.onclick=()=>{if(state.section==='daily')return;state.section='daily';state.offset=0;void load()}
 if(els.experiment)els.experiment.onclick=()=>{if(state.section==='experiment')return;state.section='experiment';state.offset=0;void load()}
 if(els.prev)els.prev.onclick=()=>{if(state.offset<=0||state.loading)return;state.offset=Math.max(0,state.offset-GALLERY_PAGE_SIZE);void load()}
 if(els.next)els.next.onclick=()=>{if(state.loading||state.offset+GALLERY_PAGE_SIZE>=state.total)return;state.offset+=GALLERY_PAGE_SIZE;void load()}
 if(els.scan)els.scan.onclick=()=>void refresh()
 if(els.tasks)els.tasks.onclick=()=>onOpenTasks()
 if(els.search)els.search.oninput=()=>{
  clearTimeout(searchTimer)
  searchTimer=setTimeout(()=>{
   if(disposed)return
   state.q=cleanText(els.search.value,160).replace(/\s+/g,' ')
   state.offset=0
   void load()
  },250)
 }
 if(els.detailClose)els.detailClose.onclick=closeDetail
 if(els.detailPrev)els.detailPrev.onclick=()=>stepDetail(-1)
 if(els.detailNext)els.detailNext.onclick=()=>stepDetail(1)
 if(els.detailOriginal)els.detailOriginal.onclick=()=>{if(state.selected){const src=galleryImageUrl(state.selected.id);if(src)openViewer(src,state.selected)}}
 if(els.detailImageButton)els.detailImageButton.onclick=()=>{if(state.selected){const src=galleryImageUrl(state.selected.id);if(src)openViewer(src,state.selected)}}
 if(els.detailJump)els.detailJump.onclick=()=>{if(state.selected)void jumpToTask(state.selected)}
 if(els.zoom)els.zoom.oninput=()=>applyThumbSize(els.zoom.value)
 if(els.viewerPrev)els.viewerPrev.onclick=()=>stepViewer(-1)
 if(els.viewerNext)els.viewerNext.onclick=()=>stepViewer(1)
 if(els.viewerZoom)els.viewerZoom.onclick=toggleViewerZoom
 if(els.viewerFull)els.viewerFull.onclick=()=>void toggleViewerFullscreen()
 if(els.viewerClose){
  if(typeof els.viewerClose.addEventListener==='function')els.viewerClose.addEventListener('click',closeViewer)
  else els.viewerClose.onclick=closeViewer
 }
 if(els.large&&typeof els.large.addEventListener==='function')els.large.addEventListener('click',onLargeClick)
 if(els.viewer&&typeof els.viewer.addEventListener==='function')els.viewer.addEventListener('close',onViewerClosed)
 if(els.detail)els.detail.onclose=()=>{
  verdictSequence++
  state.verdictBusy=false
  state.selected=null
 }
 if(typeof doc.addEventListener==='function'){
  doc.addEventListener('keydown',onDocumentKeydown)
  doc.addEventListener('fullscreenchange',updateViewerControls)
 }
 render()

 return {
  open,
  close,
  load,
  refresh,
  state:()=>({...state,items:[...state.items]}),
  destroy(){
   clearInterval(pollTimer)
   disposed=true
   sequence++
   verdictSequence++
   state.verdictBusy=false
   clearTimeout(searchTimer)
   if(typeof doc.removeEventListener==='function'){
    doc.removeEventListener('keydown',onDocumentKeydown)
    doc.removeEventListener('fullscreenchange',updateViewerControls)
   }
   if(els.viewerClose&&typeof els.viewerClose.removeEventListener==='function')els.viewerClose.removeEventListener('click',closeViewer)
   if(els.large&&typeof els.large.removeEventListener==='function')els.large.removeEventListener('click',onLargeClick)
   if(els.viewer&&typeof els.viewer.removeEventListener==='function')els.viewer.removeEventListener('close',onViewerClosed)
  },
 }
}
