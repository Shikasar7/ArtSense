import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {createLoop} from './p6-loop.mjs'
import {inspectBindings} from './p2-binding.mjs'
import {applyVariables} from '../engine/workflow.js'
import {compareStrategies,compareSummary,SYNTHETIC_REQUESTS,COMPARE_BUDGET} from './p6-compare.mjs'

const SHA=/^[0-9a-f]{64}$/
const CONTROL=/[\x00-\x1f\x7f]/
const ID_PATTERN=/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const GOAL_UNSAFE=/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
const BASE_MODEL_CLASSES=new Set(['CheckpointLoaderSimple','UNETLoader'])
const LORA_CLASSES=new Set(['LoraLoader','JosiaLoraStack'])
const STANDALONE_CLIP_LOADERS=new Set(['CLIPLoader','DualCLIPLoader','TripleCLIPLoader','QuadrupleCLIPLoader'])
const SAMPLER_MODEL_INPUTS=Object.freeze({
 KSampler:['model','positive','negative'],
 KSamplerAdvanced:['model','positive','negative'],
 SamplerCustom:['model','positive','negative'],
})
const SAMPLER_CLASS_NAMES=new Set([...Object.keys(SAMPLER_MODEL_INPUTS),'SamplerCustomAdvanced'])
const EXECUTION_SAMPLER_LIKE=/^(?:KSampler|SamplerCustom)/i
const SAMPLER_NON_EXECUTION=new Set(['KSamplerSelect'])
const ACCELERATOR_TAG=/^(accelerator|accelerated|acceleration|speed[-_ ]?lora|distill(?:ed)?|4[-_ ]?step|4step|four[-_ ]?step|fourstep|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|加速|加速件|加速lora)$/
const ACCELERATOR_NAME=/(^|[^a-z0-9])(accelerat(?:or|ed|ion)|4step|four[-_ ]?step|4[-_ ]?step|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill(?:ed)?|speed[-_ ]?lora)(?=$|[^a-z0-9])|加速/

const record=value=>!!value&&typeof value==='object'&&!Array.isArray(value)
const own=(value,key)=>Object.prototype.hasOwnProperty.call(value,key)
const normalizeName=value=>typeof value==='string'?value.replaceAll('\\','/').toLowerCase():''
const hash=value=>createHash('sha256').update(value).digest('hex')
const nonNegativeInt=value=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0

function pathLike(value){
 if(typeof value!=='string')return false
 return /(?<![a-z0-9])[a-z]:[\\/]/i.test(value)||/(?:^|[^a-z0-9])\\\\[^\\\s]/.test(value)
  ||/[a-z][a-z0-9+.-]*:\/\//i.test(value)||/(?:^|[^a-z0-9])\/(?:[^\s/]+\/)+[^\s/]/.test(value)
  ||/(?:^|[\\/])\.\.[\\/]/.test(value)
}

function safeMessage(value,fallback){
 if(typeof value!=='string')return fallback
 const text=value.trim()
 if(!text||text.length>500||CONTROL.test(text)||pathLike(text))return fallback
 return text.normalize('NFC')
}

function safeReason(value,fallback='已应用 Studio 预检结果'){
 return safeMessage(value,fallback)
}

class IterationGraphError extends Error{
 constructor(message,code='unconfirmed_graph'){
  super(message);this.name='IterationGraphError';this.code=code
 }
}

function graphFail(message,code){throw new IterationGraphError(message,code)}

function graphLink(value,label){
 if(!Array.isArray(value)||value.length!==2)graphFail('最终执行图的'+label+'不是有效连线')
 const [rawId,slot]=value
 if(!((typeof rawId==='string'&&rawId.trim())||(typeof rawId==='number'&&Number.isInteger(rawId)&&rawId>=0))
  ||!Number.isInteger(slot)||slot<0)graphFail('最终执行图的'+label+'连线格式无效')
 return {id:String(rawId),slot}
}

function isAccelerator(model){
 if(!record(model))return false
 const tags=Array.isArray(model.tags)?model.tags:[]
 if(tags.some(tag=>typeof tag==='string'&&ACCELERATOR_TAG.test(tag.trim().toLowerCase())))return true
 const name=normalizeName(model.name)
 return ACCELERATOR_NAME.test(name.slice(name.lastIndexOf('/')+1))
}

function enabledSlotsByNode(report){
 const result=new Map()
 if(!report.ok)graphFail('最终执行图无法核验模型与 LoRA 节点')
 for(const node of report.nodes){
  if(node.role!=='lora')continue
  result.set(node.id,node.slots.filter(slot=>slot.enabled).map(slot=>({...slot})))
 }
 return result
}

