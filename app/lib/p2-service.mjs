import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bindSelection, BindingError, inspectBindings } from './p2-binding.mjs';
import { openCatalog } from './p2-catalog.mjs';
import { rankModels } from './p2-rank.mjs';
import { hashPendingModels, scanModels } from './p2-scan.mjs';

const CATALOG_FILE = 'models.sqlite';
const SCAN_CACHE_FILE = 'scan-cache.json';
const SCAN_CACHE_LIMIT = 20000;
const KINDS = ['base', 'lora'];
const scanQueues = new Map();
const scanStates = new Map();
// 扫描代次：每次 scan() 递增；旧代次不得再写任何进度或档案。
const scanGenerations = new Map();
// 正在后台补哈希的任务：新扫描 / close() 会取消它。
const hashControllers = new Map();
// 正在列目录的任务：同样可被新扫描 / close() 取消，避免重复 IO。
const scanControllers = new Map();

class ServiceFailure extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ModelServiceError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 绝对路径契约：只把**真正绝对**的形态判为绝对。
//   C:\x  C:/x        盘符根本地路径（前缀锚定）
//   \x  /x            根目录相对路径（前缀锚定）
//   \\server\share    UNC
//   file:…            file: URI
//   scheme://…        URL 形态
// 多段相对路径中的分隔符（`SDXL/m.safetensors`、`FLUX/dev.safetensors`、
// `底模/m.safetensors`）只是普通的目录层级，不得当成根。
const ABSOLUTE_PATH_FORMS = Object.freeze([
  /^[A-Za-z]:[\\/]/, // 盘符绝对路径
  /^[\\/]/, // 根目录绝对路径（含 UNC 起始 `\\`）
  /^file:/i, // file: URI
  /^[a-z][a-z0-9+.-]*:\/\//i, // scheme://host
  /(?:^|[\s"'(=,;|\\/])[A-Za-z]:[\\/]/, // 以空白/引号/分隔符为边界的盘符路径
]);

function exposesAbsolutePath(value) {
  return typeof value === 'string' && ABSOLUTE_PATH_FORMS.some((pattern) => pattern.test(value));
}

function publicStrings(values) {
  return Array.isArray(values)
    ? values.filter((value) => typeof value === 'string' && !value.includes('\0') && !exposesAbsolutePath(value))
    : [];
}

export function isPublicRelativeName(value) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) return false;
  if (exposesAbsolutePath(value) || /^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  const parts = value.replaceAll('\\', '/').split('/');
  return parts.every((part) => part && part !== '.' && part !== '..');
}

function errorLabel(error) {
  const name = isRecord(error) ? error.name : undefined;
  return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : 'Error';
}

function publicModel(model) {
  if (!isRecord(model) || !isPublicRelativeName(model.name)) return null;
  return {
    id: model.id,
    sha256: model.sha256,
    kind: model.kind,
    name: model.name,
    family: model.family,
    available: model.available,
    tags: publicStrings(model.tags),
    triggerWords: publicStrings(model.triggerWords),
    source: model.source,
    // 渐进扫描期间先入库、后台补哈希的条目：界面据此显示"扫描中"。
    ...(model.provisional === true ? { provisional: true } : {}),
  };
}

function normalizedName(value) {
  // Match the same separator-only identity used by the binder. Guessing a
  // match from case folding or Unicode equivalence could leave a protected
  // slot in place while adding a second copy of the same LoRA.
  return value.replaceAll('\\', '/');
}

function checkPathFree(value, ancestors = new Set()) {
  if (typeof value === 'string') {
    if (/^[a-z][a-z\d+.-]+:/i.test(value) || value.startsWith('/') || value.startsWith('\\\\') || /^[a-z]:[\\/]/i.test(value)) return false;
    return !/(?:^|[\\/])\.\.[\\/]/.test(value);
  }
  if (!value || typeof value !== 'object' || ancestors.has(value)) return true;
  const next = new Set(ancestors);
  next.add(value);
  return Object.values(value).every((item) => checkPathFree(item, next));
}

function safeGraph(graph) {
  const report = inspectBindings(graph);
  if (!report.ok) {
    const blocker = report.blockers[0];
    throw new ServiceFailure(blocker.code, `当前工作流不能安全绑定：${blocker.message}`, { blockers: report.blockers });
  }
  return report;
}

function snapshotRoots(roots) {
  if (roots === undefined || roots === null) return null;
  if (!isRecord(roots) || Object.keys(roots).some((key) => !KINDS.includes(key))) {
    throw new ServiceFailure('invalid_roots', 'roots 只接受 {base:[目录],lora:[目录]}');
  }
  const configured = {};
  for (const kind of KINDS) {
    const dirs = Object.hasOwn(roots, kind) ? roots[kind] : [];
    const invalid = !Array.isArray(dirs) || (() => {
      for (let index = 0; index < dirs.length; index += 1) {
        const item = dirs[index];
        if (typeof item !== 'string' || !item.trim() || item.includes('\0')) return true;
      }
      return false;
    })();
    if (invalid) {
      throw new ServiceFailure('invalid_roots', `roots.${kind} 必须是有效目录字符串数组`);
    }
    configured[kind] = [...dirs];
  }
  return configured;
}

function warningCodesOf(warnings) {
  return [...new Set((Array.isArray(warnings) ? warnings : [])
    .map((item) => (isRecord(item) ? item.code : ''))
    .filter((code) => typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code)))];
}

