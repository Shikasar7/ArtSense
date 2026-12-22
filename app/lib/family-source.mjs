import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {resolveSource,inspectImageBytes,MAX_IMAGE_BYTES} from './c2-up-image.mjs'
import {readRegisteredMask} from './mask-registry.mjs'

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

function isWithin(base,target){
 const left=path.resolve(base)
 const right=path.resolve(target)
 const relative=path.relative(left,right)
 return relative===''||(!relative.startsWith('..')&&!path.isAbsolute(relative))
}

function readTrustedImageFile(root,filePath){
 if(typeof root!=='string'||!root||typeof filePath!=='string'||!filePath
  ||CONTROL.test(filePath)||!path.isAbsolute(filePath))throw Error('原图路径无效')
 if(!isWithin(root,filePath))throw Error('原图不在 Studio 数据目录内')
 const stat=fs.lstatSync(filePath)
 if(stat.isSymbolicLink()||!stat.isFile())throw Error('原图不是受信文件')
 if(stat.size<1||stat.size>MAX_IMAGE_BYTES)throw Error('原图大小无效')
 const realRoot=fs.realpathSync(root)
 const realFile=fs.realpathSync(filePath)
 if(!isWithin(realRoot,realFile))throw Error('原图路径越界')
 return fs.readFileSync(realFile)
}

export function normalizeEditSource(source){
 if(!source||typeof source!=='object'||Array.isArray(source)||
    Object.keys(source).some(k=>k!=='id'&&k!=='source')||typeof source.id!=='string')throw Error('编辑需要已登记的原图编号')
 const {id,source:kind}=source
 const ok=kind==='studio'?/^[a-zA-Z0-9_-]{1,160}$/.test(id)
  :kind==='gallery'?/^[0-9a-f]{64}$/.test(id)
  :kind==='reference'&&/^[0-9a-f]{64}\.(?:png|jpg|webp)$/.test(id)
 if(!ok)throw Error('无效的编辑原图来源或编号')
 return {source:kind,id}
}
export function readFamilyReference(root,id){
 normalizeEditSource({source:'reference',id})
 const mask=readRegisteredMask(root,id)
 if(mask)return inspectImageBytes(mask)
 const dir=path.resolve(root,'references')
 if(fs.lstatSync(dir).isSymbolicLink())throw Error('参考图目录无效')
 const read=(name,limit)=>{
  const file=path.join(dir,name)
  const stat=fs.lstatSync(file)
  if(!stat.isFile()||stat.size<1||stat.size>limit)throw Error('参考图文件不可用')
  return fs.readFileSync(file)
 }
 const list=JSON.parse(read('index.json',32*1024*1024).toString('utf8').replace(/^\uFEFF/,''))
 if(!Array.isArray(list)||!list.some(item=>item?.id===id))throw Error('未登记的参考图')
 return inspectImageBytes(read(id,MAX_IMAGE_BYTES))
}

