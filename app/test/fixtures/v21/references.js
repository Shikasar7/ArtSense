export function initReferences(api,dirty){
 const d=document.createElement('dialog')
 d.id='refs'
 d.innerHTML=`<div class="row"><h2>参考图</h2><button data-close>返回工作台</button></div>
 <p>选 1–4 张加入对话草稿，核对后再发送。不会自动生图或参与当前文生图工作流。</p>
 <div class="row choices"><select aria-label="素材类别"><option value="">全部分类</option></select><input type="search" placeholder="搜索名称、编号或英文关键词"><button data-load>本机选图</button><input type="file" hidden multiple accept="image/png,image/jpeg,image/webp"></div>
 <div class="refGrid"></div>
 <div class="row"><button data-prev>上一页</button><small data-page></small><button data-next>下一页</button></div>
 <div class="refTray"></div>
 <div class="row"><small role="status"></small><button data-clear>清空</button><button data-save>另存图片</button><button data-chat class="primary">加入对话草稿</button></div>
 <small>ギア · Anhao 衣装与姿势库 / lmy414 角色设定 / 女性之美图鉴。仅作个人非商业参考，请勿再分发。标注“预览”的图片分辨率有限。</small>`
 document.body.append(d)
 const find=q=>d.querySelector(q),grid=find('.refGrid'),tray=find('.refTray'),msg=find('[role=status]'),group=find('select'),search=find('[type=search]'),files=find('[type=file]')
 let library=[],page=0,loaded=false
 const selected=new Map()
 const tell=t=>msg.textContent=t
 function draw(){
  const terms=search.value.toLowerCase().trim().split(/\s+/)
  const list=library.filter(t=>(!group.value||t.group===group.value)&&terms.every(w=>[t.code,t.name,t.keywords,t.category,t.group].join(' ').toLowerCase().includes(w)))
  grid.replaceChildren();grid.scrollTop=0
  for(const item of list.slice(page*18,page*18+18)){
   const b=document.createElement('button'),img=new Image(),label=document.createElement('span')
   img.loading='lazy';img.src=item.url;img.alt=''
   label.textContent=(item.preview?'预览 · ':'')+item.name
   b.title=[item.code,item.category,item.name,item.credit].filter(Boolean).join(' · ')
   b.dataset.key=item.id;b.append(img,label)
   b.onclick=()=>selected.has(item.id)?remove(item.id):add(item)
   grid.append(b)
  }
  if(!list.length)grid.textContent='没有匹配的缓存素材。可直接拖入本机图片。'
  find('[data-page]').textContent=list.length+' 项 · '+(page+1)+' / '+Math.max(1,Math.ceil(list.length/18))
  find('[data-prev]').disabled=!page;find('[data-next]').disabled=(page+1)*18>=list.length
  update()
 }
 function update(){
  tray.replaceChildren()
  for(const b of grid.children)b.setAttribute('aria-pressed',String(selected.has(b.dataset.key)))
  for(const item of selected.values()){
   const b=document.createElement('button'),img=new Image()
   img.src=item.url;img.alt=item.name;b.title='移除 '+item.name
   b.append(img,document.createTextNode(item.role+' ×'));b.onclick=()=>remove(item.id);tray.append(b)
  }
  find('[data-save]').disabled=selected.size!==1
  find('[data-chat]').disabled=!selected.size||!window.studioAttach
  find('[data-clear]').disabled=!selected.size
  find('[data-chat]').textContent='加入对话草稿 · '+selected.size+'/4'
  tell(!window.studioAttach?(window.self===window.top?'请在 DSH 中加入对话':'请更新 Studio 桌面入口后重启 DSH'):'可直接拖入图片')
 }
 function remove(id){
  if(selected.get(id)?.file)URL.revokeObjectURL(selected.get(id).url)
  selected.delete(id);update()
 }
 function add(item){
  if(selected.has(item.id))return
  if(selected.size>=4)return tell('最多 4 张，已保留前 4 张')
  if(item.file){
   if(!/^image\/(png|jpeg|webp)$/.test(item.file.type)||item.file.size>20971520)return tell('仅支持 20 MB 以内的 PNG、JPEG、WebP')
   item={...item,url:URL.createObjectURL(item.file)}
  }
  selected.set(item.id,item);update()
 }
 function local(list){
  for(const file of list)add({file,id:'local:'+file.name+file.size+file.lastModified,name:file.name,role:'本机'})
 }
 async function blob(t){
  if(t.file)return t.file
  const r=await fetch(t.url,{redirect:'error'})
  if(!r.ok)throw Error('图片读取失败，请重新选择')
  const b=await r.blob()
  return b.slice(0,b.size,b.type.split(';')[0])
 }
 find('[data-close]').onclick=()=>d.close()
 find('[data-clear]').onclick=()=>{for(const id of selected.keys())remove(id)}
 find('[data-save]').onclick=async()=>{
  try{
   const a=document.createElement('a'),b=await blob([...selected.values()][0])
   a.href=URL.createObjectURL(b);a.download='Studio-reference.'+b.type.split('/')[1];a.click()
   setTimeout(()=>URL.revokeObjectURL(a.href),30000)
  }catch(e){tell(e.message)}
 }
 find('[data-chat]').onclick=async e=>{
  if(dirty())return tell('请先保存选片')
  if(!confirm('将所选图片添加到当前 DSH 对话草稿？切换面板可能清空工作台未保存的输入。'))return
  const button=e.currentTarget
  button.disabled=true
  try{
   const images=await Promise.all([...selected.values()].map(blob))
   await window.studioAttach(images)
   d.close()
  }catch(err){tell(err.message)}finally{button.disabled=!selected.size||!window.studioAttach}
 }
 find('[data-load]').onclick=()=>files.click()
 files.onchange=()=>{local(files.files);files.value=''}
 d.ondragover=e=>e.preventDefault()
 d.ondrop=e=>{e.preventDefault();local(e.dataTransfer.files)}
 search.oninput=group.onchange=()=>{page=0;draw()}
 find('[data-prev]').onclick=()=>{page--;draw()}
 find('[data-next]').onclick=()=>{page++;draw()}
 return {async open(...items){
  d.showModal()
  for(const t of items)add(t)
  if(!loaded){
   try{
    library=(await api('references')).map(t=>({...t,url:'reference?id='+encodeURIComponent(t.id)}))
    for(const k of new Set(library.map(t=>t.group)))group.add(new Option(k,k))
    loaded=true
   }catch(e){tell(e.message);return}
  }
  draw()
 }}
}
