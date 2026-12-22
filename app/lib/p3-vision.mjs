import fs from 'node:fs'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'

export const VISION_DIMENSIONS=Object.freeze([
 'texture','lighting','color','composition','face','style','clothing','fidelity'
])
const DIMENSIONS=new Set(VISION_DIMENSIONS)
const MODES=new Set(['daily','experiment'])
const STATUSES=new Set(['evaluated','unavailable','skipped'])
const SOURCES=new Set(['local','cloud','none'])
// A trusted authorizer may grant cloud use only briefly for one exact image.
// Each evaluation must ask again; a grant is never stored or reused.
export const MAX_CLOUD_GRANT_MS=15*60*1000

function own(object,key){return Object.prototype.hasOwnProperty.call(object,key)}
function projectName(value='studio'){
 if(typeof value!=='string'||!value.trim()||value.length>96||/[\x00-\x1f]/.test(value))throw Error('项目标识无效')
 return value.trim().normalize('NFC')
}
function imageKey(value){
 if(typeof value!=='string'||!value.trim()||value.length>512||/[\x00-\x1f\x7f]/.test(value))throw Error('作品编号无效')
 return value.trim()
}
function empty(status,source){return {status,source,scores:{},observations:[]}}
function scoreShape(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return null
 const keys=Object.keys(value)
 if(keys.length!==VISION_DIMENSIONS.length||keys.some(key=>!DIMENSIONS.has(key)))return null
 const scores={}
 for(const key of VISION_DIMENSIONS){
  if(!own(value,key)||typeof value[key]!=='number'||!Number.isFinite(value[key])||value[key]<0||value[key]>1)return null
  scores[key]=value[key]===0?0:value[key]
 }
 return scores
}
function providerResult(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return null
 const scores=scoreShape(value.scores)
 if(!scores||!Array.isArray(value.observations)||value.observations.some(item=>typeof item!=='string'))return null
 return {scores,observations:[...value.observations]}
}
function cloudGrant(value,context,now){
 try{
  if(!value||typeof value!=='object'||Array.isArray(value)||value.allowed!==true)return 0
  if(value.imageId!==context.imageId||value.project!==context.project)return 0
  const expiresAt=value.expiresAt
  if(typeof expiresAt!=='number'||!Number.isFinite(expiresAt))return 0
  const remaining=expiresAt-now
  return remaining>0&&remaining<=MAX_CLOUD_GRANT_MS?expiresAt:0
 }catch{return 0}
}

