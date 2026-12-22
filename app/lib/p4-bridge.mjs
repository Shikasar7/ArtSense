import fs from 'node:fs'
import {bindSelection,inspectBindings} from './p2-binding.mjs'
import {applyVariables} from '../engine/workflow.js'

const SHA=/^[0-9a-f]{64}$/
const REQUEST=/^[A-Za-z0-9_-]{8,128}$/
const FLAGS=['authorized','inWindow','idle','queueClear','gpuReady','diskReady','versionsMatch']
const PUBLIC_KEYS=Object.freeze({
 plan:['action','project','requestId','hypothesis','workflow','hash','prompt','baseId','loraId','weights','seeds','budget'],
 enqueue:['action','project','requestId','hypothesis','workflow','hash','prompt','baseId','loraId','weights','seeds','budget'],
 list:['action','project'],
 detail:['action','project','id'],
 pause:['action','project','id'],
 resume:['action','project','id'],
 cancel:['action','project','id'],
})
const UNAVAILABLE=Object.freeze({status:'unavailable',source:'none',scores:{},observations:[]})

const record=value=>!!value&&typeof value==='object'&&!Array.isArray(value)
const normalizeName=value=>typeof value==='string'?value.replaceAll('\\','/').toLowerCase():''
const manual=()=>({status:UNAVAILABLE.status,source:UNAVAILABLE.source,scores:{},observations:[]})
const positive=value=>typeof value==='number'&&Number.isFinite(value)&&value>0

class ResearchBlocked extends Error{}
const blocked=message=>{throw new ResearchBlocked(message)}

function safeLabError(error){
 const message=typeof error?.message==='string'?error.message.trim():''
 if(message&&message.length<=240&&!/[\x00-\x1f\x7f]/.test(message)
  &&!/[a-z]:[\\/]/i.test(message)&&!/\\\\/.test(message)&&!/[a-z][a-z0-9+.-]*:\/\//i.test(message)
  &&!/(?:^|[^a-z0-9])\/(?:[^\s/]+\/)+[^\s/]/.test(message))return Error(message)
 return Error('研究操作失败，请检查参数与实验室状态')
}

function projectValue(value){
 if(typeof value!=='string'||!value.trim()||value.length>96||/[\x00-\x1f]/.test(value))blocked('实验项目标识无效')
 return value.trim().normalize('NFC')
}

function validateExperiment(experiment,step){
 if(!record(experiment)||!record(step))blocked('实验或样本无效')
 if(typeof experiment.id!=='string'||!experiment.id.trim())blocked('实验编号无效')
 projectValue(experiment.project)
 if(!SHA.test(experiment.baseId)||!SHA.test(experiment.loraId)||experiment.baseId===experiment.loraId)blocked('实验模型身份无效')
 if(typeof experiment.workflow!=='string'||!experiment.workflow.trim()||/[\\/]/.test(experiment.workflow))blocked('实验工作流无效')
 if(typeof experiment.hash!=='string'||!experiment.hash.trim())blocked('模板版本无效')
 if(typeof experiment.prompt!=='string'||!experiment.prompt.trim())blocked('实验提示词无效')
 if(!Number.isSafeInteger(step.index)||step.index<0)blocked('样本序号无效')
 if(!Number.isSafeInteger(step.seed)||step.seed<0||step.seed>4294967292)blocked('样本 Seed 无效')
 if(typeof step.weight!=='number'||!Number.isFinite(step.weight)||step.weight<-20||step.weight>20
  ||(step.weight!==0&&Math.abs(step.weight)<Number.MIN_VALUE))blocked('样本权重无效')
 if(Array.isArray(experiment.steps)){
  const recorded=experiment.steps[step.index]
  if(!record(recorded)||recorded.seed!==step.seed||recorded.weight!==step.weight)blocked('样本与实验记录不一致')
 }
}

