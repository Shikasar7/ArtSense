;(()=>{
'use strict'
const IMAGE_ROUTES=new Set(['image','gallery-image','reference','upscale-image'])
const IMAGE_CONTROL=/[\u0000-\u001f\u007f-\u009f]/
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
let info,timeout
function toast(message){
 info?.remove()
 info=document.createElement('div')
 info.setAttribute('role','status')
 info.className='cb-toast'
 info.textContent=String(message?.message||message||'').slice(0,450)
 ;(document.querySelector('dialog[open]')||document.body).append(info)
 clearTimeout(timeout);timeout=setTimeout(()=>info.remove(),4500)
}
async function api(route,body,signal){
 if(!/^[a-z0-9-]+(?:\?[^#]*)?$/.test(route))throw Error('无效的 Studio 接口')
 const res=await fetch(route,body==null?{signal,cache:'no-store'}:{signal,method:'POST',headers:{'content-type':'application/json','x-studio':'1'},body:JSON.stringify(body)})
 let data
 try{data=await res.json()}catch{throw Error('Studio 未返回可用数据，请检查连接')}
 if(!res.ok)throw Error(data?.error||'请求未完成')
 return data
}
function image(value){
 if(typeof value!=='string')return ''
 const input=value.trim()
 const raw=input.startsWith('./')?input.slice(2):input
 if(!raw||raw.length>2048||IMAGE_CONTROL.test(raw)||raw.includes('\\')||raw.startsWith('//'))return ''
 const queryAt=raw.indexOf('?')
 const pathPart=queryAt<0?raw:raw.slice(0,queryAt)
 if(pathPart.includes('%')||/(?:^|[\/])(?:\.|\.\.)(?:[\/]|$)/.test(pathPart))return ''
 let base=null
 try{
  const href=window.location&&typeof window.location.href==='string'?window.location.href:''
  if(href)base=new URL(href)
 }catch{}
 const absolute=/^[a-z][a-z0-9+.-]*:/i.test(raw)
 let baseUsed=null
 let parsed
 try{
  if(absolute){
   if(!base)return ''
   parsed=new URL(raw)
   baseUsed=base
  }else{
   baseUsed=base&&/^[a-z][a-z0-9+.-]*:\/\/[^/]/i.test(base.href)?base:new URL('https://studio.invalid/plugins/dsh-studio/c2.html')
   parsed=new URL(raw,baseUsed)
  }
 }catch{return ''}
 if(absolute&&base){
  if(parsed.protocol!==base.protocol||parsed.host!==base.host||parsed.username||parsed.password)return ''
 }
 const baseDir=baseUsed.pathname.slice(0,baseUsed.pathname.lastIndexOf('/')+1)
 const route=parsed.pathname.slice(parsed.pathname.lastIndexOf('/')+1)
 if(!IMAGE_ROUTES.has(route))return ''
 if(parsed.pathname!==baseDir+route)return ''
 if(parsed.hash)return ''
 const keys=[...parsed.searchParams.keys()]
 if(keys.length!==1||keys[0]!=='id'||parsed.searchParams.getAll('id').length!==1)return ''
 const id=parsed.searchParams.get('id')||''
 if(!id||id.length>512||IMAGE_CONTROL.test(id))return ''
 return route+'?id='+encodeURIComponent(id)
}
window.B={api,esc,toast,image}
window.C2Reveal=async function({src}={}){
 const safe=image(src)
 if(!safe)throw Error('当前图片未登记')
 const url=new URL(safe,location.href)
 const kind=url.pathname.split('/').pop()
 if(!['image','upscale-image','gallery-image'].includes(kind))throw Error('请选择作品或超分版本')
 return api('reveal-image',{kind,id:url.searchParams.get('id')})
}
window.P={open:(...args)=>B.open(...args),close:()=>B.open('create')}
})()
