import fs from 'node:fs';
import path from 'node:path';

const SIDECAR_SUFFIXES = ['.civitai.info', '.json', '.metadata.json'];
const MAX_SIDECAR_BYTES = 1024 * 1024;
const MAX_TRIGGERS = 64;
const MAX_TRIGGER_LENGTH = 256;
const MAX_DESCRIPTION_LENGTH = 500;
const WRAPPER_KEYS = ['modelVersion', 'model_version', 'version', 'model', 'metadata'];

const RECOMMENDED_WEIGHT_KEYS = new Set([
  'recommendedweight',
  'recommendedstrength',
  'recommendedloraweight',
  'recommendedlorastrength',
  'preferredweight',
  'preferredstrength',
  'suggestedweight',
  'suggestedstrength',
]);

const MIN_WEIGHT_KEYS = new Set([
  'minweight',
  'minimumweight',
  'weightmin',
  'minstrength',
  'minimumstrength',
  'strengthmin',
  'recommendedminweight',
  'minrecommendedweight',
  'recommendedweightmin',
  'recommendedminstrength',
  'minrecommendedstrength',
]);

const MAX_WEIGHT_KEYS = new Set([
  'maxweight',
  'maximumweight',
  'weightmax',
  'maxstrength',
  'maximumstrength',
  'strengthmax',
  'recommendedmaxweight',
  'maxrecommendedweight',
  'recommendedweightmax',
  'recommendedmaxstrength',
  'maxrecommendedstrength',
]);

const HTML_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[\s_.-]+/g, '');
}

function comparablePath(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithin(parent, child) {
  const relative = path.relative(comparablePath(parent), comparablePath(child));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function samePath(left, right) {
  return comparablePath(left) === comparablePath(right);
}

function parseExplicitNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseRecommended(value) {
  const scalar = parseExplicitNumber(value);
  if (scalar !== null) return { value: scalar, min: null, max: null };
  if (!isRecord(value)) return null;

  let min = null;
  let max = null;
  for (const [key, candidate] of Object.entries(value)) {
    const normalized = normalizeKey(key);
    if (min === null && (normalized === 'min' || normalized === 'minweight' || normalized === 'minimumweight')) {
      min = parseExplicitNumber(candidate);
    } else if (max === null && (normalized === 'max' || normalized === 'maxweight' || normalized === 'maximumweight')) {
      max = parseExplicitNumber(candidate);
    }
  }
  if (min === null && max === null) return null;
  return { value: null, min, max };
}

function collectRecords(data) {
  const records = [data];
  for (const key of WRAPPER_KEYS) {
    if (isRecord(data[key])) records.push(data[key]);
  }
  if (Array.isArray(data.modelVersions) && isRecord(data.modelVersions[0])) {
    records.push(data.modelVersions[0]);
  }
  return records;
}

function appendTrigger(target, seen, raw) {
  if (target.length >= MAX_TRIGGERS) return;
  const trigger = raw.replace(/\s+/g, ' ').trim();
  if (!trigger || trigger.length > MAX_TRIGGER_LENGTH || seen.has(trigger)) return;
  seen.add(trigger);
  target.push(trigger);
}

function appendTriggerValue(target, seen, value, splitCommas) {
  if (typeof value === 'string') {
    const pieces = splitCommas ? value.split(/[,\r\n]+/) : [value];
    for (const piece of pieces) appendTrigger(target, seen, piece);
    return;
  }
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (typeof item === 'string') appendTrigger(target, seen, item);
  }
}

function extractTriggers(records) {
  const triggers = [];
  const seen = new Set();
  for (const record of records) {
    for (const [key, value] of Object.entries(record)) {
      const normalized = normalizeKey(key);
      if (normalized === 'trainedwords' || normalized === 'activationtext') {
        appendTriggerValue(triggers, seen, value, true);
      }
      if (triggers.length >= MAX_TRIGGERS) return triggers;
    }
  }
  return triggers;
}

function extractWeights(records) {
  let explicitMin = null;
  let explicitMax = null;
  let recommended = null;

  for (const record of records) {
    for (const [key, value] of Object.entries(record)) {
      const normalized = normalizeKey(key);
      if (explicitMin === null && MIN_WEIGHT_KEYS.has(normalized)) {
        const parsed = parseExplicitNumber(value);
        if (parsed !== null) explicitMin = parsed;
      } else if (explicitMax === null && MAX_WEIGHT_KEYS.has(normalized)) {
        const parsed = parseExplicitNumber(value);
        if (parsed !== null) explicitMax = parsed;
      } else if (recommended === null && RECOMMENDED_WEIGHT_KEYS.has(normalized)) {
        const parsed = parseRecommended(value);
        if (!parsed) continue;
        if (parsed.value !== null) recommended = parsed.value;
        if (explicitMin === null && parsed.min !== null) explicitMin = parsed.min;
        if (explicitMax === null && parsed.max !== null) explicitMax = parsed.max;
      }
    }
  }

  let min = explicitMin;
  let max = explicitMax;
  if (recommended !== null) {
    if (min === null) min = recommended;
    if (max === null) max = recommended;
  }
  return { min, max };
}

function decodeHtmlEntities(text) {
  return text.replace(/&(#(?:x[0-9a-f]+|\d+)|[a-z][a-z0-9]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (Object.hasOwn(HTML_ENTITIES, lower)) return HTML_ENTITIES[lower];
    if (!lower.startsWith('#')) return match;
    const codePoint = lower.startsWith('#x')
      ? Number.parseInt(lower.slice(2), 16)
      : Number.parseInt(lower.slice(1), 10);
    if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return match;
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) return match;
    return String.fromCodePoint(codePoint);
  });
}

