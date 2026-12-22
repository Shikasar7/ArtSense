const FIELD_CONFIG=Object.freeze([
 {key:'composition',label:'构图',hint:'景别、布局、前景与背景关系'},
 {key:'lighting',label:'光影',hint:'光源方向、明暗层次、阴影'},
 {key:'style',label:'风格',hint:'写实、插画、摄影或材质风格'},
 {key:'color',label:'色彩',hint:'主色、冷暖、饱和度与配色'},
 {key:'subject',label:'主体',hint:'保持用户明确主体，避免被参考图替换'},
 {key:'camera',label:'镜头',hint:'视角、景深、焦距与镜头感'},
 {key:'atmosphere',label:'氛围',hint:'画面情绪与整体气氛'},
 {key:'notes',label:'补充',hint:'其他需要核对的可选特征'},
])
const USAGES=Object.freeze([
 {key:'composition',label:'构图'},
 {key:'lighting',label:'光影'},
 {key:'style',label:'风格'},
 {key:'color',label:'色彩'},
 {key:'subject',label:'主体'},
 {key:'camera',label:'镜头'},
 {key:'atmosphere',label:'氛围'},
])
const USAGE_LABEL=new Map(USAGES.map(item=>[item.key,item.label]))
const SOURCE_LABEL={reference:'参考图',gallery:'作品库',text:'文字素材'}
const $=id=>typeof document==='undefined'?null:document.getElementById(id)
function element(tag,cls,text){
 const node=document.createElement(tag)
 if(cls)node.className=cls
 if(text!==undefined&&text!==null)node.textContent=text
 return node
}
function makeButton(text,cls,action){
 const node=element('button',cls,text)
 node.type='button'
 if(action)node.dataset.v2material=action
 return node
}
function option(value,text){
 const node=element('option',null,text)
 node.value=value
 return node
}
function safeMessage(error){
 const raw=typeof error?.message==='string'?error.message:String(error||'')
 const clean=raw.replace(/\r?\n/g,' ').replace(/[A-Za-z]:\\[^\s]+/g,'[已隐藏]').replace(/\/(?:[^\s/]+\/)+[^\s]+/g,'[已隐藏]').trim()
 return (clean||'素材操作失败，请稍后重试').slice(0,240)
}
function dispatchInput(target){
 if(!target)return
 const event=typeof Event==='function'?new Event('input',{bubbles:true}):{type:'input',bubbles:true}
 if(typeof target.dispatchEvent==='function')target.dispatchEvent(event)
}
function ensureStyle(){
 if(typeof document==='undefined'||!document.head||typeof document.head.append!=='function')return
 if(typeof document.querySelector==='function'&&document.querySelector('link[href="v2-material.css"],link[href$="/v2-material.css"]'))return
 const link=document.createElement('link')
 link.rel='stylesheet'
 link.href='v2-material.css'
 document.head.append(link)
}

