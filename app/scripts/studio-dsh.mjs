#!/usr/bin/env node
// Control the running DSH Studio host. No second Studio instance or local catalog.
import { api } from '../host.js'
import { hostTools, hostDailyTools, limitedGalleryGuide } from '../lib/tools.mjs'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function planSummary(plan,sessionId,{ignoreMemory=false}={}){
 if(plan.blocked===true)return {sessionId,blocked:true,submitted:false,kind:plan.kind,
  blockers:(plan.blockers||[]).map(({code,field,message})=>({code,field,message}))}
 const {project,workflow,planId,modelSelection,dailyLearning,dailyExperience,sharedLearning,combinationGuide,decisionTrace,effectivePrompt,expires}=plan
 const output={sessionId,project,workflow,planId,modelSelection,dailyLearning,dailyExperience,expires}
 if(sharedLearning!==undefined)output.sharedLearning=sharedLearning
 if(plan.localEdit){
  const {family,width,height,mask,autoRegion}=plan.localEdit
  output.localEdit={family,width,height,polarity:mask?.polarity||'white_edit'}
  if(autoRegion){
   const {coverage,confidence,featherPx}=autoRegion
   output.localEdit.autoRegion={coverage,confidence,featherPx}
  }
 }
 if(plan.family)output.family=plan.family
 if(plan.familyTrace)output.familyTrace=plan.familyTrace
 if(combinationGuide!==undefined)output.combinationGuide=combinationGuide
 const galleryGuide=ignoreMemory?null:limitedGalleryGuide(Object.hasOwn(plan,'galleryGuide')?plan.galleryGuide:null,{ignoreMemory})
 if(galleryGuide)output.galleryGuide=galleryGuide
 if(decisionTrace!==undefined)output.decisionTrace=decisionTrace
 if(effectivePrompt!==undefined)output.effectivePrompt=effectivePrompt
 return output
}

async function main(action) {
 if(!action || action==='--help'){
  console.log('studio-dsh.mjs health | plan | start | state | image | stop | resume\n除 health 外，从标准输入读取 JSON。plan 默认主动检索作品库已核验经验并返回受控 galleryGuide；返回 sessionId，后续命令传回同一 sessionId。')
  return
 }
 if(action==='health')return api('health')
 if(!['plan','start','state','image','stop','resume'].includes(action))throw Error('不支持的操作')
 const {sessionId=action==='plan'?randomUUID():undefined,...args}=JSON.parse(readFileSync(0,'utf8').replace(/^\uFEFF/,''))
 if(typeof sessionId!=='string'||!sessionId.trim())throw Error('需要原规划的 sessionId')
 const context={agent:{sessionId}}
 if(action==='plan'){
  if(args.count!==undefined&&args.count!==1)throw Error('日常优化只接受单张规划')
  const tool=hostTools(api).find(t=>t.name==='studio_plan')
  const p=JSON.parse(await tool.execute({...args,count:1},context))
  return planSummary(p,sessionId,{ignoreMemory:args.ignoreMemory===true})
 }
 if(action==='start'){
  const health=await api('health')
  if(health.dailyReview?.mode!=='dsh'||health.dailyReview.ready!==true)throw Error('DSH 在线评审未就绪，请检查 DSH 宿主和端口 18944')
 }
 const tool=hostDailyTools(api).find(t=>t.name==='studio_daily')
 return JSON.parse(await tool.execute({...args,action},context))
}
const invokedDirectly=process.argv[1]&&path.resolve(process.argv[1])===path.resolve(fileURLToPath(import.meta.url))
if(invokedDirectly){
 try{
  const result=await main(process.argv[2])
  if(result!==undefined)console.log(JSON.stringify(result,null,2))
 }catch(e){
  console.error(e.cause?.code==='ECONNREFUSED'?'DSH Studio 尚未启动':e.message)
  process.exitCode=1
 }
}
