import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {ComfySupervisor,probe} from './engine/comfy.js'

const baseUrl='http://127.0.0.1:8188'
const root=process.env.COMFYUI_ROOT||''
const python=path.join(root,'python','python.exe')
const main=path.join(root,'ComfyUI','main.py')
const log=fileURLToPath(new URL('./local-data/comfy-start.log',import.meta.url))
const options={
 baseUrl,fixedPort:true,autoDetect:false,autoStart:true,idleShutdownMs:0,
 readyTimeoutMs:300000,cwd:path.dirname(main),
 startCommand:[python,'-s',main,'--windows-standalone-build','--disable-auto-launch','--port','8188'],
 onOutput(stream,text){
  try{
   if(fs.existsSync(log)&&fs.statSync(log).size>1048576)fs.truncateSync(log)
   fs.appendFileSync(log,text)
  }catch{} // Logging must never interrupt the worker.
 }
}

export function createService({
 supervisor=new ComfySupervisor(options),
 online=()=>probe(baseUrl,1800),
 installed=()=>[python,main].every(f=>fs.existsSync(f))
}={}){
 let pending=null,failure=''
 async function status(){
  if(await online()){
   failure=''
   return {online:true,state:'ready',canStart:false,managed:supervisor.status().managed}
  }
  if(pending)return {online:false,state:'starting',canStart:false}
  if(supervisor.status().managed)return {online:false,state:'waiting',canStart:false,message:'已有进程未就绪，请检查 Studio 的 local-data/comfy-start.log，勿重复启动'}
  if(!installed())return {online:false,state:'missing',canStart:false,message:'未找到本机秋叶整合包的 Python 或 main.py'}
  return {online:false,state:failure?'failed':'stopped',canStart:true,message:failure}
 }
 function begin(){
  if(pending)return pending
  failure=''
  pending=(async()=>{
   try{
    if(await supervisor.ensureReady())return true
    failure=supervisor.status().detail||'ComfyUI 启动失败，请核对 8188 端口和 local-data/comfy-start.log'
   }catch{failure='ComfyUI 启动异常，请检查 local-data/comfy-start.log'}
   return false
  })().finally(()=>{pending=null})
  return pending
 }
 async function start(){
  const s=await status()
  if(!s.canStart)return s
  begin()
  return {online:false,state:'starting',canStart:false}
 }
 async function ready(){
  const s=await status()
  if(s.online)return
  if(s.canStart||pending){
   if(await (pending||begin()))return
  }else if(s.state==='starting'&&await online())return
  throw Error(failure||s.message||'ComfyUI 未就绪')
 }
 return {status,start,ready}
}
export const localService=createService()