// 哈希阶段"文件仍在，只是这次没读到/读坏了"的错误码：它们都不代表文件消失。
// 只有 ENOENT（文件真的没了）才允许把旧档案标成 missing。
const HASH_FILE_ACCESS_CODE = /^(?:file_unreadable|file_changed|not_regular_file|invalid_safetensors_[a-z_]+|safetensors_bounds)$/;

function hashFailureKeepsFile(warning) {
  if (!isRecord(warning)) return false;
  const code = typeof warning.code === 'string' ? warning.code : '';
  const osCode = typeof warning.osCode === 'string' ? warning.osCode : '';
  // ENOENT 是唯一"文件确实不在了"的判定依据。
  if (code === 'ENOENT' || osCode === 'ENOENT') return false;
  if (HASH_FILE_ACCESS_CODE.test(code)) return true;
  // 未识别的码只要带着非 ENOENT 的系统错误码（EBUSY/EPERM/EACCES…），
  // 同样说明文件还在，不能当作消失。
  return Boolean(osCode);
}

/**
 * 收尾同步是否可以使用全量 markMissing 语义。
 *
 * 只有在"本次真正枚举完整"时才允许把不在 merged 里的旧档案标成 missing：
 *  1. 列目录阶段零告警——容忍过 `entry_unreadable` / `root_*` 时，未被枚举到
 *     的模型只是暂时看不到（ACL 拒读的子目录、根目录瞬时不可访问），并没有
 *     消失；把它标 missing 会写出一条假历史并让模型不可用。
 *  2. 哈希阶段除 ENOENT 外没有任何失败——EBUSY/EPERM/文件头损坏时文件仍在。
 * 两个条件都成立时，缺席的旧档案才是真的被删了（或真的被移出了根目录）。
 */
function canMarkMissing({ listingWarnings, hashingWarnings } = {}) {
  if (!Array.isArray(listingWarnings) || listingWarnings.length > 0) return false;
  return !(Array.isArray(hashingWarnings) ? hashingWarnings : []).some(hashFailureKeepsFile);
}

function provisionalPublic(model) {
  const item = publicModel(model);
  // 临时身份（真实 SHA-256 还没算完）不能当作可用模型：绑定与规划都不得选中它，
  // 但仍以 available:false 留在列表里供界面显示"扫描中"。
  return item ? { ...item, available: false, provisional: true } : null;
}

function sameFilePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function configuredRoots(roots) {
  if (!roots) throw new ServiceFailure('roots_not_configured', '未配置模型根目录，禁止扫描本机');
  // 允许只配置 base 或只配置 lora：未配置的那一类本次不产出模型即可，
  // 不再要求两类同时非空。
  if (KINDS.every((kind) => roots[kind].length === 0)) {
    throw new ServiceFailure('roots_not_configured', '未配置任何 base 或 lora 模型根目录，禁止用空根扫描覆盖档案');
  }
  return { base: [...roots.base], lora: [...roots.lora] };
}

function discoveredUnder(root, kind, scanned) {
  return scanned.models.some((model) => model.kind === kind && Array.isArray(model.paths)
    && model.paths.some((file) => typeof file === 'string' && isWithin(root, file)));
}

