import {candidateOf,modelProfile} from './p2-models.js'

export const RESEARCH_STATUSES=Object.freeze({draft:'草稿',queued:'已入队',running:'运行中',paused:'已暂停',completed:'已完成',cancelled:'已取消',uncertain:'结果待核对',failed:'失败'})
export const STEP_STATUSES=Object.freeze({pending:'待处理',checking:'核验中',dispatching:'派发中',completed:'已完成',paused:'已暂停',cancelled:'已取消',uncertain:'结果待核对',failed:'失败'})
export const VISION_DIMENSIONS=Object.freeze(['texture','lighting','color','composition','face','style','clothing','fidelity'])
export const VISION_LABELS=Object.freeze({texture:'质地',lighting:'光影',color:'色彩',composition:'构图',face:'面部',style:'风格',clothing:'服饰',fidelity:'还原度'})
const ID=/^[0-9a-f]{64}$/
const WEIGHT=/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
const REQUEST_ID=/^[\x21-\x7e]{1,128}$/
const REASON_LABELS=Object.freeze({
 plan_only:'仅计划预览',in_flight:'已有样本正在处理',request_conflict:'唯一键已用于其他实验',not_found:'未找到实验记录',
 unauthorized:'未授权',outside_window:'不在允许的时间窗口',not_idle:'前台或本机不空闲',queue_busy:'前台或本机队列未清空',gpu_not_ready:'GPU 未就绪',disk_not_ready:'存储未就绪',version_mismatch:'工作流或模型版本不一致',
 inspection_unavailable:'可信监测不可用',inspection_failed:'可信监测失败',estimate_unavailable:'资源预估不可用',dispatch_unavailable:'派发入口不可用',
 budget_exceeded:'达到或超出预算上限，已停止',estimate_exceeded:'实际用量超过预留预估，已停止',pause_requested:'已按请求暂停后续推进',cancel_requested:'已按请求取消后续推进',completed:'全部样本已完成',
 dispatch_failed:'派发已确认失败',dispatch_timeout:'派发超时，结果待核对',dispatch_cancelled:'派发取消，结果待核对',dispatch_unknown:'派发结果未知，待核对',dispatch_invalid_result:'派发回执无效，结果待核对',
 })
const STATUS_KEYS=new Set(Object.keys(RESEARCH_STATUSES))
const ACTION_KEYS=new Set(['pause','resume','cancel'])
const MAX_IMAGE_ID=512

function controlFree(value){return !/[\x00-\x1f\x7f]/.test(value)}
function text(value,max=512){
 if(typeof value!=='string')return ''
 return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,'').slice(0,max)
}
function trimmed(value,max=512){return text(value,max).trim()}
function projectName(value){
 const clean=trimmed(value,97)
 if(!clean)throw Error('请填写项目标识')
 if(!controlFree(clean))throw Error('项目标识不能包含控制字符')
 if(clean.length>96)throw Error('项目标识最多 96 个字符')
 return clean
}
function fraction(token){
 if(typeof token==='number'){
  if(!Number.isFinite(token))throw Error('权重必须是有限数字')
  return token
 }
 const raw=typeof token==='string'?token.trim():''
 if(!raw||!WEIGHT.test(raw))throw Error('权重必须是明确数字，例如 0.6 或 -0.8')
 const number=Number(raw)
 if(!Number.isFinite(number))throw Error('权重必须是有限数字')
 return number
}

export function parseWeights(value){
 if(!Array.isArray(value)&&typeof value!=='string')throw Error('LoRA 权重列表需为 1 至 5 个')
 const tokens=Array.isArray(value)?Array.from(value):value.split(/[\s,，]+/).filter(Boolean)
 if(tokens.length<1||tokens.length>5)throw Error('LoRA 权重列表需为 1 至 5 个')
 if(tokens.some(token=>token===undefined||token===null||(typeof token==='string'&&!token.trim())))throw Error('权重必须是明确数字，例如 0.6 或 -0.8')
 return tokens.map(token=>{
  const number=fraction(token)
  if(number< -20||number>20)throw Error('权重必须在 -20 至 20 之间')
  if(number===0)throw Error('权重必须非零；基准对照由系统自动以 weight=0 加入')
  return number===0?0:number
 })
}

export function parseSeeds(value){
 if(Array.isArray(value)){if(value.length<1||value.length>5)throw Error('Seed 列表需为 1 至 5 个');return Array.from(value,seedToken)}
 if(typeof value!=='string')throw Error('Seed 列表需为 1 至 5 个')
 const tokens=value.split(/[\s,，]+/).filter(Boolean)
 if(tokens.length<1||tokens.length>5)throw Error('Seed 列表需为 1 至 5 个')
 return tokens.map(seedToken)
}
function seedToken(token){
 let number
 if(typeof token==='number')number=token
 else if(typeof token==='string'&&/^\d+$/.test(token))number=Number(token)
 else throw Error('Seed 必须是非负整数')
 if(!Number.isSafeInteger(number)||number<0)throw Error('Seed 必须是非负安全整数')
 return number
}

export function parseBudget(value){
 const raw=value&&typeof value==='object'&&!Array.isArray(value)?value:{}
 const result={}
 for(const [key,label] of [['maxImages','最多图片'],['maxSeconds','最多秒数'],['maxBytes','最多字节']]){
  const item=raw[key]
  let number
  if(typeof item==='number')number=item
  else if(typeof item==='string'&&/^\d+$/.test(item.trim()))number=Number(item.trim())
  else throw Error(label+'必须是正整数')
  if(!Number.isSafeInteger(number)||number<1)throw Error(label+'必须是正整数')
  result[key]=number
 }
 return result
}

