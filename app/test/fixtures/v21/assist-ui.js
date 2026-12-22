const $=id=>document.getElementById(id)
function el(tag,text,cls){
 const e=document.createElement(tag)
 if(text)e.textContent=text
 if(cls)e.className=cls
 return e
}
function button(label,fn,cls){const b=el('button',label,cls);b.onclick=fn;return b}
function options(select,all,items){
 select.replaceChildren(new Option(all,''))
 for(const item of items)select.add(new Option(item,item))
}
export function initAssist(api,catalog,submitOne,references){
 const prompt=$('prompt')
 const tools=el('div',null,'actions')
 const atlas=el('section');atlas.id='atlas';atlas.hidden=true
 $('canvas').after(atlas)
 const selected=new Map()
 const heading=el('div',null,'row')
 const close=()=>{atlas.hidden=true;$('canvas').hidden=document.querySelector?.('main')?.classList?.contains?.('gallery')===true}
 heading.append(el('h2','外观图鉴'),button('返回画布',close))
 const filters=el('div',null,'filters')
 const domain=el('select'),cat=el('select'),query=el('input')
 domain.setAttribute('aria-label','图鉴领域');cat.setAttribute('aria-label','图鉴分类');query.type='search';query.placeholder='搜索中英文名称、编号'
 filters.append(domain,cat,query)
 const grid=el('div',null,'tiles'),picks=el('div',null,'picks'),count=el('small'),footer=el('div',null,'row')
 let groups,page=0,version=0,timer
 const prev=button('上一页',()=>load(page-1)),next=button('下一页',()=>load(page+1))
 footer.append(prev,count,next)
 const toolbar=el('div',null,'row')
 const lang=el('select');lang.add(new Option('中文','name'));lang.add(new Option('English','en'));lang.setAttribute('aria-label','图鉴插入语言')
 const write=button('加入提示词',()=>{
  const terms=[...selected.values()].map(t=>t[lang.value]||t.name)
  const exists=new Set(prompt.value.split(/[,，]/).map(v=>v.trim()))
  const fresh=terms.filter(v=>!exists.has(v))
  if(fresh.length)prompt.value+=(prompt.value.trim()?', ':'')+fresh.join(', ')
  prompt.dispatchEvent(new Event('input'));close();prompt.focus()
 },'primary')
 toolbar.append(lang,button('清空选择',()=>{selected.clear();update()}),write)
 if(references)toolbar.append(button('作参考',async()=>{
  const images=[]
  for(const b of grid.children){
   const t=selected.get(b.dataset.id),c=b.querySelector('canvas')
   if(!t||!c||!c.dataset.ready)continue
   images.push({id:'atlas:'+t.id,name:t.name,role:'角色',preview:true,file:await new Promise(resolve=>c.toBlob(resolve))})
  }
  if(!images.length||images.length!==selected.size)return alert('请只选择当前页已加载的图鉴，最多 4 张')
  references.open(...images)
 }))
 const credits=el('small','来源：女性之美 · 女性角色外观图鉴 contributors · CC BY-NC 4.0，非商业使用。此处为图版局部预览。')
 atlas.append(heading,filters,picks,toolbar,grid,footer,credits)
 function update(){
  picks.replaceChildren(...[...selected.values()].map(t=>button(t.name+' ×',()=>{selected.delete(t.id);update()},'on')))
  for(const b of grid.children)b.setAttribute('aria-pressed',String(selected.has(b.dataset.id)))
  write.disabled=!selected.size;write.textContent='加入提示词'+(selected.size?' · '+selected.size:'')
 }
 if(catalog.cards){
  const block=el('details',null,'cardBox'),controls=el('div',null,'row'),choices=el('div',null,'mixChoices')
  const saved=el('select'),name=el('input'),status=el('small')
  status.setAttribute('role','status')
  saved.setAttribute('aria-label','已存角色卡');name.placeholder='角色卡名称';name.maxLength=48
  let previous=null,waiting=false
  const ids=()=>[...selected.keys()]
  function replace(items){
   previous=[...selected.values()]
   selected.clear();items.forEach(t=>selected.set(t.id,t));update();undo.disabled=false
  }
  function action(label,fn){
   return button(label,async()=>{
    if(waiting)return
    waiting=true;status.textContent='处理中…'
    try{status.textContent=await fn()}catch(e){status.textContent=e.message}finally{waiting=false}
   })
  }
  async function refresh(){
   const list=await api('cards')
   options(saved,'我的角色卡 · '+list.length,[])
   for(const c of list)saved.add(new Option(c.name+' · '+c.ids.length+' 项',c.id))
  }
  const save=action('另存角色卡',async()=>{
   const c=await api('cards',{name:name.value,ids:ids()})
   await refresh();saved.value=c.id;name.value=''
   return '已保存「'+c.name+'」'
  })
  const restore=action('载入',async()=>{
   if(!saved.value)throw Error('请先选择角色卡')
   replace(await api('cards?id='+encodeURIComponent(saved.value)))
   return '已载入所选特征，点击「加入提示词」使用'
  })
  controls.append(saved,restore,name,save)
  if(catalog.cardEdit){
   const rename=action('改名',async()=>{
    if(!saved.value||!name.value.trim())throw Error('请选择角色卡并输入新名称')
    const c=await api('cards',{action:'rename',id:saved.value,name:name.value})
    await refresh();saved.value=c.id;name.value='';return '已改名'
   })
   const remove=action('删除',async()=>{
    if(!saved.value)throw Error('请选择角色卡')
    if(!confirm('删除角色卡「'+saved.selectedOptions[0].text+'」？已生成的作品保留。'))return '已取消'
    await api('cards',{action:'remove',id:saved.value});await refresh();return '已删除'
   })
   controls.append(rename,remove)
  }
  const opts=[]
  for(const [value,text] of Object.entries({hair:'发型',outfit:'穿搭',detail:'配饰',scene:'场景',shot:'镜头'})){
   const label=el('label',text),box=el('input')
   box.type='checkbox';box.value=value;box.checked=['outfit','scene','shot'].includes(value)
   label.prepend(box);choices.append(label);opts.push(box)
  }
  const roll=action('随机搭配',async()=>{
   const change=opts.filter(b=>b.checked).map(b=>b.value)
   const items=await api('mix',{ids:ids(),change})
   replace(items)
   return '已更新选择，原提示词未改动'
  })
  const undo=button('撤销',()=>{if(!waiting&&previous){replace(previous);previous=null;undo.disabled=true;status.textContent='已恢复上次选择'}})
  undo.disabled=true
  choices.append(roll,undo)
  block.append(el('summary','角色卡与随机搭配'),controls,el('small','只随机勾选的类别，保留其他特征'),choices,status)
  heading.after(block)
  refresh().catch(e=>status.textContent=e.message)
 }
 function setCats(){options(cat,'全部分类',domain.value?groups.find(([d])=>domain.value===d)[1]:[]);cat.disabled=!domain.value}
 async function load(n=0){
  const token=++version
  try{
   const data=await api('browse?'+new URLSearchParams({domain:domain.value,category:cat.value,q:query.value,page:n}))
   if(token!==version)return
   if(!groups){groups=data.groups;options(domain,'全部领域',groups.map(g=>g[0]));setCats()}
   page=data.page
   count.textContent=data.count+' 项 · '+(page+1)+' / '+Math.max(1,Math.ceil(data.count/20))
   prev.disabled=!page;next.disabled=(page+1)*20>=data.count
   const sheets=new Map()
   grid.replaceChildren()
   for(const t of data.items){
    const b=button('',()=>{if(selected.has(t.id))selected.delete(t.id);else selected.set(t.id,t);update()})
    b.dataset.id=t.id;b.title=t.en+' · '+t.category
    const c=el('canvas');c.width=240;c.height=240
    b.append(c,el('span',t.name));grid.append(b)
    const v=t.visual
    if(!v)continue
    if(!sheets.has(v.board)){
     const img=new Image()
     img.src='sheet?id='+encodeURIComponent(v.board)
     sheets.set(v.board,img.decode().then(()=>img))
    }
    sheets.get(v.board).then(img=>{
     if(token!==version)return
     const w=img.naturalWidth/v.columns,h=img.naturalHeight/v.rows
     const r=v.crop||{x:w*v.column,y:h*v.row,width:w,height:h}
     const scale=Math.min(240/r.width,240/r.height)
     const dw=r.width*scale,dh=r.height*scale
     c.getContext('2d').drawImage(img,r.x,r.y,r.width,r.height,(240-dw)/2,(240-dh)/2,dw,dh);c.dataset.ready="1"
    }).catch(()=>c.replaceWith(el('small','暂无预览')))
   }
   if(!data.count)grid.append(el('p','无匹配条目'))
   update()
  }catch(e){count.textContent=e.message}
 }
 domain.onchange=()=>{setCats();load()};cat.onchange=()=>load()
 query.oninput=()=>{clearTimeout(timer);timer=setTimeout(()=>load(),220)}
 const open=button('浏览图鉴',()=>{atlas.hidden=false;$('canvas').hidden=true;load(page);atlas.scrollIntoView({block:'start'})})
 if(catalog.sources.includes('atlas')){
  tools.append(open)
  $('atlasTools').append(button('打开图鉴与角色卡',open.onclick,'primary'))
 }
 $('library').addEventListener('click',close);$('create').addEventListener('click',close)
 const edit=el('details');edit.id='polish'
 const select=el('select');select.setAttribute('aria-label','扩写方式')
 select.add(new Option('快速扩写','fast'))
 for(const p of catalog.presets)select.add(new Option(p.label,p.id))
 const notice=el('small','点击扩写会将上方提示词和精简写作规则经 Magpie 发给 Open Design DeepSeek。不会发送图片或自动生图。')
 const status=el('small'),draft=el('textarea');draft.rows=5;draft.hidden=true;draft.setAttribute('aria-label','扩写草稿')
 const use=button('采用草稿',()=>{backup=prompt.value;prompt.value=draft.value;prompt.dispatchEvent(new Event('input'));undo.hidden=false;status.textContent='已采用，可撤销'})
 const undo=button('撤销替换',()=>{prompt.value=backup;prompt.dispatchEvent(new Event('input'));undo.hidden=true;status.textContent='已恢复原词'})
 let backup=''
 undo.hidden=use.hidden=true
 const cached=draftCache(api)
 let controller
 const cancel=button('停止等待',()=>controller?.abort())
 const fresh=button('重新扩写',()=>expand(true))
 const generate=button('采用并生成 1 张',()=>{
  if($('go').disabled||!draft.value.trim()){status.textContent='请检查连接、工作流和草稿';return}
  use.onclick();submitOne()
 })
 cancel.hidden=fresh.hidden=generate.hidden=true
 const run=button('扩写草稿',()=>expand(false),'primary')
 async function expand(force){
  if(controller)return
  if(!prompt.value.trim()){status.textContent='请先输入画面描述';return}
  if(!draft.hidden&&draft.value!==draft.defaultValue&&!confirm('替换手动修改过的草稿？'))return
  const start=Date.now()
  const tick=()=>{status.textContent='DeepSeek 扩写中 · '+Math.floor((Date.now()-start)/1000)+' 秒'}
  controller=new AbortController()
  tick();const interval=setInterval(tick,1000);run.disabled=fresh.disabled=generate.disabled=use.disabled=select.disabled=true;cancel.hidden=false
  try{
   const result=await cached({mode:select.value,text:prompt.value,lang:$('lang').value,target:$('model').value.includes('moss')?'moss':'k2'},controller.signal,force)
   draft.defaultValue=draft.value=result.output;draft.hidden=use.hidden=fresh.hidden=generate.hidden=false
   line.scrollIntoView?.({block:'nearest'})
   status.textContent=result.reused?'已复用本页草稿，未请求模型':'耗时 '+((Date.now()-start)/1000).toFixed(1)+' 秒 · 请核对后采用'
  }catch(e){status.textContent=controller.signal.aborted?'已停止等待，已发出的请求可能仍在处理':e.message}
  finally{clearInterval(interval);controller=null;cancel.hidden=true;run.disabled=fresh.disabled=generate.disabled=use.disabled=select.disabled=false}
 }
 const line=el('div',null,'row');line.append(use,undo,generate)
 edit.append(el('summary','AI 扩写 · 可选'),select,notice,run,cancel,fresh,status,draft,line)
 tools.append(button('AI 扩写',()=>{edit.open=!edit.open;if(edit.open)edit.scrollIntoView({block:'nearest'})}))
 prompt.parentElement.after(tools,edit)
}

export function draftCache(api,clock=Date.now){
 const cache=new Map()
 return async (input,signal,force=false)=>{
  const body={...input,text:input.text.trim()}
  const key=JSON.stringify([body.text,body.mode,body.lang,body.target])
  const hit=cache.get(key)
  if(!force&&hit&&clock()-hit.time<600000)return {...hit.value,reused:true}
  const result=await api('polish',body,signal)
  if(!signal?.aborted&&result.output?.trim()){
   cache.delete(key)
   cache.set(key,{value:result,time:clock()})
   if(cache.size>12)cache.delete(cache.keys().next().value)
  }
  return result
 }
}
