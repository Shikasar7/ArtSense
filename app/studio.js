import {syncTastePlan,TASTE_PHRASES} from './lib/v2-taste.mjs'
import {installFeatures,routing,configureReviewer} from './lib/v2-features.mjs'
import {dailyPlan} from './lib/v1-daily.mjs'
import {displayModels,projectStudy} from './lib/p7-context.mjs'
import {openMemory,projectName,fingerprint} from './lib/memory.mjs'
import {findRequest,recoverJobs,reconcileJob} from './lib/recovery.mjs'
import {localService,resolveComfyUrl,ensureDataDir,createOnboardingTools} from './service.js'
import {helpers} from './assist.js'
import {sample} from './progress.js'
import {describe,configure,checkLoras} from './loras.js'
import {adaptWorkflow, adaptiveSteps, comfyComponents, describeMissingFiles, findBaseNode, graphLoraRows, bindComponents, localizeTemplate, modelRoleOfName, settleSampling} from './lib/b2-lora-adapt.mjs'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {spawn} from 'node:child_process'
import {renderRecord,artifactRecord,reviseInput} from './lib/render-record.mjs'
import {createHash,randomInt,randomUUID} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {readEntry,listWorkflowIds,applyVariables} from './engine/workflow.js'
import {ComfyClient} from './engine/comfy.js'
import {submitWorkflow,waitForRun,forgetRun} from './engine/run.js'
import {createSop} from './lib/core.mjs'
import {validateGeneration} from './lib/guard.mjs'
import {writeJsonAtomic} from './lib/util.mjs'
import {createModelService} from './lib/p2-service.mjs'
import {latentSelector,exposeSize} from './lib/c2-size.mjs'
import {buildProfiles} from './lib/c2-profiles.mjs'
import {enhancePrompt} from './lib/c2-enhance.mjs'
import {expandSlots} from './lib/v2-expand.mjs'
import {bindSelection,inspectBindings} from './lib/p2-binding.mjs'
import {normalizeCategory,normalizeDimensions} from './lib/p3-preference.mjs'
import {createVision,VISION_DIMENSIONS} from './lib/p3-vision.mjs'
import {createLab} from './lib/p4-lab.mjs'
import {createResearchBridge} from './lib/p4-bridge.mjs'
import {createDiscoveryBridge} from './lib/p5-bridge.mjs'
import {createIterationBridge} from './lib/p6-bridge.mjs'
import {createStudioDaily,recallDaily,inferTopic} from './lib/studio-daily.mjs'
import {createDailyReviewer} from './lib/studio-daily-review.mjs'
import {learnDaily,collectDailyEvidence} from './lib/daily-learning.mjs'
import {enrichAuthorModels,authorImage as readAuthorImage} from './lib/author-library.mjs'
import {adjustAuthorStrength,analyzePromptConstraints,chooseExactAuthorSelection,decisionTrace,planTriggerWords} from './lib/decision-engine.mjs'
import {applyRenderParameters,normalizeRenderParameter,publicParameterCapabilities,workflowParameterCapabilities} from './lib/v2-create.mjs'
import {createGallery} from './lib/gallery.mjs'
import {renameGalleryProject,setGalleryProjectCover} from './lib/gallery-projects.mjs'
import {normalizeEditSource,readFamilyReference,readFamilySourceSync,uploadFamilySource,sizeQwenEdit} from './lib/family-source.mjs'
import {inspectImageBytes} from './lib/c2-up-image.mjs'
import {registerMask} from './lib/mask-registry.mjs'
import {validateOutsideComposite} from './lib/edit-preservation.mjs'
import {
 FAMILY_INPUT_PLACEHOLDER,
 normalizeFamily,
 familyPolicy,
 familyWorkflowFamily,
 isFamilyWorkflow,
 templateFamily,
 validateFamilySelection,
 buildFamilyTrace,
 sameFamilyTrace,
 validStoredFamilyTrace,
} from './lib/family-plan.mjs'
import {chooseFamilyPlan} from './lib/family-experience.mjs'
import {
 normalizeAccelIntent,
 normalizeSpeed,
 adjustStepsForSpeed,
 templateAcceleration,
 graphAcceleration,
 defaultEditFamily,
 planFingerprint,
 describePlanning,
} from './lib/b3-plan.mjs'
import {classifyEditIntent,composeLocalEditConsistency} from './lib/local-edit-consistency.mjs'
import {
 isVerifiedDailySelection,
 createGalleryContext,
 galleryBlocksSelection,
 chooseGalleryHints,
 attachGalleryHints,
 buildGalleryGuide,
} from './lib/gallery-decision.mjs'

