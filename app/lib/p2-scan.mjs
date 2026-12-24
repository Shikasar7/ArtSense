import { createHash } from 'node:crypto';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';

const MAX_HEADER_BYTES = 100_000_000n;
const HASH_CHUNK_BYTES = 1024 * 1024;
const MAX_TENSOR_DIMS = 64;
const MAX_TRIGGER_SOURCE_CHARS = 65536;
const MAX_TRIGGER_WORDS = 64;
const MAX_TRIGGER_CHARS = 256;

const DTYPE_BYTES = new Map([
  ['BOOL', 1],
  ['U8', 1],
  ['I8', 1],
  ['F8_E5M2', 1],
  ['F8_E4M3', 1],
  ['F8_E4M3FN', 1],
  ['F8_E8M0', 1],
  ['I16', 2],
  ['U16', 2],
  ['F16', 2],
  ['BF16', 2],
  ['I32', 4],
  ['U32', 4],
  ['F32', 4],
  ['I64', 8],
  ['U64', 8],
  ['F64', 8],
]);

const ARCHITECTURE_KEYS = ['modelspec.architecture', 'ss_base_model_version'];
const TRIGGER_KEYS = [
  'modelspec.trigger_phrase',
  'modelspec.trigger_words',
  'ss_trigger_words',
  'ss_trigger_phrase',
  'trigger_words',
  'triggerWords',
];
const FAMILY_ALIASES = new Map();

for (const [family, aliases] of Object.entries({
  sdxl: [
    'sdxl',
    'sdxl-base',
    'sdxl-base-1.0',
    'sdxl-base-1-0',
    'sdxl-1.0',
    'sdxl-base-v1-0',
    'sdxl_base_v1-0',
    'sdxl_base_v0-9',
    'sd_xl',
    'sd_xl_base_0.9',
    'sd_xl_base_1.0',
    'sd_xl_refiner_1.0',
    'sd-xl',
    'sdxl-1.0-base',
    'sdxl_1.0',
    'stable-diffusion-xl',
    'stable-diffusion-xl-v1',
    'stable-diffusion-xl-v1-base',
    'stable-diffusion-xl-v1-refiner',
    'stable-diffusion-xl-base',
    'stable-diffusion-xl-base-1.0',
    'stable-diffusion-xl-refiner-1.0',
    'stable-diffusion-xl-base-1-0',
    'stable-diffusion-xl-refiner-1-0',
  ],
  sd15: [
    'sd15',
    'sd-1.5',
    'sd_1.5',
    'sd1.5',
    'sd-v1',
    'sd-v1-4',
    'sd-v1-5',
    'sd_v1',
    'sd_v1-4',
    'sd_v1-5',
    'sd_v1.5',
    'sd-v1.5',
    'stable-diffusion-v1',
    'stable-diffusion-v1-4',
    'stable-diffusion-v1-5',
    'stable-diffusion-1.4',
    'stable-diffusion-1.5',
    'stable-diffusion-1-5',
    'runwayml/stable-diffusion-v1-5',
  ],
  flux: [
    'flux',
    'flux1',
    'flux-1',
    'flux-1.0',
    'flux1-dev',
    'flux1_dev',
    'flux-1-dev',
    'flux.1-dev',
    'flux-dev',
    'flux_dev',
    'flux_1',
    'flux_1_d',
    'flux-1-d',
    'flux_1_s',
    'flux-1-s',
    'flux1.0-dev',
    'flux1-schnell',
    'flux1_schnell',
    'flux-1-schnell',
    'flux.1-schnell',
    'flux-schnell',
    'flux_schnell',
    'black-forest-labs/flux.1-dev',
    'black-forest-labs/flux.1-schnell',
  ],
  krea2: [
    'krea2',
    'krea-2',
    'krea_2',
    'krea2.0',
    'krea-2.0',
    'krea2-base',
    'krea-2-base',
    'krea_2_base',
    'krea2-dev',
    'krea-2-dev',
    'krea_2_dev',
  ],
  moss: [
    'moss',
    'moss1',
    'moss-1',
    'moss-1.0',
    'moss_1',
    'moss2',
    'moss-2',
    'moss-base',
    'moss_base',
    'moss-v1',
    'moss_v1',
  ],
})) {
  for (const alias of aliases) FAMILY_ALIASES.set(alias, family);
}

