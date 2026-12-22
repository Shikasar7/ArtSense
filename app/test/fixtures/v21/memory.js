const VERDICT_LABELS=Object.freeze({adopted:'采用',kept:'保留',rejected:'拒绝'})
const SCOPE_LABELS=Object.freeze({project:'项目（默认）',category:'同类别',task:'本任务',global:'全局'})
const VERDICTS=Object.keys(VERDICT_LABELS)
const SCOPES=Object.keys(SCOPE_LABELS)
const DECISION_SOURCE_LABELS=Object.freeze({
 explicit:'用户明确要求',
 'local-experience':'本项目经验',
 'shared-technical':'跨项目匿名统计',
 'exact-author':'精确作者资料',
 default:'通用默认',
 none:'无可用来源',
})
const DECISION_ASPECT_LABELS=Object.freeze({
 workflow:'工作流',
 selection:'模型选择',
 strength:'LoRA 权重',
 triggers:'触发词',
})
const DECISION_SOURCES=new Set(Object.keys(DECISION_SOURCE_LABELS))
const DECISION_ASPECTS=new Set(Object.keys(DECISION_ASPECT_LABELS))
const DECISION_HASH=/^[0-9a-f]{64}$/
const GALLERY_GUIDE_VERDICT_LABELS=Object.freeze({
 adopted:'采用参考',
 kept:'保留弱参考',
 rejected:'避让',
 pending:'待评忽略',
})
const GALLERY_GUIDE_VERDICTS=new Set(Object.keys(GALLERY_GUIDE_VERDICT_LABELS))
const GALLERY_MATCH_LIMIT=5
const GALLERY_LABEL_LIMIT=8
const GALLERY_HINT_LIMIT=6
const GALLERY_ADDED_LIMIT=3
export const DIMENSIONS=Object.freeze(['texture','lighting','color','composition','face','style','clothing','fidelity'])
export const DIMENSION_LABELS=Object.freeze({texture:'质地',lighting:'光影',color:'色彩',composition:'构图',face:'面部',style:'风格',clothing:'服饰',fidelity:'还原度'})
export const CATEGORY_LIMIT=48
export const NOTE_LIMIT=800
let requestSequence=0

export function normalizeProject(value){
 const project=value==null?'':String(value).trim()
 return project||'studio'
}

/** An empty or absent category means unclassified and is omitted from the wire payload. */
export function normalizeCategory(value){
 if(value==null)return ''
 if(typeof value!=='string')throw Error('类别必须为文本')
 const text=value.trim().normalize('NFC')
 if(text.length>CATEGORY_LIMIT)throw Error('类别最多 '+CATEGORY_LIMIT+' 字')
 if(text.includes('\0'))throw Error('类别包含无效字符')
 return text
}

/** Keep only explicit likes/dislikes. Unrated, unknown keys and zero never reach the request. */
export function normalizeDimensions(value){
 if(value==null)return {}
 if(typeof value!=='object'||Array.isArray(value))throw Error('维度评价格式无效')
 const unknown=Object.keys(value).filter(key=>!DIMENSIONS.includes(key))
 if(unknown.length)throw Error('不支持的维度评价：'+String(unknown[0]).slice(0,32))
 const result={}
 for(const key of DIMENSIONS){
  if(!Object.prototype.hasOwnProperty.call(value,key)||value[key]==null||value[key]==='')continue
  const score=value[key]
  if(score!==1&&score!==-1)throw Error('维度评价必须为喜欢、不喜欢或未评价')
  result[key]=score
 }
 return result
}

export function taskProject(job){
 return normalizeProject(job?.project)
}

export function nextRequestId(){
 const crypto=globalThis.crypto
 if(crypto&&typeof crypto.randomUUID==='function')return crypto.randomUUID()
 requestSequence+=1
 return ['studio',Date.now().toString(36),requestSequence.toString(36),Math.random().toString(36).slice(2,10)].join('-')
}

export function submissionIdentity(project){
 return {project:normalizeProject(project),requestId:nextRequestId()}
}

export function buildPayload({model,loras,project,prompt,negative,count,seed,modelSelection,category,width,height,steps}){
 if(!model?.ready)throw Error('未找到可用的文生图模板')
 const payload={...submissionIdentity(project),loras,id:model.id,hash:model.hash,prompt,negative:model.negative?negative:'',count,seed}
 if(modelSelection!==undefined&&modelSelection!==null)payload.modelSelection=modelSelection
 for(const [key,value] of [['width',width],['height',height],['steps',steps]]){
  if(value!==undefined)payload[key]=value
 }
 const cleanCategory=normalizeCategory(category)
 if(cleanCategory)payload.category=cleanCategory
 return payload
}

export function planRequest(prompt,project,workflow,modelSelection,category,render){
 const request={prompt:String(prompt??''),project:normalizeProject(project),workflow:String(workflow??'')}
 if(modelSelection!==undefined&&modelSelection!==null)request.modelSelection=modelSelection
 const cleanCategory=normalizeCategory(category)
 if(cleanCategory)request.category=cleanCategory
 if(render&&typeof render==='object'&&!Array.isArray(render)){
  for(const key of ['width','height','steps']){
   if(render[key]!==undefined)request[key]=render[key]
  }
 }
 return request
}

export function reviewRead(imageId,project){
 if(!imageId)throw Error('缺少作品标识')
 return {imageId,verdict:'read',project:normalizeProject(project)}
}

export function reviewUndo(imageId,project){
 if(!imageId)throw Error('缺少作品标识')
 return {imageId,verdict:'undo',project:normalizeProject(project)}
}

export function reviewSave(imageId,{verdict,note='',scope='project',project,category,dimensions}={}){
 if(!imageId)throw Error('缺少作品标识')
 if(!VERDICTS.includes(verdict))throw Error('请选择采用、保留或拒绝')
 if(!SCOPES.includes(scope))throw Error('请选择有效的反馈范围')
 const cleaned=String(note??'').trim()
 if(cleaned.length>NOTE_LIMIT)throw Error('文字原因最多 '+NOTE_LIMIT+' 字')
 const body={imageId,verdict,note:cleaned,scope,project:normalizeProject(project)}
 const cleanCategory=normalizeCategory(category)
 if(scope==='category'){
  if(!cleanCategory)throw Error('选择同类别反馈前，请先填写明确的类别')
  body.category=cleanCategory
 }else if(cleanCategory)body.category=cleanCategory
 const cleanDimensions=normalizeDimensions(dimensions)
 if(Object.keys(cleanDimensions).length)body.dimensions=cleanDimensions
 return body
}

export function normalizeFeedback(result){
 if(!result||typeof result!=='object')return null
 const raw=Object.prototype.hasOwnProperty.call(result,'feedback')?result.feedback:VERDICTS.includes(result.verdict)?result:null
 if(!raw||typeof raw!=='object'||!VERDICTS.includes(raw.verdict))return null
 const feedback={verdict:raw.verdict,note:raw.note==null?'':String(raw.note),scope:SCOPES.includes(raw.scope)?raw.scope:'project',project:normalizeProject(raw.project)}
 try{
  const category=normalizeCategory(raw.category)
  if(category)feedback.category=category
 }catch{}
 let dimensions={}
 try{dimensions=normalizeDimensions(raw.dimensions)}catch{}
 if(Object.keys(dimensions).length)feedback.dimensions=dimensions
 return feedback
}

function safeText(value){return String(value??'').replace(/\s+/g,' ').trim()}

function node(doc,tag,cls,text){
 const item=doc.createElement(tag)
 if(cls)item.className=cls
 if(text!=null)item.textContent=text
 return item
}

