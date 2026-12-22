import {
  collectDailyEvidence,
  listDailyEvidenceProjects,
} from './daily-learning.mjs'

const EPSILON = 1e-9
const CONTROLLED_GAP = 5
const GENERAL_TOPICS = new Set([
  'portrait',
  'fashion',
  'film',
  'anime',
  'landscape',
  'still-life',
  'general',
])
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u
const SENSITIVE_PROMPT = /私密|私房|成人向|成人内容|情色|色情|裸露|裸体|露点|性暗示|性化|隐私信息|个人身份|身份证|联系方式|家庭住址|nsfw|r-?18|18\+|explicit|adult\s+content|nude|naked|erotic|porn|fetish|sexual|gore|血腥|暴力/iu
const PRIVATE_CHARACTER_PROMPT = /私人(?:角色|人物|形象|设定|创作|作品)|专属(?:角色|人物|形象)|我的(?:角色|人物|原创|设定)|原创(?:角色|人物)|特定(?:角色|人物|形象)|同人(?:角色|创作|作品)?|版权(?:角色|人物|作品)|受版权(?:保护)?|动漫角色|游戏角色|影视角色|角色设定|明星(?:肖像|写真|脸|本人)|某明星|名人(?:肖像|写真|脸)|公众人物|\boc\b|fan[\s-]?art|copyright(?:ed)?\s+(?:character|work)|original\s+character|private\s+character|celebrity|public\s+figure|character\s+sheet/iu

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const normalizeZero = value => Object.is(value, -0) ? 0 : value
const normalizeText = value => typeof value === 'string' ? value.trim().normalize('NFC') : ''
const sameNumber = (left, right) => Math.abs(left - right) <= EPSILON
const strengthKey = value => value.toFixed(9)

function mean(values) {
  return values.reduce((total, value) => total + value, 0) / values.length
}

function formatNumber(value) {
  const normalized = normalizeZero(Math.round((value + Number.EPSILON) * 1e6) / 1e6)
  return normalized.toFixed(6).replace(/\.?0+$/, '')
}

function unsafePrompt(value) {
  if (typeof value !== 'string') return true
  const text = normalizeText(value)
  if (!text || text.length > 16000 || CONTROL.test(text)) return true
  if (/[a-z]:[\\/]|\\\\|:\/\/|[\\/]\.\.[\\/]/i.test(text)) return true
  return SENSITIVE_PROMPT.test(text) || PRIVATE_CHARACTER_PROMPT.test(text)
}

function rowPrompts(row) {
  if (Array.isArray(row.prompts) && row.prompts.length) return row.prompts
  return typeof row.prompt === 'string' && row.prompt ? [row.prompt] : []
}

function dedupeRows(rows) {
  const byImage = new Map()
  const ambiguous = new Set()
  for (const row of rows) {
    if (typeof row.imageId !== 'string' || !row.imageId) continue
    const signature = `${row.hardPass}:${row.score}:${strengthKey(row.strength)}`
    const previous = byImage.get(row.imageId)
    if (!previous) {
      byImage.set(row.imageId, { row, signature })
    } else if (previous.signature !== signature) {
      ambiguous.add(row.imageId)
    }
  }
  return [...byImage.entries()]
    .filter(([imageId]) => !ambiguous.has(imageId))
    .map(([, value]) => value.row)
}

function controlledAnalysis(rows) {
  const contexts = new Map()
  for (const row of rows) {
    if (row.controlledChange !== true || !Number.isSafeInteger(row.seed) || !row.prompt) continue
    const key = `${row.sourceProject}\0${row.taskId}\0${row.seed}\0${row.prompt}`
    let list = contexts.get(key)
    if (!list) {
      list = []
      contexts.set(key, list)
    }
    list.push(row)
  }

  const controlledKeys = new Set()
  const losses = new Map()
  for (const list of contexts.values()) {
    if (list.length < 2) continue
    const strengths = new Set(list.map(row => strengthKey(row.strength)))
    if (strengths.size < 2) continue
    for (const row of list) controlledKeys.add(strengthKey(row.strength))
    for (let left = 0; left < list.length; left++) {
      for (let right = left + 1; right < list.length; right++) {
        const first = list[left]
        const second = list[right]
        if (sameNumber(first.strength, second.strength)) continue
        const gap = first.score - second.score
        if (Math.abs(gap) + EPSILON < CONTROLLED_GAP) continue
        const winner = gap > 0 ? first : second
        const loser = gap > 0 ? second : first
        const previous = losses.get(loser)
        if (!previous || winner.score > previous.winnerScore) {
          losses.set(loser, { winnerScore: winner.score })
        }
      }
    }
  }
  return { controlledKeys, losses }
}