class FileProblem extends Error {
  constructor(code, message, osCode) {
    super(message);
    this.name = 'FileProblem';
    this.code = code;
    // 原始系统错误码（ENOENT/EBUSY/EPERM/EACCES…）。档案服务据此区分
    // "文件真的没了"与"暂时读不到，不能把旧档案标 missing"。
    this.osCode = typeof osCode === 'string' ? osCode : '';
  }
}

function abortReason(signal) {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('模型扫描已取消');
  error.name = 'AbortError';
  if (reason !== undefined) error.cause = reason;
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortReason(signal);
}

function warning(code, filePath, message, extra) {
  return { code, path: filePath, message, ...(extra ?? {}) };
}

/**
 * 快速指纹：只读 stat（size + mtimeNs），不读文件内容。
 * 大目录扫描先用它判断"是否已入库且未变化"，避免整库重复算 SHA-256。
 */
async function fileFingerprint(filePath) {
  try {
    const info = await stat(filePath, { bigint: true });
    if (!info.isFile()) return null;
    return { size: String(info.size), mtimeNs: String(info.mtimeNs), key: `${info.size}:${info.mtimeNs}` };
  } catch {
    return null;
  }
}

/** 尚未算完哈希时的临时身份：路径 + 指纹决定，重扫保持稳定。 */
function provisionalIdentity(filePath, fingerprint) {
  return createHash('sha256')
    .update(`provisional:${path.resolve(filePath)}:${fingerprint.key}`)
    .digest('hex');
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record, key) {
  return Object.hasOwn(record, key);
}

function familyFromArchitecture(value) {
  const withoutExtension = value.trim().replace(/\.(?:safetensors|ckpt)$/i, '');
  const lower = withoutExtension.trim().toLowerCase().replace(/\s+/g, ' ');
  const bare = lower.replace(/(?:\/|-|_)(?:lora|lycoris)$/, '').trim();
  return FAMILY_ALIASES.get(bare) ?? 'unknown';
}

function triggerFragments(value, filePath, diagnostics) {
  const text = value.trim();
  if (!text) return [];
  if (text.length > MAX_TRIGGER_SOURCE_CHARS) {
    diagnostics.push(warning('metadata_truncated', filePath, '触发词元数据超出长度上限，已忽略'));
    return [];
  }
  if (text.startsWith('[') || text.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      diagnostics.push(warning('metadata_trigger_ignored', filePath, '触发词 JSON 无效，已忽略该字段'));
      return [];
    }
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
      diagnostics.push(warning('metadata_trigger_ignored', filePath, '触发词 JSON 不是纯字符串数组，已忽略该字段'));
      return [];
    }
    return parsed.flatMap((item) => item.split(/[,\r\n]+/));
  }
  return text.split(/[,\r\n]+/);
}

function interpretMetadata(metadata, filePath) {
  if (metadata === undefined) return { family: 'unknown', triggerWords: [], source: 'unknown', diagnostics: [] };
  if (!isRecord(metadata)) throw new FileProblem('invalid_safetensors_metadata', '__metadata__ 必须是字符串映射');
  if (Object.values(metadata).some((value) => typeof value !== 'string')) {
    return {
      family: 'unknown',
      triggerWords: [],
      source: 'unknown',
      diagnostics: [warning('metadata_ignored', filePath, '__metadata__ 含非字符串值，按规范忽略整份元数据')],
    };
  }
  const known = Object.create(null);
  for (const key of [...ARCHITECTURE_KEYS, ...TRIGGER_KEYS]) {
    if (own(metadata, key)) known[key] = metadata[key];
  }

  const diagnostics = [];
  const families = new Set();
  let hasArchitectureMetadata = false;
  for (const key of ARCHITECTURE_KEYS) {
    if (!own(known, key)) continue;
    const family = familyFromArchitecture(known[key]);
    hasArchitectureMetadata = true;
    if (family !== 'unknown') families.add(family);
  }
  let family = 'unknown';
  if (families.size === 1) family = [...families][0];
  if (families.size > 1) {
    diagnostics.push(warning('metadata_conflict', filePath, '架构元数据互相冲突，未指定 family'));
  }

  const triggerWords = [];
  const seen = new Set();
  let truncated = false;
  for (const key of TRIGGER_KEYS) {
    if (!own(known, key)) continue;
    for (const raw of triggerFragments(known[key], filePath, diagnostics)) {
      const word = raw.trim();
      if (!word || seen.has(word)) continue;
      if (word.length > MAX_TRIGGER_CHARS) {
        truncated = true;
        continue;
      }
      if (triggerWords.length >= MAX_TRIGGER_WORDS) {
        truncated = true;
        break;
      }
      seen.add(word);
      triggerWords.push(word);
    }
    if (truncated) break;
  }
  if (truncated) diagnostics.push(warning('metadata_truncated', filePath, '触发词数量或单项长度超出上限，多余项已忽略'));

  const source = hasArchitectureMetadata || triggerWords.length > 0 ? 'metadata' : 'unknown';
  return { family, triggerWords, source, diagnostics };
}

