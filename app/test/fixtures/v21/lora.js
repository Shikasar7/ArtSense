const $=id=>document.getElementById(id)
function el(tag,text){const item=document.createElement(tag);if(text)item.textContent=text;return item}
let defaults=[],rows=[],files=[],edited=false,onChange=()=>{}
export function values(){
 if(!rows.length||!edited)return undefined
 return rows.map(({enabled,name,strength})=>({enabled,name,strength}))
}
function update(){
 $('loraCount').textContent=rows.filter(r=>r.enabled).length+' / '+rows.length+' 已启用'
 $('msg').textContent=''
 onChange()
}
function options(select,row){
 const query=$('loraQuery').value.toLowerCase().trim()
 const items=['None',...new Set([row.name,...files.filter(v=>v.toLowerCase().includes(query))].filter(v=>v!=='None'))]
 select.replaceChildren(...items.map(v=>new Option(v==='None'?'选择 LoRA…':v.replace(/\.safetensors$/i,''),v)))
 select.value=row.name
 select.title=row.name
}
function draw(){
 const box=$('loraList');box.replaceChildren()
 rows.forEach((r,i)=>{
  const {min,max}=defaults[i]
  const line=el('div'),top=el('div'),foot=el('div'),toggle=el('input'),select=el('select'),slider=el('input'),num=el('input')
  const index='LoRA '+(i+1)
  line.className='loraSlot';top.className=foot.className='row'
  toggle.type='checkbox';toggle.checked=r.enabled;toggle.setAttribute('aria-label','启用 '+index)
  select.setAttribute('aria-label',index+' 文件');options(select,r)
  slider.type='range';num.type='number'
  slider.step=num.step='0.01';num.min=min;num.max=max
  slider.min=Math.max(min,Math.min(-2,r.strength));slider.max=Math.min(max,Math.max(2,r.strength))
  slider.value=num.value=r.strength;num.title='模型强度 '+min+' 到 '+max
  slider.setAttribute('aria-label',index+' 强度滑块');num.setAttribute('aria-label',index+' 模型强度')
  function refresh(){
   toggle.disabled=r.name==='None';toggle.checked=r.enabled
   line.classList.toggle('enabled',r.enabled);foot.hidden=!r.enabled
   select.title=r.name
  }
  toggle.onchange=()=>{r.enabled=toggle.checked;edited=true;refresh();update()}
  select.onchange=()=>{r.enabled=select.value!=='None';r.name=r.enabled?select.value:defaults[i].name;options(select,r);edited=true;refresh();update()}
  slider.oninput=()=>{num.value=slider.value;r.strength=slider.valueAsNumber;edited=true;update()}
  num.oninput=()=>{
   r.strength=num.valueAsNumber;edited=true;update()
   if(Number.isFinite(r.strength)){
    slider.min=Math.max(min,Math.min(-2,r.strength));slider.max=Math.min(max,Math.max(2,r.strength));slider.value=r.strength
   }
  }
  top.append(el('small',String(i+1).padStart(2,'0')),select,toggle)
  foot.append(el('small','强度'),slider,num);line.append(top,foot);box.append(line);refresh()
 })
 update()
}
export function setLoras(template,saved){
 defaults=template?.loras||[]
 $('lora').hidden=!defaults.length
 $('loraQuery').value=''
 edited=!!saved
 rows=structuredClone(saved||defaults)
 if(rows.length!==defaults.length){rows=structuredClone(defaults);edited=false;draw();throw Error('插槽已变化，请重新选择 LoRA')}
 draw()
}
export function initLoras(api,changed){
 onChange=typeof changed==='function'?changed:()=>{}
 $('loraQuery').oninput=()=>document.querySelectorAll('#loraList select').forEach((sel,i)=>options(sel,rows[i]))
 $('loraReset').onclick=()=>setLoras({loras:defaults})
 const load=async()=>{
  $('loraInfo').textContent='正在读取 ComfyUI…'
  try{files=await api('loras');$('loraInfo').textContent=files.length+' 个文件 · 请匹配底模，CLIP 沿用模板';$('loraQuery').oninput()}
  catch{$('loraInfo').textContent='无法刷新列表，请检查 ComfyUI 连接'}
 }
 $('loraRefresh').onclick=load
}

