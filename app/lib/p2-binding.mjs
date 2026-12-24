import { isMossNativeTurboBase } from './family-plan.mjs';
import { modelRoleOfName, nativeChainOrder, rebuildNativeLoraChain } from './b2-lora-adapt.mjs';

const SHA256_RE = /^[0-9a-f]{64}$/;
const WEIGHT_MIN = -20;
const WEIGHT_MAX = 20;
const MAX_STACK_SLOTS = 10;
const BASE_CLASSES = new Set(['CheckpointLoaderSimple', 'UNETLoader']);
const LoRA_CLASSES = new Set(['LoraLoader', 'JosiaLoraStack']);
const KNOWN_CLASSES = new Set([...BASE_CLASSES, ...LoRA_CLASSES]);
const KNOWN_FAMILIES = new Set(['sdxl', 'sd15', 'flux', 'krea2', 'moss', 'qwen', 'fibo2']);
const STACK_INPUT_RE = /^(lora_name_|lora_switch_|strength_model_|strength_clip_)([1-9]|10)$/;
const ACCELERATOR_TAG_RE = /^(accelerator|accelerated|acceleration|speed[-_ ]?lora|distill(?:ed)?|4[-_ ]?step|4step|four[-_ ]?step|fourstep|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|加速|加速件|加速lora)$/;
const ACCELERATOR_NAME_RE = /(^|[^a-z0-9])(accelerat(?:or|ed|ion)|(?:4|6|8)[-_ ]?steps?[-_ ]?lora|four[-_ ]?step|4[-_ ]?step|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill(?:ed)?|speed[-_ ]?lora)(?=$|[^a-z0-9])|加速/;

export class BindingError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BindingError';
    this.code = code;
    Object.assign(this, details);
  }
}