function validateHeader(header, dataBytes, filePath) {
  if (!isRecord(header)) throw new FileProblem('invalid_safetensors_header', '文件头 JSON 必须是对象');
  let metadata;
  if (own(header, '__metadata__')) metadata = header.__metadata__;

  const ranges = [];
  for (const [key, descriptor] of Object.entries(header)) {
    if (key === '__metadata__') continue;
    if (!isRecord(descriptor)) throw new FileProblem('invalid_safetensors_tensor', `张量 ${key} 的描述必须是对象`);
    if (typeof descriptor.dtype !== 'string' || !DTYPE_BYTES.has(descriptor.dtype)) {
      throw new FileProblem('invalid_safetensors_tensor', `张量 ${key} 使用了不支持的 dtype`);
    }
    if (!Array.isArray(descriptor.shape) || descriptor.shape.length > MAX_TENSOR_DIMS) {
      throw new FileProblem('invalid_safetensors_tensor', `张量 ${key} 的 shape 无效`);
    }
    let elements = 1n;
    for (const dimension of descriptor.shape) {
      if (!Number.isSafeInteger(dimension) || dimension < 0) {
        throw new FileProblem('invalid_safetensors_tensor', `张量 ${key} 的 shape 维度无效`);
      }
      elements *= BigInt(dimension);
    }
    const offsets = descriptor.data_offsets;
    if (!Array.isArray(offsets) || offsets.length !== 2 || !offsets.every((offset) => Number.isSafeInteger(offset) && offset >= 0)) {
      throw new FileProblem('invalid_safetensors_tensor', `张量 ${key} 的 data_offsets 无效`);
    }
    const [start, end] = offsets;
    if (start > end || end > dataBytes) {
      throw new FileProblem('safetensors_bounds', `张量 ${key} 的数据范围超出文件边界`);
    }
    const expectedBytes = elements * BigInt(DTYPE_BYTES.get(descriptor.dtype));
    if (BigInt(end - start) !== expectedBytes) {
      throw new FileProblem('invalid_safetensors_tensor', `张量 ${key} 的数据长度与 dtype 和 shape 不一致`);
    }
    ranges.push([start, end]);
  }
  if (ranges.length === 0) throw new FileProblem('invalid_safetensors_header', '文件头不包含任何张量');

  ranges.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start !== cursor) throw new FileProblem('safetensors_bounds', '张量数据存在重叠、空洞或未覆盖全部数据区');
    cursor = end;
  }
  if (cursor !== dataBytes) throw new FileProblem('safetensors_bounds', '张量数据总长度与文件实际大小不一致');
  return interpretMetadata(metadata, filePath);
}

async function readExact(handle, buffer, length, position, signal) {
  let done = 0;
  while (done < length) {
    throwIfAborted(signal);
    const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
    throwIfAborted(signal);
    if (bytesRead === 0) throw new FileProblem('file_changed', '读取期间文件被截断');
    done += bytesRead;
  }
}

