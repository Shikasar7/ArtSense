const parts=['material','admin','lab','house','taste']
const labels=['素材库','资源管理','AI 实验室','选片与整理','提示与偏好']
const roles={admin:'资源管理员',vision:'参考图分析',review:'在线评审',lab:'实验助手',create:'创作助手'}
const node=(tag,text,cls)=>{
 const el=document.createElement(tag)
 if(text)el.textContent=text
 if(cls)el.className=cls
 return el
}
function settings(api,button){
 const dialog=node('dialog',null,'v2Settings')
 const title=node('h2','AI 角色设置')
 const status=node('p','')
 const close=node('button','关闭')
 close.onclick=()=>dialog.close()
 const save=node('button','保存设置','primary')
 const body=node('div')
 const header=node('div',null,'v2Between')
 header.append(title,close)
 dialog.append(header,node('p','使用 DSH 已配置的服务。输入供应商标识和模型 ID，无需密钥。只有点击测试或使用相应功能时才会调用模型。'),body,status,save)
 document.body.append(dialog)
 const fields={}
 const auto=node('input'),label=node('label')
 auto.type='checkbox'
 label.append(auto,' 空闲时每 15 分钟更新本机资源清单（首次扫描需读取模型文件）')
 body.after(label)
 function display({routes,ready,automatic}){
  auto.checked=automatic===true
  body.replaceChildren()
  status.textContent=ready?'已连接 DSH。测试使用短文本，不传图片。':'未连接 DSH，可保存配置。'
  for(const [role,label] of Object.entries(roles)){
   const row=node('div',null,'v2Route')
   const provider=node('input'),model=node('input')
   provider.value=routes[role].provider;model.value=routes[role].model
   provider.setAttribute('aria-label',label+'供应商');model.setAttribute('aria-label',label+'模型')
   fields[role]={provider,model}
   const test=node('button','测试')
   test.disabled=!ready
   test.onclick=async()=>{
    test.disabled=true
    try{
     if(provider.value.trim()!==routes[role].provider||model.value.trim()!==routes[role].model)throw Error('请先保存修改')
     status.textContent=label+'连接中…'
     const {ok}=await api('v2-settings',{action:'test',role})
     status.textContent=label+(ok?'已响应':'未响应')
    }catch(e){status.textContent=e.message}finally{test.disabled=false}
   }
   row.append(node('strong',label),provider,model,test);body.append(row)
  }
 }
 button.onclick=async()=>{
  if(!dialog.open)dialog.showModal()
  save.disabled=true
  try{display(await api('v2-settings',{action:'get'}));save.disabled=false}catch(e){status.textContent=e.message}
 }
 save.onclick=async()=>{
  const routes=Object.fromEntries(Object.entries(fields).map(([k,{model,provider}])=>[k,{model:model.value.trim(),provider:provider.value.trim()}]))
  try{display(await api('v2-settings',{action:'save',routes,automatic:auto.checked}));status.textContent='已保存，下次调用生效。'}catch(e){status.textContent=e.message}
 }
}
export async function initStudioTools(context){
 const bar=document.getElementById('v2Tools')||document.querySelector('body>header')
 if(!bar)return
 const add=(name,id)=>{
  const b=node('button',name)
  b.type='button';b.id=id;bar.append(b);return b
 }
 const buttons=parts.map((key,i)=>add(labels[i],'v2-'+key))
 settings(context.api,add('AI 设置','v2-settings'))
 const shell=await import('./v2-shell.js')
 shell.init({...context,button:null})
 await Promise.all(parts.map(async(key,i)=>{
  const button=buttons[i]
  try{
   const m=await import('./v2-'+key+'.js')
   await m.init({...context,button})
   if(key==='material'){
    document.getElementById('refOpen')?.setAttribute('hidden','')
    document.querySelector('body>header nav')?.append(button)
   }
   if(key==='lab'){
    for(const id of ['openDiscovery','openIterate','openResearch'])document.getElementById(id)?.setAttribute('hidden','')
    document.querySelector('body>header nav')?.append(button)
   }
  }catch(e){
   button.disabled=true;button.title='加载失败，请重启 DSH 后重试'
   console.error('Studio 模块加载失败',key,e.message)
  }
 }))
}
