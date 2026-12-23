import {validateVarsSet} from './lib/guard.mjs'
import {resolveComfyUrl} from './service.js'

const STACK_SLOT_LIMIT = 10

function slotForBind(slots, bind) {
  if (!Array.isArray(slots)) return undefined
  return slots.find(slot => slot?.bind === bind || Array.isArray(slot?.bind) && slot.bind.includes(bind))
}

function ensureSlot(slots, bind, type, preferredName) {
  if (!Array.isArray(slots)) throw Error('工作流缺少参数槽位表')
  let slot = slotForBind(slots, bind)
  if (slot) return slot
  let name = preferredName
  for (let suffix = 2; slots.some(item => item?.name === name); suffix += 1) {
    name = `${preferredName}_${suffix}`
  }
  slot = {name, type, bind}
  slots.push(slot)
  return slot
}

function stackRows(nodeId, node, slots) {
  const inputs = node.inputs || {}
  const val = key => slotForBind(slots, `${nodeId}.inputs.${key}`)?.default ?? inputs[key]
  if (!val('total_switch')) return []
  const rawCount = Number(val('lora_count'))
  const count = Number.isFinite(rawCount) ? Math.max(0, Math.min(STACK_SLOT_LIMIT, Math.trunc(rawCount))) : 0
  const rows = []
  for (let index = 1; index <= count; index += 1) {
    const bind = `${nodeId}.inputs.strength_model_${index}`
    const slot = slotForBind(slots, bind)
    const name = val(`lora_name_${index}`) || 'None'
    const rawStrength = Number(val(`strength_model_${index}`))
    if (!Number.isFinite(rawStrength)) throw Error(`工作流缺少有效的 LoRA ${index} 强度`)
    rows.push({
      node: nodeId,
      mode: 'stack',
      slotNumber: index,
      name,
      enabled: name !== 'None' && !!val(`lora_switch_${index}`),
      strength: Number(rawStrength.toFixed(6)),
      min: slot?.min ?? -20,
      max: slot?.max ?? 20,
    })
  }
  return rows
}

function loaderRows(nodeId, node, slots) {
  const inputs = node.inputs || {}
  const val = key => slotForBind(slots, `${nodeId}.inputs.${key}`)?.default ?? inputs[key]
  const rawName = val('lora_name')
  const name = typeof rawName === 'string' && rawName ? rawName : 'None'
  const declared = Array.isArray(slots) && slots.some(slot => {
    const binds = slot?.bind === undefined ? [] : Array.isArray(slot.bind) ? slot.bind : [slot.bind]
    return binds.some(bind => bind === `${nodeId}.inputs.lora_name`)
  })
  // Old P1 templates contain empty LoraLoader placeholders without declaring
  // writable LoRA slots. Keep their empty manual list; model archive locks are
  // still projected from the bound graph by studio itself.
  if (name === 'None' && !declared) return []
  const rawStrength = Number(val('strength_model'))
  if (!Number.isFinite(rawStrength)) throw Error(`LoRA 节点 ${nodeId} 缺少有效的模型强度`)
  const slot = slotForBind(slots, `${nodeId}.inputs.strength_model`)
    || slotForBind(slots, `${nodeId}.inputs.strength_clip`)
  return [{
    node: nodeId,
    mode: 'single',
    slotNumber: 1,
    name,
    enabled: name !== 'None',
    strength: Number(rawStrength.toFixed(6)),
    min: slot?.min ?? -20,
    max: slot?.max ?? 20,
  }]
}

/**
 * Describe manual LoRA rows for both supported node families. Rows follow a
 * stable component order; stack rows retain their original 1..10 numbering.
 */
export function describe(workflow, slots = []) {
  if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) return []
  const stacks = Object.entries(workflow).filter(([, node]) => node?.class_type === 'JosiaLoraStack')
  if (stacks.length > 1) return []
  const loaders = Object.entries(workflow)
    .filter(([, node]) => node?.class_type === 'LoraLoader')
    .sort(([left], [right]) => {
      const a = Number(left), b = Number(right)
      if (Number.isFinite(a) && Number.isFinite(b) && a !== b) return a - b
      return left.localeCompare(right)
    })
  const rows = []
  if (stacks.length === 1) rows.push(...stackRows(stacks[0][0], stacks[0][1], slots))
  for (const [nodeId, node] of loaders) rows.push(...loaderRows(nodeId, node, slots))
  return rows.map((row, index) => ({...row, n: index + 1}))
}