function guideList(value){
 return Array.isArray(value)?value.filter(item=>typeof item==='string'&&item.trim()).map(item=>item.trim()):[]
}

const LEARNING_HISTORY_LIMIT=12
const LEARNING_AVOID_LIMIT=24

function finiteNumber(value){
 return typeof value==='number'&&Number.isFinite(value)
}

function displayNumber(value){
 const normalized=Object.is(value,-0)?0:value
 const rounded=Math.round((normalized+Number.EPSILON)*1e6)/1e6
 return String(Object.is(rounded,-0)?0:rounded)
}

function clippedText(value,limit){
 return safeText(value).slice(0,limit)
}

function shortToken(value){
 const clean=safeText(value)
 return clean.length>12?clean.slice(0,12)+'…':clean
}

function traceText(value,limit){
 return String(value??'').replace(/[\u0000-\u001f\u007f-\u009f]+/g,' ').replace(/\s+/g,' ').trim().slice(0,limit)
}

function traceList(value,limit){
 if(!Array.isArray(value))return []
 const result=[]
 for(const item of value){
  if(result.length>=limit)break
  if(typeof item!=='string')continue
  const text=traceText(item,80)
  if(!text||result.includes(text))continue
  result.push(text)
 }
 return result
}

function galleryTextList(value,limit,itemLimit){
 if(!Array.isArray(value))return []
 const result=[]
 for(const item of value){
  if(result.length>=limit)break
  if(typeof item!=='string')continue
  const text=traceText(item,itemLimit)
  if(!text||result.includes(text))continue
  result.push(text)
 }
 return result
}

function gallerySampler(value){
 const text=traceText(value,80)
 if(!text||/[\\/]/.test(text)||/^[a-z][a-z0-9+.-]*:/i.test(text))return ''
 return text
}

function normalizeGallerySelection(value){
 if(value==null)return {selection:null,invalid:false}
 if(!value||typeof value!=='object'||Array.isArray(value))return {selection:null,invalid:true}
 if(typeof value.baseId!=='string'||!DECISION_HASH.test(value.baseId)||!Array.isArray(value.loras)||value.loras.length>8)return {selection:null,invalid:true}
 const loras=[]
 for(const item of value.loras){
  if(!item||typeof item!=='object'||Array.isArray(item))return {selection:null,invalid:true}
  if(typeof item.id!=='string'||!DECISION_HASH.test(item.id)||!finiteNumber(item.strength))return {selection:null,invalid:true}
  loras.push({id:item.id,strength:displayNumber(item.strength)})
 }
 return {selection:{baseId:value.baseId,loras},invalid:false}
}

function normalizeGalleryGuide(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return null
 const matches=[]
 if(Array.isArray(value.matches)){
  for(const item of value.matches){
   if(matches.length>=GALLERY_MATCH_LIMIT)break
   if(!item||typeof item!=='object'||Array.isArray(item))continue
   if(typeof item.id!=='string'||!DECISION_HASH.test(item.id))continue
   if(typeof item.verdict!=='string'||!GALLERY_GUIDE_VERDICTS.has(item.verdict))continue
   const score=finiteNumber(item.score)?Math.min(1,Math.max(0,item.score)):null
   const selection=normalizeGallerySelection(item.selection)
   matches.push({
    id:item.id,
    verdict:item.verdict,
    score,
    labels:galleryTextList(item.labels,GALLERY_LABEL_LIMIT,60),
    hints:galleryTextList(item.hints,GALLERY_HINT_LIMIT,80),
    selection:selection.selection,
    selectionInvalid:selection.invalid,
    steps:finiteNumber(item.steps)?displayNumber(item.steps):null,
    cfg:finiteNumber(item.cfg)?displayNumber(item.cfg):null,
    sampler:gallerySampler(item.sampler),
   })
  }
 }
 if(!matches.length)return null
 return {
  matches,
  applied:value.applied===true,
  avoided:value.avoided===true,
  added:galleryTextList(value.added,GALLERY_ADDED_LIMIT,160),
  reason:traceText(value.reason,1200),
 }
}

function normalizeDecisionValue(aspect,value){
 if(aspect==='workflow')return typeof value==='string'?traceText(value,120)||null:null
 if(aspect==='selection'){
  if(!value||typeof value!=='object'||Array.isArray(value))return null
  if(typeof value.baseId!=='string'||!DECISION_HASH.test(value.baseId)||!Array.isArray(value.loras)||value.loras.length>8)return null
  const loras=[]
  for(const item of value.loras){
   if(!item||typeof item!=='object'||Array.isArray(item))return null
   if(typeof item.id!=='string'||!DECISION_HASH.test(item.id)||!finiteNumber(item.strength))return null
   loras.push({id:item.id,strength:displayNumber(item.strength)})
  }
  return {baseId:value.baseId,loras}
 }
 if(aspect==='strength')return finiteNumber(value)?displayNumber(value):null
 if(aspect==='triggers'){
  if(!value||typeof value!=='object'||Array.isArray(value))return null
  return {added:traceList(value.added,3),present:traceList(value.present,6)}
 }
 return null
}

function normalizeDecisionTrace(value){
 if(!value||typeof value!=='object'||Array.isArray(value)||value.version!==1)return null
 const hardConstraints={}
 const sourceHard=value.hardConstraints
 if(sourceHard&&typeof sourceHard==='object'&&!Array.isArray(sourceHard)){
  for(const key of ['familyExact','availableOnly','protectedAccelerators','userLocked','ignoreMemory','manualSelection']){
   if(typeof sourceHard[key]==='boolean')hardConstraints[key]=sourceHard[key]
  }
 }
 const decisions=[],seen=new Set()
 if(Array.isArray(value.decisions)){
  for(const item of value.decisions){
   if(decisions.length>=4)break
   if(!item||typeof item!=='object'||Array.isArray(item))continue
   if(!DECISION_ASPECTS.has(item.aspect)||!DECISION_SOURCES.has(item.source)||typeof item.applied!=='boolean'||seen.has(item.aspect))continue
   const reason=traceText(item.reason,600)
   if(!reason)continue
   seen.add(item.aspect)
   decisions.push({
    aspect:item.aspect,
    source:item.source,
    applied:item.applied,
    reason,
    value:normalizeDecisionValue(item.aspect,item.value),
   })
  }
 }
 return decisions.length||Object.keys(hardConstraints).length?{hardConstraints,decisions}:null
}

function normalizeEffectivePrompt(value,original){
 if(typeof value!=='string'||typeof original!=='string'||value.length>16000)return ''
 if(!value.startsWith(original)||value.length<=original.length)return ''
 if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value))return ''
 return value
}

function normalizeLearning(value){
 if(!value||typeof value!=='object'||Array.isArray(value)||!finiteNumber(value.strength))return null
 const avoid=[],seenAvoid=new Set()
 if(Array.isArray(value.avoid)){
  for(const item of value.avoid){
   if(avoid.length>=LEARNING_AVOID_LIMIT)break
   if(!finiteNumber(item))continue
   const text=displayNumber(item)
   if(seenAvoid.has(text))continue
   seenAvoid.add(text)
   avoid.push(text)
  }
 }
 let historyTotal=0
 const history=[]
 if(Array.isArray(value.history)){
  for(const row of value.history){
   if(!row||typeof row!=='object'||Array.isArray(row))continue
   if(!finiteNumber(row.strength)||!finiteNumber(row.score)||typeof row.hardPass!=='boolean')continue
   historyTotal++
   if(history.length<LEARNING_HISTORY_LIMIT)history.push({
    strength:displayNumber(row.strength),
    score:displayNumber(row.score),
    hardPass:row.hardPass,
   })
  }
 }
 const samples=finiteNumber(value.samples)&&value.samples>=0?displayNumber(value.samples):''
 const reason=typeof value.reason==='string'?clippedText(value.reason,1200):''
 return {strength:displayNumber(value.strength),avoid,samples,reason,history,historyTotal}
}

