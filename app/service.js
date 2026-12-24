import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {ComfySupervisor,encodeWindowsCmdArg,probe} from './engine/comfy.js'
import {galleryDirectoryStatus} from './lib/gallery-sources.mjs'
import {writeJsonAtomic} from './lib/util.mjs'

export const DEFAULT_COMFYUI_URL='http://127.0.0.1:8188'
export const DEFAULT_DATA_DIR=fileURLToPath(new URL('./local-data/',import.meta.url))
const CONTROL=/[\u0000-\u001f\u007f-\u009f]/
const DIRECTORY_LIMIT=48
const GALLERY_SOURCES=new Set(['studio','comfy','experiment','legacy'])
const GALLERY_SECTIONS=new Set(['daily','experiment'])

// 数据目录：ARTSENSE_DATA_DIR 非空时优先，独立版与 MCP 因此共用同一份数据；
// 未配置（或值非法）时回退到 app/local-data，保持原有安装形态不变。
export function resolveDataDir(raw=process.env.ARTSENSE_DATA_DIR,fallback=DEFAULT_DATA_DIR){
 const text=String(raw??'').trim()
 if(!text||text.includes('\0')||CONTROL.test(text))return path.resolve(fallback)
 return path.resolve(text)
}

export function ensureDataDir(raw=process.env.ARTSENSE_DATA_DIR,fallback=DEFAULT_DATA_DIR){
 const dir=resolveDataDir(raw,fallback)
 fs.mkdirSync(dir,{recursive:true})
 return dir
}

// COMFYUI_START_CMD 允许用户自行提供启动命令（含带空格的可执行文件路径，
// 支持双引号与单引号）；也可以直接给一个 argv 数组（MCP/程序化调用更可靠）。
// 解析失败（引号未闭合、含控制字符、数组元素非法）时返回 null。
export function parseStartCommand(raw=process.env.COMFYUI_START_CMD){
 if(Array.isArray(raw)){
  if(!raw.length)return null
  const args=[]
  for(const item of raw){
   if(typeof item!=='string'&&typeof item!=='number')return null
   const text=String(item)
   if(!text||text.includes('\0')||CONTROL.test(text))return null
   args.push(text)
  }
  return args.length?args:null
 }
 const text=String(raw??'').trim()
 if(!text||text.includes('\0')||CONTROL.test(text))return null
 const args=[]
 let current='',quote='',quoted=false
 for(let index=0;index<text.length;index++){
  const char=text[index]
  if(quote){
   if(char===quote){quote='';continue}
   if(quote==='"'&&char==='\\'&&text[index+1]==='"'){current+='"';index+=1;continue}
   current+=char
   continue
  }
  if(char==='"'||char==="'"){quote=char;quoted=true;continue}
  if(/\s/.test(char)){
   if(current||quoted){args.push(current);current='';quoted=false}
   continue
  }
  current+=char
 }
 if(quote)return null
 if(current||quoted)args.push(current)
 return args.length?args:null
}

/**
 * 保证 argv 里一定有可用的 --port 值：
 * - 已有 `--port 8188` / `--port=8188` → 原样保留；
 * - 末尾是裸 `--port`（后面没有值）→ 补上端口；
 * - `--port=` 为空 → 填成 `--port=<端口>`；
 * - 完全没有 → 追加 `--port <端口>`。
 */
export function withPortArg(argv,port){
 const out=[...argv]
 const value=String(port)
 for(let index=0;index<out.length;index++){
  const token=String(out[index])
  if(token==='--port'){
   const next=out[index+1]
   if(next===undefined){out.push(value);return out}
   // 后面紧跟另一个选项，说明是裸 `--port`，补在当前项之后。
   if(String(next).startsWith('-')){out.splice(index+1,0,value);return out}
   return out
  }
  if(token.startsWith('--port=')){
   if(token.slice('--port='.length).trim())return out
   out[index]=`--port=${value}`
   return out
  }
 }
 out.push('--port',value)
 return out
}

/**
 * Windows 上无法直接 spawn .bat/.cmd（EINVAL），必须交给 cmd.exe 执行。
 * 用 /d /s /c 并为整条命令行再套一层引号，保证带空格的路径也整体可执行。
 * 参数逐个走 encodeWindowsCmdArg：无法安全传字面量的值直接抛中文错误，
 * 不再像旧实现那样把内部 `"` 改写成 `""` 而静默损坏参数。
 */
