import fs from 'node:fs'
import {inspectImageBytes} from './c2-up-image.mjs'
import {inspectBindings} from './p2-binding.mjs'

const okText=v=>typeof v==='string'&&v.trim()&&v!=='None'
const file=v=>okText(v)?v.split(/[\\/]/).pop():undefined
const finite=v=>Number.isFinite(v)?v:undefined
// Snapshot only effective scalar inputs. Do not persist the graph or upload paths.
export function renderRecord(graph,vars,job){
 const nodes=Object.values(graph)
 const sampler=nodes.find(n=>['KSampler','KSamplerAdvanced'].includes(n.class_type))?.inputs??{}
 const model=nodes.find(n=>['UNETLoader','CheckpointLoaderSimple','CheckpointLoader'].includes(n.class_type))?.inputs
 const loras=[]
 const report=inspectBindings(graph)
 for(const n of report.nodes.filter(n=>n.role==='lora')){
  for(const slot of n.slots){
   if(slot.enabled&&okText(slot.name)&&Number.isFinite(slot.strengthModel)&&slot.strengthModel!==0)
    loras.push({name:file(slot.name),strength:slot.strengthModel})
  }
 }
 const negative=vars.negative??vars.negative_prompt??graph[sampler.negative?.[0]]?.inputs?.text
 return {
  workflow:job.template,...(job.conversationGroup?{conversationGroup:job.conversationGroup,taskId:job.id}:{}),workflowHash:job.workflowHash,source:job.source||'studio',
  ...(job.parentImageId?{parentImageId:job.parentImageId}:{}),
  prompt:vars.prompt,negative:typeof negative==='string'?negative:undefined,
  base:file(model?.unet_name??model?.ckpt_name),loras,
  steps:finite(sampler.steps??vars.steps),cfg:finite(sampler.cfg??vars.cfg),
  sampler:okText(sampler.sampler_name)?sampler.sampler_name:undefined,
  scheduler:okText(sampler.scheduler)?sampler.scheduler:undefined,
  denoise:finite(sampler.denoise),seed:finite(sampler.seed??sampler.noise_seed??vars.seed),
  requestedWidth:finite(vars.width),requestedHeight:finite(vars.height)
 }
}
export function artifactRecord(record,artifact){
 const result={...record}
 try{
  const {width,height}=inspectImageBytes(fs.readFileSync(artifact().path))
  result.width=width;result.height=height
 }catch{} // Unknown format or unreadable file must never replace actual size with a target.
 return result
}