function fail(code, message, details) {
  throw new BindingError(code, message, details);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function normalizeName(name) {
  return name.replace(/\\/g, '/');
}

function isKnownFamily(family) {
  return KNOWN_FAMILIES.has(family);
}

function nameProblem(value) {
  if (typeof value !== 'string' || !value.trim()) return '名称必须是非空字符串';
  if (value !== value.trim()) return '名称首尾不能有空白';
  if (value.includes('\0')) return '名称不能包含 NUL';
  if (/^none$/i.test(value)) return '名称不能是 None 占位符';
  const normalized = normalizeName(value);
  if (normalized.startsWith('/') || /^[a-z]:\//i.test(normalized)) return '名称必须是 ComfyUI 相对文件名';
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return '名称包含空路径段、. 或 ..';
  return null;
}

function isPlaceholder(name) {
  return name === 'None';
}

function isWeight(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= WEIGHT_MIN && value <= WEIGHT_MAX;
}

function isLink(value) {
  return Array.isArray(value) && value.length === 2
    && ((typeof value[0] === 'string' && value[0].trim().length > 0)
      || (typeof value[0] === 'number' && Number.isInteger(value[0]) && value[0] >= 0))
    && Number.isInteger(value[1]) && value[1] >= 0;
}

function isSuspiciousUnknown(classType, inputs) {
  if (/(lora|checkpoint|unet|diffusion.?model)/i.test(classType)) return true;
  if (!isRecord(inputs)) return false;
  return Object.keys(inputs).some((key) => (
    /^(ckpt_name|checkpoint_name|unet_name|diffusion_model_name|lora_name)$/i.test(key)
    || /^lora(?:_name)?_\d+$/i.test(key)
    || /^lora\d+_(?:name|switch|strength)$/i.test(key)
  ));
}

function analyzeGraph(graph) {
  const blockers = [];
  const nodes = [];
  const unrecognized = [];
  const slots = [];
  const components = [];
  const addBlocker = (code, message, details = {}) => blockers.push({ code, message, ...details });
  if (!isRecord(graph)) {
    addBlocker('invalid_graph', 'graph 必须是节点 ID 到节点的对象');
    return { nodes, unrecognized, blockers, slots, components };
  }

  for (const [nodeId, node] of Object.entries(graph)) {
    if (!isRecord(node) || typeof node.class_type !== 'string' || !node.class_type.trim()) {
      addBlocker('invalid_node', `节点 ${nodeId} 缺少有效的 class_type 或不是对象`, { nodeId });
      continue;
    }
    const classType = node.class_type;
    if (!KNOWN_CLASSES.has(classType)) {
      unrecognized.push({ id: nodeId, classType });
      if (isSuspiciousUnknown(classType, node.inputs)) {
        addBlocker('unsupported_component', `节点 ${nodeId}（${classType}）可能承载底模或 LoRA，当前绑定器不能确认其语义`, { nodeId, classType });
      }
      continue;
    }
    if (!isRecord(node.inputs)) {
      addBlocker('invalid_inputs', `节点 ${nodeId}（${classType}）缺少 inputs 对象`, { nodeId, classType });
      continue;
    }
    const inputs = node.inputs;
    const localBlockers = [];
    const note = (code, message, extra = {}) => localBlockers.push({ code, message, nodeId, classType, ...extra });

    if (BASE_CLASSES.has(classType)) {
      const input = classType === 'CheckpointLoaderSimple' ? 'ckpt_name' : 'unet_name';
      const allowed = new Set(classType === 'CheckpointLoaderSimple' ? [input] : [input, 'weight_dtype']);
      for (const key of Object.keys(inputs)) {
        if (!allowed.has(key)) note('unsupported_input', `节点 ${nodeId}（${classType}）含有未识别输入 ${key}`, { field: key });
      }
      const name = inputs[input];
      const problem = nameProblem(name);
      if (problem) note('invalid_model_name', `节点 ${nodeId}.${input}：${problem}`, { field: input });
      if (classType === 'UNETLoader' && hasOwn(inputs, 'weight_dtype')
        && (typeof inputs.weight_dtype !== 'string' || !inputs.weight_dtype.trim())) {
        note('invalid_weight_dtype', `节点 ${nodeId}.weight_dtype 必须是非空字符串`, { field: 'weight_dtype' });
      }
      if (localBlockers.length) {
        blockers.push(...localBlockers);
        continue;
      }
      const descriptor = { id: nodeId, classType, role: 'base', input, name };
      if (classType === 'UNETLoader') descriptor.weightDtype = inputs.weight_dtype ?? null;
      nodes.push(descriptor);
      continue;
    }

    if (classType === 'LoraLoader') {
      const allowed = new Set(['model', 'clip', 'lora_name', 'strength_model', 'strength_clip']);
      for (const key of Object.keys(inputs)) {
        if (!allowed.has(key)) note('unsupported_input', `节点 ${nodeId}（${classType}）含有未识别输入 ${key}`, { field: key });
      }
      for (const key of ['model', 'clip']) {
        if (hasOwn(inputs, key) && !isLink(inputs[key])) note('invalid_link', `节点 ${nodeId}.${key} 必须是有效的节点连线`, { field: key });
      }
      const name = inputs.lora_name;
      if (typeof name !== 'string' || !name || name !== name.trim()) {
        note('invalid_lora_name', `节点 ${nodeId}.lora_name 必须是非空字符串或 None`, { field: 'lora_name' });
      } else if (!isPlaceholder(name) && nameProblem(name)) {
        note('invalid_lora_name', `节点 ${nodeId}.lora_name：${nameProblem(name)}`, { field: 'lora_name' });
      }
      for (const key of ['strength_model', 'strength_clip']) {
        if (!isWeight(inputs[key])) {
          note('invalid_weight', `节点 ${nodeId}.${key} 必须是 ${WEIGHT_MIN}..${WEIGHT_MAX} 的有限数字`, { field: key });
        }
      }
      if (localBlockers.length) {
        blockers.push(...localBlockers);
        continue;
      }
      const empty = isPlaceholder(name);
      const descriptor = {
        id: nodeId,
        classType,
        role: 'lora',
        mode: 'single',
        slots: [{
          slot: 1,
          name,
          empty,
          enabled: !empty,
          strengthModel: inputs.strength_model,
          strengthClip: inputs.strength_clip,
        }],
      };
      nodes.push(descriptor);
      components.push({ nodeId, classType, mode: 'single', totalSwitch: null });
      slots.push({
        componentId: nodeId,
        classType,
        mode: 'single',
        slot: 1,
        name,
        normalizedName: empty ? null : normalizeName(name),
        empty,
        switchValue: null,
        strengthModel: inputs.strength_model,
        strengthClip: inputs.strength_clip,
        strengthModelKey: 'strength_model',
        strengthClipKey: 'strength_clip',
        switchKey: null,
        nameKey: 'lora_name',
      });
      continue;
    }

    const allowedFixed = new Set(['total_switch', 'lora_count', 'model', 'clip', 'cpu_offload']);
    for (const key of Object.keys(inputs)) {
      if (allowedFixed.has(key)) continue;
      const match = STACK_INPUT_RE.exec(key);
      if (!match) {
        note('unsupported_input', `堆栈节点 ${nodeId} 含有未识别输入 ${key}`, { field: key });
      }
    }
    for (const key of ['model', 'clip']) {
      if (hasOwn(inputs, key) && !isLink(inputs[key])) note('invalid_link', `节点 ${nodeId}.${key} 必须是有效的节点连线`, { field: key });
    }
    const totalSwitch = inputs.total_switch;
    const count = inputs.lora_count;
    if (typeof totalSwitch !== 'boolean') note('invalid_total_switch', `节点 ${nodeId}.total_switch 必须是布尔值`, { field: 'total_switch' });
    if (hasOwn(inputs, 'cpu_offload') && typeof inputs.cpu_offload !== 'boolean') {
      note('invalid_cpu_offload', `节点 ${nodeId}.cpu_offload 必须是布尔值`, { field: 'cpu_offload' });
    }
    if (!Number.isInteger(count) || count < 0 || count > MAX_STACK_SLOTS) {
      note('invalid_lora_count', `节点 ${nodeId}.lora_count 必须是 0..${MAX_STACK_SLOTS} 的整数`, { field: 'lora_count' });
    }
    const parsedSlots = [];
    if (Number.isInteger(count) && count >= 0 && count <= MAX_STACK_SLOTS) {
      for (let index = 1; index <= MAX_STACK_SLOTS; index += 1) {
        const nameKey = `lora_name_${index}`;
        const switchKey = `lora_switch_${index}`;
        const modelKey = `strength_model_${index}`;
        const clipKey = `strength_clip_${index}`;
        const present = [nameKey, switchKey, modelKey, clipKey].filter((key) => hasOwn(inputs, key));
        if (index > count) {
          if (present.length === 0) continue;
          const name = inputs[nameKey];
          // The node always carries all ten slot groups. Groups above lora_count
          // may be retained only as idle placeholders; the binder never writes
          // them and a real LoRA there must still be rejected as out of range.
          if (typeof name === 'string' && nameProblem(name) === null && !isPlaceholder(name)) {
            note('unsupported_input', `节点 ${nodeId} 的输入 ${nameKey} 超出 lora_count=${count} 且不是空闲占位`, { slot: index, field: nameKey });
            continue;
          }
          const missing = [nameKey, switchKey, modelKey, clipKey].filter((key) => !hasOwn(inputs, key));
          if (missing.length) {
            note('invalid_lora_slot', `节点 ${nodeId} 空闲槽位 ${index} 缺少输入 ${missing.join('、')}`, { slot: index, fields: missing });
            continue;
          }
          if (typeof name !== 'string' || !name || name !== name.trim()) {
            note('invalid_lora_name', `节点 ${nodeId} 空闲槽位 ${index} 的名称必须是非空字符串或 None`, { slot: index, field: nameKey });
          } else if (!isPlaceholder(name) && nameProblem(name)) {
            note('invalid_lora_name', `节点 ${nodeId} 空闲槽位 ${index}：${nameProblem(name)}`, { slot: index, field: nameKey });
          }
          if (typeof inputs[switchKey] !== 'boolean') {
            note('invalid_slot_switch', `节点 ${nodeId} 空闲槽位 ${index} 的开关必须是布尔值`, { slot: index, field: switchKey });
          }
          if (!isWeight(inputs[modelKey])) {
            note('invalid_weight', `节点 ${nodeId} 空闲槽位 ${index} 的 strength_model 必须是 ${WEIGHT_MIN}..${WEIGHT_MAX} 的有限数字`, { slot: index, field: modelKey });
          }
          if (!isWeight(inputs[clipKey])) {
            note('invalid_weight', `节点 ${nodeId} 空闲槽位 ${index} 的 strength_clip 必须是 ${WEIGHT_MIN}..${WEIGHT_MAX} 的有限数字`, { slot: index, field: clipKey });
          }
          continue;
        }
        const missing = [nameKey, switchKey, modelKey, clipKey].filter((key) => !hasOwn(inputs, key));
        if (missing.length) {
          note('invalid_lora_slot', `节点 ${nodeId} 槽位 ${index} 缺少输入 ${missing.join('、')}`, { slot: index, fields: missing });
          continue;
        }
        const name = inputs[nameKey];
        const switchValue = inputs[switchKey];
        const strengthModel = inputs[modelKey];
        const strengthClip = inputs[clipKey];
        let slotOk = true;
        if (typeof name !== 'string' || !name || name !== name.trim()) {
          note('invalid_lora_name', `节点 ${nodeId} 槽位 ${index} 的名称必须是非空字符串或 None`, { slot: index, field: nameKey });
          slotOk = false;
        } else if (!isPlaceholder(name) && nameProblem(name)) {
          note('invalid_lora_name', `节点 ${nodeId} 槽位 ${index}：${nameProblem(name)}`, { slot: index, field: nameKey });
          slotOk = false;
        }
        if (typeof switchValue !== 'boolean') {
          note('invalid_slot_switch', `节点 ${nodeId} 槽位 ${index} 的开关必须是布尔值`, { slot: index, field: switchKey });
          slotOk = false;
        }
        if (!isWeight(strengthModel)) {
          note('invalid_weight', `节点 ${nodeId} 槽位 ${index} 的 strength_model 必须是 ${WEIGHT_MIN}..${WEIGHT_MAX} 的有限数字`, { slot: index, field: modelKey });
          slotOk = false;
        }
        if (!isWeight(strengthClip)) {
          note('invalid_weight', `节点 ${nodeId} 槽位 ${index} 的 strength_clip 必须是 ${WEIGHT_MIN}..${WEIGHT_MAX} 的有限数字`, { slot: index, field: clipKey });
          slotOk = false;
        }
        if (slotOk) {
          const empty = isPlaceholder(name);
          parsedSlots.push({
            componentId: nodeId,
            classType,
            mode: 'stack',
            slot: index,
            name,
            normalizedName: empty ? null : normalizeName(name),
            empty,
            switchValue,
            strengthModel,
            strengthClip,
            strengthModelKey: modelKey,
            strengthClipKey: clipKey,
            switchKey,
            nameKey,
          });
        }
      }
    }
    if (localBlockers.length) {
      blockers.push(...localBlockers);
      continue;
    }
    nodes.push({
      id: nodeId,
      classType,
      role: 'lora',
      mode: 'stack',
      totalSwitch,
      loraCount: count,
      slots: parsedSlots.map((slot) => ({
        slot: slot.slot,
        name: slot.name,
        empty: slot.empty,
        switch: slot.switchValue,
        enabled: totalSwitch && slot.switchValue && !slot.empty,
        strengthModel: slot.strengthModel,
        strengthClip: slot.strengthClip,
      })),
    });
    components.push({ nodeId, classType, mode: 'stack', totalSwitch });
    slots.push(...parsedSlots);
  }

  const bases = nodes.filter((node) => node.role === 'base');
  const baseWasInvalid = blockers.some((blocker) => BASE_CLASSES.has(blocker.classType));
  if (bases.length === 0 && !baseWasInvalid) {
    addBlocker('missing_base', '工作流没有 CheckpointLoaderSimple 或 UNETLoader 底模节点');
  } else if (bases.length > 1) {
    addBlocker('ambiguous_base', `工作流含 ${bases.length} 个底模节点，无法确定应绑定哪一个`, { nodeIds: bases.map((node) => node.id) });
  }

  const named = new Map();
  for (const slot of slots) {
    if (slot.empty) continue;
    const group = named.get(slot.normalizedName) ?? [];
    group.push(slot);
    named.set(slot.normalizedName, group);
  }
  for (const [normalizedName, group] of named) {
    if (group.length < 2) continue;
    addBlocker('duplicate_lora_name', `LoRA「${normalizedName}」在多个槽位重复出现，无法确定应绑定哪一处`, {
      name: group[0].name,
      nodeIds: [...new Set(group.map((slot) => slot.componentId))],
      slots: group.map((slot) => ({ nodeId: slot.componentId, slot: slot.slot })),
    });
  }
  const stacks = components.filter((component) => component.mode === 'stack');
  if (stacks.length > 1) {
    addBlocker('ambiguous_lora_stack', `工作流含 ${stacks.length} 个 JosiaLoraStack，无法确定每个 LoRA 应绑定到哪一个堆栈`, {
      nodeIds: stacks.map((component) => component.nodeId),
    });
  }
  return { nodes, unrecognized, blockers, slots, components };
}

/**
 * Inspect an API graph without changing it. Only the four supported loader
 * classes are interpreted; unrelated unknown nodes are reported and kept out
 * of the binding plan.
 */
export function inspectBindings(graph) {
  const analysis = analyzeGraph(graph);
  return {
    ok: analysis.blockers.length === 0,
    nodes: analysis.nodes.map((node) => (node.role === 'lora'
      ? { ...node, slots: node.slots.map((slot) => ({ ...slot })) }
      : { ...node })),
    unrecognized: analysis.unrecognized.map((node) => ({ ...node })),
    blockers: analysis.blockers.map((blocker) => ({ ...blocker })),
  };
}

function indexModels(input) {
  const list = Array.isArray(input) ? input : isRecord(input) && Array.isArray(input.models) ? input.models : null;
  if (!list) fail('invalid_models', 'models 必须是模型档案数组或其 { models } 包装');
  const byId = new Map();
  const byName = new Map();
  for (const model of list) {
    if (!isRecord(model)) fail('invalid_model', '模型档案必须是对象');
    if (typeof model.id !== 'string' || !SHA256_RE.test(model.id)) fail('invalid_model_id', '模型 id 必须是 64 位小写 SHA-256 十六进制');
    if (hasOwn(model, 'sha256') && model.sha256 !== model.id) fail('model_hash_mismatch', `模型 ${model.id} 的 sha256 与 id 不一致`, { modelId: model.id });
    if (model.kind !== 'base' && model.kind !== 'lora') fail('invalid_model_kind', `模型 ${model.id} 的 kind 必须是 base 或 lora`, { modelId: model.id });
    const problem = nameProblem(model.name);
    if (problem) fail('invalid_model_name', `模型 ${model.id} 的 name 无效：${problem}`, { modelId: model.id });
    if (typeof model.family !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(model.family)) {
      fail('invalid_model_family', `模型 ${model.id} 的 family 必须是非空小写标记`, { modelId: model.id });
    }
    if (typeof model.available !== 'boolean') fail('invalid_model_availability', `模型 ${model.id} 的 available 必须是布尔值`, { modelId: model.id });
    if (hasOwn(model, 'tags') && (!Array.isArray(model.tags) || !model.tags.every((tag) => typeof tag === 'string'))) {
      fail('invalid_model_tags', `模型 ${model.id} 的 tags 必须是字符串数组`, { modelId: model.id });
    }
    const signature = JSON.stringify([
      model.id, model.sha256 ?? null, model.kind, model.name, model.family, model.available,
      [...(model.tags ?? [])].map((tag) => tag.trim().toLowerCase()).sort(),
    ]);
    const prior = byId.get(model.id);
    if (prior) {
      if (prior.signature !== signature) fail('ambiguous_model_id', `模型 id ${model.id} 对应了互相矛盾的档案`, { modelId: model.id });
      continue;
    }
    const record = { model, id: model.id, signature };
    byId.set(model.id, record);
    const key = `${model.kind}\0${normalizeName(model.name)}`;
    const group = byName.get(key) ?? [];
    group.push(model);
    byName.set(key, group);
  }
  return { byId, byName };
}

function isAcceleratorName(name) {
  const normalized = normalizeName(name).toLowerCase();
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return ACCELERATOR_NAME_RE.test(base);
}

function isAccelerator(model) {
  const observed = Array.isArray(model.tags) ? model.tags : [];
  if (observed.some((tag) => typeof tag === 'string' && ACCELERATOR_TAG_RE.test(tag.trim().toLowerCase()))) return true;
  return isAcceleratorName(model.name);
}

function selectedModel(catalog, id, kind) {
  const record = catalog.byId.get(id);
  if (!record) fail('model_not_found', `模型档案中找不到 ${id}`, { modelId: id });
  const model = record.model;
  if (model.kind !== kind) fail('model_kind_mismatch', `模型 ${id} 是 ${model.kind}，此处需要 ${kind}`, { modelId: id });
  if (!model.available) fail('model_unavailable', `模型「${model.name}」当前不可用`, { modelId: id });
  if (!isKnownFamily(model.family)) fail('model_family_unknown', `模型「${model.name}」架构未知，不能判定兼容性`, { modelId: id });
  return model;
}

/**
 * Rebuild a purely native LoraLoader chain so it carries the protected
 * accelerator nodes unchanged (name, `strength_model` and the shipped
 * `strength_clip`, MOSS ships 0) plus exactly the selected ordinary LoRAs.
 *
 * This is what makes one ordinary LoRA bindable on templates whose only native
 * node is a protected accelerator, and what makes an older ordinary node
 * possible to turn off. Returns null for a branched chain or an unverifiable
 * rebuild, so the caller keeps its original, explicit error.
 */
function rebuildNativeChain({ graph, analysis, roleBySlot, desired }) {
  const chain = nativeChainOrder(graph);
  if (chain === null) return null;
  const preserved = [];
  const removedOrdinary = [];
  for (const nodeId of chain.ids) {
    const slot = analysis.slots.find((item) => item.componentId === nodeId);
    const role = slot ? roleBySlot.get(slot) : null;
    const inputs = graph[nodeId]?.inputs;
    if (!isRecord(inputs)) return null;
    if (role && role.role === 'protected') {
      const name = inputs.lora_name;
      if (typeof name !== 'string' || !name || isPlaceholder(name)) return null;
      preserved.push({
        name,
        strength: inputs.strength_model,
        clipStrength: inputs.strength_clip,
      });
      continue;
    }
    removedOrdinary.push({
      nodeId,
      name: typeof inputs.lora_name === 'string' ? inputs.lora_name : '',
    });
  }
  let rebuilt;
  try {
    rebuilt = rebuildNativeLoraChain(graph, [
      ...preserved,
      ...desired.map((item) => ({
        name: item.model.name,
        strength: item.strength,
        clipStrength: item.strength,
      })),
    ]);
  } catch {
    return null;
  }
  if (analyzeGraph(rebuilt.workflow).blockers.length) return null;
  const changes = [];
  for (const nodeId of rebuilt.nodeIds.slice(preserved.length)) {
    changes.push({
      nodeId,
      classType: 'LoraLoader',
      field: 'lora_name',
      before: null,
      after: rebuilt.workflow[nodeId].inputs.lora_name,
    });
  }
  for (const item of removedOrdinary) {
    changes.push({ nodeId: item.nodeId, classType: 'LoraLoader', field: 'lora_name', before: item.name, after: null });
  }
  return { graph: rebuilt.workflow, changes };
}

/**
 * Bind a ranked base/LoRA selection to a cloned API graph.
 * A single selected strength is applied to both model and CLIP branches.
 */
export function bindSelection(args) {
  if (!isRecord(args)) fail('invalid_arguments', 'bindSelection 需要 { graph, models, selection }');
  const { graph, models, selection } = args;
  const analysis = analyzeGraph(graph);
  if (analysis.blockers.length) {
    const first = analysis.blockers[0];
    fail(first.code, `工作流检查未通过：${first.message}`, { blockers: analysis.blockers.map((blocker) => ({ ...blocker })) });
  }
  const catalog = indexModels(models);
  if (!isRecord(selection)) fail('invalid_selection', 'selection 必须是 { baseId, loras } 对象');
  if (typeof selection.baseId !== 'string' || !selection.baseId) fail('invalid_selection', 'selection.baseId 必须是非空字符串');
  if (!Array.isArray(selection.loras)) fail('invalid_selection', 'selection.loras 必须是数组');
  const baseModel = selectedModel(catalog, selection.baseId, 'base');
  const baseRole = modelRoleOfName(baseModel.name);
  if (baseRole !== 'base') {
    fail('base_role_mismatch', `模型「${baseModel.name}」是 ${baseRole === 'clip' ? '文本编码器' : 'VAE'}，不能作为底模绑定`, { modelId: baseModel.id, role: baseRole });
  }
  if ((catalog.byName.get(`base\0${normalizeName(baseModel.name)}`) ?? []).length !== 1) {
    fail('ambiguous_model_name', `底模文件名「${baseModel.name}」对应多个档案版本，无法生成无歧义的图`, { name: baseModel.name });
  }

  const chosenIds = new Set();
  const desired = [];
  for (const item of selection.loras) {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id) fail('invalid_selection', 'selection.loras 每项必须是 { id, strength }');
    if (typeof item.strength !== 'number' || !isWeight(item.strength)) {
      fail('invalid_lora_strength', `LoRA ${item.id} 的 strength 必须是 ${WEIGHT_MIN}..${WEIGHT_MAX} 的有限数字`, { modelId: item.id });
    }
    if (chosenIds.has(item.id)) fail('duplicate_selection_lora', `selection.loras 重复选择 ${item.id}`, { modelId: item.id });
    chosenIds.add(item.id);
    const model = selectedModel(catalog, item.id, 'lora');
    if (model.family !== baseModel.family) {
      fail('incompatible_family', `LoRA「${model.name}」架构 ${model.family} 与底模「${baseModel.name}」架构 ${baseModel.family} 不兼容`, {
        baseId: baseModel.id,
        loraId: model.id,
        baseFamily: baseModel.family,
        loraFamily: model.family,
      });
    }
    if (isAccelerator(model)) {
      fail('accelerator_not_bindable', `LoRA「${model.name}」被标记或命名为加速件，不通过底模与 LoRA 绑定器启用、停用或调权`, { modelId: model.id });
    }
    if ((catalog.byName.get(`lora\0${normalizeName(model.name)}`) ?? []).length !== 1) {
      fail('ambiguous_model_name', `LoRA 文件名「${model.name}」对应多个档案版本，无法生成无歧义的图`, { name: model.name });
    }
    desired.push({ id: model.id, model, normalizedName: normalizeName(model.name), strength: item.strength === 0 ? 0 : item.strength });
  }

  const desiredById = new Map(desired.map((item) => [item.id, item]));
  const roleBySlot = new Map();
  for (const slot of analysis.slots) {
    if (slot.empty) {
      roleBySlot.set(slot, { role: 'empty' });
      continue;
    }
    const matches = catalog.byName.get(`lora\0${slot.normalizedName}`) ?? [];
    if (matches.length > 1) {
      fail('ambiguous_model_name', `工作流槽位中的 LoRA「${slot.name}」对应多个档案版本，无法确定其身份`, { name: slot.name, nodeId: slot.componentId, slot: slot.slot });
    }
    if (matches.length === 0) {
      roleBySlot.set(slot, { role: 'protected', reason: 'unknown' });
      continue;
    }
    const model = matches[0];
    if (desiredById.has(model.id)) {
      roleBySlot.set(slot, { role: 'selected-existing', model });
    } else if (isAccelerator(model)) {
      roleBySlot.set(slot, { role: 'protected', reason: 'accelerator', model });
    } else {
      roleBySlot.set(slot, { role: 'ordinary', model });
    }
  }

  const componentById = new Map(analysis.components.map((component) => [component.nodeId, component]));
  const componentSlots = new Map(analysis.components.map((component) => [
    component.nodeId,
    analysis.slots.filter((slot) => slot.componentId === component.nodeId),
  ]));
  const desiredBySlot = new Map();
  for (const slot of analysis.slots) {
    const role = roleBySlot.get(slot);
    if (role.role === 'selected-existing') desiredBySlot.set(slot, desiredById.get(role.model.id));
  }
  const pending = desired.filter((item) => !analysis.slots.some((slot) => {
    const role = roleBySlot.get(slot);
    return role.role === 'selected-existing' && role.model.id === item.id;
  }));
  const emptySlots = analysis.slots.filter((slot) => roleBySlot.get(slot).role === 'empty');
  const ordinaryStandalone = analysis.slots.filter((slot) => roleBySlot.get(slot).role === 'ordinary' && slot.mode === 'single');
  const ordinaryStack = analysis.slots.filter((slot) => roleBySlot.get(slot).role === 'ordinary' && slot.mode === 'stack');
  const hasStack = analysis.components.some((component) => component.mode === 'stack');
  const writableSlots = emptySlots.length + ordinaryStack.length + ordinaryStandalone.length;
  // A native graph that cannot take the selection in place — too few ordinary
  // slots (templates whose only LoraLoader is a protected accelerator) or fewer
  // selected LoRAs than existing ordinary nodes (turning old slots off) — is
  // rebuilt instead of failing. Protected accelerators are preserved in both
  // directions, so `cannot_disable_lora_loader` only remains for mixed graphs.
  if (!hasStack
    && (pending.length > writableSlots || pending.length < ordinaryStandalone.length)) {
    const rebuilt = rebuildNativeChain({ graph, analysis, roleBySlot, desired });
    if (rebuilt) {
      const bound = bindSelection({ graph: rebuilt.graph, models, selection });
      return { graph: bound.graph, changes: [...rebuilt.changes, ...bound.changes] };
    }
  }
  if (pending.length < ordinaryStandalone.length) {
    fail('cannot_disable_lora_loader', 'LoraLoader 没有独立开关，现有普通 LoRA 不能被静默停用，也没有足够的新选择来原位替换它', {
      nodeIds: ordinaryStandalone.map((slot) => slot.componentId),
      active: ordinaryStandalone.length,
      selected: pending.length,
    });
  }
  if (pending.length > emptySlots.length + ordinaryStack.length + ordinaryStandalone.length) {
    const protectedCount = [...roleBySlot.values()].filter((role) => role.role === 'protected').length;
    fail('insufficient_slots', `需要新增 ${pending.length} 个 LoRA，但只有 ${emptySlots.length + ordinaryStack.length + ordinaryStandalone.length} 个可写槽位（受保护 ${protectedCount} 个）`, {
      needed: pending.length,
      available: emptySlots.length + ordinaryStack.length + ordinaryStandalone.length,
      protectedCount,
    });
  }
  let cursor = 0;
  for (const slot of ordinaryStandalone) desiredBySlot.set(slot, pending[cursor++]);
  for (const slot of [...emptySlots, ...ordinaryStack]) {
    if (cursor >= pending.length) break;
    desiredBySlot.set(slot, pending[cursor++]);
  }
  if (cursor !== pending.length) fail('insufficient_slots', `仍有 ${pending.length - cursor} 个 LoRA 没有可写槽位`, { remaining: pending.length - cursor });

  const willActivate = (component) => component.mode === 'stack'
    && (component.totalSwitch || componentSlots.get(component.nodeId).some((slot) => desiredBySlot.has(slot)));
  const baseNode = analysis.nodes.find((node) => node.role === 'base');
  const baseInputs = graph[baseNode.id].inputs;
  const baseChanged = normalizeName(baseModel.name) !== normalizeName(baseInputs[baseNode.input]);
  const offloadFixedAccelerator = isMossNativeTurboBase(baseModel);
  const disabledAccelerators = new Set();
  for (const slot of analysis.slots) {
    const role = roleBySlot.get(slot);
    if (role.role !== 'protected') continue;
    const willRun = slot.mode === 'single'
      || (willActivate(componentById.get(slot.componentId)) && slot.switchValue);
    if (!willRun) continue;
    const acceleratorSlot = role.reason === 'accelerator'
      || (role.reason === 'unknown' && isAcceleratorName(slot.name));
    if (offloadFixedAccelerator && acceleratorSlot) {
      disabledAccelerators.add(slot);
      continue;
    }
    if (role.reason === 'accelerator') {
      if (!isKnownFamily(role.model.family)) {
        fail('protected_accelerator_family_unknown', `现有加速件「${slot.name}」架构未知，无法核对与目标底模 ${baseModel.family} 的兼容性`, {
          nodeId: slot.componentId,
          slot: slot.slot,
          modelId: role.model.id,
        });
      }
      if (role.model.family !== baseModel.family) {
        fail('protected_accelerator_incompatible', `现有加速件「${slot.name}」属于 ${role.model.family}，与目标底模架构 ${baseModel.family} 冲突；加速件受保护，不能关闭或替换`, {
          nodeId: slot.componentId,
          slot: slot.slot,
          modelId: role.model.id,
        });
      }
    } else if (baseChanged) {
      if (isAcceleratorName(slot.name)) {
        fail('protected_accelerator_unverified', `现有加速件「${slot.name}」疑似加速件但未入库，无法核对与目标底模 ${baseModel.family} 的兼容性`, {
          nodeId: slot.componentId,
          slot: slot.slot,
          name: slot.name,
        });
      }
      if (role.reason === 'unknown') {
        fail('protected_lora_unverified', `现有未入库 LoRA「${slot.name}」架构未知，不能随底模切换原样保留`, {
          nodeId: slot.componentId,
          slot: slot.slot,
          name: slot.name,
        });
      }
    }
  }
  for (const component of analysis.components) {
    if (component.mode !== 'stack' || component.totalSwitch || !willActivate(component)) continue;
    const latent = componentSlots.get(component.nodeId).find((slot) => (
      roleBySlot.get(slot).role === 'protected'
      && !disabledAccelerators.has(slot)
      && slot.switchValue === true
    ));
    if (latent) {
      fail('protected_latent_would_activate', `节点 ${component.nodeId} 的总开关关闭，但未选中的槽位 ${latent.slot}「${latent.name}」仍为启用配置；开启总开关会误启用它`, {
        nodeId: component.nodeId,
        slot: latent.slot,
      });
    }
  }

  const updates = [];
  const plan = (nodeId, classType, field, before, after) => {
    if (!Object.is(before, after)) updates.push({ nodeId, classType, field, before, after });
  };
  plan(baseNode.id, baseNode.classType, baseNode.input, baseInputs[baseNode.input], baseModel.name);

  for (const component of analysis.components) {
    const inputs = graph[component.nodeId].inputs;
    if (component.mode === 'stack') {
      if (!willActivate(component)) continue;
      if (component.totalSwitch === false) plan(component.nodeId, component.classType, 'total_switch', false, true);
      for (const slot of componentSlots.get(component.nodeId)) {
        if (disabledAccelerators.has(slot)) {
          plan(component.nodeId, component.classType, slot.switchKey, inputs[slot.switchKey], false);
          continue;
        }
        const chosen = desiredBySlot.get(slot);
        if (chosen) {
          plan(component.nodeId, component.classType, slot.nameKey, inputs[slot.nameKey], chosen.model.name);
          plan(component.nodeId, component.classType, slot.switchKey, inputs[slot.switchKey], true);
          plan(component.nodeId, component.classType, slot.strengthModelKey, inputs[slot.strengthModelKey], chosen.strength);
          plan(component.nodeId, component.classType, slot.strengthClipKey, inputs[slot.strengthClipKey], chosen.strength);
          continue;
        }
        const role = roleBySlot.get(slot);
        if (role.role === 'ordinary' && slot.switchValue === true) {
          plan(component.nodeId, component.classType, slot.switchKey, true, false);
        }
      }
      continue;
    }
    const slot = componentSlots.get(component.nodeId)[0];
    const role = roleBySlot.get(slot);
    const chosen = desiredBySlot.get(slot);
    if (disabledAccelerators.has(slot)) {
      plan(component.nodeId, component.classType, 'lora_name', inputs.lora_name, 'None');
      continue;
    }
    if (chosen) {
      plan(component.nodeId, component.classType, 'lora_name', inputs.lora_name, chosen.model.name);
      plan(component.nodeId, component.classType, 'strength_model', inputs.strength_model, chosen.strength);
      plan(component.nodeId, component.classType, 'strength_clip', inputs.strength_clip, chosen.strength);
    } else if (role.role === 'ordinary') {
      fail('cannot_disable_lora_loader', `LoraLoader 节点 ${component.nodeId} 的普通 LoRA「${slot.name}」不能用开关停用`, { nodeId: component.nodeId });
    }
  }

  let cloned;
  try {
    cloned = structuredClone(graph);
  } catch (error) {
    fail('uncloneable_graph', `无法克隆工作流：${error.message}`);
  }
  const changes = [];
  for (const update of updates) {
    cloned[update.nodeId].inputs[update.field] = update.after;
    changes.push({ ...update });
  }
  return { graph: cloned, changes };
}