function loraOptions(input) {
  const declaration = input?.required?.lora_name_1
    ?? input?.optional?.lora_name_1
    ?? input?.required?.lora_name
    ?? input?.optional?.lora_name
  const options = declaration?.[0]
  return Array.isArray(options) ? options : []
}

export async function listLoras(baseUrl) {
  const url = resolveComfyUrl(baseUrl)
  const nodes = ['JosiaLoraStack', 'LoraLoader']
  const results = await Promise.allSettled(nodes.map(async node => {
    const res = await fetch(`${url}/object_info/${node}`, {
      signal: AbortSignal.timeout(4000),
      redirect: 'error',
    })
    if (!res.ok) throw Error('LoRA 节点不可用')
    return {node, data: await res.json()}
  }))
  let readable = false
  const files = []
  const seen = new Set()
  for (const result of results) {
    if (result.status !== 'fulfilled') continue
    readable = true
    const {node, data} = result.value
    for (const value of loraOptions(data?.[node]?.input)) {
      if (typeof value !== 'string' || !value || value === 'None' || seen.has(value)) continue
      seen.add(value)
      files.push(value)
    }
  }
  if (!readable) throw Error('无法读取 LoRA 节点')
  if (!files.length) throw Error('未找到 LoRA 可选项')
  return files
}

function validateRow(row, definition, index, names) {
  const n = index + 1
  if (!row || typeof row.enabled !== 'boolean' || !Number.isFinite(row.strength)
    || row.strength < definition.min || row.strength > definition.max) {
    throw Error('LoRA ' + n + ' 强度范围为 ' + definition.min + ' 到 ' + definition.max)
  }
  if ((row.name === 'None' && row.enabled) || typeof row.name !== 'string'
    || (row.name !== definition.name && !names?.includes(row.name))
    || (row.enabled && names && !names.includes(row.name))) {
    throw Error('LoRA ' + n + ' 请选择本机可用的文件')
  }
}

function writeBinding(workflow, slots, args, nodeId, key, type, value, preferredName) {
  const bind = `${nodeId}.inputs.${key}`
  if (!workflow[nodeId]?.inputs || !Object.hasOwn(workflow[nodeId].inputs, key)) {
    throw Error('工作流缺少 ' + bind)
  }
  const slot = ensureSlot(slots, bind, type, preferredName)
  // Templates may contain an old enum snapshot. New names were verified against ComfyUI.
  if (type === 'string') slot.options = [String(value)]
  args[slot.name] = value
}

export function configure(workflow, slots, args, requested, names) {
  const definitions = describe(workflow, slots)
  if (requested !== undefined && (!Array.isArray(requested) || requested.length !== definitions.length)) {
    throw Error('LoRA 槽位已变化，请刷新')
  }
  const rows = []
  for (let index = 0; index < definitions.length; index += 1) {
    const definition = definitions[index]
    const row = requested === undefined ? definition : requested[index]
    validateRow(row, definition, index, names)
    if (requested === undefined) {
      rows.push({name: definition.name, strength: definition.strength, enabled: definition.enabled})
      continue
    }
    const {enabled, strength} = row
    if (definition.mode === 'stack') {
      const n = definition.slotNumber
      rows.push({name: row.name, strength, enabled})
      writeBinding(workflow, slots, args, definition.node, 'lora_name_' + n, 'string', row.name, 'lora_name_' + n)
      writeBinding(workflow, slots, args, definition.node, 'lora_switch_' + n, 'boolean', enabled, 'lora_switch_' + n)
      writeBinding(workflow, slots, args, definition.node, 'strength_model_' + n, 'number', strength, 'strength_model_' + n)
      continue
    }
    const targetName = enabled ? row.name : 'None'
    rows.push({name: targetName, strength, enabled})
    writeBinding(workflow, slots, args, definition.node, 'lora_name', 'string', targetName, `lora_name_${definition.node}`)
    writeBinding(workflow, slots, args, definition.node, 'strength_model', 'number', strength, `strength_model_${definition.node}`)
    writeBinding(workflow, slots, args, definition.node, 'strength_clip', 'number', strength, `strength_clip_${definition.node}`)
  }
  return rows
}

export function checkLoras(rows, steps) {
  const vars = {steps}
  rows.forEach(({name, enabled, strength}, index) => {
    const key = 'lora' + (index + 1)
    vars[key + '_name'] = name
    vars[key + '_switch'] = enabled
    vars[key + '_strength'] = strength
  })
  const errors = validateVarsSet(vars)
  if (errors.length) throw Error(errors.map(error => error.message).join(' / '))
}
