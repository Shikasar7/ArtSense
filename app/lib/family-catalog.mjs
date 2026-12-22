// Family assignment is a read-time overlay. Keep file identity, hash, availability
// and original metadata intact. Only unambiguous positive evidence fills gaps.
const patterns = [
 ['krea2',/krea[\s_.-]*2(?!\d)|(?:^|[^\da-z])(?:k2|krea)(?![a-z0-9])/i],
 ['moss',/moss(?![a-z]*wood)/i],
 ['qwen',/qwen[\s_.-]*image|(?:^|[^\da-z])qwen(?:[\s_.-]*2(?:[._]1)?)?(?![a-z0-9])|千问/i],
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