function collectClipBoundaries(nodes,link,label){
 const origin=graphLink(link,label)
 const node=nodes.get(origin.id)
 if(!node)graphFail(label+'指向不存在的节点')
 if(LORA_CLASSES.has(node.class_type)||BASE_MODEL_CLASSES.has(node.class_type)||STANDALONE_CLIP_LOADERS.has(node.class_type)){
  graphFail(label+'直接绕过了条件编码节点')
 }
 const links=[]
 const walk=(nodeId,labelText,pathVisited)=>{
  const current=nodes.get(nodeId)
  if(!current)graphFail(labelText+'指向不存在的节点')
  if(pathVisited.has(nodeId))graphFail(labelText+'存在无法确认的循环')
  const next=new Set(pathVisited);next.add(nodeId)
  if(LORA_CLASSES.has(current.class_type)||BASE_MODEL_CLASSES.has(current.class_type)||STANDALONE_CLIP_LOADERS.has(current.class_type))graphFail(labelText+'出现未预期的模型或 CLIP 直连')
  for(const [key,raw] of Object.entries(current.inputs)){
   const name=key.toLowerCase()
   if(name==='clip'){
    if(!Array.isArray(raw)||raw.length!==2)graphFail(labelText+'的 clip 连线无效')
    links.push(raw);continue
   }
   if(['model','latent','latent_image','samples','sigmas','noise','guider','vae','image','mask'].includes(name))continue
   if(!Array.isArray(raw)||raw.length!==2)continue
   const [source,slot]=raw
   if(!((typeof source==='string'&&source.trim())||(typeof source==='number'&&Number.isInteger(source)&&source>=0))||!Number.isInteger(slot)||slot<0)continue
   walk(String(source),labelText+'的上游条件节点',next)
  }
 }
 // The linked node itself is a conditioning producer (for example CLIPTextEncode).
 walk(origin.id,label,new Set())
 if(!links.length)graphFail(label+'无法确认 CLIP 编码来源')
 return links
}

function traceModelChain(nodes,link,baseNodeId,enabledByNode){
 let current=graphLink(link,'采样器 model 输入')
 const visited=new Set(),loras=[]
 while(true){
  const node=nodes.get(current.id)
  if(!node)graphFail('采样器 model 连线指向不存在的节点')
  if(BASE_MODEL_CLASSES.has(node.class_type)){
   if(current.slot!==0)graphFail('采样器 MODEL 输入未指向底模的 MODEL 输出')
   if(node.id!==baseNodeId)graphFail('采样器 model 路径与底模节点不一致')
   const field=node.class_type==='CheckpointLoaderSimple'?'ckpt_name':'unet_name'
   const name=node.inputs?.[field]
   if(typeof name!=='string'||!name.trim())graphFail('底模节点名称无法确认')
   return {baseId:node.id,baseClass:node.class_type,baseName:name,loras:loras.reverse()}
  }
  if(node.class_type==='ModelSamplingAuraFlow'){
   if(current.slot!==0||visited.has(node.id)||!Number.isFinite(node.inputs.shift)
      ||Object.keys(node.inputs).some(k=>!['model','shift'].includes(k)))graphFail('AuraFlow 采样参数或连接无效')
   visited.add(node.id)
   current=graphLink(node.inputs.model,'AuraFlow model 输入')
   continue
  }
  if(LORA_CLASSES.has(node.class_type)){
   if(current.slot!==0)graphFail('采样器 MODEL 输入未指向 LoRA 的 MODEL 输出')
   if(visited.has(node.id))graphFail('LoRA MODEL 链路存在循环')
   visited.add(node.id)
   loras.push({id:node.id,enabled:enabledByNode.get(node.id)||[]})
   if(!record(node.inputs)||!own(node.inputs,'model'))graphFail('LoRA 节点缺少 MODEL 输入')
   current=graphLink(node.inputs.model,'LoRA '+node.id+' model 输入')
   continue
  }
  graphFail('采样器 model 路径含无法确认的节点 '+node.class_type)
 }
}

function traceClipChain(nodes,link,baseId,expectedBaseName,enabledByNode){
 let current=graphLink(link,'CLIP 输入')
 const visited=new Set(),loras=[]
 while(true){
  const node=nodes.get(current.id)
  if(!node)graphFail('CLIP 连线指向不存在的节点')
  if(node.class_type==='CheckpointLoaderSimple'){
   if(current.slot!==1)graphFail('CLIP 输入未指向底模的 CLIP 输出')
   if(node.id!==baseId)graphFail('CLIP 路径没有连接到采样器使用的底模')
   const name=node.inputs?.ckpt_name
   if(typeof name!=='string'||!name.trim()||normalizeName(name)!==normalizeName(expectedBaseName))graphFail('CLIP 路径底模与采样器底模不一致')
   return {baseId:node.id,standalone:false,loras:loras.reverse()}
  }
  if(STANDALONE_CLIP_LOADERS.has(node.class_type)){
   if(current.slot!==0)graphFail('CLIP 输入未指向独立 CLIP 加载器输出')
   return {baseId:null,standalone:true,loras:loras.reverse()}
  }
  if(LORA_CLASSES.has(node.class_type)){
   if(current.slot!==1)graphFail('CLIP 输入未指向 LoRA 的 CLIP 输出')
   if(visited.has(node.id))graphFail('LoRA CLIP 链路存在循环')
   visited.add(node.id)
   loras.push({id:node.id,enabled:enabledByNode.get(node.id)||[]})
   if(!record(node.inputs)||!own(node.inputs,'clip'))graphFail('LoRA 节点缺少 CLIP 输入')
   current=graphLink(node.inputs.clip,'LoRA '+node.id+' clip 输入')
   continue
  }
  graphFail('CLIP 路径含无法确认的节点 '+node.class_type)
 }
}

/**
 * Verify that every sampler really executes the selected base/LoRA MODEL branch
 * and that each conditioning CLIP branch traverses the same enabled LoRA nodes.
 * Unknown or dangling links are rejected rather than guessed.
 */
