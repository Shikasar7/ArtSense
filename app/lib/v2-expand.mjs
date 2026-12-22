import { bindSelection, inspectBindings } from './p2-binding.mjs';

const MAX_STACK_SLOTS = 10;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLink(value) {
  return Array.isArray(value)
    && value.length === 2
    && ((typeof value[0] === 'string' && value[0].trim().length > 0)
      || (typeof value[0] === 'number' && Number.isInteger(value[0]) && value[0] >= 0))
    && Number.isInteger(value[1])
    && value[1] >= 0;
}

function sourceId(link) {
  return String(link[0]);
}

function addConsumer(consumers, nodeId, slot, edge) {
  let bySlot = consumers.get(nodeId);
  if (!bySlot) {
    bySlot = new Map();
    consumers.set(nodeId, bySlot);
  }
  const list = bySlot.get(slot) ?? [];
  list.push(edge);
  bySlot.set(slot, list);
}

function buildConsumers(graph) {
  const consumers = new Map();
  for (const [nodeId, node] of Object.entries(graph)) {
    if (!isRecord(node) || !isRecord(node.inputs)) continue;
    for (const [inputKey, value] of Object.entries(node.inputs)) {
      if (!isLink(value)) continue;
      const source = sourceId(value);
      if (!isRecord(graph[source])) continue;
      addConsumer(consumers, source, value[1], { nodeId, inputKey, slot: value[1] });
    }
  }
  return consumers;
}

function consumersOf(consumers, nodeId, slot) {
  return consumers.get(nodeId)?.get(slot) ?? [];
}

function hasLoraUpstream(graph, startId, loraIds) {
  const pending = [startId];
  const visited = new Set();
  while (pending.length) {
    const nodeId = pending.pop();
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);
    const node = graph[nodeId];
    if (!isRecord(node) || !isRecord(node.inputs)) continue;
    for (const value of Object.values(node.inputs)) {
      if (!isLink(value)) continue;
      const source = sourceId(value);
      if (loraIds.has(source)) return true;
      if (isRecord(graph[source]) && !visited.has(source)) pending.push(source);
    }
  }
  return false;
}

/**
 * Follow one unbroken chain of unknown model/CLIP processors. Every output on
 * the way must have exactly one consumer, and the chain may not pass through a
 * LoRA node unless that node is the requested endpoint.
 */
function followsSingleUnknownChain(consumers, loraIds, fromId, fromSlot, targetId, targetInput) {
  let currentId = fromId;
  let currentSlot = fromSlot;
  const visited = new Set();
  for (;;) {
    const edges = consumersOf(consumers, currentId, currentSlot);
    if (edges.length !== 1) return false;
    const edge = edges[0];
    if (edge.nodeId === targetId && edge.inputKey === targetInput) return true;
    if (loraIds.has(edge.nodeId) || visited.has(edge.nodeId)) return false;
    visited.add(edge.nodeId);
    currentId = edge.nodeId;
    currentSlot = 0;
  }
}

function validateKnownOutputSlots(consumers, base, loraIds) {
  for (const [nodeId, bySlot] of consumers) {
    if (nodeId === base.id) {
      const allowed = base.classType === 'CheckpointLoaderSimple'
        ? new Set([0, 1, 2])
        : new Set([0]);
      for (const slot of bySlot.keys()) {
        if (!allowed.has(slot)) return false;
      }
      continue;
    }
    if (!loraIds.has(nodeId)) continue;
    for (const slot of bySlot.keys()) {
      if (slot !== 0 && slot !== 1) return false;
    }
  }
  return true;
}

/**
 * Return the ordered chain tail when all existing LoRA components form one
 * connected model/clip chain. Anything branched, bypassed, disconnected or
 * wired through an unrecognized layout is rejected.
 */
