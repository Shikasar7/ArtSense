function bootstrapPresets(dataRoot){
 try{
  const presetsDir=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..','presets')
  if(!fs.existsSync(presetsDir))return
  fs.mkdirSync(dataRoot,{recursive:true})
  for(const fn of ['model-families.json','author-library.json','p7-profiles.json']){
   const src=path.join(presetsDir,fn),dst=path.join(dataRoot,fn)
   if(fs.existsSync(src)&&!fs.existsSync(dst))fs.copyFileSync(src,dst)
  }
  const wfSrc=path.join(presetsDir,'workflows'),wfDst=path.join(dataRoot,'workflows')
  if(fs.existsSync(wfSrc)&&!fs.existsSync(wfDst)){
   fs.mkdirSync(wfDst,{recursive:true})
   for(const f of fs.readdirSync(wfSrc)){
    const s=path.join(wfSrc,f),d=path.join(wfDst,f)
    if(fs.statSync(s).isFile())fs.copyFileSync(s,d)
   }
  }
 }catch{}
}
import {execFile} from 'node:child_process'
import fs from 'node:fs'
import {createServer} from 'node:http'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {studio} from './studio.js'
import {handler,base} from './index.js'
import {createOpenAiVision} from './lib/openai-vision.mjs'
const addr='127.0.0.1:18944'
const legacy='http://127.0.0.1:18943'+base
import {pathToFileURL} from 'node:url'
const cli=process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url
const openPage=()=>{const u='http://'+addr+base+'index.html';return process.platform==='win32'?execFile('explorer.exe',[u]):process.platform==='darwin'?execFile('open',[u]):execFile('xdg-open',[u])}
if(cli&&process.argv.includes('--open')){
 const active=await fetch('http://'+addr+base+'catalog',{signal:AbortSignal.timeout(3000),redirect:'error'}).then(r=>r.json()).catch(()=>null)
 if(active?.memory&&active?.cards&&Array.isArray(active.entries)){openPage().unref();process.exit(0)}
}
const allowed=req=>req.headers.host===addr&&(!req.headers.origin||req.headers.origin==='http://'+addr)&&req.headers['sec-fetch-site']!=='cross-site'
async function oldCatalog(){
 const r=await fetch(legacy+'catalog',{signal:AbortSignal.timeout(4000),redirect:'error'})
 const c=await r.json()
 if(!Array.isArray(c.entries)||!Array.isArray(c.sources))throw Error('原服务响应异常')
 return c
}
export async function startServer({dshVision}={}){
 try{
 await oldCatalog()
 throw Error('检测到旧版 18943 服务，请保存工作并退出旧服务后再启动 Studio 1.1，防止分开记账')
}catch(e){if(e.cause?.code!=='ECONNREFUSED')throw e}
let serve
const server=createServer(async(req,res)=>{
 if(!allowed(req)){res.writeHead(403);res.end();return}
 if(req.url==='/'){res.writeHead(302,{location:base+'index.html'});res.end();return}
 return serve(req,res)
})
await new Promise((resolve,reject)=>{
 server.once('error',reject)
 server.listen(18944,'127.0.0.1',resolve)
})
try{
 const dataRoot=path.join(path.dirname(fileURLToPath(import.meta.url)),'local-data')
 bootstrapPresets(dataRoot)
 const effectiveVision=dshVision||createOpenAiVision({root:dataRoot})
 const app=studio({dshVision:effectiveVision})
 server.once('close',()=>app.close())
 serve=handler(app,allowed)
}catch(e){server.close();throw e}
 console.log('ArtSense (知画) http://'+addr,'standalone')
 return server
}
if(cli){
 await startServer()
 if(process.argv.includes('--open'))openPage()
}