export function validateFinalExecutionGraph(graph,{selection=undefined,models=[]}={}){
 if(!record(graph))graphFail('最终执行图无效')
 const nodes=new Map()
 for(const [id,node] of Object.entries(graph)){
  if(!record(node)||typeof node.class_type!=='string'||!node.class_type||!record(node.inputs))graphFail('最终执行图含无效节点')
  nodes.set(String(id),{id:String(id),class_type:node.class_type,inputs:node.inputs})
 }
 const catalogue=Array.isArray(models)?models:[]
 const report=inspectBindings(graph)
 const enabledByNode=enabledSlotsByNode(report)
 const base=report.nodes.filter(node=>node.role==='base')
 if(base.length!==1)graphFail('最终执行图底模节点无法唯一确认')
 const baseNodeId=base[0].id
 const allEnabled=[]
 for(const [nodeId,slots] of enabledByNode)for(const slot of slots)allEnabled.push({nodeId,...slot})

 let expectedBase=null
 const expectedLoras=[]
 if(selection!==undefined&&selection!==null){
  if(!record(selection)||typeof selection.baseId!=='string'||!Array.isArray(selection.loras))graphFail('自动迭代模型选择无效')
  const baseModel=catalogue.find(model=>model?.id===selection.baseId)
  if(!baseModel||baseModel.kind!=='base'||baseModel.available!==true)graphFail('自动迭代底模不在当前可信档案中')
  expectedBase=baseModel
  for(const item of selection.loras){
   const model=catalogue.find(entry=>entry?.id===item?.id)
   if(!model||model.kind!=='lora'||model.available!==true)graphFail('自动迭代 LoRA 不在当前可信档案中')
   if(typeof item.strength!=='number'||!Number.isFinite(item.strength)||item.strength<-20||item.strength>20)graphFail('自动迭代 LoRA 强度无效')
   expectedLoras.push({model,strength:item.strength})
  }
 }else if(allEnabled.length){
  graphFail('图中存在已启用 LoRA，但缺少可信模型选择')
 }

 for(const node of nodes.values()){
   if(EXECUTION_SAMPLER_LIKE.test(node.class_type)&&!SAMPLER_CLASS_NAMES.has(node.class_type)&&!SAMPLER_NON_EXECUTION.has(node.class_type)){
   graphFail('最终执行图含无法确认的采样器节点 '+node.class_type)
  }
 }
 const samplers=[]
 for(const node of nodes.values()){
  let spec=SAMPLER_MODEL_INPUTS[node.class_type]
  if(spec){
   const modelLink=node.inputs.model
   const training=[]
   for(const key of spec.slice(1)){
    if(!own(node.inputs,key)||!Array.isArray(node.inputs[key]))graphFail(node.class_type+' 缺少 '+key+' 条件连线')
    training.push({key,link:node.inputs[key]})
   }
   samplers.push({id:node.id,modelLink,conditioning:training})
  }else if(node.class_type==='SamplerCustomAdvanced'){
   const guider=graphLink(node.inputs.guider,'SamplerCustomAdvanced guider 输入')
   const g=nodes.get(guider.id)
   if(!g||!['CFGGuider','BasicGuider'].includes(g.class_type)||guider.slot!==0)graphFail('SamplerCustomAdvanced 的 guider 无法确认')
   const training=[]
   if(g.class_type==='CFGGuider'){
    for(const key of ['positive','negative']){
     if(!own(g.inputs,key))graphFail('CFGGuider 缺少 '+key+' 条件连线')
     training.push({key,link:g.inputs[key]})
    }
   }else{
    if(!own(g.inputs,'conditioning'))graphFail('BasicGuider 缺少 conditioning 条件连线')
    training.push({key:'conditioning',link:g.inputs.conditioning})
   }
   samplers.push({id:node.id,modelLink:g.inputs.model,conditioning:training})
  }
 }
 if(!samplers.length)graphFail('最终执行图没有可确认的采样器节点')

 const verified=[]
 for(const sampler of samplers){
  const modelChain=traceModelChain(nodes,sampler.modelLink,baseNodeId,enabledByNode)
  if(baseNodeId!==modelChain.baseId)graphFail('采样器未连接唯一底模节点')
  if(expectedBase&&normalizeName(modelChain.baseName)!==normalizeName(expectedBase.name))graphFail('采样器实际底模与可信选择不一致')
  const chainSlots=modelChain.loras.flatMap(item=>(item.enabled||[]).map(slot=>({node:item.id,...slot})))
  const consumed=new Set()
  for(const expected of expectedLoras){
   const index=chainSlots.findIndex((slot,index)=>!consumed.has(index)
    &&normalizeName(slot.name)===normalizeName(expected.model.name)
    &&slot.strengthModel===expected.strength&&slot.strengthClip===expected.strength)
   if(index<0)graphFail('采样器 '+sampler.id+' 未忠实执行所选 LoRA 及权重')
   consumed.add(index)
  }
  for(let index=0;index<chainSlots.length;index++){
   if(consumed.has(index))continue
   const matches=catalogue.filter(model=>model?.kind==='lora'&&normalizeName(model.name)===normalizeName(chainSlots[index].name))
   if(!matches.length||!matches.every(isAccelerator))graphFail('采样器 '+sampler.id+' 含未确认的额外 LoRA')
  }
  const enabledNodes=modelChain.loras.filter(item=>item.enabled.length).map(item=>item.id)
  const clipBranches=[]
  for(const branch of sampler.conditioning){
   const boundaries=collectClipBoundaries(nodes,branch.link,sampler.id+' '+branch.key)
   for(const boundary of boundaries){
    const chain=traceClipChain(nodes,boundary,baseNodeId,modelChain.baseName,enabledByNode)
    const clipNodes=chain.loras.filter(item=>item.enabled.length).map(item=>item.id)
    if(clipNodes.length!==enabledNodes.length||clipNodes.some((id,index)=>id!==enabledNodes[index])){
     graphFail('采样器 '+sampler.id+' 的 '+branch.key+' CLIP 路径未经过与 MODEL 相同的 LoRA')
    }
    clipBranches.push({key:branch.key,loras:clipNodes})
   }
  }
  verified.push({id:sampler.id,modelLoras:enabledNodes,clipBranches})
 }

 const usedNodes=new Set(verified.flatMap(item=>item.modelLoras))
 for(const slot of allEnabled)if(!usedNodes.has(slot.nodeId))graphFail('最终执行图含未接入采样器的悬空已启用 LoRA')

 const actualByNode=new Map()
 for(const slot of allEnabled){
  if(!usedNodes.has(slot.nodeId))continue
  const list=actualByNode.get(slot.nodeId)||[];list.push(slot);actualByNode.set(slot.nodeId,list)
 }
 const actualSlots=[...actualByNode.values()].flat()

 return {
  ok:true,
  samplers:verified.map(item=>item.id),
  base:modelChainSafeName(baseNodeId,nodes),
  loras:actualSlots.map(slot=>({node:slot.nodeId,slot:slot.slot,name:slot.name,strengthModel:slot.strengthModel,strengthClip:slot.strengthClip})),
 }
}

