import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {ComfySupervisor,probe} from './engine/comfy.js'

export const DEFAULT_COMFYUI_URL='http://127.0.0.1:8188'

export function resolveComfyUrl(raw=process.env.COMFYUI_URL){
 const cleaned=String(raw??'').trim().replace(/\/+$/,'')
 if(!cleaned)return DEFAULT_COMFYUI_URL
 try{
  const parsed=new URL(cleaned)
  if(parsed.protocol==='http:'||parsed.protocol==='https:')return cleaned
 }catch{}
 return DEFAULT_COMFYUI_URL
}

export function isLoopbackComfyUrl(raw=resolveComfyUrl()){
 try{
  const host=new URL(resolveComfyUrl(raw)).hostname.replace(/^\[|\]$/g,'').toLowerCase()
  return host==='127.0.0.1'||host==='localhost'||host==='::1'
 }catch{
  return true
 }
}

function portOfComfyUrl(raw){
 try{
  const parsed=new URL(resolveComfyUrl(raw))
  if(parsed.port)return parsed.port
  return parsed.protocol==='https:'?'443':'80'
 }catch{
  return '8188'
 }
}

const defaultBaseUrl=resolveComfyUrl()
const root=process.env.COMFYUI_ROOT||''
const python=path.join(root,'python','python.exe')
const main=path.join(root,'ComfyUI','main.py')
const log=fileURLToPath(new URL('./local-data/comfy-start.log',import.meta.url))
function buildOptions(baseUrl){
 const port=portOfComfyUrl(baseUrl)
 return {
  baseUrl,fixedPort:true,autoDetect:false,autoStart:isLoopbackComfyUrl(baseUrl),idleShutdownMs:0,
  readyTimeoutMs:300000,cwd:path.dirname(main),
  startCommand:[python,'-s',main,'--windows-standalone-build','--disable-auto-launch','--port',port],
  onOutput(stream,text){
   try{
    if(fs.existsSync(log)&&fs.statSync(log).size>1048576)fs.truncateSync(log)
    fs.appendFileSync(log,text)
   }catch{} // Logging must never interrupt the worker.
  }
 }
}

export function createService({
 baseUrl=resolveComfyUrl(),
 supervisor,
 online,
 installed=()=>[python,main].every(f=>fs.existsSync(f))
}={}){
 const resolvedUrl=resolveComfyUrl(baseUrl)
 const local=isLoopbackComfyUrl(resolvedUrl)
 const activeSupervisor=supervisor||new ComfySupervisor(buildOptions(resolvedUrl))
 const checkOnline=online||(()=>probe(resolvedUrl,1800))
 let pending=null,failure=''
 async function status(){
  if(await checkOnline()){
   failure=''
   return {online:true,state:'ready',canStart:false,managed:activeSupervisor.status().managed,baseUrl:resolvedUrl}
  }
  if(!local)return {online:false,state:'offline',canStart:false,baseUrl:resolvedUrl,message:`无法连接远程 ComfyUI（${resolvedUrl}），请确认远端服务已启动`}
  if(pending)return {online:false,state:'starting',canStart:false,baseUrl:resolvedUrl}
  if(activeSupervisor.status().managed)return {online:false,state:'waiting',canStart:false,baseUrl:resolvedUrl,message:'已有进程未就绪，请检查 Studio 的 local-data/comfy-start.log，勿重复启动'}
  if(!installed())return {online:false,state:'missing',canStart:false,baseUrl:resolvedUrl,message:'未找到本机秋叶整合包的 Python 或 main.py'}
  return {online:false,state:failure?'failed':'stopped',canStart:true,baseUrl:resolvedUrl,message:failure}
 }
 function begin(){
  if(pending)return pending
  failure=''
  pending=(async()=>{
   try{
    if(await activeSupervisor.ensureReady())return true
    failure=activeSupervisor.status().detail||`ComfyUI 启动失败，请核对 ${resolvedUrl} 和 local-data/comfy-start.log`
   }catch{failure='ComfyUI 启动异常，请检查 local-data/comfy-start.log'}
   return false
  })().finally(()=>{pending=null})
  return pending
 }
 async function start(){
  const s=await status()
  if(!s.canStart)return s
  begin()
  return {online:false,state:'starting',canStart:false,baseUrl:resolvedUrl}
 }
 async function ready(){
  const s=await status()
  if(s.online)return
  if(s.canStart||pending){
   if(await (pending||begin()))return
  }else if(s.state==='starting'&&await checkOnline())return
  throw Error(failure||s.message||'ComfyUI 未就绪')
 }
 return {status,start,ready,baseUrl:resolvedUrl}
}
export const localService=createService({baseUrl:defaultBaseUrl})
