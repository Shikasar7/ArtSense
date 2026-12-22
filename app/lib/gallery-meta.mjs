import path from 'node:path';
import zlib from 'node:zlib';
import { TextDecoder } from 'node:util';

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG_EXIF_PREFIX = Buffer.from('Exif\0\0', 'latin1');
const JPEG_XMP_PREFIX = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
const DSH_RECIPE_PREFIX = 'DshSOPRecipe/v1\n';

const MAX_TEXT_LENGTH = 4000;
const MAX_NAME_LENGTH = 240;
const MAX_META_BYTES = 2 * 1024 * 1024;
const MAX_JSON_CHARS = 1024 * 1024;
const MAX_LORAS = 64;
const MAX_CHUNKS = 4096;
const MAX_IFD_ENTRIES = 256;
const MAX_GRAPH_NODES = 5000;
const MAX_XMP_CANDIDATES = 32;
const MIN_LORA_STRENGTH = -20;
const MAX_LORA_STRENGTH = 20;
const MAX_IMAGE_DIMENSION = 1000000;

const TIFF_TYPE_SIZE = new Map([
  [1, 1], [2, 1], [3, 2], [4, 4], [5, 8], [6, 1], [7, 1],
  [8, 2], [9, 4], [10, 8], [11, 4], [12, 8], [13, 4],
]);

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function hasOwn(value, key) {
  return Boolean(value) && Object.prototype.hasOwnProperty.call(value, key);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeText(value, maxLength = MAX_TEXT_LENGTH) {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function normalizeLabel(value, maxLength = MAX_NAME_LENGTH) {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/\r\n?/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function safeFileName(value) {
  const label = normalizeLabel(value, MAX_META_BYTES);
  if (!label) return undefined;
  if (/^(?:none|null|undefined)$/i.test(label)) return undefined;
  const normalized = label.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = path.posix.basename(normalized);
  if (!base || /^(?:none|null|undefined)$/i.test(base)) return undefined;
  return normalizeLabel(base, MAX_NAME_LENGTH);
}

function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const text = value.trim().replace(/^(['"])(.*)\1$/, '$2');
  if (!text || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return undefined;
  const number = Number(text);
  return Number.isFinite(number) ? number : undefined;
}

function toDimension(value) {
  const number = toFiniteNumber(value);
  if (!Number.isInteger(number) || number < 1 || number > MAX_IMAGE_DIMENSION) return undefined;
  return number;
}

function normalizeMetaToken(value, maxLength = 256) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) return undefined;
  if (/^(?:none|null|undefined)$/i.test(text) || /[\\/]/.test(text) || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    return undefined;
  }
  return text;
}

function isSwitchOff(value) {
  if (value === false || value === 0) return true;
  if (typeof value !== 'string') return false;
  return /^(?:false|0|off|none|disabled)$/i.test(value.trim());
}

function isDisabledItem(item) {
  return isSwitchOff(item.enabled) || isSwitchOff(item.active)
    || item.disabled === true || item.disabled === 1
    || (typeof item.disabled === 'string' && /^(?:true|1|yes|on|disabled)$/i.test(item.disabled.trim()));
}

function toSeed(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) return undefined;
    return Number.isSafeInteger(value) ? value : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const text = value.trim().replace(/^(['"])(.*)\1$/, '$2');
  if (!/^-?\d+$/.test(text)) return undefined;
  const number = Number(text);
  if (Number.isSafeInteger(number)) return number;
  return text.length <= 128 ? text : undefined;
}

function decodeLooseUtf8(buffer) {
  if (!buffer || buffer.length === 0) return '';
  try {
    return utf8Decoder.decode(buffer);
  } catch {
    return buffer.toString('latin1');
  }
}

function tryParseJson(text) {
  if (typeof text !== 'string' || text.length > MAX_JSON_CHARS) return undefined;
  const trimmed = text.trim().replace(/^\ufeff/, '');
  if (!trimmed || !/^[\[{]/.test(trimmed)) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function decodeXmlEntities(text) {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

function stripXmlTags(text) {
  return decodeXmlEntities(String(text || '').replace(/<[^>]*>/g, ' '));
}

function stripQuotes(value) {
  const text = String(value ?? '').trim();
  if (text.length >= 2 && ((text[0] === '"' && text.at(-1) === '"') || (text[0] === "'" && text.at(-1) === "'"))) {
    const inner = text.slice(1, -1);
    try {
      return text[0] === '"' ? String(JSON.parse(text)) : inner.replace(/\\'/g, "'");
    } catch {
      return inner;
    }
  }
  return text;
}

function mergeResult(target, source) {
  if (!isPlainObject(source)) return target;
  for (const key of [
    'prompt', 'negative', 'seed', 'base', 'steps', 'cfg', 'sampler', 'scheduler', 'denoise',
    'width', 'height', 'workflow', 'workflowHash', 'source', 'parentImageId',
  ]) {
    if (!hasOwn(target, key) && hasOwn(source, key) && source[key] !== undefined) target[key] = source[key];
  }
  if ((!Array.isArray(target.loras) || target.loras.length === 0) && Array.isArray(source.loras) && source.loras.length > 0) {
    target.loras = source.loras.map((item) => ({ name: item.name, strength: item.strength ?? null })).slice(0, MAX_LORAS);
  }
  return target;
}

function addLora(list, rawName, rawStrength) {
  if (!Array.isArray(list) || list.length >= MAX_LORAS) return;
  const name = safeFileName(rawName);
  if (!name) return;
  if (rawStrength === undefined || rawStrength === null) {
    list.push({ name, strength: null });
    return;
  }
  if (typeof rawStrength === 'string' && !rawStrength.trim()) return;
  const strength = toFiniteNumber(rawStrength);
  if (strength === undefined || strength < MIN_LORA_STRENGTH || strength > MAX_LORA_STRENGTH) return;
  list.push({ name, strength });
}

function parseLoraSpec(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  const tagged = /^<lora:([^>]+)>$/i.exec(text);
  const inner = tagged ? tagged[1] : text;
  const parts = inner.split(':').map((part) => part.trim()).filter((part, index, array) => part || index < array.length - 1);
  let strength = null;
  if (parts.length >= 2) {
    const last = toFiniteNumber(parts.at(-1));
    if (last !== undefined) {
      parts.pop();
      strength = last;
      if (parts.length >= 2) {
        const previous = toFiniteNumber(parts.at(-1));
        if (previous !== undefined) {
          parts.pop();
          strength = previous;
        }
      }
    }
  }
  const name = safeFileName(parts.join(':'));
  if (strength !== null && (strength < MIN_LORA_STRENGTH || strength > MAX_LORA_STRENGTH)) return null;
  return name ? { name, strength } : null;
}

function parseA1111(text) {
  if (typeof text !== 'string') return {};
  const normalized = text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return {};

  const lines = normalized.split('\n');
  const isParamLine = (line) => {
    const textLine = String(line || '').trim();
    if (!textLine) return false;
    const keys = ['Steps', 'Sampler', 'CFG scale', 'Seed', 'Size', 'Model', 'Model hash']
      .filter((key) => new RegExp(`(?:^|,\\s*)${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:`, 'i').test(textLine));
    return keys.length >= 2 || (/^Steps\s*:/i.test(textLine) && keys.length >= 1);
  };

  let paramIndex = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (isParamLine(lines[i])) {
      paramIndex = i;
      break;
    }
  }

  const head = (paramIndex >= 0 ? lines.slice(0, paramIndex) : lines).join('\n').trim();
  const paramLine = paramIndex >= 0 ? lines.slice(paramIndex).join(' ').trim() : '';
  const promptLines = [];
  const negativeLines = [];
  let inNegative = false;
  for (const line of head.split('\n')) {
    if (!inNegative) {
      const match = /^Negative prompt:\s*(.*)$/i.exec(line);
      if (match) {
        inNegative = true;
        if (match[1]) negativeLines.push(match[1]);
        continue;
      }
      promptLines.push(line);
    } else {
      negativeLines.push(line);
    }
  }

  const out = {};
  const promptRaw = promptLines.join('\n').trim();
  const negativeRaw = negativeLines.join('\n').trim();
  const prompt = normalizeText(promptRaw);
  const negative = normalizeText(negativeRaw);
  if (prompt) out.prompt = prompt;
  if (negative) out.negative = negative;

  const loras = [];
  for (const match of promptRaw.matchAll(/<lora:([^>]+)>/gi)) {
    const item = parseLoraSpec(`<lora:${match[1]}>`);
    if (item) loras.push(item);
    if (loras.length >= MAX_LORAS) break;
  }
  if (loras.length) out.loras = loras;

  if (paramLine) {
    const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const getParam = (names) => {
      for (const name of names) {
        const match = new RegExp(`(?:^|,\\s*)${escape(name)}\\s*:\\s*`, 'i').exec(paramLine);
        if (!match) continue;
        let value = paramLine.slice(match.index + match[0].length);
        const nextKey = value.search(/,\s*[A-Za-z][A-Za-z0-9 _./-]{0,32}\s*:/);
        if (nextKey >= 0) value = value.slice(0, nextKey);
        return stripQuotes(value.trim());
      }
      return undefined;
    };

    const steps = toFiniteNumber(getParam(['Steps']));
    const cfg = toFiniteNumber(getParam(['CFG scale', 'CFG']));
    const seed = toSeed(getParam(['Seed']));
    const sampler = normalizeLabel(getParam(['Sampler']));
    const scheduler = normalizeLabel(getParam(['Scheduler', 'Schedule type']));
    const denoise = toFiniteNumber(getParam(['Denoising strength', 'Denoise']));
    const base = safeFileName(getParam(['Model', 'Checkpoint']));
    const workflow = safeFileName(getParam(['Workflow', 'Workflow name', 'Template']));
    const size = getParam(['Size', 'Image Size', 'Resolution']);
    const sizeMatch = typeof size === 'string' ? /^(\d+)\s*[x×]\s*(\d+)$/i.exec(size.trim()) : null;
    const width = sizeMatch ? toDimension(sizeMatch[1]) : undefined;
    const height = sizeMatch ? toDimension(sizeMatch[2]) : undefined;
    if (steps !== undefined) out.steps = steps;
    if (cfg !== undefined) out.cfg = cfg;
    if (seed !== undefined) out.seed = seed;
    if (sampler) out.sampler = sampler;
    if (scheduler) out.scheduler = scheduler;
    if (denoise !== undefined) out.denoise = denoise;
    if (base) out.base = base;
    if (workflow) out.workflow = workflow;
    if (width !== undefined && height !== undefined) {
      out.width = width;
      out.height = height;
    }
  }

  return out;
}

function isComfyGraph(value) {
  if (!isPlainObject(value)) return false;
  let nodes = 0;
  let recognized = 0;
  for (const node of Object.values(value)) {
    nodes += 1;
    if (nodes > MAX_GRAPH_NODES) return false;
    if (!isPlainObject(node)) continue;
    if (typeof node.class_type === 'string' || (isPlainObject(node.inputs) && typeof node.inputs === 'object')) recognized += 1;
  }
  return nodes > 0 && recognized > 0 && recognized >= Math.ceil(nodes / 2);
}

function isLink(value) {
  return Array.isArray(value) && value.length >= 2 && (typeof value[0] === 'string' || typeof value[0] === 'number');
}

function getGraphNode(graph, value) {
  if (!isLink(value)) return null;
  const node = graph[String(value[0])];
  return isPlainObject(node) ? node : null;
}

function resolveGraphScalar(graph, value, visited = new Set(), depth = 0) {
  if (typeof value === 'string' || typeof value === 'number') return value;
  if (!isLink(value) || depth >= 64) return undefined;
  const id = String(value[0]);
  if (visited.has(id)) return undefined;
  const node = getGraphNode(graph, value);
  if (!node) return undefined;
  visited.add(id);
  const inputs = isPlainObject(node.inputs) ? node.inputs : {};
  for (const key of ['value', 'string', 'text', 'prompt', 'populated_text', 'wildcard_text', 'seed', 'noise_seed', 'strength_model', 'strength', 'lora_name', 'model_name']) {
    if (hasOwn(inputs, key)) {
      const resolved = resolveGraphScalar(graph, inputs[key], visited, depth + 1);
      if (resolved !== undefined) return resolved;
    }
  }
  return undefined;
}

function resolveGraphText(graph, value, visited = new Set(), depth = 0) {
  if (typeof value === 'string') return normalizeText(value);
  if (!isLink(value) || depth >= 64) return undefined;
  const id = String(value[0]);
  if (visited.has(id)) return undefined;
  const node = getGraphNode(graph, value);
  if (!node) return undefined;
  visited.add(id);
  const inputs = isPlainObject(node.inputs) ? node.inputs : {};
  for (const key of ['text', 'populated_text', 'wildcard_text', 'prompt', 'string', 'value', 'text_g', 'text_l']) {
    if (!hasOwn(inputs, key)) continue;
    const text = resolveGraphText(graph, inputs[key], visited, depth + 1);
    if (text) return text;
  }
  return undefined;
}

function extractConditioningText(graph, value, visited = new Set(), depth = 0) {
  if (typeof value === 'string') return normalizeText(value);
  if (!isLink(value) || depth >= 64) return undefined;
  const id = String(value[0]);
  if (visited.has(id)) return undefined;
  const node = getGraphNode(graph, value);
  if (!node) return undefined;
  visited.add(id);
  const inputs = isPlainObject(node.inputs) ? node.inputs : {};

  const directKeys = ['text', 'populated_text', 'wildcard_text', 'prompt', 'string', 'text_g', 'text_l'];
  if (/primitive|string|text/i.test(String(node.class_type || '')) && hasOwn(inputs, 'value')) directKeys.push('value');
  const texts = [];
  for (const key of directKeys) {
    if (!hasOwn(inputs, key)) continue;
    const text = resolveGraphText(graph, inputs[key], new Set(), 0);
    if (text && !texts.includes(text)) texts.push(text);
  }
  if (texts.length) {
    const combined = normalizeText(texts.join('\n'));
    if (combined) return combined;
  }

  const branches = [];
  for (const key of ['conditioning', 'conditioning_1', 'conditioning_2', 'conditioning_to', 'conditioning_from', 'positive', 'negative', 'input', 'any']) {
    if (!hasOwn(inputs, key)) continue;
    const text = extractConditioningText(graph, inputs[key], visited, depth + 1);
    if (text && !branches.includes(text)) branches.push(text);
  }
  if (branches.length) return normalizeText(branches.join('\n'));
  return undefined;
}

function pickFinalSampler(graph) {
  const candidates = [];
  for (const [id, node] of Object.entries(graph)) {
    if (!isPlainObject(node)) continue;
    const type = String(node.class_type || '');
    const inputs = isPlainObject(node.inputs) ? node.inputs : {};
    if (!/sampler/i.test(type) && !hasOwn(inputs, 'sampler_name')) continue;
    const relevant = /sampler/i.test(type)
      && (hasOwn(inputs, 'seed') || hasOwn(inputs, 'noise_seed') || hasOwn(inputs, 'steps')
        || hasOwn(inputs, 'cfg') || hasOwn(inputs, 'sampler_name') || hasOwn(inputs, 'positive')
        || hasOwn(inputs, 'negative') || hasOwn(inputs, 'guider') || hasOwn(inputs, 'sampler')
        || hasOwn(inputs, 'sigmas'));
    if (relevant) candidates.push({ id: String(id), node });
  }
  if (!candidates.length) return null;
  const samplerIds = new Set(candidates.map((item) => item.id));
  const upstreamSamplers = new Set();
  for (const [consumerId, node] of Object.entries(graph)) {
    if (!isPlainObject(node) || !isPlainObject(node.inputs)) continue;
    const consumerInputs = node.inputs;
    const consumesLatent = samplerIds.has(String(consumerId)) || hasOwn(consumerInputs, 'latent_image') || hasOwn(consumerInputs, 'samples');
    if (!consumesLatent) continue;
    for (const value of Object.values(consumerInputs)) {
      if (isLink(value) && samplerIds.has(String(value[0])) && String(value[0]) !== String(consumerId)) {
        upstreamSamplers.add(String(value[0]));
      }
    }
  }
  const finalCandidates = candidates.filter((item) => !upstreamSamplers.has(item.id));
  const pool = finalCandidates.length ? finalCandidates : candidates;
  return pool[pool.length - 1];
}

function readComfyParams(graph, samplerNode) {
  const out = {};
  if (!samplerNode) return out;
  const inputs = isPlainObject(samplerNode.inputs) ? samplerNode.inputs : {};
  const resolve = (key) => resolveGraphScalar(graph, inputs[key]);

  const seedValue = hasOwn(inputs, 'seed') ? resolve('seed') : (hasOwn(inputs, 'noise_seed') ? resolve('noise_seed') : undefined);
  const stepsValue = hasOwn(inputs, 'steps') ? resolve('steps') : undefined;
  const cfgValue = hasOwn(inputs, 'cfg') ? resolve('cfg') : (hasOwn(inputs, 'cfg_scale') ? resolve('cfg_scale') : undefined);
  const samplerValue = hasOwn(inputs, 'sampler_name') ? resolve('sampler_name') : (hasOwn(inputs, 'sampler') ? resolve('sampler') : undefined);
  const schedulerValue = hasOwn(inputs, 'scheduler') ? resolve('scheduler')
    : (hasOwn(inputs, 'scheduler_name') ? resolve('scheduler_name') : undefined);
  const denoiseValue = hasOwn(inputs, 'denoise') ? resolve('denoise') : undefined;

  const seed = toSeed(seedValue);
  const steps = toFiniteNumber(stepsValue);
  const cfg = toFiniteNumber(cfgValue);
  const sampler = normalizeLabel(typeof samplerValue === 'string' ? samplerValue : undefined);
  const scheduler = normalizeLabel(typeof schedulerValue === 'string' ? schedulerValue : undefined);
  const denoise = toFiniteNumber(denoiseValue);
  if (seed !== undefined) out.seed = seed;
  if (steps !== undefined) out.steps = steps;
  if (cfg !== undefined) out.cfg = cfg;
  if (sampler) out.sampler = sampler;
  if (scheduler) out.scheduler = scheduler;
  if (denoise !== undefined) out.denoise = denoise;

  if (hasOwn(inputs, 'positive')) {
    const prompt = extractConditioningText(graph, inputs.positive);
    if (prompt) out.prompt = prompt;
  }
  if (hasOwn(inputs, 'negative')) {
    const negative = extractConditioningText(graph, inputs.negative);
    if (negative) out.negative = negative;
  }

  // SamplerCustomAdvanced families keep the seed, CFG, sampler and steps on helper nodes.
  if (!hasOwn(out, 'seed') && hasOwn(inputs, 'noise')) {
    const noiseNode = getGraphNode(graph, inputs.noise);
    if (noiseNode?.inputs) {
      const noiseSeed = toSeed(resolveGraphScalar(graph, noiseNode.inputs.noise_seed ?? noiseNode.inputs.seed));
      if (noiseSeed !== undefined) out.seed = noiseSeed;
    }
  }
  if (!hasOwn(out, 'sampler') && hasOwn(inputs, 'sampler')) {
    const samplerNodeRef = getGraphNode(graph, inputs.sampler);
    if (samplerNodeRef?.inputs) {
      const name = normalizeLabel(resolveGraphScalar(graph, samplerNodeRef.inputs.sampler_name ?? samplerNodeRef.inputs.sampler));
      if (name) out.sampler = name;
    }
  }
  if (!hasOwn(out, 'steps') && hasOwn(inputs, 'sigmas')) {
    const sigmasNode = getGraphNode(graph, inputs.sigmas);
    if (sigmasNode?.inputs) {
      const steps = toFiniteNumber(resolveGraphScalar(graph, sigmasNode.inputs.steps));
      if (steps !== undefined) out.steps = steps;
      if (!hasOwn(out, 'scheduler') && hasOwn(sigmasNode.inputs, 'scheduler')) {
        const scheduler = normalizeLabel(resolveGraphScalar(graph, sigmasNode.inputs.scheduler));
        if (scheduler) out.scheduler = scheduler;
      }
    }
  }
  if (hasOwn(inputs, 'guider')) {
    const guiderNode = getGraphNode(graph, inputs.guider);
    if (guiderNode?.inputs) {
      if (!hasOwn(out, 'cfg') && hasOwn(guiderNode.inputs, 'cfg')) {
        const cfgValue2 = toFiniteNumber(resolveGraphScalar(graph, guiderNode.inputs.cfg));
        if (cfgValue2 !== undefined) out.cfg = cfgValue2;
      }
      if (!hasOwn(out, 'prompt') && hasOwn(guiderNode.inputs, 'positive')) {
        const prompt = extractConditioningText(graph, guiderNode.inputs.positive);
        if (prompt) out.prompt = prompt;
      }
      if (!hasOwn(out, 'negative') && hasOwn(guiderNode.inputs, 'negative')) {
        const negative = extractConditioningText(graph, guiderNode.inputs.negative);
        if (negative) out.negative = negative;
      }
    }
  }

  return out;
}

function readComfyDimensions(graph) {
  let best = null;
  for (const [id, node] of Object.entries(graph)) {
    if (!isPlainObject(node) || !isPlainObject(node.inputs)) continue;
    const inputs = node.inputs;
    if (!hasOwn(inputs, 'width') || !hasOwn(inputs, 'height')) continue;
    const width = toDimension(resolveGraphScalar(graph, inputs.width));
    const height = toDimension(resolveGraphScalar(graph, inputs.height));
    if (width === undefined || height === undefined) continue;
    const type = String(node.class_type || '');
    const priority = /^Empty.*Latent/i.test(type) ? 1
      : /latent/i.test(type) ? 2
        : (/sampler|guider|conditioning|text/i.test(type) ? null : 3);
    if (priority === null) continue;
    if (!best || priority < best.priority) best = { priority, width, height, id };
  }
  return best ? { width: best.width, height: best.height } : {};
}

function parseComfyPrompt(graph) {
  if (!isComfyGraph(graph)) return {};
  const out = {};
  const sampled = pickFinalSampler(graph);
  if (sampled) mergeResult(out, readComfyParams(graph, sampled.node));
  mergeResult(out, readComfyDimensions(graph));

  // Some exported graphs place explicit prompt fields outside the sampler links.
  for (const node of Object.values(graph)) {
    if (!isPlainObject(node) || !isPlainObject(node.inputs)) continue;
    if (!hasOwn(out, 'prompt') && typeof node.inputs.positive_prompt === 'string') {
      const prompt = normalizeText(node.inputs.positive_prompt);
      if (prompt) out.prompt = prompt;
    }
    if (!hasOwn(out, 'negative') && typeof node.inputs.negative_prompt === 'string') {
      const negative = normalizeText(node.inputs.negative_prompt);
      if (negative) out.negative = negative;
    }
  }

  let bestBase = null;
  const loras = [];
  for (const node of Object.values(graph)) {
    if (!isPlainObject(node) || !isPlainObject(node.inputs)) continue;
    if (isDisabledItem(node) || node.mode === 2 || node.mode === 4) continue;
    const type = String(node.class_type || '');
    const inputs = node.inputs;
    for (const [key, value] of Object.entries(inputs)) {
      const priority = key === 'ckpt_name' || key === 'checkpoint_name' ? 1
        : key === 'unet_name' ? 2
          : key === 'diffusion_model' ? 3
            : (key === 'model_name' && /checkpoint|unet|diffusion/i.test(type) && !/lora|vae|clip/i.test(type)) ? 4
              : null;
      if (priority === null) continue;
      const raw = resolveGraphScalar(graph, value);
      const name = safeFileName(raw);
      if (!name) continue;
      if (!bestBase || priority < bestBase.priority) bestBase = { priority, name };
    }

    const wholeSwitch = isSwitchOff(inputs.total_switch) || isSwitchOff(inputs.lora_switch) || isDisabledItem(inputs);
    if (hasOwn(inputs, 'lora_name') && !wholeSwitch) {
      const rawName = resolveGraphScalar(graph, inputs.lora_name);
      const rawStrength = inputs.strength_model ?? inputs.lora_strength ?? inputs.strength ?? inputs.lora_strength_model ?? inputs.strength_clip;
      addLora(loras, rawName, resolveGraphScalar(graph, rawStrength));
    }
    for (const [key, value] of Object.entries(inputs)) {
      if (wholeSwitch) break;
      const match = /^lora_name_(\d+)$/.exec(key);
      if (!match) continue;
      const slot = match[1];
      if (isSwitchOff(inputs[`lora_switch_${slot}`]) || isSwitchOff(inputs[`lora_enabled_${slot}`])) continue;
      const rawName = resolveGraphScalar(graph, value);
      if (/^none$/i.test(String(rawName ?? ''))) continue;
      const rawStrength = inputs[`strength_model_${slot}`] ?? inputs[`lora_strength_${slot}`]
        ?? inputs[`strength_${slot}`] ?? inputs[`strength_clip_${slot}`];
      addLora(loras, rawName, resolveGraphScalar(graph, rawStrength));
    }
  }

  if (bestBase) out.base = bestBase.name;
  if (loras.length) out.loras = loras;
  return out;
}

function workflowLabelFromObject(workflow) {
  if (!isPlainObject(workflow)) return undefined;
  const direct = workflow.template_id ?? workflow.workflow_id ?? workflow.workflowId
    ?? workflow.workflow_name ?? workflow.workflowName ?? workflow.name;
  if (typeof direct === 'string') {
    const label = safeFileName(direct);
    if (label) return label;
  }
  if (typeof workflow.id === 'string' && !/^\{/.test(workflow.id.trim())) return safeFileName(workflow.id);
  if (isPlainObject(workflow.extra)) {
    const nested = workflow.extra.workflow_name ?? workflow.extra.workflowName ?? workflow.extra.template_id;
    if (typeof nested === 'string') return safeFileName(nested);
  }
  return undefined;
}

function isUiWorkflow(value) {
  return isPlainObject(value) && Array.isArray(value.nodes) && (Array.isArray(value.links) || value.nodes.some((node) => isPlainObject(node) && typeof node.type === 'string'));
}

function normalizeUiLinks(links) {
  const map = new Map();
  if (!Array.isArray(links)) return map;
  for (const link of links) {
    if (Array.isArray(link) && link.length >= 4) {
      map.set(link[0], [String(link[1]), link[2]]);
    } else if (isPlainObject(link) && link.id !== undefined) {
      const origin = link.origin_id ?? link.originId;
      if (origin !== undefined) map.set(link.id, [String(origin), link.origin_slot ?? link.originSlot]);
    }
  }
  return map;
}

function widgetValue(node, index, keys = []) {
  const widgets = node?.widgets_values;
  if (Array.isArray(widgets)) {
    if (index >= 0 && index < widgets.length) return widgets[index];
    return undefined;
  }
  if (isPlainObject(widgets)) {
    for (const key of keys) if (hasOwn(widgets, key)) return widgets[key];
  }
  return undefined;
}

function uiWorkflowToApi(workflow) {
  if (!isUiWorkflow(workflow)) return null;
  const links = normalizeUiLinks(workflow.links);
  const graph = {};
  for (const node of workflow.nodes) {
    if (!isPlainObject(node) || node.id === undefined) continue;
    if (node.mode === 2 || node.mode === 4) continue;
    const type = String(node.type || '');
    const inputs = {};
    const setWidget = (key, index, objectKeys = []) => {
      const value = widgetValue(node, index, objectKeys);
      if (value !== undefined) inputs[key] = value;
    };

    if (type === 'CheckpointLoaderSimple') setWidget('ckpt_name', 0, ['ckpt_name']);
    else if (type === 'UNETLoader') setWidget('unet_name', 0, ['unet_name']);
    else if (type === 'LoraLoader') {
      setWidget('lora_name', 0, ['lora_name']);
      setWidget('strength_model', 1, ['strength_model']);
      setWidget('strength_clip', 2, ['strength_clip']);
    } else if (type === 'LoraLoaderModelOnly') {
      setWidget('lora_name', 0, ['lora_name']);
      setWidget('strength_model', 1, ['strength_model']);
    } else if (type === 'CLIPTextEncode') {
      setWidget('text', 0, ['text']);
    } else if (type === 'KSampler') {
      const seed = widgetValue(node, 0, ['seed']);
      const steps = widgetValue(node, 2, ['steps']);
      const cfg = widgetValue(node, 3, ['cfg']);
      const samplerName = widgetValue(node, 4, ['sampler_name']);
      const scheduler = widgetValue(node, 5, ['scheduler']);
      const denoise = widgetValue(node, 6, ['denoise']);
      if (seed !== undefined) inputs.seed = seed;
      if (steps !== undefined) inputs.steps = steps;
      if (cfg !== undefined) inputs.cfg = cfg;
      if (samplerName !== undefined) inputs.sampler_name = samplerName;
      if (scheduler !== undefined) inputs.scheduler = scheduler;
      if (denoise !== undefined) inputs.denoise = denoise;
    } else if (type === 'KSamplerAdvanced') {
      const seed = widgetValue(node, 1, ['noise_seed']);
      const steps = widgetValue(node, 3, ['steps']);
      const cfg = widgetValue(node, 4, ['cfg']);
      const samplerName = widgetValue(node, 5, ['sampler_name']);
      if (seed !== undefined) inputs.noise_seed = seed;
      if (steps !== undefined) inputs.steps = steps;
      if (cfg !== undefined) inputs.cfg = cfg;
      if (samplerName !== undefined) inputs.sampler_name = samplerName;
    } else if (type === 'RandomNoise') setWidget('noise_seed', 0, ['noise_seed']);
    else if (type === 'SamplerSelect') setWidget('sampler_name', 0, ['sampler_name']);
    else if (type === 'BasicScheduler') setWidget('steps', 1, ['steps']);
    else if (type === 'CFGGuider') setWidget('cfg', 0, ['cfg']);
    else if (/^Empty.*Latent/i.test(type)) {
      setWidget('width', 0, ['width']);
      setWidget('height', 1, ['height']);
    }
    else if (type === 'PrimitiveNode' || type === 'String Literal') setWidget('value', 0, ['value']);

    if (Array.isArray(node.inputs)) {
      for (const input of node.inputs) {
        if (!isPlainObject(input) || typeof input.name !== 'string' || input.link === undefined) continue;
        const origin = links.get(input.link);
        if (origin) inputs[input.name] = origin;
      }
    }
    graph[String(node.id)] = { class_type: type, inputs };
  }
  return Object.keys(graph).length ? graph : null;
}

function parseStudioRecipe(recipe) {
  if (!isPlainObject(recipe)) return {};
  const out = {};
  const generation = isPlainObject(recipe.generation) ? recipe.generation : {};
  const vars = isPlainObject(generation.effective_vars) ? generation.effective_vars : {};
  const workflow = isPlainObject(recipe.workflow) ? recipe.workflow : {};
  const models = isPlainObject(recipe.models) ? recipe.models : {};
  const lineage = isPlainObject(recipe.lineage) ? recipe.lineage : {};

  const prompt = normalizeText(generation.prompt) ?? normalizeText(vars.prompt);
  const negative = normalizeText(generation.negative) ?? normalizeText(vars.negative) ?? normalizeText(vars.negative_prompt);
  const seed = toSeed(generation.seed) ?? toSeed(vars.seed) ?? toSeed(vars.noise_seed);
  const steps = toFiniteNumber(generation.steps) ?? toFiniteNumber(vars.steps);
  const cfg = toFiniteNumber(generation.cfg) ?? toFiniteNumber(vars.cfg);
  const sampler = normalizeLabel(generation.sampler_name) ?? normalizeLabel(generation.sampler)
    ?? normalizeLabel(vars.sampler_name) ?? normalizeLabel(vars.sampler);
  const scheduler = normalizeLabel(generation.scheduler) ?? normalizeLabel(vars.scheduler) ?? normalizeLabel(vars.scheduler_name);
  const denoise = toFiniteNumber(generation.denoise) ?? toFiniteNumber(vars.denoise);
  const width = toDimension(generation.width ?? vars.width);
  const height = toDimension(generation.height ?? vars.height);
  const workflowLabel = safeFileName(workflow.template_id ?? workflow.workflow_id ?? workflow.name);
  const workflowHash = normalizeMetaToken(workflow.workflow_hash ?? workflow.workflowHash, 256);
  const source = normalizeMetaToken(recipe.source ?? generation.source ?? vars.source, 256);
  const parentImageId = normalizeMetaToken(
    lineage.parent_image_id ?? lineage.parentImageId ?? generation.parent_image_id ?? vars.parent_image_id,
    512,
  );
  if (prompt) out.prompt = prompt;
  if (negative) out.negative = negative;
  if (seed !== undefined) out.seed = seed;
  if (steps !== undefined) out.steps = steps;
  if (cfg !== undefined) out.cfg = cfg;
  if (sampler) out.sampler = sampler;
  if (scheduler) out.scheduler = scheduler;
  if (denoise !== undefined) out.denoise = denoise;
  if (width !== undefined && height !== undefined) {
    out.width = width;
    out.height = height;
  }
  if (workflowLabel) out.workflow = workflowLabel;
  if (workflowHash) out.workflowHash = workflowHash;
  if (source) out.source = source;
  if (parentImageId) out.parentImageId = parentImageId;

  let bestBase = null;
  if (Array.isArray(models.loaders)) {
    for (const loader of models.loaders) {
      if (!isPlainObject(loader)) continue;
      const field = String(loader.field || '');
      const type = String(loader.class_type || '');
      const priority = /ckpt_name|checkpoint_name/i.test(field) ? 1
        : /unet_name/i.test(field) ? 2
          : /diffusion_model/i.test(field) ? 3
            : (/checkpoint|unet/i.test(type) && !/lora|vae|clip/i.test(type)) ? 4 : null;
      if (priority === null) continue;
      const name = safeFileName(loader.name);
      if (!name) continue;
      if (!bestBase || priority < bestBase.priority) bestBase = { priority, name };
    }
  }

  const modelLoras = [];
  if (Array.isArray(models.loras)) {
    for (const lora of models.loras) {
      if (!isPlainObject(lora) || isDisabledItem(lora)) continue;
      const strength = lora.strength_model ?? lora.lora_strength ?? lora.strength ?? lora.weight ?? lora.strength_clip;
      addLora(modelLoras, lora.name ?? lora.lora_name, strength);
    }
  }

  let varsBase = null;
  const varsLoras = [];
  const varsLoraSwitch = isSwitchOff(vars.lora_switch) || isSwitchOff(vars.lora_enabled);
  for (const [key, value] of Object.entries(vars)) {
    const basePriority = key === 'ckpt_name' || key === 'checkpoint_name' || key === 'base' || key === 'base_model' ? 1
      : key === 'unet_name' ? 2
        : key === 'diffusion_model' ? 3
          : key === 'model_name' ? 4
            : null;
    if (basePriority !== null) {
      const name = safeFileName(value);
      if (name && (!varsBase || basePriority < varsBase.priority)) varsBase = { priority: basePriority, name };
    }

    const match = /^lora_name(?:_(\d+))?$/i.exec(key);
    if (!match || varsLoraSwitch) continue;
    const slot = match[1];
    if (slot) {
      if (isSwitchOff(vars[`lora_switch_${slot}`]) || isSwitchOff(vars[`lora_enabled_${slot}`])) continue;
    } else if (isSwitchOff(vars.lora_switch) || isSwitchOff(vars.lora_enabled)) continue;
    const strength = slot
      ? (vars[`strength_model_${slot}`] ?? vars[`lora_strength_${slot}`] ?? vars[`strength_${slot}`]
        ?? vars[`lora_weight_${slot}`] ?? vars[`strength_clip_${slot}`])
      : (vars.strength_model ?? vars.lora_strength ?? vars.strength ?? vars.lora_weight ?? vars.strength_clip);
    addLora(varsLoras, value, strength);
  }

  const graph = isComfyGraph(workflow.api_graph) ? parseComfyPrompt(workflow.api_graph) : {};
  const resolvedBase = varsBase?.name ?? bestBase?.name ?? graph.base;
  if (resolvedBase) out.base = resolvedBase;
  const resolvedLoras = varsLoras.length ? varsLoras : modelLoras.length ? modelLoras : graph.loras;
  if (Array.isArray(resolvedLoras) && resolvedLoras.length) out.loras = resolvedLoras.slice(0, MAX_LORAS);
  if (Object.keys(graph).length) mergeResult(out, graph);
  return out;
}

function parseGenericObject(object, depth = 0) {
  if (!isPlainObject(object) || depth > 4) return {};
  if (isComfyGraph(object)) return parseComfyPrompt(object);
  if (isUiWorkflow(object)) {
    const out = {};
    const graph = uiWorkflowToApi(object);
    if (graph) mergeResult(out, parseComfyPrompt(graph));
    const label = workflowLabelFromObject(object);
    if (label) out.workflow = label;
    return out;
  }

  const out = {};
  const merge = (value) => mergeResult(out, value);

  if (hasOwn(object, 'prompt')) {
    if (typeof object.prompt === 'string') {
      const parsed = tryParseJson(object.prompt);
      if (parsed !== undefined) merge(parseGenericObject(parsed, depth + 1));
      else {
        const prompt = normalizeText(object.prompt);
        if (prompt) out.prompt = prompt;
      }
    } else if (isPlainObject(object.prompt)) {
      merge(parseGenericObject(object.prompt, depth + 1));
    }
  }

  const negativeRaw = object.negative ?? object.negative_prompt ?? object.negativePrompt;
  if (!hasOwn(out, 'negative') && typeof negativeRaw === 'string') {
    const negative = normalizeText(negativeRaw);
    if (negative) out.negative = negative;
  }

  for (const key of ['generation', 'parameters', 'meta', 'metadata', 'lineage']) {
    if (isPlainObject(object[key])) merge(parseGenericObject(object[key], depth + 1));
  }

  if (hasOwn(object, 'workflow')) {
    const value = object.workflow;
    if (typeof value === 'string') {
      const parsed = tryParseJson(value);
      if (parsed !== undefined) merge(parseGenericObject(parsed, depth + 1));
      else if (!hasOwn(out, 'workflow')) {
        const label = /^[\[{]/.test(value.trim()) ? undefined : safeFileName(value);
        if (label) out.workflow = label;
      }
    } else if (isPlainObject(value)) {
      merge(parseGenericObject(value, depth + 1));
      if (!hasOwn(out, 'workflow')) {
        const label = workflowLabelFromObject(value);
        if (label) out.workflow = label;
      }
    }
  }

  const seed = toSeed(object.seed ?? object.noise_seed);
  const steps = toFiniteNumber(object.steps ?? object.num_inference_steps);
  const cfg = toFiniteNumber(object.cfg ?? object.cfg_scale ?? object.guidance_scale);
  const sampler = normalizeLabel(object.sampler ?? object.sampler_name);
  const scheduler = normalizeLabel(object.scheduler ?? object.scheduler_name ?? object.schedule_type);
  const denoise = toFiniteNumber(object.denoise ?? object.denoising_strength);
  const width = toDimension(object.width ?? object.image_width ?? object.pixel_width);
  const height = toDimension(object.height ?? object.image_height ?? object.pixel_height);
  const baseRaw = object.base ?? object.base_model ?? object.model ?? object.checkpoint ?? object.ckpt_name ?? object.unet_name;
  const base = typeof baseRaw === 'string' ? safeFileName(baseRaw) : undefined;
  const workflowLabel = safeFileName(object.template_id ?? object.workflow_id ?? object.workflowId ?? object.workflow_name ?? object.workflowName);
  const workflowHash = normalizeMetaToken(object.workflowHash ?? object.workflow_hash, 256);
  const source = normalizeMetaToken(object.source, 256);
  const parentImageId = normalizeMetaToken(
    object.parentImageId ?? object.parent_image_id ?? object.parentId,
    512,
  );
  if (seed !== undefined) out.seed = seed;
  if (steps !== undefined) out.steps = steps;
  if (cfg !== undefined) out.cfg = cfg;
  if (sampler) out.sampler = sampler;
  if (scheduler) out.scheduler = scheduler;
  if (denoise !== undefined) out.denoise = denoise;
  if (width !== undefined && height !== undefined) {
    out.width = width;
    out.height = height;
  }
  if (base) out.base = base;
  if (workflowLabel && !hasOwn(out, 'workflow')) out.workflow = workflowLabel;
  if (workflowHash) out.workflowHash = workflowHash;
  if (source) out.source = source;
  if (parentImageId) out.parentImageId = parentImageId;

  const loraRaw = object.loras ?? object.lora;
  const loras = [];
  if (Array.isArray(loraRaw)) {
    for (const item of loraRaw) {
      if (loras.length >= MAX_LORAS) break;
      if (typeof item === 'string') {
        const parsed = parseLoraSpec(item);
        if (parsed) loras.push(parsed);
      } else if (isPlainObject(item) && !isDisabledItem(item)) {
        const rawName = item.name ?? item.lora_name ?? item.lora ?? item.file ?? item.filename ?? item.path;
        const rawStrength = item.strength ?? item.strength_model ?? item.lora_strength ?? item.weight ?? item.scale ?? item.strength_clip;
        addLora(loras, rawName, rawStrength);
      }
    }
  } else if (typeof loraRaw === 'string') {
    const parsed = parseLoraSpec(loraRaw);
    if (parsed) loras.push(parsed);
  } else if (isPlainObject(loraRaw) && !isDisabledItem(loraRaw)) {
    const rawName = loraRaw.name ?? loraRaw.lora_name ?? loraRaw.file ?? loraRaw.path;
    const rawStrength = loraRaw.strength ?? loraRaw.strength_model ?? loraRaw.lora_strength ?? loraRaw.weight ?? loraRaw.scale ?? loraRaw.strength_clip;
    addLora(loras, rawName, rawStrength);
  }
  if (loras.length && !Array.isArray(out.loras)) out.loras = loras.slice(0, MAX_LORAS);

  return out;
}

function addFragment(fragments, priority, value) {
  if (!isPlainObject(value)) return;
  const normalized = {};
  if (hasOwn(value, 'prompt')) normalized.prompt = value.prompt;
  if (hasOwn(value, 'negative')) normalized.negative = value.negative;
  if (hasOwn(value, 'seed')) normalized.seed = value.seed;
  if (hasOwn(value, 'base')) normalized.base = value.base;
  if (Array.isArray(value.loras) && value.loras.length) normalized.loras = value.loras.slice(0, MAX_LORAS);
  if (hasOwn(value, 'steps')) normalized.steps = value.steps;
  if (hasOwn(value, 'cfg')) normalized.cfg = value.cfg;
  if (hasOwn(value, 'sampler')) normalized.sampler = value.sampler;
  if (hasOwn(value, 'scheduler')) normalized.scheduler = value.scheduler;
  if (hasOwn(value, 'denoise')) normalized.denoise = value.denoise;
  if (hasOwn(value, 'width')) normalized.width = value.width;
  if (hasOwn(value, 'height')) normalized.height = value.height;
  if (hasOwn(value, 'workflow')) normalized.workflow = value.workflow;
  if (hasOwn(value, 'workflowHash')) normalized.workflowHash = value.workflowHash;
  if (hasOwn(value, 'source')) normalized.source = value.source;
  if (hasOwn(value, 'parentImageId')) normalized.parentImageId = value.parentImageId;
  if (Object.keys(normalized).length) fragments.push({ priority, value: normalized });
}

function consumeMetadataText(text, hint, fragments, priority = 60) {
  if (typeof text !== 'string') return;
  const normalized = text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').trim();
  if (!normalized || normalized.length > MAX_META_BYTES) return;
  if (normalized.startsWith(DSH_RECIPE_PREFIX)) {
    const recipe = tryParseJson(normalized.slice(DSH_RECIPE_PREFIX.length));
    if (recipe) addFragment(fragments, 100, parseStudioRecipe(recipe));
    return;
  }

  const parsed = tryParseJson(normalized);
  if (parsed !== undefined) {
    if (isPlainObject(parsed) && (parsed.schema === 'dsh_sop_recipe/v1' || hasOwn(parsed, 'generation') && hasOwn(parsed, 'workflow'))) {
      addFragment(fragments, 100, parseStudioRecipe(parsed));
    } else {
      addFragment(fragments, priority, parseGenericObject(parsed));
    }
    return;
  }
  if ((hint === 'prompt' || hint === 'workflow') && /^[\[{]/.test(normalized)) return;

  if (hint === 'prompt') {
    const prompt = normalizeText(normalized);
    if (prompt) addFragment(fragments, priority, { prompt });
    return;
  }
  if (hint === 'negative') {
    const negative = normalizeText(normalized);
    if (negative) addFragment(fragments, priority, { negative });
    return;
  }
  if (hint === 'workflow') {
    const workflow = safeFileName(normalized);
    if (workflow) addFragment(fragments, priority, { workflow });
    return;
  }

  if (/^Negative prompt\s*:/im.test(normalized) || /(?:^|,\s*)(?:Steps|Sampler|CFG scale|Seed|Model)\s*:/i.test(normalized)) {
    addFragment(fragments, priority, parseA1111(normalized));
  }
}

function parseXmp(xml, fragments) {
  if (typeof xml !== 'string' || !xml.trim()) return;
  const candidates = [];
  const push = (text, hint) => {
    const value = normalizeText(String(text || ''), MAX_META_BYTES);
    if (value && candidates.length < MAX_XMP_CANDIDATES) candidates.push({ value, hint });
  };

  for (const match of xml.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)) {
    const inner = normalizeText(match[1], MAX_META_BYTES);
    if (inner) push(tryParseJson(inner) !== undefined || /^<lora:/i.test(inner) || /(?:Steps|Negative prompt):/i.test(inner) ? inner : stripXmlTags(inner), 'comment');
  }

  const elementRe = /<(?:[A-Za-z_][\w.-]*:)?(description|imagedescription|usercomment|instructions|parameters|prompt|negative_prompt|negative|workflow|comment)\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?\1\s*>/gi;
  for (const match of xml.matchAll(elementRe)) {
    const tag = match[1].toLowerCase();
    const hint = tag === 'prompt' ? 'prompt'
      : tag.startsWith('negative') ? 'negative'
        : tag === 'workflow' ? 'workflow'
          : 'comment';
    push(stripXmlTags(match[2]), hint);
  }

  const attributeRe = /\b(parameters|prompt|negative_prompt|negative|workflow|usercomment|description)\s*=\s*(["'])([\s\S]*?)\2/gi;
  for (const match of xml.matchAll(attributeRe)) {
    const tag = match[1].toLowerCase();
    const hint = tag === 'prompt' ? 'prompt'
      : tag.startsWith('negative') ? 'negative'
        : tag === 'workflow' ? 'workflow'
          : 'comment';
    push(decodeXmlEntities(match[3]), hint);
  }

  for (const candidate of candidates) consumeMetadataText(candidate.value, candidate.hint, fragments, 55);
}

function decodeExifText(bytes, type, endian) {
  if (!bytes || !bytes.length) return '';
  if (type === 0x9c9c || type === 0x9c9f) {
    let buffer = bytes;
    if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) buffer = buffer.subarray(2);
    return normalizeText(buffer.toString('utf16le').replace(/\u0000+$/g, ''));
  }
  let buffer = bytes;
  if (buffer.length >= 8) {
    const prefix = buffer.subarray(0, 8);
    if (prefix.equals(Buffer.from('ASCII\0\0\0', 'latin1')) || prefix.every((byte) => byte === 0)) {
      buffer = buffer.subarray(8);
    } else if (prefix.equals(Buffer.from('UNICODE\0', 'latin1'))) {
      buffer = buffer.subarray(8);
      if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) buffer = buffer.subarray(2);
      const useBigEndian = buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff;
      if (useBigEndian) buffer = buffer.subarray(2);
      if (useBigEndian || endian === 'BE') {
        const swapped = Buffer.alloc(buffer.length - (buffer.length % 2));
        for (let i = 0; i + 1 < buffer.length; i += 2) {
          swapped[i] = buffer[i + 1];
          swapped[i + 1] = buffer[i];
        }
        return normalizeText(swapped.toString('utf16le').replace(/\u0000+$/g, ''));
      }
      return normalizeText(buffer.toString('utf16le').replace(/\u0000+$/g, ''));
    } else if (prefix.equals(Buffer.from('JIS\0\0\0\0\0', 'latin1'))) {
      buffer = buffer.subarray(8);
    }
  }
  return normalizeText(decodeLooseUtf8(buffer).replace(/\u0000+$/g, ''));
}

function readTiffFields(raw) {
  if (!raw || raw.length < 8) return [];
  let start = 0;
  if (raw.length >= 6 && raw.subarray(0, 6).equals(JPEG_EXIF_PREFIX)) start = 6;
  const tiff = raw.subarray(start);
  if (tiff.length < 8) return [];
  const signature = tiff.toString('ascii', 0, 2);
  if (signature !== 'II' && signature !== 'MM') return [];
  const little = signature === 'II';
  const u16 = (offset) => little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset);
  const u32 = (offset) => little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset);
  if (u16(2) !== 42) return [];

  const fields = [];
  const visited = new Set();
  const queue = [u32(4)];
  while (queue.length && fields.length < MAX_IFD_ENTRIES * 2) {
    const offset = queue.shift();
    if (!Number.isInteger(offset) || offset < 8 || offset + 2 > tiff.length || visited.has(offset)) continue;
    visited.add(offset);
    const count = u16(offset);
    if (count > MAX_IFD_ENTRIES || offset + 2 + count * 12 + 4 > tiff.length) continue;
    for (let index = 0; index < count; index += 1) {
      const entryOffset = offset + 2 + index * 12;
      const tag = u16(entryOffset);
      const type = u16(entryOffset + 2);
      const valueCount = u32(entryOffset + 4);
      const size = TIFF_TYPE_SIZE.get(type);
      if (!size || valueCount > MAX_META_BYTES / size) continue;
      const total = valueCount * size;
      let bytes;
      if (total <= 4) {
        bytes = Buffer.from(tiff.subarray(entryOffset + 8, entryOffset + 8 + total));
      } else {
        const valueOffset = u32(entryOffset + 8);
        if (valueOffset + total > tiff.length) continue;
        bytes = Buffer.from(tiff.subarray(valueOffset, valueOffset + total));
      }
      if (tag === 0x8769 && bytes.length >= 4) {
        queue.push(little ? bytes.readUInt32LE(0) : bytes.readUInt32BE(0));
        continue;
      }
      if ([0x010e, 0x9286, 0x9c9c, 0x9c9f, 0x02bc].includes(tag)) {
        fields.push({ tag, type, bytes, endian: little ? 'LE' : 'BE' });
      }
    }
    const nextOffset = u32(offset + 2 + count * 12);
    if (nextOffset && nextOffset < tiff.length) queue.push(nextOffset);
  }
  return fields;
}

function consumeExifFields(fields, fragments) {
  for (const field of fields) {
    if (field.tag === 0x02bc) {
      const xml = decodeLooseUtf8(field.bytes).replace(/\u0000+$/g, '');
      if (xml) parseXmp(xml, fragments);
      continue;
    }
    const text = decodeExifText(field.bytes, field.tag, field.endian);
    if (text) consumeMetadataText(text, 'comment', fragments, 60);
  }
}

function pngTextChunkValue(type, data) {
  const zero = data.indexOf(0);
  const keyword = (zero < 0 ? data : data.subarray(0, zero)).toString('latin1');
  if (!keyword) return null;
  if (type === 'tEXt') {
    return { keyword, text: decodeLooseUtf8(zero < 0 ? Buffer.alloc(0) : data.subarray(zero + 1)) };
  }
  if (type === 'zTXt') {
    if (zero < 0 || zero + 2 > data.length || data[zero + 1] !== 0) return null;
    try {
      const inflated = zlib.inflateSync(data.subarray(zero + 2), { maxOutputLength: MAX_META_BYTES });
      return { keyword, text: decodeLooseUtf8(inflated) };
    } catch {
      return null;
    }
  }
  if (type === 'iTXt') {
    if (zero < 0 || zero + 3 > data.length) return null;
    let cursor = zero + 1;
    const compressed = data[cursor] === 1;
    const method = data[cursor + 1];
    cursor += 2;
    let end = data.indexOf(0, cursor);
    if (end < 0) return null;
    cursor = end + 1;
    end = data.indexOf(0, cursor);
    if (end < 0) return null;
    cursor = end + 1;
    const payload = data.subarray(cursor);
    try {
      const raw = compressed
        ? (method === 0 ? zlib.inflateSync(payload, { maxOutputLength: MAX_META_BYTES }) : null)
        : payload;
      if (!raw) return null;
      return { keyword, text: decodeLooseUtf8(raw) };
    } catch {
      return null;
    }
  }
  return null;
}

function parsePng(buffer, fragments) {
  let position = 8;
  let chunks = 0;
  while (position + 12 <= buffer.length && chunks < MAX_CHUNKS) {
    chunks += 1;
    const length = buffer.readUInt32BE(position);
    const typeBytes = buffer.subarray(position + 4, position + 8);
    const type = typeBytes.toString('ascii');
    const dataStart = position + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) break;
    const data = buffer.subarray(dataStart, dataEnd);
    position = dataEnd + 4;

    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      if (data.length > MAX_META_BYTES) continue;
      const entry = pngTextChunkValue(type, data);
      if (!entry) continue;
      const key = entry.keyword.toLowerCase();
      if (key === 'dsh_sop_recipe') {
        const recipe = tryParseJson(entry.text);
        if (recipe) addFragment(fragments, 100, parseStudioRecipe(recipe));
      } else if (key === 'prompt') {
        consumeMetadataText(entry.text, 'prompt', fragments, 95);
      } else if (key === 'workflow') {
        consumeMetadataText(entry.text, 'workflow', fragments, 80);
      } else if (key === 'parameters') {
        const parsed = tryParseJson(entry.text);
        if (parsed !== undefined) addFragment(fragments, 70, parseGenericObject(parsed));
        else addFragment(fragments, 70, parseA1111(entry.text));
      } else if (key === 'comment' || key === 'description' || key === 'usercomment') {
        consumeMetadataText(entry.text, 'comment', fragments, 60);
      } else if (key === 'xml:com.adobe.xmp' || key === 'xmp') {
        parseXmp(entry.text, fragments);
      }
    }
    if (type === 'IEND') break;
  }
}

function parseJpeg(buffer, fragments) {
  let position = 2;
  let segments = 0;
  while (position < buffer.length && segments < MAX_CHUNKS) {
    segments += 1;
    if (buffer[position] !== 0xff) break;
    while (position < buffer.length && buffer[position] === 0xff) position += 1;
    if (position >= buffer.length) break;
    const marker = buffer[position];
    position += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (position + 2 > buffer.length) break;
    const length = buffer.readUInt16BE(position);
    if (length < 2 || position + length > buffer.length) break;
    const data = buffer.subarray(position + 2, position + length);
    position += length;

    if (marker === 0xfe) {
      const text = decodeLooseUtf8(data);
      consumeMetadataText(text, 'comment', fragments, 60);
    } else if (marker === 0xe1 && data.length >= 6) {
      if (data.subarray(0, 6).equals(JPEG_EXIF_PREFIX)) {
        consumeExifFields(readTiffFields(data), fragments);
      } else if (data.length >= JPEG_XMP_PREFIX.length && data.subarray(0, JPEG_XMP_PREFIX.length).equals(JPEG_XMP_PREFIX)) {
        const xml = decodeLooseUtf8(data.subarray(JPEG_XMP_PREFIX.length));
        parseXmp(xml, fragments);
      }
    }
  }
}

function parseWebp(buffer, fragments) {
  let position = 12;
  let chunks = 0;
  while (position + 8 <= buffer.length && chunks < MAX_CHUNKS) {
    chunks += 1;
    const fourcc = buffer.toString('ascii', position, position + 4);
    const size = buffer.readUInt32LE(position + 4);
    const dataStart = position + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > buffer.length) break;
    const data = buffer.subarray(dataStart, dataEnd);
    position = dataEnd + (size % 2);

    if (fourcc === 'EXIF' && data.length <= MAX_META_BYTES) {
      consumeExifFields(readTiffFields(data), fragments);
    } else if (fourcc === 'XMP ' && data.length <= MAX_META_BYTES) {
      parseXmp(decodeLooseUtf8(data), fragments);
    } else if (fourcc === 'DSSP' && data.length <= MAX_META_BYTES) {
      const recipe = tryParseJson(decodeLooseUtf8(data));
      if (recipe) addFragment(fragments, 100, parseStudioRecipe(recipe));
    }
  }
}

function jpegDimensions(bytes) {
  let position = 2;
  let segments = 0;
  while (position + 1 < bytes.length && segments < MAX_CHUNKS) {
    segments += 1;
    if (bytes[position] !== 0xff) break;
    while (position < bytes.length && bytes[position] === 0xff) position += 1;
    if (position >= bytes.length) break;
    const marker = bytes[position];
    position += 1;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) continue;
    if (marker === 0xda) break;
    if (position + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(position);
    if (length < 2 || position + length > bytes.length) break;
    const payload = bytes.subarray(position + 2, position + length);
    position += length;
    const isSof = marker >= 0xc0 && marker <= 0xcf
      && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (!isSof || payload.length < 5) continue;
    const height = toDimension(payload.readUInt16BE(1));
    const width = toDimension(payload.readUInt16BE(3));
    if (width !== undefined && height !== undefined) return { width, height };
  }
  return null;
}

function webpDimensions(bytes) {
  let position = 12;
  let chunks = 0;
  while (position + 8 <= bytes.length && chunks < MAX_CHUNKS) {
    chunks += 1;
    const fourcc = bytes.toString('ascii', position, position + 4);
    const size = bytes.readUInt32LE(position + 4);
    const dataStart = position + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) break;
    const data = bytes.subarray(dataStart, dataEnd);
    position = dataEnd + (size % 2);

    if (fourcc === 'VP8X' && data.length >= 10) {
      const width = toDimension(data.readUIntLE(4, 3) + 1);
      const height = toDimension(data.readUIntLE(7, 3) + 1);
      if (width !== undefined && height !== undefined) return { width, height };
    } else if (fourcc === 'VP8 ' && data.length >= 10
      && data[3] === 0x9d && data[4] === 0x01 && data[5] === 0x2a) {
      const width = toDimension(data.readUInt16LE(6) & 0x3fff);
      const height = toDimension(data.readUInt16LE(8) & 0x3fff);
      if (width !== undefined && height !== undefined) return { width, height };
    } else if (fourcc === 'VP8L' && data.length >= 5 && data[0] === 0x2f) {
      const bits = data.readUInt32LE(1);
      const width = toDimension((bits & 0x3fff) + 1);
      const height = toDimension(((bits >>> 14) & 0x3fff) + 1);
      if (width !== undefined && height !== undefined) return { width, height };
    }
  }
  return null;
}

function bufferDimensions(bytes) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIG)
    && bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.readUInt32BE(8) === 13) {
    const width = toDimension(bytes.readUInt32BE(16));
    const height = toDimension(bytes.readUInt32BE(20));
    if (width !== undefined && height !== undefined) return { width, height };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const dimensions = jpegDimensions(bytes);
    if (dimensions) return dimensions;
  }
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const dimensions = webpDimensions(bytes);
    if (dimensions) return dimensions;
  }
  return null;
}

export function readImageDimensions(buffer) {
  try {
    if (buffer === null || buffer === undefined) return {};
    const bytes = Buffer.isBuffer(buffer)
      ? buffer
      : buffer instanceof Uint8Array ? Buffer.from(buffer) : null;
    if (!bytes || bytes.length < 4) return {};
    const dimensions = bufferDimensions(bytes);
    return dimensions ? { width: dimensions.width, height: dimensions.height } : {};
  } catch {
    return {};
  }
}

export function readGalleryMeta(buffer) {
  try {
    if (buffer === null || buffer === undefined) return {};
    const bytes = Buffer.isBuffer(buffer)
      ? buffer
      : buffer instanceof Uint8Array ? Buffer.from(buffer) : null;
    if (!bytes || bytes.length < 2) return {};

    const fragments = [];
    if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIG)) {
      parsePng(bytes, fragments);
    } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      parseJpeg(bytes, fragments);
    } else if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
      parseWebp(bytes, fragments);
    } else {
      return {};
    }

    fragments.sort((left, right) => right.priority - left.priority);
    const result = {};
    for (const fragment of fragments) mergeResult(result, fragment.value);

    const final = {};
    if (hasOwn(result, 'prompt')) final.prompt = normalizeText(result.prompt);
    if (hasOwn(result, 'negative')) final.negative = normalizeText(result.negative);
    if (hasOwn(result, 'seed')) {
      const seed = toSeed(result.seed);
      if (seed !== undefined) final.seed = seed;
    }
    if (hasOwn(result, 'base')) {
      const base = safeFileName(result.base);
      if (base) final.base = base;
    }
    if (Array.isArray(result.loras) && result.loras.length > 0) {
      const loras = [];
      for (const item of result.loras) {
        if (!isPlainObject(item)) continue;
        addLora(loras, item.name, item.strength);
        if (loras.length >= MAX_LORAS) break;
      }
      if (loras.length) final.loras = loras;
    }
    if (hasOwn(result, 'steps')) {
      const steps = toFiniteNumber(result.steps);
      if (steps !== undefined) final.steps = steps;
    }
    if (hasOwn(result, 'cfg')) {
      const cfg = toFiniteNumber(result.cfg);
      if (cfg !== undefined) final.cfg = cfg;
    }
    if (hasOwn(result, 'sampler')) {
      const sampler = normalizeLabel(result.sampler);
      if (sampler) final.sampler = sampler;
    }
    if (hasOwn(result, 'scheduler')) {
      const scheduler = normalizeLabel(result.scheduler);
      if (scheduler) final.scheduler = scheduler;
    }
    if (hasOwn(result, 'denoise')) {
      const denoise = toFiniteNumber(result.denoise);
      if (denoise !== undefined) final.denoise = denoise;
    }
    if (hasOwn(result, 'width')) {
      const width = toDimension(result.width);
      if (width !== undefined) final.width = width;
    }
    if (hasOwn(result, 'height')) {
      const height = toDimension(result.height);
      if (height !== undefined) final.height = height;
    }
    if (hasOwn(result, 'workflow')) {
      const workflow = safeFileName(result.workflow);
      if (workflow) final.workflow = workflow;
    }
    if (hasOwn(result, 'workflowHash')) {
      const workflowHash = normalizeMetaToken(result.workflowHash, 256);
      if (workflowHash) final.workflowHash = workflowHash;
    }
    if (hasOwn(result, 'source')) {
      const source = normalizeMetaToken(result.source, 256);
      if (source) final.source = source;
    }
    if (hasOwn(result, 'parentImageId')) {
      const parentImageId = normalizeMetaToken(result.parentImageId, 512);
      if (parentImageId) final.parentImageId = parentImageId;
    }

    if (Object.keys(final).length) {
      const physical = bufferDimensions(bytes);
      if (physical && physical.width && physical.height) {
        final.width = physical.width;
        final.height = physical.height;
      } else if (hasOwn(final, 'width') !== hasOwn(final, 'height')) {
        if (hasOwn(final, 'width')) delete final.width;
        if (hasOwn(final, 'height')) delete final.height;
      }
    }
    return final;
  } catch {
    return {};
  }
}