const toneTokens=/(?:请|帮我|把|将|仅|只|改|调|变|换|更|色调|颜色|色温|整体|画面|风格|氛围|色彩|偏|做|一点|一下|成|为|整|暖|冷|色|系|的|些|更|加|低|高|饱和度|清新|明亮|淡|胶片|复古|黑白|蓝|青|橙|黄|红|柔和|通透|中性|其它不变|其他不变|保持不变|[\s，。、：,:])/gu
export function revisionPrompt(original,instruction,rewritten){
 const prompt=original.trim()
 const change=instruction.trim()
 if(!change)throw Error('请说明希望修改的内容')
 const tone=change.replace(toneTokens, "")===""&&/(色|冷|暖|饱和度|黑白)/.test(change)
 if(tone){
  const cool=/冷|蓝|青/.test(change),warm=/暖|橙|黄/.test(change)
  const english=!/[\u4e00-\u9fff]/.test(prompt)
  const target=/黑白/.test(change)?['黑白影调','monochrome tones']:
   cool?['清冷蓝调','cool blue palette']:warm?['柔和暖调','warm color palette']:
   /低饱和/.test(change)?['低饱和色调','muted colors']:
   /高饱和/.test(change)?['高饱和色调','vivid colors']:
   /复古|胶片/.test(change)?['复古胶片色调','vintage film colors']:
   /中性/.test(change)?['中性色调','neutral colors']:
   /暖|warm/i.test(prompt)?['清冷蓝调','cool blue palette']:['柔和暖调','warm color palette']
  const clause=target[english?1:0]
  const base=prompt.replace(/(?:温暖色调|柔和暖调|清冷蓝调|清冷色调|冷色调|复古胶片色调|黑白影调|中性色调|暖色调?|冷色调?|暖调|冷调|[低高]饱和(?:度|色调)?|(?:warm|cool(?: blue)?|neutral) (?:color )?(?:palette|tones?|colors?)|muted colors|vivid colors|monochrome tones|vintage film colors)/ig,'').replace(/^[,，\s]+|[,，。\s]+$/g,'').replace(/[,，]\s*[,，]/g,'，')
  return {text:[base,clause].filter(Boolean).join(english?', ':'，'),scoped:true}
 }
 if(typeof rewritten==='string'&&rewritten.trim()&&rewritten.trim()!==change&&rewritten.trim()!==prompt)
  return {text:rewritten.trim(),scoped:false}
 throw Error('请提供修改后的完整提示词，或使用 AI 优化后再生成')
}
const selectionKeys=['baseId','loras']
const loraKeys=['id','strength']
function validSelection(selection){
 if(!selection||typeof selection!=='object'||Array.isArray(selection))return false
 if(Object.keys(selection).some(key=>!selectionKeys.includes(key))||typeof selection.baseId!=='string'||!selection.baseId)return false
 if(!Array.isArray(selection.loras))return false
 const ids=new Set()
 return selection.loras.every(item=>{
  if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).some(key=>!loraKeys.includes(key)))return false
  if(typeof item.id!=='string'||!item.id||ids.has(item.id)||item.id===selection.baseId)return false
  if(typeof item.strength!=='number'||!Number.isFinite(item.strength)||item.strength<-20||item.strength>20)return false
  ids.add(item.id);return true
 })
}
export function reviseInput(raw,jobs){
 const rev=raw?.revision
 if(!rev)return raw
 if(!['revise','replay'].includes(rev.mode)||typeof rev.parentImageId!=='string'||!rev.parentImageId)throw Error('请先选择要复刻或续改的 Studio 作品')
 const job=jobs.find(j=>j.images?.some(a=>a.image_id===rev.parentImageId))
 const image=job?.images.find(a=>a.image_id===rev.parentImageId)
 if(!image||job.project!==(raw.project??'studio'))throw Error('当前项目没有这张作品，请切换到原项目')
 const actual=image.renderRecord||job.renderRecord
 if(!actual?.prompt||!actual.workflowHash)throw Error('旧作品没有完整的实际参数记录，请从详情参考已知参数重新创作')
 const replay=rev.mode==='replay'
 const result=replay?{text:actual.prompt,scoped:true}:revisionPrompt(actual.prompt,String(rev.instruction||''),rev.rewrittenPrompt)
 const same=result.scoped
 const out={...raw,prompt:result.text,count:1,revision:{mode:rev.mode,parentImageId:image.image_id},source:raw.source}
 if(actual.negative)out.negative=actual.negative
 if(job.family)out.family=job.family
 if(job.editSource)out.editSource=rev.mode==='revise'?{source:'studio',id:image.image_id}:structuredClone(job.editSource)
 else delete out.editSource
 if(rev.keepSeed!==false||same)out.seed=image.seed
 if(same||rev.keepSize!==false){
  if(actual.requestedWidth??actual.width)out.width=actual.requestedWidth??actual.width
  if(actual.requestedHeight??actual.height)out.height=actual.requestedHeight??actual.height
 }
 if(!replay && rev.manual===true && raw.modelSelection!=null && !validSelection(raw.modelSelection))
  throw Error('请核对手选底模和 LoRA 后再续改')
 const manualSelection=rev.mode==='revise'&&rev.manual===true&&validSelection(raw.modelSelection)
 if(same||rev.manual===true){
  out.workflow=job.template
  if(same&&actual.steps)out.steps=actual.steps
  out.modelSelection=structuredClone(manualSelection?raw.modelSelection:job.modelSelection??null)
  out.ignoreMemory=true
  out.revision.expectedHash=actual.workflowHash
 }else{
  delete out.workflow;delete out.modelSelection
 }
 return out
}
