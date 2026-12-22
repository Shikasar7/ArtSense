import { isOrdinaryLora } from './decision-engine.mjs'

const MAX_RESULTS = 12
const MAX_PROMPT_LENGTH = 16000
const MAX_KEYWORDS = 128
const MIN_REJECTED_RELEVANCE = 0.65
const CROSS_PROJECT_MAX_SCORE = 0.85
const CROSS_PROJECT_WEAK_MAX = 0.55
const STRENGTH_MIN = -20
const STRENGTH_MAX = 20
const EPSILON = 1e-9

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u
const CONTROL_SPACE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/gu
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/gu
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//iu
const FAMILY_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/
const INSTRUCTION_LIKE = /(?:\b(?:ignore|disregard|override|system|developer|assistant|instruction|execute|command|tool|password|secret|token|bearer|curl|wget)\b|忽略|无视|覆盖|系统提示|开发者|助手|指令|执行命令|调用工具|密码|密钥)/iu
const SAMPLER_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._+()-]{0,79}$/u
const ACCELERATOR_ROLE = /加速|accelerator/iu
const ACCELERATOR_NAME = /(^|[^a-z0-9])(accelerat(?:or|ed|ion)|4step|four[-_ ]?step|4[-_ ]?step|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill(?:ed)?|speed[-_ ]?lora)(?=$|[^a-z0-9])|加速/iu
const TECHNICAL_BASE = /(?:controlnet|control\s*net|depth|canny|openpose|\bpose\b|inpaint|outpaint|upscale|seedvr|\bvideo\b|\bedit(?:or|ing)?\b|修复|放大|视频|控制|姿态|结构|一致性|identity)/iu
const NEGATION_PREFIX = /(?:(?:不要|不用|不加|不添加|不追加|不使用|不启用|禁用|关闭|排除|避免|去掉|拒绝|排斥|不需要|不建议|不推荐|不想(?:要)?|无需|无须|没有|无|别用|别加|非(?!常))|(?<![a-z0-9])(?:without|no|never|avoid|exclude|disable|skip|do\s+not|don['’]t|free\s+of|not(?!\s+only\b))(?![a-z0-9]))[^,，。.!?！？;；\n]{0,24}$/iu

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const normalizeText = value => typeof value === 'string' ? value.trim().normalize('NFC') : ''
const normalizeLower = value => normalizeText(value).toLowerCase()

function normalizeZero(value) {
  return Object.is(value, -0) ? 0 : value
}

function roundScore(value) {
  const bounded = Math.max(0, Math.min(1, value))
  return normalizeZero(Math.round(bounded * 1e6) / 1e6)
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? normalizeZero(value) : null
}

function safeId(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text || text.length > 160 || CONTROL.test(text) || /[\\/]/.test(text) || text === '.' || text === '..') return ''
  return text
}

function normalizeAnalysisText(value) {
  if (typeof value !== 'string') return ''
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(INVISIBLE, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_SPACE, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim()
}

function englishPattern(source) {
  return new RegExp(`(?<![a-z0-9])(?:${source})(?![a-z0-9])`, 'giu')
}

function chinesePattern(source) {
  return new RegExp(`(?:${source})`, 'giu')
}

function makeRule(id, zhSource, enSource, extra = {}) {
  return {
    id,
    patterns: [chinesePattern(zhSource), englishPattern(enSource)],
    ...extra,
  }
}

function makeSubject(id, category, generic, zhSource, enSource) {
  return makeRule(id, zhSource, enSource, { category, generic })
}

const LABEL_RULES = Object.freeze([
  makeRule(
    '胶片',
    '胶片|菲林|电影感|电影氛围|电影风格|电影质感|电影色调|银幕|叙事感|故事感|电影',
    'film|cinematic|cinema|movie|35mm|analog|analogue|vintage film|film look',
  ),
  makeRule(
    '写实',
    '写实|真实感|真实风格|实拍|照片级|自然摄影|人像摄影|摄影风格',
    'photorealistic|photo realistic|realistic|realism|hyperrealistic|photography|photographic|real photo|natural photo',
  ),
  makeRule(
    '人物',
    '人像|肖像|写真|人物|模特|女性|男性|女孩|男孩|少女|少年|女人|男人|女士|男士|头像|半身像|半身|自拍|角色|脸|面部|人物形象',
    'portrait|headshot|selfie|person|people|woman|women|man|men|girl|boy|female|male|model|face|facial|character',
  ),
  makeRule(
    '服饰',
    '服饰|服装|时装|穿搭|时尚|造型|走秀|汉服|旗袍|和服|洛丽塔|西装|婚纱|连衣裙|裙装|外套|制服|鞋|帽|配饰|街拍穿搭',
    'fashion|outfit|outfits|couture|runway|editorial|garment|dress|clothing|clothes|coat|suit|qipao|hanfu|kimono|lolita|uniform|wedding dress|streetwear|styling|shoes|hat|accessory',
  ),
  makeRule(
    '动漫',
    '动漫|二次元|漫画|插画|日漫|国漫|动画|赛璐璐',
    'anime|manga|chibi|illustration|illustrated|cel shaded|cel shading',
  ),
  makeRule(
    '风景',
    '风景|风光|山水|自然景观|景色|景观|海景|森林|雪山|草原|沙漠|日出|日落|湖泊|河流|瀑布|星空|夜空|海滩|山脉|云海|田野|花海|户外',
    'landscape|scenery|scenic|mountain|mountains|forest|beach|ocean|sea|lake|river|waterfall|desert|sunset|sunrise|night sky|starry sky|field|wilderness|outdoors|nature',
  ),
  makeRule(
    '静物',
    '静物|产品摄影|商品图|产品图|美食|食物|花卉|花束|水果|器皿|桌面摆拍',
    'still life|product photography|product shot|product photo|food|flower|flowers|bouquet|fruit|tabletop',
  ),
])

const SUBJECT_RULES = Object.freeze([
  makeSubject('person', 'person', true, '人像|人物|肖像|写真|模特|头像|半身像|半身|自拍|角色|面孔|面容|脸部', 'portrait|headshots?|selfies?|persons?|people|models?|characters?|faces?|facial'),
  makeSubject('woman', 'person', false, '女性|女人|女孩|少女|女士|姑娘|新娘|女仆|女学生|女主|美女|闺蜜', 'woman|women|girls?|female|lad(?:y|ies)|bride|maid|schoolgirl|heroine'),
  makeSubject('man', 'person', false, '男性|男人|男孩|少年|男士|先生|新郎|男仆|男学生|男主|帅哥', 'men|man|boys?|male|gentleman|groom|schoolboy|hero'),
  makeSubject('animal', 'animal', true, '动物|宠物|野生动物|鸟兽', 'animals?|pets?|wildlife|creatures?'),
  makeSubject('cat', 'animal', false, '猫咪|小猫|橘猫|黑猫|白猫|猫(?!眼|步|腻|粮)', 'cats?|kittens?'),
  makeSubject('dog', 'animal', false, '狗狗|小狗|犬|柴犬|金毛|(?<!热)狗', 'dogs?|pupp(?:y|ies)'),
  makeSubject('bird', 'animal', false, '小鸟|飞鸟|鹰|猫头鹰|鸟(?!瞰)', 'birds?|eagles?|owls?'),
  makeSubject('horse', 'animal', false, '骏马|白马|黑马|马匹|马儿|马群|马术|马(?!卡龙|赛克|上|路|桶|达|来|尾|甲|戏)', 'horses?'),
  makeSubject('dragon', 'animal', false, '巨龙|东方龙|西方龙|龙(?!袍|纹|凤|虾|眼|井|舟|骨)', 'dragons?'),
  makeSubject('wolf', 'animal', false, '狼', 'wol(?:f|ves)'),
  makeSubject('fox', 'animal', false, '狐狸', 'fox(?:es)?'),
  makeSubject('bear', 'animal', false, '熊', 'bears?'),
  makeSubject('tiger', 'animal', false, '虎|老虎', 'tigers?'),
  makeSubject('lion', 'animal', false, '狮子', 'lions?'),
  makeSubject('deer', 'animal', false, '鹿|麋鹿', 'deer'),
  makeSubject('rabbit', 'animal', false, '兔子|兔|白兔', 'rabbits?|bunn(?:y|ies)'),
  makeSubject('fish', 'animal', false, '金鱼|锦鲤|鱼(?!眼|尾纹)', 'fish|koi'),
  makeSubject('insect', 'animal', false, '昆虫|蝴蝶|蜜蜂|蜻蜓', 'insects?|butterfl(?:y|ies)|bees?|dragonfl(?:y|ies)'),
  makeSubject('landscape', 'landscape', true, '风景|风光|山水|自然景观|景色|景观|户外|野外', 'landscapes?|scenery|scenic|outdoors?|nature|wilderness'),
  makeSubject('mountain', 'landscape', false, '山|山脉|雪山|山峰|山景|群山|峡谷|悬崖', 'mountains?|peaks?|alps|canyon|cliff'),
  makeSubject('forest', 'landscape', false, '森林|树林|丛林|竹林|枫林', 'forests?|woods|jungle|bamboo forest'),
  makeSubject('sea', 'landscape', false, '海滩|海边|海景|海洋|大海|沙滩|海岸|海岛', 'beach(?:es)?|oceans?|seas?|coast(?:line)?|seaside|island'),
  makeSubject('water', 'landscape', false, '湖泊|湖|河流|小河|溪流|瀑布|池塘', 'lakes?|rivers?|streams?|waterfalls?|ponds?'),
  makeSubject('desert', 'landscape', false, '沙漠|荒漠|戈壁', 'deserts?|dunes?'),
  makeSubject('sunset', 'landscape', false, '日落|夕阳|黄昏|晚霞', 'sunset|dusk|twilight'),
  makeSubject('sunrise', 'landscape', false, '日出|朝阳|晨光', 'sunrise|dawn|morning glow'),
  makeSubject('snow', 'landscape', false, '雪景|雪地|雪山|积雪', 'snow(?:y)?|snowfall|snowland'),
  makeSubject('night', 'landscape', false, '夜空|星空|银河|夜景|星轨', 'night sky|starry sky|starry night|milky way|nightscape|star trails?'),
  makeSubject('flowerfield', 'landscape', false, '花海|花田', 'flower fields?|fields? of flowers'),
  makeSubject('architecture', 'architecture', true, '建筑|建筑物|城市|街景|街道|室内|房间|空间', 'architecture|buildings?|city|cities|cityscapes?|streets?|interiors?|rooms?'),
  makeSubject('city', 'architecture', false, '城市|都市|街景|街道|高楼|摩天楼', 'city|cities|cityscape|street|downtown|skyline|skyscrapers?'),
  makeSubject('interior', 'architecture', false, '室内|房间|卧室|客厅|厨房|书房|浴室|咖啡馆|教室', 'interior|room|bedroom|living room|kitchen|study|bathroom|cafe|café|classroom'),
  makeSubject('landmark', 'architecture', false, '教堂|城堡|宫殿|寺庙|塔(?!罗)|桥|桥梁|灯塔', 'church|cathedral|castle|palace|temple|tower|lighthouse|bridges?'),
  makeSubject('stilllife', 'stilllife', true, '静物|产品|商品|物品|桌面摆拍|摆拍', 'still life|products?|objects?|tabletop'),
  makeSubject('food', 'stilllife', false, '美食|食物|料理|蛋糕|甜点|面包|咖啡|茶|水果|冰淇淋', 'food|meal|cuisine|desserts?|cakes?|bread|coffee|tea|fruit|ice cream'),
  makeSubject('flower', 'stilllife', false, '花卉|花束|花瓶|鲜花|花朵|玫瑰|牡丹|莲花|菊花|樱花|荷花|兰花|向日葵|花(?!纹|色|样|哨|心|式|费|期|瓷)', 'flowers?|bouquet|vase|rose|roses|peony|lotus'),
  makeSubject('product', 'stilllife', false, '产品|商品|手表|首饰|香水|鞋|包|化妆品|瓶子|茶壶|茶具|瓷器|陶瓷|青花瓷|陶器|摆件', 'product|watch|jewelry|perfume|shoes?|bag|cosmetics?|bottle|teapot|tea set|porcelain|ceramic|vase|ornament'),
  makeSubject('vehicle', 'vehicle', true, '车辆|交通工具|载具', 'vehicles?|transport'),
  makeSubject('car', 'vehicle', false, '汽车|跑车|轿车|越野车', 'cars?|sports car|sedan|suv'),
  makeSubject('motorcycle', 'vehicle', false, '摩托|摩托车|机车', 'motorcycles?|motorbike'),
  makeSubject('train', 'vehicle', false, '火车|列车|地铁', 'trains?|subway|metro'),
  makeSubject('plane', 'vehicle', false, '飞机|客机|战斗机|直升机', 'airplanes?|planes?|aircraft|jets?|helicopters?'),
  makeSubject('boat', 'vehicle', false, '船|帆船|游艇|轮船', 'boats?|ships?|yachts?|sailboats?'),
])

const HINT_RULES = Object.freeze([
  makeRule('cinematic-lighting', '电影光效|电影感光|电影布光|戏剧光', 'cinematic light(?:ing)?|dramatic light(?:ing)?', { phrase: 'cinematic lighting' }),
  makeRule('soft-light', '柔光|柔和光(?:线|影)?|柔光箱', 'soft light(?:ing)?', { phrase: 'soft light', conflicts: ['hard-light'] }),
  makeRule('hard-light', '硬光|强直射光', 'hard light(?:ing)?', { phrase: 'hard light', conflicts: ['soft-light'] }),
  makeRule('natural-light', '自然光(?:线)?|日光', 'natural light(?:ing)?', { phrase: 'natural light' }),
  makeRule('studio-lighting', '棚拍光|影棚光|摄影棚光', 'studio light(?:ing)?', { phrase: 'studio lighting' }),
  makeRule('rim-light', '轮廓光|边缘光', 'rim light(?:ing)?', { phrase: 'rim light' }),
  makeRule('backlighting', '逆光|背光', 'backlight(?:ing)?|backlit', { phrase: 'backlighting' }),
  makeRule('golden-hour', '黄金时刻|金色时刻', 'golden hour', { phrase: 'golden hour light' }),
  makeRule('low-key', '低调光|暗调光', 'low[\\s-]?key light(?:ing)?', { phrase: 'low key lighting', conflicts: ['high-key'] }),
  makeRule('high-key', '高调光', 'high[\\s-]?key light(?:ing)?', { phrase: 'high key lighting', conflicts: ['low-key'] }),
  makeRule('diffused-light', '漫射光|散射光|柔散射光', 'diffused light(?:ing)?', { phrase: 'diffused lighting' }),
  makeRule('high-contrast', '高对比(?:度)?|强对比', 'high[\\s-]?contrast', { phrase: 'high contrast' }),
  makeRule('neon-lighting', '霓虹灯|霓虹光', 'neon light(?:ing)?', { phrase: 'neon lighting' }),
  makeRule('warm-tones', '暖色调|暖色系', 'warm (?:tone|tones|color|colors|colour|colours|palette)', { phrase: 'warm tones', conflicts: ['cool-tones'] }),
  makeRule('cool-tones', '冷色调|冷色系', 'cool (?:tone|tones|color|colors|colour|colours|palette)', { phrase: 'cool tones', conflicts: ['warm-tones'] }),
  makeRule('muted-colors', '低饱和(?:度)?|莫兰迪色', 'muted (?:color|colors|colour|colours|palette)', { phrase: 'muted colors' }),
  makeRule('pastel-colors', '马卡龙色|粉彩色|柔和色彩', 'pastel (?:color|colors|colour|colours|palette)', { phrase: 'pastel colors' }),
  makeRule('film-grain', '胶片颗粒|菲林颗粒|颗粒感', 'film grain|grainy', { phrase: 'film grain' }),
  makeRule('film-look', '胶片感|胶片风', 'film look|analog look', { phrase: 'film look' }),
  makeRule('anime-style', '动漫风|二次元风|日漫风', 'anime style', { phrase: 'anime style', conflicts: ['photorealistic-style'], labelConflicts: ['写实'] }),
  makeRule('photorealistic-style', '写实风|照片级写实', 'photorealistic style|realistic photo style', { phrase: 'photorealistic style', conflicts: ['anime-style'], labelConflicts: ['动漫'] }),
  makeRule('fashion-editorial-style', '时尚大片|时装大片|杂志大片', 'fashion editorial(?: style)?', { phrase: 'fashion editorial style' }),
  makeRule('watercolor-style', '水彩', 'watercolou?r', { phrase: 'watercolor style', conflicts: ['oil-painting-style'] }),
  makeRule('oil-painting-style', '油画', 'oil painting', { phrase: 'oil painting style', conflicts: ['watercolor-style'] }),
  makeRule('minimalist-style', '极简风|简约风', 'minimalist style', { phrase: 'minimalist style' }),
  makeRule('vintage-style', '复古风|怀旧风', 'vintage style|retro style', { phrase: 'vintage style' }),
  makeRule('teal-orange', '青橙色调|青橙', 'teal (?:and )?orange', { phrase: 'teal and orange' }),
  makeRule('shallow-dof', '浅景深|大光圈|背景虚化', 'shallow depth of field|bokeh', { phrase: 'shallow depth of field', conflicts: ['deep-focus'] }),
  makeRule('deep-focus', '深景深', 'deep focus', { phrase: 'deep focus', conflicts: ['shallow-dof'] }),
  makeRule('rule-of-thirds', '三分法|三分构图', 'rule of thirds', { phrase: 'rule of thirds' }),
  makeRule('symmetrical-composition', '对称构图|中心对称', 'symmetrical composition|symmetrical framing', { phrase: 'symmetrical composition' }),
  makeRule('minimal-composition', '极简构图|留白|简洁构图', 'minimal(?:ist)? composition|negative space', { phrase: 'minimal composition' }),
  makeRule('close-up', '特写|近景', 'close[\\s-]?up', { phrase: 'close-up framing', conflicts: ['wide-shot'] }),
  makeRule('wide-shot', '远景|全景|广角', 'wide shot|wide angle', { phrase: 'wide shot', conflicts: ['close-up'] }),
])

const SUBJECT_BY_ID = new Map(SUBJECT_RULES.map(rule => [rule.id, rule]))
const HINT_BY_ID = new Map(HINT_RULES.map(rule => [rule.id, rule]))
const LABEL_CONFLICTS = Object.freeze([
  ['胶片', '动漫'],
  ['写实', '动漫'],
])
const CROSS_PROJECT_SIGNAL_LABELS = new Set(['胶片', '写实', '服饰', '动漫', '风景', '静物'])

const STOP_EN = new Set([
  'masterpiece', 'best', 'quality', 'high', 'highly', 'ultra', 'detailed', 'detail',
  'beautiful', 'pretty', 'good', 'great', 'nice', 'amazing', 'stunning', 'aesthetic',
  'perfect', 'optimal', 'premium', 'excellent', 'polished',
  'visual', 'design', 'creative', 'generate', 'generation', 'render', 'rendering',
  'image', 'picture', 'art', 'artwork', 'style', 'styles', 'light', 'lighting',
  'composition', 'color', 'colors', 'colour', 'colours', 'background', 'clean',
  'simple', 'soft', 'hard', 'bright', 'dark', 'warm', 'cool', 'natural', 'sharp',
  'clear', 'vivid', 'rich', 'fine', 'realistic', 'photo', 'photograph', 'photography',
  'cinematic', 'film', 'movie', 'anime', 'manga', 'portrait', 'fashion', 'landscape',
  'model', 'person', 'people', 'woman', 'man', 'girl', 'boy', 'face', 'body',
  'scene', 'subject', 'object', 'thing', 'with', 'without', 'and', 'the', 'for',
  'from', 'very', 'more', 'most', 'into', 'over', 'under', 'this', 'that', 'these',
  'those', 'have', 'has', 'are', 'was', 'were', 'will', 'should', 'could', 'would',
  'one', 'two', 'some', 'any', 'all', 'plain', 'solid', 'blank', 'empty', 'colored',
  'white', 'black', 'red', 'blue', 'green', 'yellow', 'purple', 'pink', 'orange',
  'gray', 'grey', 'brown', 'beige', 'gold', 'golden', 'silver', 'colour',
])

const STOP_ZH = new Set([
  '高清', '超清', '杰作', '大师', '作品', '质量', '精致', '漂亮', '美丽', '好看',
  '完美', '最佳', '最优', '优质', '顶级', '极品', '高级感', '超精细', '清晰度',
  '分辨率', '画质', '鲜艳', '绚丽', '华丽', '优雅', '大气', '唯美', '梦幻', '简约',
  '现代', '细致', '逼真', '高品质', '高画质', '最高质量', '最佳质量', '超高质量',
  '画面干净', '细节丰富', '色彩鲜艳', '构图精美', '质量高',
  '自然', '真实', '写实', '胶片', '电影', '动漫', '二次元', '漫画', '插画', '人物',
  '人像', '肖像', '服饰', '服装', '时装', '时尚', '风景', '风光', '静物', '产品',
  '商品', '美食', '食物', '光影', '光线', '灯光', '色彩', '颜色', '构图', '背景',
  '主体', '内容', '场景', '环境', '设计', '艺术', '视觉', '美感', '高级', '极简',
  '复古', '柔和', '明亮', '清晰', '干净', '简洁', '丰富', '生动', '细腻', '温暖',
  '冷色', '暖色', '对比', '层次', '空间', '角度', '镜头', '氛围', '细节', '画面',
  '图像', '图片', '照片', '摄影', '拍摄', '生成', '制作', '创作', '效果', '风格',
  '质感', '氛围感', '画面感', '高质量', '超高清', '大师级', '照片级', '写实风',
  '动漫风', '胶片感', '胶片风', '电影感', '故事感', '叙事感', '柔光', '自然光',
  '电影光', '棚拍光', '轮廓光', '逆光', '背光', '暖色调', '冷色调', '高对比',
  '低饱和', '浅景深', '背景虚化', '三分法', '对称构图', '极简构图', '留白',
  '广角', '特写', '近景', '远景', '全景', '一个', '一些', '一位', '这个', '那个',
  '白色背景', '纯白背景', '纯色背景', '单色背景', '简单背景', '白色', '纯白', '白底',
  '黑色', '纯黑', '黑底', '红色', '蓝色', '绿色', '黄色', '紫色', '粉色', '橙色',
  '灰色', '棕色', '金色', '银色', '米色', '透明', '纯色', '单色', '素色',
])

const CJK_FUNCTION_CHARS = /[的了在穿戴于和与及或里中上下旁前后一位个名只条张幅这那有是被将把用以着过很更最都也就而但并且让使给从到向往对]/gu
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const STOP_ZH_PATTERN = new RegExp(
  [...STOP_ZH].sort((left, right) => right.length - left.length).map(escapeRegExp).join('|'),
  'gu',
)

function isNegatedBefore(text, index) {
  const before = text.slice(Math.max(0, index - 48), index)
  const clause = before.split(/[,，。.!?！？;；\n]/u).pop() || ''
  return NEGATION_PREFIX.test(clause)
}

function matchRule(text, rule) {
  let positive = false
  let negated = false
  if (!text) return { positive, negated }
  for (const pattern of rule.patterns) {
    pattern.lastIndex = 0
    let match
    while ((match = pattern.exec(text)) !== null) {
      if (!match[0]) {
        pattern.lastIndex += 1
        continue
      }
      if (isNegatedBefore(text, match.index)) negated = true
      else positive = true
    }
  }
  return { positive, negated }
}

function maskRuleMatches(text, rules) {
  const output = text.split('')
  for (const rule of rules) {
    for (const pattern of rule.patterns) {
      pattern.lastIndex = 0
      let match
      while ((match = pattern.exec(text)) !== null) {
        if (!match[0]) {
          pattern.lastIndex += 1
          continue
        }
        for (let index = match.index; index < match.index + match[0].length; index += 1) {
          output[index] = ' '
        }
      }
    }
  }
  return output.join('')
}

function addKeyword(target, value) {
  if (!value || target.size >= MAX_KEYWORDS) return
  target.add(value)
}

function extractKeywords(source, negativeSource) {
  const keywords = new Set()
  const excludedKeywords = new Set()
  const scan = (text, excludedOnly) => {
    if (!text) return
    let masked = maskRuleMatches(text, [...LABEL_RULES, ...SUBJECT_RULES, ...HINT_RULES])
    STOP_ZH_PATTERN.lastIndex = 0
    masked = masked.replace(STOP_ZH_PATTERN, ' ')
    masked = masked.replace(CJK_FUNCTION_CHARS, ' ')

    const tokenPattern = /[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*/g
    let match
    while ((match = tokenPattern.exec(masked)) !== null) {
      const raw = match[0]
      const term = raw.replace(/[_-]+/g, ' ').trim()
      if (term.length < 3 || STOP_EN.has(raw) || STOP_EN.has(term)) continue
      const target = excludedOnly || isNegatedBefore(text, match.index) ? excludedKeywords : keywords
      addKeyword(target, term)
    }

    const runPattern = /[\p{Script=Han}]{2,}/gu
    while ((match = runPattern.exec(masked)) !== null) {
      const run = match[0]
      const baseIndex = match.index
      const whole = run.length <= 12 ? run : ''
      const candidates = []
      if (whole) candidates.push({ term: whole, index: 0 })
      for (const length of [4, 3, 2]) {
        for (let offset = 0; offset + length <= run.length; offset += 1) {
          candidates.push({ term: run.slice(offset, offset + length), index: offset })
        }
      }
      for (const candidate of candidates) {
        if (candidate.term.length < 2 || STOP_ZH.has(candidate.term)) continue
        const absoluteIndex = baseIndex + candidate.index
        const target = excludedOnly || isNegatedBefore(text, candidate.index === 0 && candidate.term === whole ? baseIndex : absoluteIndex)
          ? excludedKeywords
          : keywords
        addKeyword(target, candidate.term)
      }
    }
  }

  scan(source, false)
  scan(negativeSource, true)
  return { keywords, excludedKeywords }
}

function addSubject(subjects, id) {
  const rule = SUBJECT_BY_ID.get(id)
  if (!rule) return
  let set = subjects.get(rule.category)
  if (!set) {
    set = new Set()
    subjects.set(rule.category, set)
  }
  set.add(id)
}

function analyzePrompt(prompt, negativePrompt = '') {
  const source = normalizeAnalysisText(prompt)
  if (!source) return null
  const negative = normalizeAnalysisText(negativePrompt)

  const labels = new Set()
  const excludedLabels = new Set()
  for (const rule of LABEL_RULES) {
    const state = matchRule(source, rule)
    const negativeState = negative ? matchRule(negative, rule) : { positive: false, negated: false }
    const inNegative = negativeState.positive || negativeState.negated
    if (state.positive && !state.negated && !inNegative) labels.add(rule.id)
    if (state.negated || inNegative) excludedLabels.add(rule.id)
  }

  const subjects = new Map()
  const subjectIds = new Set()
  const excludedSubjects = new Set()
  for (const rule of SUBJECT_RULES) {
    const state = matchRule(source, rule)
    const negativeState = negative ? matchRule(negative, rule) : { positive: false, negated: false }
    const inNegative = negativeState.positive || negativeState.negated
    if (state.positive && !state.negated && !inNegative) {
      addSubject(subjects, rule.id)
      subjectIds.add(rule.id)
    }
    if (state.negated || inNegative) excludedSubjects.add(rule.id)
  }

  const hints = new Set()
  const excludedHints = new Set()
  for (const rule of HINT_RULES) {
    const state = matchRule(source, rule)
    const negativeState = negative ? matchRule(negative, rule) : { positive: false, negated: false }
    const inNegative = negativeState.positive || negativeState.negated
    if (state.positive && !state.negated && !inNegative) hints.add(rule.id)
    if (state.negated || inNegative) excludedHints.add(rule.id)
  }

  const { keywords, excludedKeywords } = extractKeywords(source, negative)
  return {
    labels,
    excludedLabels,
    subjects,
    subjectIds,
    excludedSubjects,
    hints,
    excludedHints,
    keywords,
    excludedKeywords,
  }
}

function hasConflict(left, right) {
  for (const label of right.labels) if (left.excludedLabels.has(label)) return true
  for (const label of left.labels) if (right.excludedLabels.has(label)) return true
  for (const subject of right.subjectIds) if (left.excludedSubjects.has(subject)) return true
  for (const subject of left.subjectIds) if (right.excludedSubjects.has(subject)) return true
  for (const keyword of right.keywords) if (left.excludedKeywords.has(keyword)) return true
  for (const keyword of left.keywords) if (right.excludedKeywords.has(keyword)) return true

  for (const [first, second] of LABEL_CONFLICTS) {
    const leftFirst = left.labels.has(first)
    const leftSecond = left.labels.has(second)
    const rightFirst = right.labels.has(first)
    const rightSecond = right.labels.has(second)
    if (leftFirst && rightSecond && !leftSecond && !rightFirst) return true
    if (leftSecond && rightFirst && !leftFirst && !rightSecond) return true
  }
  return false
}

function compareSubjects(left, right) {
  const leftCategories = [...left.subjects.keys()]
  const rightCategories = [...right.subjects.keys()]
  if (!leftCategories.length || !rightCategories.length) {
    return {
      compatible: true,
      sharedCategory: false,
      specificShared: false,
      oneSideNone: Boolean(leftCategories.length) !== Boolean(rightCategories.length),
    }
  }
  const shared = leftCategories.filter(category => right.subjects.has(category))
  if (!shared.length) return { compatible: false, sharedCategory: false, specificShared: false, oneSideNone: false }

  let specificShared = false
  for (const category of shared) {
    const leftSpecific = [...left.subjects.get(category)].filter(id => SUBJECT_BY_ID.get(id)?.generic !== true)
    const rightSpecific = [...right.subjects.get(category)].filter(id => SUBJECT_BY_ID.get(id)?.generic !== true)
    if (leftSpecific.length && rightSpecific.length) {
      const overlap = leftSpecific.some(id => rightSpecific.includes(id))
      if (!overlap) return { compatible: false, sharedCategory: false, specificShared: false, oneSideNone: false }
      specificShared = true
    }
  }
  return { compatible: true, sharedCategory: true, specificShared, oneSideNone: false }
}

function hintAllowedForCurrent(hintId, current) {
  if (current.excludedHints.has(hintId)) return false
  const hint = HINT_BY_ID.get(hintId)
  if (!hint) return false
  for (const conflict of hint.conflicts ?? []) {
    if (current.hints.has(conflict)) return false
  }
  for (const label of hint.labelConflicts ?? []) {
    if (current.labels.has(label)) return false
  }
  return true
}

function currentHintIds(stored, current) {
  const allowed = []
  for (const rule of HINT_RULES) {
    if (!stored.hints.has(rule.id)) continue
    if (!hintAllowedForCurrent(rule.id, current)) continue
    allowed.push(rule.id)
  }
  return allowed
}

function relevance(current, stored) {
  if (hasConflict(current, stored)) return null
  // A prop in a portrait does not make the portrait a still-life reference.
  if (current.subjects.has('stilllife') && !current.subjects.has('person') &&
      (stored.subjects.has('person') || stored.labels.has('人物'))) return null
  const subject = compareSubjects(current, stored)
  if (!subject.compatible) return null

  const labelOverlap = LABEL_RULES.filter(rule => current.labels.has(rule.id) && stored.labels.has(rule.id)).map(rule => rule.id)
  const keywordOverlap = [...current.keywords].filter(keyword => stored.keywords.has(keyword))
  const hintOverlap = HINT_RULES.filter(rule => current.hints.has(rule.id) && stored.hints.has(rule.id)).map(rule => rule.id)
  if (!labelOverlap.length && !keywordOverlap.length && !subject.sharedCategory && !hintOverlap.length) return null
  let raw = 0

  if (labelOverlap.length) {
    const dice = (2 * labelOverlap.length) / (current.labels.size + stored.labels.size)
    raw += 0.42 + 0.23 * dice
  }

  if (keywordOverlap.length) {
    if (labelOverlap.length) raw += Math.min(0.08, keywordOverlap.length * 0.04)
    else raw += Math.min(0.36, 0.26 + Math.max(0, keywordOverlap.length - 1) * 0.05)
  }

  if (subject.sharedCategory) {
    raw += 0.18
    if (subject.specificShared) raw += 0.48
  } else if (subject.oneSideNone) {
    raw += 0.03
  }

  if (hintOverlap.length) {
    if (labelOverlap.length || keywordOverlap.length || subject.sharedCategory) {
      raw += Math.min(0.09, hintOverlap.length * 0.03)
    } else {
      raw += Math.min(0.26, 0.18 + Math.max(0, hintOverlap.length - 1) * 0.04)
    }
  }
  return {
    raw: roundScore(raw),
    labelOverlap,
    keywordOverlap,
    hintOverlap,
    subject,
  }
}

function hasStrongCrossProjectMatch(match) {
  if (!match?.subject.sharedCategory) return false
  if (match.labelOverlap.some(label => CROSS_PROJECT_SIGNAL_LABELS.has(label))) return true
  if (match.hintOverlap.length) return true
  return match.keywordOverlap.length > 0
}

function normalizeFileName(value) {
  if (typeof value !== 'string') return null
  const raw = value.normalize('NFKC').trim()
  if (!raw || raw.length > 512 || CONTROL.test(raw) || URL_LIKE.test(raw)) return null
  if (/^(?:none|null|undefined)$/iu.test(raw)) return null
  const slashed = raw.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '')
  const base = slashed.slice(slashed.lastIndexOf('/') + 1)
  if (!base) return null
  return { full: slashed.toLowerCase(), base: base.toLowerCase() }
}

function isAcceleratorModel(model) {
  const role = typeof model?.knowledge?.role === 'string' ? model.knowledge.role : ''
  const tags = Array.isArray(model?.tags) ? model.tags.filter(tag => typeof tag === 'string') : []
  const triggers = Array.isArray(model?.triggerWords) ? model.triggerWords.filter(tag => typeof tag === 'string') : []
  if (ACCELERATOR_ROLE.test(role)) return true
  if (tags.some(tag => /加速组件|accelerator/iu.test(tag))) return true
  if (triggers.some(trigger => ACCELERATOR_NAME.test(trigger))) return true
  const name = typeof model?.name === 'string'
    ? model.name.replace(/\\/g, '/').split('/').pop()
    : ''
  return ACCELERATOR_NAME.test(name)
}

function isTechnicalBase(model) {
  // A verified Turbo checkpoint is a base, unlike a step-reduction adapter.
  if (isAcceleratorModel(model) && model.authorCard?.match !== 'exact') return true
  const role = typeof model?.knowledge?.role === 'string' ? model.knowledge.role : ''
  const tags = Array.isArray(model?.tags) ? model.tags.filter(tag => typeof tag === 'string') : []
  const name = typeof model?.name === 'string'
    ? model.name.replace(/\\/g, '/').split('/').pop().replace(/\.[^.]+$/, '')
    : ''
  return TECHNICAL_BASE.test([role, ...tags.filter(tag => !tag.startsWith('结构推断')), name].join(' '))
}

function createModelResolver(models, family) {
  const wantedFamily = normalizeLower(family)
  if (!Array.isArray(models) || !FAMILY_PATTERN.test(wantedFamily) || wantedFamily === 'unknown') return null

  const idCounts = new Map()
  for (const model of models) {
    if (!isRecord(model)) continue
    const id = safeId(model.id)
    if (!id) continue
    idCounts.set(id, (idCounts.get(id) ?? 0) + 1)
  }

  const indexes = {
    base: { full: new Map(), base: new Map() },
    lora: { full: new Map(), base: new Map() },
    accelerator: { full: new Map(), base: new Map() },
  }

  const add = (index, key, record) => {
    if (!key) return
    let list = index.get(key)
    if (!list) {
      list = []
      index.set(key, list)
    }
    if (!list.some(item => item.id === record.id)) list.push(record)
  }

  for (const model of models) {
    if (!isRecord(model)) continue
    const id = safeId(model.id)
    if (!id || idCounts.get(id) !== 1) continue
    if (model.kind !== 'base' && model.kind !== 'lora') continue
    if (normalizeLower(model.family) !== wantedFamily) continue
    const name = normalizeFileName(model.name)
    if (!name) continue
    if (model.kind === 'lora' && isAcceleratorModel(model)) {
      const record = { id, kind: model.kind }
      add(indexes.accelerator.full, name.full, record)
      add(indexes.accelerator.base, name.base, record)
      continue
    }
    if (model.available !== true) continue
    if (model.kind === 'base') {
      if (isTechnicalBase(model)) continue
    } else if (!isOrdinaryLora(model)) {
      continue
    }
    const record = { id, kind: model.kind }
    add(indexes[model.kind].full, name.full, record)
    add(indexes[model.kind].base, name.base, record)
  }

  const resolver = kind => {
    const index = indexes[kind]
    if (!index) return null
    return value => {
      const requested = normalizeFileName(value)
      if (!requested) return null
      const fullMatches = index.full.get(requested.full) ?? []
      if (fullMatches.length === 1) return fullMatches[0]
      if (fullMatches.length > 1) return null
      const baseMatches = index.base.get(requested.base) ?? []
      return baseMatches.length === 1 ? baseMatches[0] : null
    }
  }

  return {
    base: resolver('base'),
    lora: resolver('lora'),
    accelerator: resolver('accelerator'),
  }
}

function isKnownAccelerator(value, resolveModel) {
  const name = normalizeFileName(value)
  if (!name) return false
  if (ACCELERATOR_NAME.test(name.base) || ACCELERATOR_ROLE.test(name.base)) return true
  return Boolean(resolveModel?.accelerator?.(value))
}

function cleanStrength(value) {
  const number = finiteNumber(value)
  if (number === null || number < STRENGTH_MIN || number > STRENGTH_MAX) return null
  return number
}

function resolveSelection(meta, resolveModel) {
  if (!resolveModel || !isRecord(meta)) return null
  const baseName = typeof meta.base === 'string' ? meta.base : ''
  if (!baseName) return null
  const base = resolveModel.base(baseName)
  if (!base) return null

  // Missing lora metadata is unknown, not an implicit no-LoRA recipe.
  if (!Array.isArray(meta.loras)) return null

  const loras = []
  let sawAccelerator = false
  for (const item of meta.loras) {
    if (!isRecord(item)) return null
    const accelerator = isKnownAccelerator(item.name, resolveModel)
    if (accelerator) sawAccelerator = true
    if (item.enabled === false) continue
    if (accelerator) continue
    const lora = resolveModel.lora(item.name)
    if (!lora) return null
    loras.push({ id: lora.id, strength: cleanStrength(item.strength) })
  }
  if (sawAccelerator && !loras.length) return null
  return { baseId: base.id, loras }
}

function rejectedSelectionExact(selection) {
  if (!selection) return false
  return selection.loras.every(item => typeof item.strength === 'number' && Number.isFinite(item.strength))
}

function safeSteps(value) {
  const number = finiteNumber(value)
  if (number === null || number <= 0 || number > 100000 || !Number.isInteger(number)) return null
  return number
}

function safeCfg(value) {
  const number = finiteNumber(value)
  if (number === null || number < 0 || number > 1000) return null
  return number
}

function safeSampler(value) {
  if (typeof value !== 'string') return null
  const text = value.normalize('NFC').trim()
  if (!text || text.length > 80 || CONTROL.test(text) || !SAMPLER_PATTERN.test(text) || INSTRUCTION_LIKE.test(text)) return null
  return text
}

function finalScore(raw, verdict, sameProject, strongCrossProject) {
  if (sameProject) {
    if (verdict === 'kept') return roundScore(Math.min(0.6, raw * 0.8))
    return roundScore(raw)
  }
  if (verdict === 'kept') return roundScore(Math.min(0.4, raw * 0.55))
  if (strongCrossProject) return roundScore(Math.min(CROSS_PROJECT_MAX_SCORE, raw * CROSS_PROJECT_MAX_SCORE))
  return roundScore(Math.min(CROSS_PROJECT_WEAK_MAX, raw * 0.7))
}

function verdictRank(verdict) {
  if (verdict === 'adopted') return 3
  if (verdict === 'rejected') return 2
  return 1
}

function normalizeVerdict(value) {
  const verdict = normalizeLower(value)
  return ['adopted', 'kept', 'rejected', 'pending'].includes(verdict) ? verdict : ''
}

function isExperimentRow(row) {
  const section = normalizeLower(row.section)
  return section === 'experiment' || row.experiment === true || row.meta?.experiment === true
}

function cleanRowId(value) {
  return safeId(value)
}

export function recallGallery(input = {}) {
  if (!isRecord(input)) return []
  if (input.ignoreMemory === true || input.manualSelection === true || input.locked === true || input.explicit === true) return []

  const { rows, prompt, project, family, models } = input
  if (!Array.isArray(rows) || !rows.length) return []
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT_LENGTH || prompt.includes('\0')) return []

  const current = analyzePrompt(prompt)
  if (!current) return []
  const currentProject = normalizeText(project)
  const resolveModel = createModelResolver(models, family)

  const candidates = []
  for (const row of rows) {
    if (!isRecord(row) || isExperimentRow(row)) continue
    const verdict = normalizeVerdict(row.verdict)
    if (!verdict || verdict === 'pending') continue

    const id = cleanRowId(row.id)
    if (!id) continue
    const meta = isRecord(row.meta) ? row.meta : null
    if (!meta || typeof meta.prompt !== 'string' || !meta.prompt.trim() || meta.prompt.length > MAX_PROMPT_LENGTH) continue

    const stored = analyzePrompt(meta.prompt, typeof meta.negative === 'string' ? meta.negative.slice(0, MAX_PROMPT_LENGTH) : '')
    if (!stored) continue

    const match = relevance(current, stored)
    if (match === null) continue
    const raw = match.raw
    const rowProject = normalizeText(row.project)
    const sameProject = Boolean(currentProject && rowProject && currentProject === rowProject)
    const strongCrossProject = !sameProject && hasStrongCrossProjectMatch(match)

    const selection = resolveSelection(meta, resolveModel)
    if (verdict === 'rejected') {
      if (raw + EPSILON < MIN_REJECTED_RELEVANCE) continue
      if (!rejectedSelectionExact(selection)) continue
      if (!sameProject && !strongCrossProject) continue
    }

    const score = finalScore(raw, verdict, sameProject, strongCrossProject)
    if (verdict === 'rejected' && !sameProject && score + EPSILON < MIN_REJECTED_RELEVANCE) continue
    const labels = LABEL_RULES
      .filter(rule => current.labels.has(rule.id) && stored.labels.has(rule.id))
      .map(rule => rule.id)
    const hints = currentHintIds(stored, current)
      .map(hintId => HINT_BY_ID.get(hintId)?.phrase)
      .filter(Boolean)
      .slice(0, 6)

    const result = {
      id,
      verdict,
      score,
      labels,
      hints,
      selection: selection
        ? {
            baseId: selection.baseId,
            loras: selection.loras.map(item => ({ id: item.id, strength: item.strength })),
          }
        : null,
    }

    const steps = safeSteps(meta.steps)
    const cfg = safeCfg(meta.cfg)
    const sampler = safeSampler(meta.sampler)
    if (steps !== null) result.steps = steps
    if (cfg !== null) result.cfg = cfg
    if (sampler !== null) result.sampler = sampler

    const createdAt = finiteNumber(row.createdAt) ?? 0
    candidates.push({ result, createdAt })
  }

  candidates.sort((left, right) => {
    const scoreDiff = right.result.score - left.result.score
    if (Math.abs(scoreDiff) > EPSILON) return scoreDiff
    const verdictDiff = verdictRank(right.result.verdict) - verdictRank(left.result.verdict)
    if (verdictDiff !== 0) return verdictDiff
    const timeDiff = right.createdAt - left.createdAt
    if (Math.abs(timeDiff) > EPSILON) return timeDiff
    return left.result.id < right.result.id ? -1 : left.result.id > right.result.id ? 1 : 0
  })

  const output = []
  const seenIds = new Set()
  for (const candidate of candidates) {
    if (seenIds.has(candidate.result.id)) continue
    seenIds.add(candidate.result.id)
    output.push(candidate.result)
    if (output.length >= MAX_RESULTS) break
  }
  return output
}