export function buildResearchRequest(values={},action){
 if(typeof action!=='string')throw Error('只支持计划预览或显式入队')
 if(action!=='plan'&&action!=='enqueue')throw Error('只支持计划预览或显式入队')
 const project=projectName(values.project)
 const hypothesis=trimmed(values.hypothesis,4001)
 if(!hypothesis)throw Error('请填写研究假设')
 if(hypothesis.length>4000)throw Error('研究假设最多 4000 个字符')
 const workflow=trimmed(values.workflow,257)
 if(!workflow||!controlFree(workflow))throw Error('请选择可用工作流')
 if(workflow.length>256)throw Error('工作流标识过长')
 const hash=trimmed(values.hash,129)
 if(!hash||!controlFree(hash))throw Error('所选工作流缺少模板哈希，请重新选择')
 if(hash.length>128)throw Error('模板哈希过长')
 const prompt=trimmed(values.prompt,20001)
 if(!prompt)throw Error('请填写实验提示词')
 if(prompt.length>20000)throw Error('提示词最多 20000 个字符')
 const baseId=trimmed(values.baseId,129),loraId=trimmed(values.loraId,129)
 if(!ID.test(baseId))throw Error('请明确选择可用底模的 64 位小写 SHA-256 ID')
 if(!ID.test(loraId))throw Error('请明确选择可用对照 LoRA 的 64 位小写 SHA-256 ID')
 if(baseId===loraId)throw Error('底模与对照 LoRA 不能使用同一个模型 ID')
 const weights=parseWeights(values.weights)
 const seeds=parseSeeds(values.seeds)
 const budget=parseBudget(values.budget)
 const request={action,project}
 if(action==='enqueue'){
  const requestId=typeof values.requestId==='string'?values.requestId:''
  if(!requestId)throw Error('缺少入队唯一键，请点“换新键”后重试')
  if(!REQUEST_ID.test(requestId)||/[\\/]/.test(requestId))throw Error('入队唯一键需为不含空白或斜杠的 1 至 128 位可见字符，请点“换新键”')
  request.requestId=requestId
 }
 return {...request,hypothesis,workflow,hash,prompt,baseId,loraId,weights,seeds,budget}
}

export function newRequestKey(){
 const random=globalThis.crypto?.randomUUID?.()
 if(random)return 'research-'+random
 return 'research-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2)+Math.random().toString(36).slice(2)
}