function modelChainSafeName(nodeId,nodes){
 const node=nodes.get(nodeId)
 return node.class_type==='CheckpointLoaderSimple'?node.inputs.ckpt_name:node.inputs.unet_name
}

const LOOP_ACTIONS=Object.freeze(['plan','start','list','detail','pause','resume','cancel'])
const ACTION_FIELDS=Object.freeze({
 plan:['action','project','goal','budget'],
 start:['action','project','id','goal','budget'],
 list:['action','project'],
 detail:['action','project','id'],
 pause:['action','project','id'],
 resume:['action','project','id'],
 cancel:['action','project','id'],
})
const BUDGET_FIELDS=Object.freeze(['maxImages','maxRounds','maxSeconds','maxBytes','maxCost','targetScore','maxFailures'])
const QUERY=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/

const safeLoopError=error=>{
 const message=safeMessage(error?.message,'')
 if(message)return Error(message)
 return error?.code==='budget_mismatch'?Error('策略实际预算与同盲比预算不一致，已拒绝'):Error('自动迭代操作失败，请检查参数与受信配置')
}

function projectValue(value,{optional=true}={}){
 if(value===undefined&&optional)return undefined
 if(typeof value!=='string'||value.includes('\0')||CONTROL.test(value)||/[\r\n\t]/.test(value))throw Error('迭代项目标识无效')
 const project=value.trim().normalize('NFC')
 if(!project||project.length>96)throw Error('迭代项目标识无效')
 return project
}

function idValue(value,{optional=true}={}){
 if(value===undefined&&optional)return undefined
 if(typeof value!=='string'||!ID_PATTERN.test(value)||value.includes('..'))throw Error('迭代编号无效')
 return value
}

function goalValue(value,{optional=true}={}){
 if(value===undefined&&optional)return undefined
 if(typeof value!=='string'||value.includes('\0'))throw Error('迭代目标无效')
 const goal=value.trim()
 if(!goal||goal.length>2000||GOAL_UNSAFE.test(goal.replace(/[\r\n\t]/g,' ')))throw Error('迭代目标无效')
 return goal.normalize('NFC')
}

function normalizeBudget(value){
 if(!record(value)||Object.keys(value).some(key=>!BUDGET_FIELDS.includes(key)))
  throw Error('迭代预算只接受七项已知上限')
 const out={}
 for(const key of BUDGET_FIELDS){
  if(!own(value,key)||value[key]===undefined)continue
  const n=value[key]
  if(typeof n!=='number'||!Number.isFinite(n))throw Error('迭代预算必须是有限数值')
  if((key==='maxImages'||key==='maxRounds')&&(!Number.isSafeInteger(n)||n<1||n>1000000))throw Error('迭代至少允许一张图和一个轮次，且不得超过一百万')
  if(key==='maxSeconds'&&(n<=0||n>1e9))throw Error('最长运行时间必须是大于零的有限秒数')
  if(key==='maxBytes'&&(!Number.isSafeInteger(n)||n<1))throw Error('迭代字节上限必须是正整数')
  if(key==='maxCost'&&!nonNegativeInt(n))throw Error('迭代费用上限必须是非负整数微单位')
  if(key==='maxFailures'&&(!Number.isSafeInteger(n)||n<1||n>1000000))throw Error('连续失败上限必须是正整数')
  if(key==='targetScore'&&(n<0||n>100))throw Error('目标分数必须在 0 到 100 之间')
  out[key]=n===0?0:n
 }
 return out
}

