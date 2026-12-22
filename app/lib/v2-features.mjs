import {routing} from './v2-routing.mjs'
const modules=['admin','house','create','material','lab','taste']
export function installFeatures(ctx,router){
 const features=new Map()
 let closed=false,updating=null,watchTimer,autoScanning=false
 async function updateCatalog(){
  if(closed)return false
  if(!updating)updating=Promise.resolve().then(()=>ctx.studio.scanModels()).then(()=>true,()=>false).finally(()=>{updating=null})
  return updating
 }
 function studioIdle(){
  try{return ctx.studio.state().busy!==true}catch{return false}
 }
 async function autoScan(){
  if(closed||updating||autoScanning||!studioIdle())return false
  autoScanning=true
  try{
   const detected=await run('admin',{action:'detect'})
   if(closed||!router.automatic()||!detected?.requiresFullScan||!studioIdle())return false
   await run('admin',{action:'scan'})
   return true
  }finally{
   autoScanning=false
  }
 }
 function adjustTimer(){
  clearInterval(watchTimer)
  watchTimer=undefined
  if(router.automatic()&&ctx.watch){
   watchTimer=setInterval(()=>autoScan().catch(()=>false),15*60_000)
   watchTimer.unref?.()
  }
 }
 adjustTimer()
 async function get(key){
  if(!modules.includes(key)||closed)throw Error('扩展未启用')
  if(!features.has(key)){
   const ready=import('./v2-'+key+'.mjs').then(m=>{
    if(closed)throw Error('已关闭')
    return m.createFeature({...ctx,dshVision:configureReviewer(router,ctx.dshVision),ai:router.ai})
   })
   features.set(key,ready)
   ready.catch(()=>features.delete(key))
  }
  return features.get(key)
 }
 async function run(key,data){
  if(closed||!data||typeof data!=='object'||Array.isArray(data))throw Error('操作请求无效')
  if(key==='settings'){
   const result=await router.settings(data)
   if(data.action==='save')adjustTimer()
   return result
  }
  if(key==='admin'&&data.action==='public-cards'){
   if(data.allowNetwork!==true)throw Error('请先确认本次公开资料查询')
   const {supplementCards}=await import('./v2-public-cards.mjs')
   return supplementCards({root:ctx.root,models:ctx.models(),allowNetwork:true})
  }
  const feature=await get(key)
  const result=await feature.handle(data)
  if(!closed && key==='admin' && (data.action==='scan'||data.action==='apply-plan'&&result?.requiresScan)){
   result.catalogUpdated=await updateCatalog()
  }
  return result
 }
 function close(){
  closed=true
  clearInterval(watchTimer)
  for(const f of features.values())f.then(x=>x.close?.()).catch(()=>{})
  features.clear()
 }
 return {run,close,start:key=>get(key)}
}
export {routing}
export function configureReviewer(router,vision){
 if(!vision?.withRoute)return vision
 const active=()=>vision.withRoute(router.read().review)
 return {inspect:()=>active().inspect(),evaluate:input=>active().evaluate(input)}
}
