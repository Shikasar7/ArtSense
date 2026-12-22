import fs from 'node:fs'
import path from 'node:path'

const SPECIAL_ROLE=/加速|控制|编辑|一致|滑块|专用|待测|视频|放大|修复|身份|人体|身体|换脸/i
const SPECIAL_LORA=/(?:transparent[_ -]?clothes?|clothes[_ -]?transparent|see[_ -]?through|xray|nsfw|nude|nudity|naked|porn|hentai|lingerie|underwear|bikini|内衣|透明衣|透明服|裸露|色情|body[_ -]?(?:edit|mod|morph|shape|slider|swap|change|fix|adjust|control|type)|(?:edit|mod|morph|shape|slider|swap|change)[_ -]?body|sensitive[_ -]?body|(?:^|[^a-z])(?:breasts?|busts?|boobs?|hips?|waists?|thighs?|butts?|muscles?|weights?|slim|fat)(?=$|[^a-z])|身体|身材|体型|胸部|腰部|臀部|大腿|瘦身|增重|身份|角色一致|角色锁定|人脸|换脸|identity|face[_ -]?id|face[_ -]?swap|character[_ -]?(?:lock|consistency|reference)|person[_ -]?id|controlnet|depth[_ -]?control|canny|openpose|pose[_ -]?control|multi[_ -]?angle|inpaint|outpaint|mask|segment|结构控制|深度控制|姿态|参考图|多视角|局部重绘|(?:^|[_\s.-])edit(?:[_\s.-]|$))/i