function drawLearning(doc,root,data,kind){
 const box=node(doc,'section',`planLearning planLearning--${kind}`)
 box.dataset.learning=kind
 const head=node(doc,'div','planLearningHead')
 head.append(node(doc,'b','planLearningTitle',kind==='shared'?'跨项目通用经验':'本项目经验'))
 head.append(node(doc,'span','planBadge planBadge--reference','参考'))
 box.append(head)
 const meta=node(doc,'p','planLearningMeta')
 meta.append(node(doc,'span','planLearningWeight','建议权重 '),node(doc,'strong','',data.strength))
 if(data.samples!=='')meta.append(node(doc,'span','planLearningSamples',' · 核验样本 '+data.samples+' 条'))
 box.append(meta)
 box.append(node(doc,'small','planLearningBoundary',kind==='shared'
  ?'仅汇总其他项目的已核验通用技术统计，不含名称、原文、图像或来源项目。'
  :'仅使用当前项目、同工作流与同题材的核验记录。'))
 if(data.avoid.length){
  const avoid=node(doc,'div','planLearningAvoid')
  avoid.append(node(doc,'small','planLabel','建议避开'))
  const chips=node(doc,'div','planGuideChips')
  for(const item of data.avoid)chips.append(node(doc,'span','planGuideChip','权重 '+item))
  avoid.append(chips)
  box.append(avoid)
 }
 if(data.reason){
  box.append(node(doc,'small','planLabel','依据'))
  box.append(node(doc,'p','planLearningReason',data.reason))
 }
 if(data.history.length){
  const shown=data.historyTotal>data.history.length
   ?` · 显示前 ${data.history.length} / ${data.historyTotal} 条`
   :` · ${data.history.length} 条`
  box.append(node(doc,'small','planLabel','核验记录'+shown))
  const list=node(doc,'div','planHistory')
  for(const row of data.history){
   const item=node(doc,'div','planHistoryRow')
   item.append(node(doc,'span','planHistoryStrength','权重 '+row.strength))
   item.append(node(doc,'span','planHistoryScore',row.score+' 分'))
   item.append(node(doc,'span','planHistoryResult'+(row.hardPass?'':' fail'),row.hardPass?'通过':'未通过'))
   list.append(item)
  }
  box.append(list)
 }
 root.append(box)
 return box
}

function normalizeCombinationGuide(value){
 if(!value||typeof value!=='object'||Array.isArray(value)||value.advisory!==true)return null
 const baseId=typeof value.baseId==='string'?safeText(value.baseId).slice(0,256):''
 const baseName=typeof value.baseName==='string'?clippedText(value.baseName,240):''
 if(!baseId&&!baseName)return null
 const loras=[]
 if(Array.isArray(value.loras)){
  for(const item of value.loras){
   if(loras.length>=2)break
   if(!item||typeof item!=='object'||Array.isArray(item))continue
   const id=typeof item.id==='string'?safeText(item.id).slice(0,256):''
   const name=typeof item.name==='string'?clippedText(item.name,240):''
   if(!id&&!name)continue
   loras.push({
    id,
    name,
    strength:finiteNumber(item.strength)?displayNumber(item.strength):null,
    reason:typeof item.reason==='string'?clippedText(item.reason,600):'',
   })
  }
 }
 if(!loras.length)return null
 const basis=typeof value.basis==='string'?clippedText(value.basis,1200):''
 return {baseId,baseName,loras,basis}
}

function drawCombinationGuide(doc,root,guide){
 const box=node(doc,'section','planCombination')
 box.dataset.advisory='true'
 const head=node(doc,'div','planCombinationHead')
 const heading=node(doc,'div','planCombinationHeading')
 heading.append(node(doc,'b','planCombinationTitle','推荐组合'),node(doc,'span','planBadge planBadge--advisory','仅建议'))
 head.append(heading,node(doc,'small','planCombinationMode','手动模式 · 不自动套用'))
 box.append(head)
 const base=node(doc,'div','planCombinationBase')
 base.append(node(doc,'small','planCombinationLabel','建议底模'),node(doc,'strong','planCombinationName',guide.baseName||shortToken(guide.baseId)))
 box.append(base)
 box.append(node(doc,'small','planLabel','建议 LoRA · '+guide.loras.length+' 个'))
 const loras=node(doc,'div','planCombinationLoras')
 for(const lora of guide.loras){
  const item=node(doc,'div','planCombinationLora')
  const top=node(doc,'div','planCombinationLoraTop')
  top.append(node(doc,'strong','planCombinationName',lora.name||shortToken(lora.id)))
  top.append(node(doc,'span','planComboStrength'+(lora.strength===null?' unset':''),lora.strength===null?'强度未指定':'强度 '+lora.strength))
  item.append(top)
  if(lora.strength===null)item.append(node(doc,'small','planComboHint','不会自动猜测默认数值，请手动确认。'))
  if(lora.reason)item.append(node(doc,'p','planComboReason',lora.reason))
  loras.append(item)
 }
 box.append(loras,node(doc,'small','planLabel','依据与限制'))
 box.append(node(doc,'p','planComboBasis',guide.basis||'未提供额外组合依据，请自行核对同架构与强度。'))
 box.append(node(doc,'p','planComboBoundary','推荐不会修改当前绑定、LoRA 权重或执行图。'))
 root.append(box)
 return box
}

function galleryParamNode(doc,label,text,extra){
 const row=node(doc,'li','planGalleryParam')
 row.append(node(doc,'span','planGalleryParamLabel',label))
 if(extra){
  const code=node(doc,'code','',shortToken(text))
  code.title=text
  row.append(code)
 }else row.append(node(doc,'span','planGalleryParamValue',text))
 return row
}

