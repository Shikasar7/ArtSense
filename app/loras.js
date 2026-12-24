import {validateVarsSet} from './lib/guard.mjs'
import {resolveComfyUrl} from './service.js'
import {
  NATIVE_LORA_CLASS,
  applyNativeLoraChainInPlace,
  isAcceleratorName,
  nativeChainOrder,
  nativeLoraIds,
  nativeLoraRows,
  loraLayout,
  normalizeLoraRows,
  pruneEmptyLoras,
} from './lib/b2-lora-adapt.mjs'

const STACK_SLOT_LIMIT = 10
const NATIVE_CLASS = NATIVE_LORA_CLASS
const LEGACY_CLASS = 'JosiaLoraStack'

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

function numericIdOrder(left, right) {
  const a = Number(left)
  const b = Number(right)
  if (Number.isFinite(a) && Number.isFinite(b) && a !== b) return a - b
  return left.localeCompare(right)
}

/**
 * Describe manual LoRA rows for every supported node family.
 *
 * Stock `LoraLoader` nodes are reported in chain order (head → tail) so the
 * dynamic 0..N splice keeps a stable component order. Legacy `JosiaLoraStack`
 * workflows stay readable and keep their original 1..10 numbering, which is
 * what makes old local templates keep working.
 */
export function describe(workflow, slots = []) {
  if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) return []
  const layout = loraLayout(workflow)
  if (layout.legacy.length > 1) return []
  const rows = []
  if (layout.legacy.length === 1) {
    const nodeId = layout.legacy[0]
    rows.push(...stackRows(nodeId, workflow[nodeId], slots))
  }
  const order = nativeChainOrder(workflow)
  const ids = order === null ? [...layout.native].sort(numericIdOrder) : order.ids
  for (const nodeId of ids) rows.push(...loaderRows(nodeId, workflow[nodeId], slots))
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

/**
 * List local LoRA files. Stock `LoraLoader` is authoritative; the legacy stack
 * node is only an extra source when the custom node happens to be installed.
 */