function canonicalRoot(dir) {
  const resolved = path.resolve(dir);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isWithin(root, candidate) {
  const target = path.resolve(candidate);
  const check = (base) => {
    const relative = path.relative(base, target);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  };
  const lexical = path.resolve(root);
  if (check(lexical)) return true;
  const real = canonicalRoot(lexical);
  return real !== lexical && check(real);
}

function verifyCoverage(scanned, configured, { tolerateWarnings = false, requireCoverage = true } = {}) {
  if (!isRecord(scanned) || !Array.isArray(scanned.models) || !Array.isArray(scanned.warnings)) {
    throw new ServiceFailure('incomplete_scan', '扫描器返回结构不完整，保留现有模型档案');
  }
  if (scanned.warnings.length > 0 && !tolerateWarnings) {
    const codes = warningCodesOf(scanned.warnings);
    throw new ServiceFailure('incomplete_scan', '扫描包含损坏、未读或不确定条目，整次结果作废，保留现有模型档案', { warningCodes: codes });
  }
  if (scanned.models.length === 0) throw new ServiceFailure('incomplete_scan', '扫描未发现任何有效模型，保留现有模型档案');
  // 只核对本次真正配置了根目录的类型；未配置的一类不产出模型。
  if (requireCoverage) {
    for (const kind of KINDS) {
      const covered = configured[kind].every((root) => discoveredUnder(root, kind, scanned));
      if (!covered) throw new ServiceFailure('incomplete_scan', `扫描没有覆盖全部 ${kind} 根目录，保留现有模型档案`);
    }
  }
  const identities = new Set();
  for (const model of scanned.models) {
    if (!isRecord(model) || typeof model.id !== 'string' || !/^[0-9a-f]{64}$/.test(model.id)
      || model.sha256 !== model.id || !KINDS.includes(model.kind) || !isPublicRelativeName(model.name)
      || typeof model.family !== 'string' || model.available !== true
      || !Array.isArray(model.paths) || model.paths.length === 0
      || model.paths.some((file) => typeof file !== 'string' || !path.isAbsolute(file)
        || !configured[model.kind].some((root) => isWithin(root, file)))
      || !Array.isArray(model.tags) || !Array.isArray(model.triggerWords)
      || !['metadata', 'manual', 'unknown'].includes(model.source)
      || model.tags.some((tag) => typeof tag !== 'string')
      || model.triggerWords.some((word) => typeof word !== 'string')) {
      throw new ServiceFailure('incomplete_scan', '扫描返回了不合契约的模型记录，保留现有模型档案');
    }
    const identity = `${model.kind}:${model.id}`;
    if (identities.has(identity)) throw new ServiceFailure('incomplete_scan', '扫描返回重复模型身份，保留现有模型档案');
    identities.add(identity);
  }
}

function verifyPreviousScope(scanned, configured, prior) {
  for (const model of prior) {
    if (!model.available || scanned.models.some((next) => next.kind === model.kind && next.id === model.id)) continue;
    // 该类型本次未配置根目录（单类型扫描）：它不参与本次盘点，不能据此判定根目录被替换。
    if (!configured[model.kind] || configured[model.kind].length === 0) continue;
    // A disappeared model whose earlier paths are still inside the configured
    // roots is an ordinary deletion, which B records as unavailable. If every
    // earlier alias lies outside the active scope, roots were dropped or
    // replaced; treat that as an incomplete inventory and preserve the library.
    const stillConfigured = model.paths.some((file) => configured[model.kind].some((root) => isWithin(root, file)));
    if (!stillConfigured) {
      throw new ServiceFailure('incomplete_scan', '本次配置不再覆盖先前已入库的有效模型根目录，保留现有模型档案');
    }
  }
}

// ---- 渐进式扫描：先入库 + 后台哈希 + 实时进度 ----
function scanStateFor(key) {
  if (!scanStates.has(key)) {
    scanStates.set(key, {
      running: false,
      phase: 'idle',
      files: 0,
      hashed: 0,
      cached: 0,
      total: 0,
      done: 0,
      models: 0,
      warningCodes: [],
      startedAt: null,
      updatedAt: null,
      finishedAt: null,
      error: '',
    });
  }
  return scanStates.get(key);
}

function publicScanState(state) {
  const total = Number(state.total) || 0;
  const done = Number(state.done) || 0;
  return {
    scanning: state.running === true,
    phase: typeof state.phase === 'string' ? state.phase : 'idle',
    files: Number(state.files) || 0,
    hashed: Number(state.hashed) || 0,
    cached: Number(state.cached) || 0,
    total,
    done,
    // 0-100 整数百分比；没有待哈希文件时直接 100。
    percent: total > 0 ? Math.min(100, Math.round((done / total) * 100)) : (state.phase === 'idle' ? 0 : 100),
    models: Number(state.models) || 0,
    warningCodes: Array.isArray(state.warningCodes) ? [...state.warningCodes] : [],
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    finishedAt: state.finishedAt,
    error: typeof state.error === 'string' ? state.error : '',
  };
}

function loadScanCache(directory) {
  const cache = new Map();
  try {
    const parsed = JSON.parse(readFileSync(path.join(directory, SCAN_CACHE_FILE), 'utf8'));
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.entries)) return cache;
    for (const [file, item] of Object.entries(parsed.entries)) {
      if (!isRecord(item) || typeof item.fingerprint !== 'string' || !isRecord(item.result)) continue;
      cache.set(file, { fingerprint: item.fingerprint, result: item.result });
      if (cache.size >= SCAN_CACHE_LIMIT) break;
    }
  } catch {}
  return cache;
}

