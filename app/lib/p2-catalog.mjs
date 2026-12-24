import {DatabaseSync} from 'node:sqlite'

const SCHEMA_VERSION=1
const HASH=/^[0-9a-f]{64}$/
const FAMILY=/^[a-z][a-z0-9._-]{0,31}$/
const OBSERVED_FIELDS=['kind','name','family','available','paths','tags','triggerWords','source']
const ANNOTATION_FIELDS=new Set(['note','tags','rating'])
const VERSION_COLUMNS='id,sha256,kind,name,family,available,paths,tags,trigger_words,source,first_seen_at,updated_at'

const schema=`
CREATE TABLE IF NOT EXISTS catalog_versions(
 id TEXT PRIMARY KEY,
 sha256 TEXT NOT NULL UNIQUE CHECK(sha256=id),
 kind TEXT NOT NULL CHECK(kind IN ('base','lora')),
 name TEXT NOT NULL,
 family TEXT NOT NULL,
 available INTEGER NOT NULL CHECK(available IN (0,1)),
 paths TEXT NOT NULL CHECK(json_valid(paths) AND json_type(paths)='array'),
 tags TEXT NOT NULL CHECK(json_valid(tags) AND json_type(tags)='array'),
 trigger_words TEXT NOT NULL CHECK(json_valid(trigger_words) AND json_type(trigger_words)='array'),
 source TEXT NOT NULL CHECK(source IN ('metadata','manual','unknown')),
 first_seen_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS catalog_annotations(
 model_id TEXT PRIMARY KEY REFERENCES catalog_versions(id) ON DELETE RESTRICT,
 note TEXT NOT NULL,
 tags TEXT NOT NULL CHECK(json_valid(tags) AND json_type(tags)='array'),
 rating INTEGER CHECK(rating IS NULL OR (typeof(rating)='integer' AND rating BETWEEN 1 AND 5)),
 source TEXT NOT NULL DEFAULT 'manual' CHECK(source='manual'),
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS catalog_history(
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 model_id TEXT NOT NULL REFERENCES catalog_versions(id) ON DELETE RESTRICT,
 event TEXT NOT NULL CHECK(event IN ('added','updated','renamed','missing','unavailable','restored')),
 at INTEGER NOT NULL,
 from_name TEXT,
 to_name TEXT,
 changes TEXT CHECK(changes IS NULL OR json_valid(changes))
);
CREATE INDEX IF NOT EXISTS catalog_history_by_model ON catalog_history(model_id,seq);
`

function isRecord(value){
 return value!==null&&typeof value==='object'&&!Array.isArray(value)
}

function observedStrings(value,label){
 if(!Array.isArray(value))throw new TypeError(`${label} 必须是字符串数组`)
 const strings=[]
 for(let index=0;index<value.length;index++){
  const item=value[index]
  if(typeof item!=='string'||item.includes('\0'))throw new TypeError(`${label}[${index}] 必须是不含空字符的字符串`)
  strings.push(item)
 }
 return strings
}

function normalizeName(value){
 if(typeof value!=='string'||!value.trim()||value.length>1024||/[\x00-\x1f\x7f]/.test(value)||value!==value.trim()){
  throw new TypeError('name 必须是非空的 ComfyUI 相对文件名')
 }
 const name=value.normalize('NFC').replaceAll('\\','/')
 if(name.startsWith('/')||/^[a-z]:/i.test(name)||name.split('/').some(part=>!part||part==='.'||part==='..')){
  throw new TypeError('name 必须是规范的 ComfyUI 相对文件名')
 }
 return name
}

function normalizeModel(input,index){
 if(!isRecord(input))throw new TypeError(`models[${index}] 必须是对象`)
 const {id,sha256,kind,name,family,available,paths,tags,triggerWords,source}=input
 if(typeof id!=='string'||!HASH.test(id)||sha256!==id)throw new TypeError(`models[${index}].id 与 sha256 必须是相同的小写 SHA-256`)
 if(kind!=='base'&&kind!=='lora')throw new TypeError(`models[${index}].kind 必须为 base 或 lora`)
 const normalizedName=normalizeName(name)
 if(typeof family!=='string'||!FAMILY.test(family))throw new TypeError(`models[${index}].family 必须是小写架构标记`)
 if(typeof available!=='boolean')throw new TypeError(`models[${index}].available 必须是布尔值`)
 if(!['metadata','manual','unknown'].includes(source))throw new TypeError(`models[${index}].source 必须为 metadata、manual 或 unknown`)
 return {
  id,
  sha256,
  kind,
  name:normalizedName,
  family,
  available,
  paths:observedStrings(paths,`models[${index}].paths`),
  tags:observedStrings(tags,`models[${index}].tags`),
  triggerWords:observedStrings(triggerWords,`models[${index}].triggerWords`),
  source
 }
}

function sameObserved(left,right){
 return OBSERVED_FIELDS.every(field=>JSON.stringify(left[field])===JSON.stringify(right[field]))
}

