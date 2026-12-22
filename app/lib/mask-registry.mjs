import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'

export const maskLimit=8*1024*1024
const nameFor=bytes=>createHash('sha256').update(bytes).digest('hex')+'.png'
function directory(root,create){
 const dir=path.join(root,'local-masks')
 if(create)fs.mkdirSync(dir,{recursive:true})
 const stat=fs.lstatSync(dir,{throwIfNoEntry:false})
 if(!stat)return null
 if(stat.isSymbolicLink()||!stat.isDirectory())throw Error('遮罩目录无效')
 return dir
}
export function readRegisteredMask(root,id){
 if(typeof id!=='string'||!/^[a-f0-9]{64}\.png$/.test(id))return null
 const dir=directory(root,false)
 if(!dir)return null
 const file=path.join(dir,id)
 const stat=fs.lstatSync(file,{throwIfNoEntry:false})
 if(!stat)return null
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size>maskLimit)throw Error('遮罩文件无效')
 const bytes=fs.readFileSync(file)
 if(nameFor(bytes)!==id)throw Error('遮罩内容已变更，请重新导入')
 return bytes
}
export async function registerMask(root,bytes,validate){
 if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>maskLimit)throw Error('请选择不超过 8 MiB 的 PNG 遮罩')
 validate??=(await import('./pixel-executor.mjs')).validateMaskPng
 const {width,height}=validate(bytes)
 const id=nameFor(bytes)
 const file=path.join(directory(root,true),id)
 try{fs.writeFileSync(file,bytes,{flag:'wx'})}
 catch(e){if(e.code!=='EEXIST'||!readRegisteredMask(root,id))throw e}
 return {source:'reference',id,width,height}
}
