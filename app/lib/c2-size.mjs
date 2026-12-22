import {workflowParameterCapabilities} from './v2-create.mjs'

// Only expose a single, unambiguous ResolutionSelector -> empty latent pair.
// Never override template dimensions unless the caller supplies both numbers.
export function latentSelector(entry){
 const graph=entry.workflow,slots=entry.surface.inputs
 const caps=workflowParameterCapabilities(slots)
 if(caps.width.supported||caps.height.supported)return null
 const latents=Object.entries(graph).filter(([,n])=>['EmptyLatentImage','EmptyFlux2LatentImage','EmptySD3LatentImage'].includes(n.class_type))
 if(latents.length!==1)return null
 const [id,node]=latents[0]
 const {width:w,height:h}=node.inputs||{}
 if(!Array.isArray(w)||!Array.isArray(h)||w.length!==2||h.length!==2||w[0]!==h[0]||w[1]!==0||h[1]!==1)return null
 const sel=graph[w[0]]
 if(sel?.class_type!=='ResolutionSelector')return null
 const multiple=Number(sel.inputs?.multiple)
 if(![8,16,32,64].includes(multiple))return null
 const refs=Object.values(graph).flatMap(n=>Object.values(n.inputs||{})).filter(v=>Array.isArray(v)&&String(v[0])===String(w[0]))
 if(refs.length!==2)return null
 if(slots.some(s=>['width','height'].includes(s.name)||[s.bind].flat().some(k=>(String(k).startsWith(w[0]+'.inputs.')&&!['aspect_ratio','megapixels'].includes(String(k).split('.')[2]))||[id+'.inputs.width',id+'.inputs.height'].includes(k))))return null
 return {id,multiple}
}
export function exposeSize(entry,width,height){
 const selector=latentSelector(entry)
 if(!selector||width===undefined&&height===undefined)return entry
 const {id,multiple}=selector
 if(![width,height].every(v=>Number.isSafeInteger(v)&&v>=64&&v<=8192&&v%multiple===0))
  throw Error('此工作流须同时指定宽高，且尺寸必须为 '+multiple+' 的整数倍')
 const result=structuredClone(entry)
 for(const [name,value] of Object.entries({width,height})){
  result.workflow[id].inputs[name]=value
  result.surface.inputs.push({name,type:'number',bind:id+'.inputs.'+name,default:value,min:64,max:8192,step:multiple})
 }
 return result
}