function normalizeModels(models){
 if(!Array.isArray(models))throw new TypeError('sync(models) 需要模型数组')
 const unique=new Map()
 for(const [index,input] of models.entries()){
  const model=normalizeModel(input,index)
  const previous=unique.get(model.id)
  if(previous&&!sameObserved(previous,model))throw new Error(`同一次扫描中模型 ${model.id} 的内容冲突`)
  if(!previous)unique.set(model.id,model)
 }
 return unique
}

function normalizeNote(value){
 if(typeof value!=='string'||value.includes('\0'))throw new TypeError('手工备注必须是字符串')
 const note=value.trim()
 if(note.length>4000)throw new RangeError('手工备注最多 4000 字')
 return note
}

function normalizeManualTags(value){
 const raw=observedStrings(value,'手工标签')
 const tags=[]
 const seen=new Set()
 for(const item of raw){
  const tag=item.trim()
  if(!tag)continue
  if(tag.length>64)throw new RangeError('手工标签最多 64 字')
  if(!seen.has(tag)){
   seen.add(tag)
   tags.push(tag)
  }
 }
 if(tags.length>64)throw new RangeError('手工标签最多 64 个')
 return tags
}

function normalizeRating(value){
 if(value===null)return null
 if(!Number.isInteger(value)||value<1||value>5)throw new RangeError('评分必须是 1 到 5 的整数，或 null')
 return value
}

