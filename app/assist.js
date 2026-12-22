import {cards} from './cards.js'
import {fileURLToPath} from 'node:url'
import fs from 'node:fs'
import path from 'node:path'
const model='opendesign/deepseek-v4.1-flash-1214'
const recipes={
 dragon:['dragonbro-prompt-deck/references/framework.md','DragonBro · 分节构图','按身份、风格、构图、姿势、服装、妆发、背景、光、质感、镜头顺序分节创作。非人像仅保留适用项。'],
 moss:['jeek-moss-prompt/references/caption_guide.md','Jeek MOSS · 自然描述','用连贯自然的文字描述最终可见画面，写清主体之间的空间关系，准确引用要求出现的文字，不输出坐标和 JSON。'],
 nick:['nick-textured-portrait-prompt/SKILL.md','Nick · 质感人像','采用镜头光学、人物细节、服装材质、姿势神态、三层场景、物理布光和色彩介质的顺序组织正向提示词。']
}
export function helpers(atlas,skills,request=fetch,root=fileURLToPath(new URL('./local-data/',import.meta.url))){
 let list,groups,images
 function load(){
  if(list)return
  const index=path.join(atlas,'data','agent-index.jsonl')
  const rows=fs.existsSync(index)?fs.readFileSync(index,'utf8').trim().split(/\r?\n/).filter(Boolean).map(s=>JSON.parse(s)):[]
  images=new Map();groups=new Map()
  list=rows.map(({name,en,id,aliases,category_name:category,domain_name:domain,visual:v})=>{
   if(!groups.has(domain))groups.set(domain,new Set())
   groups.get(domain).add(category)
   if(v&&/^images\/[\w-]+\.png$/.test(v.image))images.set(v.board,v.image)
   return {name,en,id,category,domain,visual:v,words:[name,en,id,category,domain,...(aliases||[])].join(' ').toLowerCase()}
  })
 }
 function browse(params){
  load()
  const kw=(params.get('q')||'').trim().toLowerCase().split(/\s+/).slice(0,12)
  const domain=params.get('domain'),category=params.get('category')
  const matches=list.filter(t=>(!domain||t.domain===domain)&&(!category||t.category===category)&&kw.every(k=>t.words.includes(k)))
  const page=Math.max(0,Math.min(Number(params.get('page'))|0,Math.ceil(matches.length/20)-1))
  return {page,count:matches.length,items:matches.slice(page*20,page*20+20).map(({words,...r})=>r),groups:[...groups].map(([name,c])=>[name,[...c]])}
 }
 function sheet(id){
  load()
  const rel=images.get(id)
  if(!rel)throw Error('未找到图版')
  const file=fs.realpathSync(path.join(atlas,rel))
  if(path.dirname(file)!==fs.realpathSync(path.join(atlas,'images')))throw Error('图版路径无效')
  return fs.readFileSync(file)
 }
 function presets(){
  return Object.entries(recipes).filter(([,v])=>fs.existsSync(path.join(skills,v[0]))).map(([id,[,label]])=>({id,label}))
 }
 let busy=false
 async function polish({text,mode,target,lang}){
  if(typeof text!=='string'||!text.trim()||text.length>3500)throw Error('请填写 1 至 3500 字的创作要求')
  if(mode!=='fast'&&!presets().some(p=>p.id===mode))throw Error('未安装对应的提示词技能')
  if(busy)throw Error('正在扩写上一条提示词')
  busy=true
  try{
   const format=mode==='fast'?'直接给出一段具体可见的画面描述。':recipes[mode][2]
   const input='你是文生图提示词编辑。仅输出一条可直接用于'+(target==='moss'?'MOSS':'Krea2')+'的正向提示词。'+format+'保留原始要求，不添加无关角色，不作解释，不输出推理过程或备选。'+(lang==='en'?'Write in English, under 150 words.':'用中文，限 260 字。')+'\n创作要求：'+text.trim()
   const r=await request('http://127.0.0.1:3425/v1/responses',{method:'POST',headers:{'Content-Type':'application/json'},redirect:'error',signal:AbortSignal.timeout(60000),body:JSON.stringify({model,input,reasoning:{effort:'low'},max_output_tokens:1200,stream:false,store:false})})
   if(!r.ok)throw Error('Magpie 请求失败（'+r.status+'），请检查 Open Design 连接')
   const data=await r.json()
   const output=data.output?.filter(x=>x.type==='message').flatMap(x=>x.content||[]).map(x=>x.text).join('').trim()
   if(data.status!=='completed'||!output)throw Error('扩写未完整返回，请重试')
   return {output,model:data.model||model}
  }finally{busy=false}
 }
 return {...cards(root,()=>{load();return list}),browse,sheet,presets,polish}
}