export function safeResearchError(value){
 let message=String(value?.message??value??'')
 message=message.replace(/[\x00-\x1f\x7f]+/g,' ').trim()
 if(!message)return '请求未完成，请稍后重试'
 message=message
  .replace(/(?:[a-zA-Z]:[\\/]|\\\\|\/)[^\s"'<>|，。；;：:]*/g,'［路径已隐藏］')
  .replace(/\b(?:[^\s\\/]+[\\/])+(?:[^\s\\/]+)?\.(?:safetensors|ckpt|pt|pth|bin)\b/gi,'［模型路径已隐藏］')
 return message.length>280?message.slice(0,279)+'…':message
}

function imageIdentifier(value){
 if(typeof value!=='string')return ''
 const clean=value.trim()
 return clean&&clean.length<=MAX_IMAGE_ID&&!/[\x00-\x1f\x7f]/.test(clean)?clean:''
}
export function sampleImageUrl(imageId){
 const clean=imageIdentifier(imageId)
 return clean?'image?id='+encodeURIComponent(clean):''
}

export function describeAssessment(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return {evaluated:false,status:'missing',source:'',scores:[],observations:[]}
 const status=['evaluated','unavailable','skipped'].includes(value.status)?value.status:'unknown'
 if(status!=='evaluated')return {evaluated:false,status,source:'',scores:[],observations:[]}
 const scores=[]
 const raw=value.scores&&typeof value.scores==='object'&&!Array.isArray(value.scores)?value.scores:{}
 const keys=[...VISION_DIMENSIONS.filter(key=>Object.hasOwn(raw,key)),...Object.keys(raw).filter(key=>!VISION_LABELS[key]&&/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(key))]
 for(const key of keys){
  const score=raw[key]
  if(typeof score==='number'&&Number.isFinite(score)&&score>=0&&score<=1)scores.push({key,label:VISION_LABELS[key]||key,percent:Math.round(score*100)})
 }
 const observations=Array.isArray(value.observations)?value.observations.filter(item=>typeof item==='string'&&item.trim()).map(item=>text(item,600).trim()).filter(Boolean):[]
 const source=text(value.source,24)
 const isOfficial=value.source==='local'&&Array.isArray(value.observations)&&value.observations.length<=256&&value.observations.every(item=>typeof item==='string'&&item.length<=4000)
 const observationsAllowed=isOfficial
 return {evaluated:observationsAllowed&&scores.length>0,status:observationsAllowed?status:'untrusted',source:source==='local'?'local':'',scores:observationsAllowed?scores:[],observations:observationsAllowed?observations:[]}
}
export function reasonLabel(code){
 const clean=trimmed(code,300)
 if(!clean)return ''
 return REASON_LABELS[clean]||clean
}

export function selectableModels(payload){
 if(!payload||typeof payload!=='object'||Array.isArray(payload)||!Array.isArray(payload.models))throw Error('模型档案返回格式无效')
 const models=[]
 for(const item of payload.models){
  try{
   if(!item||typeof item!=='object'||!ID.test(item.id)||(item.sha256!==undefined&&item.sha256!==item.id))continue
   const profile=modelProfile(item,models.length)
   if(candidateOf(profile))models.push(profile)
  }catch{}
 }
 return models
}

function numberOrNull(value,positive=false){
 if(typeof value!=='number'||!Number.isFinite(value))return null
 if(positive?value<=0:value<0)return null
 return value
}
function normalizeBudget(raw){
 const value=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{}
 return {maxImages:numberOrNull(value.maxImages,true),maxSeconds:numberOrNull(value.maxSeconds,true),maxBytes:numberOrNull(value.maxBytes,true)}
}
function normalizeUsed(raw){
 const value=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{}
 return {images:numberOrNull(value.images),seconds:numberOrNull(value.seconds),bytes:numberOrNull(value.bytes)}
}
function normalizeStep(raw,position){
 const item=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{}
 const index=Number.isInteger(item.index)&&item.index>=0?item.index:position
 const seed=Number.isSafeInteger(item.seed)&&item.seed>=0?item.seed:null
 const weight=typeof item.weight==='number'&&Number.isFinite(item.weight)?item.weight:null
  return {index,seed,weight,status:STEP_STATUSES[item.status]?item.status:'unknown',reason:trimmed(item.reason,300),imageId:imageIdentifier(item.imageId),jobId:trimmed(item.jobId,256),assessment:describeAssessment(item.assessment)}
}
export function normalizeExperiment(raw){
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('服务返回的实验记录格式不完整')
 const id=trimmed(raw.id,257)
 if(!id||!controlFree(id)||id.length>256)throw Error('服务未返回有效的实验编号')
 const project=trimmed(raw.project,97)
 if(!project||project.length>96)throw Error('服务未返回有效的项目标识')
 if(!raw.budget||typeof raw.budget!=='object'||Array.isArray(raw.budget))throw Error('实验回执缺少预算')
 for(const key of ['maxImages','maxSeconds','maxBytes'])if(numberOrNull(raw.budget[key],true)===null)throw Error('实验回执的预算字段无效')
 if(!raw.used||typeof raw.used!=='object'||Array.isArray(raw.used))throw Error('实验回执缺少已用额度')
 for(const key of ['images','seconds','bytes'])if(numberOrNull(raw.used[key])===null)throw Error('实验回执的已用额度无效')
 if(!Array.isArray(raw.steps)||raw.steps.some(item=>!item||typeof item!=='object'||Array.isArray(item)))throw Error('实验回执缺少步骤轨迹')
 if(typeof raw.total!=='number'||!Number.isInteger(raw.total)||raw.total<0||raw.total!==raw.steps.length)throw Error('实验回执的样本总数不一致')
 const steps=raw.steps.map(normalizeStep)
 steps.sort((left,right)=>left.index-right.index)
 return {
  id,project,
  hypothesis:text(raw.hypothesis,4000),
  status:STATUS_KEYS.has(raw.status)?raw.status:'unknown',
  reason:trimmed(raw.reason,1000),
  workflow:trimmed(raw.workflow,256),hash:trimmed(raw.hash,128),prompt:text(raw.prompt,20000),
  baseId:trimmed(raw.baseId,64),loraId:trimmed(raw.loraId,64),
  budget:normalizeBudget(raw.budget),used:normalizeUsed(raw.used),steps,
  total:numberOrNull(raw.total),completed:numberOrNull(raw.completed),
 }
}
export function normalizeSummary(raw){
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('队列摘要格式不完整')
 const id=trimmed(raw.id,257),project=trimmed(raw.project,97)
 if(!id||!controlFree(id)||id.length>256||!project||project.length>96)throw Error('队列摘要缺少有效编号或项目')
 return {
  id,project,hypothesis:text(raw.hypothesis,4000),
  status:STATUS_KEYS.has(raw.status)?raw.status:'unknown',reason:trimmed(raw.reason,300),
  workflow:trimmed(raw.workflow,256),hash:trimmed(raw.hash,128),budget:normalizeBudget(raw.budget),
  used:normalizeUsed(raw.used),total:numberOrNull(raw.total),completed:numberOrNull(raw.completed),
 }
}

function formatPlain(value,unit=''){
 if(value===null)return '未提供'
 const rounded=Number.isInteger(value)?String(value):String(Math.round(value*100)/100)
 return rounded+unit
}
function formatBytes(value){
 if(value===null)return '未提供'
 if(value<1024)return value+' B'
 const units=['KiB','MiB','GiB','TiB']
 let scaled=value,index=-1
 do{scaled/=1024;index+=1}while(scaled>=1024&&index<units.length-1)
 return String(Math.round(scaled*100)/100)+' '+units[index]
}
function formatQuota(used,limit,kind){
 if(kind==='bytes')return formatBytes(used)+' / '+formatBytes(limit)
 return formatPlain(used)+' / '+formatPlain(limit)+(kind==='seconds'?' 秒':kind==='images'?' 张':'')
}
function fallbackReason(status){
 return {
  draft:'仅草稿，尚未入队。',
  queued:'已入队，等待可信宿主逐样本核验与推进。',
  running:'正在处理当前样本，页面不会自行推进。',
  paused:'已暂停；恢复不会授予资源或授权。',
  completed:'实验流程已结束，结论请以样图、机器评价或人工判断为准。',
  cancelled:'实验已取消，已有轨迹与样图仍保留。',
  uncertain:'结果尚未确认，不会自动重发。',
  failed:'实验失败，原因以服务端记录为准。',
  unknown:'状态未确认，请刷新队列与详情核对。',
 }[status]||'状态未确认，请刷新核对。'
}

export function initResearch(api,{catalog={entries:[]},getManual=()=>null}={}){
 if(typeof api!=='function')throw Error('研究工作台缺少请求接口')
 if(typeof document==='undefined')throw Error('研究工作台只能在浏览器中初始化')
 const doc=document,byId=id=>doc.getElementById(id)
 const required=['openResearch','researchLab','researchClose','researchForm','researchFields','researchUseManual','researchModelsRefresh','researchModelSummary','researchProject','researchHypothesis','researchWorkflow','researchHash','researchPrompt','researchBase','researchLora','researchWeights','researchSeeds','researchMaxImages','researchMaxSeconds','researchMaxBytes','researchRequestId','researchPlan','researchEnqueue','researchNewKey','researchClear','researchFormStatus','researchPreview','researchRefresh','researchList','researchDetail','researchNotice']
 const nodes=Object.fromEntries(required.map(id=>[id,byId(id)]))
 const missing=required.filter(id=>!nodes[id])
 if(missing.length)throw Error('研究工作台界面不完整：'+missing.join('、'))

 const el=(tag,cls='',content='')=>{
  const item=doc.createElement(tag)
  if(cls)item.className=cls
  if(content!=='')item.textContent=String(content)
  return item
 }
 const button=(label,handler,cls='')=>{
  const item=el('button',cls,label)
  item.type='button';item.onclick=handler
  return item
 }
 const badge=status=>{const item=el('span','rlStatus',RESEARCH_STATUSES[status]||'状态未确认');item.dataset.status=status;return item}
 const clear=node=>{if(typeof node.replaceChildren==='function')node.replaceChildren();else while(node.firstChild)node.removeChild(node.firstChild)}
 let models=[],modelsReady=false,modelsLoading=false,modelsFailed=false,modelsToken=0
 let refreshToken=0
 let busy=null,preview=null,detail=null,listItems=[],listProject='',listLoaded=false,listError=''
 let pendingModels=null,draftInitialized=false,destroyed=false
 const selectedModel=(kind,id)=>models.find(model=>model.kind===kind&&model.id===id)||null
 const currentProject=()=>trimmed(nodes.researchProject.value,97)

 function setNotice(message='',tone='info'){
  nodes.researchNotice.textContent=message
  nodes.researchNotice.dataset.tone=tone
 }
 function setFormMessage(message=''){
  nodes.researchFormStatus.textContent=message
  nodes.researchFormStatus.hidden=!message
 }
 function syncControls(){
  const locked=Boolean(busy)||destroyed
  nodes.researchFields.disabled=locked
  nodes.researchPlan.disabled=locked||modelsLoading||!modelsReady
  nodes.researchEnqueue.disabled=locked||modelsLoading||!modelsReady
  nodes.researchUseManual.disabled=locked||modelsLoading
  nodes.researchModelsRefresh.disabled=locked||modelsLoading
  nodes.researchModelsRefresh.textContent=modelsReady?'刷新档案':'重试读取'
  nodes.researchRefresh.disabled=locked
  nodes.researchNewKey.disabled=locked
  nodes.researchClear.disabled=locked
 }
 function renderModelSummary(){
  const bases=models.filter(model=>model.kind==='base').length,loras=models.filter(model=>model.kind==='lora').length
  let message
  if(modelsLoading)message='正在读取本地模型档案，不扫描目录、不启动服务…'
  else if(!modelsReady)message='模型档案暂不可用。可点“重试读取”；本面板不会扫描目录或启动服务。'
  else if(!bases||!loras)message='当前档案可用底模 '+bases+' 个、可用 LoRA '+loras+' 个。'+(bases&&loras?'':'请先在“模型档案库”手动扫描并确认可用，再重试读取。')
  else message='已读取本地档案：'+models.length+' 个可绑定候选，其中可用底模 '+bases+' 个、LoRA '+loras+' 个。仅列出可用且版本已确认的候选。'
  nodes.researchModelSummary.textContent=message
  nodes.researchModelSummary.title=modelsFailed?'最近一次读取未成功，已保留可用选择（如有）':message
 }
 function fillSelect(node,placeholder,items){
  const previous=node.value||''
  const options=[el('option','',placeholder)]
  options[0].value=''
  for(const item of items){const option=el('option','',item.label);option.value=item.value;options.push(option)}
  node.replaceChildren(...options)
  node.value=items.some(item=>item.value===previous)?previous:''
 }
 function applyPendingModels(reportInvalid=false){
  if(!pendingModels||!modelsReady)return
  const {baseId='',loraId=''} = pendingModels
  pendingModels=null
  const base=selectedModel('base',baseId),lora=selectedModel('lora',loraId)
  nodes.researchBase.value=base?base.id:''
  nodes.researchLora.value=lora?lora.id:''
  if(reportInvalid&&((baseId&&!base)||(loraId&&!lora)))setNotice('当前锁定的模型不在可用档案中，研究草稿未带入该选择；请明确选择可用 ID。','info')
 }
 function populateModels(){
  fillSelect(nodes.researchBase,'请选择可用底模的 64 位 ID',models.filter(model=>model.kind==='base').map(model=>({value:model.id,label:model.name+' · '+model.familyLabel+' · ID '+model.id})))
  fillSelect(nodes.researchLora,'请选择可用 LoRA 的 64 位 ID',models.filter(model=>model.kind==='lora').map(model=>({value:model.id,label:model.name+' · '+model.familyLabel+' · ID '+model.id})))
  applyPendingModels(true)
 }
 async function loadModels(manual=false){
  if(modelsLoading||destroyed)return
  modelsLoading=true;modelsFailed=false;const token=++modelsToken
  renderModelSummary();syncControls()
  try{
   const result=await api('models')
   if(destroyed||token!==modelsToken)return
   models=selectableModels(result);modelsReady=true;modelsFailed=false
   populateModels()
   if(manual)setNotice('已刷新模型档案，仅保留仍可用且未改变的选择。','ok')
  }catch(error){
   if(destroyed||token!==modelsToken)return
   modelsFailed=true
   const safe=safeResearchError(error)
   if(manual||!modelsReady)setNotice('模型档案暂不可用：'+safe+'。手动创作与其他研究操作不受影响。','error')
  }finally{
   if(!destroyed&&token===modelsToken){modelsLoading=false;renderModelSummary();syncControls()}
  }
 }
 function refreshHash(){
  const match=(catalog.entries||[]).find(entry=>entry.id===nodes.researchWorkflow.value)
  nodes.researchHash.value=match?.hash||''
 }
 function fillWorkflows(){
  const ready=(catalog.entries||[]).filter(entry=>entry?.ready)
  const previous=nodes.researchWorkflow.value||''
  const options=[el('option','','请选择可用工作流')]
  options[0].value=''
  for(const entry of ready){const option=el('option','',entry.id);option.value=entry.id;options.push(option)}
  nodes.researchWorkflow.replaceChildren(...options)
  nodes.researchWorkflow.value=ready.some(entry=>entry.id===previous)?previous:''
  refreshHash()
 }
 function applyManual(first=false){
  let manual
  try{manual=typeof getManual==='function'?getManual():null}catch{manual=null}
  if(!manual||typeof manual!=='object')manual={}
  nodes.researchProject.value=trimmed(manual.project,96)
  nodes.researchPrompt.value=text(manual.prompt,20000)
  const workflow=(catalog.entries||[]).find(entry=>entry.ready&&entry.id===manual.workflow)
  nodes.researchWorkflow.value=workflow?workflow.id:''
  nodes.researchHash.value=workflow?.hash||''
  pendingModels={baseId:typeof manual.baseId==='string'?manual.baseId:'',loraId:typeof manual.loraId==='string'?manual.loraId:''}
  if(modelsReady)applyPendingModels(true)
  preview=null;renderPreview();setFormMessage('')
  listItems=[];listProject='';listLoaded=false;listError=''
  if(!first)setNotice('已读取当前项目、工作流、提示词与可用模型锁定，只更新研究草稿；权重、Seed 和预算未改动。','info')
 }
 function draftInput(event){
  if(busy)return
  if(!nodes.researchFormStatus.hidden)setFormMessage('')
  if(preview){preview=null;renderPreview()}
  if(event?.target===nodes.researchProject&&currentProject()!==listProject){
   refreshToken+=1
   listItems=[];listProject='';listLoaded=false;listError='';renderList()
  }
 }
 function collect(action){
  const request=buildResearchRequest({
   project:nodes.researchProject.value,hypothesis:nodes.researchHypothesis.value,workflow:nodes.researchWorkflow.value,hash:nodes.researchHash.value,prompt:nodes.researchPrompt.value,
   baseId:nodes.researchBase.value,loraId:nodes.researchLora.value,weights:nodes.researchWeights.value,seeds:nodes.researchSeeds.value,
   budget:{maxImages:nodes.researchMaxImages.value,maxSeconds:nodes.researchMaxSeconds.value,maxBytes:nodes.researchMaxBytes.value},requestId:nodes.researchRequestId.value,
  },action)
  const base=selectedModel('base',request.baseId),lora=selectedModel('lora',request.loraId)
  if(!base)throw Error('所选底模已不在当前可用模型档案中，请重新选择')
  if(!lora)throw Error('所选 LoRA 已不在当前可用模型档案中，请重新选择')
  if(base.family!==lora.family)throw Error('底模与对照 LoRA 的架构不一致，请重新选择')
  return request
 }
 function keyValue(container,label,value,{code=false,textual=false}={}){
  const row=el('div','rlKV'),key=el('span','rlKey',label),val=el(textual?'p':'code',textual?'rlValue':'rlCode',value)
  row.append(key,val);container.append(row);return row
 }
 function appendBudget(container,experiment){
  const grid=el('div','rlMeters')
  for(const [key,label] of [['images','已用图片'],['seconds','已用时间'],['bytes','已用存储']]){
   const budgetKey=key==='images'?'maxImages':key==='seconds'?'maxSeconds':'maxBytes'
   const meter=el('div','rlMeter')
   meter.append(el('small','',label),el('strong','',formatQuota(experiment.used[key],experiment.budget[budgetKey],key)))
   meter.title=(key==='bytes'?'精确值（字节） '+formatPlain(experiment.used[key])+' / '+formatPlain(experiment.budget[budgetKey]):label+'用量 / 预算')
   grid.append(meter)
  }
  container.append(grid)
 }
 function renderPreview(){
  if(!preview){nodes.researchPreview.hidden=true;nodes.researchPreview.replaceChildren();return}
  const exp=preview,box=nodes.researchPreview;const children=[]
  const head=el('div','rlCardHead');head.append(el('h3','','计划预览 · 未写入、未入队'),badge(exp.status));children.push(head)
  children.push(el('p','rlHint','这只是只读预估，不会启动实验。确认条件后仍需点击“显式入队”。'))
  children.push(el('h4','rlHypothesis',exp.hypothesis||'未提供假设'))
  const facts=el('div','rlFacts')
  keyValue(facts,'工作流',exp.workflow||'未提供');keyValue(facts,'模板哈希',exp.hash||'未提供');keyValue(facts,'提示词',exp.prompt||'未提供',{textual:true})
  keyValue(facts,'底模 ID',exp.baseId||'未提供');keyValue(facts,'LoRA ID',exp.loraId||'未提供')
  children.push(facts)
  const weights=[...new Set(exp.steps.filter(step=>step.weight!==null).map(step=>step.weight))],seeds=[...new Set(exp.steps.filter(step=>step.seed!==null).map(step=>step.seed))]
  const conditions=el('p','rlConditions','对照条件：基准 weight=0，其余权重 '+(weights.filter(weight=>weight!==0).join('、')||'未提供')+'；Seed '+(seeds.join('、')||'未提供')+'。共 '+formatPlain(exp.total)+' 个样本。')
  children.push(conditions)
  const budget=el('div','rlPreviewBudget');budget.append(el('strong','','预算上界'),el('span','','图片 '+formatPlain(exp.budget.maxImages)+' 张 · 时间 '+formatPlain(exp.budget.maxSeconds)+' 秒 · 存储 '+formatBytes(exp.budget.maxBytes)))
  children.push(budget)
  box.replaceChildren(...children);box.hidden=false
 }
 function renderAssessment(box,assessment){
  const info=assessment
  if(!info.evaluated){
   const line=el('div','rlAssessment pending');line.append(el('span','rlAssessBadge','待人工评价'))
   const why=info.status==='unavailable'?'机器视觉当前不可用':info.status==='skipped'?'本次未进行机器评价':info.status==='evaluated'?'机器回执缺少可核验的评分':info.status==='unknown'?'机器评价状态未确认':'没有机器评价记录'
   line.append(el('p','rlAssessNote',why+'，请查看原图后人工判断，不会生成虚假评分。'))
   box.append(line);return
  }
  const block=el('div','rlAssessment evaluated'),head=el('div','rlAssessHead')
  head.append(el('span','rlAssessBadge','机器评价 · 独立参考'))
  if(info.source)head.append(el('small','','来源 '+(info.source==='local'?'本机':info.source==='cloud'?'云端':info.source==='none'?'未评估':'已记录')))
  block.append(head)
  const list=el('ul','rlScores')
  for(const score of info.scores){const item=el('li','');item.append(el('span','',score.label),el('strong','',score.percent+'%'));list.append(item)}
  block.append(list)
  if(info.observations.length){const notes=el('ul','rlObservations');for(const note of info.observations)notes.append(el('li','',note));block.append(notes)}
  block.append(el('small','rlAssessFoot','仅为本地机器评价记录，不替代人工结论，也不会自动保存个人反馈。'))
  box.append(block)
 }
 function openOriginal(imageId){
  const source=sampleImageUrl(imageId)
  if(!source)return false
  const large=byId('large'),viewer=byId('viewer')
  if(!large||!viewer)return false
  large.src=source;large.alt='实验样图原图'
  if(typeof viewer.showModal==='function'){if(!viewer.open)viewer.showModal()}
  else viewer.open=true
  return true
 }
 function sampleCard(step){
  const figure=el('figure','rlSample'),head=el('div','rlSampleHead')
  const seed=step.seed===null?'Seed 未提供':String(step.seed)
  const weight=step.weight===null?'权重未提供':step.weight===0?'基准 · weight 0':'权重 '+formatPlain(step.weight)
  head.append(el('strong','',seed),el('span',step.weight===0?'rlWeight baseline':'rlWeight',weight))
  figure.append(head)
  const url=sampleImageUrl(step.imageId),sourceNote=step.weight===0?'同 Seed 基准，关闭目标 LoRA':'其他条件不变，仅切换对照权重'
  let media=null
  if(url){
   media=el('button','rlMedia');media.type='button';media.title='打开原图'
   const img=el('img');img.src=url;img.alt=seed+' · '+weight+' 样图';img.loading='lazy'
   media.append(img)
   media.onclick=()=>{if(!media.disabled)openOriginal(step.imageId)}
   img.onerror=()=>{img.hidden=true;media.disabled=true;media.title='原图暂不可用';media.replaceChildren(el('span','rlUnavailableText','原图暂不可用'))}
   figure.append(media)
  }else figure.append(el('div','rlMedia rlPlaceholder','尚无样图'))
  const meta=el('div','rlSampleMeta'),statusRow=el('div','rlSampleStatus')
  const stepBadge=el('span','rlStatus rlStepBadge',STEP_STATUSES[step.status]||'状态未确认');stepBadge.dataset.status=step.status
  statusRow.append(stepBadge,el('span','rlStepIndex','步骤 '+(step.index+1)))
  meta.append(statusRow,el('small','',sourceNote))
  if(step.reason)meta.append(el('small','rlStepReason','本步说明：'+reasonLabel(step.reason)))
  if(step.imageId)meta.append(el('small','rlImageRef','样图编号：'+step.imageId))
  if(step.jobId)meta.append(el('small','rlJobRef','派发回执：'+step.jobId))
  if(url){
   const view=button('查看原图 ↗',()=>{if(!media.disabled)openOriginal(step.imageId)},'rlOpenImage')
   view.disabled=Boolean(media?.disabled)
   meta.append(view)
  }
  figure.append(meta)
  renderAssessment(figure,step.assessment)
  return figure
 }
 function renderSteps(container,experiment){
  if(!experiment.steps.length){container.append(el('p','rlEmpty','尚无样本步骤或步骤记录未提供。'));return}
  const groups=new Map()
  for(const step of experiment.steps){const key=step.seed===null?'unprovided':String(step.seed);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(step)}
  for(const [key,items] of groups){
   const group=el('section','rlSeedGroup')
   group.append(el('h4','rlSeedTitle',key==='unprovided'?'Seed 未提供':'Seed '+key))
   const samples=el('div','rlSamples')
   for(const step of items)samples.append(sampleCard(step))
   group.append(samples);container.append(group)
  }
 }
 function renderDetail(){
  const box=nodes.researchDetail
  if(busy==='detail'){box.replaceChildren(el('p','rlLoading','正在读取实验详情，不会派发样本…'));box.hidden=false;return}
  if(!detail){box.hidden=true;box.replaceChildren();return}
  const exp=detail,children=[]
  const head=el('div','rlCardHead'),title=el('div','rlDetailTitle');title.append(el('h3','','实验详情'),el('code','rlCode',exp.id))
  head.append(title,badge(exp.status));children.push(head)
  const listed=listItems.find(item=>item.id===exp.id&&item.project===exp.project)
  if(listed&&listed.status!==exp.status)children.push(el('p','rlCallout','队列状态已更新为“'+(RESEARCH_STATUSES[listed.status]||'状态未确认')+'”。请点选该记录读取最新详情；已有轨迹仍保留。'))
  children.push(el('h4','rlHypothesis',exp.hypothesis||'未提供研究假设'))
  children.push(el('p','rlStateReason','状态说明：'+(reasonLabel(exp.reason)||fallbackReason(exp.status))))
  if(exp.status==='paused'||exp.status==='uncertain')children.push(el('p','rlCallout',exp.status==='paused'?'恢复仅解除暂停，不授予资源或授权。授权失效、资源不足时，下一步仍会拒绝并暂停。':'结果未确认，系统不会自动重发。请核对原任务和样图，避免重复提交。'))
  const actions=el('div','rlActions')
  if(exp.status==='queued'||exp.status==='running'){
   const pause=button('暂停后续推进',()=>requestAction('pause'));pause.disabled=Boolean(busy);actions.append(pause)
  }
  if(exp.status==='paused'){
   const resume=button('恢复允许推进',()=>requestAction('resume'));resume.disabled=Boolean(busy);resume.title='不附带头授权数据；是否继续仅由可信宿主决定';actions.append(resume)
  }
  if(['queued','running','paused','uncertain'].includes(exp.status)){
   const cancel=button('取消此实验',()=>requestAction('cancel'),'rlDanger');cancel.disabled=Boolean(busy);actions.append(cancel)
  }
  if(actions.children.length){children.push(actions);if(exp.status==='running'||exp.status==='queued')children.push(el('small','rlHint','页面没有推进或自动执行按钮。暂停、取消或恢复都只提交队列操作请求。'))}
  const facts=el('div','rlFacts')
  keyValue(facts,'项目',exp.project);keyValue(facts,'工作流',exp.workflow||'未提供');keyValue(facts,'模板哈希',exp.hash||'未提供');keyValue(facts,'提示词',exp.prompt||'未提供',{textual:true})
  keyValue(facts,'底模 ID',exp.baseId||'未提供');keyValue(facts,'对照 LoRA ID',exp.loraId||'未提供')
  const weights=[...new Set(exp.steps.filter(step=>step.weight!==null).map(step=>step.weight))].sort((a,b)=>a===0?-1:b===0?1:a-b)
  keyValue(facts,'权重（基准为 0）',weights.length?weights.join('、'):'未提供');keyValue(facts,'计划样本总数',formatPlain(exp.total))
  children.push(facts)
  children.push(el('h4','rlSectionTitle','预算与实际结算'))
  const meter=el('div');appendBudget(meter,exp);children.push(meter)
  children.push(el('small','rlHint','时间与存储由可信后端按预估预留、实际结算；前端不提供硬限时保证，也不会推进样本。'))
  children.push(el('h4','rlSectionTitle','样图对照 · 按 Seed / 权重'))
  children.push(el('small','rlHint','每个 Seed 保留基准对照。点击样图或“查看原图”打开本机原图；缺少机器视觉时只标待人工评价，不生成评分。'))
  const steps=el('div','rlGroups');renderSteps(steps,exp);children.push(steps)
  box.replaceChildren(...children);box.hidden=false
 }
 function itemCard(item){
  const active=detail&&detail.id===item.id&&detail.project===item.project
  const card=button('',()=>loadDetail(item),'rlItem')
  card.dataset.id=item.id
  if(active)card.setAttribute('aria-current','true')
  card.disabled=Boolean(busy)
  const top=el('div','rlItemTop');top.append(badge(item.status),el('strong','rlItemTitle',item.hypothesis||'未提供研究假设'))
  card.append(top,el('small','rlItemId','实验 '+item.id))
  card.append(el('small','rlItemMeta','已用图片 '+formatPlain(item.used.images)+' / 预算 '+formatPlain(item.budget.maxImages)+' 张 · 完成 '+formatPlain(item.completed??null)+' / 总步数 '+formatPlain(item.total)))
  if(item.reason)card.append(el('small','rlItemReason','原因：'+reasonLabel(item.reason)))
  return card
 }
 function renderList(){
  const box=nodes.researchList;box.replaceChildren()
  const current=currentProject()
  if(listError)box.append(el('p','rlError','刷新失败：'+listError))
  if(busy==='list')box.append(el('p','rlLoading','正在刷新队列，仅读取，不会启动实验…'))
  if(listLoaded&&listProject&&current&&current!==listProject)box.append(el('p','rlEmpty','当前项目已变更，请点击“刷新当前项目”读取队列。'))
  else if(listLoaded&&listProject===current&&!listItems.length&&busy!=='list')box.append(el('p','rlEmpty',listError?'上次结果为空。':'当前项目还没有实验记录。可填写草稿后查看计划预览或显式入队。'))
  if(listLoaded&&listProject===current)for(const item of listItems)box.append(itemCard(item))
  if(!listLoaded&&!listError&&busy!=='list')box.append(el('p','rlEmpty','尚未读取当前项目队列。点击“刷新当前项目”只读取已有实验；或在左侧创建新的研究草稿。'))
 }
 function mergeList(exp,show=false){
  if(!show&&(!listLoaded||listProject!==exp.project))return
  if(!listLoaded||listProject!==exp.project){listItems=[];listProject=exp.project;listLoaded=true}
  listError=''
  const at=listItems.findIndex(item=>item.id===exp.id)
  if(at>=0)listItems[at]=exp;else listItems=[exp,...listItems]
 }
 async function submit(action){
  if(busy||modelsLoading||!modelsReady||destroyed)return
  setFormMessage('')
  let payload
  try{payload=collect(action)}catch(error){setFormMessage(safeResearchError(error));return}
  busy=action
  syncControls();renderList();renderDetail()
  setNotice(action==='plan'?'正在请求只读计划预览，不写入、不入队、不运行…':'正在提交入队请求。仅入队，不启动；请勿重复点击…','info')
  try{
   const result=await api('research',payload)
   if(destroyed)return
   let experiment
   try{experiment=normalizeExperiment(result)}catch{
    if(action==='plan')setFormMessage('计划预览回执格式不完整，未更新预览；队列未受影响。')
    else setFormMessage('入队回执未确认，可能已受理。请保持当前唯一键并先刷新队列核对，勿更换键重复提交。')
    setNotice(action==='plan'?'计划预览失败：回执格式不完整。':'入队结果未确认，可能已受理。请保持唯一键并刷新核对。','warn')
    return
   }
   if(action==='plan'){
    preview=experiment;renderPreview()
    setNotice('计划预览已返回，仅预估、未写入、未入队、未运行。','ok')
   }else{
    detail=experiment;mergeList(experiment,true);preview=null;renderPreview()
    nodes.researchRequestId.value=newRequestKey()
    setNotice('已显式入队，状态：'+(RESEARCH_STATUSES[experiment.status]||'状态未确认')+'。只入队未启动；已换新唯一键供下一次提交。','ok')
   }
  }catch(error){
   if(destroyed)return
   const safe=safeResearchError(error)
   if(action==='plan'){setFormMessage('计划预览失败：'+safe+'。未入队，队列未受影响。');setNotice('计划预览失败：'+safe,'error')}
   else{const warning='入队未获确认，可能已受理。请先刷新队列核对；重试沿用同一唯一键，勿更换键。';setFormMessage(warning+' 服务提示：'+safe);setNotice(warning+' 服务提示：'+safe,'warn')}
  }finally{
   if(!destroyed&&busy===action){busy=null;syncControls();renderList();renderDetail()}
  }
 }
 async function loadDetail(item){
  if(busy||destroyed)return
  if(!item?.id||!item?.project)return
  busy='detail'
  syncControls();renderList();renderDetail()
  setNotice('正在读取实验详情与轨迹，不会派发或重试任何样本…','info')
  try{
   const result=await api('research',{action:'detail',project:item.project,id:item.id})
   if(destroyed)return
   const experiment=normalizeExperiment(result)
   if(experiment.id!==item.id||experiment.project!==item.project)throw Error('实验详情与所选记录不一致')
   if(listLoaded&&listProject===experiment.project)mergeList(normalizeSummary({...experiment,completed:experiment.steps.filter(step=>step.status==='completed').length}))
   detail=experiment;setNotice('已读取实验详情。','ok')
  }catch(error){
   if(destroyed)return
   const safe=safeResearchError(error)
   setNotice('读取实验详情失败：'+safe+'。保留当前详情，未执行任何操作。','error')
  }finally{
   if(!destroyed&&busy==='detail'){busy=null;syncControls();renderList();renderDetail()}
  }
 }
 async function requestAction(action){
  if(!ACTION_KEYS.has(action)||busy||destroyed||!detail)return
  const target=detail,project=trimmed(target.project,96),id=trimmed(target.id,256)
  if(!project||!id)return
  busy=action
  syncControls();renderList();renderDetail()
  setNotice(action==='pause'?'正在请求暂停；暂停只阻止后续推进，已生成轨迹仍保留…':action==='resume'?'正在请求恢复。恢复不授予资源权限；授权或资源不满足时不会继续…':'正在请求取消；已有轨迹仍保留…','info')
  try{
   const result=await api('research',{action,project,id})
   if(destroyed)return
   let experiment
   try{experiment=normalizeExperiment(result)}
   catch{setNotice('操作回执格式不完整，结果未确认。请刷新详情核对，页面不会自动重试。','warn');return}
   if(experiment.id!==id||experiment.project!==project){setNotice('操作回执与当前实验不一致，结果未确认。请刷新详情核对。','warn');return}
   detail=experiment;mergeList(experiment)
   const status=RESEARCH_STATUSES[experiment.status]||'状态未确认'
   setNotice((action==='pause'?'暂停请求回执：':action==='resume'?'恢复请求回执：':'取消请求回执：')+status+(experiment.reason?' · '+reasonLabel(experiment.reason):'')+(action==='resume'?'。恢复不授予资源权限，是否继续由可信宿主核验。':'')+(action==='cancel'?'。已有轨迹仍保留。':''),'ok')
  }catch(error){
   if(destroyed)return
   setNotice((action==='pause'?'暂停':action==='resume'?'恢复':'取消')+'结果未确认：'+safeResearchError(error)+'。请刷新详情核对；页面不会自动重试。','warn')
  }finally{
   if(!destroyed&&busy===action){busy=null;syncControls();renderList();renderDetail()}
  }
 }
 async function refresh(){
  if(busy||destroyed)return
  let project
  try{project=projectName(nodes.researchProject.value)}catch(error){setNotice(safeResearchError(error)+'。请填写项目后再刷新队列。','error');return}
  busy='list';const token=++refreshToken
  syncControls();renderList();renderDetail()
  setNotice('正在刷新当前项目实验队列，仅读取…','info')
  try{
   const result=await api('research',{action:'list',project})
   if(destroyed||token!==refreshToken)return
   if(!result||typeof result!=='object'||Array.isArray(result)||!Array.isArray(result.items))throw Error('队列返回格式无效')
   if(project!==projectName(nodes.researchProject.value))return
   const items=[]
   for(const raw of result.items){try{const item=normalizeSummary(raw);if(item.project===project)items.push(item)}catch{}}
   listItems=items;listProject=project;listLoaded=true;listError=''
   let detailStale=false
   if(detail&&detail.project===project){
    const listed=items.find(item=>item.id===detail.id)
    if(!listed)detail=null
    else{
     try{
      const latest=normalizeExperiment(await api('research',{action:'detail',project,id:detail.id}))
      if(destroyed||token!==refreshToken)return
      if(detail&&latest.id===detail.id&&latest.project===project)detail=latest
     }catch{if(!destroyed&&token===refreshToken)detailStale=true}
    }
   }
   if(!detailStale)setNotice('已刷新当前项目队列：'+items.length+' 条实验记录。本操作只读取列表'+(detail?'并按需核对当前详情':'')+'，不会启动或推进实验。','ok')
   else setNotice('已刷新当前项目队列：'+items.length+' 条实验记录。当前详情未能更新，可稍后重试或点选该记录；不会启动或推进实验。','warn')
  }catch(error){
   if(destroyed||token!==refreshToken)return
   listError=safeResearchError(error)
   if(!listLoaded||listProject!==project){listProject=project;listLoaded=false;listItems=[]}
   setNotice('刷新队列失败：'+listError+'。保留已有详情，不会自动重试或启动实验。','error')
  }finally{
   if(!destroyed&&busy==='list'){busy=null;syncControls();renderList();renderDetail()}
  }
 }
 function clearDraft(){
  if(busy)return
  for(const node of [nodes.researchHypothesis,nodes.researchPrompt,nodes.researchWeights,nodes.researchSeeds,nodes.researchMaxImages,nodes.researchMaxSeconds,nodes.researchMaxBytes])node.value=''
  nodes.researchBase.value='';nodes.researchLora.value='';nodes.researchProject.value='';nodes.researchWorkflow.value='';nodes.researchHash.value=''
  nodes.researchRequestId.value=newRequestKey()
  preview=null;renderPreview();setFormMessage('')
  listItems=[];listProject='';listLoaded=false;listError='';renderList()
  setNotice('已清空研究草稿并生成新唯一键。队列中的已有实验不受影响。','info')
 }
 function open(){
  if(destroyed)return
  const wasOpen=nodes.researchLab.open
  if(!wasOpen){
   if(typeof nodes.researchLab.showModal==='function')nodes.researchLab.showModal()
   else nodes.researchLab.open=true
  }
  if(!draftInitialized){draftInitialized=true;applyManual(true)}
  if(!modelsReady&&!modelsLoading)void loadModels(false)
  if(!wasOpen&&!busy&&currentProject())void refresh()
 }
 function close(){
  if(typeof nodes.researchLab.close==='function')nodes.researchLab.close()
  else nodes.researchLab.open=false
 }
 function cleanup(){
  destroyed=true;modelsToken+=1;refreshToken+=1
  for(const node of Object.values(nodes))if(node)node.onclick=null
   nodes.researchWorkflow.onchange=null
  nodes.researchForm.removeEventListener?.('submit',preventSubmit)
  cleanupInputs()
 }
 function preventSubmit(event){event?.preventDefault?.()}
 const watched=[nodes.researchProject,nodes.researchHypothesis,nodes.researchWorkflow,nodes.researchPrompt,nodes.researchBase,nodes.researchLora,nodes.researchWeights,nodes.researchSeeds,nodes.researchMaxImages,nodes.researchMaxSeconds,nodes.researchMaxBytes]
  let cleanupInputs=()=>{}
 nodes.openResearch.onclick=()=>open()
 nodes.researchClose.onclick=()=>close()
 nodes.researchPlan.onclick=()=>{void submit('plan')}
 nodes.researchEnqueue.onclick=()=>{void submit('enqueue')}
 nodes.researchRefresh.onclick=()=>{void refresh()}
 nodes.researchModelsRefresh.onclick=()=>{void loadModels(true)}
 nodes.researchNewKey.onclick=()=>{if(!busy)nodes.researchRequestId.value=newRequestKey()}
 nodes.researchClear.onclick=clearDraft
 nodes.researchUseManual.onclick=()=>{if(!busy&&!modelsLoading){applyManual(false);if(!modelsReady&&!modelsFailed)void loadModels(false)}}
 nodes.researchWorkflow.onchange=()=>{refreshHash();draftInput({target:nodes.researchWorkflow})}
  const nativeListeners=watched.filter(node=>typeof node.addEventListener==='function')
  for(const node of nativeListeners)if(node!==nodes.researchWorkflow){node.addEventListener('input',draftInput);if(node.tagName==='SELECT')node.addEventListener('change',draftInput)}
  cleanupInputs=()=>{for(const node of nativeListeners){node.removeEventListener('input',draftInput);node.removeEventListener('change',draftInput)}}
 nodes.researchForm.addEventListener('submit',preventSubmit)
 nodes.researchRequestId.value=newRequestKey()
 fillWorkflows();syncControls();renderModelSummary();renderList();renderDetail()
 return {
  open,close,refresh,
  busy:()=>busy,
  preview:()=>preview,
  detail:()=>detail,
  models:()=>models.slice(),
  destroy:cleanup,
 }
}