function initialize(db){
 db.exec('PRAGMA busy_timeout=5000')
 db.exec('PRAGMA foreign_keys=ON')
 const version=db.prepare('PRAGMA user_version').get().user_version
 if(version>SCHEMA_VERSION)throw new Error('模型档案库版本较新，请更新 Studio')
 if(version===SCHEMA_VERSION)return
 if(version!==0)throw new Error('模型档案库版本不受支持')
 transaction(db,()=>{
  db.exec(schema)
  db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`)
 })
}

function transaction(db,fn,isolation='IMMEDIATE'){
 db.exec(`BEGIN ${isolation}`)
 try{
  const value=fn()
  db.exec('COMMIT')
  return value
 }catch(error){
  try{db.exec('ROLLBACK')}catch{}
  throw error
 }
}

function modelFromRow(row){
 return {
  id:row.id,
  sha256:row.sha256,
  kind:row.kind,
  name:row.name,
  family:row.family,
  available:row.available===1,
  paths:JSON.parse(row.paths),
  tags:JSON.parse(row.tags),
  triggerWords:JSON.parse(row.trigger_words),
  source:row.source,
  firstSeenAt:row.first_seen_at,
  updatedAt:row.updated_at
 }
}

function annotationFromRow(row){
 if(!row)return {note:'',tags:[],rating:null,source:null,createdAt:null,updatedAt:null}
 return {
  note:row.note,
  tags:JSON.parse(row.tags),
  rating:row.rating??null,
  source:'manual',
  createdAt:row.created_at,
  updatedAt:row.updated_at
 }
}

function historyFromRow(row){
 return {
  seq:row.seq,
  type:row.event,
  at:row.at,
  fromName:row.from_name,
  toName:row.to_name,
  changes:row.changes===null?null:JSON.parse(row.changes)
 }
}

function readModels(db,id){
 const versions=id===undefined
  ?db.prepare(`SELECT ${VERSION_COLUMNS} FROM catalog_versions ORDER BY first_seen_at,id`).all()
  :db.prepare(`SELECT ${VERSION_COLUMNS} FROM catalog_versions WHERE id=?`).all(id)
 const annotations=new Map((id===undefined
  ?db.prepare('SELECT model_id,note,tags,rating,created_at,updated_at FROM catalog_annotations').all()
  :db.prepare('SELECT model_id,note,tags,rating,created_at,updated_at FROM catalog_annotations WHERE model_id=?').all(id)
 ).map(row=>[row.model_id,row]))
 const histories=new Map()
 const events=id===undefined
  ?db.prepare('SELECT seq,model_id,event,at,from_name,to_name,changes FROM catalog_history ORDER BY seq').all()
  :db.prepare('SELECT seq,model_id,event,at,from_name,to_name,changes FROM catalog_history WHERE model_id=? ORDER BY seq').all(id)
 for(const event of events){
  if(!histories.has(event.model_id))histories.set(event.model_id,[])
  histories.get(event.model_id).push(historyFromRow(event))
 }
 return versions.map(row=>({
  ...modelFromRow(row),
  annotation:annotationFromRow(annotations.get(row.id)),
  history:histories.get(row.id)||[]
 }))
}

export function openCatalog(file){
 if(typeof file!=='string'||!file.trim())throw new TypeError('模型档案库需要文件路径')
 let db
 try{
  db=new DatabaseSync(file)
  initialize(db)
 }catch(error){
  try{db?.close()}catch{}
  throw error
 }
 let closed=false
 function ensureOpen(){
  if(closed)throw new Error('模型档案库已关闭')
 }
 // markMissing=false 供渐进扫描的"列目录"阶段使用：此时 models 只是本次
 // 已确认（缓存命中）的那部分，不能用它推断其余旧模型已从磁盘删除。
 function sync(models,{markMissing=true}={}){
  ensureOpen()
  if(typeof markMissing!=='boolean')throw new TypeError('sync(models,{markMissing}) 需要布尔值')
  const unique=normalizeModels(models)
  return transaction(db,()=>{
   const now=Date.now()
   const readVersion=db.prepare(`SELECT ${VERSION_COLUMNS} FROM catalog_versions WHERE id=?`)
   const insertVersion=db.prepare(`INSERT INTO catalog_versions(${VERSION_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
   const updateVersion=db.prepare(`UPDATE catalog_versions SET kind=?,name=?,family=?,available=?,paths=?,tags=?,trigger_words=?,source=?,updated_at=? WHERE id=?`)
   const markMissingRow=db.prepare('UPDATE catalog_versions SET available=0,updated_at=? WHERE id=?')
   const insertHistory=db.prepare('INSERT INTO catalog_history(model_id,event,at,from_name,to_name,changes) VALUES(?,?,?,?,?,?)')
   const summary={received:models.length,added:0,updated:0,unchanged:0,missing:0}
   for(const next of unique.values()){
    const row=readVersion.get(next.id)
    if(!row){
     insertVersion.run(next.id,next.sha256,next.kind,next.name,next.family,next.available?1:0,JSON.stringify(next.paths),JSON.stringify(next.tags),JSON.stringify(next.triggerWords),next.source,now,now)
     insertHistory.run(next.id,'added',now,null,null,null)
     summary.added++
     continue
    }
    const previous=modelFromRow(row)
    const changes={}
    for(const field of OBSERVED_FIELDS){
     if(JSON.stringify(previous[field])!==JSON.stringify(next[field]))changes[field]={from:previous[field],to:next[field]}
    }
    if(!Object.keys(changes).length){
     summary.unchanged++
     continue
    }
    updateVersion.run(next.kind,next.name,next.family,next.available?1:0,JSON.stringify(next.paths),JSON.stringify(next.tags),JSON.stringify(next.triggerWords),next.source,now,next.id)
    const renamed=Object.hasOwn(changes,'name')
    const event=renamed?'renamed':Object.hasOwn(changes,'available')?(next.available?'restored':'unavailable'):'updated'
    insertHistory.run(next.id,event,now,renamed?previous.name:null,renamed?next.name:null,JSON.stringify(changes))
    summary.updated++
   }
   const available=markMissing?db.prepare('SELECT id FROM catalog_versions WHERE available=1 ORDER BY id').all():[]
   for(const {id} of available){
    if(unique.has(id))continue
    markMissingRow.run(now,id)
    insertHistory.run(id,'missing',now,null,null,JSON.stringify({available:{from:true,to:false}}))
    summary.missing++
   }
   return summary
  })
 }
 function list(){
  ensureOpen()
  return transaction(db,()=>readModels(db),'DEFERRED')
 }
 function get(id){
  ensureOpen()
  if(typeof id!=='string'||!id)return null
  return transaction(db,()=>readModels(db,id)[0]||null,'DEFERRED')
 }
 function annotate(id,patch){
  ensureOpen()
  if(typeof id!=='string'||!id)throw new TypeError('annotate(id, patch) 需要模型版本 id')
  if(!isRecord(patch))throw new TypeError('annotate(id, patch) 需要补丁对象')
  for(const key of Object.keys(patch)){
   if(!ANNOTATION_FIELDS.has(key))throw new Error(`annotate 只能修改手工字段，不支持 ${key}`)
  }
  return transaction(db,()=>{
   const version=db.prepare('SELECT id FROM catalog_versions WHERE id=?').get(id)
   if(!version)throw new Error(`模型版本不存在：${id}`)
   const existing=db.prepare('SELECT note,tags,rating,created_at,updated_at FROM catalog_annotations WHERE model_id=?').get(id)
   const current=annotationFromRow(existing)
   const next={note:current.note,tags:current.tags,rating:current.rating}
   if(Object.hasOwn(patch,'note'))next.note=normalizeNote(patch.note)
   if(Object.hasOwn(patch,'tags'))next.tags=normalizeManualTags(patch.tags)
   if(Object.hasOwn(patch,'rating'))next.rating=normalizeRating(patch.rating)
   const changed=next.note!==current.note||JSON.stringify(next.tags)!==JSON.stringify(current.tags)||next.rating!==current.rating
   if(changed){
    const now=Date.now()
    if(existing){
     db.prepare('UPDATE catalog_annotations SET note=?,tags=?,rating=?,updated_at=? WHERE model_id=?').run(next.note,JSON.stringify(next.tags),next.rating,now,id)
    }else{
     db.prepare("INSERT INTO catalog_annotations(model_id,note,tags,rating,source,created_at,updated_at) VALUES(?,?,?,?,'manual',?,?)").run(id,next.note,JSON.stringify(next.tags),next.rating,now,now)
    }
   }
   return readModels(db,id)[0]
  })
 }
 function close(){
  if(closed)return
  db.close()
  closed=true
 }
 return {sync,list,get,annotate,close}
}