function analyzeChain(graph, report) {
  const base = report.nodes.find((node) => node.role === 'base');
  const loras = report.nodes.filter((node) => node.role === 'lora');
  if (!base) return null;
  const loraIds = new Set(loras.map((node) => node.id));
  const consumers = buildConsumers(graph);
  if (!validateKnownOutputSlots(consumers, base, loraIds)) return null;

  if (loras.length === 0) {
    // A new LoraLoader needs both model and CLIP inputs. UNETLoader exposes
    // only MODEL, so an empty UNET graph cannot be extended safely.
    if (base.classType !== 'CheckpointLoaderSimple') return null;
    return { tail: base.id, ordered: [] };
  }

  for (const lora of loras) {
    const inputs = graph[lora.id].inputs;
    if (!isLink(inputs.model) || inputs.model[1] !== 0) return null;
    if (!isLink(inputs.clip)) return null;
    const modelSource = sourceId(inputs.model);
    const clipSource = sourceId(inputs.clip);
    if (!isRecord(graph[modelSource]) || !isRecord(graph[clipSource])) return null;
    if (clipSource === base.id) {
      if (base.classType !== 'CheckpointLoaderSimple' || inputs.clip[1] !== 1) return null;
    } else if (loraIds.has(clipSource)) {
      if (inputs.clip[1] !== 1) return null;
    }
  }

  const predecessor = new Map();
  const successor = new Map();
  for (const lora of loras) {
    const modelSource = sourceId(graph[lora.id].inputs.model);
    if (!loraIds.has(modelSource)) continue;
    if (modelSource === lora.id || successor.has(modelSource)) return null;
    predecessor.set(lora.id, modelSource);
    successor.set(modelSource, lora.id);
  }
  const roots = loras.map((node) => node.id).filter((nodeId) => !predecessor.has(nodeId));
  if (roots.length !== 1) return null;

  const ordered = [];
  const visited = new Set();
  for (let current = roots[0]; current !== undefined; current = successor.get(current)) {
    if (visited.has(current)) return null;
    visited.add(current);
    ordered.push(current);
  }
  if (visited.size !== loras.length) return null;

  for (let index = 0; index < ordered.length - 1; index += 1) {
    const current = ordered[index];
    const next = ordered[index + 1];
    const modelEdges = consumersOf(consumers, current, 0);
    if (modelEdges.length !== 1 || modelEdges[0].nodeId !== next || modelEdges[0].inputKey !== 'model') return null;
    const clipEdges = consumersOf(consumers, current, 1);
    if (clipEdges.length !== 1 || clipEdges[0].nodeId !== next || clipEdges[0].inputKey !== 'clip') return null;
    const nextClip = graph[next].inputs.clip;
    if (sourceId(nextClip) !== current || nextClip[1] !== 1) return null;
  }

  const root = ordered[0];
  const tail = ordered[ordered.length - 1];
  const rootModel = graph[root].inputs.model;
  const rootModelSource = sourceId(rootModel);
  if (rootModelSource === base.id) {
    const edges = consumersOf(consumers, base.id, 0);
    if (edges.length !== 1 || edges[0].nodeId !== root || edges[0].inputKey !== 'model') return null;
  } else {
    if (loraIds.has(rootModelSource)) return null;
    if (!followsSingleUnknownChain(consumers, loraIds, base.id, 0, root, 'model')) return null;
    const edges = consumersOf(consumers, rootModelSource, rootModel[1]);
    if (edges.length !== 1 || edges[0].nodeId !== root || edges[0].inputKey !== 'model') return null;
  }

  const rootClip = graph[root].inputs.clip;
  const rootClipSource = sourceId(rootClip);
  if (base.classType === 'CheckpointLoaderSimple') {
    const ok = rootClipSource === base.id
      ? rootClip[1] === 1
        && consumersOf(consumers, base.id, 1).length === 1
        && consumersOf(consumers, base.id, 1)[0].nodeId === root
        && consumersOf(consumers, base.id, 1)[0].inputKey === 'clip'
      : followsSingleUnknownChain(consumers, loraIds, base.id, 1, root, 'clip');
    if (!ok) return null;
  } else {
    if (rootClipSource === base.id || loraIds.has(rootClipSource)) return null;
    if (hasLoraUpstream(graph, rootClipSource, loraIds)) return null;
    const edges = consumersOf(consumers, rootClipSource, rootClip[1]);
    if (edges.length !== 1 || edges[0].nodeId !== root || edges[0].inputKey !== 'clip') return null;
  }

  const tailModelEdges = consumersOf(consumers, tail, 0);
  if (tailModelEdges.some((edge) => loraIds.has(edge.nodeId))) return null;
  const tailClipEdges = consumersOf(consumers, tail, 1);
  if (tailClipEdges.some((edge) => loraIds.has(edge.nodeId))) return null;
  return { tail, ordered };
}

function ensureStackGroups(inputs, fromCount, toCount) {
  for (let index = fromCount + 1; index <= toCount; index += 1) {
    const keys = [
      `lora_name_${index}`,
      `lora_switch_${index}`,
      `strength_model_${index}`,
      `strength_clip_${index}`,
    ];
    const present = keys.filter((key) => Object.hasOwn(inputs, key));
    if (present.length === keys.length) continue;
    if (present.length !== 0) return false;
    inputs[`lora_name_${index}`] = 'None';
    inputs[`lora_switch_${index}`] = false;
    inputs[`strength_model_${index}`] = 1;
    inputs[`strength_clip_${index}`] = 1;
  }
  return true;
}

