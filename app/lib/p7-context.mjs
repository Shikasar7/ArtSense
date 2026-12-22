import fs from 'node:fs'
import path from 'node:path'
import {recallExperience} from './p7-experience.mjs'

function read(root,file){
 try{return JSON.parse(fs.readFileSync(path.join(root,file),'utf8'))}catch{return null}
}

// Only enrich presentation. Never promote a guessed architecture to an executable binding.
export function displayModels(root,models){
 const rows=read(root,'p7-profiles.json')
 if(!Array.isArray(rows))return models
 const profiles=new Map(rows.filter(r=>r&&typeof r.id==='string').map(r=>[r.id,r]))
 return models.map(m=>{
  const r=profiles.get(m.id)
  if(!r||r.kind!==m.kind||r.name!==m.name||!m.available)return m
  const annotations=[r.level+' · '+r.family,'用途提示 · '+r.role,r.sizeMiB+' MiB']
  if(annotations.some(x=>x.length>64||/[\\/:\x00-\x1f]/.test(x)))return m
  return {...m,tags:[...new Set([...annotations,...(m.tags||[])])]}
 })
}

export function projectStudy({root,input,decision,jobs,models}){
 if(input.ignoreMemory||!fs.existsSync(path.join(root,'p7-experience.json')))return null
 let matches
 try{
  matches=recallExperience(root,{project:decision.project,prompt:decision.prompt,workflow:decision.workflow,models})
 }catch{return null}
 const row=matches.find(r=>jobs.some(j=>j.end&&!j.error&&j.project===r.project&&j.template===r.workflow&&
  j.workflowHash===decision.hash&&j.requestId?.startsWith('p6-')&&j.images?.some(i=>i.image_id===r.artifactId)&&
  j.modelSelection?.baseId===r.baseId&&j.modelSelection.loras?.length===1&&
  j.modelSelection.loras[0].id===r.loraId&&j.modelSelection.loras[0].strength===r.strength))
 if(!row)return null
 const cfg=read(root,'p7-local.json')
 const reuse=cfg?.reuseInPlans===true&&cfg.project===row.project&&cfg.workflow===row.workflow&&
  cfg.baseId===row.baseId&&cfg.loraId===row.loraId&&row.strength>=0.05&&row.strength<=1&&
  !decision.evidence?.length&&input.modelSelection===undefined&&input.loras===undefined&&input.evidence===undefined&&
  !/不要|不用|不加|禁用|关闭|仅底模|无风格|权重|lora|without|disable|no style/i.test(input.prompt)
 return {row,reuse}
}