function summarizeGroups(rows, controlledKeys) {
  const groups = new Map()
  for (const row of rows) {
    const key = strengthKey(row.strength)
    let group = groups.get(key)
    if (!group) {
      group = { key, strength: row.strength, rows: [], controlled: controlledKeys.has(key) }
      groups.set(key, group)
    }
    group.rows.push(row)
  }

  const output = []
  for (const group of groups.values()) {
    const pass = group.rows.filter(row => row.hardPass === true)
    const fail = group.rows.filter(row => row.hardPass === false)
    const passScores = pass.map(row => row.score)
    const allScores = group.rows.map(row => row.score)
    const meanPass = passScores.length ? mean(passScores) : 0
    const meanAll = mean(allScores)
    const failRate = fail.length / group.rows.length
    const passSeeds = new Set(
      pass
        .map(row => row.seed)
        .filter(seed => Number.isSafeInteger(seed)),
    )
    output.push({
      key: group.key,
      strength: group.strength,
      rows: group.rows,
      controlled: group.controlled,
      passCount: pass.length,
      failCount: fail.length,
      passSeeds,
      meanPass,
      meanAll,
      failRate,
      worstPass: passScores.length ? Math.min(...passScores) : -1,
      quality: meanPass * 0.75 + meanAll * 0.25 - failRate * 10,
    })
  }
  return output
}

function chooseGroup(groups, currentStrength) {
  const candidates = groups.filter(group => (
    group.passCount >= 2
    && (group.passSeeds.size >= 2 || group.controlled)
  ))
  if (!candidates.length) return null
  candidates.sort((left, right) => {
    const quality = right.quality - left.quality
    if (Math.abs(quality) > EPSILON) return quality
    const leftCurrent = sameNumber(left.strength, currentStrength)
    const rightCurrent = sameNumber(right.strength, currentStrength)
    if (leftCurrent !== rightCurrent) return leftCurrent ? -1 : 1
    if (right.passCount !== left.passCount) return right.passCount - left.passCount
    if (right.worstPass !== left.worstPass) return right.worstPass - left.worstPass
    const distance = Math.abs(left.strength - currentStrength) - Math.abs(right.strength - currentStrength)
    if (Math.abs(distance) > EPSILON) return distance
    return left.strength - right.strength
  })
  return candidates[0]
}

function buildAvoid(rows, groups, chosen, losses) {
  const values = new Map()
  for (const group of groups) {
    if (group === chosen) continue
    const allFailed = group.passCount === 0
    const lowAbsolute = group.meanAll < 60
    const lowRelative = group.meanAll <= chosen.meanAll - 20 && group.meanAll < 80
    const unstable = group.failRate >= 0.5 && group.meanAll < 80
    if (allFailed || lowAbsolute || lowRelative || unstable) {
      values.set(group.key, group.strength)
    }
  }

  const controlled = new Map()
  for (const [loser, info] of losses) {
    const key = strengthKey(loser.strength)
    if (key === chosen.key) continue
    const conflict = rows.some(other => other !== loser
      && !losses.has(other)
      && sameNumber(other.strength, loser.strength)
      && other.hardPass === true
      && other.score >= Math.min(80, info.winnerScore))
    if (conflict) continue
    controlled.set(key, loser.strength)
    values.set(key, loser.strength)
  }

  return {
    avoid: [...values.values()].sort((left, right) => left - right),
    controlled: [...controlled.values()].sort((left, right) => left - right),
  }
}

export function sharedLearning(input = {}) {
  if (!isRecord(input)) return null
  if (input.allowShared !== undefined && typeof input.allowShared !== 'boolean') return null
  if (input.allowShared === false || input.ignoreMemory === true) return null

  const current = collectDailyEvidence(input)
  if (!current) return null
  if (!GENERAL_TOPICS.has(current.wanted.topic)) return null
  if (unsafePrompt(input.prompt)) return null
  if (current.rows.length > 0) return null

  const rows = []
  for (const sourceProject of listDailyEvidenceProjects(input.root)) {
    if (sourceProject === current.wanted.project) continue
    const evidence = collectDailyEvidence({ ...input, projectId: sourceProject })
    if (!evidence) continue
    for (const row of evidence.rows) {
      const prompts = rowPrompts(row)
      if (!prompts.length || prompts.some(unsafePrompt)) continue
      rows.push({ ...row, sourceProject })
    }
  }

  const uniqueRows = dedupeRows(rows)
  if (!uniqueRows.length) return null
  const { controlledKeys, losses } = controlledAnalysis(uniqueRows)
  const groups = summarizeGroups(uniqueRows, controlledKeys)
  const chosen = chooseGroup(groups, current.target.strength)
  if (!chosen) return null
  const { avoid, controlled } = buildAvoid(uniqueRows, groups, chosen, losses)
  const history = uniqueRows
    .map(({ strength, score, hardPass }) => ({
      strength: normalizeZero(strength),
      score,
      hardPass,
    }))
    .sort((left, right) => left.strength - right.strength
      || Number(right.hardPass) - Number(left.hardPass)
      || right.score - left.score)

  const parts = [
    `已汇总其他项目 ${uniqueRows.length} 条同工作流同模型同通用题材的已核验记录`,
    `建议权重 ${formatNumber(chosen.strength)}（通过样本均分 ${formatNumber(Math.round(chosen.meanPass * 10) / 10)}）`,
  ]
  if (avoid.length) parts.push(`避开低分或未通过权重 ${avoid.map(formatNumber).join('、')}`)
  if (controlled.length) {
    parts.push(`同种子对照中落后至少 ${CONTROLLED_GAP} 分的权重 ${controlled.map(formatNumber).join('、')} 仅对本次同通用题材建议避开`)
  }

  return {
    strength: normalizeZero(chosen.strength),
    avoid: avoid.map(normalizeZero),
    samples: uniqueRows.length,
    reason: `${parts.join('，')}。`,
    history,
  }
}