function nextNodeId(graph) {
  const used = new Set(Object.keys(graph));
  let max = 0;
  for (const id of used) {
    if (!/^(0|[1-9][0-9]*)$/.test(id)) continue;
    const numeric = Number(id);
    if (Number.isSafeInteger(numeric) && numeric > max) max = numeric;
  }
  if (max < Number.MAX_SAFE_INTEGER) {
    let candidate = max + 1;
    while (used.has(String(candidate))) candidate += 1;
    if (Number.isSafeInteger(candidate)) return String(candidate);
  }
  for (let candidate = 1; candidate < Number.MAX_SAFE_INTEGER; candidate += 1) {
    if (!used.has(String(candidate))) return String(candidate);
  }
  let suffix = 1;
  while (used.has(`expand_${suffix}`)) suffix += 1;
  return `expand_${suffix}`;
}

function collectTailReferences(graph, tailId) {
  const references = [];
  for (const [nodeId, node] of Object.entries(graph)) {
    if (!isRecord(node) || !isRecord(node.inputs)) continue;
    for (const [inputKey, value] of Object.entries(node.inputs)) {
      if (!isLink(value) || sourceId(value) !== tailId) continue;
      if (value[1] !== 0 && value[1] !== 1) continue;
      references.push({ nodeId, inputKey, slot: value[1] });
    }
  }
  return references;
}

function appendLoaders(graph, tailId, count) {
  const references = collectTailReferences(graph, tailId);
  let previous = tailId;
  for (let index = 0; index < count; index += 1) {
    const nodeId = nextNodeId(graph);
    graph[nodeId] = {
      class_type: 'LoraLoader',
      inputs: {
        model: [previous, 0],
        clip: [previous, 1],
        lora_name: 'None',
        strength_model: 1,
        strength_clip: 1,
      },
    };
    previous = nodeId;
  }
  for (const reference of references) {
    graph[reference.nodeId].inputs[reference.inputKey] = [previous, reference.slot];
  }
}

function expandGraph(graph, report, topology, deficit) {
  let clone;
  try {
    clone = structuredClone(graph);
  } catch {
    return null;
  }
  let remaining = deficit;
  const stack = report.nodes.find((node) => node.role === 'lora' && node.mode === 'stack');
  if (stack && remaining > 0) {
    const capacity = Math.min(MAX_STACK_SLOTS - stack.loraCount, remaining);
    if (capacity > 0) {
      const nextCount = stack.loraCount + capacity;
      if (!ensureStackGroups(clone[stack.id].inputs, stack.loraCount, nextCount)) return null;
      clone[stack.id].inputs.lora_count = nextCount;
      remaining -= capacity;
    }
  }
  if (remaining > 0) {
    if (!topology) return null;
    appendLoaders(clone, topology.tail, remaining);
  }
  return clone;
}

/**
 * Expand a supported single LoRA chain only when a valid selection needs more
 * writable slots than the graph currently provides. The input graph is never
 * modified. Complex or unverifiable graphs are returned unchanged so the
 * caller's bindSelection remains the final authority.
 */
export function expandSlots(args) {
  const graph = isRecord(args) ? args.graph : undefined;
  if (!isRecord(graph)) return graph;
  const { selection, models } = args;

  let deficit = 0;
  try {
    bindSelection({ graph, selection, models });
    return graph;
  } catch (error) {
    if (error?.code !== 'insufficient_slots') return graph;
    const needed = Number(error.needed);
    const available = Number(error.available);
    if (!Number.isInteger(needed) || !Number.isInteger(available) || needed <= available) return graph;
    deficit = needed - available;
  }

  let report;
  try {
    report = inspectBindings(graph);
  } catch {
    return graph;
  }
  if (!report.ok) return graph;

  const loras = report.nodes.filter((node) => node.role === 'lora');
  const stack = loras.find((node) => node.mode === 'stack');
  const stackCapacity = stack ? Math.max(0, Math.min(MAX_STACK_SLOTS - stack.loraCount, deficit)) : 0;
  const needsAppend = deficit > stackCapacity;
  // Raising the only stack's count adds isolated empty slots and never touches
  // wiring. Appending nodes, or combining multiple components, still requires
  // a verified single chain.
  const topology = needsAppend || loras.length > 1 ? analyzeChain(graph, report) : null;
  if (needsAppend && !topology) return graph;
  const expanded = expandGraph(graph, report, topology, deficit);
  if (!expanded) return graph;

  try {
    bindSelection({ graph: expanded, selection, models });
  } catch {
    return graph;
  }
  return expanded;
}