function publicContext(value){
 if(!record(value))return {}
 const out={}
 for(const key of ['project','id','goal','budget','used','rounds','best','recipe','output']){
  if(!own(value,key)||value[key]===undefined)continue
  try{out[key]=structuredClone(value[key])}catch{throw Error('自动迭代上下文无法读取')}
 }
 return out
}

function normalizeRecipeSelection(selection){
 if(selection===undefined)return undefined
 if(selection===null)return null
 if(!record(selection)||Object.keys(selection).some(key=>!['baseId','loras'].includes(key))
  ||typeof selection.baseId!=='string'||!SHA.test(selection.baseId)||!Array.isArray(selection.loras))throw Error('迭代方案中的模型选择无效')
 const ids=new Set()
 const loras=selection.loras.map(item=>{
  if(!record(item)||Object.keys(item).some(key=>!['id','strength'].includes(key))||typeof item.id!=='string'||!SHA.test(item.id)
   ||item.id===selection.baseId||ids.has(item.id)||typeof item.strength!=='number'||!Number.isFinite(item.strength)||item.strength<-20||item.strength>20)
   throw Error('迭代方案中的 LoRA 选择无效')
  ids.add(item.id)
  return {id:item.id,strength:item.strength===0?0:item.strength}
 })
 return {baseId:selection.baseId,loras}
}

function normalizeRecipe(value){
 if(!record(value))throw Error('迭代方案必须是可核验的配方对象')
 const allowed=['version','workflow','hash','prompt','count','seed','negative','modelSelection']
 if(Object.keys(value).some(key=>!allowed.includes(key))||value.version!==1)throw Error('迭代方案包含无法核验的字段')
 if(typeof value.workflow!=='string'||!value.workflow.trim()||value.workflow.length>160||CONTROL.test(value.workflow)||/[\\/]/.test(value.workflow)||value.workflow.includes('..'))throw Error('迭代方案工作流标识无效')
 if(typeof value.hash!=='string'||!value.hash.trim()||value.hash.length>128||CONTROL.test(value.hash))throw Error('迭代方案模板版本无效')
 if(typeof value.prompt!=='string'||!value.prompt.trim()||value.prompt.length>16000)throw Error('迭代方案提示词无效')
 if(value.count!==1)throw Error('自动迭代每轮只允许一个样本')
 if(!Number.isSafeInteger(value.seed)||value.seed<0||value.seed>4294967292)throw Error('迭代方案种子无效')
 if(value.negative!==undefined&&(typeof value.negative!=='string'||value.negative.length>16000))throw Error('迭代方案负向提示词无效')
 const selection=normalizeRecipeSelection(value.modelSelection)
 return {version:1,workflow:value.workflow,hash:value.hash,prompt:value.prompt.trim(),count:1,seed:value.seed,
  ...(value.negative?{negative:value.negative}:{}),...(selection===undefined?{}:{modelSelection:selection})}
}

function recipeFromPrepared(prepared){
 const selection=prepared.modelProtocol?prepared.modelSelection:undefined
 return normalizeRecipe({version:1,workflow:prepared.id,hash:prepared.hash,prompt:prepared.args.prompt,count:1,seed:prepared.args.seed,
  ...(prepared.args.negative?{negative:prepared.args.negative}:{}),...(selection===undefined?{}:{modelSelection:selection})})
}

function recipeRequest(project,recipe){
 return {project,id:recipe.workflow,hash:recipe.hash,prompt:recipe.prompt,count:1,seed:recipe.seed,
  ...(recipe.negative?{negative:recipe.negative}:{}),...(Object.hasOwn(recipe,'modelSelection')?{modelSelection:structuredClone(recipe.modelSelection)}:{})}
}

function normalizePlanAnswer(answer){
 if(answer===null||answer===undefined)return null
 if(!record(answer)||Object.keys(answer).some(key=>!['recipe','change','reason'].includes(key)))throw Error('迭代计划回调返回了无效结构')
 const recipe=normalizeRecipe(answer.recipe)
 if(typeof answer.change!=='string'||!safeMessage(answer.change,''))throw Error('迭代计划缺少可验证的单项修改说明')
 if(typeof answer.reason!=='string'||!safeMessage(answer.reason,''))throw Error('迭代计划缺少脱敏理由')
 return {recipe,change:safeMessage(answer.change,''),reason:safeMessage(answer.reason,'')}
}

function normalizeInspect(value){
 if(!record(value))return null
 const report={
  authorized:value.authorized===true,
  ready:value.ready===true,
  vision:value.vision===true,
 }
 if(own(value,'bytes'))report.bytes=value.bytes
 if(own(value,'cost'))report.cost=value.cost
 return report
}

function normalizeDispatch(value){
 if(!record(value))throw Error('派发回调未返回可信回执')
 const bytes=nonNegativeInt(value.bytes)?value.bytes:null
 const cost=nonNegativeInt(value.cost)?value.cost:null
 if(bytes===null||cost===null)throw Error('派发回执的资源用量无效')
 if(value.failed===true){
  if(Object.keys(value).some(key=>!['failed','bytes','cost'].includes(key)))throw Error('失败派发回执包含无法核验的字段')
  return {failed:true,bytes,cost}
 }
 if(Object.keys(value).some(key=>!['artifactId','bytes','cost'].includes(key))||typeof value.artifactId!=='string'
   ||!value.artifactId.trim()||value.artifactId.length>160||CONTROL.test(value.artifactId)||/[\\/]/.test(value.artifactId)
   ||value.artifactId.includes('..')||/^[a-z]:/i.test(value.artifactId)||/^[a-z][a-z0-9+.-]*:/i.test(value.artifactId))
  throw Error('派发回执缺少有效产物编号')
 return {artifactId:value.artifactId,bytes,cost}
}