export function createVision({root,local=null,cloud=null,authorizeCloud=null}={}){
 if(typeof root!=='string'||!root.trim()||root.includes('\0'))throw TypeError('root 必须是视觉评价数据目录')
 if(local!==null&&typeof local!=='function')throw TypeError('local 必须是异步评价函数或 null')
 if(cloud!==null&&typeof cloud!=='function')throw TypeError('cloud 必须是异步评价函数或 null')
 if(authorizeCloud!==null&&typeof authorizeCloud!=='function')throw TypeError('authorizeCloud 必须是可信授权函数或 null')
 const directory=path.resolve(root)
 fs.mkdirSync(directory,{recursive:true})
 const file=path.join(directory,'p3-vision.sqlite')
 const schema=`
 CREATE TABLE IF NOT EXISTS assessments(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  image_id TEXT NOT NULL,
  project TEXT NOT NULL,
  at INTEGER NOT NULL,
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  scores TEXT NOT NULL,
  observations TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS assessments_image ON assessments(project,image_id,id);
 PRAGMA user_version=1;`
 function run(fn,write=false){
  const db=new DatabaseSync(file)
  try{
   db.exec('PRAGMA busy_timeout=3000')
   if(write)db.exec('BEGIN IMMEDIATE')
   const result=fn(db)
   if(write)db.exec('COMMIT')
   return result
  }catch(error){
   if(write)try{db.exec('ROLLBACK')}catch{}
   throw error
  }finally{db.close()}
 }
 run(db=>{
  if(db.prepare('PRAGMA user_version').get().user_version>1)throw Error('视觉评价库版本较新，请更新 Studio')
  db.exec(schema)
 },true)
 function rows(imageId,project){
  return {project:projectName(project),imageId:imageKey(imageId)}
 }
 function persist(key,assessment){
  run(db=>{
   db.prepare('INSERT INTO assessments(image_id,project,at,status,source,scores,observations) VALUES(?,?,?,?,?,?,?)')
    .run(key.imageId,key.project,Date.now(),assessment.status,assessment.source,
     JSON.stringify(assessment.scores),JSON.stringify(assessment.observations))
  },true)
  return assessment
 }
 function latest(input){
  if(!input||typeof input!=='object'||Array.isArray(input))throw Error('请提供作品编号与项目')
  const key=rows(input.imageId,input.project)
  const row=run(db=>db.prepare('SELECT status,source,scores,observations FROM assessments WHERE image_id=? AND project=? ORDER BY id DESC LIMIT 1').get(key.imageId,key.project))
  if(!row||!STATUSES.has(row.status)||!SOURCES.has(row.source))return null
  let scores,observations
  try{
   scores=JSON.parse(row.scores)
   observations=JSON.parse(row.observations)
  }catch{return null}
  if(!Array.isArray(observations)||observations.some(item=>typeof item!=='string'))return null
  if(row.status==='evaluated'){
   if(!['local','cloud'].includes(row.source))return null
   scores=scoreShape(scores)
   if(!scores)return null
  }else{
   if(row.source!=='none'||!scores||typeof scores!=='object'||Array.isArray(scores)||Object.keys(scores).length)return null
   scores={}
  }
  return {status:row.status,source:row.source,scores,observations:[...observations]}
 }
 async function evaluate(input){
  if(!input||typeof input!=='object'||Array.isArray(input))throw TypeError('evaluate 需要评价参数')
  const key=rows(input.imageId,input.project)
  const mode=input.mode===undefined?'daily':input.mode
  if(!MODES.has(mode))throw Error('视觉评价模式无效')
  if(input.requested!==undefined&&typeof input.requested!=='boolean')throw Error('requested 必须是布尔值')
  const requested=input.requested===true
  if(mode==='daily'&&!requested)return persist(key,empty('skipped','none'))
  if(input.loadImage!==undefined&&typeof input.loadImage!=='function')throw Error('loadImage 必须是延迟读取函数')
  const loadImage=input.loadImage
  if(!local&&!cloud)return persist(key,empty('unavailable','none'))
  if(typeof loadImage!=='function')return persist(key,empty('unavailable','none'))
  let image
  let loaded=false
  async function readOnce(){
   if(loaded)return image
   loaded=true
   let value
   try{value=await loadImage()}
   catch{return null}
   if(!value||typeof value!=='object'||Array.isArray(value)||!Buffer.isBuffer(value.bytes)
    ||typeof value.mime!=='string'||!/^image\/[a-z0-9.+-]+$/i.test(value.mime))return null
   image={bytes:value.bytes,mime:value.mime,imageId:key.imageId,project:key.project}
   return image
  }
  async function runProvider(provider){
   try{
    const result=await provider({bytes:image.bytes,mime:image.mime,imageId:key.imageId,project:key.project})
    return providerResult(result)
   }catch{return null}
  }
  if(local){
   const bytes=await readOnce()
   if(bytes){
    const result=await runProvider(local)
    if(result)return persist(key,{status:'evaluated',source:'local',scores:result.scores,observations:result.observations})
   }
  }
  if(cloud&&authorizeCloud){
   // Ask the trusted host before touching the image. A missing, wrong-scope or
   // expired grant must not cause a read, let alone a cloud call.
   let grant
   try{grant=await authorizeCloud({imageId:key.imageId,project:key.project,mode,action:'vision-cloud'})}
   catch{grant=null}
   const expiresAt=cloudGrant(grant,key,Date.now())
   if(expiresAt&&Date.now()<expiresAt){
    const bytes=await readOnce()
    // Reading may yield while the short-lived grant expires. Check again
    // immediately before handing the image to the cloud provider.
    if(bytes&&Date.now()<expiresAt){
     const result=await runProvider(cloud)
     if(result)return persist(key,{status:'evaluated',source:'cloud',scores:result.scores,observations:result.observations})
    }
   }
  }
  return persist(key,empty('unavailable','none'))
 }
 return {evaluate,latest}
}