function saveScanCache(directory, cache) {
  try {
    const entries = {};
    let count = 0;
    for (const [file, item] of cache) {
      if (count >= SCAN_CACHE_LIMIT) break;
      entries[file] = { fingerprint: item.fingerprint, result: item.result };
      count += 1;
    }
    writeFileSync(path.join(directory, SCAN_CACHE_FILE), JSON.stringify({ version: 1, entries }), 'utf8');
  } catch {}
}

// 同一份内容可能同时以临时身份与真实指纹出现：保留真实指纹并合并路径。
function mergeScannedModels(previous, hashed) {
  const byId = new Map();
  for (const model of Array.isArray(previous) ? previous : []) {
    if (!isRecord(model) || model.provisional === true) continue;
    byId.set(model.id, { ...model, paths: [...model.paths] });
  }
  for (const model of Array.isArray(hashed) ? hashed : []) {
    if (!isRecord(model)) continue;
    const existing = byId.get(model.id);
    if (existing) {
      existing.paths = [...new Set([...existing.paths, ...model.paths])];
      existing.available = true;
      if (existing.family === 'unknown' && model.family !== 'unknown') existing.family = model.family;
      continue;
    }
    byId.set(model.id, { ...model, paths: [...model.paths] });
  }
  return [...byId.values()];
}

function currentSelection(report, catalogModels) {
  const baseNode = report.nodes.find((node) => node.role === 'base');
  const bases = catalogModels.filter((model) => model.kind === 'base'
    && normalizedName(model.name) === normalizedName(String(baseNode?.name ?? '')));
  if (bases.length !== 1 || !bases[0].available || bases[0].family === 'unknown') {
    return { reason: '当前底模未唯一入档、不可用或架构未知，不能自动改图' };
  }
  const loras = catalogModels.filter((model) => model.kind === 'lora');
  const active = new Set();
  for (const node of report.nodes.filter((item) => item.role === 'lora')) {
    for (const slot of node.slots) {
      if (!slot.enabled) continue;
      const matches = loras.filter((model) => normalizedName(model.name) === normalizedName(String(slot.name)));
      if (matches.length !== 1 || !matches[0].available) {
        return { reason: '工作流含未唯一入档或不可用的启用 LoRA，未自动改图' };
      }
      active.add(matches[0].id);
    }
  }
  return { base: bases[0], loraIds: [...active] };
}

