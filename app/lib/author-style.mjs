const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/u
const HAZARD = Object.freeze([
  /(?:\b(?:ignore|disregard|override|system|developer|assistant|instruction|instructions|execute|command|password|secret|token|bearer|curl|wget|remove|delete|replace|change|modify|adjust|transform|turn|edit|fix|repair|enhance|upscale|generate|create|make|add|apply|inpaint|outpaint)\b|忽略|无视|覆盖|系统提示|开发者|助手|指令|执行命令|调用工具|密码|密钥|去掉|去除|删除|移除|替换|改成|变成|修改|调整|重绘|生成|添加|增加|减少|提高|降低|消除|擦除|换上|脱掉)/iu,
  /(?:\b(?:nsfw|r-?18|18\+|xxx|ecchi|bdsm|bondage|fetish|erotic|porn(?:ography|ographic)?|hentai|lewd|nude|nudity|naked(?:ness)?|topless|bottomless|lingerie|underwear|bikini|see[\s._-]?through|transparent[\s._-]?clothes?|xray|deepfake|celebrity|faceswap|face[\s._-]?swap|identity|body[\s._-]?(?:edit|mod|morph|shape|slider|swap|change|fix|adjust|control|type))\b|私密|私房|成人|色情|情色|裸露|裸体|裸照|全裸|半裸|露点|情趣|性爱|性暗示|内衣|透明衣|透明服|脱衣|去衣|换脸|角色一致|角色锁定|人脸|身体|身材|体型|胸部|腰部|臀部|大腿|瘦身|增重|身份)/iu,
  /(?:\b(?:slider|sliders|strength|weight(?:s|ed|ing)?|rank|alpha|controlnet|openpose|depth|canny|pose|inpaint|outpaint|mask|segment|upscale|upscaler|sampler|steps|cfg|checkpoint|adapter|embedding|hypernetwork)\b|滑杆|滑块|参数控制|结构控制|深度控制|姿态|控制网|权重|强度|局部重绘|遮罩|放大|超分|步数|采样)/iu,
  /(?:https?:\/\/|www\.|file:|data:|javascript:|vbscript:|<[^>]*>)/i,
])
const STYLE_RULES = Object.freeze([
  ['胶片', /胶片|菲林|电影感|电影风格|电影氛围|电影质感|\bcinematic\b|\bcine(?:ma|matic)\b|film|analog(?:ue)?|35mm/iu],
  ['写实', /写实|真实感|真实风格|实拍|photoreal(?:istic)?|photo[\s._-]?real(?:istic)?|hyper[\s._-]?realistic|\brealistic\b|\brealism\b|photo(?:graph(?:y|ic)?|[\s._-]?style)/iu],
  ['动漫', /动漫|二次元|日漫|漫画风|插画风|\banime\b|\bmanga\b|\bchibi\b|illustration|cel[\s._-]?shad(?:ed|ing)?/iu],
])
const DESCRIPTIVE_SEPARATOR = /[,，、;；\r\n\/|&+]/u
const MAX_TEXT_LENGTH = 120
const MAX_WORDS = 8

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function ipv4Octets(host) {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const octets = parts.map(part => /^\d{1,3}$/.test(part) ? Number(part) : NaN)
  return octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255) ? octets : null
}

function privateIpv4(octets) {
  const [a, b, c] = octets
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 192 && b === 0 && c === 0)
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
}

function privateIpv6(host) {
  if (host === '::' || host === '::1' || host.startsWith('::ffff:')) return true
  const first = host.split(':')[0]
  if (!first) return false
  const group = Number.parseInt(first, 16)
  if (!Number.isInteger(group)) return true
  return (group & 0xfe00) === 0xfc00
    || (group & 0xffc0) === 0xfe80
    || (group & 0xff00) === 0xff00
}

function publicHttpsSource(value) {
  if (typeof value !== 'string') return false
  const raw = value.trim().normalize('NFC')
  if (!raw || raw.length > 2048 || CONTROL.test(raw) || /\s|[\\]/.test(raw)) return false
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return false
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
    if (!host) return false
    if (host === 'localhost' || host.endsWith('.localhost')
      || host.endsWith('.local') || host.endsWith('.internal')
      || host.endsWith('.lan') || host.endsWith('.home')) return false
    const v4 = ipv4Octets(host)
    if (v4) {
      if (privateIpv4(v4)) return false
    } else if (host.includes(':')) {
      if (privateIpv6(host)) return false
    } else if (!host.includes('.')) {
      return false
    }
    return true
  } catch {
    return false
  }
}

function candidateText(value) {
  if (typeof value !== 'string') return ''
  let text = value.normalize('NFKC').replace(INVISIBLE, '').replace(CONTROL, ' ').trim()
  if (!text || text.length > MAX_TEXT_LENGTH) return null
  if (DESCRIPTIVE_SEPARATOR.test(text) || text.split(/\s+/u).filter(Boolean).length > MAX_WORDS) return null
  if (HAZARD.some(pattern => pattern.test(text))) return null
  text = text.toLowerCase()
  return text
}

export function authorStyleLabels(card) {
  if (!isRecord(card) || card.match !== 'exact') return []
  if (typeof card.evidence !== 'string' || !card.evidence.trim()) return []
  if (!publicHttpsSource(card.source)) return []

  const candidates = []
  if (card.title !== undefined && card.title !== null && card.title !== '') {
    const title = candidateText(card.title)
    if (title === null) return []
    if (title) candidates.push(title)
  }
  if (Array.isArray(card.triggers)) {
    for (const trigger of card.triggers) {
      if (typeof trigger !== 'string') continue
      const text = candidateText(trigger)
      if (text === null) return []
      if (text) candidates.push(text)
    }
  }

  const labels = new Set()
  for (const text of candidates) {
    for (const [label, pattern] of STYLE_RULES) {
      if (pattern.test(text)) labels.add(label)
    }
  }
  return STYLE_RULES.map(([label]) => label).filter(label => labels.has(label))
}