export function readFamilySourceSync({root,studio,source}={}){
 const normalized=normalizeEditSource(source)
 let image
 if(normalized.source==='reference'){
  image=readFamilyReference(root,normalized.id)
 }else{
  const adapter=normalized.source==='studio'?studio:studio?.gallery
  if(!adapter||typeof adapter.image!=='function')throw Error(normalized.source==='studio'
   ?'Studio 图片接口不可用':'图库图片接口不可用')
  let value
  try{value=adapter.image(normalized.id)}
  catch{throw Error('原图已失效或未登记，请从作品库或参考素材重新选择')}
  if(value&&typeof value.then==='function')throw Error('像素检查需要同步读取已登记图片')
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('没有这张已登记图片')
  const claimedMime=typeof value.mime==='string'?value.mime:''
  let bytes
  if(Buffer.isBuffer(value.bytes)||value.bytes instanceof Uint8Array)bytes=Buffer.from(value.bytes)
  else if(typeof value.path==='string')bytes=readTrustedImageFile(root,value.path)
  else throw Error('图片接口返回格式无效')
  image=inspectImageBytes(bytes,claimedMime)
 }
 const digest=createHash('sha256').update(image.bytes).digest('hex')
 if(normalized.source==='gallery'&&digest!==normalized.id)throw Error('图库原图内容已变化，请重新选择')
 return {...image,source:normalized.source,id:normalized.id,digest}
}
export async function uploadFamilySource({client,source,studio,root}){
 const {id,source:kind}=normalizeEditSource(source)
 let image
 try{image=kind==='reference'?readFamilyReference(root,id):await resolveSource({root,studio,kind,rawId:id})}
 catch{throw Error('原图已失效或未登记，请从作品库或参考素材重新选择')}
 const digest=createHash('sha256').update(image.bytes).digest('hex')
 if(kind==='gallery'&&digest!==id)throw Error('图库原图内容已变化，请重新选择')
 const ext={'image/png':'png','image/jpeg':'jpg','image/webp':'webp'}[image.mime]
 if(!ext)throw Error('编辑暂不支持该图像格式')
 const name='studio-edit-'+digest+'.'+ext
 const form=new FormData()
 form.append('image',new Blob([image.bytes],{type:image.mime}),name)
 form.append('type','input')
 form.append('overwrite','false')
 const result=await client.uploadImage(form)
 const actual=typeof result==='string'?result:result?.name
 if(!actual||result?.subfolder||!(actual===name||actual.startsWith('studio-edit-'+digest+' (')&&/ \(\d+\)\.(png|jpg|webp)$/.test(actual)&&!/[\\/\0]/.test(actual)))throw Error('本机 ComfyUI 未返回有效的原图编号')
 return actual
}

export async function uploadFamilyMask({client,bytes,digest}){
 if(!Buffer.isBuffer(bytes)||!bytes.length||typeof digest!=='string'||!/^[a-f0-9]{64}$/.test(digest)){
  throw Error('遮罩内容无效')
 }
 if(createHash('sha256').update(bytes).digest('hex')!==digest)throw Error('遮罩摘要不一致')
 if(!client||typeof client.uploadImage!=='function')throw Error('ComfyUI 上传接口不可用')
 const name='studio-mask-'+digest+'.png'
 const form=new FormData()
 form.append('image',new Blob([bytes],{type:'image/png'}),name)
 form.append('type','input')
 form.append('overwrite','false')
 let result
 try{result=await client.uploadImage(form)}
 catch{throw Error('遮罩上传失败，未提交生成')}
 const actual=typeof result==='string'?result:result?.name
 if(!actual||result?.subfolder
  ||!(actual===name||actual.startsWith('studio-mask-'+digest+' (')
   &&/ \(\d+\)\.png$/.test(actual)&&!/[\\/\0]/.test(actual))){
  throw Error('本机 ComfyUI 未返回有效的遮罩编号')
 }
 return actual
}

// Qwen edit samples from the encoder's reference latent, not the empty
// latent used by text-to-image. Keep the full reference and align its grid.
export function sizeQwenEdit(graph,vars,width,height){
 const encoder=Object.values(graph).find(n=>n.class_type==='TextEncodeQwenImage21')
 if(!encoder||!Number.isInteger(width)||!Number.isInteger(height))return
 const image=encoder.inputs['images.image_1']
 if(!Array.isArray(image))throw Error('Qwen 编辑缺少原图连接')
 const id=String(1+Math.max(0,...Object.keys(graph).map(Number).filter(Number.isSafeInteger)))
 const w=Math.ceil(width/32)*32,h=Math.ceil(height/32)*32
 graph[id]={class_type:'ResizeAndPadImage',inputs:{image,target_width:w,target_height:h,padding_color:'white',interpolation:'lanczos'}}
 encoder.inputs['images.image_1']=[id,0]
 encoder.inputs.resolution=0
 vars.resolution=0
 if(w!==width||h!==height){
  const save=Object.values(graph).find(n=>n.class_type==='SaveImage')
  const out=String(Number(id)+1)
  graph[out]={class_type:'ImageScale',inputs:{image:save.inputs.images,width,height,upscale_method:'lanczos',crop:'center'}}
  save.inputs.images=[out,0]
 }
}