export function init({api,button,catalog={},submit=null,references=null}={}){
 if(typeof api!=='function')throw TypeError('素材面板缺少 API')
 const entry=button
 ensureStyle()
 const dialog=element('dialog','v2material-dialog')
 dialog.id='v2MaterialDialog'
 dialog.setAttribute('aria-labelledby','v2MaterialTitle')
 const shell=element('div','v2material-shell')
 dialog.append(shell)
 document.body.append(dialog)

 const head=element('header','v2material-head')
 const titleBox=element('div','v2material-title')
 const title=element('h2',null,'统一素材')
 title.id='v2MaterialTitle'
 const subtitle=element('p',null,'参考图、作品库与文字素材同入口。图片反推、文字融合与真实图像条件分开核对。')
 titleBox.append(title,subtitle)
 const headActions=element('div','v2material-head-actions')
 const localButton=makeButton('参考图与本机选图','v2material-button','references')
 const closeButton=makeButton('关闭 ×','v2material-button','close')
 headActions.append(localButton,closeButton)
 head.append(titleBox,headActions)

 const status=element('p','v2material-notice','')
 status.setAttribute('role','status')
 status.setAttribute('aria-live','polite')
 status.dataset.v2material='status'

 const filters=element('div','v2material-filters')
 const searchLabel=element('label','v2material-field v2material-search')
 searchLabel.append(element('span',null,'搜索素材'))
 const search=element('input')
 search.type='search'
 search.maxLength=120
 search.placeholder='名称、提示词、标签或颜色'
 search.dataset.v2material='search'
 searchLabel.append(search)
 const kindLabel=element('label','v2material-field')
 kindLabel.append(element('span',null,'类型'))
 const kind=element('select')
 kind.dataset.v2material='kind'
 kind.append(option('all','全部'),option('image','图片'),option('text','文字'))
 kindLabel.append(kind)
 const sourceLabel=element('label','v2material-field')
 sourceLabel.append(element('span',null,'来源'))
 const source=element('select')
 source.dataset.v2material='source'
 source.append(option('all','全部来源'),option('reference','参考图'),option('gallery','作品库'),option('text','文字素材'))
 sourceLabel.append(source)
 const refreshButton=makeButton('刷新素材','v2material-button','refresh')
 filters.append(searchLabel,kindLabel,sourceLabel,refreshButton)

 const summary=element('p','v2material-summary','')
 summary.dataset.v2material='summary'
 shell.append(head,status,filters,summary)

 const layout=element('div','v2material-layout')
 const browser=element('section','v2material-browser')
 const grid=element('div','v2material-grid')
 grid.dataset.v2material='grid'
 grid.setAttribute('aria-live','polite')
 const pager=element('nav','v2material-pager')
 pager.setAttribute('aria-label','素材分页')
 const prevButton=makeButton('上一页','v2material-button','prev')
 const pageInfo=element('span','v2material-page-info','0 项')
 pageInfo.dataset.v2material='pageInfo'
 const nextButton=makeButton('下一页','v2material-button','next')
 pager.append(prevButton,pageInfo,nextButton)
 browser.append(grid,pager)

 const side=element('div','v2material-side')

 const selectionBox=element('section','v2material-section')
 const selectionHead=element('div','v2material-section-head')
 selectionHead.append(element('h3',null,'已选素材'),element('small',null,'图片最多 4 张，文字最多 8 条'))
 const imageTray=element('div','v2material-image-tray')
 imageTray.dataset.v2material='imageTray'
 const textTray=element('div','v2material-chip-tray')
 textTray.dataset.v2material='textTray'
 const selectionActions=element('div','v2material-actions')
 const clearButton=makeButton('清空选择','v2material-button','clear')
 const chatButton=makeButton('发送到对话草稿 · 0/4','v2material-primary','chat')
 selectionActions.append(clearButton,chatButton)
 const selectionHint=element('p','v2material-hint','图片只带入现有参考图对话框，由你核对后再加入 DSH 对话草稿，不会自动外传。')
 selectionBox.append(selectionHead,imageTray,textTray,selectionActions,selectionHint)

 const capabilityBox=element('section','v2material-section')
 const capabilityHead=element('div','v2material-section-head')
 capabilityHead.append(element('h3',null,'工作流能力'),element('small',null,'按真实槽位区分文字融合与图像条件'))
 const capabilityStatus=element('p','v2material-capability','尚未检测当前工作流。')
 capabilityStatus.dataset.v2material='workflowStatus'
 const workflowList=element('details','v2material-workflows')
 workflowList.append(element('summary',null,'查看模板图像条件检查'))
 const workflowRows=element('div','v2material-workflow-rows')
 workflowRows.dataset.v2material='workflowList'
 workflowList.append(workflowRows)
 capabilityBox.append(capabilityHead,capabilityStatus,workflowList)

 const fusionBox=element('section','v2material-section')
 const fusionHead=element('div','v2material-section-head')
 fusionHead.append(element('h3',null,'参考反推与提示融合'),element('small',null,'AI 仅在明确确认后接收所选图片'))
 const analyzeButton=makeButton('反推所选参考','v2material-button','analyze')
 const analyzeHint=element('p','v2material-hint','只提取构图、光影、风格等受控字段。未连接视觉 AI 时，按本地标签生成可修改规则建议。')
 const analyzeRow=element('div','v2material-actions')
 analyzeRow.append(analyzeButton)
 const fieldGrid=element('div','v2material-fields')
 const fieldInputs={}
 for(const item of FIELD_CONFIG){
  const label=element('label','v2material-field v2material-field-wide')
  label.append(element('span',null,item.label))
  const input=element('textarea')
  input.rows=2
  input.maxLength=160
  input.placeholder=item.hint
  input.dataset.v2material='field-'+item.key
  fieldInputs[item.key]=input
  label.append(input)
  fieldGrid.append(label)
 }
 const requirementLabel=element('label','v2material-field v2material-field-wide')
 const requirementHead=element('span','v2material-inline-label','当前创作要求')
 const readPromptButton=makeButton('读取当前提示词','v2material-link','readPrompt')
 requirementHead.append(readPromptButton)
 requirementLabel.append(requirementHead)
 const requirementInput=element('textarea')
 requirementInput.rows=4
 requirementInput.maxLength=8000
 requirementInput.placeholder='输入你希望保留的明确画面需求；融合只追加参考特征，不改写原要求。'
 requirementInput.dataset.v2material='requirement'
 requirementLabel.append(requirementInput)
 const composeButton=makeButton('生成融合草稿','v2material-primary','compose')
 const composeInfo=element('p','v2material-compose-info','')
 composeInfo.dataset.v2material='composeInfo'
 const resultLabel=element('label','v2material-field v2material-field-wide')
 resultLabel.append(element('span',null,'可修改的融合结果'))
 const resultInput=element('textarea')
 resultInput.rows=5
 resultInput.maxLength=12000
 resultInput.placeholder='点击“生成融合草稿”后在此核对和修改。'
 resultInput.dataset.v2material='result'
 resultLabel.append(resultInput)
 const resultActions=element('div','v2material-actions')
 const applyButton=makeButton('写入创作提示词','v2material-button','apply')
 const generateButton=makeButton('采用文字融合并生成 1 张','v2material-primary','generate')
 resultActions.append(applyButton,generateButton)
 const fusionHint=element('p','v2material-hint','文字融合始终可用。只有当前工作流声明真实图像输入槽位时，界面才会标示图像条件；本面板不会向不支持图像的模板传假参数。')
 fusionBox.append(fusionHead,analyzeRow,analyzeHint,fieldGrid,requirementLabel,composeButton,composeInfo,resultLabel,resultActions,fusionHint)

 side.append(selectionBox,capabilityBox,fusionBox)
 layout.append(browser,side)
 shell.append(layout)

 const state={
  items:[],
  capabilities:[],
  aiReady:false,
  page:0,
  limit:24,
  total:0,
  version:0,
  busy:false,
  listed:false,
  selectedImages:new Map(),
  selectedTexts:new Map(),
  composed:'',
 }

 function keyOf(item){return item.source+':'+item.id}
 function currentWorkflowId(){
  const select=$('model')
  return typeof select?.value==='string'?select.value:''
 }
 function currentWorkflowCapability(){
  const id=currentWorkflowId()
  return state.capabilities.find(item=>item.id===id)||null
 }
 function catalogReady(id){
  const entries=Array.isArray(catalog?.entries)?catalog.entries:[]
  const entry=entries.find(item=>item&&item.id===id)
  return entry?.ready===true
 }
 function canGenerateNow(){
  const capability=currentWorkflowCapability()
  const id=currentWorkflowId()
  return typeof submit==='function'&&!!state.composed.trim()&&!!id&&!!capability&&!capability.supportsImage&&catalogReady(id)
 }
 function setStatus(message,isError=false){
  status.textContent=message||''
  status.classList.toggle('v2material-error',!!isError)
 }
 function setBusy(next){
  state.busy=next
  updateButtons()
 }
 function updateButtons(){
  const imageCount=state.selectedImages.size
  prevButton.disabled=state.busy||state.page<=0
  nextButton.disabled=state.busy||(state.page+1)*state.limit>=state.total
  refreshButton.disabled=state.busy
  analyzeButton.disabled=state.busy||!imageCount
  analyzeButton.textContent=state.busy?'处理中…':'反推所选参考'
  composeButton.disabled=state.busy
  clearButton.disabled=state.busy||(!imageCount&&!state.selectedTexts.size)
  chatButton.disabled=state.busy||!imageCount||!references||typeof references.open!=='function'
  chatButton.textContent='发送到对话草稿 · '+imageCount+'/4'
  applyButton.disabled=state.busy||!resultInput.value.trim()
  const canGenerate=canGenerateNow()
  generateButton.disabled=state.busy||!canGenerate
  const cap=currentWorkflowCapability()
  if(cap?.supportsImage)generateButton.title='当前工作流声明了真实图像输入；文字提示提交不能冒充图像条件提交。'
  else if(!canGenerate)generateButton.title='请先在创作页选择可用的纯文生图工作流，并生成非空融合结果。'
  else generateButton.title='将融合结果写入创作提示词并生成 1 张。'
 }

 function renderGrid(){
  grid.replaceChildren()
  if(!state.items.length){
   grid.append(element('p','v2material-empty',state.listed?'没有匹配的素材。可切换来源，或在创作页通过“参考图与本机选图”使用本机图片。':'正在加载素材…'))
   return
  }
  for(const item of state.items){
   const card=element('article','v2material-card')
   card.dataset.v2materialItem=item.id
   card.dataset.kind=item.kind
   const selected=item.kind==='image'?state.selectedImages.has(keyOf(item)):state.selectedTexts.has(item.id)
   card.classList.toggle('is-selected',selected)
   const preview=makeButton('', 'v2material-preview', 'toggle')
   preview.setAttribute('aria-pressed',String(selected))
   preview.dataset.itemKey=item.kind==='image'?keyOf(item):item.id
   preview.dataset.kind=item.kind
   preview.onclick=()=>toggleItem(item)
   if(item.kind==='image'){
    const img=element('img')
    img.loading='lazy'
    img.alt=''
    img.src=item.url
    preview.append(img)
   }else{
    preview.append(element('span','v2material-text-mark','文字'))
   }
   preview.append(element('span','v2material-card-title',item.title||'未命名素材'))
   card.append(preview)
   const meta=element('small','v2material-card-meta',SOURCE_LABEL[item.source]||'素材')
   if(item.group)meta.textContent+=' · '+item.group
   if(item.preview)meta.textContent+=' · 预览'
   card.append(meta)
   if(item.kind==='image'&&selected){
    const roleLabel=element('label','v2material-role')
    roleLabel.append(element('span',null,'用途'))
    const roleSelect=element('select')
    roleSelect.dataset.v2materialUsage=keyOf(item)
    for(const usage of USAGES)roleSelect.append(option(usage.key,usage.label))
    roleSelect.value=state.selectedImages.get(keyOf(item)).usage
    roleSelect.onchange=()=>{
     const current=state.selectedImages.get(keyOf(item))
     if(!current)return
     current.usage=roleSelect.value
     renderTray()
     updateButtons()
    }
    roleLabel.append(roleSelect)
    card.append(roleLabel)
   }
   grid.append(card)
  }
 }
 function toggleItem(item){
  if(state.busy)return
  const key=item.kind==='image'?keyOf(item):item.id
  if(item.kind==='image'){
   if(state.selectedImages.has(key)){
    state.selectedImages.delete(key)
   }else{
    if(state.selectedImages.size>=4){
     setStatus('最多选择 4 张图片，已保留前 4 张。',true)
     return
    }
    state.selectedImages.set(key,{...item,usage:'composition'})
   }
  }else{
   if(state.selectedTexts.has(item.id))state.selectedTexts.delete(item.id)
   else if(state.selectedTexts.size>=8){
    setStatus('最多选择 8 条文字素材。',true)
    return
   }else state.selectedTexts.set(item.id,item)
  }
  renderGrid()
  renderTray()
  updateButtons()
 }
 function renderPagination(){
  const pages=Math.max(1,Math.ceil(state.total/state.limit))
  pageInfo.textContent=state.total+' 项 · '+(state.page+1)+' / '+pages
  summary.textContent=state.listed
   ?'共 '+state.total+' 项素材；本页 '+state.items.length+' 项。图片 '+state.counts.images+' 项，文字 '+state.counts.text+' 项。'
   :'正在读取本机素材索引…'
  updateButtons()
 }
 function renderTray(){
  imageTray.replaceChildren()
  if(!state.selectedImages.size)imageTray.append(element('p','v2material-empty-small','尚未选择图片。'))
  for(const [key,item] of state.selectedImages){
   const row=element('div','v2material-tray-row')
   const img=element('img')
   img.src=item.url
   img.alt=''
   const name=element('span','v2material-tray-name',item.title||'素材')
   const roleSelect=element('select')
   roleSelect.dataset.v2materialTrayUsage=key
   roleSelect.setAttribute('aria-label',(item.title||'图片')+' 的用途')
   for(const usage of USAGES)roleSelect.append(option(usage.key,usage.label))
   roleSelect.value=item.usage
   roleSelect.onchange=()=>{
    item.usage=roleSelect.value
    renderGrid()
    updateButtons()
   }
   const remove=makeButton('移除','v2material-link','removeImage')
   remove.dataset.key=key
   remove.onclick=()=>{
    state.selectedImages.delete(key)
    renderGrid()
    renderTray()
    updateButtons()
   }
   row.append(img,name,roleSelect,remove)
   imageTray.append(row)
  }
  textTray.replaceChildren()
  for(const [id,item] of state.selectedTexts){
   const chip=makeButton((item.title||item.value)+' ×','v2material-chip','removeText')
   chip.title='移除文字素材'
   chip.onclick=()=>{
    state.selectedTexts.delete(id)
    renderGrid()
    renderTray()
    updateButtons()
   }
   textTray.append(chip)
  }
  updateButtons()
 }
 function renderCapabilities(){
  const id=currentWorkflowId()
  const cap=currentWorkflowCapability()
  capabilityStatus.classList.remove('v2material-warn','v2material-ok')
  if(!id){
   capabilityStatus.textContent='未检测到当前工作流：仍可做文字融合和参考发对话，不会提交图片参数。'
  }else if(!cap){
   capabilityStatus.textContent='当前工作流未出现在模板检查结果中：只提供文字融合草稿，不冒充图像条件提交。'
  }else if(cap.supportsImage){
   const slots=cap.imageSlots.map(slot=>slot.label||slot.name).join('、')
   capabilityStatus.textContent='真实图像条件工作流：'+cap.title+'（'+slots+'）。本面板只做文字融合，不会把图片写入不匹配的参数。'
   capabilityStatus.classList.add('v2material-warn')
  }else{
   capabilityStatus.textContent='文字融合可用：'+cap.title+' 未声明图像输入槽位，图片只作参考反推，不会传递假参数。'
   capabilityStatus.classList.add('v2material-ok')
  }
  workflowRows.replaceChildren()
  if(!state.capabilities.length){
   workflowRows.append(element('p','v2material-hint','未读取到模板能力声明。'))
  }else{
   for(const item of state.capabilities){
    const row=element('div','v2material-workflow-row')
    const name=element('span','v2material-workflow-name',item.title||item.id)
    const badge=element('span','v2material-badge '+(item.supportsImage?'is-condition':'is-text'),item.supportsImage?'真实图像条件':'仅文字融合')
    const detail=element('small',null,item.supportsImage
     ?'图像槽位：'+item.imageSlots.map(slot=>slot.label||slot.name).join('、')
     :'未声明图像输入槽位')
    row.append(name,badge,detail)
    workflowRows.append(row)
   }
  }
  updateButtons()
 }
 function applyAnalyzeFields(fields){
  for(const item of FIELD_CONFIG){
   const value=typeof fields?.[item.key]==='string'?fields[item.key]:''
   fieldInputs[item.key].value=value
  }
 }
 function collectFields(){
  const fields={}
  for(const item of FIELD_CONFIG)fields[item.key]=fieldInputs[item.key].value.trim()
  return fields
 }
 function readCurrentPrompt(){
  const prompt=$('prompt')
  if(!prompt){setStatus('未找到创作页提示词输入框。',true);return}
  requirementInput.value=typeof prompt.value==='string'?prompt.value:''
  setStatus('已读取当前创作提示词。')
 }
 function writePrompt(){
  const value=resultInput.value.trim()
  if(!value){setStatus('融合结果为空，无法写入。',true);return false}
  const prompt=$('prompt')
  if(!prompt){setStatus('未找到创作页提示词输入框。',true);return false}
  prompt.value=value
  dispatchInput(prompt)
  prompt.focus?.()
  return true
 }

 async function load(page=0){
  const token=++state.version
  setBusy(true)
  try{
   const result=await api('v2-material',{
    action:'list',
    kind:kind.value,
    source:source.value,
    q:search.value.trim(),
    page,
    limit:state.limit,
   })
   if(token!==state.version)return
   if(!result||!Array.isArray(result.items))throw Error('素材列表格式无效')
   state.items=result.items
   state.counts=result.counts||{images:0,references:0,gallery:0,text:0}
   state.page=Number.isSafeInteger(result.page)?result.page:page
   state.total=Number.isSafeInteger(result.total)&&result.total>=0?result.total:0
   state.capabilities=Array.isArray(result.capabilities?.workflows)?result.capabilities.workflows:[]
   state.aiReady=result.ai?.ready===true
   state.listed=true
   renderGrid()
   renderPagination()
   renderTray()
   renderCapabilities()
   if(Array.isArray(result.warnings)&&result.warnings.length)setStatus(result.warnings.join('；'),true)
   else if(token===state.version)setStatus(state.aiReady?'视觉 AI 已配置；反推前会再次明确确认。':'未连接原生视觉 AI；反推将使用本地规则并明确标记。')
  }catch(error){
   if(token!==state.version)return
   state.listed=true
   state.items=[]
   grid.replaceChildren(element('p','v2material-empty','素材列表暂不可用，请稍后重试。'))
   summary.textContent='素材列表暂不可用。'
   setStatus(safeMessage(error),true)
  }finally{
   if(token===state.version)setBusy(false)
  }
 }
 async function analyzeReference(){
  if(state.busy||!state.selectedImages.size)return
  const items=[...state.selectedImages.values()].map(item=>({source:item.source,id:item.id,usage:item.usage}))
  const body={action:'analyze',items}
  if(state.aiReady){
   const confirmFn=typeof window!=='undefined'&&typeof window.confirm==='function'?window.confirm.bind(window):null
   if(!confirmFn||!confirmFn('将把所选 '+items.length+' 张图片发送给已配置的视觉 AI，提取构图、光影、风格等受控特征。不会发送路径、历史记录或操作指令。确认继续？')){
    setStatus('已取消外发，未调用视觉 AI。')
    return
   }
   body.confirmed=true
  }
  setBusy(true)
  try{
   const result=await api('v2-material',body)
   if(result?.engine==='ai'&&result.usedAI===true){
    applyAnalyzeFields(result.fields)
    setStatus(result.notice||'视觉 AI 已完成受控提取，请核对字段。')
   }else{
    applyAnalyzeFields(result?.fields)
    setStatus(result?.notice||'未连接原生视觉 AI，已生成本地规则建议，请核对字段。')
   }
  }catch(error){
   setStatus(safeMessage(error),true)
  }finally{
   setBusy(false)
  }
 }
 async function compose(){
  if(state.busy)return
  const body={
   action:'compose',
   prompt:requirementInput.value,
   fields:collectFields(),
   snippets:[...state.selectedTexts.values()].map(item=>item.value),
  }
  const workflowId=currentWorkflowId()
  if(workflowId)body.workflow=workflowId
  setBusy(true)
  composeInfo.textContent='正在生成融合草稿…'
  try{
   const result=await api('v2-material',body)
   if(!result||typeof result.text!=='string')throw Error('融合结果格式无效')
   state.composed=result.text
   resultInput.value=result.text
   const parts=[]
   if(Array.isArray(result.added)&&result.added.length)parts.push('已追加 '+result.added.length+' 项参考补充')
   else parts.push('没有新增片段，原要求保持不变')
   if(Array.isArray(result.conflicts)&&result.conflicts.length)parts.push('已避让原提示词中的冲突项：'+result.conflicts.map(item=>item.term).join('、'))
   if(Array.isArray(result.warnings))parts.push(...result.warnings)
   if(result.workflow?.notice)parts.push(result.workflow.notice)
   composeInfo.textContent=parts.join('；')
   setStatus('融合草稿已生成，请核对后再写入或生成。')
  }catch(error){
   composeInfo.textContent=''
   setStatus(safeMessage(error),true)
  }finally{
   setBusy(false)
  }
 }
 function openReferences(items=[]){
  if(!references||typeof references.open!=='function'){
   setStatus('参考图对话框尚未就绪，请从创作页素材入口重试。',true)
   return
  }
  dialog.close()
  try{references.open(...items)}catch(error){setStatus(safeMessage(error),true)}
 }
 function sendSelectedToChat(){
  if(!state.selectedImages.size)return
  const items=[...state.selectedImages.entries()].map(([key,item])=>({
   id:'v2material:'+key,
   name:item.title||'素材',
   url:item.url,
   role:USAGE_LABEL.get(item.usage)||'构图',
   source:item.source,
  }))
  openReferences(items)
 }
 function applyOnly(){
  if(!writePrompt())return
  dialog.close()
  setStatus('已将融合结果写入创作提示词，可在创作页继续修改。')
 }
 async function applyAndGenerate(){
  if(!canGenerateNow())return
  if(!writePrompt())return
  dialog.close()
  try{
   await Promise.resolve(submit(1))
  }catch(error){
   if(!dialog.open)dialog.showModal()
   setStatus(safeMessage(error),true)
  }
 }

 search.addEventListener('keydown',event=>{
  if(event.key==='Enter'){event.preventDefault();void load(0)}
 })
 search.addEventListener('change',()=>void load(0))
 kind.onchange=()=>void load(0)
 source.onchange=()=>void load(0)
 refreshButton.onclick=()=>void load(state.page)
 prevButton.onclick=()=>{if(state.page>0)void load(state.page-1)}
 nextButton.onclick=()=>void load(state.page+1)
 localButton.onclick=()=>openReferences()
 closeButton.onclick=()=>dialog.close()
 clearButton.onclick=()=>{
  state.selectedImages.clear()
  state.selectedTexts.clear()
  renderGrid()
  renderTray()
  updateButtons()
 }
 chatButton.onclick=sendSelectedToChat
 analyzeButton.onclick=()=>void analyzeReference()
 composeButton.onclick=()=>void compose()
 readPromptButton.onclick=readCurrentPrompt
 applyButton.onclick=applyOnly
 generateButton.onclick=()=>void applyAndGenerate()
 resultInput.addEventListener('input',()=>{
  state.composed=resultInput.value
  updateButtons()
 })
 for(const item of FIELD_CONFIG){
  fieldInputs[item.key].addEventListener('input',()=>updateButtons())
 }
 dialog.addEventListener('close',()=>setBusy(false))

 function open(){
  if(!dialog.open)dialog.showModal()
  const prompt=$('prompt')
  requirementInput.value=typeof prompt?.value==='string'?prompt.value:''
  renderCapabilities()
  void load(state.page)
 }
 function destroy(){
  state.version+=1
  if(dialog.open)dialog.close()
  dialog.remove?.()
  if(entry){
   entry.removeEventListener?.('click',open)
   if(entry.onclick===open)entry.onclick=entry.__v2MaterialPrevious||null
  }
 }
 if(entry){
  entry.__v2MaterialPrevious=entry.onclick||null
  entry.setAttribute?.('aria-haspopup','dialog')
  entry.onclick=open
 }
 return {open,destroy}
}