export async function listLoras(baseUrl) {
  const url = resolveComfyUrl(baseUrl)
  const nodes = [NATIVE_CLASS, LEGACY_CLASS]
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
  const min = definition?.min ?? -20
  const max = definition?.max ?? 20
  if (!row || typeof row.enabled !== 'boolean' || !Number.isFinite(row.strength)
    || row.strength < min || row.strength > max) {
    throw Error('LoRA ' + n + ' 强度范围为 ' + min + ' 到 ' + max)
  }
  if ((row.name === 'None' && row.enabled) || typeof row.name !== 'string'
    || (definition && row.name !== definition.name && !names?.includes(row.name))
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

const NATIVE_LORA_INPUT = /^\d+\.inputs\.(?:lora_name|strength_model|strength_clip)$/

function normalizedLoraName(value) {
  return typeof value === 'string' ? value.replaceAll('\\', '/').toLowerCase() : ''
}

/**
 * Rebuild a stock `LoraLoader` chain to exactly the enabled rows (0..N) and
 * drop the template slots that pointed at the replaced nodes.
 *
 * Fixed accelerator nodes are protected: they are never deleted, their
 * `strength_clip` keeps the value shipped with the template (MOSS ships 0), and
 * a manual row that names one only keeps that node instead of stacking a second
 * copy of it. Ordinary rows (0..N) are appended after the protected nodes, so
 * the accelerator still loads the base model it was wired for.
 */
function spliceNativeLoras(workflow, slots, args, requested, names) {
  const rows = []
  for (let index = 0; index < requested.length; index += 1) {
    const row = requested[index]
    validateRow(row, null, index, names)
    rows.push(row)
  }
  const protectedRows = []
  const protectedByName = new Map()
  for (const row of nativeLoraRows(workflow)) {
    if (!isAcceleratorName(row.name)) continue
    protectedRows.push(row)
    const key = normalizedLoraName(row.name)
    if (!protectedByName.has(key)) protectedByName.set(key, row)
  }
  const ordinary = []
  for (const row of rows) {
    if (!row.enabled || typeof row.name !== 'string' || !row.name || row.name === 'None') continue
    // 受保护的加速件不能被手动行重复写入，也不会被关掉。
    if (protectedByName.has(normalizedLoraName(row.name))) continue
    ordinary.push({name: row.name, strength: row.strength, clipStrength: row.strength})
  }
  const result = applyNativeLoraChainInPlace(workflow, [
    ...protectedRows.map(row => ({name: row.name, strength: row.strength, clipStrength: row.clipStrength})),
    ...ordinary,
  ])
  if (!Array.isArray(slots)) throw Error('工作流缺少参数槽位表')
  const liveNative = new Set(result.nodeIds)
  for (let index = slots.length - 1; index >= 0; index -= 1) {
    const slot = slots[index]
    const binds = slot?.bind === undefined ? [] : Array.isArray(slot.bind) ? slot.bind : [slot.bind]
    const loraBinds = binds.filter(bind => typeof bind === 'string' && NATIVE_LORA_INPUT.test(bind))
    if (!loraBinds.length) continue
    const stillLive = loraBinds.some(bind => liveNative.has(String(bind).split('.')[0]))
    if (stillLive) continue
    if (Object.hasOwn(args, slot.name)) delete args[slot.name]
    slots.splice(index, 1)
  }
  const fixedNodes = new Map()
  result.nodeIds.slice(0, protectedRows.length).forEach((nodeId, index) => {
    const key = normalizedLoraName(protectedRows[index].name)
    if (!fixedNodes.has(key)) fixedNodes.set(key, {nodeId, row: protectedRows[index]})
  })
  const ordinaryNodes = result.nodeIds.slice(protectedRows.length)
  let cursor = 0
  return rows.map((row, index) => {
    const key = row.enabled === true ? normalizedLoraName(row.name) : ''
    const fixed = key ? fixedNodes.get(key) : undefined
    if (fixed) {
      return {
        name: fixed.row.name,
        strength: Number(fixed.row.strength.toFixed(6)),
        enabled: true,
        fixed: true,
        n: index + 1,
        node: fixed.nodeId,
        mode: 'single',
      }
    }
    const node = row.enabled ? ordinaryNodes[cursor++] ?? null : null
    return {
      name: row.enabled ? row.name : 'None',
      strength: row.strength,
      enabled: !!row.enabled,
      n: index + 1,
      node,
      mode: 'single',
    }
  })
}

/**
 * Apply the requested LoRA rows to a workflow.
 *
 * Two paths:
 *  - legacy `JosiaLoraStack`: written field-by-field through template slots
 *    exactly as before, so old local templates keep working;
 *  - stock `LoraLoader` (or a graph with no LoRA node at all): the native chain
 *    is rebuilt to exactly the enabled rows, which supports 0..N LoRAs.
 */
export function configure(workflow, slots, args, requested, names) {
  const layout = loraLayout(workflow)
  if (requested !== undefined && !Array.isArray(requested)) {
    throw Error('LoRA 参数必须是数组')
  }
  if (requested !== undefined && !layout.legacy.length) {
    return spliceNativeLoras(workflow, slots, args, requested, names)
  }
  const definitions = describe(workflow, slots)
  if (requested !== undefined && requested.length !== definitions.length) {
    throw Error('LoRA 槽位已变化，请刷新')
  }
  const rows = []
  for (let index = 0; index < definitions.length; index += 1) {
    const definition = definitions[index]
    const row = requested === undefined ? definition : requested[index]
    if (!row) throw Error('LoRA 槽位已变化，请刷新')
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
  // A mixed graph (legacy stack + native loaders) keeps the stack path above.
  // Only leftover empty native placeholders are pruned, so no empty LoRA node
  // is ever submitted while the legacy stack keeps its own 1..10 numbering.
  if (nativeLoraIds(workflow).length) {
    const pruned = pruneEmptyLoras(workflow)
    for (const key of Object.keys(workflow)) delete workflow[key]
    for (const [key, value] of Object.entries(pruned.workflow)) workflow[key] = value
    const removed = new Set(pruned.removed)
    if (removed.size) {
      for (let index = slots.length - 1; index >= 0; index -= 1) {
        const slot = slots[index]
        const binds = slot?.bind === undefined ? [] : Array.isArray(slot.bind) ? slot.bind : [slot.bind]
        const stale = binds.some(bind => typeof bind === 'string'
          && NATIVE_LORA_INPUT.test(bind) && removed.has(String(bind).split('.')[0]))
        if (!stale) continue
        if (Object.hasOwn(args, slot.name)) delete args[slot.name]
        slots.splice(index, 1)
      }
    }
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

export {normalizeLoraRows, isAcceleratorName}