function matchingModels(models,experiment){
 if(!Array.isArray(models))blocked('模型档案不可用')
 const bases=models.filter(model=>model&&model.id===experiment.baseId)
 const loras=models.filter(model=>model&&model.id===experiment.loraId)
 if(bases.length!==1||loras.length!==1)blocked('实验模型不在当前档案中')
 const base=bases[0],lora=loras[0]
 if(base.kind!=='base'||lora.kind!=='lora'||base.available!==true||lora.available!==true)blocked('实验模型当前不可用')
 if(typeof base.family!=='string'||!base.family||base.family==='unknown'
  ||base.family!==lora.family)blocked('实验模型架构不匹配或未确认')
 return {base,lora}
}

function enabledLoras(graph){
 const report=inspectBindings(graph)
 if(!report.ok)blocked('最终提交图无法核验')
 return report.nodes.filter(node=>node.role==='lora').flatMap(node=>node.slots.filter(slot=>slot.enabled))
}

function preparePlan({experiment,step,getEntries,getModels}){
 validateExperiment(experiment,step)
 const entries=getEntries()
 const found=Array.isArray(entries)?entries.find(entry=>entry?.id===experiment.workflow):null
 if(!found||found.ready!==true||found.hash!==experiment.hash||!found.entry?.workflow||!found.entry?.surface?.inputs)blocked('模板不可用或版本已变化')
 const models=getModels()
 const {base,lora}=matchingModels(models,experiment)
 let graph
 try{
  graph=applyVariables(found.entry.workflow,found.entry.surface.inputs,{prompt:experiment.prompt.trim(),seed:step.seed}).workflow
 }catch{blocked('模板参数无法按实验条件填写')}
 let baseline
 try{baseline=bindSelection({graph,models,selection:{baseId:base.id,loras:[]}}).graph}
 catch{blocked('基准无法可靠关闭目标 LoRA，已拒绝派发')}
 if(enabledLoras(baseline).length!==0)blocked('基准仍启用 LoRA，无法可靠关闭目标，已拒绝派发')
 const selection={baseId:base.id,loras:step.weight===0?[]:[{id:lora.id,strength:step.weight}]}
 let weighted=null
 if(step.weight!==0){
  try{weighted=bindSelection({graph,models,selection}).graph}
  catch{blocked('目标 LoRA 或权重组无法安全绑定')}
  const active=enabledLoras(weighted)
  if(active.length!==1||normalizeName(active[0].name)!==normalizeName(lora.name))blocked('最终提交图未只启用目标 LoRA')
  if(active[0].strengthModel!==step.weight||active[0].strengthClip!==step.weight)blocked('最终提交图的模型与 CLIP 权重不一致')
 }
 return {selection,models,base,lora,project:projectValue(experiment.project),graph:step.weight===0?baseline:weighted}
}

function validateRequestId(value){
 if(typeof value!=='string'||!REQUEST.test(value))blocked('样本派发编号无效')
 return value
}

function sameSelection(actual,expected){
 if(!record(actual)||actual.baseId!==expected.baseId||!Array.isArray(actual.loras)||actual.loras.length!==expected.loras.length)return false
 return expected.loras.every((item,index)=>{
  const row=actual.loras[index]
  return record(row)&&row.id===item.id&&Object.is(row.strength,item.strength)
 })
}

async function verifyArtifact(resolveArtifact,image){
 if(typeof resolveArtifact!=='function')blocked('无法核验最终产物')
 let artifact
 try{artifact=resolveArtifact(image)}catch{blocked('最终产物未能从原工作区登记中核验')}
 if(!artifact||typeof artifact.path!=='string')blocked('最终产物记录无效')
 let handle
 try{
  handle=await fs.promises.open(artifact.path,'r')
  const stat=await handle.stat()
  if(!stat.isFile()||stat.size<=0)blocked('最终产物文件为空或无效')
  const head=Buffer.alloc(12)
  const {bytesRead}=await handle.read(head,0,12,0)
  const png=bytesRead>=8&&head.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
  const jpeg=bytesRead>=3&&head[0]===0xff&&head[1]===0xd8&&head[2]===0xff
  const webp=bytesRead>=12&&head.subarray(0,4).toString('ascii')==='RIFF'&&head.subarray(8,12).toString('ascii')==='WEBP'
  const mime=png?'image/png':jpeg?'image/jpeg':webp?'image/webp':null
  if(!mime||artifact.mime!==undefined&&artifact.mime!==mime)blocked('最终产物格式无法核验')
  return {bytes:stat.size,mime}
 }catch(error){
  if(error instanceof ResearchBlocked)throw error
  blocked('最终产物未能读取核验')
 }finally{if(handle)await handle.close().catch(()=>{})}
}