const read=f=>JSON.parse(fs.readFileSync(f,'utf8'))
const optionalStudioModule=async relative=>{
 const file=fileURLToPath(new URL(relative,import.meta.url))
 if(!fs.existsSync(file))return null
 return import(new URL(relative,import.meta.url).href)
}
const modelKnowledgeModule=await optionalStudioModule('./lib/model-knowledge.mjs')
const sharedLearningModule=await optionalStudioModule('./lib/shared-learning.mjs')
const combinationGuideModule=await optionalStudioModule('./lib/combination-guide.mjs')
const galleryHistoryModule=await optionalStudioModule('./lib/gallery-history.mjs')
const galleryRecallModule=await optionalStudioModule('./lib/gallery-recall.mjs')
const familyGraphsModule=await optionalStudioModule('./lib/family-graphs.mjs')
const pixelExecutorModule=await optionalStudioModule('./lib/pixel-executor.mjs')
const autoMaskModule=await optionalStudioModule('./lib/auto-mask.mjs')
const FAMILY_ROUTE=Symbol('studioFamilyRoute')
const DAILY_TOPICS=new Set(['portrait','fashion','film','anime','landscape','still-life','general'])
const DAILY_ARCHIVE_ID=/^[0-9a-f]{64}$/
function modelRoots(root){
 const file=path.join(root,'model-roots.json')
 if(!fs.existsSync(file))return null
 let data
 try{data=read(file)}catch{throw Error('模型根配置不是有效的 JSON')}
 if(!data||typeof data!=='object'||Array.isArray(data))throw Error('模型根配置必须是 {base:[],lora:[]} 对象')
 if(Object.keys(data).some(key=>!['base','lora'].includes(key))||!['base','lora'].every(key=>Array.isArray(data[key])))throw Error('模型根配置只接受 base 与 lora 目录数组')
 if(['base','lora'].some(key=>data[key].some(dir=>typeof dir!=='string'||!dir.trim()||dir.includes('\0'))))throw Error('模型根目录必须是非空路径字符串')
 return Object.fromEntries(['base','lora'].map(kind=>[kind,data[kind].map(dir=>path.resolve(root,dir))]))
}
function validSelection(selection){
 if(selection===null)return true
 if(!selection||typeof selection!=='object'||Array.isArray(selection))return false
 if(Object.keys(selection).some(key=>!['baseId','loras'].includes(key))||typeof selection.baseId!=='string'||!selection.baseId)return false
 if(!Array.isArray(selection.loras))return false
 const ids=new Set()
 return selection.loras.every(item=>{
  if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).some(key=>!['id','strength'].includes(key)))return false
  if(typeof item.id!=='string'||!item.id||ids.has(item.id)||item.id===selection.baseId)return false
  if(typeof item.strength!=='number'||!Number.isFinite(item.strength)||item.strength<-20||item.strength>20)return false
  ids.add(item.id);return true
 })
}
const cloneSelection=selection=>selection===null?null:structuredClone(selection)
const sameSelection=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
// Decode valid percent escapes without letting one malformed sequence hide a
// path elsewhere in the string. Every replacement shrinks the text, so this
// terminates for arbitrary nesting depth.
const pathText=value=>{
 let text=value
 while(true){
  let changed=false
  const next=text.replace(/%[0-9a-f]{2}/gi,match=>{
   try{const decoded=decodeURIComponent(match);changed=true;return decoded}catch{return match}
  })
  if(!changed)break
  text=next
 }
 return text
}
const modelPathsFree=value=>{
 if(typeof value==='string'){
  const text=pathText(value)
  return !(
   /(?<![a-z0-9])[a-z]:[\\/]/i.test(text)||/(?:^|[^a-z0-9])\\\\[^\\\s]/.test(text)
   ||/[a-z][a-z0-9+.-]*:\/\//i.test(text)||/(?:^|[^a-z0-9])\/(?:[^\s/]+\/)+[^\s/]/.test(text)
   ||/(?:^|[\\/])\.\.[\\/]/.test(text))
 }
 if(!value||typeof value!=='object')return true
 return Object.values(value).every(modelPathsFree)
}
const MODEL_CLASSES=new Set(['CheckpointLoaderSimple','UNETLoader','LoraLoader','JosiaLoraStack'])
const EVIDENCE_KEYS=new Set(['baseId','loraId','verdict','weight','note','verified'])
function normalizeSelection(selection){
 return {baseId:selection.baseId,loras:selection.loras.map(({id,strength})=>({id,strength:strength===0?0:strength}))}
}
// 负面提示词只去掉首尾空白：计划里必须永远存一份（空串也存）。网页与 MCP 提交
// 生成时只发 {session, planId}，计划不存就等于把负面词静默丢掉。
function normalizeNegative(value){
 if(value===undefined||value===null)return ''
 if(typeof value!=='string')throw Error('负面提示词必须是字符串')
 if(value.includes('\0'))throw Error('提示词包含无效字符')
 const text=value.trim()
 if(text.length>16000)throw Error('请填写提示词，合计不超过 16000 字')
 return text
}
// 手动 LoRA 行（文件名 + 权重）规范化：权重必须落在原生链可执行的范围内，
// 启用标记与 'None' 占位行按原意保留（旧式 JosiaLoraStack 按行序对齐槽位）。
// 规范化后的行会随计划一起保存，planId 提交时再原样恢复，避免手动参数在
// 规划→提交链路丢失。
function normalizeManualLoras(value){
 if(value===undefined)return undefined
 if(!Array.isArray(value))throw Error('手动 LoRA 参数必须是数组')
 if(value.length>10)throw Error('手动 LoRA 参数最多 10 条')
 const rows=[]
 for(const item of value){
  if(!record(item))throw Error('手动 LoRA 参数格式无效')
  const name=typeof item.name==='string'?item.name.trim():''
  if(!name)continue
  if(name.includes('\0')||/^[\\/]/.test(name)||/^[a-z]:[\\/]/i.test(name)
   ||name.replaceAll('\\','/').split('/').some(part=>part==='..'))throw Error('LoRA 文件名无效')
  const raw=item.strength===undefined?item.weight:item.strength
  const strength=Number(raw===undefined?1:raw)
  if(!Number.isFinite(strength)||strength<-20||strength>20)throw Error('LoRA 权重必须在 -20 到 20 之间')
  // 保留调用方的启用标记与 'None' 占位行：旧式 JosiaLoraStack 槽位按行序对齐，
  // 丢掉占位行会让槽位数与请求行数不一致而报「槽位已变化」。
  rows.push({
   name,
   strength:strength===0?0:Number(strength.toFixed(6)),
   enabled:item.enabled!==false&&!/^none$/i.test(name),
  })
 }
 return rows
}
// Compare values including property presence and undefined, so a non-conforming
// service cannot add fields that JSON.stringify would simply omit.
function sameValue(a,b){
 if(Object.is(a,b))return true
 if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false
 if(Array.isArray(a)&&a.length!==b.length)return false
 const keysA=Object.keys(a),keysB=Object.keys(b)
 if(keysA.length!==keysB.length)return false
 return keysA.every(key=>Object.hasOwn(b,key)&&sameValue(a[key],b[key]))
}
function normalizeEvidence(value){
 if(value===undefined)return undefined
 if(!Array.isArray(value)||value.length>256)throw Error('模型实测证据必须是不超过 256 条的数组')
 return value.map((row,index)=>{
  if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).some(key=>!EVIDENCE_KEYS.has(key)))throw Error('模型实测证据第 '+(index+1)+' 条格式无效')
  if(typeof row.baseId!=='string'||!row.baseId||typeof row.loraId!=='string'||!row.loraId||typeof row.verdict!=='string'||!row.verdict.trim())throw Error('模型实测证据第 '+(index+1)+' 条缺少模型或结论')
  if(typeof row.weight!=='number'||!Number.isFinite(row.weight)||typeof row.verified!=='boolean')throw Error('模型实测证据第 '+(index+1)+' 条缺少实测权重或核验标记')
  if(row.note!==undefined&&typeof row.note!=='string')throw Error('模型实测证据第 '+(index+1)+' 条备注无效')
  return {baseId:row.baseId,loraId:row.loraId,verdict:row.verdict,weight:row.weight,verified:row.verified,...(row.note===undefined?{}:{note:row.note})}
 })
}
function record(value){
 return !!value&&typeof value==='object'&&!Array.isArray(value)
}
function normalizeDailyLearning(value){
 if(!record(value))return null
 const {strength,avoid,samples,reason,history}=value
 if(typeof strength!=='number'||!Number.isFinite(strength)||strength<-20||strength>20)return null
 if(!Array.isArray(avoid)||avoid.some(item=>typeof item!=='number'||!Number.isFinite(item)||item<-20||item>20))return null
 if(!Number.isSafeInteger(samples)||samples<0)return null
 if(typeof reason!=='string'||reason.length>500||!modelPathsFree(reason)||/[\x00-\x1f\x7f-\x9f]/.test(reason))return null
 if(!Array.isArray(history)||history.some(item=>!record(item)
  ||typeof item.strength!=='number'||!Number.isFinite(item.strength)||item.strength<-20||item.strength>20
  ||typeof item.score!=='number'||!Number.isFinite(item.score)||item.score<0||item.score>100
  ||typeof item.hardPass!=='boolean'))return null
 return {
  strength,avoid:[...avoid],samples,reason,
  history:history.map(item=>({strength:item.strength,score:item.score,hardPass:item.hardPass}))
 }
}
function safeKnowledgeText(value,limit){
 if(typeof value!=='string')return null
 const text=value.trim()
 if(text.length>limit||/[\x00-\x1f\x7f-\x9f]/.test(text)||!modelPathsFree(text))return null
 return text
}
function safeKnowledgeList(value,limit,itemLimit){
 if(!Array.isArray(value))return null
 const output=[]
 for(const item of value){
  if(output.length>=limit)break
  const text=safeKnowledgeText(item,itemLimit)
  if(text===null)return null
  if(text&&!output.includes(text))output.push(text)
 }
 return output
}
function normalizeKnowledge(value){
 if(!record(value))return null
 const role=safeKnowledgeText(value.role,64)
 const confidence=safeKnowledgeText(value.confidence,32)
 const labels=safeKnowledgeList(value.labels,16,64)
 const triggers=safeKnowledgeList(value.triggers,16,64)
 const source=safeKnowledgeList(value.source,12,160)
 if(role===null||confidence===null||!labels||!triggers||!source)return null
 if(!(value.min===null||typeof value.min==='number'&&Number.isFinite(value.min)))return null
 if(!(value.max===null||typeof value.max==='number'&&Number.isFinite(value.max)))return null
 if(typeof value.uses!=='number'||!Number.isFinite(value.uses)||value.uses<0)return null
 return {role,labels,triggers,min:value.min,max:value.max,source,uses:value.uses,confidence}
}
function normalizeSharedLearning(value){
 const normalized=normalizeDailyLearning(value)
 if(!normalized||normalized.samples<2)return null
 if(normalized.avoid.some(item=>Math.abs(item-normalized.strength)<1e-9))return null
 if(/(?:^|[^0-9a-f])[0-9a-f]{32,64}(?:[^0-9a-f]|$)/i.test(normalized.reason))return null
 return normalized
}
const COMBINATION_REFUSAL=Object.freeze([
 /(?<!不)(?:仅|只)(?:使用|保留|要|需|选|用)?(?:底模|基础模型)|(?<!不)(?:仅|只)?底模即可/iu,
 /(?:保持|维持)(?:当前|原有|默认|原样)(?:模型|选择|设置|搭配)|不要(?:改|更改|改变|修改)(?:模型|选择|执行图)|不要换模型|(?:无需|不要|不用)(?:组合|模型)?(?:建议|推荐)/iu,
 /(?:不要|不用|不加|不使用|不启用|禁用|关闭|排除|避免|去掉|拒绝|排斥|不需要|不想(?:要)?|别用|别加|无需|不添加|不采用)\s*(?:(?:任何|所有|额外|普通|新的|其他|多余|无关|专用|一般|基础|的)\s*)*(?:使用|添加|加入|启用|保留|采用|加|用|要|选|套用)?\s*(?:(?:任何|所有|额外|普通|新的|其他|多余|无关|专用|一般|基础|的)\s*)*(?:lora|适配器|adapter|组合建议|模型建议|模型组合|模型搭配|搭配建议|组合推荐|模型推荐)/iu,
 /(?:^|[^a-z])(?:only\s+(?:the\s+)?base(?:\s+model)?|base\s+only|(?:no|without|avoid|exclude|disable|skip|do\s+not|don['’]t)\s+(?:(?:any|all|extra|additional|ordinary|regular|unrelated|special(?:ized)?|dedicated|other|use|add|enable|apply|include|choose|recommend|suggest|the)\s+)*(?:(?:lora|adapter)s?|(?:combination\s+|model\s+|advisory\s+)*(?:guides?|suggestions?|recommendations?))|(?:do\s+not|don['’]t)\s+change\s+(?:the\s+)?model|keep\s+(?:the\s+)?default(?:\s+model)?)(?=$|[^a-z])/iu,
])
function explicitCombinationRefusal(prompt){
 if(typeof prompt!=='string'||!prompt.trim())return false
 const text=prompt.normalize('NFKC')
 return COMBINATION_REFUSAL.some(pattern=>pattern.test(text))
}
function sharedTechnicalAllowed(root){
 const file=path.join(root,'studio-learning.json')
 if(!fs.existsSync(file))return true
 try{
  const config=read(file)
  if(!record(config))return false
  return config.shareTechnical===undefined?true:config.shareTechnical===true
 }catch{return false}
}
function acceleratorModel(model){
 const role=typeof model?.knowledge?.role==='string'?model.knowledge.role:''
 const tags=Array.isArray(model?.tags)?model.tags:[]
 return /加速|accelerator/i.test(role)||tags.some(tag=>typeof tag==='string'&&/加速组件|accelerator/i.test(tag))
}
function normalizeCombinationGuide(value,models,selection){
 if(!record(value)||Object.keys(value).some(key=>!['baseId','loras','basis','advisory'].includes(key)))return null
 if(value.advisory!==true||typeof value.baseId!=='string')return null
 const base=models.find(model=>model?.id===value.baseId&&model.kind==='base'&&model.available===true)
 if(!base)return null
 if(selection&&typeof selection.baseId==='string'){
  const selected=models.find(model=>model?.id===selection.baseId&&model.kind==='base')
  if(selected&&selected.family!==base.family)return null
 }
 if(!Array.isArray(value.loras)||value.loras.length<1||value.loras.length>2)return null
 const basis=safeKnowledgeText(value.basis,1000)
 if(!basis)return null
 const seen=new Set()
 const loras=[]
 for(const item of value.loras){
  if(!record(item)||Object.keys(item).some(key=>!['id','strength','reason'].includes(key)))return null
  if(typeof item.id!=='string'||seen.has(item.id)||item.id===base.id)return null
  const model=models.find(candidate=>candidate?.id===item.id&&candidate.kind==='lora'&&candidate.available===true)
  if(!model||model.family!==base.family||acceleratorModel(model))return null
  const strength=item.strength===null?null:item.strength
  if(strength!==null&&(typeof strength!=='number'||!Number.isFinite(strength)||strength<-20||strength>20))return null
  const reason=safeKnowledgeText(item.reason,500)
  if(!reason)return null
  seen.add(item.id)
  loras.push({id:model.id,strength:strength===0?0:strength,reason,name:model.name})
 }
 return {baseId:base.id,baseName:base.name,loras,basis,advisory:true}
}
function safeDailySelection(value){
 if(value===null)return {ok:true,value:null}
 if(!record(value)||typeof value.baseId!=='string'||!DAILY_ARCHIVE_ID.test(value.baseId)||!Array.isArray(value.loras))return {ok:false}
 const ids=new Set(),loras=[]
 for(const item of value.loras){
  if(!record(item)||typeof item.id!=='string'||!DAILY_ARCHIVE_ID.test(item.id)||item.id===value.baseId||ids.has(item.id)
   ||typeof item.strength!=='number'||!Number.isFinite(item.strength)||item.strength<-20||item.strength>20)return {ok:false}
  ids.add(item.id);loras.push({id:item.id,strength:item.strength===0?0:item.strength})
 }
 return {ok:true,value:{baseId:value.baseId,loras}}
}
function dailyImageId(image){
 if(!record(image))return null
 const value=image.image_id??image.imageId??image.id
 return typeof value==='string'&&value?value:null
}
function attachDailyBest(rows,state,jobs){
 if(!Array.isArray(rows)||!rows.length||!record(state)||state.version!==1||!record(state.tasks)||!Array.isArray(jobs))return rows
 const candidates=new Map()
 for(const task of Object.values(state.tasks)){
  if(!record(task)||!record(task.best)||!Array.isArray(task.rounds))continue
  const best=task.best
  if(typeof task.taskId!=='string'||!task.taskId||!Number.isSafeInteger(best.round)||best.round<0
   ||typeof best.imageId!=='string'||!best.imageId||!Number.isSafeInteger(best.seed)
   ||best.seed<0||best.seed>4294967292)continue
  const id='daily-'+createHash('sha256').update(`${task.taskId}:${best.round}:${best.imageId}`).digest('hex').slice(0,32)
  const list=candidates.get(id)??[]
  list.push({task,best});candidates.set(id,list)
 }
 return rows.map(row=>{
  if(!record(row)||typeof row.id!=='string')return row
  const matches=candidates.get(row.id)
  if(!matches||matches.length!==1)return row
  const {task,best}=matches[0]
  if(row.projectId!==task.projectId||row.workflowId!==task.workflowId||row.round!==best.round)return row
  const round=task.rounds[best.round]
  if(!record(round)||round.imageId!==best.imageId||typeof round.jobId!=='string'||!round.jobId)return row
  if(Number.isSafeInteger(round.seed)&&round.seed!==best.seed)return row
  const snapshot=task.planSnapshot
  if(!record(snapshot)||typeof snapshot.hash!=='string'||!snapshot.hash)return row
  const job=jobs.find(item=>item?.id===round.jobId)
  if(!record(job)||job.workflowHash!==snapshot.hash||!Array.isArray(job.images))return row
  const image=job.images.find(item=>dailyImageId(item)===best.imageId)
  if(!image||Number.isSafeInteger(image.seed)&&image.seed!==best.seed)return row
  const spec=record(round.generationSpec)?round.generationSpec:null
  const specHas=spec?.modelSelectionPresent===true
  const jobHas=Object.hasOwn(job,'modelSelection')
  let selection=null
  if(jobHas)selection=job.modelSelection
  else if(specHas)selection=spec.modelSelection===undefined?null:spec.modelSelection
  const safe=safeDailySelection(selection)
  let modelSelection=safe.ok?safe.value:null
  if(jobHas&&specHas){
   const specSafe=safeDailySelection(spec.modelSelection===undefined?null:spec.modelSelection)
   if(!specSafe.ok||!safe.ok||!sameSelection(safe.value,specSafe.value))modelSelection=null
  }
  return {...row,imageId:best.imageId,seed:best.seed,modelSelection}
 })
}
// P3 request fields belong to the same planner as category-pinned preferences.
// Dimensions are personal feedback only and never accepted on a render request.
function normalizeRequest(input){
 if(!record(input))throw Error('请求内容无效')
 if(input.dimensions!==undefined)throw Error('维度只用于用户反馈，不能用于规划或生成')
 const normalized={...input}
 delete normalized.effectivePrompt
 delete normalized.galleryGuide
 for(const key of ['width','height','steps']){
  if(Object.hasOwn(input,key)&&input[key]!==undefined)normalized[key]=normalizeRenderParameter(key,input[key])
 }
 if(Object.hasOwn(input,'category')){
  if(input.category===undefined)delete normalized.category
  else normalized.category=normalizeCategory(input.category)
 }
 if(Object.hasOwn(input,'family')){
  // 空串/空白与缺省同义（网页「自动」选项发的是 ''）：不能当成非法系列。
  if(input.family===undefined||(typeof input.family==='string'&&!input.family.trim()))delete normalized.family
  else normalized.family=normalizeFamily(input.family)
 }
 if(Object.hasOwn(input,'editSource')){
  if(input.editSource===undefined)delete normalized.editSource
  else normalized.editSource=normalizeEditSource(input.editSource)
 }
 // 手动 LoRA 在进入规划前统一规范化：直接提交（不带 planId）与按计划恢复
 // 必须拿到同一份行数据，否则原生链校验会因为缺 enabled 而拒绝。
 if(Object.hasOwn(input,'loras')&&input.loras!==undefined)normalized.loras=normalizeManualLoras(input.loras)
 familyPolicy(normalized.family,normalized.editSource)
 return normalized
}
const REVIEW_KEYS=new Set(['imageId','project','verdict','note','scope','category','dimensions'])
function normalizeReview(data){
 if(!record(data))throw Error('反馈内容无效')
 if(Object.keys(data).some(key=>!REVIEW_KEYS.has(key)))throw Error('反馈不接受机器评价、权限或额外字段')
 const normalized={...data}
 if(Object.hasOwn(data,'category')){
  if(data.category===undefined)delete normalized.category
  else normalized.category=normalizeCategory(data.category)
 }
 if(Object.hasOwn(data,'dimensions')){
  const dimensions=normalizeDimensions(data.dimensions)
  if(Object.keys(dimensions).length)normalized.dimensions=dimensions
  else delete normalized.dimensions
 }
 if(normalized.scope==='category'&&!normalized.category)throw Error('同类别反馈必须提供明确类别')
 return normalized
}
function modelSlotsOnly(entry,boundGraph){
 const targetsOf=slot=>slot.bind===undefined?[]:Array.isArray(slot.bind)?slot.bind:[slot.bind]
 const isModelTarget=target=>{
  const parts=String(target).split('.')
  const node=parts.length===3&&parts[1]==='inputs'?boundGraph[parts[0]]:null
  return !!(node&&MODEL_CLASSES.has(node.class_type))
 }
 const slots=[]
 for(const slot of entry.surface.inputs){
  const targets=targetsOf(slot)
  if(!targets.some(isModelTarget)){slots.push(structuredClone(slot));continue}
  // The P1 surface can merge equal fields from two loaders into a shared bind.
  // Once a model lock is applied those fields may differ and must be addressed
  // individually. Unrelated targets of a mixed slot stay user-controlled.
  const regular=targets.filter(target=>!isModelTarget(target))
  if(regular.length)slots.push({...structuredClone(slot),bind:regular.length===1?regular[0]:regular})
 }
  const names=new Set(slots.map(slot=>slot.name))
  // P1's inferred surface names repeated loader fields with node ids. A lock
  // can change their defaults, so keep only user-owned post-processing slots
  // from the template and project model fields directly from the bound graph.
  // Declared no-bind slots that target no model are preserved above.
  const originalNames=new Set(entry.surface.inputs.map(slot=>slot.name))
  const added=new Set()
 for(const [nodeId,node] of Object.entries(boundGraph)){
  if(!MODEL_CLASSES.has(node.class_type)||!node.inputs)continue
   for(const [key,value] of Object.entries(node.inputs)){
    if(value===undefined)continue
    // Connected sockets and nested metadata on model nodes are not writable
    // template variables; copy them through the bound graph unchanged.
    const linked=Array.isArray(value)&&value.length===2&&(typeof value[0]==='string'||typeof value[0]==='number')&&Number.isInteger(value[1])
    if(linked||!['string','number','boolean'].includes(typeof value))continue
   // Match the P1 LoRA stack names; configure() and describe() address those
   // fields through the template bind path. Other loader fields carry the node
   // id so two LoraLoader nodes can carry distinct strengths.
   let preferred=node.class_type==='LoraLoader'?`${key}_${nodeId}`:key
   if(node.class_type==='JosiaLoraStack'){
    const match=/^(lora_name_|lora_switch_|strength_model_|strength_clip_)([1-9]|10)$/.exec(key)
    if(match){
     const conventional=match[1].replace(/_$/,'')+'_'+match[2]
     if(originalNames.has(conventional)&&!added.has(conventional)){
      preferred=conventional
     }
    }
   }
   let name=preferred
   for(let n=2;names.has(name);n++)name=`${preferred}_${n}`
   names.add(name)
   added.add(name)
   slots.push({name,type:typeof value,default:structuredClone(value),bind:`${nodeId}.inputs.${key}`,label:'模型参数',required:false,group:'advanced'})
  }
 }
 return slots
}
function boundLoras(workflow){
 const report=inspectBindings(workflow)
 if(!report.ok)throw Error('最终提交图无法核验节点：'+report.blockers[0].message)
 return report.nodes.filter(node=>node.role==='lora').flatMap(node=>node.slots.map(slot=>({
  node:node.id,n:slot.slot,name:slot.name,enabled:slot.enabled,
  strength:Number(slot.strengthModel.toFixed(6)),min:-20,max:20
 })))
}
export function studio({
 root=ensureDataDir(),
 workflows=path.join(root,'workflows'),
 skills=path.join(os.homedir(),'.dsh','skills'),
 // 可选的本地素材库（图鉴索引 / 提示词库）。未配置环境变量时素材源静默关闭，不做任何磁盘探测。
 atlas=(process.env.ARTSENSE_ATLAS_DIR||'').trim(),
 bank=(process.env.ARTSENSE_PROMPT_BANK_DIR||'').trim(),
 client=new ComfyClient({baseUrl:resolveComfyUrl()}),
 service=client instanceof ComfyClient?localService:null,
 models,vision,visionOptions,researchOptions,discoveryOptions,iterationOptions,dshVision,
  modelKnowledge:knowledgeAdapter,sharedLearning:sharedLearningAdapter,combinationGuide:combinationGuideAdapter,
   gallery:galleryAdapter,galleryOptions,
   galleryHistory:galleryHistoryAdapter,galleryRecall:galleryRecallAdapter,
   galleryVerdicts:galleryVerdictsAdapter,gallerySetVerdict:gallerySetVerdictAdapter,
   familyGraphs:familyGraphsAdapter,familySource:familySourceAdapter,
   pixelExecutor:pixelExecutorAdapter,autoMask:autoMaskAdapter
}={}){
 const enrichModelsFn=typeof knowledgeAdapter?.enrichModels==='function'?knowledgeAdapter.enrichModels
  :typeof knowledgeAdapter==='function'?knowledgeAdapter
   :typeof modelKnowledgeModule?.enrichModels==='function'?modelKnowledgeModule.enrichModels:null
 const sharedLearningFn=typeof sharedLearningAdapter==='function'?sharedLearningAdapter
  :typeof sharedLearningModule?.sharedLearning==='function'?sharedLearningModule.sharedLearning:null
 const combinationGuideFn=typeof combinationGuideAdapter==='function'?combinationGuideAdapter
  :typeof combinationGuideModule?.combinationGuide==='function'?combinationGuideModule.combinationGuide:null
  const allowInjected=(adapter,module,key)=>{
   if(adapter===false)return null
   if(typeof adapter==='function')return adapter
   if(record(adapter)&&typeof adapter[key]==='function')return adapter[key]
   return typeof module?.[key]==='function'?module[key]:null
  }
  const galleryHistoryFn=allowInjected(galleryHistoryAdapter,galleryHistoryModule,'galleryHistory')
  const galleryRecallFn=allowInjected(galleryRecallAdapter,galleryRecallModule,'recallGallery')
  const galleryVerdictsFn=allowInjected(galleryVerdictsAdapter,galleryHistoryModule,'galleryVerdicts')
  const gallerySetVerdictFn=allowInjected(gallerySetVerdictAdapter,galleryHistoryModule,'setGalleryVerdict')
  const installFamilyGraphsFn=allowInjected(familyGraphsAdapter,familyGraphsModule,'installFamilyGraphs')
  const withFamilySourceFn=allowInjected(familyGraphsAdapter,familyGraphsModule,'withFamilySource')
  const uploadFamilySourceFn=allowInjected(familySourceAdapter,null,'uploadFamilySource')??uploadFamilySource
  // Batch 2: architecture-adaptive model binding + native LoraLoader chaining.
  const adaptWorkflowFn=adaptWorkflow
 const buildAutoMaskFn=typeof autoMaskAdapter==='function'?autoMaskAdapter
  :typeof autoMaskAdapter?.buildAutoMask==='function'?autoMaskAdapter.buildAutoMask
  :typeof autoMaskModule?.buildAutoMask==='function'?autoMaskModule.buildAutoMask:null
 const pixelInspectSource=typeof pixelExecutorAdapter?.inspectPixelInputs==='function'?pixelExecutorAdapter
  :typeof pixelExecutorModule?.inspectPixelInputs==='function'?pixelExecutorModule:null
 const inspectPixelInputsFn=pixelInspectSource?.inspectPixelInputs??null
 const attachPixelSource=typeof pixelExecutorAdapter?.attachPixelComposite==='function'?pixelExecutorAdapter
  :typeof pixelExecutorModule?.attachPixelComposite==='function'?pixelExecutorModule:null
 const attachPixelCompositeFn=attachPixelSource?.attachPixelComposite??null
 const sop=createSop({workspaceRoot:root,workbenchDir:workflows,quarantineDir:path.join(root,'trash')})
 sop.ensure()
 const file=path.join(root,'jobs.json')
 const jobs=fs.existsSync(file)?read(file):[]
 const save=()=>writeJsonAtomic(file,jobs)
 const memory=openMemory(root)
 recoverJobs(jobs,save)
 // An injected in-memory service is useful for tests and hosts that own their archive.
 // Otherwise roots only come from the explicit local model-roots.json; missing means off.
 let modelConfig=models===undefined?modelRoots(root):null
 // 只配底模目录或只配 LoRA 目录都是有效配置；只有"完全没有任何目录"才关闭模型服务。
 let configuredModels=modelConfig&&(modelConfig.base?.length||modelConfig.lora?.length)?modelConfig:null
 let modelService=models||null
 let modelsClosed=false
 let gallery=null
 let galleryApi=null
 let galleryClosed=false
 let galleryUnavailable=false
 let diskModelRoots=models===undefined&&configuredModels?configuredModels:null
 const modelActive=()=>!!modelService||!!configuredModels
 let familyInstallError=null
 if(fs.existsSync(path.join(root,'family23-enabled'))&&installFamilyGraphsFn){
  try{
   let installModels=[]
   try{if(modelActive())installModels=modelList()}catch{}
   installFamilyGraphsFn({workflows,models:installModels})
  }catch(e){familyInstallError=e}
 }
 // Vision providers and cloud authorization are trusted host configuration.
 // There is no route that can set or replace any of these options.
 // The documented test/host option is visionOptions. Requiring a complete
 // evaluate+latest pair avoids treating an incomplete object as a provider.
 const suppliedVision=record(vision)&&typeof vision.evaluate==='function'&&typeof vision.latest==='function'?vision:null
 let visionService=suppliedVision
 const visionClosed=()=>modelsClosed
 function ensureModels(){
  if(modelsClosed)throw Error('模型服务已关闭')
  if(!modelService){
   try{modelService=createModelService({root,roots:configuredModels})}
   catch{throw Error('模型服务暂不可用，无法读取或核验模型选择')}
  }
  return modelService
 }
 function publicModels(list){
  if(!Array.isArray(list))throw Error('模型服务返回了无效的模型档案')
  for(const item of list)if(!item||typeof item!=='object'||Array.isArray(item)
   ||typeof item.id!=='string'||!/^[0-9a-f]{64}$/.test(item.id)||typeof item.name!=='string'||!item.name
   ||!['base','lora'].includes(item.kind)||typeof item.family!=='string'||typeof item.available!=='boolean'
   ||item.sha256!==undefined&&item.sha256!==item.id||Object.hasOwn(item,'paths'))throw Error('模型服务返回了无效的模型档案')
  if(!modelPathsFree(list))throw Error('模型档案包含本机路径，已拒绝')
  return list
 }
 function modelList(){
  if(!modelService&&!configuredModels)return []
  try{return publicModels(ensureModels().list())}
  catch(e){
   if(typeof e?.message==='string'&&/^模型/.test(e.message)&&modelPathsFree(e.message))throw e
   throw Error('模型服务读取失败，无法核验模型选择')
  }
 }
 function displayedModels(){
  const list=displayModels(root,modelList())
  let rows=list
  if(enrichModelsFn){
   try{
    const enriched=enrichModelsFn(root,list)
    if(Array.isArray(enriched)&&enriched.length===list.length){
     const byId=new Map()
     for(const row of enriched)if(record(row)&&typeof row.id==='string')byId.set(row.id,row)
     rows=list.map(model=>{
      const knowledge=normalizeKnowledge(byId.get(model.id)?.knowledge)
      return knowledge?{...model,knowledge}:model
     })
    }
   }catch{}
  }
  // Author cards are a display-only overlay from the local author library.
  // Strip any reserved field supplied by a model service before attaching it.
  rows=rows.map(model=>{
   if(!record(model)||!Object.hasOwn(model,'authorCard'))return model
   const {authorCard:_ignored,...clean}=model
   return clean
  })
  try{
   const withAuthors=enrichAuthorModels(root,rows)
   if(!Array.isArray(withAuthors)||withAuthors.length!==rows.length)return rows
   const byId=new Map()
   for(const row of withAuthors)if(record(row)&&typeof row.id==='string')byId.set(row.id,row)
   return rows.map(model=>{
    const authorCard=byId.get(model.id)?.authorCard
    return authorCard?{...model,authorCard}:model
   })
  }catch{return rows}
 }
 function authorImage(key){
  try{
   return readAuthorImage(root,key,modelList())
  }catch{return null}
 }
 const verifiedFiles=new Map()
 async function verifyModelFiles({base,lora}){
  if(!diskModelRoots)return true
  const verified=async (root,file,id)=>{
   let handle
   try{
    const actual=await fs.promises.realpath(file)
    const rel=path.relative(await fs.promises.realpath(root),actual)
    if(!rel||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))return false
    handle=await fs.promises.open(actual,'r')
    const key=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':')
    const before=await handle.stat({bigint:true})
    if(!before.isFile()||before.size<8n)return false
    const cached=verifiedFiles.get(actual)
    if(cached?.stamp===key(before))return cached.hash===id
    const hash=createHash('sha256')
    for await(const bytes of handle.createReadStream({autoClose:false}))hash.update(bytes)
    const digest=hash.digest('hex')
    if(key(before)!==key(await handle.stat({bigint:true})))return false
    verifiedFiles.set(actual,{stamp:key(before),hash:digest})
    return digest===id
   }catch{return false}finally{if(handle)await handle.close().catch(()=>{})}
  }
  const present=async model=>{
   if(typeof model?.name!=='string'||!model.name||model.name.includes('\\')
    ||model.name.split('/').some(part=>!part||part==='.'||part==='..'))return false
   for(const root of diskModelRoots[model.kind]||[]){
    const resolved=path.resolve(root)
    const candidate=path.resolve(resolved,...model.name.split('/'))
    const relative=path.relative(resolved,candidate)
    if(!relative||relative.startsWith('..'+path.sep)||relative==='..'||path.isAbsolute(relative))continue
    if(fs.existsSync(candidate))return verified(resolved,candidate,model.id)
   }
   return false
  }
  return await present(base)&&await present(lora)
 }
 // P5 local discovery needs a positive byte count for each local LoRA. Public
 // model profiles do not include file sizes, so measure the configured local
 // model roots without exposing any path to discovery or tools.
 async function measureDiskModel(model){
  if(!diskModelRoots||!model||typeof model.kind!=='string'||typeof model.name!=='string'||!model.name||model.name.includes('\\'))return null
  const parts=model.name.split('/')
  if(parts.some(part=>!part||part==='.'||part==='..'))return null
  for(const rootDir of diskModelRoots[model.kind]||[]){
   try{
    const resolved=path.resolve(rootDir)
    const candidate=path.resolve(resolved,...parts)
    const relative=path.relative(resolved,candidate)
    if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))continue
    const actual=await fs.promises.realpath(candidate)
    const realRoot=await fs.promises.realpath(resolved)
    const inside=path.relative(realRoot,actual)
    if(!inside||inside==='..'||inside.startsWith('..'+path.sep)||path.isAbsolute(inside))continue
    const stat=await fs.promises.stat(actual)
    if(stat.isFile()&&Number.isSafeInteger(stat.size)&&stat.size>0)return stat.size
   }catch{}
  }
  return null
 }
 async function scanModels(){
  if(!modelService&&!configuredModels)throw Error('未显式配置完整的模型根目录，禁止扫描本机')
  let result
  try{result=await ensureModels().scan()}
  catch(e){throw Error('模型扫描或档案更新失败，请查看模型库状态')}
  if(!result||typeof result!=='object'||Array.isArray(result)
   ||!Array.isArray(result.models)||!Array.isArray(result.warnings)
   ||!result.warnings.every(warning=>typeof warning==='string')
   ||!modelPathsFree(result))throw Error('模型服务返回了无效的扫描结果')
  // 渐进扫描：扫描接口先返回"已入库"的模型（可能带 provisional 标记），
  // 后台继续算 SHA-256；前端可用 scan 进度与 provisional 条目展示实时进度。
  const scan=record(result.scan)?{
   scanning:result.scan.scanning===true,phase:String(result.scan.phase||'idle'),
   files:Number(result.scan.files)||0,hashed:Number(result.scan.hashed)||0,cached:Number(result.scan.cached)||0,
   total:Number(result.scan.total)||0,done:Number(result.scan.done)||0,percent:Number(result.scan.percent)||0,
  }:null
  return {models:publicModels(result.models),warnings:[...result.warnings],...(scan?{scan}:{}),scanning:scan?.scanning===true}
 }
 function modelScanState(){
  if(!modelService&&!configuredModels)return null
  try{
   const state=ensureModels().scanState?.()
   return record(state)?state:null
  }catch{return null}
 }
 // 目录配置变更后重读 model-roots.json：丢弃旧模型服务缓存，下一次访问按新目录重建，
 // 无需重启工作台；注入的模型服务由宿主管理，保持不动。
 function reloadModelRoots(){
  if(models!==undefined)return
  try{modelService?.close?.()}catch{}
  modelService=null
  try{modelConfig=modelRoots(root)}catch{modelConfig=null}
  // 与启动时同一条口径：只配一类目录也算已配置（B-04.3）。
  configuredModels=modelConfig&&(modelConfig.base?.length||modelConfig.lora?.length)?modelConfig:null
  diskModelRoots=configuredModels
  verifiedFiles.clear()
 }
 // 作品目录变更后释放旧画廊实例，下一次访问按新配置重建。
 function resetGalleryRuntime(){
  try{gallery?.close?.()}catch{}
  gallery=null
  galleryUnavailable=false
 }
  let upEngine,upLoading
  let v2Runtime
  function close(){
   if(modelsClosed)return
   upEngine?.close()
   v2Runtime?.close()
   modelsClosed=true
   try{
    const pending=galleryApi?.close?.()
    if(pending&&typeof pending.catch==='function')pending.catch(()=>{})
   }catch{}
   discovery?.close?.()
   research?.close()
   iteration?.close?.()
   if(modelService&&typeof modelService.close==='function')modelService.close()
  }
  function discoverClosed(){
   if(!modelsClosed)close()
   return discovery?.whenClosed?.() ?? Promise.resolve({closed:true})
  }
 function trustedVision(){
  if(visionClosed())throw Error('视觉服务已关闭')
  if(!visionService){
   visionService=createVision({root,...(visionOptions||{})})
  }
  if(typeof visionService.evaluate!=='function'||typeof visionService.latest!=='function')throw Error('视觉服务不可用')
  return visionService
 }
 function publicAssessment(value){
  if(!record(value))throw Error('视觉服务返回了无效的评价结果')
  if(!['evaluated','unavailable','skipped'].includes(value.status)
   ||!['local','cloud','none'].includes(value.source)||!record(value.scores)
   ||!Array.isArray(value.observations)||value.observations.some(item=>typeof item!=='string'))throw Error('视觉服务返回了无效的评价结果')
  const keys=Object.keys(value.scores)
  if(value.status==='evaluated'){
   if(keys.length!==VISION_DIMENSIONS.length||keys.some(key=>!VISION_DIMENSIONS.includes(key))
    ||!VISION_DIMENSIONS.every(key=>typeof value.scores[key]==='number'&&Number.isFinite(value.scores[key])&&value.scores[key]>=0&&value.scores[key]<=1)
    ||!['local','cloud'].includes(value.source))throw Error('视觉服务返回了无效的评分')
  }else if(keys.length||value.source!=='none')throw Error('视觉服务返回了无效的不可用状态')
  const scores={}
  if(value.status==='evaluated')for(const key of VISION_DIMENSIONS)scores[key]=value.scores[key]
  return {status:value.status,source:value.source,scores,observations:[...value.observations]}
 }
 function completedArtifact(input){
  if(!record(input))throw Error('请核对作品编号、项目与操作')
  const {project,imageId}=input
  if(typeof imageId!=='string'||!imageId.trim())throw Error('作品编号无效')
  if(project!==undefined&&(typeof project!=='string'||!project.trim()))throw Error('请提供作品所属项目')
  const wanted=projectName(project===undefined?'studio':project)
  const owned=jobs.filter(job=>Array.isArray(job.images)&&job.images.some(a=>a.image_id===imageId)
   &&wanted===projectName(job.project||'studio'))
  if(owned.length!==1)throw Error('该项目中没有此已完成作品')
  const j=owned[0]
  if(!Number.isFinite(j.end)||j.error!==undefined||j.uncertain===true
   ||typeof j.project!=='string'||!j.project.trim())throw Error('该项目中没有此已完成作品')
  const a=j.images.find(a=>a.image_id===imageId)
  if(!a)throw Error('该项目中没有此已完成作品')
  return {j,a,project:wanted}
 }
 function visionFailure(error,fallback){
  if(typeof error?.message==='string'&&/^视觉/.test(error.message)&&modelPathsFree(error.message))return error
  return Error(fallback)
 }
 function readVision(input){
  const scope=completedArtifact(input)
  let value
  try{value=trustedVision().latest({imageId:input.imageId,project:scope.project})}
  catch(e){throw visionFailure(e,'视觉评价读取失败')}
  if(value===undefined||value===null)return {assessment:null}
  return {assessment:publicAssessment(value)}
 }
 async function evaluateVision(input={}){
  if(!record(input)||Object.keys(input).some(key=>!['project','imageId','mode','requested'].includes(key)))throw Error('视觉评价参数无效')
  if(input.mode!==undefined&&!['daily','experiment'].includes(input.mode))throw Error('视觉评价模式无效')
  if(input.requested!==undefined&&typeof input.requested!=='boolean')throw Error('requested 必须是布尔值')
  const scope=completedArtifact(input)
  let loaded=false,bytes,mime
  const loadImage=async()=>{
   if(loaded)return {bytes,mime}
   loaded=true
   const a=sop.resolveArtifactImage(scope.a)
   mime=a.mime||{'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp'}[path.extname(a.path).toLowerCase()]
   if(!/^image\/[a-z0-9.+-]+$/i.test(mime))throw Error('作品格式不可评价')
   bytes=await fs.promises.readFile(a.path)
   return {bytes,mime}
  }
  const mode=input.mode||'experiment'
  let answer
  try{
   answer=await trustedVision().evaluate({
    imageId:input.imageId,project:scope.project,mode,requested:input.requested===true,loadImage,
   })
  }catch(e){throw visionFailure(e,'视觉评价暂不可用，个人反馈不受影响')}
  return publicAssessment(answer)
 }
 async function visionRoute(data){
  if(!record(data)||Object.keys(data).some(key=>!['project','imageId','action'].includes(key)))throw Error('视觉接口只接受 project、imageId、action')
  if(!['read','evaluate'].includes(data.action))throw Error('视觉接口只支持 read 或 evaluate')
  if(data.action==='read')return readVision(data)
  return {assessment:await evaluateVision({project:data.project,imageId:data.imageId,mode:'daily',requested:true})}
 }
 function modelChoice(graph,prompt,selection,evidence){
  if(!modelActive())throw Error('模型服务未启用')
  const inputs=modelsSafe(graph,evidence)
  const given=structuredClone(inputs.graph)
  let chosen
  try{chosen=ensureModels().choose({graph:given,prompt,selection:selection===null?null:normalizeSelection(selection),evidence})}
  catch(e){
   if((e?.name==='BindingError'||e?.name==='ModelServiceError')
    &&typeof e.message==='string'&&modelPathsFree(e.message))throw Error(e.message)
   throw Error('模型服务核验失败，未改动或提交工作流')
  }
  if(!chosen||typeof chosen!=='object'||Array.isArray(chosen)
   ||Object.keys(chosen).some(key=>!['graph','selection','changes','reasons'].includes(key))
   ||!Object.hasOwn(chosen,'graph')||!chosen.graph||typeof chosen.graph!=='object'||Array.isArray(chosen.graph)
   ||!Array.isArray(chosen.changes)||!Array.isArray(chosen.reasons)||!chosen.reasons.every(reason=>typeof reason==='string')
   ||!chosen.reasons.length||!chosen.reasons.every(reason=>reason.trim()&&modelPathsFree(reason))
   ||!modelPathsFree(chosen.changes))throw Error('模型服务返回了无效的绑定结果')
  if(selection!==null){
   if(chosen.selection===null||!validSelection(chosen.selection)||!sameValue(normalizeSelection(selection),chosen.selection))throw Error('模型服务没有原样返回锁定的模型选择')
   const expected=bindSelection({graph:inputs.graph,models:inputs.models,selection:normalizeSelection(selection)})
   if(!sameGraphChoices(expected.graph,chosen.graph)||!sameValue(expected.changes,chosen.changes))throw Error('模型服务返回的图与核验结果不一致，已拒绝')
  }else if(chosen.selection===null){
   if(chosen.changes.length||!sameGraphChoices(inputs.graph,chosen.graph))throw Error('模型服务在没有锁定选择时返回了图变更，已拒绝')
  }else{
   if(!validSelection(chosen.selection))throw Error('模型服务返回了无效的自动选择')
   const expected=bindSelection({graph:inputs.graph,models:inputs.models,selection:normalizeSelection(chosen.selection)})
   if(!sameGraphChoices(expected.graph,chosen.graph)||!sameValue(expected.changes,chosen.changes))throw Error('模型服务返回的图与核验结果不一致，已拒绝')
  }
  return chosen
 }
 function sameGraphChoices(graph,next){
  return sameValue(graph,next)
 }
 function modelsSafe(graph,evidence){
  if(graph===null||typeof graph!=='object'||Array.isArray(graph))throw Error('工作流图无效')
  if(evidence!==undefined&&!Array.isArray(evidence))throw Error('模型实测证据必须是数组')
  const models=modelList()
  return {graph,models}
 }
 function recommend(input){
  return memory.recommend(input,jobs,entries(),sop.loadRegistry().recipes)
 }
 function workflowBaseOf(workflowId,models){
  if(typeof workflowId!=='string'||!workflowId||!Array.isArray(models))return null
  const graph=workflowEntries().find(item=>item.id===workflowId)?.entry?.workflow
  let baseName=''
  if(record(graph)){
   for(const node of Object.values(graph)){
    if(!record(node)||!record(node.inputs))continue
    if(node.class_type==='CheckpointLoaderSimple'&&typeof node.inputs.ckpt_name==='string'){baseName=node.inputs.ckpt_name;break}
    if(node.class_type==='UNETLoader'&&typeof node.inputs.unet_name==='string'){baseName=node.inputs.unet_name;break}
   }
  }
  const normalized=baseName.replaceAll('\\','/')
  const matches=normalized?models.filter(model=>record(model)&&model.kind==='base'&&model.available===true
   &&typeof model.name==='string'&&model.name.replaceAll('\\','/')===normalized
   &&typeof model.family==='string'&&model.family&&model.family!=='unknown'):[]
  return matches.length===1?matches[0]:null
 }
 function workflowFamilyOf(workflowId,models){
  if(typeof workflowId!=='string'||!workflowId||!Array.isArray(models))return ''
  const base=workflowBaseOf(workflowId,models)
  if(base)return base.family
  if(/^(?:k2|krea2?)(?:$|[^a-z0-9])/i.test(workflowId))return 'krea2'
  if(/^moss(?:$|[^a-z0-9])/i.test(workflowId))return 'moss'
  if(/^studio23-qwen(?:$|[-_.])/i.test(workflowId))return 'qwen'
  if(/^studio23-fibo2(?:$|[-_.])/i.test(workflowId))return 'fibo2'
  if(/(?:^|[^a-z0-9])sdxl(?:$|[^a-z0-9])/i.test(workflowId))return 'sdxl'
  if(/(?:^|[^a-z0-9])sd15(?:$|[^a-z0-9])|(?:^|[^a-z0-9])sd1[._ -]?5(?:$|[^a-z0-9])/i.test(workflowId))return 'sd15'
  if(/(?:^|[^a-z0-9])flux(?:$|[^a-z0-9])/i.test(workflowId))return 'flux'
  return ''
 }
 function savedModelFrozenOf(workflowId){
  try{return readEntry(workflows,workflowId)?.meta?.savedConfig?.modelFrozen===true}
  catch{return false}
 }
 function verifyEditSource(value){
  const source=normalizeEditSource(value)
  if(source.source==='reference'){
   try{readFamilyReference(root,source.id)}
   catch{throw Error('参考素材未登记或已失效，请重新选择受信原图')}
   return source
  }
  if(source.source==='studio'){
   let image
   try{image=studioApi?.image?.(source.id)}catch{image=null}
   if(!record(image))throw Error('Studio 原图已失效或未登记，请重新选择受信原图')
   try{
    const bytes=Buffer.isBuffer(image.bytes)||image.bytes instanceof Uint8Array
     ?Buffer.from(image.bytes):fs.readFileSync(image.path)
    inspectImageBytes(bytes,typeof image.mime==='string'?image.mime:'')
   }catch{throw Error('Studio 原图不可读取或格式不受支持，请重新选择')}
   return source
  }
  let image
  try{image=galleryApi?.image?.(source.id)}catch{image=null}
  if(!record(image)||!Buffer.isBuffer(image.bytes)&&!(image.bytes instanceof Uint8Array)){
   throw Error('图库原图已失效或未登记，请重新选择受信原图')
  }
  try{
   inspectImageBytes(image.bytes,typeof image.mime==='string'?image.mime:'')
   if(createHash('sha256').update(image.bytes).digest('hex')!==source.id)throw Error('hash')
  }
  catch{throw Error('图库原图不可读取或格式不受支持，请重新选择')}
  return source
 }
 function chooseFamilyRoute({input,models,templates,evidence,jobs,galleryRows,existingWorkflow}){
  const requested=input.family
  const editing=!!input.editSource
  const studioTemplates=templates.filter(item=>item?.ready&&isFamilyWorkflow(item.id))
  if(!requested&&!editing&&!studioTemplates.length)return null
  if(!requested&&!editing&&input.workflow&&!isFamilyWorkflow(input.workflow))return null
  let existing=null
  if(input.workflow){
   existing=templates.find(item=>item.id===input.workflow)||null
   if(!existing)throw Error('指定工作流不存在或不可用')
   const family=templateFamily(existing,models)||workflowFamilyOf(existing.id,models)
   if(requested&&family&&family!==input.family){
    throw Error(`指定工作流属于 ${family}，与所选 ${input.family} 系列不一致`)
   }
  }
  let choice=chooseFamilyPlan({
   templates,models,input,prompt:input.prompt||'',evidence,jobs,galleryRows,
   explicitEvidence:Array.isArray(input.evidence)?input.evidence:[],
   existingWorkflow:existingWorkflow||'',
   accel:normalizeAccelIntent(input.accel),
  })
  if(!choice&&existing&&requested){
   const family=workflowFamilyOf(existing.id,models)||templateFamily(existing,models)
   if(family===requested){
    choice={family:requested,workflow:existing.id,hash:existing.hash,selection:null,baseId:null,source:'default',
     reasons:['保留用户显式指定的同系列旧模板，不自动替换工作流。'],summary:{positive:0,negative:0,net:0},score:0}
   }
  }
  if(!choice){
   if(requested)throw Error(familyInstallError
    ?`${input.family} 系列模板初始化失败，请检查工作流目录`
    :`暂无可用 ${input.family} 系列模板，请先启用或按系列搭建`)
   if(editing)throw Error('暂无可用原图编辑系列模板，请先启用 Qwen 或 FIBO2 模板')
   return null
  }
  if(modelActive()&&!choice.baseId){
   throw Error(`${choice.family} 系列没有可用底模，请检查模型库`)
  }
  // 统一补齐加速/步数结论：网页预览与 MCP 规划读到同一份标签，避免
  // 一边显示 Turbo、另一边按普通步数执行。
  if(choice&&choice.acceleration===undefined){
   try{
    const template=templates.find(item=>item.id===choice.workflow)
    const state=templateAcceleration({template:{id:choice.workflow,entry:template?.entry},models:modelList()})
    choice.accelerated=state.accelerated
    choice.acceleration=state.acceleration
    choice.steps=choice.steps??state.steps
   }catch{}
  }
  return choice
 }
 function firstString(...values){
  for(const value of values){
   if(typeof value==='string'&&value.trim())return value.trim()
  }
  return ''
 }
 function mergeLocalEditBlockers(...groups){
  const blockers=[],seen=new Set()
  for(const group of groups){
   for(const item of Array.isArray(group)?group:[]){
    if(!record(item)||typeof item.code!=='string')continue
    const key=[item.code,item.field??'',item.message??''].join('\0')
    if(seen.has(key))continue
    seen.add(key);blockers.push(item)
   }
  }
  return blockers
 }
 const LOCAL_EDIT_FAMILIES=new Set(['krea2','moss','qwen','fibo2'])
 const LOCAL_EDIT_BACKBONE_FAMILIES=new Set(['krea2','moss'])
 const LOCAL_MASK_POLARITIES=new Set(['white_edit','black_edit'])
 const PIXEL_DIGEST=/^[a-f0-9]{64}$/
 const AUTO_MASK_MIN_CONFIDENCE=0.75
 const AUTO_MASK_SUMMARY_KEYS=new Set(['target','confidence','coverage','featherPx'])
 const AUTO_TARGET_MAX_LENGTH=48
 const AUTO_TARGET_CHINESE_MAX=24
 const AUTO_TARGET_ALLOWED=/^[\p{L}\p{N} _-]+$/u
 const AUTO_TARGET_HAS_CHINESE=/[\u3400-\u9fff]/u
 const AUTO_TARGET_SCHEME=/^[a-z][a-z0-9+.-]*:/i
 const LOCAL_EDIT_STORED_KEYS=new Set([
  'family','editSource','mask','width','height','imageDigest','maskDigest','parentImageId',
  'strategy','outsidePreservation','exactOutside','degraded','blocked','requiresConfirmation',
  'maskPolarity','workflowId','workflowHash','autoRegion',
 ])
 function positiveDimension(value){
  return Number.isSafeInteger(value)&&value>0&&value<=100000?value:null
 }
 function normalizeAutoTarget(value){
  if(value===undefined||value===null||value==='')return ''
  if(typeof value!=='string')throw Error('target 请填写简短英文或中文物体名。')
  const text=value.trim().normalize('NFC')
  if(!text)return ''
  if(text.length>AUTO_TARGET_MAX_LENGTH
   ||(AUTO_TARGET_HAS_CHINESE.test(text)&&text.length>AUTO_TARGET_CHINESE_MAX)
   ||!AUTO_TARGET_ALLOWED.test(text)||AUTO_TARGET_SCHEME.test(text)
   ||text.includes('..'))throw Error('target 请填写简短英文或中文物体名。')
  return text
 }
 function normalizeAutoRegion(value,minConfidence=0){
  if(!record(value)||Object.keys(value).some(key=>!AUTO_MASK_SUMMARY_KEYS.has(key)))return null
  if(typeof value.target!=='string'||value.target.length>80
   ||/[\u0000-\u001f\u007f-\u009f\\/]/.test(value.target))return null
  const {confidence,coverage,featherPx}=value
  if(typeof confidence!=='number'||!Number.isFinite(confidence)||confidence<minConfidence||confidence>1)return null
  if(typeof coverage!=='number'||!Number.isFinite(coverage)||coverage<0||coverage>1)return null
  if(typeof featherPx!=='number'||!Number.isFinite(featherPx)||featherPx<0||featherPx>100)return null
  return {target:value.target.trim(),confidence,coverage,featherPx}
 }
 function normalizeAutoMaskResult(value){
  if(!record(value))return null
  const mask=normalizeLocalMask(value.mask)
  if(mask.missing||mask.untrusted||mask.invalid)return null
  if(mask.value.source!=='reference'||mask.value.polarity!=='white_edit'
   ||!/^[a-f0-9]{64}\.png$/.test(mask.value.id))return null
  if(typeof value.imageDigest!=='string'||!PIXEL_DIGEST.test(value.imageDigest))return null
  const summary=normalizeAutoRegion(value.summary)
  if(!summary)return null
  return {mask:mask.value,imageDigest:value.imageDigest,summary}
 }
 function blockedLocalEdit(blockers,executionAvailable=!!attachPixelCompositeFn){
  const list=mergeLocalEditBlockers(blockers)
  return {
   ok:false,blocked:true,submitted:false,kind:'local-edit',
   strategy:'pixel_composite',
   requirements:{originalPrompt:false,rewrittenPrompt:false,imageReference:true,mask:true,maskNodes:true},
   capabilities:null,blockers:list,missing:list,plan:null,preserved:{},
   execution:{required:'pixel_composite',available:executionAvailable},
  }
 }
 function rejectClientInjection(input){
  if(!record(input))return
  for(const key of ['localEdit','preservation','renderRecord','decision','autoRegion']){
   if(Object.hasOwn(input,key))throw Error('局部编辑计划与记录只能由服务端 prepare 签发，禁止直接提交')
  }
  if(record(input.revision)){
   for(const key of ['localEdit','preservation','renderRecord','decision','autoRegion']){
    if(Object.hasOwn(input.revision,key))throw Error('局部编辑计划与记录只能由服务端 prepare 签发，禁止直接提交')
   }
  }
 }
 function localEditRequested(input){
  if(!record(input))return false
  const revision=record(input.revision)?input.revision:{}
  if(revision.kind==='local-edit'||input.kind==='local-edit'
   ||Object.hasOwn(input,'mask')||Object.hasOwn(revision,'mask')
   ||input.autoMask===true)return true
  return classifyEditIntent(input).kind==='local-edit'
 }
 function safeLocalEditMessage(error,fallback){
  const message=typeof error?.message==='string'?error.message.trim():''
  if(!message||message.length>400||/[\u0000-\u001f\u007f-\u009f]/.test(message)
   ||/[\\/]/.test(message)||/^[a-z]:/i.test(message)||/studio-(?:edit|mask)-/i.test(message))return fallback
  return message
 }
 function normalizeLocalEditSource(value){
  if(value===undefined||value===null||value==='')return {missing:true}
  if(!record(value)||Object.keys(value).some(key=>key!=='source'&&key!=='id'))return {invalid:true}
  try{return {value:verifyEditSource({source:value.source,id:value.id})}}
  catch{return {invalid:true}}
 }
 function normalizeLocalMask(value){
  if(value===undefined||value===null||value==='')return {missing:true}
  if(!record(value)||Object.keys(value).some(key=>!['source','id','polarity','width','height'].includes(key))){
   return {invalid:true}
  }
  if(!['studio','gallery','reference'].includes(value.source))return {invalid:true}
  let source
  try{source=verifyEditSource({source:value.source,id:value.id})}
  catch{return {untrusted:true}}
  const polarity=value.polarity===undefined?'white_edit':value.polarity
  if(!LOCAL_MASK_POLARITIES.has(polarity))return {invalid:true}
  let width,height
  if(Object.hasOwn(value,'width')){
   width=positiveDimension(value.width)
   if(width===null)return {invalid:true}
  }
  if(Object.hasOwn(value,'height')){
   height=positiveDimension(value.height)
   if(height===null)return {invalid:true}
  }
  return {
   value:{source:source.source,id:source.id,polarity},
   ...(width===undefined?{}:{width}),...(height===undefined?{}:{height}),
  }
 }
 function findParentJob(imageId){
  if(typeof imageId!=='string'||!imageId)return null
  const job=jobs.find(candidate=>Array.isArray(candidate?.images)
   &&candidate.images.some(image=>image?.image_id===imageId))
  if(!job)return null
  const image=job.images.find(image=>image?.image_id===imageId)??null
  return {job,image,actual:image?.renderRecord??job.renderRecord??null}
 }
 function localEditFamily(input,parent,blockers){
  // '' 与 undefined 同义：网页「自动」选项就是空串，语义是"由后端按本机
  // 可用性选系列"，不能当成非法值。
  const requested=typeof input.family==='string'?input.family.trim():input.family
  if(requested!==undefined&&requested!==''){
   try{return normalizeFamily(requested)}
   catch{blockers.push({code:'family_invalid',field:'family',message:'family 必须是 krea2、moss、qwen 或 fibo2'});return ''}
  }
  if(typeof input.workflow==='string'&&input.workflow){
   const fromId=workflowFamilyOf(input.workflow,modelList())
   if(fromId)return normalizeFamily(fromId)
   try{
    const entry=workflowEntries().find(item=>item.id===input.workflow)
    const fromTemplate=entry?templateFamily(entry,modelList()):''
    if(fromTemplate)return normalizeFamily(fromTemplate)
   }catch{}
  }
  // parent.job.template 存的是模板 id（例如 studio23-moss），不是系列名：
  // 必须用与 input.workflow 相同的 workflowFamilyOf 解析，否则 normalizeFamily
  // 必然抛错被吞，父作品回退只剩 job.family 生效。
  const parentTemplate=typeof parent?.job?.template==='string'?parent.job.template:''
  const parentFamily=parent?.job?.family
   ||(parentTemplate?workflowFamilyOf(parentTemplate,modelList()):'')
  if(parentFamily){
   try{return normalizeFamily(parentFamily)}catch{}
  }
  if(parentTemplate&&!workflowFamilyOf(parentTemplate,modelList())){
   try{
    const entry=workflowEntries().find(item=>item.id===parentTemplate)
    const fromTemplate=entry?templateFamily(entry,modelList()):''
    if(fromTemplate)return normalizeFamily(fromTemplate)
   }catch{}
  }
  // 默认编辑系列下沉到这里：手动遮罩主路径（resolveLocalEditInput）与自动选区
  // （precheckAutoEdit）共用同一个默认优先级 input.family > workflow > parent > 本机优先级，
  // MCP 不传 family 时也不会再报 local_edit_family_required。
  // 显式指定了工作流却认不出系列时不能猜：那样会和用户锁定的模板冲突。
  if(typeof input.workflow==='string'&&input.workflow)return ''
  try{
   const preferred=defaultEditFamily({templates:workflowEntries(),models:modelList()})
   if(preferred?.family)return normalizeFamily(preferred.family)
  }catch{}
  return ''
 }
 function inspectCurrentLocalInputs(localEdit){
  if(!inspectPixelInputsFn)throw Error('局部编辑像素检查器不可用')
  const inspected=inspectPixelInputsFn({
   root,studio:studioApi,editSource:localEdit.editSource,
   mask:{source:localEdit.mask.source,id:localEdit.mask.id,polarity:localEdit.mask.polarity},
  })
  if(!record(inspected)||typeof inspected.then==='function')throw Error('局部编辑像素检查结果无效')
  const width=positiveDimension(inspected.width),height=positiveDimension(inspected.height)
  if(!width||!height||!PIXEL_DIGEST.test(inspected.imageDigest||'')||!PIXEL_DIGEST.test(inspected.maskDigest||'')){
   throw Error('局部编辑像素检查结果无效')
  }
  if(width!==localEdit.width||height!==localEdit.height){
   throw Error('局部编辑尺寸与真实图片不一致，请重新规划')
  }
  if(inspected.imageDigest!==localEdit.imageDigest||inspected.maskDigest!==localEdit.maskDigest){
   throw Error('局部编辑原图或遮罩摘要已变化，请重新规划')
  }
  return {width,height,imageDigest:inspected.imageDigest,maskDigest:inspected.maskDigest}
 }
 function validateStoredLocalEdit(value){
  if(!record(value))throw Error('方案中的局部编辑信息已损坏，请重新规划')
  if(Object.keys(value).some(key=>!LOCAL_EDIT_STORED_KEYS.has(key))){
   throw Error('方案中的局部编辑信息包含未允许字段，请重新规划')
  }
  let family
  try{family=normalizeFamily(value.family)}catch{throw Error('方案中的局部编辑系列已损坏，请重新规划')}
  if(!LOCAL_EDIT_FAMILIES.has(family))throw Error('方案中的局部编辑系列已损坏，请重新规划')
  let editSource,maskSource
  try{
   editSource=verifyEditSource(value.editSource)
   maskSource=verifyEditSource({source:value.mask?.source,id:value.mask?.id})
  }catch{throw Error('方案中的局部编辑来源已失效，请重新规划')}
  const polarity=value.mask?.polarity??'white_edit'
  if(!LOCAL_MASK_POLARITIES.has(polarity))throw Error('方案中的局部编辑遮罩极性已损坏，请重新规划')
  const width=positiveDimension(value.width),height=positiveDimension(value.height)
  if(!width||!height||!PIXEL_DIGEST.test(value.imageDigest||'')||!PIXEL_DIGEST.test(value.maskDigest||'')){
   throw Error('方案中的局部编辑尺寸或摘要已损坏，请重新规划')
  }
  if(value.parentImageId!==undefined
   &&(typeof value.parentImageId!=='string'||!value.parentImageId)){
   throw Error('方案中的局部编辑父作品已损坏，请重新规划')
  }
  if(value.parentImageId!==undefined
   &&(editSource.source!=='studio'||editSource.id!==value.parentImageId)){
   throw Error('方案中的局部编辑父作品与原图不一致，请重新规划')
  }
  let autoRegion
  if(Object.hasOwn(value,'autoRegion')){
   autoRegion=normalizeAutoRegion(value.autoRegion,AUTO_MASK_MIN_CONFIDENCE)
   if(!autoRegion)throw Error('方案中的自动选区参数已损坏，请重新规划')
  }
  return {
   ...structuredClone(value),family,
   editSource:{source:editSource.source,id:editSource.id},
   mask:{source:maskSource.source,id:maskSource.id,polarity},
   width,height,
   ...(autoRegion?{autoRegion}:{}),
  }
 }
 function verifyStoredLocalEditAgainstPlan(d,input,localEdit){
  const project=projectName(d.project||input.project||'studio')
  if(d.family!==undefined&&d.family!==localEdit.family)throw Error('方案中的局部编辑系列与计划不一致，请重新规划')
  if(d.editSource){
   if(d.editSource.source!==localEdit.editSource.source||d.editSource.id!==localEdit.editSource.id){
    throw Error('方案中的局部编辑原图与计划不一致，请重新规划')
   }
  }else if(!LOCAL_EDIT_BACKBONE_FAMILIES.has(localEdit.family)){
   throw Error('方案中的局部编辑原图与计划不一致，请重新规划')
  }
  if(localEdit.workflowId!==undefined&&localEdit.workflowId!==d.workflow){
   throw Error('方案中的局部编辑工作流与计划不一致，请重新规划')
  }
  if(localEdit.workflowHash!==undefined&&localEdit.workflowHash!==d.hash){
   throw Error('方案中的局部编辑工作流版本已变化，请重新规划')
  }
  if(localEdit.parentImageId){
   const parent=findParentJob(localEdit.parentImageId)
   if(!parent)throw Error('局部编辑的父作品已失效，请重新规划')
   if(projectName(parent.job.project||'studio')!==project)throw Error('局部编辑的父作品不属于该项目，请重新规划')
   const parentWidth=positiveDimension(parent.actual?.width??parent.actual?.requestedWidth)
   const parentHeight=positiveDimension(parent.actual?.height??parent.actual?.requestedHeight)
   if(parentWidth&&parentHeight&&(parentWidth!==localEdit.width||parentHeight!==localEdit.height)){
    throw Error('局部编辑尺寸与父作品不一致，请重新规划')
   }
  }
  if(localEdit.editSource.source==='studio'){
   const parent=findParentJob(localEdit.editSource.id)
   if(!parent)throw Error('局部编辑的 Studio 原图已失效，请重新规划')
   if(projectName(parent.job.project||'studio')!==project)throw Error('局部编辑原图不属于该项目，请重新规划')
  }
  inspectCurrentLocalInputs(localEdit)
  return localEdit
 }
 function resolveLocalEditInput(input,trustedAuto=null){
  const revision=record(input.revision)?input.revision:{}
  const blockers=[]
  const add=(code,field,message)=>blockers.push({code,field,message})
  const rawSource=input.editSource!==undefined?input.editSource:revision.editSource
  const explicitParent=revision.parentImageId!==undefined?revision.parentImageId:input.parentImageId
  const rawMask=input.mask!==undefined?input.mask:revision.mask
  const normalizedMask=normalizeLocalMask(rawMask)
  if(normalizedMask.missing)add('mask_required','mask','局部编辑需要已登记的同尺寸遮罩。')
  else if(normalizedMask.untrusted)add('mask_untrusted','mask','遮罩来源未登记或已失效，请重新选择受信遮罩。')
  else if(normalizedMask.invalid)add('invalid_mask','mask','遮罩只接受已登记来源、有效极性及正整数尺寸。')
  let source=normalizeLocalEditSource(rawSource)
  if(source.missing&&typeof explicitParent==='string'&&explicitParent.trim()){
   source=normalizeLocalEditSource({source:'studio',id:explicitParent.trim()})
  }
  if(source.missing){
   add('edit_source_required','editSource','局部编辑需要已登记的受信原图，或提供可推导原图的父作品编号。')
   add('original_image_required','editSource','局部编辑需要原图引用。')
  }else if(source.invalid||source.untrusted){
   add('edit_source_untrusted','editSource','原图来源未登记或不可读，请重新选择受信原图。')
  }
  let parentId=typeof explicitParent==='string'&&explicitParent.trim()?explicitParent.trim():undefined
  if(!parentId&&source.value?.source==='studio')parentId=source.value.id
  if(explicitParent!==undefined&&(typeof explicitParent!=='string'||!explicitParent.trim())){
   add('invalid_parent_image','revision.parentImageId','父作品编号无效。')
  }
  if(parentId&&source.value&&source.value.source!=='studio'){
   add('edit_source_parent_mismatch','revision.parentImageId','父作品编号只能搭配 Studio 原图，不能同时指定参考素材或图库原图。')
  }
  let parent=null
  if(parentId){
   parent=findParentJob(parentId)
   if(!parent)add('parent_image_not_found','revision.parentImageId','当前项目没有这张父作品，请重新选择。')
  }
  if(parent&&explicitParent&&source.value?.source==='studio'&&source.value.id!==parentId){
   add('edit_source_parent_mismatch','editSource','原图与父作品编号不一致，请重新选择。')
  }
  let project=input.project!==undefined?projectName(input.project):null
  if(parent){
   const parentProject=projectName(parent.job.project||'studio')
   if(project!==null&&project!==parentProject){
    add('project_mismatch','project','当前项目没有这张父作品，请切换到原项目。')
   }
   if(project===null)project=parentProject
  }
  if(project===null)project='studio'
  if(source.value?.source==='studio'&&!parent){
   add('parent_image_not_found','editSource','Studio 原图已失效，请重新选择受信原图。')
  }
  const family=localEditFamily(input,parent,blockers)
  if(!family){
   if(!blockers.some(item=>item.code==='family_invalid')){
    add('local_edit_family_required','family','局部编辑必须明确选择 krea2、moss、qwen 或 fibo2 系列。')
   }
  }else if(!LOCAL_EDIT_FAMILIES.has(family)){
   add('image_edit_unsupported','editSource',`${family} 系列不接受原图局部编辑，请选择 Krea2、MOSS、Qwen 或 FIBO2。`)
  }
  const instruction=firstString(revision.instruction,input.instruction,input.prompt)
  if(!instruction)add('instruction_required','revision.instruction','请说明局部修改内容。')
  const rewrittenPrompt=firstString(revision.rewrittenPrompt,input.rewrittenPrompt)
  const finalPrompt=rewrittenPrompt||instruction
  if(!inspectPixelInputsFn||!attachPixelCompositeFn){
   add('local_edit_executor_unavailable','workflow.maskExecutor','当前缺少局部编辑像素执行器，未签发计划。')
  }
  if(!input.workflow&&LOCAL_EDIT_FAMILIES.has(family)
   &&fs.existsSync(path.join(root,'family23-enabled'))&&installFamilyGraphsFn){
   const needed=['studio23-'+family]
   if(needed.some(id=>!fs.existsSync(path.join(workflows,id+'.json')))){
    try{installFamilyGraphsFn({workflows,models:modelList()});familyInstallError=null}
    catch(error){familyInstallError=error}
   }
  }
  let inspected=null
  if(!blockers.length){
   try{
    inspected=inspectPixelInputsFn({
     root,studio:studioApi,editSource:source.value,
     mask:{source:normalizedMask.value.source,id:normalizedMask.value.id,polarity:normalizedMask.value.polarity},
    })
   }catch(error){
    const message=safeLocalEditMessage(error,'局部编辑原图或遮罩不可用，请重新选择。')
    const code=/遮罩尺寸/.test(message)?'mask_size_mismatch'
     :/遮罩|蒙版/.test(message)?'invalid_mask'
      :/原图|图片/.test(message)?'edit_source_untrusted':'local_edit_input_invalid'
    add(code,code==='mask_size_mismatch'||code==='invalid_mask'?'mask':'editSource',message)
   }
  }
  if(inspected){
   if(!record(inspected)||typeof inspected.then==='function'
    ||!positiveDimension(inspected.width)||!positiveDimension(inspected.height)
    ||!PIXEL_DIGEST.test(inspected.imageDigest||'')||!PIXEL_DIGEST.test(inspected.maskDigest||'')){
    add('local_edit_input_invalid','pixelInputs','局部编辑原图或遮罩的像素检查结果无效。')
   }else{
    const width=inspected.width,height=inspected.height
    if(normalizedMask.width!==undefined&&normalizedMask.width!==width
     ||normalizedMask.height!==undefined&&normalizedMask.height!==height){
     add('mask_size_mismatch','mask','遮罩尺寸与原图不一致，请提供同尺寸遮罩。')
    }
    if(input.width!==undefined&&positiveDimension(input.width)!==width
     ||input.height!==undefined&&positiveDimension(input.height)!==height){
     add('edit_size_mismatch','width','局部编辑不能改变原图尺寸。')
    }
    if(parent?.actual){
     const parentWidth=positiveDimension(parent.actual.width??parent.actual.requestedWidth)
     const parentHeight=positiveDimension(parent.actual.height??parent.actual.requestedHeight)
     if(parentWidth&&parentHeight&&(parentWidth!==width||parentHeight!==height)){
      add('parent_size_mismatch','revision.parentImageId','局部编辑尺寸与父作品不一致。')
     }
    }
    if(trustedAuto){
     if(!trustedAuto.mask
      ||trustedAuto.mask.source!==normalizedMask.value.source
      ||trustedAuto.mask.id!==normalizedMask.value.id
      ||trustedAuto.mask.polarity!==normalizedMask.value.polarity){
      add('auto_mask_result_invalid','mask','自动选区结果与原图校验不一致，请重新识别。')
     }
     if(inspected.imageDigest!==trustedAuto.imageDigest){
      add('auto_mask_image_mismatch','editSource','原图摘要已变化，请重新识别。')
     }
    }
    if(!blockers.length){
     const mask=normalizedMask.value
     const editSource={source:source.value.source,id:source.value.id}
     const localEdit={
      family,editSource,mask,width,height,
      imageDigest:inspected.imageDigest,maskDigest:inspected.maskDigest,
      ...(parentId?{parentImageId:parentId}:{}),
      strategy:'pixel_composite',outsidePreservation:'exact',exactOutside:true,
      degraded:false,blocked:false,requiresConfirmation:false,
      maskPolarity:mask.polarity,
      ...(trustedAuto?{autoRegion:structuredClone(trustedAuto.summary)}:{}),
     }
     const localRevision={
      mode:'revise',...(parentId?{parentImageId:parentId}:{}),instruction,
      ...(rewrittenPrompt?{rewrittenPrompt}:{}),
      ...(typeof revision.manual==='boolean'?{manual:revision.manual}:{}),
      ...(typeof revision.keepSeed==='boolean'?{keepSeed:revision.keepSeed}:{}),
      ...(typeof revision.keepSize==='boolean'?{keepSize:revision.keepSize}:{}),
      ...(typeof revision.expectedHash==='string'&&revision.expectedHash?{expectedHash:revision.expectedHash}:{}),
     }
     const prepared={...input,project,family,prompt:finalPrompt,count:1,revision:localRevision}
     if(LOCAL_EDIT_BACKBONE_FAMILIES.has(family))delete prepared.editSource
     else prepared.editSource=editSource
     delete prepared.mask
     delete prepared.instruction
     delete prepared.rewrittenPrompt
     delete prepared.localEdit
     delete prepared.kind
     delete prepared.autoMask
     delete prepared.target
     delete prepared.autoRegion
     return {ok:true,input:prepared,localEdit}
    }
   }
  }
  return {ok:false,blockers}
 }
 let autoMaskInFlight=false
 function precheckAutoEdit(input){
  const revision=record(input.revision)?input.revision:{}
  const blockers=[]
  const add=(code,field,message)=>blockers.push({code,field,message})
  const rawSource=input.editSource!==undefined?input.editSource:revision.editSource
  const explicitParent=revision.parentImageId!==undefined?revision.parentImageId:input.parentImageId
  let source=normalizeLocalEditSource(rawSource)
  if(source.missing&&typeof explicitParent==='string'&&explicitParent.trim()){
   source=normalizeLocalEditSource({source:'studio',id:explicitParent.trim()})
  }
  if(source.missing){
   add('edit_source_required','editSource','局部编辑需要已登记的受信原图，或提供可推导原图的父作品编号。')
   add('original_image_required','editSource','局部编辑需要原图引用。')
  }else if(source.invalid||source.untrusted){
   add('edit_source_untrusted','editSource','原图来源未登记或不可读，请重新选择受信原图。')
  }
  if(explicitParent!==undefined&&(typeof explicitParent!=='string'||!explicitParent.trim())){
   add('invalid_parent_image','revision.parentImageId','父作品编号无效。')
  }
  let parentId=typeof explicitParent==='string'&&explicitParent.trim()?explicitParent.trim():undefined
  if(!parentId&&source.value?.source==='studio')parentId=source.value.id
  if(parentId&&source.value&&source.value.source!=='studio'){
   add('edit_source_parent_mismatch','revision.parentImageId','父作品编号只能搭配 Studio 原图，不能同时指定参考素材或图库原图。')
  }
  let parent=null
  if(parentId){
   parent=findParentJob(parentId)
   if(!parent)add('parent_image_not_found','revision.parentImageId','当前项目没有这张父作品，请重新选择。')
  }
  if(parent&&explicitParent&&source.value?.source==='studio'&&source.value.id!==parentId){
   add('edit_source_parent_mismatch','editSource','原图与父作品编号不一致，请重新选择。')
  }
  let project=input.project!==undefined?projectName(input.project):null
  if(parent){
   const parentProject=projectName(parent.job.project||'studio')
   if(project!==null&&project!==parentProject){
    add('project_mismatch','project','当前项目没有这张父作品，请切换到原项目。')
   }
   if(project===null)project=parentProject
  }
  if(project===null)project='studio'
  if(source.value?.source==='studio'&&!parent){
   add('parent_image_not_found','editSource','Studio 原图已失效，请重新选择受信原图。')
  }
  // 局部改图默认系列只由 localEditFamily 决定（含默认优先级），这里不再预解析，
  // 否则手动遮罩路径与自动选区路径会出现两套结论。
  const family=localEditFamily(input,parent,blockers)
  if(!family){
   if(!blockers.some(item=>item.code==='family_invalid')){
    add('local_edit_family_required','family','局部编辑必须明确选择 krea2、moss、qwen 或 fibo2 系列。')
   }
  }else if(!LOCAL_EDIT_FAMILIES.has(family)){
   add('image_edit_unsupported','editSource',`${family} 系列不接受原图局部编辑，请选择 Krea2、MOSS、Qwen 或 FIBO2。`)
  }
  const instruction=firstString(revision.instruction,input.instruction,input.prompt)
  if(!instruction)add('instruction_required','revision.instruction','请说明局部修改内容。')
  if(!inspectPixelInputsFn||!attachPixelCompositeFn){
   add('local_edit_executor_unavailable','workflow.maskExecutor','当前缺少局部编辑像素执行器，未签发计划。')
  }
  let image=null
  if(!blockers.length&&source.value){
   try{image=readFamilySourceSync({root,studio:studioApi,source:source.value})}
   catch(error){
    add('edit_source_untrusted','editSource',safeLocalEditMessage(error,'原图不可读取或格式不受支持，请重新选择。'))
   }
  }
  if(image){
   if(parent?.actual){
    const parentWidth=positiveDimension(parent.actual.width??parent.actual.requestedWidth)
    const parentHeight=positiveDimension(parent.actual.height??parent.actual.requestedHeight)
    if(parentWidth&&parentHeight&&(parentWidth!==image.width||parentHeight!==image.height)){
     add('parent_size_mismatch','revision.parentImageId','局部编辑尺寸与父作品不一致。')
    }
   }
   if(input.width!==undefined&&positiveDimension(input.width)!==image.width
    ||input.height!==undefined&&positiveDimension(input.height)!==image.height){
    add('edit_size_mismatch','width','局部编辑不能改变原图尺寸。')
   }
  }
  return {
   ok:blockers.length===0,blockers,
   source:source.value,parentId,project,family,instruction,image,
  }
 }
 function localEditRejection(raw){
  if(!record(raw)||raw.planId)return null
  if(!localEditRequested(raw))return null
  const result=resolveLocalEditInput(raw)
  const blockers=result.ok
   ?[{code:'plan_required',field:'planId',message:'局部编辑必须先由 prepare 生成受信锁定计划。'}]
   :result.blockers
  const reason=blockers.map(item=>item.message).filter(Boolean).join(' / ')
  return Error(`局部编辑未通过一致性预检，未提交生成：${reason}`)
 }
 function prepare(input){
  return prepareInternal(input,null)
 }
 function prepareInternal(input,trustedAuto=null){
  if(!record(input))throw Error('请求内容无效')
  if(input.dimensions!==undefined)throw Error('维度只用于用户反馈，不能用于规划或生成')
  rejectClientInjection(input)
  let localEdit=null
  if(trustedAuto||localEditRequested(input)){
   const resolved=resolveLocalEditInput(input,trustedAuto)
   if(!resolved.ok)return blockedLocalEdit(resolved.blockers)
   input=normalizeRequest(resolved.input)
   localEdit=resolved.localEdit
  }else{
   input=normalizeRequest(reviseInput(input,jobs))
  }
  if(fs.existsSync(path.join(root,'family23-enabled'))&&installFamilyGraphsFn&&!input.workflow){
   const needed=input.family?['studio23-'+input.family]:['studio23-moss','studio23-krea2','studio23-qwen','studio23-fibo2']
   if(needed.some(id=>!fs.existsSync(path.join(workflows,id+'.json')))){
    try{installFamilyGraphsFn({workflows,models:modelList()});familyInstallError=null}
    catch(e){familyInstallError=e}
   }
  }
  const active=entries(),recipes=sop.loadRegistry().recipes
  if(input.loras!==undefined&&input.modelSelection!==undefined)throw Error('手动 LoRA 修改不能与模型档案锁定同时提交')
  if(input.modelSelection!==undefined&&!validSelection(input.modelSelection))throw Error('modelSelection 必须是 {baseId,loras:[{id,strength}]} 或 null')
  // 负面提示词与手动 LoRA 一旦规范化就固定下来：两者都会写进计划，并在
  // planId 模式下从计划恢复（见 resolveInput），这是防篡改的同一份事实来源。
  const negative=normalizeNegative(input.negative)
  const manualLoras=normalizeManualLoras(input.loras)
  input={...input,negative,...(manualLoras===undefined?{}:{loras:manualLoras})}
  const evidence=normalizeEvidence(input.evidence)
  const modelSelectionSpecified=Object.hasOwn(input,'modelSelection')&&input.modelSelection!==undefined
  const manualSelection=input.loras!==undefined||(modelSelectionSpecified&&input.modelSelection!==null)
  const ignoreMemory=input.ignoreMemory===true
  const topic=DAILY_TOPICS.has(input.topic)?input.topic:inferTopic(input.prompt)
  const d=memory.recommend(input,jobs,active,recipes)
  const modelView=displayedModels()
  const templates=workflowEntries()
  if(input.editSource)input={...input,editSource:verifyEditSource(input.editSource)}
  const galleryLinks=new Map()
  let galleryRows=null
  if(!ignoreMemory&&galleryHistoryFn){
   try{const rows=galleryHistoryFn(root,galleryLinks);if(Array.isArray(rows))galleryRows=rows}catch{galleryRows=null}
  }
  const familyPlan=chooseFamilyRoute({
   input,models:modelView,templates,evidence:ignoreMemory?[]:d.evidence,jobs,
   galleryRows:galleryRows?.filter(row=>!row?.project||row.project===(d.project||input.project||'studio'))
    .map(row=>galleryLinks.get(row?.id)?{...row,studioImageId:galleryLinks.get(row.id)}:row),
   existingWorkflow:d.workflow,
  })
  if(familyPlan){d.workflow=familyPlan.workflow;d.hash=familyPlan.hash}
  if(input.revision?.expectedHash&&input.revision.expectedHash!==d.hash)throw Error('原工作流版本已变化，无法忠实复用，请根据详情重新规划')
  if(modelSelectionSpecified&&input.modelSelection&&familyPlan){
   validateFamilySelection(input.modelSelection,familyPlan.family,modelView)
  }
  const savedModelFrozen=!modelSelectionSpecified&&input.loras===undefined&&savedModelFrozenOf(d.workflow)
  if(Object.hasOwn(d,'category')&&normalizeCategory(d.category)!==(input.category||''))throw Error('经验服务返回的类别与请求不一致，已拒绝')
  const promptConstraints=analyzePromptConstraints(d.prompt||input.prompt)
  if(familyPlan&&(modelSelectionSpecified||input.loras!==undefined||promptConstraints.blockAutoModel)){
   const routeOnly=familyPlan.reasons.filter(reason=>!(
    /冷启动|所选可用组合|复用与当前需求相关的历史正例|按可用底模约束调整|跳过原生 Turbo 底模/.test(reason)
   ))
   const note=modelSelectionSpecified
    ?(input.modelSelection===null
      ?'用户明确本次不套用模型选择，保留系列模板与默认参数。'
      :'用户显式锁定模型选择，已校验其属于所选系列。')
    :input.loras!==undefined
     ?'用户提交手动 LoRA 参数，保留模板与手动权重，不做自动模型选择。'
     :'提示词明确限制自动模型选择，保留同系列安全模板与默认参数。'
   familyPlan.reasons=[...routeOnly,note]
   familyPlan.source='explicit'
  }
  const workflowBase=workflowBaseOf(d.workflow,modelView)
  const workflowFamily=workflowBase?.family||workflowFamilyOf(d.workflow,modelView)
  // Plan once before issuing the ticket so automatic selection and its reasons
  // are fixed into the same 30-minute plan version.
  const study=fs.existsSync(path.join(root,'p7-experience.json'))&&!ignoreMemory
   ?projectStudy({root,input,decision:d,jobs,models:modelList()}):null
  let daily
  if(!ignoreMemory&&fs.existsSync(path.join(root,'v1-daily.json'))){
   try{daily=dailyPlan({root,input,decision:d,models:modelView,study})}
   catch{daily=null}
  }
  const dailySelection=!ignoreMemory&&daily?.selection?daily.selection:null
  let verifiedDailySelection=null
  if(dailySelection){
   try{if(isVerifiedDailySelection(root,dailySelection))verifiedDailySelection=dailySelection}
   catch{}
  }
  const initial={id:d.workflow,hash:d.hash,prompt:d.prompt,seed:input.seed,count:localEdit?1:input.count,
   // 负面提示词对所有请求都存（空串也存）：网页与 MCP 提交生成时只发
   // {session, planId}，计划里没有就等于把负面词静默丢弃。
   negative,
   ...(manualLoras!==undefined?{loras:manualLoras}:{}),
   ...(input.width!==undefined?{width:input.width}:{}),
   ...(input.height!==undefined?{height:input.height}:{}),
   ...(input.steps!==undefined?{steps:input.steps}:{}),
   ...(familyPlan?{family:familyPlan.family,familyReasons:[...familyPlan.reasons],familySource:familyPlan.source}:{}),
   ...(familyPlan?.unverified?{familyUnverified:true}:{}),
   // 冷启动只有 family-experience 一条路径（已排除被点踩的底模与反例 LoRA），
   // 这里只把它的「未验证」推荐原样带进计划。
   ...(Array.isArray(familyPlan?.coldStart)&&familyPlan.coldStart.length?{familyColdStart:familyPlan.coldStart}:{}),
   ...(input.editSource?{editSource:input.editSource}:{}),
   ...(localEdit?{localEdit}:{}),
   ...(modelSelectionSpecified?{modelSelection:input.modelSelection===null?null:normalizeSelection(input.modelSelection)}:{}),evidence}
  const explicitEvidence=Array.isArray(evidence)&&evidence.length>0
  const memoryEvidence=Array.isArray(d.evidence)&&d.evidence.length>0
  const galleryReadOnly=manualSelection||modelSelectionSpecified||promptConstraints.blockAutoModel
   ||promptConstraints.preservePrompt||promptConstraints.weightLocked||explicitEvidence||memoryEvidence
   ||!!study||!!verifiedDailySelection||savedModelFrozen
  const galleryPriorityActive=!ignoreMemory&&!galleryReadOnly
  const galleryCanAvoid=()=>!ignoreMemory&&!manualSelection&&!modelSelectionSpecified
   &&!promptConstraints.blockAutoModel&&!promptConstraints.preservePrompt&&!promptConstraints.weightLocked
   &&!explicitEvidence&&!study?.reuse&&!savedModelFrozen
  let galleryContext=null
  if(!ignoreMemory&&galleryHistoryFn&&galleryRecallFn){
   try{
     const historyRows=galleryRows??galleryHistoryFn(root)
    if(Array.isArray(historyRows)){
     const dailyRows=historyRows.filter(row=>record(row)&&row.section!=='experiment'&&row.meta?.experiment!==true)
     if(dailyRows.length){
      const recalled=galleryRecallFn({
       rows:dailyRows,
       prompt:d.prompt||input.prompt,
       project:d.project||input.project||'studio',
       family:workflowFamily,
       models:modelView,
      })
      if(Array.isArray(recalled)){
       galleryContext=createGalleryContext({
        rows:dailyRows,recalled,
        project:d.project||input.project||'studio',
        family:workflowFamily,models:modelView,
       })
      }
     }
    }
   }catch{galleryContext=null}
  }
  if(galleryContext&&!galleryContext.matches.length)galleryContext=null
  const projectId=d.project||input.project||'studio'
  const learningBase={root,jobs,projectId,workflowId:d.workflow,workflowHash:d.hash,topic,prompt:d.prompt||input.prompt}
  const localLearningCache=new Map()
  const localLearningFor=selection=>{
   if(!selection||!Array.isArray(selection.loras)||!selection.loras.length)return {present:false,learned:null}
   const key=JSON.stringify(selection)
   if(localLearningCache.has(key))return localLearningCache.get(key)
   let present=false,learned=null
   try{present=(collectDailyEvidence({...learningBase,modelSelection:cloneSelection(selection),ignoreMemory:false})?.rows?.length??0)>0}
   catch{present=true}
   if(present){
    try{learned=normalizeDailyLearning(learnDaily({...learningBase,modelSelection:cloneSelection(selection),ignoreMemory:false}))}
    catch{learned=null}
   }
   const value={present,learned}
   localLearningCache.set(key,value)
   return value
  }
  let p=null
  let selectionSource='default'
  let selectionOrigin='default'
  let selectionReason='没有更高优先级的本地记录或精确作者选择，沿用工作流与模型服务的默认结果。'
  let gallerySelectionApplied=false
  let gallerySelectionCrossProject=false
  let galleryAvoided=false
  if(modelSelectionSpecified){
   p=composePlan(initial)
   selectionSource='explicit'
   selectionOrigin='explicit'
   selectionReason=input.modelSelection===null
    ?'用户明确本次不套用模型选择，沿用模板现有参数。'
    :'用户显式锁定模型选择，已原样保留并通过预检。'
  }else if(input.loras!==undefined){
   p=composePlan(initial)
   selectionSource='explicit'
   selectionOrigin='explicit'
   selectionReason='用户提交手动 LoRA 参数，保留模板与手动权重，不做自动模型选择。'
  }else if(promptConstraints.blockAutoModel){
   p=composePlan({...initial,modelSelection:null})
   if(familyPlan)p.modelReasons=[...familyPlan.reasons,'提示词明确要求仅底模、不要 LoRA 或保持默认模型，未自动新增模型选择。']
   selectionSource='explicit'
   selectionOrigin='explicit'
   selectionReason='提示词明确要求仅底模、不要 LoRA 或保持默认模型，未自动新增模型选择。'
  }else if(familyPlan){
   let wanted=familyPlan.selection?cloneSelection(familyPlan.selection):null
   let routeReasons=[...familyPlan.reasons]
   let routeSource=familyPlan.source
   if(promptConstraints.noLora&&wanted&&wanted.loras.length){
    wanted={baseId:wanted.baseId,loras:[]}
    routeReasons.push('需求明确限制 LoRA，已移除历史或冷启动建议的 LoRA，仅保留同系列底模约束。')
   }
   if(!wanted&&!promptConstraints.noLora&&!manualSelection&&modelActive()){
    const author=chooseExactAuthorSelection({
     prompt:d.prompt,models:modelView,family:familyPlan.family,
     fallbackBaseId:familyPlan.baseId,forbidLora:promptConstraints.noLora,
    })
    if(author?.selection?.loras?.length){
     const authorReasons=[...routeReasons,author.reason]
     try{
      const next=composePlan({...initial,modelSelection:author.selection,familyReasons:authorReasons,familySource:'exact-author'})
      if(next.modelSelection&&sameSelection(next.modelSelection,author.selection)){
       p=next
       wanted=author.selection
       routeReasons=authorReasons
       routeSource='exact-author'
       selectionSource='exact-author'
       selectionOrigin='exact-author'
       selectionReason=author.reason
       p.modelReasons=[...routeReasons]
      }
     }catch{}
    }
    // 冷启动推荐由 family-experience 单一路径给出：它已排除被点踩的底模与反例
    // LoRA，并把「未验证」推荐写入 familyPlan.coldStart，studio 不再另算一份。
   }
   if(!p){
    try{
     p=composePlan({
      ...initial,
      ...(wanted!==null||modelActive()?{modelSelection:wanted}:{}),
      familyReasons:routeReasons,familySource:routeSource,
     })
    }catch(e){
     if(wanted&&wanted.loras?.length){
      const fallbackReasons=[
       ...routeReasons.filter(reason=>!(
        /冷启动|所选可用组合|复用与当前需求相关的历史正例|按可用底模约束调整|跳过原生 Turbo 底模/.test(reason)
       )),
       '候选组合未通过当前工作流槽位或绑定预检，退回同系列安全基线。',
      ]
      p=composePlan({...initial,modelSelection:null,familyReasons:fallbackReasons,familySource:'default'})
      routeReasons=fallbackReasons
      routeSource='default'
      // 冷启动推荐即使没能写进模板槽位，也保留为「未验证」参考，不谎称已套用。
      if(Array.isArray(initial.familyColdStart)&&initial.familyColdStart.length){
       routeReasons.push(`冷启动推荐 ${initial.familyColdStart.length} 个同系列 LoRA（未验证），当前模板没有可写槽位，未自动套用。`)
       p={...p,unverified:true,familyReasons:routeReasons}
      }
      }else throw e
    }
    selectionSource=routeSource==='local-experience'?'local-experience':routeSource==='exact-author'?'exact-author':'default'
    selectionOrigin=routeSource==='local-experience'?'family-experience':routeSource==='exact-author'?'exact-author':'default'
    selectionReason=routeReasons.join(' ')
    p.modelReasons=[...routeReasons]
   }
  }else if(Array.isArray(evidence)&&evidence.length){
   p=composePlan(initial)
   selectionSource='explicit'
   selectionOrigin='explicit'
   selectionReason='采用当前请求提交并通过核验的模型实测证据。'
  }else if(study?.reuse&&!savedModelFrozen){
   const {baseId,loraId,strength}=study.row
   try{
    const next=composePlan({...initial,modelSelection:{baseId,loras:[{id:loraId,strength}]}})
    if(next.modelSelection){
     p=next
     selectionSource='local-experience'
      selectionOrigin='study'
     selectionReason='复用本项目已核验实验搭配，已通过同一工作流预检。'
     p.modelReasons=['项目实验 '+study.row.experimentId+' 推荐，非用户偏好，已通过预检。',...p.modelReasons]
    }
   }catch{study.reuse=false}
  }
  if(!p&&!ignoreMemory&&!savedModelFrozen&&verifiedDailySelection){
   try{
    const next=composePlan({...initial,modelSelection:cloneSelection(verifiedDailySelection)})
    if(next.modelSelection&&sameSelection(next.modelSelection,verifiedDailySelection)){
     p=next
     selectionSource='local-experience'
     selectionOrigin='daily-verified'
     selectionReason=daily.reason||'采用已核验日常实验选择，已通过同一工作流预检。'
     p.modelReasons=[selectionReason,...p.modelReasons]
     if(daily?.guide)daily.guide.basis=selectionReason
    }
   }catch{if(daily?.guide)daily.guide.basis='已核验候选未通过工作流预检，沿用原方案。'}
  }
  if(!p&&galleryPriorityActive&&galleryContext){
   for(const entry of galleryContext.adopted){
    const candidate=entry.match.selection
    if(!candidate)continue
    if(galleryBlocksSelection(galleryContext,candidate)){
     galleryAvoided=true
     continue
    }
    const local=localLearningFor(candidate)
    if(local.present&&!local.learned)continue
    try{
     const next=composePlan({...initial,modelSelection:cloneSelection(candidate)})
     if(next.modelSelection&&sameSelection(next.modelSelection,candidate)){
      p=next
      selectionSource='local-experience'
      selectionOrigin='gallery'
      gallerySelectionCrossProject=!entry.sameProject
      selectionReason=gallerySelectionCrossProject
       ?'采用跨项目强相关采用作品的模型与权重搭配，已通过同一工作流与模型兼容性预检。'
       :'采用同项目强相关采用作品库搭配，已通过同一工作流与模型兼容性预检。'
      p.modelReasons=[selectionReason,...p.modelReasons]
      gallerySelectionApplied=true
      break
     }
    }catch{}
   }
  }
  if(!p&&!ignoreMemory&&!savedModelFrozen&&daily?.selection&&!verifiedDailySelection){
   if(galleryCanAvoid()&&galleryBlocksSelection(galleryContext,daily.selection)){
    galleryAvoided=true
    if(daily?.guide)daily.guide.basis='日常候选与强相关失败作品搭配相同，未自动采用，沿用更安全方案。'
   }else{
   try{
    const next=composePlan({...initial,modelSelection:daily.selection})
    if(next.modelSelection){
     p=next
     selectionSource='default'
     selectionOrigin='daily-frequency'
     selectionReason=daily.reason||'日常计划按历史使用频次推荐同系列模型，仅表示使用记录。'
     p.modelReasons=[selectionReason,...p.modelReasons]
     if(daily?.guide)daily.guide.basis=selectionReason
    }
   }catch{if(daily?.guide)daily.guide.basis='候选未通过工作流预检，沿用原方案。'}
   }
  }
  if(!p&&!ignoreMemory&&!savedModelFrozen&&!promptConstraints.blockAutoModel&&modelActive()){
   const author=chooseExactAuthorSelection({
    prompt:d.prompt,models:modelView,family:workflowFamily,
    fallbackBaseId:workflowBase?.id,forbidLora:promptConstraints.noLora,
   })
   if(author){
    const blocked=galleryCanAvoid()&&galleryBlocksSelection(galleryContext,author.selection)
    if(blocked)galleryAvoided=true
    else{
     try{
      const next=composePlan({...initial,modelSelection:author.selection})
      if(next.modelSelection){
       p=next
       selectionSource='exact-author'
       selectionOrigin='exact-author'
       selectionReason=author.reason
       p.modelReasons=[author.reason,...p.modelReasons]
      }
     }catch{}
    }
    if(!p&&author.selection.loras.length&&author.baseSource==='exact-author'){
     const baseOnly={baseId:author.selection.baseId,loras:[]}
     if(galleryCanAvoid()&&galleryBlocksSelection(galleryContext,baseOnly))galleryAvoided=true
     else{
      try{
       const next=composePlan({...initial,modelSelection:baseOnly})
       if(next.modelSelection){
        p=next
        selectionSource='exact-author'
        selectionOrigin='exact-author'
        selectionReason='精确作者条目匹配当前架构与题材，但带权 LoRA 未通过预检，保留同架构底模并继续使用默认参数。'
        p.modelReasons=[selectionReason,...p.modelReasons]
       }
      }catch{}
     }
    }
   }
  }
  if(!p){
   const candidate=composePlan(initial)
   if(galleryCanAvoid()&&candidate.modelSelection&&galleryBlocksSelection(galleryContext,candidate.modelSelection)){
    galleryAvoided=true
    p=composePlan({...initial,modelSelection:null})
    selectionSource='default'
    selectionOrigin='gallery-avoided'
    selectionReason='自动候选与强相关失败作品搭配相同，已避开并安全退回模板默认参数。'
    p.modelReasons=[selectionReason,...p.modelReasons]
   }else if(Array.isArray(evidence)&&evidence.length){
    p=candidate
    selectionSource='explicit'
    selectionOrigin='explicit'
    selectionReason='采用当前请求提交并通过核验的模型实测证据。'
   }else{
    p=candidate
    selectionSource='default'
    selectionOrigin='default'
    selectionReason=p.modelSelection
     ?'没有更高优先级的锁定、本地记录、作品库参考或精确作者选择，采用模型服务在安全约束内的通用结果。'
     :'没有更高优先级的锁定、本地经验、精确作者候选或自动模型选择，沿用工作流模板默认参数。'
   }
  }
  if(localEdit){
   const locked={...localEdit,workflowId:p.id,workflowHash:p.hash}
   if(!p.localEdit||!sameValue(p.localEdit,locked))throw Error('局部编辑计划未忠实保留工作流锁定，请重新规划')
   localEdit=p.localEdit
   d.localEdit=structuredClone(localEdit)
  }
  let dailyLearning=null
  let sharedLearning=null
  let localEvidencePresent=false
  let sharedAdvisoryPresent=false
  const learningEligible=!ignoreMemory&&!manualSelection&&!modelSelectionSpecified&&!study?.reuse
   &&!(Array.isArray(d.evidence)&&d.evidence.length)
   &&!(Array.isArray(evidence)&&evidence.length)
   &&!promptConstraints.weightLocked&&!promptConstraints.noLora&&!savedModelFrozen
   &&p.modelSelection&&Array.isArray(p.modelSelection.loras)&&p.modelSelection.loras.length===1
  const singleLora=p.modelSelection&&Array.isArray(p.modelSelection.loras)&&p.modelSelection.loras.length===1
  let strengthSource=singleLora
   ?(selectionOrigin==='explicit'?'explicit'
    :selectionOrigin==='exact-author'?'exact-author'
     :selectionOrigin==='gallery'||selectionOrigin==='daily-verified'||selectionOrigin==='study'?'local-experience'
      :'default')
   :(manualSelection?'explicit':'none')
  let strengthReason=singleLora
   ?(selectionOrigin==='explicit'?'沿用用户显式选择或手动参数中的权重。'
    :selectionOrigin==='gallery'?(gallerySelectionCrossProject
      ?'沿用跨项目强相关采用作品搭配中的模型与权重，并已通过预检。'
      :'沿用同项目强相关采用作品库搭配中的权重，并已通过预检。')
     :selectionOrigin==='daily-verified'?'沿用已核验日常实验选择中的权重。'
      :selectionOrigin==='daily-frequency'?'沿用日常频次候选的权重，仅表示历史使用频次，并非已核验反馈。'
       :selectionOrigin==='study'?'沿用本项目已核验实验搭配中的权重。'
        :selectionOrigin==='exact-author'?'采用精确作者条目给出的明确标量或区间中点权重，并已通过兼容性与范围预检。'
         :'沿用模型服务在安全约束内给出的默认权重。')
   :(manualSelection?'手动 LoRA 参数没有统一的单 LoRA 计划权重。':'计划没有单一 LoRA，保留模板默认权重。')
  const learningInput=learningEligible?{
   root,jobs,projectId:d.project||input.project||'studio',workflowId:d.workflow||p.id,
   workflowHash:d.hash||p.hash,topic,prompt:d.prompt||input.prompt,
   modelSelection:cloneSelection(p.modelSelection),ignoreMemory:false
  }:null
  const bindLearned=(learned,label,source)=>{
   const current=p.modelSelection.loras[0].strength
   if(learned.strength===current)return
   const previousReasons=[...p.modelReasons]
   const wanted={baseId:p.modelSelection.baseId,loras:[{id:p.modelSelection.loras[0].id,strength:learned.strength}]}
   const next=composePlan({...initial,seed:p.args.seed,modelSelection:wanted})
   if(!next.modelSelection||!sameSelection(next.modelSelection,wanted))throw Error('经验权重未能绑定')
   p=next
   p.modelReasons=[`${label} ${current} → ${learned.strength}：${learned.reason}`,...previousReasons]
   strengthSource=source
   strengthReason=learned.reason
  }
  if(learningInput){
   try{localEvidencePresent=(collectDailyEvidence(learningInput)?.rows?.length??0)>0}
   catch{localEvidencePresent=true}
   try{
    const learned=normalizeDailyLearning(learnDaily(learningInput))
    if(learned){
     bindLearned(learned,'日常经验建议','local-experience')
     dailyLearning=learned
     strengthSource='local-experience'
     strengthReason=learned.reason
     if(daily?.guide&&daily.selection)daily.guide.basis=`${daily.reason} 结合历史经验建议权重 ${learned.strength}。`
    }
   }catch{dailyLearning=null}
  }
  if(learningInput&&!localEvidencePresent&&!dailyLearning&&sharedLearningFn
   &&selectionOrigin!=='gallery'&&selectionOrigin!=='daily-verified'&&selectionOrigin!=='study'){
   const allowShared=sharedTechnicalAllowed(root)
   try{
    const shared=normalizeSharedLearning(sharedLearningFn({...learningInput,allowShared}))
    if(allowShared&&shared){
     sharedAdvisoryPresent=true
     bindLearned(shared,'跨项目共享技术统计建议','shared-technical')
     sharedLearning=shared
     strengthSource='shared-technical'
     strengthReason=shared.reason
     if(daily?.guide&&daily.selection)daily.guide.basis=`${daily.reason} 结合跨项目已核验技术统计建议权重 ${shared.strength}。`
    }
   }catch{sharedLearning=null}
  }
  if(learningInput&&!dailyLearning&&!sharedLearning&&!localEvidencePresent&&!sharedAdvisoryPresent&&!study
   &&selectionOrigin==='default'
   &&p.modelSelection&&Array.isArray(p.modelSelection.loras)&&p.modelSelection.loras.length===1){
   const baseModel=modelView.find(model=>model?.id===p.modelSelection.baseId&&model.kind==='base')
   const loraModel=modelView.find(model=>model?.id===p.modelSelection.loras[0].id&&model.kind==='lora')
   const current=p.modelSelection.loras[0].strength
   const adjusted=baseModel&&loraModel&&baseModel.available&&loraModel.available
    &&baseModel.family===loraModel.family?adjustAuthorStrength(loraModel,current):null
   if(adjusted){
    if(adjusted.changed){
     try{
      const previousReasons=[...p.modelReasons]
      const wanted={baseId:p.modelSelection.baseId,loras:[{id:p.modelSelection.loras[0].id,strength:adjusted.strength}]}
      const next=composePlan({...initial,seed:p.args.seed,modelSelection:wanted})
      if(next.modelSelection&&sameSelection(next.modelSelection,wanted)){
       p=next
       p.modelReasons=[adjusted.reason,...previousReasons]
       strengthSource='exact-author'
       strengthReason=adjusted.reason
      }
     }catch{}
    }else{
     strengthSource='exact-author'
     strengthReason=adjusted.reason
     if(!p.modelReasons.includes(adjusted.reason))p.modelReasons=[adjusted.reason,...p.modelReasons]
    }
   }
  }
  let triggerResult={source:'none',added:[],present:[],effectivePrompt:null,reason:'没有可安全追加的触发词，保留原提示词。'}
  if(modelSelectionSpecified||manualSelection||ignoreMemory){
   triggerResult={...triggerResult,source:'explicit',reason:'用户显式锁定、手动参数或忽略记忆时，不自动追加触发词。'}
  }else if(promptConstraints.noTriggers||promptConstraints.preservePrompt||promptConstraints.blockAutoModel){
   triggerResult={...triggerResult,source:'explicit',reason:'提示词明确限制改写、触发词或 LoRA，保留原提示词。'}
  }else if(p.modelSelection){
   triggerResult=planTriggerWords({
    prompt:d.prompt||input.prompt,models:modelView,selection:p.modelSelection,
    allowLocalKnowledge:selectionSource==='local-experience'||!!dailyLearning||!!sharedLearning,
    allowExactAuthor:true,
   })
  }
  let effectivePrompt
  if(triggerResult.added.length&&p.modelSelection){
   const previousReasons=[...p.modelReasons]
   try{
    const next=composePlan({...initial,effectivePrompt:triggerResult.effectivePrompt,seed:p.args.seed,modelSelection:cloneSelection(p.modelSelection)})
    if(!next.modelSelection||!sameSelection(next.modelSelection,p.modelSelection))throw Error('触发词绑定不一致')
    p=next
    p.modelReasons=[
     `${triggerResult.source==='local-experience'?'本地高置信模型知识':'精确作者资料'}提供的单一无歧义风格触发词 ${triggerResult.added.join('、')} 已追加并通过预检。`,
     ...previousReasons,
    ]
    effectivePrompt=triggerResult.effectivePrompt
   }catch{
    triggerResult={source:'none',added:[],present:triggerResult.present,effectivePrompt:null,reason:'触发词追加未通过工作流预检，保留原提示词。'}
   }
  }
  let galleryAdded=[]
  let galleryHintsApplied=false
  if(!ignoreMemory&&galleryPriorityActive&&galleryContext&&!manualSelection&&!modelSelectionSpecified
   &&!promptConstraints.noTriggers&&!promptConstraints.preservePrompt&&!promptConstraints.weightLocked
   &&!promptConstraints.blockAutoModel){
   const basePrompt=triggerResult.added.length&&effectivePrompt?effectivePrompt:(d.prompt||input.prompt)
   const hints=chooseGalleryHints({
    hints:galleryContext.hintCandidates,
    prompt:basePrompt,
    negative:input.negative,
    constraints:promptConstraints,
   })
   for(let count=hints.length;count>=1&&!galleryHintsApplied;count--){
    const attached=attachGalleryHints(basePrompt,hints.slice(0,count))
    if(!attached)continue
    try{
     const previousReasons=[...p.modelReasons]
     const next=composePlan({...initial,effectivePrompt:attached.effectivePrompt,seed:p.args.seed,modelSelection:cloneSelection(p.modelSelection)})
     if(p.modelSelection&&(!next.modelSelection||!sameSelection(next.modelSelection,p.modelSelection)))throw Error('作品库提示绑定不一致')
     p=next
     p.modelReasons=[
      `作品库强相关采用作品提供受控安全风格片段 ${attached.added.join('、')}，已追加并通过预检。`,
      ...previousReasons,
     ]
     effectivePrompt=attached.effectivePrompt
     galleryAdded=attached.added
     galleryHintsApplied=true
     triggerResult={
      ...triggerResult,
      source:'local-experience',
      added:[...triggerResult.added,...attached.added].slice(0,3),
      effectivePrompt,
      reason:triggerResult.added.length
       ?`${triggerResult.reason} 作品库强相关采用作品另追加受控安全风格片段，并通过预检。`
       :'作品库强相关采用作品提供受控白名单风格片段，已追加到原提示词末尾并通过预检。',
     }
    }catch{}
   }
  }
  // A stored preference may suggest short style terms only. Always rebind and
  // preflight the exact graph, seed and selection that will be submitted.
  if(!ignoreMemory&&!manualSelection&&!modelSelectionSpecified&&!input.negative?.trim()
   &&!promptConstraints.noTriggers&&!promptConstraints.preservePrompt&&!promptConstraints.weightLocked
   &&!promptConstraints.blockAutoModel&&triggerResult.added.length<3){
   const original=effectivePrompt||d.prompt||input.prompt
   const taste=syncTastePlan({root,prompt:original,project:d.project||input.project||'studio',topic,
    selection:p.modelSelection||(workflowBase?{baseId:workflowBase.id,loras:[]}:null),models:modelView})
   const words=taste.added.filter(word=>TASTE_PHRASES.includes(word)&&!original.includes(word))
    .slice(0,Math.min(2,3-triggerResult.added.length))
   if(words.length){
    const proposed=original+', '+words.join(', ')
    try{
     const next=composePlan({...initial,effectivePrompt:proposed,seed:p.args.seed,
      ...(p.modelSelection?{modelSelection:cloneSelection(p.modelSelection)}:{})})
     if((!p.modelSelection&&!next.modelSelection)||sameSelection(p.modelSelection,next.modelSelection)){
      const reason='依据已确认的个人偏好或模型专属提示规则，追加 '+words.join('、')+'。'
      next.modelReasons=[...(p.modelReasons||[]),reason]
      p=next
      effectivePrompt=proposed
      triggerResult={...triggerResult,source:'local-experience',effectivePrompt,
       added:[...triggerResult.added,...words],reason:(triggerResult.added.length?triggerResult.reason+' ':'')+reason}
     }
    }catch{}
   }
  }
  let combinationGuide=null
  const combinationEligible=!ignoreMemory&&!manualSelection&&!modelSelectionSpecified
   &&!promptConstraints.noLora
   &&!explicitCombinationRefusal(p.args.prompt)&&!explicitCombinationRefusal(input.prompt)
  if(combinationEligible&&combinationGuideFn){
   try{
    const list=modelView
    if(list.length){
     combinationGuide=normalizeCombinationGuide(combinationGuideFn({
      prompt:p.args.prompt,models:list,workflowId:p.id,
      selection:p.modelSelection===undefined?null:cloneSelection(p.modelSelection),
      ignoreMemory:!!ignoreMemory
     }),list,p.modelSelection)
    }
   }catch{combinationGuide=null}
  }
  let galleryGuide=null
  if(galleryContext){
   const count=galleryContext.matches.length
   const shown=Math.min(count,5)
   const galleryApplied=gallerySelectionApplied||galleryHintsApplied
   let reason
   if(!galleryPriorityActive){
    const explicitPriority=manualSelection||modelSelectionSpecified||promptConstraints.blockAutoModel
     ||promptConstraints.preservePrompt||promptConstraints.weightLocked||explicitEvidence
    const parts=[`作品库命中 ${count} 条受控参考（展示 ${shown} 条）`]
    if(galleryAvoided)parts.push('已避开强相关失败作品的相同模型与权重搭配')
    parts.push(`${explicitPriority?'显式要求或锁定':'更高优先级本地经验'}优先，仅作参考，未改写模型、权重或提示词`)
    reason=parts.join('，')+'。'
   }else{
    const parts=[`作品库命中 ${count} 条受控参考（展示 ${shown} 条）`]
    if(gallerySelectionApplied)parts.push(gallerySelectionCrossProject
     ?'已采用跨项目强相关采用作品的模型与权重并通过预检'
     :'已采用同项目强相关采用作品搭配并通过预检')
    if(galleryHintsApplied)parts.push(`已追加 ${galleryAdded.length} 条受控安全风格片段并通过预检`)
    if(galleryAvoided)parts.push('已避开强相关失败作品的相同模型与权重搭配')
    if(galleryContext.hasCrossProjectAdopted)parts.push(gallerySelectionCrossProject
     ?'跨项目采用作品仅复用精确可用同架构的模型与权重，不引入原文或任务身份'
     :'跨项目采用作品仅在同项目无可用搭配时复用精确可用同架构的模型与权重')
    if(!galleryApplied&&!galleryAvoided)parts.push('仅作参考，未自动修改模型、权重或提示词')
    reason=parts.join('，')+'。'
   }
   galleryGuide=buildGalleryGuide({
    context:galleryContext,
    applied:galleryApplied,
    avoided:galleryAvoided,
    added:galleryAdded,
    reason,
   })
  }
  const workflowSource=input.workflow!==undefined?'explicit':(Array.isArray(d.evidence)&&d.evidence.length?'local-experience':'default')
  const workflowReason=workflowSource==='explicit'
   ?'用户显式指定工作流，保持锁定。'
   :workflowSource==='local-experience'
    ?'按当前项目相关反馈与可用配方排序，选择兼容工作流。'
    :'没有显式锁定或相关项目记录，沿用可用配方默认排序。'
  if(p.familyTrace){
   let effectiveGraph=p.workflow
   try{effectiveGraph=applyVariables(p.workflow,p.slots,p.args).workflow}catch{}
   // 系列轨迹必须记录「最终提交图里真实的 LoRA 行」：手动 LoRA 计划里
   // p.loras 只有手动新增的行，不含模板自带的受保护加速件，直接用它会让
   // preflight({planId}) 复算出的轨迹与计划不一致而被判「系列已变化」。
   let traceLoras=p.loras
   try{traceLoras=boundLoras(effectiveGraph)}catch{}
   p.familyTrace=buildFamilyTrace({
    family:p.familyTrace.family,workflow:p.id,effective:effectiveGraph,
    baseId:p.modelSelection?.baseId??null,loras:traceLoras,models:modelView,
    editSource:input.editSource,reasons:p.familyTrace.reasons,
    source:p.familyTrace.source||familyPlan?.source||'default',modelApplied:p.modelApplied===true,
   })
  }
  const extra={
   decision:d,manualSelection,
   ...(input.revision?{revision:input.revision}:{}),
   // 顶层 negative 对所有请求都写进计划（空串也写），planId 提交时原样恢复。
   negative,
   ...(manualLoras!==undefined?{loras:manualLoras}:{}),
   ...(input.source==='create'||input.source==='dsh'?{source:input.source}:{}),
   ...(input.width!==undefined?{width:input.width}:{}),
   ...(input.height!==undefined?{height:input.height}:{}),
   ...(input.steps!==undefined?{steps:input.steps}:{}),
   // 规划结论随计划一起返回：网页预览与 MCP studio_plan 读到同一份步数/加速/指纹。
   ...(p.steps!==undefined?{steps:p.steps}:{}),
   // 计划契约：`workflow` 是模板 id（提交图只在 composePlan 内部使用），
   // 同时给出同值的 `template` 便于消费方明确区分。
   ...(p.template?{template:p.template}:{}),
   ...(p.accelerated!==undefined?{accelerated:p.accelerated}:{}),
   ...(p.acceleration?{acceleration:p.acceleration}:{}),
   ...(p.degraded===true?{degraded:true}:{}),
   ...(p.planSignature?{planSignature:p.planSignature}:{}),
   ...(p.unverified===true?{unverified:true}:{}),
   ...(Array.isArray(p.coldStart)&&p.coldStart.length?{coldStart:p.coldStart}:{}),
   decisionTrace:decisionTrace({
    workflow:d.workflow,workflowSource,workflowReason,
    selection:p.modelSelection,selectionSource,selectionReason,
    strength:p.modelSelection?.loras?.length===1?p.modelSelection.loras[0].strength:null,
    strengthSource,strengthReason,triggers:triggerResult,
    constraints:{userLocked:manualSelection,ignoreMemory,manualSelection},
   }),
   ...(effectivePrompt?{effectivePrompt}:{}),
   ...(dailyLearning?{dailyLearning}:{}),...(sharedLearning?{sharedLearning}:{}),...(combinationGuide?{combinationGuide}:{}),
   ...(galleryGuide?{galleryGuide}:{}),
   ...(p.familyTrace?{familyTrace:p.familyTrace}:{}),
   ...(p.familyTrace?.family!==undefined?{family:p.familyTrace.family}:input.family!==undefined?{family:input.family}:{}),
   ...(input.editSource?{editSource:{source:input.editSource.source,id:input.editSource.id}}:{}),
   ...(localEdit?{localEdit:structuredClone(localEdit)}:{}),
  }
  if(study){
   extra.experiment={...study.row,applied:study.reuse}
   d.reason+=' '+(study.reuse?'复用本项目实测搭配。':'仅供对照，未自动套用。')+study.row.summary
  }
  if(p.modelProtocol){
   extra.modelSelection=cloneSelection(p.modelSelection)
   extra.modelReasons=[...p.modelReasons]
   extra.modelChanges=structuredClone(p.modelChanges)
  }
  const issued=memory.issue(input,jobs,active,recipes,extra)
  let recalled=[]
  if(!ignoreMemory&&DAILY_TOPICS.has(topic)){
   try{recalled=recallDaily({root,projectId:d.project||input.project||'studio',workflowId:d.workflow,topic})}
   catch{recalled=[]}
  }
  if(Array.isArray(recalled)&&recalled.length){
   try{recalled=attachDailyBest(recalled,read(path.join(root,'studio-daily-state.json')),jobs)}
   catch{}
  }
  return {...issued,...(localEdit?{decision:structuredClone(d)}:{}),...(daily?{dailyGuide:daily.guide}:{}),...(Array.isArray(recalled)&&recalled.length?{dailyExperience:recalled}:{})}
 }
 async function prepareAuto(input){
  if(!record(input))throw Error('请求内容无效')
  if(input.dimensions!==undefined)throw Error('维度只用于用户反馈，不能用于规划或生成')
  if(input.planId!==undefined)throw Error('自动选区只用于新计划，不能复用旧方案')
  if(input.autoMask!==true)throw Error('自动选区需要显式启用 autoMask')
  rejectClientInjection(input)
  const revision=record(input.revision)?input.revision:{}
  const hasManualMask=input.mask!==undefined&&input.mask!==null&&input.mask!==''
   ||revision.mask!==undefined&&revision.mask!==null&&revision.mask!==''
  if(hasManualMask)return prepare(input)
  if(input.loras!==undefined&&input.modelSelection!==undefined){
   throw Error('手动 LoRA 修改不能与模型档案锁定同时提交')
  }
  if(input.modelSelection!==undefined&&!validSelection(input.modelSelection)){
   throw Error('modelSelection 必须是 {baseId,loras:[{id,strength}]} 或 null')
  }
  const target=normalizeAutoTarget(input.target)
  const checked=precheckAutoEdit(input)
  if(!checked.ok)return blockedLocalEdit(checked.blockers)
  if(!buildAutoMaskFn){
   return blockedLocalEdit([{code:'auto_mask_unavailable',field:'mask',message:'自动选区服务不可用，请改用手动遮罩。'}])
  }
  if(autoMaskInFlight)throw Error('自动选区正在识别，请稍候再试，勿重复提交。')
  autoMaskInFlight=true
  try{
   let vision
   try{
    vision=dshVision?.withRoute?dshVision.withRoute(v2Routes.read().vision):dshVision
   }catch{
    throw Error('DSH 视觉路由配置无效，请检查视觉角色设置或改用手动遮罩。')
   }
   let generated
   try{
    generated=await buildAutoMaskFn({
     root,studio:studioApi,editSource:{source:checked.source.source,id:checked.source.id},
     instruction:checked.instruction,
     ...(target?{target}:{}),
     client,workflows,family:checked.family,vision,
    })
   }catch(error){
    const message=safeLocalEditMessage(error,'自动识别失败，请改用手动遮罩。')
    if(/低置信|置信度|无法确定|没有可靠定位|不确定|无法辨认|多个可能/.test(message)){
     return blockedLocalEdit([{
      code:/置信/.test(message)?'auto_mask_low_confidence':'auto_mask_ambiguous',
      field:'mask',message,
     }])
    }
    if(/自动遮罩尺寸|遮罩尺寸|尺寸与原图/.test(message)){
     return blockedLocalEdit([{code:'mask_size_mismatch',field:'mask',message}])
    }
    throw Error(message)
   }
   const auto=normalizeAutoMaskResult(generated)
   if(!auto){
    return blockedLocalEdit([{
     code:'auto_mask_result_invalid',field:'mask',
     message:'自动选区返回的遮罩或参数无效，请改用手动遮罩。',
    }])
   }
   if(auto.summary.confidence<AUTO_MASK_MIN_CONFIDENCE){
    return blockedLocalEdit([{
     code:'auto_mask_low_confidence',field:'mask',
     message:'自动识别置信度不足，请补充目标描述或改用手动遮罩。',
    }])
   }
   if(checked.image&&auto.imageDigest!==checked.image.digest){
    return blockedLocalEdit([{
     code:'auto_mask_image_mismatch',field:'editSource',
     message:'原图摘要已变化，请重新识别。',
    }])
   }
   const workingRevision={
    ...revision,mode:'revise',instruction:checked.instruction,
    ...(checked.parentId?{parentImageId:checked.parentId}:{}),
   }
   for(const key of ['autoMask','autoRegion','localEdit','preservation','renderRecord','decision']){
    delete workingRevision[key]
   }
   const working={
    ...input,project:checked.project,family:checked.family,
    editSource:{source:checked.source.source,id:checked.source.id},
    mask:auto.mask,revision:workingRevision,
   }
   delete working.autoMask
   delete working.target
   return prepareInternal(working,auto)
  }finally{
   autoMaskInFlight=false
  }
 }
 function resolveInput(input){
  rejectClientInjection(input)
  if(!input.planId){
   input=normalizeRequest(input)
   if(input.loras!==undefined&&input.modelSelection!==undefined)throw Error('手动 LoRA 修改不能与模型档案锁定同时提交')
   return input
  }
  if(input.dimensions!==undefined)throw Error('维度只用于用户反馈，不能用于规划或生成')
  const d=memory.resolve(input.planId,input.session)
  if(input.project!==undefined&&projectName(input.project)!==d.project)throw Error('方案不属于该项目')
  // 负面提示词与手动 LoRA 是「只从计划恢复」的字段：调用方可以重复提交同值，
  // 但一旦与计划不同就必须重新规划，不能借 planId 偷改已签发的方案。
  if(input.negative!==undefined&&normalizeNegative(input.negative)!==normalizeNegative(d.negative)){
   throw Error('修改参数后请重新规划')
  }
  if(input.loras!==undefined){
   const wanted=normalizeManualLoras(input.loras)
   const stored=normalizeManualLoras(d.loras)??[]
   if(!sameValue(wanted??[],stored))throw Error('修改参数后请重新规划')
  }
  for(const key of ['id','hash','prompt','effectivePrompt','count','seed','ignoreMemory','modelSelection','evidence','category','galleryGuide','width','height','steps','family','editSource','familyTrace','mask','localEdit','preservation','renderRecord','decision','autoMask','target','autoRegion']){
   if(input[key]!==undefined)throw Error('修改参数后请重新规划')
  }
  const resolved={id:d.workflow,hash:d.hash,prompt:d.prompt,project:d.project,seed:d.seed,count:d.count,
   ignoreMemory:d.ignoreMemory,negative:d.negative,revision:d.revision,source:d.source,planId:d.planId,requestId:d.planId,session:input.session,decision:d,
  }
  // 旧计划没有 negative 字段时补空串，保证所有计划都有顶层 negative。
  resolved.negative=normalizeNegative(d.negative)
  if(Object.hasOwn(d,'loras')&&d.loras!==undefined){
   const storedLoras=normalizeManualLoras(d.loras)
   if(!Array.isArray(storedLoras))throw Error('方案中的手动 LoRA 已损坏，请重新规划')
   resolved.loras=storedLoras
  }
  for(const key of ['width','height','steps']){
   if(!Object.hasOwn(d,key)||d[key]===undefined)continue
   try{resolved[key]=normalizeRenderParameter(key,d[key])}
   catch{throw Error('方案中的渲染参数已损坏，请重新规划')}
  }
  if(Object.hasOwn(d,'effectivePrompt')){
   if(typeof d.prompt!=='string'||typeof d.effectivePrompt!=='string'
    ||d.effectivePrompt.length<=d.prompt.length||d.effectivePrompt.length>16000
    ||!d.effectivePrompt.startsWith(d.prompt)||d.effectivePrompt.includes('\0')){
    throw Error('方案中的实际提示词已损坏，请重新规划')
   }
   resolved.effectivePrompt=d.effectivePrompt
  }
  if(Object.hasOwn(d,'modelSelection')&&!modelActive())throw Error('模型服务未启用，原计划的模型锁定不能应用')
  // P1 plan versions contain no model fields and must keep their original
  // resume identity. A P2 plan pins both an object selection and an explicit
  // null ("no override") so later scans or evidence cannot change it.
  resolved.pinnedModel=true
  if(Object.hasOwn(d,'modelSelection')){
   if(!validSelection(d.modelSelection))throw Error('方案中的模型选择已损坏，请重新规划')
   // 手动 LoRA 计划锁定的是「模板 + 手动权重」，composePlan 里两者互斥；此时
   // 计划存的 modelSelection 只是 null 占位，恢复 loras 就够了，不再回传 null，
   // 否则会撞上「手动 LoRA 与模型档案锁定同时提交」的互斥检查。
   if(resolved.loras===undefined){
    resolved.modelSelection=d.modelSelection===null?null:normalizeSelection(d.modelSelection)
   }
  }
  if(Object.hasOwn(d,'modelReasons')&&(!Array.isArray(d.modelReasons)
   ||!d.modelReasons.length||!d.modelReasons.every(reason=>typeof reason==='string')||!modelPathsFree(d.modelReasons))){
   throw Error('方案中的模型说明已损坏，请重新规划')
  }
  if(Object.hasOwn(d,'modelChanges')&&(!Array.isArray(d.modelChanges)||!modelPathsFree(d.modelChanges)))throw Error('方案中的模型变更已损坏，请重新规划')
  if(Object.hasOwn(d,'family')){
   let family
   try{family=normalizeFamily(d.family)}catch{throw Error('方案中的系列已损坏，请重新规划')}
   if(family!==d.family)throw Error('方案中的系列已损坏，请重新规划')
   resolved.family=family
  }
  if(Object.hasOwn(d,'editSource')){
   let source
   try{source=verifyEditSource(d.editSource)}catch{throw Error('方案中的原图来源已失效，请重新选择并重新规划')}
   resolved.editSource=source
  }
  if(resolved.family!==undefined||resolved.editSource){
   try{familyPolicy(resolved.family,resolved.editSource)}catch{
    throw Error('方案中的系列与原图需求不一致，请重新规划')
   }
  }
  if(Object.hasOwn(d,'familyTrace')){
   if(!validStoredFamilyTrace(d.familyTrace)||!modelPathsFree(d.familyTrace))throw Error('方案中的系列轨迹已损坏，请重新规划')
   if(d.family!==undefined&&d.family!==d.familyTrace.family)throw Error('方案中的系列轨迹与系列不一致，请重新规划')
   try{familyPolicy(d.family??d.familyTrace.family,resolved.editSource)}catch{
    throw Error('方案中的系列与原图需求不一致，请重新规划')
   }
   if(d.familyTrace.workflow!==d.workflow)throw Error('方案中的系列轨迹与工作流不一致，请重新规划')
   if(d.familyTrace.editSource!==undefined){
    if(!resolved.editSource||d.familyTrace.editSource.source!==resolved.editSource.source
     ||d.familyTrace.editSource.id!==resolved.editSource.id){
     throw Error('方案中的系列轨迹与原图来源不一致，请重新规划')
    }
   }else if(resolved.editSource){
    throw Error('方案中的系列轨迹缺少原图来源，请重新规划')
   }
   if((d.familyTrace.mode==='edit')!==!!resolved.editSource
    &&!(d.familyTrace.family==='qwen'&&d.familyTrace.mode==='text'&&!resolved.editSource)){
    throw Error('方案中的系列轨迹与原图模式不一致，请重新规划')
   }
   if(d.modelSelection&&d.modelSelection!==null){
    if(d.familyTrace.baseId!==d.modelSelection.baseId){
     throw Error('方案中的系列轨迹与底模选择不一致，请重新规划')
    }
    for(const chosen of Array.isArray(d.modelSelection.loras)?d.modelSelection.loras:[]){
     if(!d.familyTrace.loras.some(item=>item.id===chosen.id&&item.strength===chosen.strength)){
      throw Error('方案中的系列轨迹与 LoRA 选择不一致，请重新规划')
     }
    }
   }
   resolved.familyTrace=structuredClone(d.familyTrace)
   resolved.familyReasons=[...d.familyTrace.reasons]
   resolved.familySource=d.familyTrace.source||'default'
  }
  if(Object.hasOwn(d,'category')){
   let category
   try{category=normalizeCategory(d.category)}catch{throw Error('方案中的类别已损坏，请重新规划')}
   if(d.category!==category)throw Error('方案中的类别已损坏，请重新规划')
   resolved.category=category
  }
  if(Object.hasOwn(d,'localEdit')){
   const localEdit=validateStoredLocalEdit(d.localEdit)
   const sourceMatches=resolved.editSource
    &&resolved.editSource.source===localEdit.editSource.source
    &&resolved.editSource.id===localEdit.editSource.id
   if(d.family===undefined||d.family!==localEdit.family
    ||(resolved.editSource?!sourceMatches:!LOCAL_EDIT_BACKBONE_FAMILIES.has(localEdit.family))){
    throw Error('方案中的局部编辑系列或原图与计划不一致，请重新规划')
   }
   verifyStoredLocalEditAgainstPlan(d,input,localEdit)
   resolved.localEdit=localEdit
  }
  return resolved
 }
 // 未配置目录时该素材源直接不出现（不再指向任何固定本机路径）。
 const atlasDir=atlas?path.resolve(atlas):'',bankDir=bank?path.resolve(bank):''
 const paths={}
 if(atlasDir)paths.atlas=path.join(atlasDir,'data','agent-index.jsonl')
 if(bankDir)paths.style=path.join(bankDir,'styles.json')
 if(bankDir)paths.tag=path.join(bankDir,'tags_cn.json')
 const sources=Object.keys(paths).filter(k=>fs.existsSync(paths[k]))
 const cache=new Map()
 function search(type,q=''){
  if(!sources.includes(type))return []
  if(!cache.has(type)){
   const list=type==='atlas'?fs.readFileSync(paths.atlas,'utf8').trim().split(/\r?\n/).map(v=>JSON.parse(v)):type==='tag'?read(paths.tag).tags:read(paths.style)
   cache.set(type,list.filter(t=>!t.nsfw).map(t=>({zh:t.zh||t.name,en:t.en||t.tag,group:t.category_name||t.cat||t.desc})))
  }
  const keys=q.toLowerCase().trim().split(/\s+/)
  return cache.get(type).filter(t=>keys.every(k=>[t.zh,t.en,t.group].join(' ').toLowerCase().includes(k))).slice(0,28)
 }
 function workflowEntries(){
  return listWorkflowIds(workflows).flatMap(id=>{
   try{const e=readEntry(workflows,id);if(!e?.surface.enabled)return []
    const slots=e.surface.inputs
    const parameters=publicParameterCapabilities(workflowParameterCapabilities(slots))
    const selector=latentSelector(e)
    if(selector)for(const key of ['width','height'])parameters[key]={supported:true,reason:'',multiple:selector.multiple}
    return [{id,loras:describe(e.workflow,slots),hash:e.surface.workflowHash,
     parameters,
     ready:slots.some(s=>s.name==='prompt')&&!slots.some(s=>['image','mask'].includes(s.type)),negative:slots.find(s=>['negative','negative_prompt'].includes(s.name))?.name,entry:e}]
   }catch{return []}
  })
 }
 function entries(){
  return workflowEntries().map(({entry,...view})=>view)
 }
 // ComfyUI 能加载的文本编码器与 VAE；没连上过时为 null，适配退回本机模型档案。
 let loaderFiles=null
 let loaderFilesPending=null
 async function refreshLoaderFiles(waitMs=5000,force=false){
  if(typeof client?.objectInfo!=='function')return
  // 只读取，不顺带拉起 ComfyUI；失败就沿用上一次的名单，规划仍可继续。
  // 等待有上限，请求本身不中断：节点多的 ComfyUI 第一次回得慢，晚到的结果留给下一次。
  if(force||!loaderFilesPending){
   const own=client.objectInfo(force,{skipEnsure:true})
    .then(info=>{if(loaderFilesPending===own)loaderFiles=comfyComponents(info)}).catch(()=>{})
    .finally(()=>{if(loaderFilesPending===own)loaderFilesPending=null})
   loaderFilesPending=own
  }
  let timer
  await Promise.race([loaderFilesPending,new Promise(resolve=>{timer=setTimeout(resolve,waitMs)})])
  clearTimeout(timer)
 }
 function missingFilesError(missing,family){
  return Object.assign(Error(describeMissingFiles(missing,modelList(),{family})),{missingFiles:true})
 }
 // 规划与提交入口用：先同步 ComfyUI 的可选列表。报缺文件而名单来自缓存时，强制重读一次
 // 再试，这样用户补上文件后立刻重试就能成功，不用等缓存过期。
 async function withLoaderFiles(action){
  await refreshLoaderFiles()
  try{return await action()}
  catch(e){
   if(!e?.missingFiles||client?.lastInfoWasCached!==true)throw e
   await refreshLoaderFiles(5000,true)
   return action()
  }
 }
 function selectedBaseName(selection,family){
  const model=selection&&modelList().find(item=>item.id===selection.baseId)
  return model?.kind==='base'&&model.available&&model.family===family&&modelRoleOfName(model.name)==='base'?model.name:''
 }
 // `graph` 用来看最终生效的底模与 LoRA；`target` 是要写入步数的图，默认同一张。
 function settleSteps(graph,slots,family,requestedSteps,target=graph){
  const decision=adaptiveSteps({
   family,rows:graphLoraRows(graph).filter(row=>row.strength!==0),baseName:findBaseNode(graph)?.name??'',
   requested:requestedSteps,models:modelList(),
  })
  return settleSampling({workflow:target,slots,family,decision}).slots
 }
 // 网页档案用：模板换成本机文件后的样子。缺编码器或 VAE 的系列不列出来，免得选了才报错；
 // 还没连上过 ComfyUI 时无从核对，照常列出。
 function localTemplates(){
  if(!modelActive())return workflowEntries()
  return workflowEntries().flatMap(item=>{
   const family=familyWorkflowFamily(item.id)
   if(!family||!record(item.entry?.workflow))return [item]
   let local
   try{
    local=localizeTemplate({
     workflow:item.entry.workflow,slots:item.entry.surface.inputs,family,models:modelList(),components:loaderFiles,
     ...(Number.isInteger(item.entry.meta?.savedConfig?.steps)?{requestedSteps:item.entry.meta.savedConfig.steps}:{}),
    })
   }catch{return [item]}
   const {workflow,slots,adaptation}=local
   if(adaptation.missing.some(entry=>['clip','vae'].includes(entry.role)&&!entry.unverified))return []
   return [{...item,localized:true,entry:{...item.entry,workflow,surface:{...item.entry.surface,inputs:slots}}}]
  })
 }
 // 自检用：每个文生图系列在这台机器上能不能直接出图，不能则说明缺什么。
 function familyReadiness(objectInfo){
  const components=comfyComponents(objectInfo),models=modelList(),labels={krea2:'Krea 2',moss:'MOSS',qwen:'Qwen'}
  return workflowEntries().flatMap(({id,entry})=>{
   const family=familyWorkflowFamily(id)
   if(!labels[family]||!record(entry?.workflow))return []
   let missing
   try{missing=adaptWorkflowFn({workflow:entry.workflow,family,models,components}).missing.filter(item=>item.role!=='accelerator')}
   catch{return []}
   const reason=missing.map(item=>item.role==='base'?`没有 ${labels[family]} 底模`:describeMissingFiles([item],models,{family})).join('，')
   return [{family,label:labels[family],ready:!missing.length,reason}]
  })
 }
 function composePlan(input,names){
  const {id,hash,prompt,effectivePrompt,negative='',count=1,seed=null,loras,width,height,steps}=input
  const templates=workflowEntries()
  const found=templates.find(t=>t.id===id&&t.ready)
  if(!found||found.hash!==hash)throw Error('模板不可用或已变更，请刷新页面')
  const localEdit=input.localEdit===undefined?undefined:validateStoredLocalEdit(input.localEdit)
  if(localEdit){
   if(localEdit.workflowId!==undefined&&localEdit.workflowId!==id){
    throw Error('局部编辑计划中的工作流与当前模板不一致，请重新规划')
   }
   if(localEdit.workflowHash!==undefined&&localEdit.workflowHash!==hash){
    throw Error('局部编辑计划中的工作流版本已变化，请重新规划')
   }
   if(count!==1)throw Error('局部编辑只能签发一张生成任务')
  }
  // 与 normalizeRequest 同口径：空白 series 等于未指定。
  const requestedFamily=typeof input.family==='string'&&!input.family.trim()?undefined:input.family
  let family=normalizeFamily(requestedFamily??localEdit?.family)
  const tracedFamily=input.familyTrace?.family===undefined?undefined:normalizeFamily(input.familyTrace.family)
  if(family&&tracedFamily&&family!==tracedFamily)throw Error('系列与已保存的系列轨迹不一致，请重新规划')
  family=family??tracedFamily??familyWorkflowFamily(id)
  const editSource=input.editSource?normalizeEditSource(input.editSource):undefined
  if(localEdit){
   if(family!==localEdit.family)throw Error('局部编辑系列与工作流系列不一致，请重新规划')
   if(editSource){
    if(editSource.source!==localEdit.editSource.source||editSource.id!==localEdit.editSource.id){
     throw Error('局部编辑原图与计划不一致，请重新规划')
    }
   }else if(!LOCAL_EDIT_BACKBONE_FAMILIES.has(localEdit.family)){
    throw Error('局部编辑原图与计划不一致，请重新规划')
   }
  }
  if(!family&&editSource){
   try{family=templateFamily(found,modelList())}catch{}
   if(!family||!['qwen','fibo2'].includes(family))throw Error('原图编辑模板无法识别可用系列，请重新选择模板')
  }
  if(family||editSource)familyPolicy(family,editSource)
  if(family&&familyWorkflowFamily(id)&&familyWorkflowFamily(id)!==family)throw Error('工作流与所选系列不一致')
  if(effectivePrompt!==undefined&&(typeof effectivePrompt!=='string'||typeof prompt!=='string'
   ||effectivePrompt.length<=prompt.length||!effectivePrompt.startsWith(prompt)||effectivePrompt.includes('\0'))){
   throw Error('实际提示词必须完整保留原提示词，请重新规划')
  }
  const actualPrompt=effectivePrompt===undefined?prompt:effectivePrompt
  if(typeof prompt!=='string'||!prompt.trim()||typeof actualPrompt!=='string'||!actualPrompt.trim()
   ||typeof negative!=='string'||actualPrompt.length+negative.length>16000)throw Error('请填写提示词，合计不超过 16000 字')
  if(![1,2,3,4].includes(count)||seed!==null&&(!Number.isSafeInteger(seed)||seed<0||seed>4294967292))throw Error('张数或种子无效')
  if(loras!==undefined&&input.modelSelection!==undefined)throw Error('手动 LoRA 修改不能与模型档案锁定同时提交')
  if(input.modelSelection!==undefined&&!validSelection(input.modelSelection))throw Error('modelSelection 必须是 {baseId,loras:[{id,strength}]} 或 null')
  const evidence=normalizeEvidence(input.evidence)
  const pinnedModel=!!input.pinnedModel
  const hasSelection=Object.hasOwn(input,'modelSelection')
  const requested=hasSelection&&input.modelSelection!==null?normalizeSelection(input.modelSelection):null
  const modelEnabled=modelActive()
  const modelProtocol=modelEnabled||hasSelection
  let entry=found.entry
  const familyRoute=!!(input.family||input.familyTrace||editSource||isFamilyWorkflow(id))
  if(familyRoute&&family&&['qwen','fibo2'].includes(family)){
   if(typeof withFamilySourceFn!=='function')throw Error('系列原图模板转换器暂不可用')
   const placeholder=family==='fibo2'?FAMILY_INPUT_PLACEHOLDER:editSource?FAMILY_INPUT_PLACEHOLDER:null
   const sourced=withFamilySourceFn(entry,family,placeholder)
   if(!record(sourced)||!record(sourced.workflow)||!record(sourced.surface)||!Array.isArray(sourced.surface.inputs)){
    throw Error('系列模板原图模式转换失败，请刷新模板')
   }
   entry=sourced
  }
  entry=exposeSize(entry,width,height)
  let workflow=structuredClone(entry.workflow)
  let slots=structuredClone(entry.surface.inputs)
  // Architecture-adaptive backbone: bind the template's loaders to the local
  // files of the same architecture and pick a LoRA-appropriate step count.
  // Without an accelerator LoRA the template's accelerated steps are too low,
  // so the plain base-model step count is used and the reason is reported.
  let adaptation=null
  const adaptFamily=family??familyWorkflowFamily(id)
  // 采样档位（速度）与加速判定走同一套规则：加速模板保留真实 4/8 步，
  // 普通模板才按 preview/fine 调整，避免网页快捷档位把 Turbo 模板改坏。
  let templateAccel=null
  try{templateAccel=templateAcceleration({template:{id,entry},models:modelList()})}catch{templateAccel=null}
  const speedMode=normalizeSpeed(input.speed)
  const speedSteps=input.speed!==undefined||steps!==undefined
   ?(steps!==undefined?steps:adjustStepsForSpeed({steps:templateAccel?.steps,speed:speedMode,accelerated:templateAccel?.accelerated===true}))
   :undefined
  // 用户另存工作流时选定的步数同样是明确的选择，不能被系列的默认步数盖掉。
  const requestedSteps=speedSteps??(Number.isInteger(entry?.meta?.savedConfig?.steps)?entry.meta.savedConfig.steps:undefined)
  let degraded=false
  if(adaptFamily&&modelActive()){
   try{
    const local=localizeTemplate({
     workflow,slots,family:adaptFamily,models:modelList(),components:loaderFiles,
     baseName:selectedBaseName(requested,adaptFamily),
     ...(requestedSteps!==undefined?{requestedSteps}:{}),
    })
    ;({workflow,slots,adaptation,degraded}=local)
   }catch{adaptation=null}
  }
  // 后面的绑定与槽位核对都以适配后的模板为准，否则步数、编码器和 VAE 会被模板里
  // 作者自己的文件名与加速步数盖回去。
  const localEntry={...entry,workflow,surface:{...entry.surface,inputs:slots}}
  const args={prompt:actualPrompt.trim(),seed:seed??randomInt(4294967292)}
  if(negative&&found.negative)args[found.negative]=negative
  let pinned=null
  const plannedReasons=pinnedModel&&Array.isArray(input.decision?.modelReasons)?[...input.decision.modelReasons]:null
  const plannedChanges=pinnedModel&&Array.isArray(input.decision?.modelChanges)?structuredClone(input.decision.modelChanges):null
  const familyReasons=Array.isArray(input.familyReasons)
   ?input.familyReasons.filter(reason=>typeof reason==='string'&&reason.trim()).map(reason=>reason.trim()).slice(0,12)
   :[]
  let modelReasons=plannedReasons??(familyReasons.length?[...familyReasons]:['未指定模型档案锁定，沿用 P1 模板与手动参数。'])
  let modelChanges=[]
  let selected=[]
  const explicit=hasSelection&&input.modelSelection!==null
  const automatic=!pinnedModel&&!hasSelection&&modelEnabled&&loras===undefined
   &&entry?.meta?.savedConfig?.modelFrozen!==true
  if(explicit&&!modelEnabled)throw Error('模型服务未启用，不能锁定模型选择')
  if(pinnedModel&&hasSelection&&!modelEnabled)throw Error('模型服务未启用，原计划的模型锁定不能应用')
  if(explicit||automatic){
   // 受保护加速件占满可写槽位的模板（studio23-krea2/moss）也要能写 1 个普通 LoRA：
   // 只要锁定选择里有普通 LoRA 就交给 expandSlots / bindSelection 重建原生链。
   const source=explicit&&requested.loras.length>=1
    ?expandSlots({graph:workflow,selection:requested,models:modelList()}):workflow
   const chosen=modelChoice(source,args.prompt,explicit?requested:null,evidence)
   pinned=chosen.selection===null?null:normalizeSelection(chosen.selection)
   if(!plannedReasons){
    modelReasons=[...(familyReasons.length?familyReasons:[]),...chosen.reasons]
   }
   modelChanges=plannedChanges??structuredClone(chosen.changes)
   if(pinned!==null&&loras!==undefined)throw Error('手动 LoRA 修改与自动模型绑定冲突，请明确锁定模型或恢复手动参数')
   if(pinned!==null){
    workflow=structuredClone(chosen.graph)
    slots=modelSlotsOnly(localEntry,workflow)
    // 模型服务可能换了底模：步数按最终的底模与 LoRA 重算，不沿用适配时的结论。
    if(adaptation)slots=settleSteps(workflow,slots,adaptFamily,requestedSteps)
    // 锁定的底模在适配时就已换好，绑定器看不到这次改动，补记到变更清单里。
    const swapped=plannedChanges?null:adaptation?.changes?.find(item=>item.role==='base')
    if(swapped)modelChanges.unshift({nodeId:swapped.nodeId,classType:workflow[swapped.nodeId]?.class_type,field:swapped.field,before:swapped.from,after:swapped.to})
   }
  }
  // 底模/CLIP/VAE 缺失必须在提交前说清楚；锁定了底模的方案同样要检查编码器和 VAE。
  // ComfyUI 没连上、无从核对的（unverified）不拦：提交时会先启动它，再核对一次。
  const blockingMissing=(adaptation?.missing??[]).filter(item=>item.role!=='accelerator'&&!item.unverified&&!(item.role==='base'&&pinned!==null))
  if(blockingMissing.length)throw missingFilesError(blockingMissing,adaptFamily)
  const parameters=applyRenderParameters(slots,args,{width,height,steps})
  if(localEdit){
   if(slots.some(slot=>slot.name==='width'))args.width=localEdit.width
   if(slots.some(slot=>slot.name==='height'))args.height=localEdit.height
  }
  selected=configure(workflow,slots,args,loras,names)
  // 手动把加速 LoRA 关掉或打开后，步数要跟着最终的图走。
  if(adaptation&&loras!==undefined)slots=settleSteps(applyVariables(workflow,slots,args).workflow,slots,adaptFamily,requestedSteps,workflow)
  const effective=applyVariables(workflow,slots,args).workflow
  if(pinned!==null){
   const remaining=bindSelection({graph:effective,models:modelList(),selection:pinned})
   if(remaining.changes.length)throw Error('最终提交图未忠实保留锁定模型，已拒绝')
   // A file used by the other type of base loader is ambiguous, even if
   // both templates have the same architecture or the binding was a no-op.
   const fileKey=node=>{
    const key=node?.class_type==='CheckpointLoaderSimple'?'ckpt_name':node?.class_type==='UNETLoader'?'unet_name':null
    const name=key&&node.inputs?.[key]
    return typeof name==='string'?name.replaceAll('\\','/').toLowerCase():''
   }
   const base=Object.values(effective).find(node=>fileKey(node))
   if(!base||templates.some(t=>Object.values(t.entry.workflow).some(node=>
     fileKey(node)===fileKey(base)&&node.class_type!==base.class_type))){
    throw Error('底模与加载器的对应关系不明确，请核对 CheckpointLoaderSimple 和 UNETLoader 的模型文件')
   }
   selected=boundLoras(effective)
   const projected=modelSlotsOnly(localEntry,effective)
   if(projected.length!==slots.length)throw Error('最终提交图与预检参数槽位不一致，已拒绝')
  }
  checkLoras(selected,effective.steps??effective.ks_steps)
  const check=validateGeneration({toolName:'comfyui_run',args:{workflow:{id},vars:effective},workbenchDir:workflows,cwd:root,workspaceRoot:root})
  if(!check.ok)throw Error(check.violations.map(v=>v.message).join(' / '))
  const recipe=sop.loadRegistry().recipes.find(r=>r.template_id===id&&r.status!=='deprecated')?.id||'studio-'+hash.slice(0,10)
  let familyTrace
  if(family){
   let actualLoras=selected
   try{actualLoras=boundLoras(effective)}catch{}
   familyTrace=buildFamilyTrace({
    family,workflow:id,effective,
    baseId:pinned?.baseId??null,loras:actualLoras,models:modelList(),
    editSource,reasons:familyReasons.length?familyReasons:modelReasons,
    source:input.familySource??input.familyTrace?.source??'default',
    modelApplied:pinned!==null,
   })
  }
  const adaptationReasonsExtra=adaptation&&Array.isArray(adaptation.reasons)?adaptation.reasons:[]
  const lockedLocalEdit=localEdit?{...localEdit,workflowId:id,workflowHash:hash}:undefined
  // 统一的加速结论：以最终提交图为准（真实加速件 + 真实 KSampler 步数），
  // 不再沿用适配前模板的静态结论；网页预览与 MCP 规划读到同一个标签。
  let accelerationInfo=null
  try{accelerationInfo=graphAcceleration({workflow:effective,models:modelList()})}catch{accelerationInfo=null}
  // Report what is actually submitted: a model-archive lock rebuilds the graph,
  // so the sampler in `effective` wins over the template-level decision.
  const submittedSteps=Object.values(effective).map(node=>node?.inputs?.steps)
   .find(value=>typeof value==='number'&&Number.isFinite(value))
  const stepsUsed=accelerationInfo?.steps
   ??(typeof submittedSteps==='number'?submittedSteps:undefined)
   ??adaptation?.steps??effective.steps??effective.ks_steps
  const accelerated=accelerationInfo?.accelerated===true
  const accelerationText=degraded
   ?(accelerationInfo?.baseTurbo
     ?`${accelerationInfo.acceleration}；模板加速件缺失，已按底模加速执行`
     :'加速件缺失，已回退常规步数')
   :(accelerationInfo?.acceleration??'原生工作流')
  // 执行方案签名必须包含提示词与尺寸，同一请求在网页与 MCP 得到同一签名。
  const latentSize=(()=>{
   for(const node of Object.values(effective)){
    if(!record(node)||!record(node.inputs))continue
    if(!/Empty.*Latent/i.test(String(node.class_type??'')))continue
    if(Number.isInteger(node.inputs.width)&&Number.isInteger(node.inputs.height)){
     return {width:node.inputs.width,height:node.inputs.height}
    }
   }
   return null
  })()
  const sizeWidth=Number.isInteger(args.width)?args.width:Number.isInteger(width)?width:latentSize?.width??null
  const sizeHeight=Number.isInteger(args.height)?args.height:Number.isInteger(height)?height:latentSize?.height??null
  const coldStart=Array.isArray(input.familyColdStart)?input.familyColdStart:[]
  // 签名必须覆盖「真正提交的那套 LoRA」：手动 LoRA、模型档案锁定、模板自带的
  // 受保护加速件都来自最终执行图，所以 loras:[] 与 loras:[x] 必然不同。
  const signatureLoras=(()=>{
   try{
    return boundLoras(effective).map(row=>({id:row.name,strength:row.strength}))
   }catch{
    return (Array.isArray(selected)?selected:[])
     .filter(row=>row&&row.enabled!==false)
     .map(row=>({id:row.name,strength:row.strength}))
   }
  })()
  // `id`/`template` 是模板标识，`workflow` 是提交图本身（执行入口按图提交）。
  return {id,hash,template:id,count,args,workflow,slots,recipe,loras:selected,
   parameters,modelSelection:pinned,modelApplied:pinned!==null,modelReasons,modelChanges,modelProtocol,
   negative,
   ...(stepsUsed!==undefined?{steps:stepsUsed}:{}),
   planSignature:planFingerprint({
    family,workflow:id,baseId:pinned?.baseId??familyTrace?.baseId??null,
    loras:signatureLoras,steps:stepsUsed,accelerated,
    prompt:actualPrompt,negative,width:sizeWidth,height:sizeHeight,
   }),
   accelerated,acceleration:accelerationText,
   ...(accelerationInfo?.acceleratedBy?{acceleratedBy:accelerationInfo.acceleratedBy}:{}),
   ...(degraded?{degraded:true}:{}),
   ...(input.familyUnverified===true?{unverified:true}:{}),
   ...(coldStart.length?{coldStart:coldStart.map(item=>({id:item.id,name:item.name,strength:item.strength,evidence:item.evidence,verified:false,reason:item.reason})),unverified:true}:{}),
   ...(adaptationReasonsExtra.length?{modelReasons:[...modelReasons,...adaptationReasonsExtra]}:{}),
   ...(family?{family}:{}),...(editSource?{editSource}:{}),...(familyTrace?{familyTrace}:{}),
   ...(lockedLocalEdit?{localEdit:structuredClone(lockedLocalEdit)}:{})}
 }
 let busy=false
 async function execute(j,p){
  const outputDir=path.join(root,'renders',j.id)
  let temporaryUpload=null
  try{
   if(service){
    j.stage='连接或启动 ComfyUI';save()
    await service.ready()
   }
   // 规划时 ComfyUI 可能还没启动：现在拿它的可选列表把编码器和 VAE 最后核对一次。
   const componentFamily=p.family??familyWorkflowFamily(p.id)
   if(componentFamily&&modelActive()){
    await refreshLoaderFiles(30000)
    if(loaderFiles){
     const bind=()=>bindComponents({workflow:p.workflow,slots:p.slots,family:componentFamily,models:modelList(),components:loaderFiles})
     let bound=bind()
     if(bound.missing.length&&client.lastInfoWasCached===true){await refreshLoaderFiles(30000,true);bound=bind()}
     if(bound.missing.length)throw missingFilesError(bound.missing,componentFamily)
     p={...p,workflow:bound.workflow,slots:bound.slots}
    }
   }
   fs.mkdirSync(outputDir,{recursive:true})
   let executionWorkflow=p.workflow
   let runtimeSlots=p.slots
   let runtimeArgs={...p.args}
   let preservation=null
   const localEdit=p.localEdit||null
   if(p.editSource||localEdit){
    const family=localEdit?.family??p.familyTrace?.family
     if(!LOCAL_EDIT_FAMILIES.has(family)||!uploadFamilySourceFn){
     throw Error('原图编辑服务不可用，未提交生成')
    }
     const uploadSource=localEdit?.editSource??p.editSource
     if(!uploadSource)throw Error('局部编辑缺少原图来源，未提交生成')
    let uploaded
     try{uploaded=await uploadFamilySourceFn({client,source:uploadSource,studio:studioApi,root})}
    catch(e){
     if(typeof e?.message==='string'&&/^(原图|图库|参考|本机|编辑)/.test(e.message)&&modelPathsFree(e.message))throw Error(e.message)
     throw Error('原图上传失败，未提交生成')
    }
    temporaryUpload=uploaded
     if(family==='qwen'||family==='fibo2'){
      if(!withFamilySourceFn)throw Error('原图编辑服务不可用，未提交生成')
      const sourced=withFamilySourceFn({workflow:p.workflow,surface:{inputs:p.slots},meta:{}},family,uploaded)
      if(!record(sourced)||!record(sourced.workflow))throw Error('编辑工作流转换失败，未提交生成')
      executionWorkflow=sourced.workflow
      if(family==='qwen'&&(localEdit||p.slots.some(slot=>slot.name==='resolution'))){
       const effective=localEdit?null:applyVariables(executionWorkflow,p.slots,p.args).effective
       const targetWidth=localEdit?.width??effective?.width
       const targetHeight=localEdit?.height??effective?.height
       const sizedArgs={...p.args}
       sizeQwenEdit(executionWorkflow,sizedArgs,targetWidth,targetHeight)
       // sizeQwenEdit pins the encoder to resolution 0 after adding
       // ResizeAndPadImage. Do not feed that internal sentinel back through a
       // user-facing slot validator; the execution graph already carries 0.
       runtimeArgs={...sizedArgs}
       delete runtimeArgs.resolution
       runtimeSlots=p.slots.filter(slot=>slot.name!=='resolution')
      }
    }
    if(localEdit){
     if(typeof attachPixelCompositeFn!=='function')throw Error('局部编辑像素执行器不可用，未提交生成')
     let objectInfo
     try{objectInfo=await client.objectInfo(true)}
     catch{throw Error('读取 ComfyUI 节点能力失败，未提交局部编辑')}
     if(!record(objectInfo))throw Error('缺少 ComfyUI 节点能力，未提交局部编辑')
     const attached=await attachPixelCompositeFn({
      root,studio:studioApi,client,workflow:executionWorkflow,
      family,localEdit,objectInfo,
      ...(LOCAL_EDIT_BACKBONE_FAMILIES.has(family)?{uploaded}:{}),
     })
     if(!record(attached)||!record(attached.workflow)||!record(attached.record)){
      throw Error('局部编辑合成结果无效，未提交生成')
     }
     executionWorkflow=attached.workflow
     preservation=structuredClone(attached.record)
     validateOutsideComposite(executionWorkflow)
    }
   }
   for(let i=0;i<p.count;i++){
    const seed=p.args.seed+i
    j.stage='校验节点';save()
    const vars={...runtimeArgs,seed}
    if(p.modelSelection){
     const finalGraph=applyVariables(executionWorkflow,runtimeSlots,vars).workflow
     const remaining=bindSelection({graph:finalGraph,models:modelList(),selection:p.modelSelection})
     if(remaining.changes.length)throw Error('最终提交图与锁定模型选择不一致，已拒绝提交')
    }
    const applied=applyVariables(executionWorkflow,runtimeSlots,vars)
    const snapshot=renderRecord(applied.workflow,applied.effective,j)
    if(preservation)snapshot.preservation=structuredClone(preservation)
    j.submittingSeed=seed;save()
    const s=await submitWorkflow({client,workflow:executionWorkflow,slots:runtimeSlots,vars,workflowId:p.id,workflowHash:p.hash,outputDir})
    j.current=s.promptId;j.stage='排队或生成中';save()
    const out=await waitForRun(client,s.promptId,{timeoutMs:1800000,pollIntervalMs:1000,progressStream:true,onProgress:t=>{
     const step=sample(t)
     if(step&&j.current===s.promptId&&!j.end){j.stage='当前节点采样';j.progress=step}
    }})
    delete j.progress
    if(out.pending)throw Error('等待超时，请按任务编号核对队列，勿重复提交')
    j.stage='自动登记';save()
    if(!out.metadataPath)throw Error('未收到登记文件，原始产物保留在任务目录')
    j.metadataPath=out.metadataPath;save()
    const a=sop.recordRun({sidecar:out.metadataPath,recipe_id:p.recipe,project_slug:'studio',verdict:'pending'})
    const actual=artifactRecord(snapshot,()=>sop.resolveArtifactImage(a))
    if(!j.images.length){
     j.renderRecord=actual
     for(const name of ['width','height','steps','cfg','sampler','negative'])if(actual[name]!==undefined&&(j[name]===undefined||name==='negative'))j[name]=actual[name]
    }
    j.images.push({batch_id:a.batch_id,image_id:a.image_id,seed,selected:false,at:Date.now(),renderRecord:actual})
    forgetRun(s.promptId);delete j.current;delete j.submittingSeed;delete j.metadataPath;save()
   }
  }catch(e){
   let message=typeof e?.message==='string'?e.message:'生成任务失败'
   if(temporaryUpload&&message.includes(temporaryUpload))message='原图提交失败，临时引用已隐藏'
   j.error=message
   if(j.current||j.submittingSeed!==undefined)j.uncertain=true
  }
  finally{
   delete j.progress;j.end=Date.now();j.stage=j.uncertain?'待核对':j.error?'未全部完成':'待选片';busy=false;save()
   // A completed batch should not wait for the next periodic gallery refresh.
   if(j.images.length && gallery && !galleryClosed)
    void Promise.resolve().then(()=>galleryApi.scan()).catch(()=>{})
  }
 }
 function preflight(raw,names){
  const rejected=localEditRejection(raw)
  if(rejected)throw rejected
  const input=resolveInput(raw)
  const p=composePlan(input,names)
  const decision=recommend({...input,workflow:p.id})
  if(Object.hasOwn(decision,'category')&&normalizeCategory(decision.category)!==(input.category||''))throw Error('经验服务返回的类别与请求不一致，已拒绝')
  if(input.decision&&fingerprint(decision.evidence)!==fingerprint(input.decision.evidence))throw Error('经验已变化，请重新规划')
  if(input.decision&&Object.hasOwn(input.decision,'category')&&decision.category!==input.decision.category)throw Error('计划类别与当前请求不一致，请重新规划')
  if(input.decision&&p.modelProtocol&&input.decision.modelSelection!==undefined&&!sameSelection(input.decision.modelSelection,p.modelSelection))throw Error('模型锁定已变化，请重新规划')
  if(input.decision&&!sameFamilyTrace(input.decision.familyTrace,p.familyTrace))throw Error('系列或原图计划已变化，请重新规划')
  if(input.localEdit||p.localEdit){
   if(!input.localEdit||!p.localEdit||!sameValue(input.localEdit,p.localEdit)){
    throw Error('局部编辑计划已变化，请重新规划')
   }
  }
  return {...p,decision:input.decision||decision}
 }
 function start(raw,names){
  const rejected=localEditRejection(raw)
  if(rejected)throw rejected
  const input=resolveInput(raw)
  const key=input.requestId||randomUUID()
  const evidence=normalizeEvidence(input.evidence)
  const stampInput=[input.session,input.project||'studio',input.id,input.hash,input.prompt,input.negative,input.seed,input.count,input.loras,input.ignoreMemory]
  if(input.effectivePrompt!==undefined)stampInput.push(input.effectivePrompt)
  if(input.width!==undefined||input.height!==undefined||input.steps!==undefined){
   stampInput.push([input.width??null,input.height??null,input.steps??null])
  }
  if(input.family!==undefined||input.editSource!==undefined){
   stampInput.push(['family23',input.family??null,input.editSource?{source:input.editSource.source,id:input.editSource.id}:null])
  }
  if(input.localEdit){
   const edit=input.localEdit
   stampInput.push(['localEdit25',edit.family,
    [edit.editSource.source,edit.editSource.id],
    [edit.mask.source,edit.mask.id,edit.mask.polarity],
    edit.width,edit.height,edit.imageDigest,edit.maskDigest,
    edit.parentImageId??null,edit.workflowId??null,edit.workflowHash??null,
    edit.autoRegion?[
     edit.autoRegion.target,edit.autoRegion.confidence,
     edit.autoRegion.coverage,edit.autoRegion.featherPx,
    ]:null])
  }
  // Keep P1's exact fingerprint unless a model lock or evidence participates.
  // Automatic selection always requires evidence, so a bare P1 request keeps
  // its original identity even after the local model feature is enabled.
  if(input.modelSelection!==undefined||evidence!==undefined)stampInput.push(input.modelSelection===undefined?undefined:input.modelSelection===null?null:normalizeSelection(input.modelSelection),evidence)
  // P3 category identity stays nested so an old P1/P2 stamp cannot collide
  // with a P3 request, while uncategorized requests keep their original stamp.
  const stamp=fingerprint(input.category?[...stampInput,[input.category]]:stampInput)
  const previous=findRequest(jobs,key,stamp)
  if(previous)return previous
  if(busy)throw Error('当前任务尚未结束')
  const p=preflight(raw,names)
  const carriedEvidence=p.decision.evidence.map(({imageId,source,rev,category,dimensions})=>({
   imageId,source,rev,...(category?{category}:{}),
   ...(dimensions&&Object.keys(dimensions).length?{dimensions:{...dimensions}}:{}),
  }))
  const parentImageId=p.localEdit?.parentImageId??input.revision?.parentImageId
  const j={id:randomUUID(),requestId:key,...(/^c2lab-[a-z0-9]+$/i.test(input.session||'')?{experiment:true}:{}),fingerprint:stamp,project:p.decision.project,recipe:p.recipe,workflowHash:p.hash,
   ...(input.source==='dsh'&&input.session?{conversationGroup:createHash('sha256').update(JSON.stringify([p.decision.project,input.session])).digest('hex').slice(0,20)}:{}),
   source:input.source==='dsh'?'dsh':input.source==='create'?'create':'studio',
   ...(parentImageId?{parentImageId,revisionMode:input.revision?.mode||'revise'}:{}),
   decision:{planId:p.decision.planId,reason:p.decision.reason,evidence:carriedEvidence},
   start:Date.now(),template:p.id,loras:p.loras,count:p.count,prompt:p.args.prompt,negative:input.negative||'',images:[],seed:p.args.seed,
   ...(input.width!==undefined?{width:input.width}:{}),
   ...(input.height!==undefined?{height:input.height}:{}),
   ...(input.steps!==undefined?{steps:input.steps}:{}),
   ...(input.category?{category:input.category}:{}),
   ...(p.familyTrace?{family:p.familyTrace.family,familyTrace:structuredClone(p.familyTrace)}:{}),
   ...(p.familyTrace?.editSource?{editSource:{source:p.familyTrace.editSource.source,id:p.familyTrace.editSource.id}}:{}),
   ...(p.localEdit?{localEdit:structuredClone(p.localEdit)}:{}),
  }
  if(p.modelProtocol){
   j.modelSelection=cloneSelection(p.modelSelection)
   j.modelReasons=[...p.modelReasons]
   j.modelChanges=p.modelChanges
  }
  jobs.unshift(j)
  try{save()}catch(e){jobs.shift();throw e}
  busy=true;void execute(j,p);return j
 }
 function review(data){
  data=normalizeReview(data)
  const j=jobs.find(job=>job.images.some(a=>a.image_id===data.imageId))
  if(!j?.end||projectName(data.project)!==(j.project||'studio'))throw Error('该项目中没有此已完成作品')
  const a=j.images.find(a=>a.image_id===data.imageId)
  const result=memory.review(data,verdict=>{
   sop.setVerdict({batch_id:a.batch_id,image_id:a.image_id,verdict,via:'studio'})
   a.selected=verdict==='adopted'
   j.stage='已保存';save()
  })
  if(data.verdict==='read'&&!result.feedback&&a.selected)result.feedback={verdict:'adopted',project:j.project||'studio',note:'',scope:'project'}
  return result
 }
 async function reconcile({id}){
  const j=jobs.find(x=>x.id===id)
  if(!j?.uncertain||busy)throw Error('任务无需核对或正在运行')
  busy=true
  try{
   await reconcileJob(j,{client,save,record:metadataPath=>sop.recordRun({sidecar:metadataPath,recipe_id:j.recipe,project_slug:'studio',verdict:'pending'})})
   return {id:j.id,stage:j.stage,uncertain:!!j.uncertain,error:j.error,images:j.images.length}
  }finally{busy=false}
 }
 function select({id,selected}){
  const j=jobs.find(j=>j.id===id)
  if(!j?.end||!Array.isArray(selected)||!selected.every(v=>j.images.some(a=>a.image_id===v)))throw Error('请检查选片范围')
  for(const a of j.images){
   const pick=selected.includes(a.image_id)
   if(a.selected===pick)continue
   review({project:j.project||'studio',imageId:a.image_id,verdict:pick?'adopted':'undo',scope:'task'})
  }
  j.stage='已保存';save();return j
 }
 function image(id){
  const a=jobs.flatMap(j=>j.images).find(a=>a.image_id===id)
  if(!a)throw Error('没有这张作品')
  return sop.resolveArtifactImage(a)
 }
 function resolveArtifact(artifact){
   const source=jobs.find(job=>Array.isArray(job.images)&&job.images.some(item=>item.image_id===artifact.image_id))
   if(!source)throw Error('missing')
   const resolved=sop.resolveArtifactImage(artifact)
   const live=jobs.find(job=>Array.isArray(job.images)&&job.images.some(item=>item.image_id===artifact.image_id))
   if(source!==live)throw Error('changed')
   return resolved
 }
 async function assessLocal({imageId:targetImageId,project:mimeProject}){
   const manual={status:'pending_manual',source:'none',scores:{},observations:[]}
   if(visionClosed())return manual
   // Research evaluation is deliberately local-only. Never reuse a host
   // service that might also carry cloud providers or cloud grants.
   const local=record(visionOptions)&&typeof visionOptions.local==='function'?visionOptions.local:null
   if(!local)return manual
   let evaluator
   try{evaluator=createVision({root,local})}catch{return manual}
   try{
    const value=await evaluator.evaluate({imageId:targetImageId,project:mimeProject,mode:'experiment',requested:true,loadImage:async()=>{
     const scope=completedArtifact({project:mimeProject,imageId:targetImageId})
     const a=sop.resolveArtifactImage(scope.a)
     const mime=a.mime||{'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp'}[path.extname(a.path).toLowerCase()]
     if(!/^image\/[a-z0-9.+-]+$/i.test(mime))throw Error('视觉作品格式不支持')
     return {bytes:await fs.promises.readFile(a.path),mime}
    }})
    const checked=publicAssessment(value)
    return checked.status==='evaluated'&&checked.source==='local'?checked:manual
   }catch{return manual}
  }
  const research=createResearchBridge({
   labFactory:({root:labRoot,inspect,dispatch,now})=>createLab({root:labRoot,inspect,dispatch,now}),
   root,options:researchOptions,
   getBusy:()=>busy,
   getEntries:()=>workflowEntries(),
   getModels:()=>modelList(),
   getJobs:()=>jobs,
   startNative:(request)=>start(request),
   verifyModels:diskModelRoots?verifyModelFiles:null,
   resolveArtifact,
   assessLocal,
 })
 const discovery=createDiscoveryBridge({
  root,options:discoveryOptions,
  getModels:()=>modelList(),
  measureModel:diskModelRoots?measureDiskModel:null,
  research:(request)=>research.research(request),
 })
  const iteration=createIterationBridge({
   root:path.join(root,'p6-iteration'),options:iterationOptions,
   getBusy:()=>busy,
   getEntries:()=>workflowEntries(),
   getModels:()=>modelList(),
   getJobs:()=>jobs,
   preflight:(request)=>preflight(request),
   recommend:(request)=>recommend(request),
   startNative:(request)=>start(request),
   resolveArtifact,
   assessLocal,
   localVisionAvailable:record(visionOptions)&&typeof visionOptions.local==='function'&&!visionClosed(),
   verifyModels:diskModelRoots?verifyModelFiles:null,
  })
  // root 是工作室 API 的正式属性：handler 通过它定位 references 等数据目录。
  // 外部（local.js / index.js）仍可以补丁赋值，但直接 handler(studio({root}), ...) 也不会再回退。
  const studioApi={...helpers(atlasDir,skills,fetch,root),root,entries,search,sources,historicalImage:memory.historicalImage,projects:()=>[...new Set(['studio',...jobs.map(j=>j.project||'studio'),...memory.projects()])],models:()=>displayedModels(),authorImage,scanModels,modelScanState,registerMask:bytes=>registerMask(root,bytes),close,discoverClosed,prepare,prepareAuto,preflight,review,reconcile,start,select,image,vision:visionRoute,evaluateVision,research:research.research,researchTick:research.tick,closeResearchAuto:research.closeAuto,researchAutoEnabled:()=>research.autoEnabled,discover:discovery.discover,iterate:iteration.iterate,iterateTick:iteration.tick,iterateCompare:iteration.compare,refreshLoaderFiles,withLoaderFiles,familyReadiness,resolvePlan:({planId,session}={})=>memory.resolve(planId,session),state:()=>({busy,jobs})}
  const v2Routes=routing(root,dshVision)
  const reviewer=createDailyReviewer({root,dshVision:configureReviewer(v2Routes,dshVision)})
  studioApi.dailyInspection=()=>{
   try{
    const state=reviewer.inspect()
    return {
     mode:typeof state?.mode==='string'?state.mode:'unavailable',
     ready:state?.ready===true
    }
   }catch{
    return {mode:'unavailable',ready:false}
   }
  }
  const daily=createStudioDaily({root,studioApi,reviewer})
  studioApi.daily=async request=>{
   if(!record(request)||typeof request.action!=='string')throw Error('日常优化请求无效')
   const {action,...args}=request
   if(!['start','state','stop','resume','image'].includes(action)||typeof daily[action]!=='function')throw Error('日常优化操作无效')
   if(action==='image'){
    const task=await daily.state(args)
    const imageId=task.best?.imageId??task.rounds.slice().reverse().find(r=>r.imageId)?.imageId
    if(!imageId)throw Error('任务尚无可返回的作品')
    const item=await daily.image(args)
    return {taskId:task.taskId,imageId,verified:!!task.best,mime:item.mime}
   }
   return daily[action](args)
  }
  const unavailableGallery={
   async scan(){return {ok:false,scanning:false,error:'作品库暂不可用'}},
   list(){return {items:[],total:0,daily:0,experiment:0,scanning:false,error:'作品库暂不可用'}},
   image(){return null},
   setVerdict(){throw Error('作品库暂不可用')},
   verdicts(){return {}},
   close(){},
  }
  const galleryManualVerdicts=new Set(['adopted','kept','rejected','pending'])
  const galleryManualVerdict=value=>typeof value==='string'&&galleryManualVerdicts.has(value)?value:''
  const validGallery=value=>record(value)
   &&typeof value.scan==='function'&&typeof value.list==='function'&&typeof value.image==='function'
  const unavailableState=error=>({items:[],total:0,daily:0,experiment:0,scanning:false,error})
  function initializeGallery(options={}){
   if(gallery)return gallery
   if(galleryUnavailable)return unavailableGallery
   try{
    const candidate=createGallery(root,options)
    if(validGallery(candidate)){
     gallery=candidate
     return gallery
    }
   }catch{}
   galleryUnavailable=true
   return unavailableGallery
  }
  let hasGalleryConfig=false
  try{
   const stat=fs.lstatSync(path.join(root,'gallery-roots.json'))
   hasGalleryConfig=stat.isFile()&&!stat.isSymbolicLink()
  }catch{}
  if(record(galleryAdapter)||typeof galleryAdapter==='function'){
   try{
    const candidate=record(galleryAdapter)?galleryAdapter:galleryAdapter(root)
    if(validGallery(candidate))gallery=candidate
    else galleryUnavailable=true
   }catch{galleryUnavailable=true}
  }else if(galleryOptions!==undefined)initializeGallery(record(galleryOptions)?galleryOptions:{})
  else if(hasGalleryConfig)initializeGallery({})

  galleryApi={
   scan(){
    if(galleryClosed)return Promise.resolve({ok:false,scanning:false,error:'作品库已关闭'})
    try{
     const current=gallery||initializeGallery({})
     return Promise.resolve(current.scan()).catch(()=>({ok:false,scanning:false,error:'作品库扫描失败'}))
    }catch{return Promise.resolve({ok:false,scanning:false,error:'作品库扫描失败'})}
   },
   list(query){
    if(galleryClosed)return unavailableState('作品库已关闭')
    try{
     const result=(gallery||initializeGallery({})).list(query)
     if(!record(result)||!Array.isArray(result.items))return result
     let manual={}
     if(galleryVerdictsFn){
      const ids=result.items.map(item=>record(item)?item.id:null)
       .filter(id=>typeof id==='string'&&DAILY_ARCHIVE_ID.test(id))
      if(ids.length){
       try{
        const value=galleryVerdictsFn(root,ids)
        if(record(value))manual=value
       }catch{}
      }
     }
     return {...result,items:result.items.map(item=>{
      if(!record(item))return item
      const {manualVerdict:_ignored,...clean}=item
      const verdict=galleryManualVerdict(manual[item.id])
      return verdict?{...clean,manualVerdict:verdict}:clean
     })}
    }
    catch{return unavailableState('作品库暂不可用')}
   },
   image(id){
    if(galleryClosed)return null
    try{return (gallery||initializeGallery({})).image(id)}
    catch{return null}
   },
   setVerdict(id,verdict){
    if(galleryClosed)throw Error('作品库已关闭')
    if(!gallerySetVerdictFn)throw Error('作品库暂不可用')
    if(typeof id!=='string'||!DAILY_ARCHIVE_ID.test(id))throw Error('作品编号无效')
    if(!galleryManualVerdict(verdict))throw Error('作品评价无效')
    try{return gallerySetVerdictFn(root,id,verdict)}
    catch(e){
     if(typeof e?.message==='string'&&['作品编号无效','作品评价无效','作品未登记','作品库未建立'].includes(e.message))throw Error(e.message)
     throw Error('作品评价保存失败')
    }
   },
   verdicts(ids){
    if(galleryClosed||!galleryVerdictsFn)return {}
    try{
     const value=galleryVerdictsFn(root,ids)
     return record(value)?value:{}
    }catch{return {}}
   },
   manageProject(data){
    if(galleryClosed)throw Error('作品库已关闭')
    if(data?.action==='rename')return renameGalleryProject(root,data.from,data.to)
    if(data?.action==='set-cover')return setGalleryProjectCover(root,data.project,data.id)
    throw Error('不支持的项目管理操作')
   },
   close(){
    if(galleryClosed)return
    galleryClosed=true
    try{return gallery?.close?.()}catch{}
   },
  }
  studioApi.c2Profiles=()=>buildProfiles({adapt:true,templates:localTemplates(),models:displayedModels(),successfulJobs:jobs.filter(j=>j.images?.length>0&&!j.error)})
  studioApi.c2Enhance=data=>enhancePrompt(data,v2Routes.ai,skills)
  studioApi.gallery=galleryApi
  async function upscaleEngine(){
   upLoading??=import('./lib/c2-upscale.mjs').then(({createUpscale})=>{
    if(modelsClosed)throw Error('工作台已关闭')
    return upEngine=createUpscale({root,studio:studioApi,client,service})
   })
   return upLoading
  }
  studioApi.upscale=async data=>(await upscaleEngine()).run(data)
  studioApi.upscaleImage=async id=>(await upscaleEngine()).image(id)
  studioApi.revealImage=async data=>{
   const {kind,id}=data||{}
   if(typeof id!=='string'||!/^[a-zA-Z0-9_-]{1,180}$/.test(id)||!['image','upscale-image','gallery-image'].includes(kind))throw Error('请选择已登记的本机作品')
   let target
   if(kind==='gallery-image')target=(gallery||initializeGallery({})).resolveImagePath?.(id)
   else target=(kind==='image'?image(id):await studioApi.upscaleImage(id))?.path
   if(!target||!path.isAbsolute(target)||!/^\.(png|jpe?g|webp)$/i.test(path.extname(target))||!fs.lstatSync(target).isFile())throw Error('无法定位该版本的原文件')
   if(process.platform!=='win32')throw Error('当前系统不支持打开资源管理器')
   await new Promise((resolve,reject)=>{
    const proc=spawn(path.join(process.env.SystemRoot||'C:/Windows','explorer.exe'),['/select,',target],{shell:false,stdio:'ignore'})
    proc.once('error',()=>reject(Error('打开资源管理器失败')))
    proc.once('spawn',()=>{proc.unref();resolve()})
   })
   return {ok:true}
  }
  v2Runtime=installFeatures({root,watch:!!configuredModels&&galleryOptions?.autoScan!==false,studio:studioApi,workflows,dshVision,models:displayedModels},v2Routes)
  // Batch 2 P0-3 / P0-4：目录可视化增删 + 首次启动四项自检，全部基于真实目录与真实服务。
  const onboarding=createOnboardingTools({
   root,
   service,
   comfyUrl:()=>client?.baseUrl||resolveComfyUrl(),
   modelList:()=>modelList(),
   familyReadiness,
   workflowClasses:()=>{
    const entries=workflowEntries()
    const classes=new Set()
    for(const entry of entries){
     for(const node of Object.values(entry.entry?.workflow||{})){
      const name=node?.class_type
      if(typeof name==='string'&&name)classes.add(name)
     }
    }
    return {count:entries.length,classes:[...classes].sort()}
   },
   onModelDirsChanged:reloadModelRoots,
   onGalleryDirsChanged:resetGalleryRuntime,
  })
  studioApi.onboarding=onboarding
  // 复用 v2-settings 通道：设置页新增的自检/目录动作先在这里处理，其余仍交给原生设置路由。
  function onboardingKeys(data,allowed,label){
   if(Object.keys(data).some(key=>!allowed.includes(key)))throw Error(`${label}包含不支持的字段`)
  }
  const runFeature=v2Runtime.run
  studioApi.studioFeature=(key,data)=>{
   if(key==='settings'&&record(data)){
    if(data.action==='onboarding'){
     onboardingKeys(data,['action'],'自检请求')
     return onboarding.check()
    }
    if(data.action==='onboarding-dismiss'){
     onboardingKeys(data,['action','dismissed'],'自检请求')
     if(data.dismissed!==undefined&&typeof data.dismissed!=='boolean')throw Error('自检请求内容无效')
     return onboarding.dismiss(data.dismissed!==false)
    }
    if(data.action==='onboarding-dirs'){
     onboardingKeys(data,['action'],'目录请求')
     return onboarding.directories()
    }
    if(data.action==='dir-add'){
     onboardingKeys(data,['action','kind','dir','source','section'],'目录配置请求')
     return onboarding.add(data)
    }
    if(data.action==='dir-remove'){
     onboardingKeys(data,['action','kind','dir','index'],'目录配置请求')
     return onboarding.remove(data)
    }
    // 模型扫描进度：复用设置通道，前端与 MCP 都能轮询"已入库 / 待算指纹"。
    if(data.action==='model-scan-state'){
     onboardingKeys(data,['action'],'扫描进度请求')
     return {ok:true,scan:modelScanState()}
    }
    if(data.action==='model-scan'){
     onboardingKeys(data,['action'],'模型扫描请求')
     return scanModels()
    }
   }
   return runFeature(key,data)
  }
  if(fs.existsSync(path.join(root,'gallery-roots.json'))&&galleryOptions?.autoScan!==false)v2Runtime.start('house').catch(()=>{})
  return studioApi
 }