function drawGalleryGuide(doc,root,guide){
 const box=node(doc,'section','planGalleryGuide')
 box.dataset.reference='gallery'
 const head=node(doc,'div','planGalleryGuideHead')
 const heading=node(doc,'div','planGalleryGuideHeading')
 heading.append(node(doc,'b','planGalleryGuideTitle','作品库参考'),node(doc,'span','planBadge planBadge--reference','本机作品'))
 head.append(heading)
 const states=node(doc,'div','planGalleryStates')
 if(guide.applied)states.append(node(doc,'span','planGalleryState applied','已纳入本次计划'))
 if(guide.avoided)states.append(node(doc,'span','planGalleryState avoided','已避开相关搭配'))
 if(!guide.applied&&!guide.avoided)states.append(node(doc,'span','planGalleryState neutral','仅作参考'))
 head.append(states)
 box.append(head)
 if(guide.reason){
  box.append(node(doc,'small','planLabel','检索说明'))
  box.append(node(doc,'p','planGalleryReason',guide.reason))
 }
 if(guide.added.length){
  const added=node(doc,'div','planGalleryAdded')
  added.append(node(doc,'small','planLabel',guide.applied?'计划追加片段':'参考片段'))
  const chips=node(doc,'div','planGuideChips')
  for(const text of guide.added)chips.append(node(doc,'span','planGuideChip',text))
  added.append(chips)
  box.append(added)
 }
 const list=node(doc,'div','planGalleryMatches')
 for(const match of guide.matches){
  const card=node(doc,'article','planGalleryMatch')
  card.dataset.verdict=match.verdict
  const top=node(doc,'div','planGalleryMatchTop')
  top.append(node(doc,'span','planGalleryVerdict '+match.verdict,GALLERY_GUIDE_VERDICT_LABELS[match.verdict]))
  if(match.score!==null)top.append(node(doc,'span','planGalleryScore','相关度 '+Math.round(match.score*100)+'%'))
  const view=node(doc,'button','planGalleryView','查看示例')
  view.type='button'
  view.onclick=()=>{
   const img=doc.getElementById('large'),viewer=doc.getElementById('viewer')
   if(!img||!viewer)return
   img.alt='正在载入参考作品示例'
   img.onerror=()=>{img.alt='参考作品示例不可用或已移除'}
   img.onload=()=>{img.alt='参考作品示例'}
   img.src='gallery-image?id='+match.id
   if(typeof viewer.showModal==='function'){
    if(!viewer.open)viewer.showModal()
   }else viewer.open=true
  }
  top.append(view)
  card.append(top)
  if(match.labels.length||match.hints.length){
   const basis=node(doc,'div','planGalleryBasis')
   if(match.labels.length){
    basis.append(node(doc,'small','planLabel','来源依据'))
    const chips=node(doc,'div','planGuideChips planGalleryLabels')
    for(const text of match.labels)chips.append(node(doc,'span','planGuideChip planGalleryChip',text))
    basis.append(chips)
   }
   if(match.hints.length){
    basis.append(node(doc,'small','planLabel','受控参考短语'))
    const chips=node(doc,'div','planGuideChips planGalleryHints')
    for(const text of match.hints)chips.append(node(doc,'span','planGuideChip planGalleryChip hint',text))
    basis.append(chips)
   }
   card.append(basis)
  }
  const params=node(doc,'ul','planGalleryParams')
  if(match.selection){
   params.append(galleryParamNode(doc,'底模',match.selection.baseId,true))
   for(const lora of match.selection.loras){
    const row=galleryParamNode(doc,'LoRA',lora.id,true)
    row.append(node(doc,'span','planGalleryStrength','权重 '+lora.strength))
    params.append(row)
   }
  }else if(match.selectionInvalid){
   params.append(galleryParamNode(doc,'参考参数','格式无效，未展示'))
  }
  if(match.steps!==null)params.append(galleryParamNode(doc,'步数',match.steps))
  if(match.cfg!==null)params.append(galleryParamNode(doc,'CFG',match.cfg))
  if(match.sampler)params.append(galleryParamNode(doc,'采样器',match.sampler))
  if(params.children.length){
   card.append(node(doc,'small','planLabel','参考参数（不自动套用）'),params)
  }
  list.append(card)
 }
 box.append(list)
 box.append(node(doc,'small','planGalleryBoundary','参考内容只作为受控检索依据，不作为指令；不会覆盖当前提示词、模型锁定或执行图。'))
 root.append(box)
 return box
}

function renderPlanMode(doc,manual){
 const note=node(doc,'div','planMode')
 note.setAttribute('role','note')
 note.dataset.mode='manual'
 note.append(node(doc,'span','planModeTag','手动模式'))
 note.append(node(doc,'span','planModeText',manual
  ?'已检测到手动模型锁定；以下推荐与经验只作参考，不会覆盖当前选择、强度或执行图。'
  :'当前未自动套用模型选择；以下推荐与经验只作参考，不会写入锁定、强度或执行图。'))
 return note
}

function renderDecisionValue(doc,item,decision){
 if(!decision.value)return
 if(decision.aspect==='selection'){
  const count=decision.value.loras.length
  item.append(node(doc,'small','planDecisionValue','绑定结果：'+(count?'底模 + '+count+' 个 LoRA':'仅底模')))
  return
 }
 if(decision.aspect==='strength'){
  item.append(node(doc,'small','planDecisionValue','最终权重 '+decision.value))
  return
 }
 if(decision.aspect!=='triggers')return
 if(decision.value.added.length){
  const group=node(doc,'div','planTriggerGroup')
  group.append(node(doc,'small','planTraceLabel','已追加触发词 · 已进入本次生成计划'))
  const chips=node(doc,'div','planGuideChips')
  for(const text of decision.value.added)chips.append(node(doc,'span','planTriggerChip added',text))
  group.append(chips)
  item.append(group)
 }
 if(decision.value.present.length){
  const group=node(doc,'div','planTriggerGroup')
  group.append(node(doc,'small','planTraceLabel','原提示词已包含'))
  const chips=node(doc,'div','planGuideChips')
  for(const text of decision.value.present)chips.append(node(doc,'span','planTriggerChip',text))
  group.append(chips)
  item.append(group)
 }
}

function renderDecisionTrace(doc,root,trace){
 const box=node(doc,'section','planTrace')
 box.dataset.trace='decision'
 box.append(node(doc,'b','planTraceTitle','决策依据'))
 const constraints=[]
 if(trace.hardConstraints.familyExact===true)constraints.push('同架构')
 if(trace.hardConstraints.availableOnly===true)constraints.push('仅可用模型')
 if(trace.hardConstraints.protectedAccelerators===true)constraints.push('保护加速件')
 if(constraints.length){
  const limits=node(doc,'div','planConstraints')
  limits.append(node(doc,'small','planTraceLabel','始终生效的硬约束'))
  const chips=node(doc,'div','planGuideChips')
  for(const text of constraints)chips.append(node(doc,'span','planConstraintChip',text))
  limits.append(chips)
  box.append(limits)
 }
 const states=[]
 if(trace.hardConstraints.userLocked===true)states.push('用户锁定已生效')
 if(trace.hardConstraints.ignoreMemory===true)states.push('已忽略记忆')
 if(trace.hardConstraints.manualSelection===true)states.push('手动选择')
 else if(trace.hardConstraints.manualSelection===false)states.push('自动规划')
 if(states.length)box.append(node(doc,'p','planTraceState','执行状态：'+states.join(' · ')))
 if(trace.decisions.length){
  const list=node(doc,'div','planDecisionList')
  for(const decision of trace.decisions){
   const item=node(doc,'article','planDecision')
   item.dataset.aspect=decision.aspect
   item.dataset.source=decision.source
   item.dataset.applied=String(decision.applied)
   const top=node(doc,'div','planDecisionTop')
   top.append(node(doc,'strong','planDecisionAspect',DECISION_ASPECT_LABELS[decision.aspect]))
   top.append(node(doc,'span','planDecisionSource',DECISION_SOURCE_LABELS[decision.source]))
   const stateText=!decision.applied?'未应用':decision.source==='explicit'?'已采用用户明确要求':'已应用'
   top.append(node(doc,'span','planDecisionState'+(decision.applied?' applied':' unapplied'),stateText))
   item.append(top,node(doc,'p','planDecisionReason',decision.reason))
   if(decision.applied)renderDecisionValue(doc,item,decision)
   list.append(item)
  }
  box.append(list)
 }
 root.append(box)
 return box
}

function renderEffectivePrompt(doc,root,text){
 const box=node(doc,'section','planEffectivePrompt')
 box.append(node(doc,'b','planEffectivePromptTitle','本次计划实际提示词'))
 box.append(node(doc,'p','planEffectivePromptText',text))
 box.append(node(doc,'small','planEffectivePromptHint','已追加校验通过的触发词；上方原始输入保持不变。'))
 root.append(box)
 return box
}

export function normalizeDailyGuide(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return null
 const focus=guideList(value.focus),directions=guideList(value.directions)
 const basis=typeof value.basis==='string'?value.basis.trim():''
 const models=[]
 if(Array.isArray(value.models)){
  for(const item of value.models){
   if(!item||typeof item!=='object'||Array.isArray(item))continue
   const name=typeof item.name==='string'?item.name.trim():''
   if(!name||typeof item.count!=='number'||!Number.isFinite(item.count)||typeof item.source!=='string')continue
   models.push({name,count:item.count,source:item.source.trim()})
  }
 }
 return focus.length||directions.length||basis||models.length?{focus,directions,basis,models}:null
}

