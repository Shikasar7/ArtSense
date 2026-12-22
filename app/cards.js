import fs from 'node:fs'
import path from 'node:path'
import {randomUUID,randomInt} from 'node:crypto'
import {writeJsonAtomic} from './lib/util.mjs'
const groups={
 hair:['发长与剪裁','完整发型与造型组合','佩戴发饰的完整发型','扎发与编发'],
 outfit:['春季日常穿搭','秋季日常穿搭','冬季日常穿搭','日常叠穿与整套搭配','连身服装','夏季日常穿搭','时尚穿搭','潮流穿搭'],
 detail:['饰品与随身物','眼镜与镜片类型','耳饰与佩戴扣件','包袋与携行结构','腕表与佩戴结构'],
 scene:['休闲自然与旅行场景','餐饮住宿与商业场景','文化游览与休闲','工作与公共空间','居家生活场景'],
 shot:['画面构图','镜头与透视','景别与取景范围','机位高度与俯仰']
}
export function cards(root,getList){
 const file=path.join(root,'cards.json')
 const read=()=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):[]
 function resolve(ids){
  if(!Array.isArray(ids)||ids.length>100)throw Error('最多保存 100 个特征')
  const index=new Map(getList().map(t=>[t.id,t]))
  return [...new Set(ids)].map(id=>{
   const t=index.get(id)
   if(!t)throw Error('图鉴条目不存在')
   return t
  })
 }
 function saveCard({name,ids}){
  if(typeof name!=='string'||!name.trim()||name.trim().length>48)throw Error('请输入 1 到 48 字的角色卡名称')
  const items=resolve(ids)
  if(!items.length)throw Error('先选择图鉴特征')
  const all=read()
  if(all.some(c=>c.name===name.trim()))throw Error('卡名已存在，请换个名称保存新版本')
  const entry={id:randomUUID(),name:name.trim(),ids:items.map(t=>t.id),created:Date.now()}
  writeJsonAtomic(file,[entry,...all])
  return entry
 }
 function mix({ids,change}){
  if(!Array.isArray(change)||!change.length||change.some(k=>!Object.hasOwn(groups,k)))throw Error('请选择要随机的项目')
  let result=resolve(ids)
  for(const key of new Set(change)){
   const belongs=t=>groups[key].includes(t.category)
   const pool=getList().filter(t=>belongs(t)&&!ids.includes(t.id))
   if(!pool.length)continue
   result=result.filter(t=>!belongs(t)&&!(key==='outfit'&&['上装','裙装与裤装','外套与披覆'].includes(t.category)))
   result.push(pool[randomInt(pool.length)])
  }
  if(result.length>100)throw Error('搭配结果超过 100 个特征')
  return result
 }
 function editCard({action,id,name}){
  const all=read(),card=all.find(c=>c.id===id)
  if(!card)throw Error('找不到角色卡')
  if(action==='remove'){
   writeJsonAtomic(file,all.filter(c=>c.id!==id))
   return {id}
  }
  if(action!=='rename'||typeof name!=='string'||!name.trim()||name.trim().length>48)throw Error('请输入新名称')
  if(all.some(c=>c.id!==id&&c.name===name.trim()))throw Error('名称已存在')
  card.name=name.trim();writeJsonAtomic(file,all);return card
 }
 return {listCards:read,saveCard,editCard,mix,loadCard(id){
  const card=read().find(c=>c.id===id)
  if(!card)throw Error('找不到角色卡')
  return resolve(card.ids)
 }}
}