export function createResearchBridge({
 labFactory,root,options={},getBusy,getEntries,getModels,getJobs,startNative,resolveArtifact,assessLocal,verifyModels=null,now=Date.now,
}={}){
 if(typeof labFactory!=='function')throw TypeError('研究桥接需要实验室工厂')
 if(typeof getBusy!=='function'||typeof getEntries!=='function'||typeof getModels!=='function'
  ||typeof getJobs!=='function'||typeof startNative!=='function')throw TypeError('研究桥接缺少宿主依赖')
 const trusted=record(options)?{...options}:{}
 const monitor=typeof trusted.inspect==='function'?trusted.inspect:null
 const maxWaitMs=positive(trusted.maxWaitMs)?Math.min(Math.floor(trusted.maxWaitMs),30*60*1000):30*60*1000
 const pollMs=positive(trusted.pollMs)?Math.min(Math.max(1,Math.floor(trusted.pollMs)),1000):10
 let lab=null,closed=false,timer=null,stepping=false,autoStopped=false
 const nativeUsed=new Set()

 function instance(){
  if(closed)throw Error('研究服务已关闭')
  if(!lab)lab=labFactory({root,inspect,dispatch,now})
  return lab
 }

 async function inspect(input){
  const fallback={authorized:false,inWindow:false,idle:false,queueClear:false,gpuReady:false,diskReady:false,versionsMatch:false,estimate:{seconds:0,bytes:0}}
  if(!monitor||!record(input)||!record(input.experiment)||!record(input.step))return fallback
  let value
  try{value=await monitor({experiment:structuredClone(input.experiment),step:structuredClone(input.step)})}
  catch{return fallback}
  if(!record(value))return fallback
  const estimate=record(value.estimate)&&positive(value.estimate.seconds)&&positive(value.estimate.bytes)
   ?{seconds:value.estimate.seconds,bytes:value.estimate.bytes}:{seconds:0,bytes:0}
  const flags=Object.fromEntries(FLAGS.map(key=>[key,value[key]===true]))
  let hostBusy=true,versions=false
  try{hostBusy=getBusy()!==false}catch{hostBusy=true}
  try{
   const prepared=preparePlan({experiment:input.experiment,step:input.step,getEntries,getModels})
   versions=typeof verifyModels!=='function'||await verifyModels({base:prepared.base,lora:prepared.lora})!==false
  }catch{}
  flags.idle=flags.idle&&!hostBusy
  flags.versionsMatch=flags.versionsMatch&&versions
  return {...flags,estimate}
 }

 async function waitForJob(jobId){
  const deadline=Date.now()+maxWaitMs
  while(true){
   let job
   try{job=getJobs().find(item=>item?.id===jobId)}catch{job=null}
   if(!job)blocked('原生任务记录丢失，结果未知，不自动重发')
   if(Number.isFinite(job.end))return job
   if(Date.now()>=deadline)blocked('原生任务尚未结束，需人工核对，不自动重发')
   await new Promise(resolve=>setTimeout(resolve,pollMs))
  }
 }

 function verifyJob(job,{experiment,step,requestId,project,selection,models,model}){
  if(!record(job)||job.uncertain===true||job.error!==undefined||!Number.isFinite(job.end))blocked('原生任务失败或结果待核对，不自动重发')
  if(job.requestId!==requestId||job.template!==experiment.workflow||job.workflowHash!==experiment.hash
   ||job.count!==1||job.seed!==step.seed||normalizeName(job.project)!==normalizeName(project))blocked('原生任务回执与本实验条件不一致')
  if(!sameSelection(job.modelSelection,selection))blocked('原生任务未忠实保留目标模型与权重')
  if(!Array.isArray(job.images)||job.images.length!==1||!record(job.images[0])
   ||typeof job.images[0].image_id!=='string'||!job.images[0].image_id.trim()
   ||job.images[0].seed!==step.seed)blocked('原生任务未返回唯一的最终图')
  if(!Array.isArray(job.loras))blocked('原生回执缺少最终 LoRA 状态')
  const active=job.loras.filter(item=>item?.enabled===true)
  if(step.weight===0&&active.length!==0)blocked('基准回执仍含已启用 LoRA')
  if(step.weight!==0&&(active.length!==1||normalizeName(active[0]?.name)!==normalizeName(model.name)
   ||active[0]?.strength!==step.weight))blocked('目标回执的 LoRA 或权重不一致')
 }

 async function dispatch(input){
  if(!record(input))blocked('派发参数无效')
  let requestId
  try{requestId=validateRequestId(input.requestId)}catch(error){if(error instanceof ResearchBlocked)throw error;throw Error('样本派发编号无效')}
  if(nativeUsed.has(requestId))throw Error('相同样本请求已派发或正在处理，禁止重复提交')
  let known=false
  try{known=getJobs().some(job=>job?.requestId===requestId)}catch{known=true}
  if(known)throw Error('相同样本请求已存在原生任务，禁止重复提交')
  const experiment=input.experiment,step=input.step
  let readiness
  try{readiness=await inspect({experiment,step})}catch{readiness=null}
  if(!readiness||FLAGS.some(key=>readiness[key]!==true))throw Error('授权或资源未就绪，已拒绝派发')
  let prepared
  try{prepared=preparePlan({experiment,step,getEntries,getModels})}
  catch(error){if(error instanceof ResearchBlocked)throw Error(error.message);throw Error('实验条件无法核验，已拒绝派发')}
  if(typeof verifyModels==='function'){
   let stillPresent=false
   try{stillPresent=await verifyModels({base:prepared.base,lora:prepared.lora})!==false}catch{}
   if(!stillPresent)throw Error('模型文件或版本已变化，已拒绝派发')
  }
  const {base,lora}=matchingModels(prepared.models,experiment)
  nativeUsed.add(requestId)
  const startedAt=process.hrtime.bigint()
  let job
  try{
   job=await startNative({project:prepared.project,id:experiment.workflow,hash:experiment.hash,prompt:experiment.prompt,
    count:1,seed:step.seed,modelSelection:prepared.selection,requestId})
  }catch{throw Error('原生派发被拒绝或回执未知，不自动重发')}
  if(!record(job)||typeof job.id!=='string'||!job.id)throw Error('原生派发未返回可信任务，结果待核对且不自动重发')
  let finished
  try{
   finished=await waitForJob(job.id)
   verifyJob(finished,{experiment,step,requestId,project:prepared.project,selection:prepared.selection,models:prepared.models,model:lora})
  }catch(error){
   // A matching job record proves this exact dispatch started, but a missing,
   // failed or mismatched receipt still cannot support a completed step.
   if(error instanceof ResearchBlocked||typeof job?.id==='string'&&job.id)throw Error('原生任务失败、超时或回执未通过核验，已保留待核对且不自动重发')
   throw Error('原生任务等待失败，结果待核对且不自动重发')
  }
  const imageId=finished.images[0].image_id
  let artifact
  try{artifact=await verifyArtifact(resolveArtifact,finished.images[0])}
  catch(error){
   if(error instanceof ResearchBlocked)throw Error('最终产物未通过核验，已保留待核对且不自动重发')
   throw Error('最终产物未通过核验，已保留待核对且不自动重发')
  }
  let assessment
  if(typeof assessLocal==='function'){
   try{
    const value=await assessLocal({project:prepared.project,imageId,mime:artifact.mime})
    assessment=record(value)?value:manual()
   }catch{assessment=manual()}
  }else assessment=manual()
  const seconds=Math.round(Number(process.hrtime.bigint()-startedAt)/1e6)/1000
  return {imageId,jobId:finished.id,seconds:Math.max(0.001,seconds),bytes:artifact.bytes,assessment}
 }

 async function research(data){
  if(!record(data)||typeof data.action!=='string')throw Error('研究操作无效')
  if(data.action==='tick')throw Error('受控推进仅限可信程序入口，禁止由研究接口直接派发')
  const allowed=PUBLIC_KEYS[data.action]
  if(!allowed)throw Error('研究操作仅支持计划、入队、查询、暂停、恢复或取消')
  if(Object.keys(data).some(key=>!allowed.includes(key)))throw Error('研究操作不接受权限、监测或额外字段')
  const request={}
  for(const key of allowed)if(Object.hasOwn(data,key)&&data[key]!==undefined)request[key]=structuredClone(data[key])
  for(const key of ['detail','pause','resume','cancel']){
   if(data.action===key&&(typeof request.project!=='string'||!request.project.trim()||typeof request.id!=='string'||!request.id.trim()))throw Error('该操作需要实验所属项目与编号')
  }
  try{return await instance().run(request)}
  catch(error){throw safeLabError(error)}
 }

 async function tick(input){
  if(!record(input)||Object.keys(input).some(key=>!['project','id'].includes(key))
   ||typeof input.project!=='string'||!input.project.trim()||typeof input.id!=='string'||!input.id.trim())throw Error('可信推进需要实验所属项目与编号')
  try{return await instance().run({action:'tick',project:input.project,id:input.id})}
  catch(error){throw safeLabError(error)}
 }

 const autoValue=record(trusted.auto)?trusted.auto:{}
 const configuredInterval=trusted.autoIntervalMs??trusted.autoAdvanceIntervalMs??trusted.autoAdvanceMs??trusted.autoMs??trusted.autoTickMs??autoValue.intervalMs??0
 const interval=trusted.auto===true&&!positive(configuredInterval)?1000:configuredInterval
 const explicitlyDisabled=trusted.auto===false||trusted.autoEnabled===false||autoValue.enabled===false
 const autoRequested=!explicitlyDisabled&&(trusted.auto===true||trusted.autoEnabled===true||autoValue.enabled===true||positive(configuredInterval))
 const autoEnabled=autoRequested&&!!monitor&&Number.isInteger(interval)&&interval>0

 async function autoAdvanceOnce(){
  if(closed||autoStopped||!autoEnabled||stepping)return null
  stepping=true
  try{
   const listed=await instance().run({action:'list'})
   const items=Array.isArray(listed?.items)?listed.items:[]
   const next=items.find(item=>item&&typeof item.id==='string'&&typeof item.project==='string'
    &&(item.status==='queued'||item.status==='running'))
   if(!next)return null
   return await instance().run({action:'tick',project:next.project,id:next.id})
  }catch{return null}finally{stepping=false}
 }

 function schedule(){
  if(!autoEnabled||closed||autoStopped)return
  timer=setTimeout(async()=>{
   timer=null
   await autoAdvanceOnce()
   if(autoEnabled&&!closed&&!autoStopped)schedule()
  },interval)
  timer.unref?.()
 }

 function closeAuto(){
  autoStopped=true
  if(timer){clearTimeout(timer);timer=null}
 }

 function close(){
  if(closed)return
  closed=true
  closeAuto()
  if(lab&&typeof lab.close==='function')try{lab.close()}catch{}
  lab=null
 }

 if(autoEnabled)schedule()

 return {research,tick,autoAdvanceOnce,closeAuto,close,get autoEnabled(){return autoEnabled&&!autoStopped},get inspect(){return inspect},get dispatch(){return dispatch}}
}
