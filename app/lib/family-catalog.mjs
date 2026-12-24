// Family assignment is a read-time overlay. Keep file identity, hash, availability
// and original metadata intact. Only unambiguous positive evidence fills gaps.
const patterns = [
 ['krea2',/krea[\s_.-]*2(?!\d)|(?:^|[^\da-z])(?:k2|krea)(?![a-z0-9])/i],
 ['moss',/moss(?![a-z]*wood)/i],
 // Qwen 不只出现在底模文件名里：CLIP 文本编码器与 VAE 也是 qwen 系。
 // 版本写法有 qwen3、qwen3.5、qwen3vl、qwen2.5-vl、qwen_image、qwen-image。
 // 左边界要求是独立标记（qwench / myqwen / qwenx 里 qwen 只是别的词的一部分，
 // 不能命中）；右侧只接受版本号或类型后缀，最后一个后缀之后必须是词边界，
 // 因此绝不会把紧跟的任意字母吞进匹配。
 ['qwen',/千问|(?:^|[^a-z0-9])qwen(?:[\s_.-]*(?:\d+(?:[._]\d+)*|vl|image|edit)){0,3}(?=$|[^a-z0-9])/i],
 // FLUX 的 VAE 是跨系列共享组件（moss 与 fibo2 模板都引用 flux2-vae）。只认
 // 「flux + 可选版本 + vae」；flux2-dev / flux_schnell 这类底模不匹配，也绝不
 // 牵连 krea2 / moss / qwen。
 ['flux',/(?:^|[^a-z0-9])flux(?:[\s_.-]*\d+(?:[._]\d+)?)?[\s_.-]*vae(?=$|[^a-z0-9])/i],
 ['fibo2',/fibo[\s_.-]*2(?!\d)/i],
 ['seedvr2',/seed[\s_.-]*vr[\s_.-]*2(?!\d)/i],
 ['minimax',/minimax[\s_.-]*h3/i],
]
export function familyHint(text) {
 if(typeof text!=='string')return ''
 const value=text.normalize('NFKC')
 const hits=patterns.filter(([,re])=>re.test(value))
 return hits.length===1?hits[0][0]:hits.length>1?'ambiguous':''
}
export function classifyModels(models){
 return models.map(model=>{
  if(!model||!['lora','base'].includes(model.kind))return model
  const named=familyHint(model.name)
  if(model.kind==='base'&&named==='seedvr2')return {...model,family:'seedvr2',role:'upscaler',familyEvidence:'name'}
  if(model.family&&model.family!=='unknown')return model
  const card=model.authorCard
  const author=card?.match==='exact'?familyHint([card.title,card.version].join(' ')):''
  const hint=named||author
  if(!hint||hint==='ambiguous'||(author&&named&&author!==named))return model
  return {...model,family:hint,familyEvidence:named?'name':'author'}
 })
}