export function wrapWindowsBatch(argv,env=process.env){
 const comspec=String(env?.ComSpec||process.env.ComSpec||process.env.COMSPEC||'cmd.exe').trim()||'cmd.exe'
 const line=argv.map(encodeWindowsCmdArg).join(' ')
 return [comspec,'/d','/s','/c',`"${line}"`]
}

/**
 * 返回最终交给 spawn 的完整 argv（不含 shell）。自定义命令若缺少 --port，
 * 自动补上 COMFYUI_URL 的端口，避免探活打错端口；Windows 下的 .bat/.cmd
 * 用 ComSpec 包裹，返回的数组可直接用于 spawn(argv[0], argv.slice(1))。
 * 参数无法安全传给 cmd.exe 时抛中文错误（调用方负责转成面板提示）。
 */
export function resolveStartCommand(env=process.env,baseUrl=resolveComfyUrl(env?.COMFYUI_URL)){
 const port=portOfComfyUrl(baseUrl)
 const paths=comfyPaths(env)
 const custom=parseStartCommand(env?.COMFYUI_START_CMD)
 if(!custom){
  return [paths.python,'-s',paths.main,'--windows-standalone-build','--disable-auto-launch','--port',port]
 }
 const argv=withPortArg(custom,port)
 const executable=String(argv[0]||'')
 return process.platform==='win32'&&/\.(bat|cmd)$/i.test(executable)
  ? wrapWindowsBatch(argv,env)
  : argv
}

/**
 * ComSpec 包装后的 argv 内嵌了引号；Node 默认会再次转义参数里的引号，
 * 必须以 windowsVerbatimArguments 原样传给 cmd.exe。
 */
export function startCommandNeedsVerbatimArgs(argv){
 return Array.isArray(argv)&&argv.length>=5
  &&/(^|[\\/])cmd(\.exe)?$/i.test(String(argv[0]||''))
  &&argv[1]==='/d'&&argv[2]==='/s'&&argv[3]==='/c'
}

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

function comfyPaths(env=process.env){
 const root=String(env.COMFYUI_ROOT??'').trim()
 return {
  root,
  python:root?path.join(root,'python','python.exe'):'',
  main:root?path.join(root,'ComfyUI','main.py'):'',
 }
}