function read(root,file){
 try{return JSON.parse(fs.readFileSync(path.join(root,file),'utf8'))}catch{return null}
}
function sourceKeys(a){
 const raw=Array.isArray(a?.sources)?a.sources:Array.isArray(a?.source)?a.source:typeof a?.source==='string'?[a.source]:[]
 const keys=new Set()
 for(const item of raw){
  if(typeof item!=='string')continue
  const text=item.trim().toLowerCase()
  if(text==='metadata'||text.includes('safetensors')||text.includes('元数据'))keys.add('metadata')
  else if(text==='sidecar'||text.includes('侧车')||text.includes('author hints'))keys.add('sidecar')
 }
 return keys
}
function candidateSource(m,a,hits,count,topic){
 const keys=sourceKeys(a)
 const origin=keys.has('metadata')||keys.has('sidecar')
  ?[keys.has('metadata')?'元数据':'',keys.has('sidecar')?'侧车':''].filter(Boolean).join('/')
  :'索引'
 const rangeOrigin=keys.has('sidecar')||!keys.has('metadata')?'侧车':'元数据'
 return [m.kind==='base'?'底模':'LoRA',...hits.map(x=>origin+'·'+x),count?topic+'历史记录':'',a.min!=null&&a.max!=null?rangeOrigin+'范围 '+a.min+'–'+a.max:''].filter(Boolean).join(' · ')
}
function isSpecialLora(m,a){
 if(m.kind!=='lora')return false
 const role=typeof a.role==='string'?a.role:''
 const triggers=Array.isArray(a.triggers)?a.triggers.filter(x=>typeof x==='string'):[]
 return SPECIAL_ROLE.test(role)||SPECIAL_LORA.test([path.basename(m.name),role,...triggers].join(' '))
}
export function dailyPlan({root,input,decision,models,study}){
 if(input.ignoreMemory)return null
 const cfg=read(root,'v1-daily.json')
 if(cfg?.version!==1||!cfg.index||!Array.isArray(cfg.focus)||!Array.isArray(cfg.directions))return null
 const prompt=decision.prompt
 const portrait=/人像|写真|肖像|人物|服饰|穿搭|私房|私密写真|成年模特|肖像照|portrait|boudoir|fashion|headshot/i.test(prompt)
 const anime=/动漫|二次元|插画|漫画|\banime\b|illustration/i.test(prompt)
 if(!portrait&&!anime)return null
 const family=/^k2/i.test(decision.workflow)?'krea2':/^moss/i.test(decision.workflow)?'moss':null
 if(!family)return null
 const film=/胶片|电影感|电影氛围|cinematic|\bfilm\b/i.test(prompt)
 const available=models.filter(m=>m.available&&m.family===family&&cfg.index[m.id])
 const tags=[anime?'动漫':'写实',film?'胶片':'人物',...(/穿搭|服装|服饰|fashion/i.test(prompt)?['服饰']:[])]
 const topic=anime?'动漫插画':/私房|私密|成人向|boudoir|nsfw/i.test(prompt)?'私密写真':film?'电影氛围':/穿搭|服装|服饰|fashion/i.test(prompt)?'服饰造型':'人物摄影'
 const rows=available.flatMap(m=>{
  const a=cfg.index[m.id]
  if(a.role==='加速组件'||(/anime/i.test(m.name)&&!anime))return []
  const hits=(Array.isArray(a.labels)?a.labels:[]).filter(t=>tags.includes(t))
  const count=a.topics?.[topic]??0
  const animeName=anime&&/anime/i.test(m.name)
  if(m.kind==='lora'&&!hits.length&&!animeName)return []
  if(isSpecialLora(m,a))return []
  const rank=hits.length*500+count+(animeName?1000:0)
  return rank>0?[{m,count,rank,source:candidateSource(m,a,hits,count,topic)}]:[]
 })
 rows.sort((a,b)=>b.rank-a.rank)
 const picks=['base','lora'].flatMap(kind=>rows.filter(x=>x.m.kind===kind).slice(0,kind==='base'?1:2))
 const focus=cfg.focus.filter(x=>topic==='私密写真'||x!=='成人私密写真')
 const guide={focus,directions:cfg.directions,basis:'候选来自同系列模型。次数按历史提示词去重，仅表示使用记录，实际搭配以计划为准。',models:picks.map(({m,count,source})=>({name:path.basename(m.name),count,source,id:m.id}))}
 const result={guide}
 if(study||decision.evidence?.length||input.modelSelection!==undefined||input.loras!==undefined||input.evidence!==undefined||!portrait||
  /不要|不加|不用|禁用|关闭|排除|避免|无风格|仅底模|权重|原样|默认|指定|锁定|lora|without|disable|no\b|avoid|negative|不想|非|别用|去掉|不要改|无胶片|无电影|不需要|不使用|不带|拒绝|排斥/i.test(prompt))return result
 if(anime&&!film&&family==='krea2'&&/^(动漫|二次元|漫画|插画)|\banime\b/i.test(prompt)){
  const base=available.find(m=>m.kind==='base'&&m.name==='krea2_turbo_anime_int8_convrot.safetensors'&&cfg.index[m.id].count>0)
  if(base){
   result.selection={baseId:base.id,loras:[]}
   result.reason='按明确的动漫题材选择历史使用过的 Krea2 Anime，保留工作流加速件。'
  }
 }else if(film&&!anime&& !/私房|私密|成人向|boudoir|nsfw/i.test(prompt)){
  const experiments=read(root,'v1-film.json')
  const e=Array.isArray(experiments)&&experiments.find(x=>x?.ids?.length===2&&x.strength===0.45&&available.some(m=>m.kind==='base'&&m.id===x.baseId)&&available.some(m=>m.kind==='lora'&&m.id===x.loraId))
  if(e){
   result.selection={baseId:e.baseId,loras:[{id:e.loraId,strength:e.strength}]}
   result.reason='明确要求胶片人像。同底模陶艺师题材两组盲评均选胶片 0.45，作为试用起点，非个人偏好。'
  }
 }
 if(result.selection){
  const ids=[result.selection.baseId,...result.selection.loras.map(x=>x.id)]
  guide.models=ids.map(id=>{
   const m=available.find(x=>x.id===id)
   return {id,name:path.basename(m.name),count:cfg.index[id].topics?.[topic]||0,source:topic+' · 推荐候选'}
  })
 }
 return result
}