function removeHtml(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(/<!doctype[^>]*>/gi, ' ')
    .replace(/<\/?[a-z][^>]*>/gi, ' ');
}

function removeMarkdownLinks(text) {
  return text
    .replace(/!\[[^\]]*\]\([^)\r\n]*\)/g, ' ')
    .replace(/\[([^\]\r\n]+)\]\([^)\r\n]*\)/g, '$1')
    .replace(/\[([^\]\r\n]+)\]\[[^\]\r\n]*\]/g, '$1')
    .replace(/^\s*\[[^\]\r\n]+\]:\s*\S+.*$/gm, ' ');
}

function removeUrls(text) {
  return text
    .replace(/\b(?:https?:\/\/|ftp:\/\/|mailto:)[^\s<>"']+/gi, ' ')
    .replace(/\bwww\.[^\s<>"']+/gi, ' ');
}

function sanitizeDescription(value) {
  let text = value.replace(/\0/g, '');
  text = removeHtml(text);
  text = removeMarkdownLinks(text);
  text = removeUrls(text);
  text = decodeHtmlEntities(text);
  text = removeHtml(text);
  text = removeMarkdownLinks(text);
  text = removeUrls(text);
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length <= MAX_DESCRIPTION_LENGTH) return text;
  text = text.slice(0, MAX_DESCRIPTION_LENGTH);
  if (/[\ud800-\udbff]$/.test(text)) text = text.slice(0, -1);
  return text.trimEnd();
}

function extractDescription(records) {
  for (const record of records) {
    for (const [key, value] of Object.entries(record)) {
      if (normalizeKey(key) !== 'description' || typeof value !== 'string') continue;
      const description = sanitizeDescription(value);
      if (description) return description;
    }
  }
  return '';
}

function interpretAuthorHints(data, source) {
  if (!isRecord(data)) return null;
  const records = collectRecords(data);
  const triggers = extractTriggers(records);
  const { min, max } = extractWeights(records);
  const description = extractDescription(records);
  if (triggers.length === 0 && min === null && max === null && !description) return null;
  return { triggers, min, max, description, source };
}

function readSidecarJson(file) {
  let descriptor;
  try {
    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | noFollow);
    const info = fs.fstatSync(descriptor);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_SIDECAR_BYTES) return null;

    const buffer = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < info.size) {
      const read = fs.readSync(descriptor, buffer, offset, info.size - offset, null);
      if (read <= 0) break;
      offset += read;
    }
    if (offset !== info.size || fs.fstatSync(descriptor).size !== info.size) return null;

    const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
    return JSON.parse(text);
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch {}
    }
  }
}

function readSidecarHints(directory, canonicalDirectory, fileName) {
  const candidate = path.resolve(directory, fileName);
  if (!samePath(path.dirname(candidate), directory) || !isWithin(directory, candidate)) return null;

  let entry;
  try {
    entry = fs.lstatSync(candidate);
  } catch {
    return null;
  }
  if (entry.isSymbolicLink() || !entry.isFile()) return null;
  if (entry.size <= 0 || entry.size > MAX_SIDECAR_BYTES) return null;

  let canonicalFile;
  try {
    canonicalFile = fs.realpathSync.native(candidate);
  } catch {
    return null;
  }
  if (!samePath(path.dirname(canonicalFile), canonicalDirectory) || !isWithin(canonicalDirectory, canonicalFile)) {
    return null;
  }

  const data = readSidecarJson(canonicalFile);
  if (data === null) return null;
  return interpretAuthorHints(data, fileName);
}

export function readAuthorHints(modelPath) {
  if (typeof modelPath !== 'string' || modelPath.length === 0 || modelPath.includes('\0')) return null;

  const absoluteModel = path.resolve(modelPath);
  const modelName = path.basename(absoluteModel);
  if (!modelName || modelName === '.' || modelName === '..') return null;
  const stem = path.parse(modelName).name;
  if (!stem) return null;

  const directory = path.dirname(absoluteModel);
  let canonicalDirectory;
  try {
    canonicalDirectory = fs.realpathSync.native(directory);
    if (!fs.statSync(canonicalDirectory).isDirectory()) return null;
  } catch {
    return null;
  }

  for (const suffix of SIDECAR_SUFFIXES) {
    const fileName = `${stem}${suffix}`;
    const hints = readSidecarHints(directory, canonicalDirectory, fileName);
    if (hints) return hints;
  }
  return null;
}