function normalizeScore(value){
 if(value===null||value===undefined)return null
 if(!record(value)||Object.keys(value).some(key=>!['score','hardPass','reason'].includes(key))
  ||typeof value.score!=='number'||!Number.isFinite(value.score)||value.score<0||value.score>100
  ||typeof value.hardPass!=='boolean')throw Error('评价回调返回了无效分数')
 const reason=value.reason===undefined?'':safeMessage(value.reason,'')
 if(value.reason!==undefined&&typeof value.reason!=='string')throw Error('评价理由无效')
 return {score:value.score,hardPass:value.hardPass,reason}
}

function artifactIdOf(output){
 if(typeof output==='string')return output
 if(!record(output))return null
 for(const key of ['artifactId','imageId'])if(typeof output[key]==='string'&&output[key].trim())return output[key]
 return null
}

function queryIdOf(input){
 if(input===undefined)return 'default'
 const value=record(input)?input.queryId:input
 if(typeof value!=='string'||!QUERY.test(value))throw Error('盲比查询标识无效')
 return value
}

export function createIterationBridge({
 root,options={},getBusy,getEntries,getModels,getJobs,preflight,startNative,resolveArtifact,recommend=null,assessLocal,verifyModels=null,now=Date.now,localVisionAvailable=false,
}={}){
 if(typeof root!=='string'||!root)throw TypeError('自动迭代桥接需要工作目录')
 if(typeof getBusy!=='function'||typeof getEntries!=='function'||typeof getModels!=='function'||typeof getJobs!=='function'
  ||typeof preflight!=='function'||typeof startNative!=='function'||typeof resolveArtifact!=='function')throw TypeError('自动迭代桥接缺少 Studio 依赖')
 const trusted=record(options)?{...options}:{}
 const clock=typeof trusted.now==='function'?trusted.now:now
 const customPlan=typeof trusted.plan==='function'?trusted.plan:null
 const hostInspect=typeof trusted.inspect==='function'?trusted.inspect:null
 const customDispatch=typeof trusted.dispatch==='function'?trusted.dispatch:null
 const customEvaluate=typeof trusted.evaluate==='function'?trusted.evaluate:null
 // A capability flag is not enough: Studio only reports this true when an
 // actual local evaluator was configured, and assessLocal must be callable.
 const localVision=typeof assessLocal==='function'&&localVisionAvailable===true
  // The built-in Studio generator is only reachable when the trusted host
  // explicitly supplies both a pre-dispatch authorization/resource monitor
  // and an evaluation capability. A bare Studio instance never dispatches.
  const hasEvaluator=!!customEvaluate||localVision
  const nativeDispatch=!customDispatch&&trusted.nativeDispatch!==false&&!!hostInspect&&hasEvaluator
 const maxWaitMs=Number.isFinite(trusted.maxWaitMs)&&trusted.maxWaitMs>0?Math.min(Math.floor(trusted.maxWaitMs),30*60*1000):30*60*1000
 const pollMs=Number.isFinite(trusted.pollMs)&&trusted.pollMs>0?Math.min(Math.max(1,Math.floor(trusted.pollMs)),1000):10
 const compareTrusted=record(trusted.compare)?trusted.compare:typeof trusted.compare==='function'?{run:trusted.compare}:null
 const compareCache=new Map()
 let loop=null,closed=false

 function loopInstance(){
  if(closed)throw Error('自动迭代服务已关闭')
  if(!loop)loop=createLoop({root,plan,inspect,dispatch,evaluate,now:clock})
  return loop
 }

 async function defaultPlan(context){
  if(Array.isArray(context.rounds)&&context.rounds.length)return null
  const project=projectValue(context.project,{optional:false})
  const id=typeof context.id==='string'&&context.id?context.id:'baseline'
  const seed=parseInt(hash(project+'\0'+id+'\0'+String(context.goal||'')).slice(0,8),16)%4294967292
  const prompt=String(context.goal||'')
  let target=null
  if(recommend){
   let decision
   try{
    decision=await recommend({project,prompt,...(typeof trusted.workflow==='string'&&trusted.workflow?{workflow:trusted.workflow}:{})})
   }catch(error){throw safeLoopError(error)}
   if(!record(decision)||typeof decision.workflow!=='string'||!decision.workflow||typeof decision.hash!=='string'||!decision.hash){
    throw Error('计划记忆未返回可核验的工作流建议')
   }
   target={id:decision.workflow,hash:decision.hash,prompt:typeof decision.prompt==='string'&&decision.prompt.trim()?decision.prompt:prompt,category:decision.category}
  }else{
   let entries
   try{entries=await getEntries()}catch{throw Error('模板列表暂不可用')}
   const found=Array.isArray(entries)?entries.find(entry=>entry?.ready&&typeof entry.id==='string'&&entry.id&&typeof entry.hash==='string'&&entry.hash):null
   if(!found)throw Error('未找到可用工作流，请检查模板')
   target={id:found.id,hash:found.hash,prompt}
  }
  let prepared
  try{
   prepared=await preflight({project,id:target.id,hash:target.hash,prompt:target.prompt,count:1,seed,
    ...(typeof target.category==='string'&&target.category?{category:target.category}:{})})
  }
  catch(error){throw safeLoopError(error)}
  const recipe=recipeFromPrepared(prepared)
  const reason=safeReason(prepared.decision?.reason??(Array.isArray(prepared.modelReasons)?prepared.modelReasons.join('；'):null),'依据 Studio 计划记忆与生成预检建立基线')
  return {recipe,change:'建立基线方案',reason}
 }

 async function plan(context){
  const clean=publicContext(context)
  if(customPlan){
   let answer
   try{answer=await customPlan(clean)}catch(error){throw safeLoopError(error)}
   return normalizePlanAnswer(answer)
  }
  return defaultPlan(clean)
 }

 function resolvePrepared(context){
  const project=projectValue(context.project,{optional:false})
  const recipe=normalizeRecipe(context.recipe)
  const prepared=preflight(recipeRequest(project,recipe))
  const graph=applyVariables(prepared.workflow,prepared.slots,{...prepared.args,seed:recipe.seed}).workflow
  validateFinalExecutionGraph(graph,{selection:prepared.modelProtocol?prepared.modelSelection:undefined,models:getModels()})
  return {project,recipe,prepared,graph}
 }

 async function inspect(context){
  const empty={authorized:false,ready:false,vision:false,bytes:0,cost:0}
  if(!hostInspect&&!nativeDispatch&&!customDispatch)return empty
  let host=null
  if(hostInspect)host=normalizeInspect(await hostInspect(publicContext(context)))
  else host={authorized:false,ready:false,vision:false,bytes:0,cost:0}
  if(!host)return null
  let internalReady=false,modelsReady=true
  try{
   const resolved=resolvePrepared(context)
   internalReady=true
   if(verifyModels&&resolved.prepared.modelProtocol&&resolved.prepared.modelSelection){
    const selection=resolved.prepared.modelSelection,models=getModels()
    const base=models.find(model=>model?.id===selection.baseId)
    for(const item of selection.loras){
     const lora=models.find(model=>model?.id===item.id)
     if(!base||!lora||!await verifyModels({base,lora})){modelsReady=false;break}
    }
   }
  }catch{internalReady=false;modelsReady=false}
  let idle=false
  try{idle=getBusy()===false}catch{idle=false}
  const dispatchAvailable=!!customDispatch||nativeDispatch
  return {
   authorized:host.authorized===true,
   ready:host.ready===true&&internalReady&&modelsReady&&idle&&dispatchAvailable,
   // A may dispatch only when the trusted host both permits vision work and
   // this bridge actually has a callable evaluator. A host flag alone cannot
   // turn an absent evaluation path into a successful round.
   vision:host.vision===true&&hasEvaluator,
   bytes:host.bytes,
   cost:host.cost,
  }
 }

 async function verifyArtifact(image){
  if(!record(image)||typeof image.image_id!=='string'||!image.image_id.trim()||CONTROL.test(image.image_id)||/[\\/]/.test(image.image_id)||image.image_id.includes('..'))throw Error('最终产物编号无效')
  let artifact
  try{artifact=await resolveArtifact(image)}catch{throw Error('最终产物未通过工作区登记核验')}
  if(!record(artifact)||typeof artifact.path!=='string')throw Error('最终产物记录无效')
  let stat
  try{stat=await fs.promises.stat(artifact.path)}catch{throw Error('最终产物未能读取核验')}
  if(!stat.isFile()||stat.size<=0)throw Error('最终产物为空或无效')
  return {artifactId:image.image_id,bytes:stat.size}
 }

 async function waitForJob(jobId){
  const deadline=Date.now()+maxWaitMs
  while(true){
   let job
   try{job=getJobs().find(item=>item?.id===jobId)}catch{job=null}
   if(!job)throw Error('原生任务记录丢失，结果未知且不会重派')
   if(job.uncertain===true)throw Error('原生任务结果待核对，不会重派')
   if(Number.isFinite(job.end))return job
   if(Date.now()>=deadline)throw Error('原生任务尚未结束，结果未知且不会重派')
   await new Promise(resolve=>setTimeout(resolve,pollMs))
  }
 }

 async function nativeSubmit(context,resolved){
  const requestId='p6-'+hash([resolved.project,context.id||'',Array.isArray(context.rounds)?context.rounds.length:0].join('\0')).slice(0,40)
  const raw={...recipeRequest(resolved.project,resolved.recipe),project:resolved.project,requestId}
  let started
  try{started=await startNative(raw)}catch{throw Error('原生派发被拒绝或结果未知，不会重派')}
  if(!record(started)||typeof started.id!=='string'||!started.id)throw Error('原生派发未返回可信任务，结果未知且不会重派')
  const finished=await waitForJob(started.id)
  if(finished.error!==undefined)return {failed:true,bytes:0,cost:0}
  if(!Array.isArray(finished.images)||finished.images.length!==1)throw Error('原生任务未返回唯一产物，结果未知且不会重派')
  const checked=await verifyArtifact(finished.images[0])
  return {artifactId:checked.artifactId,bytes:checked.bytes,cost:0}
 }

 async function dispatch(context){
  const resolved=resolvePrepared(context)
  if(customDispatch){
   let answer
   try{answer=await customDispatch(publicContext(context))}catch(error){throw safeLoopError(error)}
   return normalizeDispatch(answer)
  }
  if(nativeDispatch)return nativeSubmit(context,resolved)
  throw Error('未配置可信派发器，默认不派发')
 }

 async function evaluate(context){
  const clean=publicContext(context)
  if(customEvaluate){
   let answer
   try{answer=await customEvaluate(clean)}catch(error){throw safeLoopError(error)}
   return normalizeScore(answer)
  }
  if(!localVision)return null
  const imageId=artifactIdOf(clean.output)
  if(!imageId)return null
  const project=projectValue(clean.project,{optional:false})
  let value
  try{value=await assessLocal({project,imageId})}catch{return null}
  if(!record(value)||value.status!=='evaluated'||value.source!=='local'||!record(value.scores))return null
  const numbers=Object.values(value.scores).filter(score=>typeof score==='number'&&Number.isFinite(score)&&score>=0&&score<=1)
  // Studio's frozen local vision contract has eight named dimensions; the
  // bridge must not discard a valid local assessment by counting a ninth.
  if(numbers.length!==Object.keys(value.scores).length||numbers.length!==8)return null
  const score=Math.round(numbers.reduce((sum,item)=>sum+item,0)/numbers.length*10000)/100
  const reason=Array.isArray(value.observations)?safeMessage(value.observations.join('；'),'本地视觉评价通过'):'本地视觉评价通过'
  return {score,hardPass:true,reason}
 }

 async function compare(data){
  if(closed)throw Error('自动迭代服务已关闭')
  if(!compareTrusted)throw Error('未配置受信盲比结果，暂不可读取')
  const queryId=queryIdOf(data)
  if(!compareCache.has(queryId)){
   const pending=(async()=>{
    let report
    if(record(compareTrusted.reports)&&own(compareTrusted.reports,queryId))report=compareTrusted.reports[queryId]
    else if(typeof compareTrusted.run==='function'){
     try{report=await compareTrusted.run({queryId})}catch(error){throw safeLoopError(error)}
    }else{
     try{
      report=await compareStrategies({
       requests:compareTrusted.requests===undefined?SYNTHETIC_REQUESTS:compareTrusted.requests,
       budget:compareTrusted.budget===undefined?COMPARE_BUDGET:compareTrusted.budget,
       strategies:compareTrusted.strategies,score:compareTrusted.score,seed:compareTrusted.seed,
      })
     }catch(error){throw safeLoopError(error)}
    }
    try{return compareSummary(report)}catch(error){throw safeLoopError(error)}
   })()
   compareCache.set(queryId,pending)
   pending.catch(()=>{if(compareCache.get(queryId)===pending)compareCache.delete(queryId)})
  }
  return await compareCache.get(queryId)
 }

 async function iterate(data){
  if(!record(data)||typeof data.action!=='string')throw Error('迭代请求无效')
  const action=data.action
  if(action==='tick')throw Error('受控推进仅限可信宿主调用，不能由 HTTP 或工具触发')
  if(action==='compare'){
   if(Object.keys(data).some(key=>!['action','queryId'].includes(key)))throw Error('盲比查询只接受查询标识')
   return await compare(data)
  }
  if(!LOOP_ACTIONS.includes(action))throw Error('迭代操作无效')
  const allowed=ACTION_FIELDS[action]
  if(Object.keys(data).some(key=>!allowed.includes(key)))throw Error('迭代接口不接受 tick、授权、评分、路径、回调或额外字段')
  for(const banned of ['tick','authorized','score','hardPass','path','dir','file','callback','strategy','evidence','maxCostBoost','raiseBudget'])if(own(data,banned))throw Error('迭代接口不接受受信字段 '+banned)
  if(action!=='plan'&&action!=='start'&&own(data,'budget'))throw Error('迭代开始后不能由接口提升或改写预算，包括费用上限')
  let request
  if(action==='compare')request={action:'compare'}
  else{
   request={action}
   if(own(data,'project')&&data.project!==undefined)request.project=projectValue(data.project)
   if(own(data,'id')&&data.id!==undefined)request.id=idValue(data.id)
   if(own(data,'goal')&&data.goal!==undefined)request.goal=goalValue(data.goal)
   if(own(data,'budget')&&data.budget!==undefined)request.budget=normalizeBudget(data.budget)
  }
  if((action==='plan'||action==='start')&&(!request.project||!request.goal||!request.budget))throw Error('规划和登记需要项目、创作目标与预算')
  if(['detail','pause','resume','cancel'].includes(action)&&(!request.project||!request.id))throw Error('该操作需要项目与迭代编号')
  if(action==='list'&&request.project===undefined)delete request.project
  try{return await loopInstance().run(request)}catch(error){throw safeLoopError(error)}
 }

 async function tick(input){
  if(!record(input)||Object.keys(input).some(key=>!['project','id'].includes(key)))throw Error('可信推进只接受项目与迭代编号')
  const project=projectValue(input.project,{optional:false}),id=idValue(input.id,{optional:false})
  try{return await loopInstance().tick({project,id})}catch(error){throw safeLoopError(error)}
 }

 function close(){
  if(closed)return
  closed=true
  if(loop&&typeof loop.close==='function'){
   const pending=loop.close()
   if(pending&&typeof pending.catch==='function')pending.catch(()=>{})
  }
  loop=null
 }

 return {iterate,tick,compare,close,get closed(){return closed}}
}
