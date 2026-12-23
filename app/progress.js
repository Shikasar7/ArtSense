import {watchProgress} from './engine/comfy.js'
import {resolveComfyUrl} from './service.js'
export function sample({value,max}){
 return Number.isFinite(value)&&Number.isFinite(max)&&max>0&&value>=0&&value<=max?{value,max}:null
}
export function queueState(queue,id){
 if(queue.queue_running?.some(item=>item[1]===id))return '正在执行'
 const i=queue.queue_pending?.findIndex(item=>item[1]===id)
 return i>=0?'队列第 '+(i+1)+' 位':'等待生成回执'
}
export function observeLegacy(watch=watchProgress,request=fetch,baseUrl){
 let current,stop,tick,timer,checked=0,stage
 function clear(){stop?.();clearTimeout(timer);stop=undefined;current=undefined;tick=null;stage=null;checked=0}
 return async state=>{
  const j=state.jobs.find(x=>x.current&&!x.end)
  if(!j){clear();return state}
  const id=j.current
  const comfyUrl=resolveComfyUrl(baseUrl)
  if(current!==id){
   clear();current=id
   stop=watch(comfyUrl,id,t=>{if(current===id)tick=sample(t)})
  }
  clearTimeout(timer);timer=setTimeout(clear,15000);timer.unref?.()
  if(!tick&&Date.now()-checked>1400){
   checked=Date.now()
   try{
    const r=await request(`${comfyUrl}/queue`,{signal:AbortSignal.timeout(850),redirect:'error'})
    if(r.ok){const q=await r.json();if(current===id)stage=queueState(q,id)}
   }catch{stage=null}
  }
  if(current===id&&j.stage==='排队或生成中'){
   if(tick){j.progress=tick;j.stage='当前节点采样'}
   else if(stage)j.stage=stage
  }
  return state
 }
}