const inspectedFiles = new Map();
const fileVersion = s => [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.birthtimeNs].join(':');
async function inspectModelFile(filePath, signal) {
  throwIfAborted(signal);
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    throwIfAborted(signal);
    throw new FileProblem('file_unreadable', `无法打开文件: ${error.code ?? error.message}`, error.code);
  }

  try {
    throwIfAborted(signal);
    const before = fileVersion(await handle.stat({bigint:true}));
    const saved = inspectedFiles.get(filePath);
    throwIfAborted(signal);
    if (saved?.version === before) return structuredClone(saved.result);
    const info = await handle.stat();
    if (!info.isFile()) throw new FileProblem('not_regular_file', '仅扫描普通文件或其符号链接');
    const size = info.size;
    if (!Number.isSafeInteger(size) || size < 8) {
      throw new FileProblem('invalid_safetensors_header_size', '文件不足 8 字节或大小无效');
    }

    const prefix = Buffer.allocUnsafe(8);
    await readExact(handle, prefix, 8, 0, signal);
    const headerBytes = prefix.readBigUInt64LE(0);
    if (headerBytes <= 0n || headerBytes > MAX_HEADER_BYTES) {
      throw new FileProblem('invalid_safetensors_header_size', '文件头长度不在 safetensors 允许范围内');
    }
    if (headerBytes > BigInt(size - 8)) {
      throw new FileProblem('safetensors_bounds', '文件头长度超出文件边界');
    }
    const headerLength = Number(headerBytes);
    const headerBuffer = Buffer.allocUnsafe(headerLength);
    await readExact(handle, headerBuffer, headerLength, 8, signal);

    let header;
    try {
      header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(headerBuffer));
    } catch {
      throw new FileProblem('invalid_safetensors_header', '文件头不是有效的 UTF-8 JSON');
    }
    const dataBytes = size - 8 - headerLength;
    const interpreted = validateHeader(header, dataBytes, filePath);

    const hash = createHash('sha256');
    hash.update(prefix);
    hash.update(headerBuffer);
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let position = 8 + headerLength;
    while (position < size) {
      throwIfAborted(signal);
      const wanted = Math.min(buffer.length, size - position);
      const { bytesRead } = await handle.read(buffer, 0, wanted, position);
      throwIfAborted(signal);
      if (bytesRead === 0) throw new FileProblem('file_changed', '哈希计算期间文件被截断');
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    throwIfAborted(signal);
    const result = { sha256: hash.digest('hex'), ...interpreted };
    if (fileVersion(await handle.stat({bigint:true})) !== before) throw new FileProblem('file_changed','文件仍在写入，稍后再扫描');
    if (inspectedFiles.size >= 4096) inspectedFiles.delete(inspectedFiles.keys().next().value);
    inspectedFiles.set(filePath,{version:before,result:structuredClone(result)});
    return result;
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof FileProblem) throw error;
    if (typeof error?.code === 'string') throw new FileProblem('file_unreadable', `读取文件失败: ${error.code}`, error.code);
    throw error;
  } finally {
    try {
      await handle.close();
    } catch {}
  }
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function visitDirectory(kind, logicalRoot, canonicalRoot, logicalDir, realDir, ancestors, context) {
  const { signal, records, warnings } = context;
  throwIfAborted(signal);
  let entries;
  try {
    entries = await readdir(realDir, { withFileTypes: true });
  } catch (error) {
    throwIfAborted(signal);
    warnings.push(warning('entry_unreadable', logicalDir, `无法读取目录: ${error.code ?? error.message}`));
    return;
  }
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

  for (const entry of entries) {
    throwIfAborted(signal);
    const logicalChild = path.join(logicalDir, entry.name);
    let followed;
    try {
      followed = await stat(logicalChild);
    } catch (error) {
      throwIfAborted(signal);
      warnings.push(warning('entry_unreadable', logicalChild, `无法读取条目: ${error.code ?? error.message}`));
      continue;
    }
    if (followed.isDirectory()) {
      let childReal;
      try {
        childReal = await realpath(logicalChild);
      } catch (error) {
        throwIfAborted(signal);
        warnings.push(warning('entry_unreadable', logicalChild, `无法解析目录链接: ${error.code ?? error.message}`));
        continue;
      }
      if (!isWithin(canonicalRoot, childReal)) {
        warnings.push(warning('directory_link_outside_root', logicalChild, '目录链接指向给定根目录之外，已跳过'));
        continue;
      }
      if (ancestors.has(childReal)) {
        warnings.push(warning('directory_cycle', logicalChild, '目录链接指回上层目录，已跳过'));
        continue;
      }
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(childReal);
      await visitDirectory(kind, logicalRoot, canonicalRoot, logicalChild, childReal, nextAncestors, context);
      continue;
    }
    if (!followed.isFile() || path.extname(entry.name).toLowerCase() !== '.safetensors') continue;

    const absoluteFile = path.resolve(logicalChild);
    const relativeName = path.relative(logicalRoot, logicalChild).split(path.sep).join('/');
    throwIfAborted(signal);
    let realFile;
    try {
      realFile = await realpath(absoluteFile);
    } catch (error) {
      throwIfAborted(signal);
      warnings.push(warning('file_unreadable', absoluteFile, `无法解析文件链接: ${error.code ?? error.message}`));
      continue;
    }
    if (!isWithin(canonicalRoot, realFile)) {
      warnings.push(warning('file_link_outside_root', absoluteFile, '文件链接指向给定根目录之外，已跳过'));
      continue;
    }
    let inspected;
    const fingerprint = await fileFingerprint(realFile);
    const saved = fingerprint && context.cache?.get(realFile);
    if (saved && fingerprint && saved.fingerprint === fingerprint.key) {
      inspected = saved.result;
      context.stats.cached += 1;
    } else if (context.progressive && fingerprint) {
      // 先入库：不读文件内容，立即用临时身份入档；真正的哈希交给后台。
      inspected = {
        sha256: provisionalIdentity(realFile, fingerprint),
        family: 'unknown',
        triggerWords: [],
        source: 'unknown',
        diagnostics: [],
        provisional: true,
      };
      context.pending.push({ path: realFile, kind, name: relativeName, fingerprint: fingerprint.key, provisionalId: inspected.sha256 });
    } else {
      try {
        inspected = await inspectModelFile(realFile, signal);
      } catch (error) {
        throwIfAborted(signal);
        if (error instanceof FileProblem) {
          warnings.push(warning(error.code, absoluteFile, error.message));
          continue;
        }
        throw error;
      }
      if (fingerprint) context.cache?.set(realFile, { fingerprint: fingerprint.key, result: inspected });
      context.stats.hashed += 1;
    }
    context.stats.files += 1;
    context.onProgress?.({
      phase: context.progressive ? 'listing' : 'hashing',
      files: context.stats.files,
      hashed: context.stats.hashed,
      cached: context.stats.cached,
      pending: context.pending.length,
    });

    let record = records.get(inspected.sha256);
    if (!record) {
      record = {
        sha256: inspected.sha256,
        family: inspected.family,
        triggerWords: inspected.triggerWords,
        source: inspected.source,
        provisional: inspected.provisional === true,
        kinds: new Map(),
      };
      records.set(inspected.sha256, record);
      for (const diagnostic of inspected.diagnostics) {
        warnings.push(warning(diagnostic.code, absoluteFile, diagnostic.message));
      }
    }
    if (!record.kinds.has(kind)) record.kinds.set(kind, []);
    record.kinds.get(kind).push({ name: relativeName, path: absoluteFile });
  }
}