function buildOptions(baseUrl,env=process.env){
 const paths=comfyPaths(env)
 const custom=parseStartCommand(env.COMFYUI_START_CMD)
 let startCommand=[]
 let startCommandError=''
 try{
  startCommand=resolveStartCommand(env,baseUrl)
 }catch(error){
  // 自定义命令里含无法安全传给 cmd.exe 的值：不要静默改写参数，也不要让
  // 模块加载直接崩掉，交给 status() 显示成中文提示。
  startCommandError=error?.message||'自定义启动命令无法安全传给 cmd.exe'
 }
 const cwd=custom?(paths.root&&fs.existsSync(paths.root)?paths.root:process.cwd()):path.dirname(paths.main)
 return {
  baseUrl,fixedPort:true,autoDetect:false,autoStart:isLoopbackComfyUrl(baseUrl),idleShutdownMs:0,
  readyTimeoutMs:300000,cwd,startCommand,startCommandError,
  onOutput(stream,text){
   try{
    const log=path.join(resolveDataDir(),'comfy-start.log')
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
 installed,
 env=process.env
}={}){
 const resolvedUrl=resolveComfyUrl(baseUrl)
 const local=isLoopbackComfyUrl(resolvedUrl)
 const paths=comfyPaths(env)
 const customStart=parseStartCommand(env.COMFYUI_START_CMD)
 const bundled=()=>!!paths.python&&!!paths.main&&fs.existsSync(paths.python)&&fs.existsSync(paths.main)
 const canInstall=()=>customStart!==null||(typeof installed==='function'?installed():bundled())
 const activeSupervisor=supervisor||new ComfySupervisor(buildOptions(resolvedUrl,env))
 const checkOnline=online||(()=>probe(resolvedUrl,1800))
 const logHint='数据目录里的 comfy-start.log'
 const missingMessage='还没有找到本机 ComfyUI。可以先手动启动 ComfyUI 再点「检查服务」；或设置环境变量 COMFYUI_START_CMD 让工作台代为启动。使用秋叶整合包时，请把 COMFYUI_ROOT 指向整合包目录。'
 let pending=null,failure=''
 function argErrorMessage(){
  const detail=activeSupervisor?.options?.startCommandError
  return typeof detail==='string'&&detail
   ?`COMFYUI_START_CMD 无法安全传给 cmd.exe：${detail}。请修改启动命令后重试（工作台不会静默改写参数）。`
   :''
 }
 async function status(){
  if(await checkOnline()){
   failure=''
   return {online:true,state:'ready',canStart:false,managed:activeSupervisor.status().managed,baseUrl:resolvedUrl}
  }
  if(!local)return {online:false,state:'offline',canStart:false,baseUrl:resolvedUrl,message:`无法连接远程 ComfyUI（${resolvedUrl}），请确认远端服务已启动`}
  if(pending)return {online:false,state:'starting',canStart:false,baseUrl:resolvedUrl}
  if(activeSupervisor.status().managed)return {online:false,state:'waiting',canStart:false,baseUrl:resolvedUrl,message:`已有进程尚未就绪，请检查${logHint}，勿重复启动`}
  const argError=argErrorMessage()
  if(argError)return {online:false,state:'failed',canStart:false,baseUrl:resolvedUrl,message:argError,hint:'把该值改成不含 "%变量%"、也不含成对双引号内空白的形式，或直接给出 argv 数组'}
  if(!canInstall())return {online:false,state:'missing',canStart:false,baseUrl:resolvedUrl,message:missingMessage,hint:'自定义启动命令示例：COMFYUI_START_CMD="<程序路径> <参数>"'}
  return {online:false,state:failure?'failed':'stopped',canStart:true,baseUrl:resolvedUrl,message:failure}
 }
 function begin(){
  if(pending)return pending
  failure=''
  pending=(async()=>{
   try{
    if(await activeSupervisor.ensureReady())return true
    failure=activeSupervisor.status().detail||`ComfyUI 启动失败，请核对 ${resolvedUrl} 和${logHint}`
   }catch{failure=`ComfyUI 启动异常，请检查${logHint}`}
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
export const localService=createService({baseUrl:resolveComfyUrl()})

// ---- Batch 2 P0-3 / P0-4：目录配置（模型/作品）与首次启动四项自检 ----
// 这一层只依赖数据目录与注入的回调，便于单元测试；studio.js 负责把模型服务、
// 预设工作流与画廊实例接进来，local.js 负责把结果暴露成 HTTP 接口。
function readJsonSafe(file){
 try{return JSON.parse(fs.readFileSync(file,'utf8'))}catch{return null}
}

function directoryKey(target){
 const resolved=path.resolve(target)
 return process.platform==='win32'?resolved.toLowerCase():resolved
}

function uniqueDirectories(list){
 const seen=new Set()
 const output=[]
 for(const item of list){
  const key=directoryKey(item)
  if(seen.has(key))continue
  seen.add(key)
  output.push(item)
 }
 return output
}

export function normalizeDirectoryInput(value){
 if(typeof value!=='string')throw Error('请填写目录路径')
 const raw=value.trim()
 if(!raw)throw Error('请填写目录路径')
 if(raw.length>1000)throw Error('目录路径过长')
 if(raw.includes('\0')||CONTROL.test(raw))throw Error('目录路径包含非法字符')
 if(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw))throw Error('请填写本机目录，而不是网址')
 if(!path.isAbsolute(raw))throw Error('请填写绝对路径，例如 D:\\ComfyUI\\models\\lora')
 const resolved=path.resolve(raw)
 let stat
 try{stat=fs.statSync(resolved)}catch{throw Error('目录不存在或无法访问')}
 if(!stat.isDirectory())throw Error('请选择文件夹，而不是文件')
 return resolved
}

function readModelRootConfig(root){
 const data=readJsonSafe(path.join(root,'model-roots.json'))
 const output={base:[],lora:[]}
 if(!data||typeof data!=='object'||Array.isArray(data))return output
 for(const kind of ['base','lora']){
  const list=Array.isArray(data[kind])?data[kind]:[]
  output[kind]=uniqueDirectories(list
    .filter(item=>typeof item==='string'&&item.trim()&&!item.includes('\0')&&!CONTROL.test(item))
    .map(item=>item.trim())
    // 相对路径按数据目录解析，而不是依赖启动进程的 cwd。
    .map(item=>path.isAbsolute(item)?path.resolve(item):path.resolve(root,item)))
  }
  return output
}

function readGalleryRootConfig(root){
 const data=readJsonSafe(path.join(root,'gallery-roots.json'))
 const list=Array.isArray(data?.roots)?data.roots:[]
 const output=[]
 const seen=new Set()
 for(const entry of list){
  if(!entry||typeof entry!=='object'||Array.isArray(entry))continue
  if(typeof entry.dir!=='string'||!entry.dir.trim()||entry.dir.includes('\0')||CONTROL.test(entry.dir))continue
  const dir=path.resolve(root,entry.dir.trim())
  const source=GALLERY_SOURCES.has(entry.source)?entry.source:'studio'
  const section=GALLERY_SECTIONS.has(entry.section)?entry.section:'daily'
  const key=`${directoryKey(dir)}\0${source}\0${section}`
  if(seen.has(key))continue
  seen.add(key)
  output.push({dir,source,section})
 }
 return output
}

export function createOnboardingTools({
 root,
 service=null,
 modelList=()=>[],
 workflowClasses=null,
 familyReadiness=null,
 comfyUrl,
 onModelDirsChanged,
 onGalleryDirsChanged
}={}){
 if(typeof root!=='string'||!root.trim()||root.includes('\0'))throw new TypeError('自检工具需要有效的数据目录')
 const dataRoot=path.resolve(root)
 const dismissFile=path.join(dataRoot,'onboarding.json')

 function dataDirInfo(){
  let ok=false
  try{
   const stat=fs.statSync(dataRoot)
   if(!stat.isDirectory())throw Error('数据目录不是文件夹')
   fs.accessSync(dataRoot,fs.constants.W_OK)
   // 只读媒体/ACL 或同名文件都可能骗过 accessSync，真实写删一次才算可用。
   const probe=path.join(dataRoot,`.artsense-write-probe-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
   try{
    fs.writeFileSync(probe,'ok',{flag:'wx',mode:0o600})
    fs.rmSync(probe,{force:true})
   }finally{
    try{fs.rmSync(probe,{force:true})}catch{}
   }
   ok=true
  }catch{ok=false}
  return {name:path.basename(dataRoot)||'local-data',source:String(process.env.ARTSENSE_DATA_DIR??'').trim()?'env':'default',ok}
 }

 function describe(kind,index,dir){
  let ok=false
  let reason=''
  let resolved=String(dir)
  try{
   resolved=path.resolve(dir)
  }catch{}
  if(kind==='gallery'){
   // 作品目录必须与 gallerySources 用同一条裁决，否则「设置页 ok:true、扫描 0 张图」
   // 的链接目录矛盾还会再出现。
   const verdict=galleryDirectoryStatus(resolved)
   ok=verdict.ok
   if(!verdict.ok)reason=verdict.reason
  }else{
   // 模型目录的扫描器（p2-scan）本来就跟随链接并校验真实路径仍在根内，
   // 所以这里继续用 statSync：链接目录显示 ok 与模型扫描能扫进去是一致的。
   try{ok=fs.statSync(resolved).isDirectory()}catch{ok=false}
  }
  const labelKind=kind==='base'?'底模目录':kind==='lora'?'LoRA 目录':'作品目录'
  // dir 是稳定身份：前端 dir-remove 用 {kind, dir} 定位，避免配置变动后按旧 index 误删。
  const row={kind,index,dir:resolved,label:`${labelKind} ${index+1} · ${path.basename(resolved)||resolved}`,name:path.basename(resolved)||resolved,ok}
  if(reason)row.reason=reason
  return row
 }

 function directories(){
  const model=readModelRootConfig(dataRoot)
  const galleryRoots=readGalleryRootConfig(dataRoot)
  return {
   dataDir:dataDirInfo(),
   model:{
    base:model.base.map((dir,index)=>describe('base',index,dir)),
    lora:model.lora.map((dir,index)=>describe('lora',index,dir)),
   },
   gallery:galleryRoots.map((entry,index)=>({...describe('gallery',index,entry.dir),source:entry.source,section:entry.section})),
   limits:{max:DIRECTORY_LIMIT},
  }
 }

 function writeModelRoots(config){
  const payload={base:uniqueDirectories(config.base),lora:uniqueDirectories(config.lora)}
  writeJsonAtomic(path.join(dataRoot,'model-roots.json'),payload)
  return payload
 }

 function writeGalleryRoots(roots){
  writeJsonAtomic(path.join(dataRoot,'gallery-roots.json'),{version:1,roots})
 }

 function add(data){
  const kind=typeof data?.kind==='string'?data.kind:''
  if(!['model-base','model-lora','gallery'].includes(kind))throw Error('目录类型无效')
  const dir=normalizeDirectoryInput(data?.dir)
  if(kind==='gallery'){
   // 与 gallerySources 保持同一裁决：链接目录在这里就拒绝，而不是添加成功后扫 0 张图。
   const verdict=galleryDirectoryStatus(dir)
   if(!verdict.ok)throw Error(verdict.reason)
   const source=data?.source===undefined||data?.source===''?'studio':String(data.source)
   const section=data?.section===undefined||data?.section===''?'daily':String(data.section)
   if(!GALLERY_SOURCES.has(source))throw Error('作品来源无效')
   if(!GALLERY_SECTIONS.has(section))throw Error('作品分区无效')
   const roots=readGalleryRootConfig(dataRoot)
   if(roots.length>=DIRECTORY_LIMIT)throw Error('作品目录数量已达上限')
   if(roots.some(entry=>directoryKey(entry.dir)===directoryKey(dir)&&entry.source===source&&entry.section===section)){
    throw Error('该作品目录已存在')
   }
   roots.push({dir,source,section})
   writeGalleryRoots(roots)
   try{onGalleryDirsChanged?.()}catch{}
  }else{
   const target=kind==='model-base'?'base':'lora'
   const config=readModelRootConfig(dataRoot)
   if(config[target].length>=DIRECTORY_LIMIT)throw Error('模型目录数量已达上限')
   if(config[target].some(item=>directoryKey(item)===directoryKey(dir)))throw Error('该模型目录已存在')
   config[target].push(dir)
   writeModelRoots(config)
   try{onModelDirsChanged?.()}catch{}
  }
  return {ok:true,changed:true,kind,...directories()}
 }

 function remove(data){
  const kind=typeof data?.kind==='string'?data.kind:''
  if(!['model-base','model-lora','gallery'].includes(kind))throw Error('目录类型无效')
  const index=data?.index===undefined?null:Number(data.index)
  if(index!==null&&(!Number.isSafeInteger(index)||index<0))throw Error('目录序号无效')
  const dir=typeof data?.dir==='string'&&data.dir.trim()?data.dir.trim():null
  if(kind==='gallery'){
   const roots=readGalleryRootConfig(dataRoot)
   const target=position(roots,index,dir)
   if(target<0)throw Error('要移除的作品目录不存在')
   roots.splice(target,1)
   writeGalleryRoots(roots)
   try{onGalleryDirsChanged?.()}catch{}
  }else{
   const config=readModelRootConfig(dataRoot)
   const column=kind==='model-base'?'base':'lora'
   const target=position(config[column],index,dir?normalizeLoosePath(dir):null)
   if(target<0)throw Error('要移除的模型目录不存在')
   config[column].splice(target,1)
   writeModelRoots(config)
   try{onModelDirsChanged?.()}catch{}
  }
  return {ok:true,changed:true,kind,...directories()}
 }

 function position(list,index,match){
  // dir 身份优先：调用方同时给出 index 时，只用来交叉校验，避免配置变动后按
  // 旧下标误删另一条目录。仅当没有 dir 时才接受 index。
  if(match){
   const found=list.findIndex(entry=>directoryKey(entry?.dir??entry)===directoryKey(match))
   if(found<0)return -1
   if(index!==null&&found!==index)throw Error('目录配置已变化，请刷新后重试')
   return found
  }
  if(index!==null&&Number.isSafeInteger(index)&&index>=0&&index<list.length)return index
  return -1
 }

 function normalizeLoosePath(value){
  try{return path.resolve(value)}catch{return value}
 }

 function workflowInfo(){
  if(typeof workflowClasses!=='function')return {count:0,classes:[]}
  try{
   const result=workflowClasses()
   if(!result||typeof result!=='object')return {count:0,classes:[]}
   return {count:Number(result.count)||0,classes:Array.isArray(result.classes)?result.classes:[]}
  }catch{return {count:0,classes:[]}}
 }

 async function comfyObjectInfo(baseUrl,timeoutMs=1500){
  if(typeof fetch!=='function')return {ok:false,error:'当前运行环境不支持网络请求'}
  const url=String(baseUrl).replace(/\/+$/,'')+'/object_info'
  const controller=new AbortController()
  const timer=setTimeout(()=>controller.abort(),timeoutMs)
  try{
   const response=await fetch(url,{signal:controller.signal})
   if(!response||response.ok===false)return {ok:false,error:`ComfyUI 未返回节点清单（HTTP ${response?.status??'未知'}）`}
   const data=await response.json()
   if(!data||typeof data!=='object'||Array.isArray(data))return {ok:false,error:'ComfyUI 节点清单格式异常'}
   return {ok:true,data}
  }catch(error){
   const message=error?.name==='AbortError'?'读取节点清单超时':(error?.message||'无法读取节点清单')
   return {ok:false,error:message}
  }finally{clearTimeout(timer)}
 }

 function readDismiss(){
  const data=readJsonSafe(dismissFile)
  return {dismissed:data?.dismissed===true,at:typeof data?.at==='string'?data.at:null}
 }

 function dismiss(value=true){
  writeJsonAtomic(dismissFile,{dismissed:value===true,at:new Date().toISOString()})
  return {ok:true,dismissed:value===true}
 }

 async function check(){
  const items=[]
  let status=null
  if(typeof service?.status==='function'){
   try{status=await service.status()}catch{}
  }
  const online=status?.online===true
  let fallbackUrl=''
  try{fallbackUrl=typeof comfyUrl==='function'?comfyUrl():comfyUrl}catch{fallbackUrl=''}
  const baseUrl=String(status?.baseUrl||fallbackUrl||resolveComfyUrl())
  items.push({
   key:'comfy',title:'ComfyUI 连接',status:online?'ok':(status?.canStart?'warn':'error'),ok:online,
   summary:online?'ComfyUI 已连接':(typeof status?.message==='string'&&status.message?status.message:'尚未连接 ComfyUI'),
   detail:online?'':`地址 ${baseUrl}`,
   fix:online?null:{label:status?.canStart?'启动 ComfyUI':'查看启动方式',action:status?.canStart?'start-service':'comfy-help',
    hint:status?.canStart?'将用本机或自定义命令拉起 ComfyUI':'先在终端手动启动 ComfyUI，或设置 COMFYUI_START_CMD 后重试'},
  })

  let objectInfo=null
  if(!online){
   items.push({
    key:'nodes',title:'节点',status:'unknown',ok:false,
    summary:'连接 ComfyUI 后才能检测节点',detail:'',
    fix:{label:'先连接 ComfyUI',action:'comfy-help',hint:'完成上一项后再重新检测'},
   })
  }else{
   const info=await comfyObjectInfo(baseUrl)
   if(info.ok)objectInfo=info.data
   if(!info.ok){
    items.push({
     key:'nodes',title:'节点',status:'warn',ok:false,summary:info.error,detail:'',
     fix:{label:'重新检测',action:'recheck',hint:'ComfyUI 刚启动时可能还在加载节点，稍后再试'},
    })
   }else{
    const info2=workflowInfo()
    const classes=info2.classes.filter(name=>typeof name==='string'&&name)
    if(!classes.length){
     // 没有可核对的节点类时不能显示「0 个节点类齐全」并判 ok。
     items.push({
      key:'nodes',title:'节点',status:'warn',ok:false,
      summary:'未检测到节点类型：预设工作流没有可核对的节点类',detail:'',
      fix:{label:'重新检测',action:'recheck',hint:'确认数据目录已导入预置工作流（presets/workflows）后，重新检测节点'},
     })
    }else{
     const missing=classes.filter(name=>!(name in info.data))
     items.push({
      key:'nodes',title:'节点',status:missing.length?'error':'ok',ok:missing.length===0,
      summary:missing.length?`缺少 ${missing.length} 个节点类`:`预设工作流所需的 ${classes.length} 个节点类齐全`,
      detail:missing.slice(0,10).join('、'),
      fix:missing.length?{label:'查看资源管理',action:'open-admin',hint:'在 ComfyUI 中安装缺失的自定义节点后重新检测'}:null,
     })
    }
   }
  }

  let models=[]
  if(typeof modelList==='function'){
   try{models=modelList()}catch{models=[]}
  }
  const dirs=directories()
  const modelRootCount=dirs.model.base.length+dirs.model.lora.length
  const modelRootsComplete=dirs.model.base.length>0&&dirs.model.lora.length>0
  // "登记了模型"不等于"能出图"：连上 ComfyUI 后逐个系列核对底模、编码器和 VAE。
  let readiness=[]
  if(objectInfo&&models.length&&typeof familyReadiness==='function'){
   try{readiness=familyReadiness(objectInfo)}catch{readiness=[]}
  }
  const readyFamilies=readiness.filter(item=>item.ready).map(item=>item.label)
  const blocked=readiness.length>0&&!readyFamilies.length
  const modelOk=modelRootCount>0&&models.length>0&&!blocked
  items.push({
   key:'models',title:'模型',status:modelRootCount?(models.length&&!blocked?'ok':'warn'):'error',ok:modelOk,
   summary:modelRootCount
    ?(models.length?`已登记 ${models.length} 个模型${blocked?'，但还没有一个系列能出图':readyFamilies.length?`，可以出图：${readyFamilies.join('、')}`:''}`:modelRootsComplete?'模型目录已配置，尚未扫描到模型':'模型目录还未配全（底模与 LoRA 各需至少一个目录）')
    :'还没有配置模型目录',
   detail:blocked?readiness.map(item=>`${item.label}：${item.reason}`).join('；')
    :modelRootCount?`底模 ${dirs.model.base.length} 个目录 · LoRA ${dirs.model.lora.length} 个目录`:'',
   fix:modelRootCount?(models.length?(blocked?{label:'重新扫描模型',action:'scan-models',hint:'补齐缺少的文件后重新扫描'}:null):modelRootsComplete
    ?{label:'重新扫描模型',action:'scan-models',hint:'扫描完成后模型卡片才会出现'}
    :{label:'补齐模型目录',action:'add-model-dir',hint:'在下方「资源目录」里把底模与 LoRA 目录都添加上'}):
    {label:'添加模型目录',action:'add-model-dir',hint:'在下方「资源目录」里添加底模与 LoRA 文件夹'},
  })

  const missingDirs=[...dirs.model.base,...dirs.model.lora,...dirs.gallery].filter(item=>item.ok===false)
  const info2=workflowInfo()
  const dirsOk=dirs.dataDir.ok&&missingDirs.length===0&&info2.count>0
  items.push({
   key:'dirs',title:'目录',status:dirsOk?'ok':(missingDirs.length?'error':'warn'),ok:dirsOk,
   summary:dirsOk
    ?`数据目录可用 · ${dirs.model.base.length+dirs.model.lora.length} 个模型目录 · ${dirs.gallery.length} 个作品目录 · ${info2.count} 个预设工作流`
    :`数据目录${dirs.dataDir.ok?'可用':'不可写'}${missingDirs.length?` · ${missingDirs.length} 个目录失效`:''}${info2.count?'':' · 预设工作流缺失'}`,
   detail:missingDirs.map(item=>item.label).slice(0,8).join('、'),
   fix:dirsOk?null:{label:'检查资源目录',action:'open-dirs',hint:'补齐失效目录，或在下方重新添加'},
  })

  const dismissed=readDismiss()
  return {
   ok:items.every(item=>item.ok===true),
   checkedAt:new Date().toISOString(),
   dataDir:dirs.dataDir,
   dismissed:dismissed.dismissed,
   items,
  }
 }

 return {root:dataRoot,dataDir:dataDirInfo,directories,add,remove,check,dismiss,isDismissed:()=>readDismiss().dismissed}
}