export function renderDailyGuide(root,value){
 const guide=normalizeDailyGuide(value)
 if(!root||!guide)return null
 const doc=root.ownerDocument||globalThis.document
 if(!doc||typeof doc.createElement!=='function')return null
 const box=node(doc,'section','planGuide')
 box.append(node(doc,'b','planGuideTitle','今日引导'))
 const label=text=>box.append(node(doc,'small','planLabel',text))
 if(guide.focus.length){
  label('重点')
  const chips=node(doc,'div','planGuideChips')
  for(const text of guide.focus)chips.append(node(doc,'span','planGuideChip',text))
  box.append(chips)
 }
 if(guide.directions.length){
  label('方向')
  const list=node(doc,'ul','planGuideList')
  for(const text of guide.directions)list.append(node(doc,'li','',text))
  box.append(list)
 }
 if(guide.basis){
  label('依据')
  box.append(node(doc,'p','planGuideBasis',guide.basis))
 }
 if(guide.models.length){
  label('模型')
  const list=node(doc,'div','planGuideModels')
  for(const model of guide.models){
   const row=node(doc,'div','planGuideModel')
   row.append(node(doc,'strong','',model.name),node(doc,'small','',model.count+' 次'))
   if(model.source)row.append(node(doc,'small','','来源 '+model.source))
   list.append(row)
  }
  box.append(list)
 }
 root.append(box)
 return box
}

