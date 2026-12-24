import {createHash} from 'node:crypto'
import path from 'node:path'
import {localService, ensureDataDir} from './service.js'
import {listLoras} from './loras.js'
import fs from 'node:fs'
import {studio} from './studio.js'
export const name='dsh-studio'
export const base='/plugins/dsh-studio/'
const pages={'index.html':'text/html'}
const extensions=['admin','lab','house','taste','material','create','settings'].map(key=>'v2-'+key)
pages['c2.html']='text/html'
for(const key of ['init','viewer','compact','upscale','manage','lucide','policy','api','controls','gallery','lab','shell','bridge'])pages['c2-'+key+'.js']='text/javascript'
for(const key of ['base','viewer','upscale','manage','controls','shell','theme','gallery','lab','bridge'])pages['c2-'+key+'.css']='text/css'
pages['auto-intent.js']='text/javascript'
import {maskLimit} from './lib/mask-registry.mjs'
export const routes=['local-mask','reveal-image','upscale','upscale-image','c2-profiles','c2-enhance',...extensions,...Object.keys(pages),'evidence','plan','review','reconcile','cards','mix','browse','sheet','polish','catalog','loras','state','search','preview','generate','select','image','author-image','gallery','gallery-image','gallery-scan','gallery-verdict','gallery-project','health','service','references','reference','models','vision','research','discover','iterate','daily']
const GALLERY_ID=/^[0-9a-f]{64}$/
const GALLERY_MIME=new Set(['image/png','image/jpeg','image/webp'])
const CONTROL=/[\u0000-\u001f\u007f-\u009f]/
function galleryQuery(q){
 const section=q.get('section')??'daily'
 if(!['daily','experiment'].includes(section))return {error:'作品库分区无效'}
 const search=q.get('q')??''
 if(search.length>160||CONTROL.test(search))return {error:'搜索词无效'}
 const rawOffset=q.get('offset'),rawLimit=q.get('limit')
 const offset=rawOffset===null||rawOffset===''?0:/^\d+$/.test(rawOffset)?Number(rawOffset):NaN
 const limit=rawLimit===null||rawLimit===''?24:/^\d+$/.test(rawLimit)?Number(rawLimit):NaN
 if(!Number.isSafeInteger(offset)||offset<0)return {error:'分页参数无效'}
 if(!Number.isSafeInteger(limit)||limit<1)return {error:'分页参数无效'}
 return {query:{section,q:search,offset,limit:Math.min(limit,60)}}
}
function safeGalleryError(value){
 if(typeof value!=='string')return '作品库扫描失败'
 const text=value.trim().normalize('NFC')
 if(!text||text.length>240||CONTROL.test(text)||/[\\/]/.test(text)
  ||/^[a-z]:/i.test(text)||/[a-z][a-z0-9+.-]*:\/\//i.test(text))return '作品库扫描失败'
 return text
}
// 参考图与素材上传/局部改图共用同一个工作室数据根目录（默认 app/local-data，
// 可用 ARTSENSE_DATA_DIR 覆盖），避免读写分裂。
function studioDataRoot(s){
 const explicit=typeof s?.root==='string'&&s.root.trim()?path.resolve(s.root):''
 return explicit||ensureDataDir()
}
export function handler(s,allowed,service=localService){
 const folder=path.join(studioDataRoot(s),'references')
 const manifest=path.join(folder,'index.json')
 let referenceCache=null
 function referenceData(){
  if(referenceCache)return referenceCache
  const refs=fs.existsSync(manifest)?JSON.parse(fs.readFileSync(manifest,'utf8')):[]
  referenceCache={refs,ids:new Set(refs.map(t=>t.id))}
  return referenceCache
 }
 return async(req,res)=>{
  function reply(code,obj,type='application/json'){
   res.writeHead(code,{'content-type':type.startsWith('text/')?type+'; charset=utf-8':type,'cache-control':'no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'"})
   res.end(type==='application/json'?JSON.stringify(obj):obj)
  }
  try{
   if(!allowed(req)||req.headers['sec-fetch-site']==='cross-site')return reply(403,{error:'仅限本机'})
   const url=new URL(req.url,'http://localhost'),q=url.searchParams
   let r
   if(url.pathname==='/api/discover')r='discover'
   else if(url.pathname==='/api/iterate')r='iterate'
   else if(url.pathname.startsWith(base)&&routes.includes(url.pathname.slice(base.length)))r=url.pathname.slice(base.length)
   else return reply(404,{error:'未知页面'})
   if(req.method==='GET'){
    if(Object.hasOwn(pages,r))return reply(200,fs.readFileSync(new URL('./ui/'+(r==='index.html'?'c2.html':r),import.meta.url)),pages[r])
    if(r==='references')return reply(200,referenceData().refs)
    if(r==='reference'){
     const {ids}=referenceData()
     const id=q.get('id')
     if(!ids.has(id)||!/^[a-f0-9]{64}\.(png|webp|jpg)$/.test(id))return reply(404,{error:'无此参考图'})
     const file=path.join(folder,id)
     if(!fs.lstatSync(file).isFile())throw Error('无效参考图')
     return reply(200,fs.readFileSync(file),'image/'+id.split('.')[1].replace('jpg','jpeg'))
    }
    if(r==='loras')return reply(200,await listLoras())
    if(r==='models'){
     if(typeof s.models!=='function')return reply(200,{models:[]})
     return reply(200,{models:s.models()})
    }
    if(r==='c2-profiles'){
     await s.refreshLoaderFiles?.()
     return reply(200,{profiles:s.c2Profiles()})
    }
    if(r==='catalog')return reply(200,{memory:!!s.prepare,projects:s.projects?.(),entries:s.entries(),sources:s.sources,presets:s.presets(),cards:true,cardEdit:true,references:true})
    if(r==='cards')return reply(200,q.has('id')?s.loadCard(q.get('id')):s.listCards())
    if(r==='browse')return reply(200,s.browse(q))
    if(r==='sheet')return reply(200,s.sheet(q.get('id')),'image/png')
    if(r==='health'){
     let dailyReview={mode:'unavailable',ready:false}
     if(typeof s.dailyInspection==='function'){
      try{
       const state=s.dailyInspection()
       dailyReview={
        mode:typeof state?.mode==='string'?state.mode:'unavailable',
        ready:state?.ready===true
       }
      }catch{}
     }
     return reply(200,{...await service.status(),independent:typeof s.start==='function',dailyReview})
    }
    if(r==='state')return reply(200,s.state())
    if(r==='search')return reply(200,s.search(q.get('type'),q.get('q')||''))
    if(r==='evidence'){
     const item=s.historicalImage(q.get('id'),q.get('project'))
     const mime={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp'}[path.extname(item.path).toLowerCase()]
     if(!mime||!fs.lstatSync(item.path).isFile())throw Error('原图不可用')
     const bytes=fs.readFileSync(item.path)
     if(createHash('sha256').update(bytes).digest('hex')!==item.hash)throw Error('原图有变化，待核对')
     return reply(200,bytes,mime)
    }
    if(r==='image'){
     const a=s.image(q.get('id'));return reply(200,fs.readFileSync(a.path),a.mime)
    }
    if(r==='author-image'){
     const key=q.get('key')
     if(typeof key!=='string'||!/^[0-9a-f]{64}$/.test(key))return reply(404,{error:'无此作者展示图'})
     let image=null
     try{
      image=typeof s.authorImage==='function'?s.authorImage(key):null
     }catch{}
     if(!image||image.mime!=='image/jpeg'||!Buffer.isBuffer(image.bytes)||!image.bytes.length)return reply(404,{error:'无此作者展示图'})
     return reply(200,image.bytes,'image/jpeg')
    }
    if(r==='gallery'){
     if(!s.gallery||typeof s.gallery.list!=='function')return reply(200,{items:[],total:0,daily:0,experiment:0,scanning:false,error:'作品库暂不可用'})
     const parsed=galleryQuery(q)
     if(parsed.error)return reply(400,{error:parsed.error})
     let result
     try{result=s.gallery.list(parsed.query)}catch{return reply(503,{error:'作品库暂不可用'})}
     return reply(200,result)
    }
    if(r==='upscale-image'){
     const id=q.get('id')
     if(!id||!/^[a-zA-Z0-9_-]{1,160}$/.test(id))return reply(404,{error:'无此版本'})
     const image=await s.upscaleImage(id)
     if(!image?.path||!GALLERY_MIME.has(image.mime))return reply(404,{error:'无此版本'})
     return reply(200,fs.readFileSync(image.path),image.mime)
    }
    if(r==='gallery-image'){
     const id=q.get('id')
     if(typeof id!=='string'||!GALLERY_ID.test(id))return reply(404,{error:'无此作品'})
     let image=null
     try{image=typeof s.gallery?.image==='function'?s.gallery.image(id):null}catch{}
     if(!image||!Buffer.isBuffer(image.bytes)||!image.bytes.length||!GALLERY_MIME.has(image.mime))return reply(404,{error:'无此作品'})
     return reply(200,image.bytes,image.mime)
    }
   }
   if(r==='local-mask'){
    if(req.method!=='POST'||req.headers['x-studio']!=='1'||req.headers['content-type']!=='image/png')return reply(405,{error:'仅支持 PNG 遮罩'})
    const parts=[]
    let size=0
    for await(const part of req){
     size+=part.length
     if(size>maskLimit)return reply(413,{error:'遮罩不能超过 8 MiB'})
     parts.push(part)
    }
    return reply(200,await s.registerMask(Buffer.concat(parts)))
   }
   if(req.method!=='POST'||req.headers['x-studio']!=='1'||!req.headers['content-type']?.startsWith('application/json'))return reply(405,{error:'请求不受支持'})
   let bytes=0,parts=[]
   for await(const c of req){bytes+=c.length;if(bytes>96000)throw Error('内容太长');parts.push(c)}
   const data=JSON.parse(Buffer.concat(parts).toString())
   // 规划与提交前先同步 ComfyUI 实际能加载的编码器与 VAE，用户无需再登记这两类目录。
   const synced=action=>s.withLoaderFiles?s.withLoaderFiles(action):action()
   if(r==='reveal-image')return reply(200,await s.revealImage(data))
   if(r==='upscale')return reply(200,await s.upscale(data))
   if(r==='c2-enhance')return reply(200,await s.c2Enhance(data))
   if(extensions.includes(r))return reply(200,await s.studioFeature(r.slice(3),data))
   if(r==='service'){
    if(data?.action!=='start'||Object.keys(data).length!==1)throw Error('仅支持本机启动')
    return reply(202,await service.start())
   }
   if(r==='models'){
    if(data?.action!=='scan'||Object.keys(data).length!==1)throw Error('模型目录仅支持 {action:"scan"}')
    if(typeof s.scanModels!=='function')throw Error('模型服务未启用')
    return reply(200,await s.scanModels())
   }
    if(r==='gallery-verdict'){
     if(!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).length!==2
      ||!Object.hasOwn(data,'id')||!Object.hasOwn(data,'verdict'))throw Error('作品库评价参数无效')
     if(typeof data.id!=='string'||!GALLERY_ID.test(data.id))throw Error('作品编号无效')
     if(!['adopted','kept','rejected','pending'].includes(data.verdict))throw Error('作品评价无效')
     if(!s.gallery||typeof s.gallery.setVerdict!=='function')return reply(503,{error:'作品库暂不可用'})
     try{s.gallery.setVerdict(data.id,data.verdict)}
     catch(e){
      if(e?.message==='作品库已关闭'||e?.message==='作品库暂不可用')return reply(503,{error:e.message})
      const message=['作品编号无效','作品评价无效','作品未登记','作品库未建立'].includes(e?.message)?e.message:'作品评价保存失败'
      return reply(400,{error:message})
     }
     return reply(200,{ok:true})
    }
    if(r==='gallery-project'){
     if(!data||typeof data!=='object'||Array.isArray(data))throw Error('项目参数无效')
     if(!s.gallery||typeof s.gallery.manageProject!=='function')return reply(503,{error:'作品库暂不可用'})
     return reply(200,s.gallery.manageProject(data))
    }
   if(r==='gallery-scan'){
    if(!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).length)throw Error('作品库刷新不接受参数')
    if(!s.gallery||typeof s.gallery.scan!=='function')return reply(503,{error:'作品库暂不可用'})
    let result
    try{result=await s.gallery.scan()}catch{return reply(503,{error:'作品库扫描失败'})}
    const ok=result?.ok!==false
    return reply(200,{ok,scanning:result?.scanning===true,error:ok?null:safeGalleryError(result?.error)})
   }
   if(r==='cards')return data.action?reply(200,s.editCard(data)):reply(201,s.saveCard(data))
   if(r==='mix')return reply(200,s.mix(data))
   if(r==='polish')return reply(200,await s.polish(data))
   if(r==='plan'){
    if(data&&typeof data==='object'&&!Array.isArray(data)){
     if(Object.hasOwn(data,'autoMask')&&data.autoMask!==true&&data.autoMask!==false)throw Error('autoMask 必须是布尔值')
     const revision=data.revision&&typeof data.revision==='object'&&!Array.isArray(data.revision)?data.revision:{}
     const manualMask=(data.mask!==undefined&&data.mask!==null&&data.mask!=='')
      ||(revision.mask!==undefined&&revision.mask!==null&&revision.mask!=='')
     if(data.autoMask===true&&!manualMask){
      if(typeof s.prepareAuto!=='function')throw Error('自动选区服务未启用，请改用手动遮罩。')
      // 自动选区会调用视觉 AI，只同步列表，不整条重试，免得重复计费。
      await s.refreshLoaderFiles?.()
      return reply(200,await s.prepareAuto(data))
     }
    }
    return reply(200,await synced(()=>s.prepare(data)))
   }
   if(r==='review')return reply(200,s.review(data))
   if(r==='reconcile')return reply(200,await s.reconcile(data))
   if(r==='vision'){
    if(typeof s.vision!=='function')throw Error('视觉服务未启用')
    if(!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).some(key=>!['project','imageId','action'].includes(key)))throw Error('视觉接口只接受 project、imageId、action')
    if(!['read','evaluate'].includes(data.action))throw Error('视觉接口只支持 read 或 evaluate')
    return reply(200,await s.vision(data))
   }
   if(r==='research'){
    if(typeof s.research!=='function')throw Error('研究实验室未启用')
    if(!data||typeof data!=='object'||Array.isArray(data))throw Error('研究请求内容无效')
    return reply(200,await s.research(data))
   }
   if(r==='discover'){
    if(typeof s.discover!=='function')throw Error('发现服务未启用')
    return reply(200,await s.discover(data))
   }
   if(r==='iterate'){
    if(typeof s.iterate!=='function')throw Error('自动迭代服务未启用')
    return reply(200,await s.iterate(data))
   }
   if(!data||typeof data!=='object'||Array.isArray(data))throw Error('请求内容无效')
   if(r==='daily'){
    if(typeof s.daily!=='function')throw Error('日常自动优化未启用')
    return reply(200,await s.daily(data))
   }
   if(data.loras!==undefined&&data.modelSelection!==undefined)throw Error('手动 LoRA 修改不能与模型档案锁定同时提交')
   const names=!data.planId&&data.loras?.length?await listLoras():undefined
   if(r==='preview'){
    const p=await synced(()=>s.preflight(data,names)),{args,recipe,loras,decision}=p
    // With models disabled and no selection there is no P2 preview protocol.
    // Keep the exact P1 four-field response in that case.
    if(!p.modelProtocol)return reply(200,{args,recipe,loras,decision,...(decision?.category?{category:decision.category}:{})})
    const {modelSelection,modelApplied,modelReasons,modelChanges}=p
    return reply(200,{args,recipe,loras,decision,modelSelection,modelApplied,modelReasons,modelChanges,...(decision?.category?{category:decision.category}:{})})
   }
   if(r==='generate')return reply(202,await synced(()=>s.start(data,names)))
   if(r==='select')return reply(200,s.select(data))
   return reply(404,{error:'未知操作'})
  }catch(e){reply(400,{error:e.message})}
 }
}
export function apply(ctx,config={}){
 ctx.inject(['webServer'],inner=>{
  const web=inner.get?.('webServer')??inner.webServer
  const app=studio(config)
  // 与 local.js 保持同一契约：handler 通过 app.root 定位参考图目录。
  app.root=typeof config?.root==='string'&&config.root.trim()?path.resolve(config.root):ensureDataDir()
  const serve=handler(app,req=>{
   const conn=ctx.get?.('connection')
   return typeof conn?.requestRejection==='function'&&!conn.requestRejection(req)
  })
  for(const r of routes)inner.effect(()=>web.register({kind:'exact',path:base+r,handler:serve}))
 })
}

