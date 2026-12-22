import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { bindSelection, BindingError, inspectBindings } from './p2-binding.mjs';
import { openCatalog } from './p2-catalog.mjs';
import { rankModels } from './p2-rank.mjs';
import { scanModels } from './p2-scan.mjs';

const CATALOG_FILE = 'models.sqlite';
const KINDS = ['base', 'lora'];
const scanQueues = new Map();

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

function exposesAbsolutePath(value) {
  return /(?<![a-z0-9])[a-z]:[\\/]/i.test(value)
    || /\\\\/.test(value)
    || /file:\/{1,3}/i.test(value)
    || /[a-z][a-z0-9+.-]*:\/\//i.test(value)
    || /(?:^|[^a-z0-9])\/[^\s/]/.test(value)
    || /(?:^|[^a-z0-9])\\[^\s\\]/.test(value);
}

function publicStrings(values) {
  return Array.isArray(values)
    ? values.filter((value) => typeof value === 'string' && !value.includes('\0') && !exposesAbsolutePath(value))
    : [];
}

function isPublicRelativeName(value) {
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

function configuredRoots(roots) {
  if (!roots) throw new ServiceFailure('roots_not_configured', '未配置模型根目录，禁止扫描本机');
  for (const kind of KINDS) {
    if (roots[kind].length === 0) throw new ServiceFailure('roots_not_configured', `未配置 ${kind} 根目录，禁止用空根扫描覆盖档案`);
  }
  return { base: [...roots.base], lora: [...roots.lora] };
}

function discoveredUnder(root, kind, scanned) {
  return scanned.models.some((model) => model.kind === kind && Array.isArray(model.paths)
    && model.paths.some((file) => typeof file === 'string' && isWithin(root, file)));
}

function isWithin(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function verifyCoverage(scanned, configured) {
  if (!isRecord(scanned) || !Array.isArray(scanned.models) || !Array.isArray(scanned.warnings)) {
    throw new ServiceFailure('incomplete_scan', '扫描器返回结构不完整，保留现有模型档案');
  }
  if (scanned.warnings.length > 0) {
    const codes = [...new Set(scanned.warnings.map((item) => (isRecord(item) ? item.code : item?.code)).filter((code) => typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code)))];
    throw new ServiceFailure('incomplete_scan', '扫描包含损坏、未读或不确定条目，整次结果作废，保留现有模型档案', { warningCodes: codes });
  }
  if (scanned.models.length === 0) throw new ServiceFailure('incomplete_scan', '扫描未发现任何有效模型，保留现有模型档案');
  for (const kind of KINDS) {
    const covered = configured[kind].every((root) => discoveredUnder(root, kind, scanned));
    if (!covered) throw new ServiceFailure('incomplete_scan', `扫描没有覆盖全部 ${kind} 根目录，保留现有模型档案`);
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

  async function runScan() {
    ensureOpen();
    const activeRoots = configuredRoots(configured);
    let scanned;
    try {
      scanned = await scanModels(activeRoots);
    } catch (error) {
      throw new ServiceFailure('scan_failed', `模型扫描失败：${errorLabel(error)}`);
    }
    ensureOpen();
    verifyCoverage(scanned, activeRoots);
    verifyPreviousScope(scanned, activeRoots, catalog.list());
    try {
      catalog.sync(scanned.models);
    } catch (error) {
      throw new ServiceFailure('scan_rejected', `候选档案未通过校验，现有事务已回滚：${errorLabel(error)}`);
    }
    return { models: list(), warnings: [] };
  }

  function scan() {
    if (!open) return Promise.reject(new ServiceFailure('service_closed', '模型服务已关闭'));
    if (!configured || KINDS.some((kind) => configured[kind].length === 0)) {
      return Promise.reject(new ServiceFailure('roots_not_configured', '未配置完整的 base 与 lora 模型根目录，禁止扫描本机'));
    }
    const previous = scanQueues.get(queueKey) ?? Promise.resolve();
    const task = previous.then(runScan, runScan);
    const settled = task.catch(() => {});
    scanQueues.set(queueKey, settled);
    settled.finally(() => {
      if (scanQueues.get(queueKey) === settled) scanQueues.delete(queueKey);
    });
    return task;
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

  function close() {
    if (!open) return;
    open = false;
    catalog.close();
  }

  return { list, scan, choose, close };
}