import {enrichAuthorModels} from './author-library.mjs'
import { classifyModels } from './family-catalog.mjs'
export function createModelService({ root, roots } = {}) {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0')) throw new TypeError('root 必须是模型服务数据目录');
  const configured = snapshotRoots(roots);
  const directory = path.resolve(root);
  const database = path.join(directory, CATALOG_FILE);
  try {
    mkdirSync(directory, { recursive: true });
  } catch (error) {
    throw new ServiceFailure('service_unavailable', `无法创建模型服务数据目录：${errorLabel(error)}`);
  }
  let catalog;
  try {
    catalog = openCatalog(database);
  } catch (error) {
    throw new ServiceFailure('catalog_unavailable', `无法打开模型档案库：${errorLabel(error)}`);
  }
  const queueKey = process.platform === 'win32' ? database.toLowerCase() : database;
  let open = true;

  function ensureOpen() {
    if (!open) throw new ServiceFailure('service_closed', '模型服务已关闭');
  }

  function list() {
    ensureOpen();
    // Only local, version-specific confirmations can supplement missing metadata.
    // Changing a file changes its SHA and cannot inherit the previous confirmation.
    let verified = {};
    try {
      verified = JSON.parse(readFileSync(path.join(directory, 'model-families.json'), 'utf8'));
      if (!isRecord(verified)) throw new Error();
    } catch (error) {
      if (error.code !== 'ENOENT') throw new ServiceFailure('invalid_families', '本机模型架构确认表不可读');
    }
    const rows = catalog.list().map(publicModel).filter(Boolean).map(model => {
      const item = verified[model.sha256];
      if (model.family !== 'unknown' || !isRecord(item) || item.kind !== model.kind
          || typeof item.family !== 'string' || !/^[a-z][a-z0-9._-]{0,31}$/.test(item.family)
          || item.family === 'unknown' || typeof item.evidence !== 'string' || !item.evidence.trim()) return model;
      return { ...model, family: item.family, source: 'manual' };
    });
    // Only a matching family token from an exact hash-matched local card can
    // supplement the filename. No card content is passed to the model binder.
    let withHints = rows
    try { withHints = enrichAuthorModels(directory, rows) } catch {}
    return classifyModels(withHints).map(({authorCard, ...model}) => model)
  }

  // 渐进扫描的"已入库"结果：目录里已经看见、指纹还在后台计算的模型。
  // 它们只在本次进程内可见（不入 SQLite），避免临时身份污染模型档案。
  function provisionalModels() {
    const state = scanStateFor(queueKey);
    return Array.isArray(state.provisional) ? state.provisional : [];
  }

  function listWithProvisional() {
    const catalogModels = list();
    const provisional = provisionalModels();
    if (!provisional.length) return catalogModels;
    const seenIds = new Set(catalogModels.map(model => model.id));
    // 临时条目按 (kind, name) 也不能与真实档案并存：同名两条会让绑定报
    // ambiguous_model_name 或选中不可用条目。
    const seenNames = new Set(catalogModels.map(model => `${model.kind}:${normalizedName(model.name)}`));
    const merged = [...catalogModels];
    for (const model of provisional) {
      if (!isRecord(model) || typeof model.id !== 'string' || typeof model.name !== 'string' || !KINDS.includes(model.kind)) continue;
      const nameKey = `${model.kind}:${normalizedName(model.name)}`;
      if (seenIds.has(model.id) || seenNames.has(nameKey)) continue;
      seenIds.add(model.id);
      seenNames.add(nameKey);
      merged.push({ ...model, available: false, provisional: true });
    }
    return merged;
  }

  function bindForService(graph, selection) {
    try {
      const bound = bindSelection({ graph, models: list(), selection });
      if (!checkPathFree(bound.changes)) throw new ServiceFailure('absolute_path_exposed', '绑定变更包含绝对路径，已拒绝');
      return bound;
    } catch (error) {
      if (error instanceof BindingError) throw new ServiceFailure(error.code, error.message);
      throw error;
    }
  }

  function selectionShape(selection) {
    if (!isRecord(selection) || Object.keys(selection).some((key) => key !== 'baseId' && key !== 'loras')) return false;
    if (typeof selection.baseId !== 'string' || !selection.baseId || !Array.isArray(selection.loras)) return false;
    for (const item of selection.loras) {
      if (!isRecord(item) || Object.keys(item).some((key) => key !== 'id' && key !== 'strength')) return false;
      // Leave numeric range and finiteness to the binder so callers keep its
      // specific invalid_lora_strength code for NaN, infinity and bounds.
      if (typeof item.id !== 'string' || !item.id || typeof item.strength !== 'number') return false;
    }
    return true;
  }

  function nextScanGeneration() {
    const next = (scanGenerations.get(queueKey) ?? 0) + 1;
    scanGenerations.set(queueKey, next);
    return next;
  }

  function isCurrentScan(generation) {
    return (scanGenerations.get(queueKey) ?? 0) === generation;
  }

  function cancelBackgroundHashing() {
    const controller = hashControllers.get(queueKey);
    if (!controller) return;
    hashControllers.delete(queueKey);
    try {
      controller.abort(new Error('新的模型扫描已开始'));
    } catch {}
  }

  function cancelBackgroundListing() {
    const controller = scanControllers.get(queueKey);
    if (!controller) return;
    scanControllers.delete(queueKey);
    try {
      controller.abort(new Error('新的模型扫描已开始'));
    } catch {}
  }

  function resetScanState(state) {
    state.running = true;
    state.phase = 'listing';
    state.files = 0;
    state.hashed = 0;
    state.cached = 0;
    state.total = 0;
    state.done = 0;
    state.models = 0;
    state.warningCodes = [];
    state.startedAt = new Date().toISOString();
    state.updatedAt = state.startedAt;
    state.finishedAt = null;
    state.error = '';
    state.provisional = [];
  }

  function failScanState(state, message) {
    state.running = false;
    state.phase = 'error';
    state.error = message;
    state.provisional = [];
    const finished = new Date().toISOString();
    state.finishedAt = finished;
    state.updatedAt = finished;
  }

  // 返回 {stale:true} 表示本次已被更新的扫描取代：不写任何状态或档案。
  async function runScan(generation) {
    const state = scanStateFor(queueKey);
    if (!isCurrentScan(generation)) return { stale: true };
    let activeRoots;
    let cache;
    let scanned;
    const listingController = new AbortController();
    scanControllers.set(queueKey, listingController);
    try {
      ensureOpen();
      activeRoots = configuredRoots(configured);
      cache = loadScanCache(directory);
      resetScanState(state);
      // 渐进模式：不读文件内容，先按目录与指纹入库，立即可用；
      // 后台再算真实 SHA-256，前端通过 scanState() 看实时进度。
      scanned = await scanModels(activeRoots, {
        cache,
        signal: listingController.signal,
        progressive: true,
        onProgress: progress => {
          if (!isCurrentScan(generation)) return;
          state.phase = progress.phase || state.phase;
          state.files = Number(progress.files) || state.files;
          state.hashed = Number(progress.hashed) || state.hashed;
          state.cached = Number(progress.cached) || state.cached;
          state.updatedAt = new Date().toISOString();
        },
      });
    } catch (error) {
      if (!isCurrentScan(generation)) return { stale: true };
      if (error instanceof ServiceFailure) {
        failScanState(state, error.message);
        throw error;
      }
      failScanState(state, '模型扫描失败');
      throw new ServiceFailure('scan_failed', `模型扫描失败：${errorLabel(error)}`);
    } finally {
      if (scanControllers.get(queueKey) === listingController) scanControllers.delete(queueKey);
    }
    if (!isCurrentScan(generation)) return { stale: true };
    let prior;
    let pending;
    try {
      ensureOpen();
      // 渐进扫描期间可读性告警只记录不整单作废（文件仍在，稍后可重试）。
      verifyCoverage(scanned, activeRoots, { tolerateWarnings: true });
      prior = catalog.list();
      verifyPreviousScope(scanned, activeRoots, prior);
      const finalModels = scanned.models.filter(model => model.provisional !== true);
      const provisional = scanned.models.filter(model => model.provisional === true);
      pending = Array.isArray(scanned.pending) ? scanned.pending : [];
      // 只有本次目录结果完整（没有待哈希文件、也没有告警）时才能用全量语义
      // 标记 missing；列目录阶段列表可能只是缓存命中的一部分，绝不能据此
      // 把其余已入库模型标成 missing。
      const listingComplete = pending.length === 0 && scanned.warnings.length === 0;
      // 只把指纹已确定的模型写进档案库；临时条目留在内存里显示，
      // 后台算完哈希后再一次性替换，避免档案库留下半成品身份。
      catalog.sync(finalModels, { markMissing: listingComplete });
      state.models = scanned.models.length;
      state.provisional = provisional.map(provisionalPublic).filter(Boolean);
      state.warningCodes = warningCodesOf(scanned.warnings);
      state.total = new Set(pending.map(item => item.path)).size;
      state.done = 0;
      state.phase = state.total ? 'hashing' : 'done';
      state.updatedAt = new Date().toISOString();
      saveScanCache(directory, cache);
      if (!state.total) {
        state.running = false;
        state.finishedAt = state.updatedAt;
      }
      return {
        result: { models: listWithProvisional(), warnings: [], scan: publicScanState(state) },
        pending: state.total ? { activeRoots, scanned, cache, prior, state } : null,
      };
    } catch (error) {
      failScanState(state, '扫描未完成，现有模型档案已保留');
      if (error instanceof ServiceFailure) throw error;
      throw new ServiceFailure('scan_rejected', `候选档案未通过校验，现有事务已回滚：${errorLabel(error)}`);
    }
  }

  async function completeHashing(job, generation) {
    const { activeRoots, scanned, cache, prior, state } = job;
    if (!isCurrentScan(generation) || !open) return;
    const controller = new AbortController();
    hashControllers.set(queueKey, controller);
    let result;
    try {
      result = await hashPendingModels(scanned.pending, {
        cache,
        signal: controller.signal,
        onProgress: progress => {
          if (!isCurrentScan(generation)) return;
          state.phase = 'hashing';
          state.done = Number(progress.done) || state.done;
          state.total = Number(progress.total) || state.total;
          state.updatedAt = new Date().toISOString();
        },
      });
    } catch {
      if (isCurrentScan(generation) && open && !controller.signal.aborted) {
        state.phase = 'error';
        state.error = '后台哈希未完成，模型仍需重新扫描';
      }
      return;
    } finally {
      if (hashControllers.get(queueKey) === controller) hashControllers.delete(queueKey);
      if (isCurrentScan(generation) && open) {
        state.running = false;
        state.updatedAt = new Date().toISOString();
        state.finishedAt = state.updatedAt;
      }
    }
    // 新一轮扫描已开始（或服务已关闭）：旧代次不得再改写任何状态或档案。
    if (!isCurrentScan(generation) || !open) return;
    const warnings = Array.isArray(result.warnings) ? result.warnings : [];
    const hashedPaths = new Set(result.byPath instanceof Map ? result.byPath.keys() : []);
    const failedPending = [...new Map(scanned.pending
      .filter(item => isRecord(item) && typeof item.path === 'string' && !hashedPaths.has(item.path))
      .map(item => [item.path, item])).values()];
    const preservedIds = new Set();
    const failedProvisionalIds = new Set();
    for (const item of failedPending) {
      const problem = warnings.find(entry => isRecord(entry) && entry.path === item.path);
      // 只有 ENOENT 才代表文件真的没了；占用/权限/读取失败时文件仍在，
      // 必须保留上一次成功的档案行，不能把它标成 missing。
      if (problem && (problem.osCode === 'ENOENT' || problem.code === 'ENOENT')) continue;
      if (typeof item.provisionalId === 'string') failedProvisionalIds.add(item.provisionalId);
      for (const model of prior) {
        if (model.available && Array.isArray(model.paths)
          && model.paths.some(file => sameFilePath(file, item.path))) preservedIds.add(model.id);
      }
    }
    const merged = mergeScannedModels([
      ...scanned.models,
      ...prior.filter(model => preservedIds.has(model.id)),
    ], result.models);
    const mergedNames = new Set(merged.map(model => `${model.kind}:${normalizedName(model.name)}`));
    try {
      // 哈希阶段只核对记录契约与路径归属；根目录覆盖已在列目录阶段校验，
      // 否则某个文件在后台期间被删除会被误判成整次扫描不完整。
      // 若全部待哈希文件在后台期间消失（ENOENT），merged 为空，此时不应
      // 用"未发现模型"阻断收尾，而是让全量 sync 把它们如实标成 missing。
      if (merged.length > 0) {
        verifyCoverage({ models: merged, warnings: [] }, activeRoots, { tolerateWarnings: true, requireCoverage: false });
      }
      // 收尾同步的 markMissing 语义：只有本次真正看全了目录，且哈希阶段除
      // ENOENT 之外没有任何读取失败，才允许把不在 merged 里的旧档案标成
      // missing。列目录容忍过 entry_unreadable/root_* 时，未枚举到的模型只是
      // "暂时看不到"，绝不能写 missing 历史。
      const markMissing = canMarkMissing({ listingWarnings: scanned.warnings, hashingWarnings: warnings });
      catalog.sync(merged, { markMissing });
    } catch {
      state.phase = 'error';
      state.error = '后台哈希结果未通过校验，现有模型档案已保留';
      return;
    }
    state.provisional = scanned.models
      .filter(model => model.provisional === true && failedProvisionalIds.has(model.id)
        && !mergedNames.has(`${model.kind}:${normalizedName(model.name)}`))
      .map(provisionalPublic)
      .filter(Boolean);
    state.models = merged.length;
    state.phase = 'done';
    state.total = hashedPaths.size + failedPending.length;
    state.done = hashedPaths.size;
    state.hashed = hashedPaths.size;
    state.warningCodes = [...new Set([...(state.warningCodes ?? []), ...warningCodesOf(warnings)])];
    state.updatedAt = new Date().toISOString();
    state.finishedAt = state.updatedAt;
    saveScanCache(directory, cache);
  }

  function scan() {
    if (!open) return Promise.reject(new ServiceFailure('service_closed', '模型服务已关闭'));
    if (!configured || KINDS.every((kind) => configured[kind].length === 0)) {
      return Promise.reject(new ServiceFailure('roots_not_configured', '未配置 base 或 lora 模型根目录，禁止扫描本机'));
    }
    // 新扫描独占队列：先递增代次并取消仍在跑的后台哈希，旧任务随即停止且
    // 再也写不了状态。列目录与补哈希都排在同一条串行队列上。
    const generation = nextScanGeneration();
    cancelBackgroundHashing();
    cancelBackgroundListing();
    const previous = scanQueues.get(queueKey) ?? Promise.resolve();
    let settle;
    const listing = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    const runQueued = async () => {
      let outcome;
      try {
        outcome = await runScan(generation);
      } catch (error) {
        settle.reject(error);
        return;
      }
      if (!outcome || outcome.stale) {
        // 已被更新的扫描取代：不写状态，只把当前快照交给旧的调用方。
        let snapshot;
        try {
          snapshot = { models: listWithProvisional(), warnings: [], scan: publicScanState(scanStateFor(queueKey)) };
        } catch (error) {
          settle.reject(error);
          return;
        }
        settle.resolve(snapshot);
        return;
      }
      // 列目录结果先返回，后台哈希继续占用队列，下一次扫描会排在其后。
      settle.resolve(outcome.result);
      if (outcome.pending) await completeHashing(outcome.pending, generation);
    };
    const task = previous.then(runQueued, runQueued);
    const settled = task.catch(() => {});
    scanQueues.set(queueKey, settled);
    settled.finally(() => {
      if (scanQueues.get(queueKey) === settled) scanQueues.delete(queueKey);
    });
    return listing;
  }

  function choose(input) {
    ensureOpen();
    if (!isRecord(input) || !isRecord(input.graph)) throw new ServiceFailure('invalid_arguments', 'choose 需要 {graph,prompt,selection,evidence}');
    if (input.prompt !== undefined && typeof input.prompt !== 'string') throw new ServiceFailure('invalid_arguments', 'prompt 必须是字符串');
    if (input.evidence !== undefined && !Array.isArray(input.evidence)) throw new ServiceFailure('invalid_arguments', 'evidence 必须是数组');
    const report = safeGraph(input.graph);
    if (input.selection !== undefined && input.selection !== null) {
      if (!selectionShape(input.selection)) {
        throw new ServiceFailure('invalid_selection', 'selection 必须是 {baseId,loras:[{id,strength}]}');
      }
      const bound = bindForService(input.graph, input.selection);
      const selection = { baseId: input.selection.baseId, loras: input.selection.loras.map((item) => ({ id: item.id, strength: item.strength })) };
      return { graph: bound.graph, selection, changes: bound.changes, reasons: ['采用调用方显式锁定选择，并已通过兼容、权重与槽位核验'] };
    }

    const models = list();
    const current = currentSelection(report, models);
    if (!current.base) {
      return { graph: structuredClone(input.graph), selection: null, changes: [], reasons: [current.reason] };
    }
    const ranked = rankModels({
      models, prompt: input.prompt ?? '', family: current.base.family,
      lockedBaseId: current.base.id, lockedLoraIds: current.loraIds, evidence: input.evidence ?? [],
    });
    if (!ranked.candidates.some((candidate) => candidate.baseId === current.base.id)) {
      return {
        graph: structuredClone(input.graph), selection: null, changes: [],
        reasons: ['当前图没有可核验的完整候选，未自动改图'],
      };
    }
    const attempts = ranked.candidates.filter((candidate) => candidate.baseId === current.base.id && candidate.loras.length > 0);
    if (attempts.length === 0) {
      return {
        graph: structuredClone(input.graph), selection: null, changes: [],
        reasons: ['没有可用的已实测正例 LoRA，未自动启用或改写权重，也未静默关闭现有 LoRA'],
      };
    }
    const refused = [];
    for (const candidate of attempts) {
      const selection = { baseId: candidate.baseId, loras: candidate.loras.map((item) => ({ id: item.id, strength: item.strength })) };
      try {
        const bound = bindForService(input.graph, selection);
        return {
          graph: bound.graph, selection, changes: bound.changes,
          reasons: bound.changes.length === 0
            ? ['当前图已与最优安全实测候选一致，无需改图', ...candidate.reasons]
            : [...candidate.reasons, '已选择排序最优且可在当前工作流上安全绑定的已实测候选'],
        };
      } catch (error) {
        if (!(error instanceof ServiceFailure)) throw error;
        refused.push(error.code);
      }
    }
    return {
      graph: structuredClone(input.graph), selection: null, changes: [],
      reasons: ['排序候选全部无法安全绑定，未改动原图，需人工核验', ...refused],
    };
  }

  /**
   * 用户主动移除一个模型根目录后，把只属于它的模型标成不可用。
   *
   * verifyPreviousScope 会在"旧模型不在当前目录范围内"时中止扫描，用来防止目录
   * 意外丢失时清空档案；主动移除是明确意图，所以在移除那一刻就如实更新档案，
   * 保护本身保持不变。同一文件若还在其他已配置目录里则继续可用，名字改用那边的。
   */
  function releaseRoot({ kind, dir, remaining = [] } = {}) {
    ensureOpen();
    if (!KINDS.includes(kind) || typeof dir !== 'string' || !dir.trim() || !Array.isArray(remaining)) {
      throw new ServiceFailure('invalid_roots', '移除模型目录的参数无效');
    }
    const aliasesOf = (file) => remaining.filter((root) => isWithin(root, file)).map((root) => {
      const lexical = path.relative(path.resolve(root), path.resolve(file));
      const inside = lexical && !lexical.startsWith('..') && !path.isAbsolute(lexical);
      return normalizedName(inside ? lexical : path.relative(canonicalRoot(root), path.resolve(file)));
    });
    const affected = catalog.list()
      .filter((model) => model.kind === kind && model.available && model.paths.some((file) => isWithin(dir, file)))
      .map((model) => {
        const kept = model.paths.filter((file) => aliasesOf(file).length > 0);
        return {
          id: model.id, sha256: model.sha256, kind: model.kind, family: model.family,
          name: kept.flatMap(aliasesOf).sort()[0] ?? model.name,
          available: kept.length > 0, paths: kept.length ? kept : model.paths,
          tags: model.tags, triggerWords: model.triggerWords, source: model.source,
        };
      });
    if (affected.length) catalog.sync(affected, { markMissing: false });
    return { released: affected.filter((model) => !model.available).length };
  }

  function close() {
    if (!open) return;
    open = false;
    // 递增代次并取消后台哈希：旧任务随后的任何写入都会被忽略，重复 IO 立即停止。
    nextScanGeneration();
    cancelBackgroundHashing();
    cancelBackgroundListing();
    const state = scanStateFor(queueKey);
    state.running = false;
    state.provisional = [];
    if (state.phase === 'hashing' || state.phase === 'listing') state.phase = 'done';
    catalog.close();
  }

  return {
    // 对外列表包含"先入库"的临时条目，接口与前端因此能立刻看到新模型。
    list: listWithProvisional,
    scan,
    choose,
    releaseRoot,
    close,
    // 渐进扫描进度：前端 / MCP 轮询这个接口即可展示"已入库 / 待算指纹"。
    scanState: () => publicScanState(scanStateFor(queueKey)),
  };
}