async function visitRoot(kind, root, context) {
  const { signal, warnings } = context;
  throwIfAborted(signal);
  if (typeof root !== 'string') throw new TypeError(`roots.${kind} 的每个目录必须是字符串`);
  if (!root.trim()) {
    warnings.push(warning('invalid_root', String(root), '模型根目录必须是非空字符串'));
    return;
  }
  const logicalRoot = path.resolve(root);
  let canonical;
  let info;
  try {
    canonical = await realpath(logicalRoot);
    info = await stat(canonical);
  } catch (error) {
    throwIfAborted(signal);
    const code = error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'root_missing' : 'root_unreadable';
    warnings.push(warning(code, logicalRoot, `无法访问模型根目录: ${error.code ?? error.message}`));
    return;
  }
  if (!info.isDirectory()) {
    warnings.push(warning('root_not_directory', logicalRoot, '模型根目录不是目录'));
    return;
  }
  await visitDirectory(kind, logicalRoot, canonical, logicalRoot, canonical, new Set([canonical]), context);
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function finalizeModels(records, warnings) {
  const models = [];
  for (const record of records.values()) {
    if (record.kinds.size !== 1) {
      const firstPath = [...record.kinds.values()][0][0].path;
      warnings.push(warning('kind_conflict', firstPath, '相同内容同时出现在 base 与 lora 根目录，类型有歧义，已跳过'));
      continue;
    }
    const [[kind, discovered]] = record.kinds;
    const uniqueAliases = new Map();
    for (const alias of discovered) {
      const key = `${alias.name}\0${alias.path}`;
      if (!uniqueAliases.has(key)) uniqueAliases.set(key, alias);
    }
    const aliases = [...uniqueAliases.values()].sort((left, right) => compareText(left.name, right.name) || compareText(left.path, right.path));
    const paths = [...new Set(aliases.map((alias) => alias.path))].sort(compareText);
    models.push({
      id: record.sha256,
      sha256: record.sha256,
      kind,
      name: aliases[0].name,
      family: record.family,
      available: true,
      paths,
      tags: [],
      triggerWords: [...record.triggerWords],
      source: record.source,
      ...(record.provisional ? {provisional: true} : {}),
    });
  }
  models.sort((left, right) => compareText(left.kind, right.kind) || compareText(left.name, right.name) || compareText(left.id, right.id));
  return models;
}

export async function scanModels(roots, { signal, cache, progressive = false, onProgress } = {}) {
  if (!isRecord(roots)) throw new TypeError('roots 必须是 {base: [目录], lora: [目录]}');
  if (signal !== undefined && signal !== null && (typeof signal !== 'object' || typeof signal.aborted !== 'boolean')) {
    throw new TypeError('signal 必须是 AbortSignal');
  }
  const groups = {};
  for (const kind of ['base', 'lora']) {
    const dirs = roots[kind] === undefined ? [] : roots[kind];
    if (!Array.isArray(dirs)) throw new TypeError(`roots.${kind} 必须是目录数组`);
    if (dirs.some((directory) => typeof directory !== 'string')) {
      throw new TypeError(`roots.${kind} 的每个目录必须是字符串`);
    }
    groups[kind] = dirs;
  }
  throwIfAborted(signal);
  if (cache !== undefined && cache !== null && typeof cache.get !== 'function') {
    throw new TypeError('cache 必须是 Map');
  }
  if (onProgress !== undefined && onProgress !== null && typeof onProgress !== 'function') {
    throw new TypeError('onProgress 必须是函数');
  }
  const context = {
    signal,
    records: new Map(),
    warnings: [],
    cache: cache ?? null,
    progressive: progressive === true,
    pending: [],
    stats: { files: 0, hashed: 0, cached: 0 },
    onProgress: onProgress ?? null,
  };
  for (const kind of ['base', 'lora']) {
    for (const root of groups[kind]) await visitRoot(kind, root, context);
  }
  const models = finalizeModels(context.records, context.warnings);
  throwIfAborted(signal);
  return { models, warnings: context.warnings, pending: context.pending, stats: context.stats };
}

/**
 * 后台哈希：把渐进扫描留下的临时条目换成真实 SHA-256 指纹。
 * 只读取待处理文件，进度通过 onProgress 实时上报。
 */
export async function hashPendingModels(pending, { signal, cache, onProgress } = {}) {
  if (!Array.isArray(pending)) throw new TypeError('pending 必须是数组');
  const records = new Map();
  const warnings = [];
  const byPath = new Map();
  for (let index = 0; index < pending.length; index += 1) {
    throwIfAborted(signal);
    const item = pending[index];
    if (!isRecord(item) || typeof item.path !== 'string' || typeof item.name !== 'string') continue;
    let inspected;
    try {
      inspected = await inspectModelFile(item.path, signal);
    } catch (error) {
      throwIfAborted(signal);
      if (error instanceof FileProblem) {
        // 保留系统错误码：只有 ENOENT 代表文件真的不存在，其余多为占用/权限问题。
        warnings.push(warning(error.code, item.path, error.message, error.osCode ? { osCode: error.osCode } : undefined));
        continue;
      }
      throw error;
    }
    if (typeof item.fingerprint === 'string') {
      cache?.set(item.path, { fingerprint: item.fingerprint, result: inspected });
    }
    let record = records.get(inspected.sha256);
    if (!record) {
      record = {
        sha256: inspected.sha256,
        family: inspected.family,
        triggerWords: inspected.triggerWords,
        source: inspected.source,
        kinds: new Map(),
      };
      records.set(inspected.sha256, record);
      for (const diagnostic of inspected.diagnostics) {
        warnings.push(warning(diagnostic.code, item.path, diagnostic.message));
      }
    }
    if (!record.kinds.has(item.kind)) record.kinds.set(item.kind, []);
    record.kinds.get(item.kind).push({ name: item.name, path: item.path });
    byPath.set(item.path, inspected.sha256);
    onProgress?.({ phase: 'hashing', done: index + 1, total: pending.length });
  }
  return { models: finalizeModels(records, warnings), warnings, byPath };
}
