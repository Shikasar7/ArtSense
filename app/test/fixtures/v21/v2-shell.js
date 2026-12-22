import { galleryImageUrl, normalizeGalleryPage } from './gallery.js'

const DRAFT_KEY='studio:shell-draft'
const SOURCE_LABELS={style:'画风',atlas:'图鉴',tag:'标签'}
const MAX_PROMPT=20000

const isRecord=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)

function cleanText(value,limit=160){
 if(typeof value!=='string')return ''
 let text=value.normalize('NFC').replace(/\0/g,'').replace(/[\u0000-\u001f\u007f-\u009f]/g,' ').trim()
 if(text.length>limit)text=text.slice(0,limit).trimEnd()
 return text
}

function cleanPrompt(value,limit=MAX_PROMPT){
 if(typeof value!=='string')return ''
 let text=value.normalize('NFC').replace(/\r\n?/g,'\n').replace(/\0/g,'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g,' ').trim()
 if(text.length>limit)text=text.slice(0,limit).trimEnd()
 return text
}

function shortText(value,limit=42){
 const text=cleanText(value,limit*2).replace(/\s+/g,' ')
 return text.length>limit?text.slice(0,limit).trimEnd()+'…':text
}

function safeError(error){
 const raw=typeof error==='string'?error:error?.message
 const text=cleanText(raw,180)
 if(!text||/[\\/]/.test(text)||/^[a-z]:/i.test(text)||/[a-z][a-z0-9+.-]*:\/\//i.test(text))return '服务暂不可用'
 return text
}

function make(doc,tag,className,text){
 const node=doc.createElement(tag)
 if(className)node.className=className
 if(text!==undefined&&text!==null)node.textContent=text
 return node
}

function attr(node,key,value){
 if(!node)return
 if(value===undefined||value===null||value===false)node.removeAttribute?.(key)
 else node.setAttribute?.(key,String(value))
}

function button(doc,text,className,onClick){
 const node=make(doc,'button',className,text)
 node.type='button'
 node.onclick=onClick
 return node
}

function emit(node,type){
 if(!node||!type)return
 if(typeof node.dispatchEvent==='function'){
  try{
   const EventType=node.ownerDocument?.defaultView?.Event??globalThis.Event
   if(typeof EventType==='function'){
    node.dispatchEvent(new EventType(type,{bubbles:true}))
    return
   }
  }catch{}
 }
 const handler=node['on'+type]
 if(typeof handler==='function')handler({target:node,type})
}

function getStorage(win){
 try{return win?.localStorage??null}catch{return null}
}

function readSurface(location,doc){
 try{
  const search=location?.search??''
  const params=new URLSearchParams(search)
  if(params.get('surface')==='sidebar')return 'sidebar'
 }catch{}
 if(doc?.body?.dataset?.shellSurface==='sidebar')return 'sidebar'
 return 'full'
}

export function summarizeWork(state){
 const jobs=Array.isArray(state?.jobs)?state.jobs:[]
 const pendingJobs=jobs.filter(job=>job&&job.end&&!job.error&&job.stage==='待选片')
 const pendingImages=pendingJobs.reduce((count,job)=>count+(Array.isArray(job.images)?job.images.filter(image=>!image?.selected).length:0),0)
 const selectedImages=jobs.reduce((count,job)=>count+(Array.isArray(job.images)?job.images.filter(image=>image?.selected).length:0),0)
 return {
  totalJobs:jobs.length,
  pendingTasks:pendingJobs.length,
  pendingImages,
  selectedImages,
 }
}

function applyPrompt(doc,text){
 const prompt=doc.getElementById('prompt')
 if(!prompt)return false
 prompt.value=text
 emit(prompt,'input')
 try{prompt.focus?.()}catch{}
 return true
}

function consumeDraft(doc,storage,openCreate=false){
 if(!storage)return ''
 let payload=null
 try{
  const raw=storage.getItem(DRAFT_KEY)
  if(raw){
   const parsed=JSON.parse(raw)
   if(isRecord(parsed))payload=cleanPrompt(parsed.prompt,MAX_PROMPT)
   storage.removeItem(DRAFT_KEY)
  }
 }catch{}
 if(!payload)return ''
 if(applyPrompt(doc,payload)&&openCreate){
  try{doc.getElementById('create')?.click?.()}catch{}
 }
 return payload
}

function saveDraft(storage,prompt){
 if(!storage)return false
 try{
  storage.setItem(DRAFT_KEY,JSON.stringify({prompt:cleanPrompt(prompt,MAX_PROMPT),at:Date.now()}))
  return true
 }catch{return false}
}

function emitChange(node){
 if(!node)return
 emit(node,'change')
}

function targetOrigin(location){
 const origin=location?.origin
 return typeof origin==='string'&&/^https?:\/\//i.test(origin)?origin:'*'
}

function announceReady(win,location){
 const parent=win?.parent
 if(!parent||parent===win||typeof parent.postMessage!=='function')return
 try{parent.postMessage({type:'dsh-studio:ready'},targetOrigin(location))}catch{}
}

export function init(options={}){
 const doc=options.document??globalThis.document
 if(!doc||typeof doc.getElementById!=='function'||typeof doc.createElement!=='function')return null
 const win=options.window??globalThis.window
 const location=options.location??win?.location??globalThis.location
 const surface=readSurface(location,doc)
 return surface==='sidebar'?mountCompact(options,doc,win,location):mountFull(options,doc,win,location)
}

function mountFull(options,doc,win,location){
 const api=typeof options.api==='function'?options.api:async()=>({})
 const storage=getStorage(win)
 let pending=doc.getElementById('shellPending')
 if(!pending){
  const system=doc.querySelector?.('header .system')
  if(system){
   pending=button(doc,'待选 0','shellPending',()=>openPending())
   pending.id='shellPending'
   pending.hidden=true
   system.prepend?.(pending)
  }
 }
 let disposed=false
 let timer=null
 function openPending(){
  const tasks=doc.getElementById('galleryTasks')
  try{tasks?.click?.()}catch{}
  const gallery=doc.getElementById('galleryView')
  if(gallery&&!gallery.hidden)return
  const search=doc.getElementById('filterText')
  const status=doc.getElementById('filterStatus')
  if(search)search.value=''
  if(status){
   status.value='pending'
   emitChange(status)
  }
 }
 async function refreshPending(){
  if(disposed||!pending)return
  try{
   const state=await api('state')
   if(disposed)return
   const summary=summarizeWork(state)
   pending.hidden=false
   pending.textContent='待选 '+summary.pendingTasks
   pending.title=`待选 ${summary.pendingTasks} 个任务 · ${summary.pendingImages} 张作品待确认`
   attr(pending,'aria-label',pending.title)
   pending.dataset.count=String(summary.pendingTasks)
  }catch{
   if(disposed)return
   pending.hidden=false
   pending.textContent='待选 —'
   pending.title='待选状态暂不可用'
  }
 }
 function onMessage(event){
  if(!event||!event.data||typeof event.data!=='object'||event.data.type!=='dsh-studio:navigate')return
  if(event.origin&&win?.location?.origin&&event.origin!==win.location.origin)return
  const view=event.data.view
  if(view==='gallery'){
   try{doc.getElementById('library')?.click?.()}catch{}
  }else if(view==='create'){
   consumeDraft(doc,storage,true)
   try{doc.getElementById('create')?.click?.()}catch{}
  }else if(view==='pending')openPending()
 }
 function onStorage(event){
  if(event?.key===DRAFT_KEY&&event.newValue)consumeDraft(doc,storage,true)
 }
 if(pending)pending.onclick=openPending
 try{win?.addEventListener?.('message',onMessage)}catch{}
 try{win?.addEventListener?.('storage',onStorage)}catch{}
 announceReady(win,location)
 const drafted=consumeDraft(doc,storage,true)
 if(drafted){
  const msg=doc.getElementById('msg')
  if(msg&&!msg.textContent)msg.textContent='已带入侧栏提示词'
 }
 void refreshPending()
 timer=setInterval(()=>{if(!disposed&&!doc.hidden)void refreshPending()},12000)
 timer?.unref?.()
 return {
  open:refreshPending,
  close(){},
  destroy(){
   if(disposed)return
   disposed=true
   clearInterval(timer)
   try{win?.removeEventListener?.('message',onMessage)}catch{}
   try{win?.removeEventListener?.('storage',onStorage)}catch{}
  },
 }
}

function mountCompact(options,doc,win,location){
 const api=typeof options.api==='function'?options.api:async()=>({})
 const storage=getStorage(win)
 const body=doc.body
 const root=make(doc,'section','v2-shell')
 root.id='v2Shell'
 attr(root,'aria-label','Studio 快捷侧栏')
 try{body?.classList?.add?.('v2-shell-embed')}catch{}
 try{doc.documentElement?.classList?.add?.('v2-shell-embed')}catch{}
 let disposed=false,currentTab='works',works=[],viewerIndex=-1,materialSource='',materialsLoaded=false,searchTimer=null,pollTimer=null,priorFocus=null,requestSequence=0,materialSequence=0

 const header=make(doc,'header','v2-shell-head')
 const brand=make(doc,'div','v2-shell-brand')
 brand.append(make(doc,'strong',null,'Studio'),make(doc,'small',null,'对话旁快捷栏'))
 const headActions=make(doc,'div','v2-shell-headActions')
 const refreshButton=button(doc,'刷新','v2-shell-small',()=>void refreshAll())
 const openMainButton=button(doc,'完整界面 ↗','v2-shell-primary',()=>openMain(currentTab==='create'?'create':''))
 headActions.append(refreshButton,openMainButton)
 header.append(brand,headActions)

 const status=make(doc,'p','v2-shell-status','')
 status.id='v2ShellStatus'
 attr(status,'role','status')
 attr(status,'aria-live','polite')

 const pendingButton=button(doc,'待选 —','v2-shell-pending',()=>openMain('pending'))
 pendingButton.id='v2ShellPending'
 pendingButton.title='查看待选片任务'

 const tabBar=make(doc,'nav','v2-shell-tabs')
 attr(tabBar,'aria-label','快捷内容')
 const tabButtons=new Map()
 const tabPanels=new Map()
 for(const [key,label] of [['works','最近作品'],['materials','素材'],['create','快速创作']]){
  const tab=button(doc,label,'v2-shell-tab',()=>switchTab(key))
  tab.dataset.shellTab=key
  attr(tab,'aria-selected',String(key===currentTab))
  tabButtons.set(key,tab)
  tabBar.append(tab)
 }

 const worksPanel=make(doc,'section','v2-shell-panel')
 worksPanel.dataset.shellPanel='works'
 const worksHead=make(doc,'div','v2-shell-sectionHead')
 worksHead.append(make(doc,'h2',null,'最近作品'))
 const allWorks=button(doc,'全部作品 →','v2-shell-small',()=>openMain('gallery'))
 worksHead.append(allWorks)
 const worksGrid=make(doc,'div','v2-shell-works')
 worksGrid.id='v2ShellWorks'
 worksPanel.append(worksHead,worksGrid)
 tabPanels.set('works',worksPanel)

 const materialsPanel=make(doc,'section','v2-shell-panel')
 materialsPanel.dataset.shellPanel='materials'
 materialsPanel.hidden=true
 const materialsHead=make(doc,'div','v2-shell-sectionHead')
 materialsHead.append(make(doc,'h2',null,'本机素材'))
 const sources=make(doc,'div','v2-shell-sources')
 const sourceButtons=new Map()
 const searchInput=make(doc,'input','v2-shell-search')
 searchInput.type='search'
 searchInput.placeholder='搜索词条，点选加入提示词'
 searchInput.maxLength=120
 attr(searchInput,'aria-label','搜索本机素材')
 const materialList=make(doc,'div','v2-shell-materials')
 materialList.id='v2ShellMaterials'
 materialsPanel.append(materialsHead,sources,searchInput,materialList)
 tabPanels.set('materials',materialsPanel)

 const createPanel=make(doc,'section','v2-shell-panel')
 createPanel.dataset.shellPanel='create'
 createPanel.hidden=true
 const createHead=make(doc,'div','v2-shell-sectionHead')
 const createTitle=make(doc,'h2',null,'快速创作')
 const projectBadge=make(doc,'span','v2-shell-project','项目 studio')
 createHead.append(createTitle,projectBadge)
 const quickPrompt=make(doc,'textarea','v2-shell-prompt')
 quickPrompt.rows=5
 quickPrompt.maxLength=MAX_PROMPT
 quickPrompt.placeholder='写下画面描述，再带入完整界面继续调整。'
 attr(quickPrompt,'aria-label','快速创作提示词')
 const createActions=make(doc,'div','v2-shell-createActions')
 const applyButton=button(doc,'带入当前创作','v2-shell-small',()=>applyQuickPrompt(false))
 const createButton=button(doc,'带入并打开完整界面','v2-shell-primary',()=>applyQuickPrompt(true))
 if(win?.parent&&win.parent!==win){createActions.append(createButton)}else createActions.append(applyButton,createButton)
 const createHint=make(doc,'p','v2-shell-hint','这里只准备草稿，不会直接启动生成或 GPU。')
 createPanel.append(createHead,quickPrompt,createActions,createHint)
 tabPanels.set('create',createPanel)

 const panels=make(doc,'div','v2-shell-panels')
 for(const panel of tabPanels.values())panels.append(panel)

 root.append(header,pendingButton,status,tabBar,panels)

 const viewer=make(doc,'div','v2-shell-viewer')
 viewer.id='v2ShellViewer'
 viewer.hidden=true
 attr(viewer,'role','dialog')
 attr(viewer,'aria-modal','true')
 attr(viewer,'aria-label','作品大图')
 const viewerBar=make(doc,'div','v2-shell-viewerBar')
 const viewerCaption=make(doc,'span','v2-shell-viewerCaption','')
 const viewerPrev=button(doc,'←','v2-shell-small',()=>stepViewer(-1))
 const viewerNext=button(doc,'→','v2-shell-small',()=>stepViewer(1))
 const viewerFull=button(doc,'全屏','v2-shell-small',()=>void toggleViewerFullscreen())
 const viewerClose=button(doc,'关闭 ×','v2-shell-small',()=>closeViewer())
 viewerBar.append(viewerPrev,viewerCaption,viewerNext,viewerFull,viewerClose)
 const viewerImage=make(doc,'img','v2-shell-viewerImage')
 viewerImage.id='v2ShellViewerImage'
 viewerImage.alt='作品大图'
 viewerImage.decoding='async'
 viewer.append(viewerBar,viewerImage)
 root.append(viewer)
 body.append(root)

 function setStatus(text,error=false){
  if(!status)return
  status.textContent=cleanText(text,240)
  status.classList?.toggle?.('error',Boolean(error))
 }
 function switchTab(name){
  if(!tabPanels.has(name))return
  currentTab=name
  for(const [key,panel] of tabPanels){
   panel.hidden=key!==name
   const tab=tabButtons.get(key)
   tab?.classList?.toggle?.('on',key===name)
   attr(tab,'aria-selected',String(key===name))
  }
  if(name==='create'&&!quickPrompt.value){
   quickPrompt.value=cleanPrompt(doc.getElementById('prompt')?.value||'',MAX_PROMPT)
  }
  if(name==='materials'&&!materialsLoaded)void searchMaterials()
 }
 function mainPrompt(text){
  const prompt=doc.getElementById('prompt')
  if(!prompt||!text)return
  const current=cleanPrompt(prompt.value,MAX_PROMPT*2)
  const parts=current.split(/[,，]/).map(item=>item.trim()).filter(Boolean)
  if(!parts.includes(text))prompt.value=current?(current.replace(/[,，\s]+$/,'')+', '+text):text
  emit(prompt,'input')
 }
 function applyQuickPrompt(open){
  const text=cleanPrompt(quickPrompt.value,MAX_PROMPT)
  if(!text){setStatus('请先输入画面描述。',true);try{quickPrompt.focus?.()}catch{};return false}
  const applied=applyPrompt(doc,text)
  setStatus(applied?'已带入当前创作。':'当前创作输入框暂不可用。',!applied)
  if(open)openMain('create',text)
  return applied
 }
 function openMain(view='',prompt=''){
  const cleanView=['gallery','create','pending'].includes(view)?view:''
  const draft=cleanView==='create'?cleanPrompt(prompt||quickPrompt.value,MAX_PROMPT):''
  const parent=win?.parent
  const crossFrame=Boolean(parent&&parent!==win)
  const saved=crossFrame&&draft?saveDraft(storage,draft):false
  if(draft)mainPrompt(draft)
  if(crossFrame&&typeof parent.postMessage==='function'){
   try{parent.postMessage({type:'dsh-studio:open-main',view:cleanView},targetOrigin(location))}catch{}
  }else{
   const target=cleanView==='gallery'?doc.getElementById('library'):cleanView==='create'?doc.getElementById('create'):doc.getElementById('shellPending')
   try{target?.click?.()}catch{}
  }
  if(crossFrame&&cleanView==='create'&&draft&&!saved)setStatus('已打开完整界面；浏览器未允许传递草稿，请保留当前提示词。',true)
 }

 function renderWorks(message=''){
  worksGrid.replaceChildren()
  if(!works.length){
   worksGrid.append(make(doc,'p','v2-shell-empty',message||'当前还没有可显示的收录作品。'))
   return
  }
  for(const [index,item] of works.entries()){
   const card=button(doc,'','v2-shell-work',()=>openViewer(index))
   card.dataset.id=item.id
   attr(card,'aria-label','查看作品：'+(shortText(item.meta.prompt,50)||'收录作品'))
   const img=make(doc,'img')
   img.src=galleryImageUrl(item.id)
   img.alt=(item.section==='experiment'?'实验':'日常')+'作品'
   img.loading='lazy'
   img.decoding='async'
   const caption=make(doc,'span','v2-shell-workCaption',shortText(item.meta.prompt,46)||'无提示词元数据')
   card.append(img,caption)
   worksGrid.append(card)
  }
 }
 async function loadWorks(){
  if(typeof options.api!=='function')return
  const ticket=++requestSequence
  try{
   const [dailyResult,experimentResult]=await Promise.allSettled([
    api('gallery?section=daily&q=&offset=0&limit=6'),
    api('gallery?section=experiment&q=&offset=0&limit=4'),
   ])
   if(disposed||ticket!==requestSequence)return
   if(dailyResult.status==='rejected'&&experimentResult.status==='rejected')throw dailyResult.reason
   const readPage=result=>{
    if(result.status!=='fulfilled')return []
    try{return normalizeGalleryPage(result.value).items}catch{return []}
   }
   const daily=readPage(dailyResult)
   const experiment=readPage(experimentResult)
   works=[...daily,...experiment].sort((left,right)=>(right.createdAt??0)-(left.createdAt??0)).slice(0,8)
   renderWorks()
  }catch(error){
   if(disposed||ticket!==requestSequence)return
   works=[]
   renderWorks('作品库暂不可用：'+safeError(error))
  }
 }
 function updateViewer(){
  if(viewerIndex<0||!works[viewerIndex])return
  const item=works[viewerIndex]
  viewerImage.src=galleryImageUrl(item.id)
  viewerImage.alt=(item.section==='experiment'?'实验':'日常')+'作品大图'
  viewerCaption.textContent=`${viewerIndex+1} / ${works.length} · ${shortText(item.meta.prompt,56)||'收录作品'}`
  viewerPrev.disabled=viewerIndex<=0
  viewerNext.disabled=viewerIndex>=works.length-1
  const fullscreen=doc.fullscreenElement===viewer
  viewerFull.textContent=fullscreen?'退出全屏':'全屏'
  attr(viewerFull,'aria-pressed',String(fullscreen))
 }
 function openViewer(index){
  if(!works[index])return
  priorFocus=doc.activeElement||null
  viewerIndex=index
  viewer.hidden=false
  updateViewer()
  try{viewerClose.focus?.()}catch{}
 }
 function closeViewer(){
  if(viewer.hidden)return
  if(doc.fullscreenElement===viewer&&typeof doc.exitFullscreen==='function'){
   try{
    const pending=doc.exitFullscreen()
    if(pending&&typeof pending.catch==='function')pending.catch(()=>{})
   }catch{}
  }
  viewer.hidden=true
  viewerIndex=-1
  try{priorFocus?.focus?.()}catch{}
 }
 function stepViewer(delta){
  if(viewer.hidden)return
  const next=viewerIndex+delta
  if(next<0||next>=works.length)return
  viewerIndex=next
  updateViewer()
 }
 async function toggleViewerFullscreen(){
  if(typeof viewer.requestFullscreen!=='function'){
   setStatus('当前视图未提供原生全屏，可使用“完整界面”查看。')
   return
  }
  try{
   if(doc.fullscreenElement===viewer&&typeof doc.exitFullscreen==='function')await doc.exitFullscreen()
   else await viewer.requestFullscreen()
   updateViewer()
  }catch{setStatus('浏览器未允许全屏，可使用“完整界面”查看。',true)}
 }
 function onKeydown(event){
  if(!event||viewer.hidden)return
  if(event.key==='Escape'){event.preventDefault?.();closeViewer()}
  else if(event.key==='ArrowLeft'){event.preventDefault?.();stepViewer(-1)}
  else if(event.key==='ArrowRight'){event.preventDefault?.();stepViewer(1)}
  else if(event.key==='f'||event.key==='F'){event.preventDefault?.();void toggleViewerFullscreen()}
 }

 function renderMaterials(items){
  materialList.replaceChildren()
  if(!items.length){
   materialList.append(make(doc,'p','v2-shell-empty','没有匹配的本机素材。'))
   return
  }
  for(const item of items){
   const label=shortText(item.text,60)
   if(!label)continue
   const chip=button(doc,label,'v2-shell-material',()=>{
    mainPrompt(item.text)
    quickPrompt.value=cleanPrompt(doc.getElementById('prompt')?.value||item.text,MAX_PROMPT)
    setStatus('已加入提示词：'+shortText(item.text,40))
    switchTab('create')
    try{quickPrompt.focus?.()}catch{}
   })
   if(item.group)chip.title=shortText(item.group,80)
   materialList.append(chip)
  }
 }
 async function searchMaterials(){
  if(!materialSource){renderMaterials([]);return}
  const query=cleanText(searchInput.value,120)
  const source=materialSource
  const ticket=++materialSequence
  try{
   const result=await api('search?type='+encodeURIComponent(source)+'&q='+encodeURIComponent(query))
   if(disposed||ticket!==materialSequence||source!==materialSource)return
   const items=[]
   if(Array.isArray(result)){
    for(const entry of result.slice(0,40)){
     if(!isRecord(entry))continue
     const text=cleanText(entry.zh||entry.en,100)
     if(!text)continue
     items.push({text,group:cleanText(entry.group,80)})
    }
   }
   materialsLoaded=true
   renderMaterials(items)
  }catch(error){
   if(disposed||ticket!==materialSequence||source!==materialSource)return
   renderMaterials([])
   setStatus('素材暂不可用：'+safeError(error),true)
  }
 }
 function selectSource(source){
  materialSource=source
  for(const [key,node] of sourceButtons)node.classList?.toggle?.('on',key===source)
  materialsLoaded=false
  materialSequence++
  void searchMaterials()
 }
 function mountSources(catalog){
  const list=Array.isArray(catalog?.sources)?catalog.sources.filter(item=>typeof item==='string'&&item):[]
  sources.replaceChildren()
  sourceButtons.clear()
  for(const source of list){
   const tab=button(doc,SOURCE_LABELS[source]||'素材','v2-shell-source',()=>selectSource(source))
   sourceButtons.set(source,tab)
   sources.append(tab)
  }
  if(!list.length){
   materialList.replaceChildren(make(doc,'p','v2-shell-empty','未找到本机素材库。'))
   searchInput.disabled=true
   return
  }
  materialSource=list[0]
  sourceButtons.get(materialSource)?.classList?.add?.('on')
 }

 async function loadState(){
  try{
   const state=await api('state')
   if(disposed)return
   const summary=summarizeWork(state)
   pendingButton.textContent='待选 '+summary.pendingTasks
   pendingButton.title=`待选 ${summary.pendingTasks} 个任务 · ${summary.pendingImages} 张作品待确认`
   pendingButton.dataset.count=String(summary.pendingTasks)
   const project=cleanText(doc.getElementById('project')?.value||'studio',64)||'studio'
   projectBadge.textContent='项目 '+project
  }catch{
   if(disposed)return
   pendingButton.textContent='待选 —'
  }
 }
 async function loadCatalog(){
  let catalog=options.catalog
  if(!catalog&&typeof options.api==='function'){
   try{catalog=await api('catalog')}catch{catalog=null}
  }
  if(disposed)return
  mountSources(catalog)
  if(currentTab==='materials'&&!materialsLoaded)void searchMaterials()
 }
 async function refreshAll(){
  if(disposed)return
  refreshButton.disabled=true
  setStatus('正在刷新最近作品与待选状态…')
  try{
   await Promise.all([loadState(),loadWorks()])
   if(!disposed)setStatus('已刷新。')
  }finally{
   if(!disposed)refreshButton.disabled=false
  }
 }

 searchInput.oninput=()=>{
  clearTimeout(searchTimer)
  searchTimer=setTimeout(()=>{if(!disposed)void searchMaterials()},200)
 }
 searchTimer?.unref?.()
 doc.addEventListener?.('keydown',onKeydown)
 doc.addEventListener?.('fullscreenchange',updateViewer)
 switchTab('works')
 const initialPrompt=cleanPrompt(doc.getElementById('prompt')?.value||'',MAX_PROMPT)
 if(initialPrompt)quickPrompt.value=initialPrompt
 void loadCatalog()
 void loadState()
 void loadWorks()
 pollTimer=setInterval(()=>{if(!disposed&&!doc.hidden)void loadState()},15000)
 pollTimer?.unref?.()

 return {
  open(){if(!disposed)return refreshAll();return Promise.resolve(null)},
  close(){closeViewer()},
  state(){return {tab:currentTab,pending:Number(pendingButton.dataset.count||0),works:works.length}},
  destroy(){
   if(disposed)return
   disposed=true
   clearTimeout(searchTimer)
   clearInterval(pollTimer)
   doc.removeEventListener?.('keydown',onKeydown)
   doc.removeEventListener?.('fullscreenchange',updateViewer)
   try{root.remove?.()}catch{}
   try{body?.classList?.remove?.('v2-shell-embed')}catch{}
   try{doc.documentElement?.classList?.remove?.('v2-shell-embed')}catch{}
  },
 }
}