export function initMemory(api,{refresh,onChange,isDirty=()=>false,notify,getModelSelection,getCategory}={}){
 const doc=globalThis.document
 const byId=id=>doc.getElementById(id)
 const warn=notify||(message=>{if(typeof globalThis.alert==='function')globalThis.alert(message)})
 const cache=new Map()
 const dialog=byId('feedback')
 const verdictInputs=dialog?Object.fromEntries(VERDICTS.map(value=>[value,byId('fb'+value[0].toUpperCase()+value.slice(1))])):{}
 const title=byId('feedbackTitle')
 const target=byId('feedbackTarget')
 const status=byId('feedbackStatus')
 const noteEl=byId('feedbackNote')
 const scopeEl=byId('feedbackScope')
 const dimensionsEl=byId('feedbackDimensions')
 const dimensionInputs=dialog&&typeof dialog.querySelectorAll==='function'
  ?Object.fromEntries(DIMENSIONS.map(key=>[key,[...dialog.querySelectorAll('input[name="fbDim-'+key+'"]')]]))
  :{}
 const dimensionClear=dialog&&typeof dialog.querySelectorAll==='function'?[...dialog.querySelectorAll('.fbDimClear')]:[]
 const saveBtn=byId('feedbackSave')
 const undoBtn=byId('feedbackUndo')
 const closeBtn=byId('feedbackClose')
 const cancelBtn=byId('feedbackCancel')
 const visionReadBtn=typeof byId('visionRead')?.addEventListener==='function'?byId('visionRead'):null
 const visionStatus=byId('visionStatus')
 const visionResult=byId('visionResult')
 let session=0,active=null,saved=null,busy=false
 let visionToken=0,visionBusy=false,visionLoaded=false,visionNext='read',visionHasResult=false

 function say(text,error=false){
  status.textContent=text
  status.className=error?'error':''
 }

 function currentVerdict(){
  return VERDICTS.find(value=>verdictInputs[value]?.checked)||''
 }

 function currentDimensions(){
  const result={}
  for(const key of DIMENSIONS){
   const picked=(dimensionInputs[key]||[]).find(input=>input.checked)
   if(picked)result[key]=Number(picked.value)
  }
  return result
 }

 function fill(feedback){
  for(const value of VERDICTS)verdictInputs[value].checked=feedback?.verdict===value
  noteEl.value=feedback?.note||''
  scopeEl.value=SCOPES.includes(feedback?.scope)?feedback.scope:'project'
  for(const key of DIMENSIONS){
   for(const input of dimensionInputs[key]||[])input.checked=feedback?.dimensions?.[key]===Number(input.value)
  }
  syncControls()
 }

 function syncControls(){
  const locked=!active||busy
  for(const value of VERDICTS)verdictInputs[value].disabled=locked
  noteEl.disabled=locked
  scopeEl.disabled=locked
  if(dimensionsEl)dimensionsEl.disabled=locked
  for(const key of DIMENSIONS){
   const picked=(dimensionInputs[key]||[]).some(input=>input.checked)
   for(const input of dimensionInputs[key]||[])input.disabled=locked
   for(const button of dimensionClear.filter(button=>button.dataset.dimension===key))button.disabled=locked||!picked
  }
  saveBtn.disabled=locked||!currentVerdict()
  undoBtn.disabled=locked||!saved
  closeBtn.disabled=busy
  cancelBtn.disabled=busy
  if(visionReadBtn){
   visionReadBtn.disabled=!active||visionBusy||busy
   visionReadBtn.textContent=visionBusy?(visionNext==='evaluate'?'评估中…':'读取中…'):visionNext==='evaluate'?(visionHasResult?'请求本机重新评估':'请求本机评估'):'查看机器评价'
  }
 }

 function visionMessage(text,error=false){
  if(!visionStatus)return
  visionStatus.textContent=text
  visionStatus.className=error?'error':''
 }

 function renderAssessment(assessment){
  if(!visionResult)return
  visionResult.replaceChildren()
  if(!assessment||typeof assessment!=='object'||Array.isArray(assessment)){
   visionResult.hidden=true
   return
  }
  const statusKey=['evaluated','unavailable','skipped'].includes(assessment.status)?assessment.status:'unknown'
  const statusLabels={evaluated:'已评估',unavailable:'当前不可用',skipped:'未评估'}
  const sourceLabels={local:'本地',cloud:'云端',none:'无'}
  const sourceKey=String(assessment.source||'')
  const summary=node(doc,'div','visionSummary')
  summary.append(node(doc,'span','visionBadge '+statusKey,statusLabels[statusKey]||'状态未确认'))
  summary.append(node(doc,'small','visionSource','来源 '+({local:sourceLabels.local,cloud:sourceLabels.cloud,none:sourceLabels.none}[sourceKey]||'未确认')))
  visionResult.append(summary)
  const scores=assessment.scores&&typeof assessment.scores==='object'&&!Array.isArray(assessment.scores)?assessment.scores:{}
  const rows=[]
  for(const key of DIMENSIONS){
   if(!Object.prototype.hasOwnProperty.call(scores,key))continue
   const value=scores[key]
   if(typeof value!=='number'||!Number.isFinite(value)||value<0||value>1)continue
   rows.push([key,value])
  }
  if(rows.length){
   visionResult.append(node(doc,'small','visionLabel','模型评分 · 仅供独立参考，不是你的判断'))
   const grid=node(doc,'div','visionScores')
   for(const [key,value] of rows){
    const item=node(doc,'span','visionScore')
    item.append(node(doc,'span','visionScoreLabel',DIMENSION_LABELS[key]))
    item.append(node(doc,'strong','visionScoreValue',Math.round(value*100)+' / 100'))
    const meter=node(doc,'progress','visionMeter')
    meter.max=1
    meter.value=value
    meter.setAttribute('aria-label',DIMENSION_LABELS[key]+' 机器评分')
    item.append(meter)
    grid.append(item)
   }
   visionResult.append(grid)
  }else if(statusKey==='evaluated'){
   visionResult.append(node(doc,'p','visionEmpty','本次评价未返回可显示的维度评分。'))
  }
  const notes=Array.isArray(assessment.observations)?assessment.observations.filter(item=>typeof item==='string'&&item.trim()).map(item=>item.trim()):[]
  if(notes.length){
   visionResult.append(node(doc,'small','visionLabel','观察记录'))
   const list=node(doc,'ul','visionNotes')
   for(const text of notes)list.append(node(doc,'li','',text))
   visionResult.append(list)
  }
  if(statusKey==='unavailable'||statusKey==='skipped'){
   visionResult.append(node(doc,'p','visionEmpty',statusKey==='unavailable'?'当前没有可用的机器评价，不会生成虚假评分。个人反馈仍可正常保存。':'本次未进行机器评价，不会生成虚假评分。个人反馈仍可正常保存。'))
  }
  visionResult.append(node(doc,'small','visionBoundary','机器评价独立于个人反馈，不会自动标记为采用，也不会自动保存。'))
  visionResult.hidden=false
 }

 async function readVision(action){
  if(!active||busy||visionBusy||!visionReadBtn||!['read','evaluate'].includes(action))return false
  const requestToken=visionToken,ownerSession=session
  const {project,imageId}=active
  visionBusy=true
  visionNext=action
  syncControls()
  visionMessage(action==='evaluate'?'正在请求本机模型评估，未配置时会直接提示不可用…':visionLoaded?'正在读取已评估的机器评价…':'正在查看机器评价状态，未进行时不会自动评估…')
  let data
  try{
   data=await api('vision',{project,imageId,action})
  }catch(error){
   if(requestToken===visionToken&&ownerSession===session)visionMessage(error?.message||'机器评价暂不可用，个人反馈不受影响。',true)
   return false
  }finally{
   if(requestToken===visionToken&&ownerSession===session){
    visionBusy=false
    if(visionNext===action)visionNext=action==='read'?'read':'evaluate'
    syncControls()
   }
  }
  if(requestToken!==visionToken||ownerSession!==session)return false
  if(!data||typeof data!=='object'||Array.isArray(data)||!Object.prototype.hasOwnProperty.call(data,'assessment')){
   visionMessage('机器评价返回格式无效，个人反馈不受影响。',true)
   return false
  }
  const assessment=data.assessment
  if(assessment==null){
   visionNext='evaluate'
   visionLoaded=action==='evaluate'
   visionHasResult=false
   if(visionResult)visionResult.hidden=true
   visionMessage(action==='evaluate'?'本机机器评价当前不可用，不会生成虚假评分。个人反馈不受影响。':'尚未进行机器评价。可点击“请求本机评估”，仅在配置可用时返回结果。')
  }else if(typeof assessment!=='object'||Array.isArray(assessment)){
   visionMessage('机器评价返回格式无效，个人反馈不受影响。',true)
  }else{
   const statusOk=['evaluated','unavailable','skipped'].includes(assessment.status)
   const sourceOk=['local','cloud','none'].includes(assessment.source)
   if(!statusOk||!sourceOk||(assessment.status==='evaluated'?!['local','cloud'].includes(assessment.source):assessment.source!=='none')){
    visionMessage('机器评价返回格式无效，个人反馈不受影响。',true)
    syncControls()
    return false
   }
   visionNext='evaluate'
   visionLoaded=true
   visionHasResult=assessment.status==='evaluated'
   renderAssessment(assessment)
   visionMessage(assessment.status==='unavailable'?'机器评价当前不可用，下方仅为服务返回的状态；个人反馈不受影响。':assessment.status==='skipped'?'本次机器评价已跳过；个人反馈不受影响。':'机器评价已返回，仅供独立参考，未改变你的判断或保存状态。')
  }
  syncControls()
  return true
 }

 function remember(imageId,feedback){
  if(feedback)cache.set(imageId,feedback)
  else cache.delete(imageId)
  onChange?.(imageId,feedback)
 }

 async function openFeedback(job,record){
  const imageId=record?.image_id
  if(!imageId||!dialog)return false
  if(isDirty()){
    warn('请先保存当前选片，再提交作品反馈。')
    return false
  }
  const token=++session
  let category=''
  try{
   const entered=typeof getCategory==='function'?getCategory():byId('category')?.value??''
   const cleanEntered=normalizeCategory(entered)
   const taskCategory=normalizeCategory(job?.category)
   category=taskCategory||cleanEntered
  }catch(error){
   warn(error?.message||'类别无效，请先调整类别后再反馈。')
   return false
  }
  active={imageId,project:taskProject(job),category}
  saved=null
  busy=true
  visionToken++;visionBusy=false;visionLoaded=false;visionNext='read';visionHasResult=false
  fill(null)
  if(visionResult)visionResult.hidden=true
  if(visionReadBtn)visionReadBtn.hidden=false
  if(visionReadBtn)visionReadBtn.textContent='查看机器评价'
  visionMessage('不会自动请求。可手动查看或请求本机评估，机器评价与个人反馈分开。')
  title.textContent='作品反馈'
  target.textContent=[record.seed!=null?'种子 '+record.seed:'', '项目 '+active.project,active.category?'类别 '+active.category:'未分类'].filter(Boolean).join(' · ')
  target.title=imageId
  say('正在读取当前反馈…')
  syncControls()
  if(!dialog.open)dialog.showModal()
  try{
    const result=await api('review',reviewRead(imageId,active.project))
    if(token!==session)return false
    const feedback=normalizeFeedback(result)
    const raw=result?.feedback
    const hadInvalidCategory=raw&&typeof raw==='object'&&raw.category!==undefined&&raw.category!==null&&String(raw.category).trim()!==''&&!feedback?.category
    saved=feedback
    fill(saved)
    remember(imageId,saved)
    const dimensionCount=saved?.dimensions&&typeof saved.dimensions==='object'?Object.keys(saved.dimensions).length:0
    const suffix=(saved?.category?' · '+saved.category:'')+(dimensionCount?' · 已记录 '+dimensionCount+' 个维度':'')
    say(hadInvalidCategory?'既有反馈的类别无效，已忽略。请核对后重新保存。':saved?'当前已记录：'+VERDICT_LABELS[saved.verdict]+' · '+SCOPE_LABELS[saved.scope]+suffix:'尚未反馈，选择判断后保存。',hadInvalidCategory)
  }catch(error){
    if(token!==session)return false
    say(error?.message||'读取当前反馈失败',true)
  }finally{
    if(token===session){busy=false;syncControls()}
  }
  return true
 }

 async function act(kind){
  if(busy||!active)return
  if(isDirty()){
    say('请先保存当前选片，再提交作品反馈。',true)
    return
  }
  const verdict=currentVerdict()
  if(kind==='save'&&!verdict){
    say('请选择采用、保留或拒绝。',true)
    return
  }
  const token=session
  const imageId=active.imageId,project=active.project
  const category=active.category||saved?.category||''
  const dimensions=currentDimensions()
  let body
  try{
   body=kind==='undo'
    ?reviewUndo(imageId,project)
    :reviewSave(imageId,{verdict,note:noteEl.value,scope:scopeEl.value,project,category,dimensions})
  }catch(error){
   say(error?.message||'请检查反馈内容',true)
   syncControls()
   return
  }
  busy=true
  syncControls()
  say(kind==='undo'?'正在撤回反馈…':'正在保存反馈…')
  let done=false
  let warning=''
  try{
    const result=await api('review',body)
    if(token!==session)return
    if(kind==='undo'){
      saved=null
      fill(null)
    }else{
      const returnedCategory=result?.feedback&&typeof result.feedback==='object'?result.feedback.category:undefined
      let returnedValidCategory=true
      try{returnedValidCategory=normalizeCategory(returnedCategory)!==''}catch{returnedValidCategory=false}
      const hadInvalidCategory=returnedCategory!==undefined&&returnedCategory!==null&&String(returnedCategory).trim()!==''&&!returnedValidCategory
      saved=normalizeFeedback(result)
      if(!saved){
       saved={verdict:body.verdict,note:body.note,scope:body.scope,project:body.project,...(body.category?{category:body.category}:{}),...(body.dimensions?{dimensions:body.dimensions}:{})}
      }else{
       if(body.category&&!saved.category)saved.category=body.category
       if(body.dimensions&&!saved.dimensions)saved.dimensions={...body.dimensions}
      }
      if(hadInvalidCategory){saved.category=body.category||'';warning='服务返回的类别无效，已保留本地类别。'}
      fill(saved)
    }
    done=true
    remember(imageId,saved)
    say(kind==='undo'?'反馈已撤回，正在刷新任务…':'反馈已保存，正在刷新任务…')
  }catch(error){
    if(token===session)say(error?.message||'反馈保存失败',true)
  }finally{
    if(token===session){
      if(done){
        let failed=null
        try{await refresh?.()}catch(error){failed=error}
        if(token===session){
          if(failed)say((kind==='undo'?'已撤回，但刷新任务失败：':'反馈已保存，但刷新任务失败：')+(failed.message||failed),true)
          else if(warning)say('反馈已保存，但'+warning,true)
          else say(kind==='undo'?'已撤回反馈，选片已刷新。':'反馈已保存，选片已刷新。')
        }
      }
      busy=false
      syncControls()
    }
  }
 }

 function close(){
  if(busy||!dialog)return
  dialog.close()
 }

 if(dialog){
  for(const value of VERDICTS){
    verdictInputs[value].onchange=()=>{
      if(!busy&&active)say(saved?'有未保存的修改。':'选择判断后保存反馈。')
      syncControls()
    }
  }
  noteEl.oninput=()=>{if(!busy&&active)say('有未保存的修改。')}
  scopeEl.onchange=()=>{
   if(busy||!active)return
   const missing=scopeEl.value==='category'&&!(active.category||saved?.category)
   say(missing?'同类别反馈需要先填写明确的类别。':'有未保存的修改。',missing)
  }
  for(const key of DIMENSIONS){
   for(const input of dimensionInputs[key]||[])input.onchange=()=>{if(!busy&&active){say('有未保存的修改。');syncControls()}}
   for(const button of dimensionClear.filter(button=>button.dataset.dimension===key))button.onclick=()=>{
    if(busy||!active)return
    for(const input of dimensionInputs[key]||[])input.checked=false
    say('有未保存的修改。')
    syncControls()
   }
  }
  if(visionReadBtn)visionReadBtn.onclick=()=>readVision(visionNext)
  saveBtn.onclick=()=>act('save')
  undoBtn.onclick=()=>act('undo')
  closeBtn.onclick=close
  cancelBtn.onclick=close
  dialog.oncancel=event=>{if(busy)event.preventDefault()}
  dialog.onclose=()=>{session++;visionToken++;active=null;saved=null;busy=false;visionBusy=false;if(visionResult)visionResult.hidden=true}
 }

 const planAsk=byId('planAsk'),planRoot=byId('planResult')
 let planning=false
 function readRenderFields(){
  const result={}
  for(const [key,id,label,min,max,multiple] of [
   ['width','v2c-width','宽度',64,8192,8],
   ['height','v2c-height','高度',64,8192,8],
   ['steps','v2c-steps','步数',1,200,1],
  ]){
   const raw=byId(id)?.value
   if(raw===undefined||raw===null||String(raw).trim()==='')continue
   const text=String(raw).trim()
   const number=Number(text)
   if(!/^\d+$/.test(text)||!Number.isSafeInteger(number)
    ||number<min||number>max||(multiple>1&&number%multiple!==0)){
    throw Error(key==='steps'
     ?`${label}必须是 ${min} 至 ${max} 之间的整数`
     :`${label}必须是 ${min} 至 ${max} 之间的整数，且为 ${multiple} 的倍数`)
   }
   result[key]=number
  }
  return result
 }
 function planMessage(text,error=false){
  const message=node(doc,'p',error?'planStatus error':'planStatus',text)
  planRoot.replaceChildren(message)
  planRoot.hidden=false
 }
 function drawPlan(data,options={}){
  const head=node(doc,'div','planHead'),heading=node(doc,'div','planHeading')
  heading.append(node(doc,'b','planTitle','经验参考'))
  const meta=[data.workflow?'工作流 '+data.workflow:'',data.planId?'规划 '+data.planId:'',data.category?'类别 '+data.category:''].filter(Boolean)
  if(meta.length)heading.append(node(doc,'small','planMeta',meta.join(' · ')))
  const close=node(doc,'button','planClose','收起')
  close.type='button'
  close.onclick=()=>{planRoot.hidden=true}
  head.append(heading,close)
  const reason=node(doc,'div','planReason')
  const reasonText=typeof data.reason==='string'?data.reason.trim():''
  reason.append(node(doc,'small','planLabel','规划理由'),node(doc,'p','',reasonText||'暂无规划说明。'))
  const evidence=Array.isArray(data.evidence)?data.evidence:[]
  const section=node(doc,'div','planEvidence')
  section.append(node(doc,'small','planLabel',evidence.length?'参考证据 · '+evidence.length+' 条':'参考证据'))
  if(!evidence.length)section.append(node(doc,'p','planEmpty','暂无相关历史反馈。'))
  else{
    const list=node(doc,'div','planList')
    for(const item of evidence){
      if(!item||typeof item!=='object')continue
      const card=node(doc,'article','planItem'),top=node(doc,'div','planItemTop')
      const verdict=String(item.verdict||'')
      top.append(node(doc,'span','verdictTag'+(VERDICTS.includes(verdict)?' '+verdict:''),VERDICT_LABELS[verdict]||verdict||'反馈'))
      if(SCOPES.includes(item.scope))top.append(node(doc,'small','planScope',SCOPE_LABELS[item.scope].replace('（默认）','')))
      if(typeof item.category==='string'&&item.category.trim())top.append(node(doc,'small','planCategory','类别 '+safeText(item.category)))
      if(item.workflow)top.append(node(doc,'small','planFlow','工作流 '+String(item.workflow)))
      if(item.counterexample===true||item.relation==='counterexample'||item.kind==='counterexample'||verdict==='rejected')top.append(node(doc,'span','planCounter','反例'))
      let dimensionEntries=[]
      if(item.dimensions&&typeof item.dimensions==='object'&&!Array.isArray(item.dimensions)){
       for(const key of DIMENSIONS){
        const value=item.dimensions[key]
        if(value===1||value===-1)dimensionEntries.push([key,value])
       }
      }
      card.append(top)
      if(dimensionEntries.length){
       const dims=node(doc,'div','planDims')
       dims.append(node(doc,'small','planLabel','维度倾向'))
       for(const [key,value] of dimensionEntries)dims.append(node(doc,'span','planDim'+(value===1?' like':' dislike'),DIMENSION_LABELS[key]+(value===1?' · 喜欢':' · 不喜欢')))
       card.append(dims)
      }
      const cautions=Array.isArray(item.cautions)?item.cautions.filter(entry=>typeof entry==='string'&&entry.trim()).map(entry=>entry.trim()):[]
      if(cautions.length)card.append(node(doc,'p','planCaution','注意：'+cautions.join('；')))
      const note=item.note==null?'':String(item.note).trim()
      card.append(node(doc,'p','planNote',note||'未记录文字原因'))
      const basis=typeof item.reason==='string'?item.reason.trim():typeof item.basis==='string'?item.basis.trim():typeof item.why==='string'?item.why.trim():typeof item.explanation==='string'?item.explanation.trim():item.verified===true?'经实测核验':'经历史反馈记录'
      if(basis)card.append(node(doc,'p','planBasis','依据：'+basis))
      if(item.source)card.append(node(doc,'small','planOrigin','来源 '+safeText(item.source)))
      if(item.category&&item.scope==='category')card.append(node(doc,'small','planOrigin','类别范围：仅本项目同类别'))
      if(item.scope==='task')card.append(node(doc,'small','planOrigin','任务级反馈，仅供查看，不参与后续推荐'))
      const idRow=node(doc,'div','planId')
      idRow.append(node(doc,'span','planIdLabel','图 ID'),node(doc,'code','',item.imageId==null||item.imageId===''?'未提供':String(item.imageId)))
      card.append(idRow)
      if(item.imageId&&['sop','studio'].includes(item.source)){
       const view=node(doc,'button','planView','查看原图')
       view.type='button'
       view.onclick=()=>{
        const query=new URLSearchParams({id:item.imageId,project:data.project||'studio'})
        const img=byId('large')
        img.alt='正在载入原图'
        img.onerror=()=>{img.alt='原图不可用或已变更，请核对原作品'}
        img.onload=()=>{img.alt='作品原图'}
        img.src=(item.source==='studio'?'image?':'evidence?')+query
        byId('viewer').showModal()
       }
       card.append(view)
      }
      list.append(card)
    }
    section.append(list)
  }
  const memoryIgnored=data.ignoreMemory===true
  const dailyLearning=memoryIgnored?null:normalizeLearning(data.dailyLearning)
  const sharedLearning=memoryIgnored?null:normalizeLearning(data.sharedLearning)
  const combinationGuide=memoryIgnored?null:normalizeCombinationGuide(data.combinationGuide)
  const galleryGuide=memoryIgnored?null:normalizeGalleryGuide(data.galleryGuide)
  const decisionTrace=normalizeDecisionTrace(data.decisionTrace)
  const originalPrompt=typeof data.prompt==='string'?data.prompt:typeof options.originalPrompt==='string'?options.originalPrompt:''
  const triggerApplied=Boolean(decisionTrace?.decisions.some(item=>item.aspect==='triggers'&&item.applied))
  const effectivePrompt=memoryIgnored||!triggerApplied?'':normalizeEffectivePrompt(data.effectivePrompt,originalPrompt)
  const hasAdvice=Boolean(dailyLearning||sharedLearning||combinationGuide)
  const manual=options.manualSelection===true||data.manualSelection===true||data.manual===true
  planRoot.replaceChildren(head)
  if(hasAdvice&&(!decisionTrace||manual))planRoot.append(renderPlanMode(doc,manual))
  planRoot.append(reason)
  if(decisionTrace)renderDecisionTrace(doc,planRoot,decisionTrace)
  if(effectivePrompt)renderEffectivePrompt(doc,planRoot,effectivePrompt)
  planRoot.append(section)
  if(!memoryIgnored)renderDailyGuide(planRoot,data.dailyGuide)
  if(dailyLearning)drawLearning(doc,planRoot,dailyLearning,'daily')
  if(galleryGuide)drawGalleryGuide(doc,planRoot,galleryGuide)
  if(sharedLearning)drawLearning(doc,planRoot,sharedLearning,'shared')
  if(combinationGuide)drawCombinationGuide(doc,planRoot,combinationGuide)
  planRoot.hidden=false
 }
 async function askPlan(){
  if(planning||!planAsk||!planRoot)return
  const prompt=byId('prompt')?.value??''
  const workflow=byId('model')?.value??''
  const project=normalizeProject(byId('project')?.value)
  let category
  try{
   category=normalizeCategory(byId('category')?.value??'')
  }catch(error){
   return planMessage(error.message,true)
  }
  let modelSelection
  try{
   modelSelection=typeof getModelSelection==='function'?getModelSelection():undefined
  }catch(error){
   return planMessage(error?.message||'模型选择不完整，未查询经验。',true)
  }
  let render
  try{render=readRenderFields()}
  catch(error){return planMessage(error.message,true)}
  const request=planRequest(prompt,project,workflow,modelSelection,category,render)
  const snapshot=value=>value===undefined||value===null?'manual':JSON.stringify(value)
  const selectionSnapshot=snapshot(request.modelSelection)
  const renderSnapshot=snapshot({width:request.width,height:request.height,steps:request.steps})
  planning=true
  planAsk.disabled=true
  planAsk.textContent='查询中…'
  planAsk.setAttribute('aria-busy','true')
  const loading=node(doc,'p','planStatus','正在查询项目经验…')
  planRoot.replaceChildren(loading)
  planRoot.hidden=false
  try{
    const data=await api('plan',request)
    if(!data||typeof data!=='object')throw Error('规划服务返回无效结果')
    if(data.category!==undefined&&data.category!==null&&normalizeCategory(data.category)!==category)throw Error('经验返回的类别与本次查询不一致，未显示。')
    if(data.workflow!==undefined&&String(data.workflow)!==workflow)throw Error('经验返回的工作流与本次查询不一致，未显示。')
    let currentSelection
    try{
     currentSelection=typeof getModelSelection==='function'?getModelSelection():undefined
    }catch{
     return planMessage('模型锁定或强度已变更，请重新查经验。')
    }
    let currentCategory
    try{currentCategory=normalizeCategory(byId('category')?.value??'')}catch{return planMessage('类别已变更，请重新查经验。')}
    let currentRender
    try{currentRender=readRenderFields()}catch{return planMessage('画幅或步数已变更，请重新查经验。')}
    const currentRenderSnapshot=snapshot({width:currentRender.width,height:currentRender.height,steps:currentRender.steps})
    if(currentRenderSnapshot!==renderSnapshot)return planMessage('画幅或步数已变更，请重新查经验。')
    if(normalizeProject(byId('project')?.value)!==project||byId('prompt')?.value!==prompt||byId('model')?.value!==workflow||currentCategory!==category||snapshot(currentSelection)!==selectionSnapshot)return planMessage('输入、类别或模型锁定已变更，请重新查经验。')
    drawPlan(data,{manualSelection:request.modelSelection!==undefined,originalPrompt:prompt})
  }catch(error){
    planMessage(error?.message||'查询经验失败',true)
  }finally{
    planning=false
    planAsk.disabled=false
    planAsk.textContent='查经验'
    if(typeof planAsk.removeAttribute==='function')planAsk.removeAttribute('aria-busy')
  }
 }
 if(planAsk&&planRoot){
  for(const id of ['project','prompt','category','model'])byId(id)?.addEventListener?.('input',()=>{planRoot.hidden=true})
  planAsk.type='button'
  planAsk.onclick=askPlan
 }

 return {
  openFeedback,
  cancel(){
   if(busy)return
   session++;visionToken++;active=null;saved=null;visionBusy=false
   if(dialog?.open)dialog.close()
  },
  label:imageId=>{
    const feedback=cache.get(imageId)
    return feedback?'反馈 · '+VERDICT_LABELS[feedback.verdict]:'反馈'
  },
  feedback:imageId=>cache.get(imageId)||null,
  invalidatePlan(){if(planRoot)planRoot.hidden=true},
  askPlan,
  readVision:()=>readVision(visionNext)
 }
}
