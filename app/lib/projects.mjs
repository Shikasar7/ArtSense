// Project-level experiment ledger, backbone versions, test data and lifecycle.
// Files live under docs/生图SOP/{projects,backbones,test-data}; all paths are
// derived from the workspace-scoped `paths` object (never global constants) so
// tests and temporary workspaces stay isolated.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  ensureDir, readJson, writeJsonAtomic, appendJsonl, sha256, sha256File, pad2,
  sanitizeSlug, sanitizeRecipeId, isWithin, assertWithin, listBatchManifests,
  writeTextAtomic, formatLocalStamp,
} from './util.mjs';
import { SUPPORTED_IMAGE_EXTS } from './formats.mjs';

export const PROJECT_SCHEMA = 'dsh_sop_project/v1';
export const EXPERIMENTS_SCHEMA = 'dsh_sop_experiments/v1';
export const BACKBONE_SCHEMA = 'dsh_sop_backbone/v1';
export const TESTDATA_SCHEMA = 'dsh_sop_testdata/v1';
export const PROJECT_MODES = ['delivery', 'data_test'];
export const CONCLUSION_TYPES = ['data_only', 'backbone_update_with_tests', 'backbone_update_no_tests', 'delivery_only'];
export const TEST_DATA_SOFT_LIMIT_BYTES = 500 * 1024 * 1024;
export const MAX_TESTCASE_IMAGES = 4;

const clone = (v) => JSON.parse(JSON.stringify(v));
const nowIso = () => new Date().toISOString();
const relPosix = (root, p) => path.relative(root, p).replace(/\\/g, '/');

export function ensureProjectDirs(paths) {
  for (const dir of [paths.projectsDir, paths.backbonesDir, paths.testDataDir]) ensureDir(dir);
}

function assertProjectId(raw) {
  const id = sanitizeSlug(String(raw ?? '').trim(), 'project');
  if (!id) throw new Error('项目 ID 不能为空');
  return id;
}

function projectDir(paths, id) { return path.join(paths.projectsDir, id); }
function projectFile(paths, id) { return path.join(projectDir(paths, id), 'project.json'); }
function experimentsFile(paths, id) { return path.join(projectDir(paths, id), 'experiments.json'); }
function summaryFile(paths, id) { return path.join(projectDir(paths, id), 'summary.json'); }
function evidenceDir(paths, id) { return path.join(projectDir(paths, id), 'evidence'); }

function normalizeMode(value, fallback = 'delivery') {
  const mode = String(value ?? fallback).trim();
  if (!PROJECT_MODES.includes(mode)) throw new Error('项目 mode 必须是 delivery 或 data_test');
  return mode;
}

function getConfig(paths) {
  let cfg = {};
  try { cfg = readJson(paths.configFile, {}) || {}; } catch {}
  const retain = Number(cfg.trial_retention_days ?? cfg.trial_quarantine?.retain_days);
  return {
    evidence_max: Number.isFinite(Number(cfg.evidence_max)) && Number(cfg.evidence_max) > 0 ? Math.trunc(Number(cfg.evidence_max)) : 20,
    evidence_max_side: Number.isFinite(Number(cfg.evidence_max_side)) && Number(cfg.evidence_max_side) >= 64 ? Math.trunc(Number(cfg.evidence_max_side)) : 1600,
    trial_retention_days: Number.isFinite(retain) && retain >= 0 ? retain : 7,
    test_data_soft_limit_bytes: Number.isFinite(Number(cfg.test_data_soft_limit_bytes)) && Number(cfg.test_data_soft_limit_bytes) > 0 ? Number(cfg.test_data_soft_limit_bytes) : TEST_DATA_SOFT_LIMIT_BYTES,
  };
}

// ── Backbones ───────────────────────────────────────────────────────────────

function familyDir(paths, family) { return path.join(paths.backbonesDir, family); }
function familyIndexFile(paths, family) { return path.join(familyDir(paths, family), 'index.json'); }
function versionFile(paths, family, version) { return path.join(familyDir(paths, family), String(version).split('@').pop() + '.json'); }

function normalizeFamily(raw) {
  const family = sanitizeSlug(String(raw ?? '').trim(), 'family');
  if (!family) throw new Error('骨干家族不能为空');
  return family;
}

function parseVersionId(value) {
  const s = String(value ?? '').trim();
  const at = s.lastIndexOf('@');
  if (at <= 0) return null;
  return { family: s.slice(0, at), version: s.slice(at + 1) };
}

export function getBackboneVersion(paths, versionId) {
  const parsed = parseVersionId(versionId);
  if (!parsed) throw new Error('骨干版本 ID 格式应为 <family>@v<number>: ' + String(versionId ?? ''));
  const file = versionFile(paths, normalizeFamily(parsed.family), parsed.version);
  if (!fs.existsSync(file)) throw new Error('骨干版本不存在: ' + versionId);
  return readJson(file);
}

function loadFamilyIndex(paths, family) {
  const file = familyIndexFile(paths, family);
  if (!fs.existsSync(file)) return null;
  return readJson(file);
}

function listFamilies(paths) {
  if (!fs.existsSync(paths.backbonesDir)) return [];
  return fs.readdirSync(paths.backbonesDir).sort().map((name) => {
    const file = path.join(paths.backbonesDir, name, 'index.json');
    if (!fs.existsSync(file)) return null;
    try { return readJson(file); } catch { return null; }
  }).filter(Boolean);
}

function inferTemplateResources(templatePath, vars) {
  const models = new Set(); const loras = new Set();
  try {
    const graph = readJson(templatePath, null);
    const seen = new Set();
    const walk = (value, keyName = '') => {
      if (typeof value === 'string') {
        if (!/\.(safetensors|ckpt|pt|pth|gguf)$/i.test(value)) return;
        const lowerKey = keyName.toLowerCase();
        const lowerName = path.basename(value).toLowerCase();
        if (lowerKey.includes('lora') || lowerName.includes('lora')) loras.add(path.basename(value));
        else models.add(path.basename(value));
        return;
      }
      if (!value || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      if (Array.isArray(value)) { value.forEach((v, i) => walk(v, String(i))); return; }
      for (const [k, v] of Object.entries(value)) walk(v, k);
    };
    walk(graph);
  } catch {}
  if (vars && typeof vars === 'object' && !Array.isArray(vars)) {
    for (const [k, v] of Object.entries(vars)) {
      if (typeof v !== 'string' || !/\.(safetensors|ckpt|pt|pth|gguf)$/i.test(v)) continue;
      const key = k.toLowerCase();
      if (key.includes('lora')) loras.add(path.basename(v));
      else if (/(model|checkpoint|unet|clip|vae|control|upscale)/.test(key)) models.add(path.basename(v));
    }
  }
  return { base_models: [...models].sort(), loras: [...loras].sort() };
}

function normalizeStringList(v) {
  if (!Array.isArray(v)) return [];
  return v.map((x) => typeof x === 'string' ? x.trim() : JSON.stringify(x)).filter(Boolean);
}

export function saveBackbone(paths, args = {}, options = {}) {
  ensureProjectDirs(paths);
  const family = normalizeFamily(args.family || args.id);
  const title = String(args.title || args.name || family);
  const templateId = String(args.template_id || '').trim();
  if (!templateId || path.basename(templateId) !== templateId) throw new Error('template_id 必填且只能是模板 ID');
  const workbenchDir = options.workbenchDir ? path.resolve(options.workbenchDir) : null;
  if (workbenchDir) {
    const file = path.join(workbenchDir, templateId + '.json');
    if (!fs.existsSync(file)) throw new Error('工作台模板不存在（骨干只引用既有模板，不复制模板）: ' + templateId);
    const meta = readJson(path.join(workbenchDir, templateId + '.meta.json'), {});
    if (meta && (meta.enabled === false || meta.disabled === true)) throw new Error('工作台模板已停用: ' + templateId);
  }
  const baselineVars = args.baseline_vars && typeof args.baseline_vars === 'object' && !Array.isArray(args.baseline_vars) ? clone(args.baseline_vars) : {};
  const variableSlots = Array.isArray(args.variable_slots) ? clone(args.variable_slots) : (args.variable_slots && typeof args.variable_slots === 'object' ? clone(args.variable_slots) : []);
  const index = loadFamilyIndex(paths, family);
  const prevVersion = index?.current_version_id ? getBackboneVersion(paths, index.current_version_id) : null;
  if (prevVersion && prevVersion.template_id !== templateId && !String(args.structure_change_reason || '').trim()) {
    throw new Error('只有当工作流结构变化时才切换模板：请先另存工作台模板，并提供 structure_change_reason（本工具不复制或改写模板）。');
  }
  const nextNumber = (index?.version_count || 0) + 1;
  const versionId = `${family}@v${nextNumber}`;
  const templatePath = workbenchDir ? path.join(workbenchDir, templateId + '.json') : null;
  const templateSha = templatePath && fs.existsSync(templatePath) ? sha256File(templatePath, 16) : null;
  const inferred = inferTemplateResources(templatePath, baselineVars);
  const baseModels = Array.isArray(args.base_models) ? normalizeStringList(args.base_models) : inferred.base_models;
  const loras = Array.isArray(args.loras) ? normalizeStringList(args.loras) : inferred.loras;
  const created = nowIso();
  const version = {
    schema: BACKBONE_SCHEMA, id: versionId, family, version: nextNumber, title,
    template_id: templateId, template_sha256: templateSha,
    schema_recipe_id: args.schema_recipe_id ? String(args.schema_recipe_id) : (args.recipe_id ? String(args.recipe_id) : null),
    baseline_vars: baselineVars, variable_slots: variableSlots,
    known_valid: normalizeStringList(args.known_valid), known_invalid: normalizeStringList(args.known_invalid),
    base_models: baseModels, loras,
    roles: normalizeStringList(args.roles),
    notes: String(args.notes || args.description || ''), source_project_id: args.source_project_id ? assertProjectId(args.source_project_id) : null,
    previous_version_id: prevVersion?.id || null,
    structure_change_reason: args.structure_change_reason ? String(args.structure_change_reason) : null,
    created_at: created,
  };
  const nextIndex = {
    schema: 'dsh_sop_backbone_family/v1', family, title,
    current_version_id: versionId, version_count: nextNumber,
    version_ids: [...(index?.version_ids || []), versionId],
    created_at: index?.created_at || created, updated_at: created,
  };
  if (args.dry_run === true) return { ok: true, dry_run: true, version, family: nextIndex, retest_marked: [] };
  ensureDir(familyDir(paths, family));
  if (fs.existsSync(versionFile(paths, family, versionId))) throw new Error('骨干版本已存在，版本不可改写: ' + versionId);
  writeJsonAtomic(versionFile(paths, family, versionId), version);
  writeJsonAtomic(familyIndexFile(paths, family), nextIndex);
  const retestMarked = markFamilyTestCasesRetest(paths, family, versionId);
  try { appendJsonl(paths.runsFile, { event: 'backbone_version_saved', at: created, family, version_id: versionId, template_id: templateId, source_project_id: version.source_project_id, retest_marked: retestMarked }); } catch {}
  return { ok: true, created: true, version, family: nextIndex, retest_marked: retestMarked };
}

export function listBackbones(paths) {
  const out = [];
  for (const idx of listFamilies(paths)) {
    const versions = idx.version_ids.map((id) => { try { return getBackboneVersion(paths, id); } catch { return null; } }).filter(Boolean);
    out.push({ ...idx, current: versions.find((v) => v.id === idx.current_version_id) || null, versions });
  }
  return out;
}

export function rollbackBackbone(paths, args = {}) {
  const family = normalizeFamily(args.family);
  const target = String(args.version_id || args.to || '').trim();
  if (!target) throw new Error('version_id 必填');
  const version = getBackboneVersion(paths, target);
  if (version.family !== family) throw new Error('版本不属于该骨干家族');
  const idx = loadFamilyIndex(paths, family);
  if (!idx) throw new Error('骨干家族不存在: ' + family);
  const before = idx.current_version_id;
  idx.current_version_id = target;
  idx.updated_at = nowIso();
  writeJsonAtomic(familyIndexFile(paths, family), idx);
  appendJsonl(paths.runsFile, { event: 'backbone_rollback', at: idx.updated_at, family, from: before, to: target });
  return { ok: true, family: idx, previous_current_version_id: before, current_version_id: target };
}

// ── Project CRUD ────────────────────────────────────────────────────────────

export function loadProject(paths, rawId) {
  if (!rawId) return null;
  const id = sanitizeSlug(String(rawId), 'project');
  const file = projectFile(paths, id);
  if (!fs.existsSync(file)) return null;
  return readJson(file);
}

export function listProjects(paths) {
  ensureProjectDirs(paths);
  return fs.readdirSync(paths.projectsDir).sort().map((name) => {
    const file = projectFile(paths, name);
    if (!fs.existsSync(file)) return null;
    try { return readJson(file); } catch { return null; }
  }).filter(Boolean);
}

// Historical batches recorded before the project ledger existed carry a project_slug
// but have no projects/<slug>/project.json, so listProjects() never shows them.
// Scan batch manifests and report every slug that lacks a project registration.
// Read-only: never touches manifests or files on disk.
export function listUnregisteredProjects(paths) {
  const registered = new Set();
  if (fs.existsSync(paths.projectsDir)) {
    for (const name of fs.readdirSync(paths.projectsDir)) {
      if (fs.existsSync(path.join(paths.projectsDir, name, 'project.json'))) registered.add(name);
    }
  }
  const groups = new Map();
  for (const { manifest } of listBatchManifests(paths.batchesDir)) {
    const rawSlug = typeof manifest.project_slug === 'string' ? manifest.project_slug.trim() : '';
    if (!rawSlug) continue;
    let slug;
    try { slug = sanitizeSlug(rawSlug, 'project'); } catch { continue; }
    if (!slug || registered.has(slug)) continue;
    let g = groups.get(slug);
    if (!g) { g = { slug, title: '', batches: [], manifests: [] }; groups.set(slug, g); }
    g.batches.push(manifest.batch_id);
    g.manifests.push(manifest);
    if (!g.title && manifest.project_title) g.title = String(manifest.project_title);
  }
  return [...groups.values()].map((g) => {
    const artifacts = g.manifests.reduce((n, m) => n + (Array.isArray(m.artifacts) ? m.artifacts.length : 0), 0);
    const created = g.manifests.map((m) => m.created_at).filter(Boolean).sort();
    const last = g.manifests.map((m) => m.closed_at || m.created_at).filter(Boolean).sort();
    return {
      slug: g.slug, title: g.title || g.slug,
      batches: g.manifests.length, open_batches: g.manifests.filter((m) => m.status !== 'closed').length,
      artifacts, first_batch_at: created[0] || null, last_batch_at: last[last.length - 1] || null,
      batch_ids: g.batches.slice().sort(),
    };
  }).sort((a, b) => (a.first_batch_at || '').localeCompare(b.first_batch_at || '') || a.slug.localeCompare(b.slug));
}

function resolveProjectBackbone(paths, project) {
  if (!project) return null;
  if (project.backbone_version_id) {
    try { return getBackboneVersion(paths, project.backbone_version_id); } catch { return null; }
  }
  if (project.backbone_family) {
    try {
      const idx = loadFamilyIndex(paths, normalizeFamily(project.backbone_family));
      if (idx?.current_version_id) return getBackboneVersion(paths, idx.current_version_id);
    } catch { return null; }
  }
  return null;
}

export function getProjectBackbone(paths, project) { return resolveProjectBackbone(paths, project); }

export function createProject(paths, args = {}) {
  ensureProjectDirs(paths);
  const id = assertProjectId(args.id || args.slug || args.project_slug || args.title);
  if (fs.existsSync(projectFile(paths, id))) throw new Error('项目已存在: ' + id);
  const mode = normalizeMode(args.mode, 'delivery');
  if (args.adopt_legacy === true && !listUnregisteredProjects(paths).some((g) => g.slug === id)) {
    throw new Error('没有待补登的历史批次: ' + id);
  }
  const rawTemplate = String(args.template_id ?? args.project_template_id ?? '').trim();
  if (rawTemplate && path.basename(rawTemplate) !== rawTemplate) throw new Error('template_id 只能是模板 ID');
  if (args.baseline_vars !== undefined && (!args.baseline_vars || typeof args.baseline_vars !== 'object' || Array.isArray(args.baseline_vars))) throw new Error('baseline_vars 必须是 JSON 对象');
  let family = null; let versionId = null;
  if (args.backbone_version_id) {
    const v = getBackboneVersion(paths, args.backbone_version_id);
    family = v.family; versionId = v.id;
  } else if (args.backbone_family) {
    family = normalizeFamily(args.backbone_family);
    const idx = loadFamilyIndex(paths, family);
    if (!idx) throw new Error('骨干家族不存在: ' + family);
    if (args.pin_latest_backbone === true || args.pin_backbone_to_current === true) versionId = idx.current_version_id;
  }
  const created = nowIso();
  const project = {
    schema: PROJECT_SCHEMA, id, title: String(args.title || id), goal: String(args.goal || ''),
    mode, status: 'open', backbone_family: family, backbone_version_id: versionId,
    template_id: rawTemplate || null,
    baseline_vars: args.baseline_vars && typeof args.baseline_vars === 'object' && !Array.isArray(args.baseline_vars) ? clone(args.baseline_vars) : {},
    evidence_max: null, test_data_soft_limit_mb: null,
    budget: args.budget && typeof args.budget === 'object' ? clone(args.budget) : {},
    created_at: created, updated_at: created, closed_at: null, summary: null,
  };
  if (args.evidence_max !== undefined) project.evidence_max = Math.max(1, Math.trunc(Number(args.evidence_max) || 20));
  if (args.adopt_legacy === true) {
    project.adopted_legacy = true;
    project.goal = '历史批次自动补登：仅登记项目边界，保留原有批次、候选与结论，可在项目页继续选定/收尾。';
  }
  writeJsonAtomic(projectFile(paths, id), project);
  appendJsonl(paths.runsFile, { event: project.adopted_legacy === true ? 'project_adopted_legacy' : 'project_created', at: created, project_id: id, mode, backbone_family: family, backbone_version_id: versionId });
  return { ok: true, project };
}

// Register every historical project_slug that lacks a project.json. Opt-in and idempotent:
// dry_run only lists what would be registered; real runs create metadata only, never move,
// delete or rewrite manifests/images. Titles/modes come from the existing manifests.
export function adoptLegacyProjects(paths, args = {}) {
  ensureProjectDirs(paths);
  const orphans = listUnregisteredProjects(paths);
  const only = Array.isArray(args.slugs) && args.slugs.length ? new Set(args.slugs.map((s) => sanitizeSlug(String(s), 'project'))) : null;
  const targets = only ? orphans.filter((g) => only.has(g.slug)) : orphans;
  const dryRun = args.dry_run === true;
  if (dryRun) return { ok: true, dry_run: true, adopted: [], projects: targets, candidates: targets.length };
  // Re-check right before writing to avoid registering a project created concurrently.
  const fresh = new Map(listUnregisteredProjects(paths).map((g) => [g.slug, g]));
  // listUnregisteredProjects() returns a UI-facing summary without the raw manifests, so collect
  // track_mode from the batch files directly to pick delivery vs data_test for each adopted slug.
  const trackModes = new Map();
  for (const { manifest } of listBatchManifests(paths.batchesDir)) {
    const rawSlug = typeof manifest.project_slug === 'string' ? manifest.project_slug.trim() : '';
    if (!rawSlug) continue;
    let slug; try { slug = sanitizeSlug(rawSlug, 'project'); } catch { continue; }
    const list = trackModes.get(slug) || [];
    list.push(manifest.track_mode);
    trackModes.set(slug, list);
  }
  const adopted = []; const skipped = [];
  for (const g of targets) {
    const cur = fresh.get(g.slug);
    if (!cur) { skipped.push({ slug: g.slug, reason: 'already_registered' }); continue; }
    const mode = (trackModes.get(cur.slug) || []).some((tm) => tm === 'data_test') ? 'data_test' : 'delivery';
    try {
      const res = createProject(paths, { id: cur.slug, title: cur.title, mode, adopt_legacy: true });
      adopted.push({ id: cur.slug, title: cur.title, mode, batches: cur.batches });
    } catch (error) {
      skipped.push({ slug: cur.slug, reason: String(error?.message || error) });
    }
  }
  return { ok: true, dry_run: false, adopted, skipped, projects: adopted, adopted_count: adopted.length, batches: adopted.reduce((n, a) => n + a.batches, 0) };
}

export function updateProject(paths, args = {}) {
  const id = assertProjectId(args.id || args.project_id || args.project_slug);
  const project = loadProject(paths, id);
  if (!project) throw new Error('项目不存在: ' + id);
  if (project.status === 'closed') {
    if (args.archive_pinned_trial === true) return { ok: true, project, archive: pruneExpiredProjectTrials(paths, { dry_run: args.dry_run === true }) };
    throw new Error('项目已收尾，不能修改元数据');
  }
  if (args.title !== undefined) project.title = String(args.title);
  if (args.goal !== undefined) project.goal = String(args.goal);
  if (args.mode !== undefined) project.mode = normalizeMode(args.mode);
  if (args.goal_covered !== undefined) project.goal_covered = args.goal_covered === true;
  if (args.template_id !== undefined || args.project_template_id !== undefined) {
    const rawTemplate = String(args.template_id ?? args.project_template_id ?? '').trim();
    if (rawTemplate && path.basename(rawTemplate) !== rawTemplate) throw new Error('template_id 只能是模板 ID');
    project.template_id = rawTemplate || null;
  }
  if (args.baseline_vars !== undefined) {
    if (!args.baseline_vars || typeof args.baseline_vars !== 'object' || Array.isArray(args.baseline_vars)) throw new Error('baseline_vars 必须是 JSON 对象');
    project.baseline_vars = clone(args.baseline_vars);
  }
  if (args.backbone_version_id !== undefined) {
    if (!args.backbone_version_id) { project.backbone_version_id = null; }
    else {
      const v = getBackboneVersion(paths, args.backbone_version_id);
      project.backbone_family = v.family; project.backbone_version_id = v.id;
    }
  } else if (args.backbone_family !== undefined) {
    if (!args.backbone_family) { project.backbone_family = null; project.backbone_version_id = null; }
    else {
      project.backbone_family = normalizeFamily(args.backbone_family);
      if (!loadFamilyIndex(paths, project.backbone_family)) throw new Error('骨干家族不存在: ' + project.backbone_family);
      if (args.pin_latest_backbone === true || args.pin_backbone_to_current === true) project.backbone_version_id = loadFamilyIndex(paths, project.backbone_family).current_version_id;
      else if (project.backbone_version_id && !String(project.backbone_version_id).startsWith(project.backbone_family + '@')) project.backbone_version_id = null;
    }
  } else if ((args.pin_latest_backbone === true || args.pin_backbone_to_current === true) && project.backbone_family) {
    const idx = loadFamilyIndex(paths, project.backbone_family);
    if (!idx) throw new Error('骨干家族不存在: ' + project.backbone_family);
    if (idx) project.backbone_version_id = idx.current_version_id;
  }
  if (args.evidence_max !== undefined) project.evidence_max = args.evidence_max === null ? null : Math.max(1, Math.trunc(Number(args.evidence_max) || 20));
  if (args.budget && typeof args.budget === 'object') project.budget = clone(args.budget);
  project.updated_at = nowIso();
  writeJsonAtomic(projectFile(paths, id), project);
  appendJsonl(paths.runsFile, { event: 'project_updated', at: project.updated_at, project_id: id, mode: project.mode, backbone_version_id: project.backbone_version_id });
  if (args.archive_pinned_trial === true) {
    const archive = pruneExpiredProjectTrials(paths, { dry_run: args.dry_run === true });
    return { ok: true, project, archive };
  }
  return { ok: true, project };
}

export function ensureProjectForRecord(paths, args = {}) {
  const id = assertProjectId(args.project_slug || args.id || 'default');
  let project = loadProject(paths, id);
  if (project) return { project, created: false };
  const fallback = createProject(paths, {
    id, title: args.project_title || id, goal: '', mode: args.project_mode || 'delivery',
    backbone_family: args.backbone_family || null, backbone_version_id: args.backbone_version_id || null,
  });
  project = fallback.project;
  project.auto_created = true; project.updated_at = nowIso();
  writeJsonAtomic(projectFile(paths, id), project);
  return { project, created: true };
}

export function effectiveTrackMode(manifest, project) {
  if (manifest && (manifest.track_mode === 'delivery' || manifest.track_mode === 'data_test')) return manifest.track_mode;
  return project?.mode === 'data_test' ? 'data_test' : 'delivery';
}

// ── Experiments ─────────────────────────────────────────────────────────────

function emptyExperiments(projectId) {
  return { schema: EXPERIMENTS_SCHEMA, project_id: projectId, updated_at: nowIso(), records: [] };
}

export function loadExperiments(paths, projectId) {
  const file = experimentsFile(paths, projectId);
  if (!fs.existsSync(file)) return emptyExperiments(projectId);
  const data = readJson(file, null);
  if (!data || !Array.isArray(data.records)) return emptyExperiments(projectId);
  return data;
}

function saveExperiments(paths, projectId, data) {
  data.updated_at = nowIso();
  ensureDir(projectDir(paths, projectId));
  writeJsonAtomic(experimentsFile(paths, projectId), data);
}

function normalizePrompt(value) { return String(value ?? '').replace(/\s+/g, ' ').trim(); }

function normalizeNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Number(n.toFixed(6)) : String(value);
}

function canonicalObject(obj) {
  const out = {};
  for (const key of Object.keys(obj || {}).sort()) {
    const v = obj[key];
    if (v === undefined) continue;
    if (Array.isArray(v)) out[key] = v.map((x) => (x && typeof x === 'object' ? canonicalObject(x) : typeof x === 'number' ? normalizeNumber(x) : x));
    else if (v && typeof v === 'object') out[key] = canonicalObject(v);
    else if (typeof v === 'number') out[key] = normalizeNumber(v);
    else out[key] = v;
  }
  return out;
}

function normalizeLorasFromArgs(args, recipeMeta, vars) {
  const out = [];
  if (Array.isArray(args.loras)) {
    for (const item of args.loras) {
      if (typeof item === 'string') { if (item.trim()) out.push({ name: path.basename(item.trim()), strength_model: null, strength_clip: null }); continue; }
      if (!item || typeof item !== 'object') continue;
      if (item.enabled === false || item.switch === false) continue;
      const name = String(item.name || item.lora_name || item.lora || '').trim();
      if (!name) continue;
      out.push({ name: path.basename(name), strength_model: normalizeNumber(item.strength_model ?? item.strength ?? item.weight ?? null), strength_clip: normalizeNumber(item.strength_clip ?? item.clip_strength ?? null) });
    }
  } else {
    const models = Array.isArray(recipeMeta?.models?.loras) ? recipeMeta.models.loras : [];
    for (const l of models) {
      if (l && l.enabled !== false && typeof l.name === 'string' && l.name.trim()) out.push({ name: path.basename(l.name.trim()), strength_model: normalizeNumber(l.strength_model ?? null), strength_clip: normalizeNumber(l.strength_clip ?? null) });
    }
    if (out.length === 0 && vars && typeof vars === 'object') {
      const grouped = new Map();
      for (const [key, value] of Object.entries(vars)) {
        const m = /^lora[_]?(\d+)[_](name|switch|strength|weight|model_strength|clip_strength)$/i.exec(key);
        if (!m) continue;
        const slot = m[1]; const field = m[2].toLowerCase();
        if (!grouped.has(slot)) grouped.set(slot, {});
        grouped.get(slot)[field] = value;
      }
      for (const g of grouped.values()) {
        if (!g.name || g.switch === false) continue;
        out.push({ name: path.basename(String(g.name)), strength_model: normalizeNumber(g.strength ?? g.weight ?? g.model_strength ?? null), strength_clip: normalizeNumber(g.clip_strength ?? null) });
      }
    }
  }
  const uniq = new Map();
  for (const l of out) {
    const key = `${l.name.toLowerCase()}|${l.strength_model}|${l.strength_clip}`;
    if (!uniq.has(key)) uniq.set(key, l);
  }
  return [...uniq.values()].sort((a, b) => a.name.localeCompare(b.name) || String(a.strength_model).localeCompare(String(b.strength_model)));
}

const PARAM_EXCLUDE = /^(prompt|negative|negative_prompt|seed|noise_seed)$/i;
const PARAM_EXCLUDE_PART = /(seed|prompt|negative|lora|image|mask|filename|path|input|attachment|reference|ref_)/i;

function deriveKeyParams(args, vars, generation) {
  if (args.key_params && typeof args.key_params === 'object' && !Array.isArray(args.key_params)) return canonicalObject(args.key_params);
  const out = {};
  const genKeys = ['steps', 'cfg', 'sampler_name', 'scheduler', 'shift', 'denoise', 'width', 'height', 'duration_ms'];
  if (generation && typeof generation === 'object') for (const k of genKeys) if (generation[k] !== null && generation[k] !== undefined) out[k] = generation[k];
  if (vars && typeof vars === 'object') {
    for (const [k, v] of Object.entries(vars)) {
      if (out[k] !== undefined || PARAM_EXCLUDE.test(k) || PARAM_EXCLUDE_PART.test(k)) continue;
      if (v === null || v === undefined || typeof v === 'object') continue;
      if (typeof v === 'string' && v.length > 300) continue;
      out[k] = v;
    }
  }
  return canonicalObject(out);
}

function experimentSpec(args, recipeMeta, vars, project, backboneVersion) {
  const promptSkeleton = normalizePrompt(args.prompt_skeleton ?? recipeMeta?.generation?.prompt ?? vars?.prompt ?? '');
  const negativeSkeleton = normalizePrompt(args.negative_skeleton ?? vars?.negative ?? vars?.negative_prompt ?? '');
  const loras = normalizeLorasFromArgs(args, recipeMeta, vars);
  const keyParams = deriveKeyParams(args, vars, recipeMeta?.generation);
  const backboneVersionId = backboneVersion?.id || project?.backbone_version_id || 'unassigned';
  const backboneFamily = backboneVersion?.family || project?.backbone_family || null;
  const canonical = { backbone_version_id: backboneVersionId, prompt_skeleton: promptSkeleton, negative_skeleton: negativeSkeleton, loras, key_params: keyParams };
  const keyText = JSON.stringify(canonical);
  return {
    id: 'exp-' + sha256(keyText, 12), aggregation_key: sha256(keyText, 32), canonical,
    backbone_version_id: backboneVersionId, backbone_family: backboneFamily,
    template_id: backboneVersion?.template_id || args.template_id || recipeMeta?.workflow?.template_id || null,
    prompt_skeleton: promptSkeleton, negative_skeleton: negativeSkeleton, loras, key_params: keyParams,
  };
}

function decorateExperiment(exp, testSupport = 0) {
  const humanNotes = exp.human_notes || [];
  const effectStatus = humanNotes.length ? 'human_assessed' : (exp.ai_assessment ? 'ai_assessed' : 'unassessed');
  return {
    ...exp,
    effect_status: effectStatus,
    effect_label: effectStatus === 'human_assessed' ? '已有人工观察' : effectStatus === 'ai_assessed' ? '执行 AI 已观察（待人工复核优先）' : '效果未评估',
    sample_count: (exp.samples || []).length,
    distinct_seeds: new Set((exp.samples || []).map((s) => String(s.seed))).size,
    test_support_count: testSupport,
  };
}

function findExperimentFile(paths, experimentId, projectId = null) {
  if (projectId) {
    const id = assertProjectId(projectId);
    const data = loadExperiments(paths, id);
    const rec = data.records.find((r) => r.id === experimentId);
    if (rec) return { projectId: id, data, record: rec };
    return null;
  }
  for (const project of listProjects(paths)) {
    const data = loadExperiments(paths, project.id);
    const rec = data.records.find((r) => r.id === experimentId);
    if (rec) return { projectId: project.id, data, record: rec };
  }
  return null;
}

function addOrUpdateSample(paths, projectId, args, recipeMeta, vars, artifact, backboneVersion) {
  const data = loadExperiments(paths, projectId);
  const spec = experimentSpec(args, recipeMeta, vars, loadProject(paths, projectId), backboneVersion);
  let exp = data.records.find((r) => r.id === spec.id);
  const at = nowIso();
  let created = false;
  if (!exp) {
    created = true;
    exp = {
      id: spec.id, aggregation_key: spec.aggregation_key, project_id: projectId,
      backbone_version_id: spec.backbone_version_id, backbone_family: spec.backbone_family,
      template_id: spec.template_id, prompt_skeleton: spec.prompt_skeleton, negative_skeleton: spec.negative_skeleton,
      loras: spec.loras, key_params: spec.key_params, samples: [], human_notes: [], ai_assessment: null,
      created_at: at, updated_at: at,
    };
    data.records.push(exp);
  }
  const roles = new Set(Array.isArray(artifact.roles) ? artifact.roles : ['trial']);
  roles.add('trial');
  const sample = exp.samples.find((s) => s.image_id === artifact.image_id && s.batch_id === artifact.batch_id);
  const fields = {
    image_id: artifact.image_id, batch_id: artifact.batch_id, recipe_id: artifact.recipe_id || null,
    seed: artifact.seed ?? null, width: artifact.width ?? null, height: artifact.height ?? null,
    verdict: artifact.verdict || 'pending', final_state: artifact.final_state || 'none',
    roles: [...roles], run_notes: artifact.notes || '', updated_at: at,
  };
  if (sample) Object.assign(sample, fields);
  else exp.samples.push({ ...fields, added_at: at });
  exp.updated_at = at;
  saveExperiments(paths, projectId, data);
  return { experiment_id: exp.id, experiment_created: created };
}

export function addExperimentSampleForArtifact(paths, projectId, args, recipeMeta, vars, artifact) {
  const project = loadProject(paths, projectId);
  if (!project) return null;
  let backboneVersion = resolveProjectBackbone(paths, project);
  if (args.backbone_version_id) {
    try { backboneVersion = getBackboneVersion(paths, args.backbone_version_id); } catch (e) { throw new Error('backbone_version_id 无效: ' + e.message); }
  }
  return addOrUpdateSample(paths, projectId, args, recipeMeta, vars, artifact, backboneVersion);
}

export function syncExperimentSample(paths, projectId, batchId, imageId, patch = {}) {
  if (!projectId) return null;
  const project = loadProject(paths, projectId);
  if (!project) return null;
  const data = loadExperiments(paths, projectId);
  let changed = false; let expId = null;
  for (const exp of data.records) {
    const sample = (exp.samples || []).find((s) => s.batch_id === batchId && s.image_id === imageId);
    if (!sample) continue;
    Object.assign(sample, patch, { updated_at: nowIso() });
    exp.updated_at = nowIso(); changed = true; expId = exp.id;
    break;
  }
  if (changed) saveExperiments(paths, projectId, data);
  return expId;
}

export function assessExperiment(paths, args = {}) {
  const experimentId = String(args.experiment_id || args.id || '').trim();
  if (!experimentId) throw new Error('experiment_id 必填');
  const found = findExperimentFile(paths, experimentId, args.project_id || null);
  if (!found) throw new Error('试验记录不存在: ' + experimentId);
  const exp = found.record;
  const observedRaw = args.observed_image_ids ?? args.evidence_image_ids ?? args.image_ids;
  const observed = Array.isArray(observedRaw) ? [...new Set(observedRaw.map(String))] : [];
  const summary = String(args.summary ?? args.observation ?? args.notes ?? '').trim();
  if (!summary) throw new Error('summary/observation 必填：写实际看过的效果观察，不猜效果');
  if (observed.length === 0) throw new Error('必须提供实际看过的 observed_image_ids（证据图 ID），未看过的图保持未评估');
  const known = new Set((exp.samples || []).map((s) => s.image_id));
  const invalid = observed.filter((id) => !known.has(id));
  if (invalid.length) throw new Error('observed_image_ids 不属于该试验记录: ' + invalid.join('、'));
  const source = args.source === 'human' ? 'human' : 'ai';
  const at = nowIso();
  if (source === 'human') {
    exp.human_notes = exp.human_notes || [];
    exp.human_notes.push({
      text: summary, source: 'human', observed_image_ids: observed,
      strengths: normalizeStringList(args.strengths), failures: normalizeStringList(args.failures), at,
    });
  } else {
    const prev = exp.ai_assessment;
    const history = [...(prev?.history || [])];
    if (prev) history.push({ summary: prev.summary || '', observed_image_ids: prev.observed_image_ids || [], strengths: prev.strengths || [], failures: prev.failures || [], confidence: prev.confidence ?? null, at: prev.updated_at || null });
    exp.ai_assessment = {
      summary, source: 'ai', observed_image_ids: observed,
      strengths: normalizeStringList(args.strengths), failures: normalizeStringList(args.failures),
      confidence: args.confidence === undefined ? null : normalizeNumber(args.confidence), updated_at: at, history,
    };
  }
  for (const sample of exp.samples || []) {
    if (observed.includes(sample.image_id)) {
      const roles = new Set([...(sample.roles || ['trial']), 'evidence']);
      sample.roles = [...roles]; sample.updated_at = at;
    }
  }
  exp.updated_at = at;
  saveExperiments(paths, found.projectId, found.data);
  appendJsonl(paths.runsFile, { event: 'experiment_assessed', at, project_id: found.projectId, experiment_id: exp.id, source, observed_image_ids: observed });
  return { ok: true, project_id: found.projectId, experiment: decorateExperiment(exp) };
}

// ── Test data ───────────────────────────────────────────────────────────────

function testFamilyDir(paths, family) { return path.join(paths.testDataDir, family); }
function casesDir(paths, family) { return path.join(testFamilyDir(paths, family), 'cases'); }
function assetsDir(paths, family) { return path.join(testFamilyDir(paths, family), 'assets'); }

function summarizeDirBytes(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) total += summarizeDirBytes(p);
    else if (entry.isFile()) total += fs.statSync(p).size;
  }
  return total;
}

function listTestCasesForFamily(paths, family) {
  const dir = casesDir(paths, family);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort().map((name) => {
    try { return readJson(path.join(dir, name)); } catch { return null; }
  }).filter(Boolean);
}

export function markFamilyTestCasesRetest(paths, family, newVersionId) {
  const dir = casesDir(paths, family);
  if (!fs.existsSync(dir)) return [];
  const marked = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    const file = path.join(dir, name);
    let testCase; try { testCase = readJson(file); } catch { continue; }
    if (testCase.status === 'active' && testCase.backbone_version_id !== newVersionId) {
      testCase.status = 'retest_pending';
      testCase.updated_at = nowIso();
      testCase.history = [...(testCase.history || []), { event: 'retest_pending', at: testCase.updated_at, because: 'backbone upgraded to ' + newVersionId }];
      writeJsonAtomic(file, testCase);
      marked.push(testCase.id);
    }
  }
  return marked;
}

export function listTestData(paths) {
  const cfg = getConfig(paths);
  const families = fs.existsSync(paths.testDataDir) ? fs.readdirSync(paths.testDataDir).sort().filter((n) => fs.statSync(path.join(paths.testDataDir, n)).isDirectory()) : [];
  return families.map((family) => {
    const cases = listTestCasesForFamily(paths, family);
    const bytes = summarizeDirBytes(testFamilyDir(paths, family));
    const warnings = [];
    if (bytes >= cfg.test_data_soft_limit_bytes) warnings.push(`测试数据 ${family} 已达 ${(bytes / 1048576).toFixed(1)} MB（软阈值 ${(cfg.test_data_soft_limit_bytes / 1048576).toFixed(0)} MB），建议归档或手动清理；系统不会自动删除测试数据。`);
    return {
      family, bytes, case_count: cases.length, active_count: cases.filter((c) => c.status === 'active').length,
      retest_pending_count: cases.filter((c) => c.status === 'retest_pending').length,
      soft_limit_bytes: cfg.test_data_soft_limit_bytes, over_soft_limit: bytes >= cfg.test_data_soft_limit_bytes, warnings, cases,
    };
  });
}

export function listAllTestCases(paths) { return listTestData(paths).flatMap((f) => f.cases); }

export function validateTestCaseArgs(paths, args = {}, options = {}) {
  const versionId = options.backbone_version_id || args.backbone_version_id;
  if (!versionId) throw new Error('backbone_version_id 必填');
  const version = options.version || getBackboneVersion(paths, versionId);
  const promptSkeleton = normalizePrompt(args.prompt_skeleton ?? args.prompt ?? '');
  if (!promptSkeleton) throw new Error('测试用例 prompt_skeleton 必填');
  const expected = String(args.expected_observation ?? args.expected ?? '').trim();
  if (!expected) throw new Error('测试用例 expected_observation 必填（写明预期观察）');
  const keyParams = args.key_params && typeof args.key_params === 'object' && !Array.isArray(args.key_params) ? canonicalObject(args.key_params) : {};
  const inputs = [];
  for (const item of Array.isArray(args.inputs) ? args.inputs : []) {
    const raw = typeof item === 'string' ? item : item?.path;
    if (!raw) continue;
    const role = typeof item === 'object' && item.role ? String(item.role) : 'input';
    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(paths.workspaceRoot, raw);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) throw new Error('测试用例输入不存在: ' + raw);
    assertWithin(paths.workspaceRoot, resolved, '测试用例输入');
    inputs.push({ role, original_path: relPosix(paths.workspaceRoot, resolved), sha256: sha256File(resolved, 64), bytes: fs.statSync(resolved).size });
  }
  const rep = Array.isArray(args.representative_images) ? args.representative_images : [];
  if (rep.length > MAX_TESTCASE_IMAGES) throw new Error(`测试数据代表原图最多 ${MAX_TESTCASE_IMAGES} 张（少量代表，而非整批）`);
  const images = [];
  for (const item of rep) {
    const raw = typeof item === 'string' ? item : item?.path;
    if (!raw) continue;
    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(paths.workspaceRoot, raw);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) throw new Error('代表原图不存在: ' + raw);
    assertWithin(paths.workspaceRoot, resolved, '测试数据代表原图');
    const ext = path.extname(resolved).toLowerCase();
    if (!SUPPORTED_IMAGE_EXTS.includes(ext)) throw new Error('代表原图只支持 PNG/JPEG/WebP: ' + raw);
    const digest = sha256File(resolved, 64);
    images.push({ sourcePath: resolved, ext, digest, bytes: fs.statSync(resolved).size, name: path.basename(resolved) });
  }
  const existing = listTestCasesForFamily(paths, version.family);
  let max = 0;
  for (const c of existing) { const m = /-(\d+)$/.exec(c.id || ''); if (m) max = Math.max(max, Number(m[1])); }
  const id = args.id ? sanitizeSlug(args.id) : `TD-${version.family}-${pad2(max + 1)}`;
  return { version, id, promptSkeleton, expected, keyParams, inputs, images, existing };
}

export function addTestCase(paths, args = {}, options = {}) {
  ensureProjectDirs(paths);
  const v = validateTestCaseArgs(paths, args, options);
  const at = nowIso();
  const assetCopies = [];
  const images = [];
  for (const img of v.images) {
    const assetName = `${img.digest}${img.ext}`;
    const dest = path.join(assetsDir(paths, v.version.family), assetName);
    if (!fs.existsSync(dest)) assetCopies.push({ from: img.sourcePath, to: dest });
    images.push({
      asset: relPosix(paths.workspaceRoot, dest), sha256: img.digest, bytes: img.bytes,
      original_name: img.name, role: 'representative',
    });
  }
  const testCase = {
    schema: TESTDATA_SCHEMA, id: v.id, backbone_family: v.version.family, backbone_version_id: v.version.id,
    template_id: v.version.template_id, prompt_skeleton: v.promptSkeleton, key_params: v.keyParams,
    inputs: v.inputs, expected_observation: v.expected,
    representative_images: images, status: 'active',
    source_project_id: args.source_project_id ? assertProjectId(args.source_project_id) : (args.source_project ? assertProjectId(args.source_project) : null),
    source_experiment_id: args.source_experiment_id ? String(args.source_experiment_id) : null,
    notes: String(args.notes || ''), created_at: at, updated_at: at,
    history: [{ event: 'created', at }],
  };
  if (args.dry_run === true) return { ok: true, dry_run: true, test_case: testCase, asset_copies: assetCopies };
  const file = path.join(casesDir(paths, v.version.family), v.id + '.json');
  if (fs.existsSync(file)) throw new Error('测试用例已存在: ' + v.id);
  for (const c of assetCopies) { ensureDir(path.dirname(c.to)); fs.copyFileSync(c.from, c.to); }
  writeJsonAtomic(file, testCase);
  appendJsonl(paths.runsFile, { event: 'test_case_added', at, test_case_id: v.id, backbone_version_id: v.version.id, family: v.version.family, source_project_id: testCase.source_project_id });
  return { ok: true, created: true, test_case: testCase };
}

export function markTestCaseRetested(paths, args = {}) {
  const all = listTestData(paths);
  for (const family of all) {
    const tc = family.cases.find((c) => c.id === args.id || c.id === args.test_case_id);
    if (!tc) continue;
    const file = path.join(casesDir(paths, family.family), tc.id + '.json');
    const at = nowIso();
    tc.status = 'active';
    tc.updated_at = at;
    tc.history = [...(tc.history || []), { event: 'retested', at, observation: String(args.observation || ''), evidence: Array.isArray(args.evidence) ? args.evidence.map(String) : [] }];
    writeJsonAtomic(file, tc);
    appendJsonl(paths.runsFile, { event: 'test_case_retested', at, test_case_id: tc.id });
    return { ok: true, test_case: tc };
  }
  throw new Error('测试用例不存在: ' + String(args.id ?? args.test_case_id ?? ''));
}

// ── Project overview / closing helpers ─────────────────────────────────────

export function listProjectArtifacts(paths, project) {
  const manifests = listBatchManifests(paths.batchesDir);
  const batches = [];
  for (const { manifest } of manifests) {
    if ((manifest.project_slug || '') !== project.id) continue;
    const mode = effectiveTrackMode(manifest, project);
    batches.push({ manifest, mode });
  }
  return { manifests, batches };
}

export function projectArtifacts(paths, project) {
  const { batches } = listProjectArtifacts(paths, project);
  const out = [];
  for (const { manifest, mode } of batches) {
    for (const art of manifest.artifacts || []) {
      const active = !['quarantined', 'deleted'].includes(art.disposition);
      out.push({ ...art, batch_id: manifest.batch_id, batch_status: manifest.status, track_mode: mode, active });
    }
  }
  return out;
}

function finalStateOf(art) {
  return art.final_state || (art.verdict === 'adopted' ? 'final' : 'none');
}

export function projectTestCases(paths, project) {
  return listAllTestCases(paths).filter((c) => c.source_project_id === project.id);
}

export function projectOverview(paths, project, options = {}) {
  const { manifests, batches } = listProjectArtifacts(paths, project);
  const experimentData = loadExperiments(paths, project.id);
  const allTests = listAllTestCases(paths);
  const experiments = experimentData.records.map((exp) => {
    const testSupport = allTests.filter((t) => t.backbone_version_id === exp.backbone_version_id && (t.status === 'active' || t.status === 'retest_pending')).length;
    return decorateExperiment(exp, testSupport);
  });
  const artifacts = [];
  for (const { manifest, mode } of batches) {
    for (const art of manifest.artifacts || []) {
      const active = !['quarantined', 'deleted'].includes(art.disposition);
      const roles = new Set(Array.isArray(art.roles) ? art.roles : ['trial']);
      const finalState = finalStateOf(art);
      if (finalState === 'final') roles.add('final');
      if (finalState === 'candidate') roles.add('candidate');
      if (art.verdict === 'evidence') roles.add('evidence');
      artifacts.push({
        batch_id: manifest.batch_id, track_mode: mode, batch_status: manifest.status, image_id: art.image_id, index: art.index,
        recipe_id: art.recipe_id, seed: art.seed ?? null, width: art.width ?? null, height: art.height ?? null,
        verdict: art.verdict || 'pending', final_state: finalState, candidate_decision: art.candidate_decision || null,
        roles: [...roles], disposition: art.disposition || 'pending', active, exists: Boolean(art.path && fs.existsSync(art.path)),
        path: art.path || null, sidecar: art.sidecar || null, quarantine_path: art.quarantine_path || null,
        notes: art.notes || '', defects: art.defects || [], bytes: art.bytes ?? null, sha256: art.image_sha256 || null,
        updated_at: art.updated_at || null, batch_created_at: manifest.created_at || null,
      });
    }
  }
  const candidates = artifacts.filter((a) => a.active && a.final_state === 'candidate');
  const finals = artifacts.filter((a) => a.final_state === 'final');
  const evidenceDefaults = artifacts.filter((a) => a.active && (a.roles.includes('evidence') || a.verdict === 'evidence'));
  const openBatches = batches.filter((b) => b.manifest.status !== 'closed');
  const conclusionTypes = project.mode === 'data_test'
    ? ['data_only', 'backbone_update_with_tests', 'backbone_update_no_tests']
    : ['delivery_only', ...CONCLUSION_TYPES.filter((x) => x !== 'delivery_only')];
  const closeReasons = [];
  const budget = project.budget || {};
  if (project.goal_covered === true) closeReasons.push('项目目标已标记覆盖');
  if (budget.max_artifacts && artifacts.length >= Number(budget.max_artifacts)) closeReasons.push(`产物数 ${artifacts.length} 已达预算 ${budget.max_artifacts}`);
  if (budget.max_experiments && experiments.length >= Number(budget.max_experiments)) closeReasons.push(`试验组合 ${experiments.length} 已达预算 ${budget.max_experiments}`);
  if (experiments.length > 0 && experiments.every((e) => e.effect_status !== 'unassessed')) closeReasons.push('所有试验组合均已有观察，可评估收尾');
  const cfg = getConfig(paths);
  const family = project.backbone_family || null;
  return {
    id: project.id, title: project.title, goal: project.goal, mode: project.mode, status: project.status,
    backbone_family: family, backbone_version_id: project.backbone_version_id || null,
    backbone: resolveProjectBackbone(paths, project),
    created_at: project.created_at, updated_at: project.updated_at, closed_at: project.closed_at || null,
    summary: project.summary || null, goal_covered: project.goal_covered === true,
    adopted_legacy: project.adopted_legacy === true, auto_created: project.auto_created === true,
    counts: {
      batches: batches.length, open_batches: openBatches.length, artifacts: artifacts.length,
      samples: artifacts.filter((a) => a.active).length, experiments: experiments.length,
      candidates: candidates.length, finals: finals.length, evidence_candidates: evidenceDefaults.length,
    },
    open_batch_ids: openBatches.map((b) => b.manifest.batch_id),
    candidates, finals, evidence_defaults: evidenceDefaults.map((a) => a.image_id), artifacts, experiments,
    test_cases: projectTestCases(paths, project),
    experiment_file: 'docs/生图SOP/projects/' + project.id + '/experiments.json',
    summary_file: project.summary?.file || null, summary_html: project.summary?.html || null,
    evidence: project.summary?.evidence || [],
    close_plan: {
      requires_confirmation: true, conclusion_types: conclusionTypes,
      evidence_max: project.evidence_max || cfg.evidence_max, evidence_max_side: cfg.evidence_max_side,
      trial_retention_days: cfg.trial_retention_days,
      candidate_ids: candidates.map((c) => c.image_id),
      suggested_evidence_ids: evidenceDefaults.slice(0, project.evidence_max || cfg.evidence_max).map((a) => a.image_id),
      conclusion_options: conclusionTypes.map((t) => ({ value: t, label: t === 'data_only' ? '只沉淀数据' : t === 'backbone_update_with_tests' ? '新建/更新骨干并加测试数据' : t === 'backbone_update_no_tests' ? '新建/更新骨干，不加测试数据' : '交付收尾' })),
    },
    close_suggestion: { suggested: project.status === 'open' && closeReasons.length > 0, reasons: closeReasons, note: '仅提醒，不会自动收尾；必须由用户确认。' },
  };
}

export function defaultBackboneArgs(paths, project) {
  const version = resolveProjectBackbone(paths, project);
  if (!version) return null;
  return {
    family: version.family, title: version.title, template_id: version.template_id,
    schema_recipe_id: version.schema_recipe_id, baseline_vars: clone(version.baseline_vars || {}),
    variable_slots: clone(version.variable_slots || []), known_valid: clone(version.known_valid || []),
    known_invalid: clone(version.known_invalid || []), base_models: clone(version.base_models || []),
    loras: clone(version.loras || []), notes: version.notes || '', source_project_id: project.id,
    previous_version_id: version.id,
  };
}

// ── Project trial quarantine + evidence previews ────────────────────────────

function projectCloseQuarantineEntries(paths) {
  const out = [];
  for (const { manifest } of listBatchManifests(paths.batchesDir)) {
    for (const q of manifest.cleanup?.quarantined || []) {
      if (q?.source !== 'project_close') continue;
      out.push({ manifest, entry: q });
    }
  }
  return out;
}

export function trialQuarantineStats(paths) {
  const cfg = getConfig(paths);
  const now = Date.now();
  const items = [];
  for (const { manifest, entry } of projectCloseQuarantineEntries(paths)) {
    const listed = [];
    const imagePath = entry.to;
    const sidecarPath = entry.sidecar_to || (String(imagePath || '') + '.json');
    if (typeof imagePath === 'string' && fs.existsSync(imagePath)) listed.push({ path: imagePath, kind: 'image' });
    if (typeof sidecarPath === 'string' && fs.existsSync(sidecarPath)) listed.push({ path: sidecarPath, kind: 'sidecar' });
    const qAt = entry.quarantined_at ? new Date(entry.quarantined_at).getTime() : now;
    const retainUntil = entry.retain_until ? new Date(entry.retain_until).getTime() : (qAt + cfg.trial_retention_days * 86400000);
    const due = now >= retainUntil && listed.length > 0;
    if (listed.length) {
      items.push({
        project_id: entry.project_id || manifest.project_slug || null, batch_id: manifest.batch_id, image_id: entry.image_id || null,
        index: entry.index || null, files: listed.length, bytes: listed.reduce((s, f) => s + fs.statSync(f.path).size, 0),
        quarantined_at: entry.quarantined_at || null, retain_until: new Date(retainUntil).toISOString(),
        age_days: Number(Math.max(0, (now - qAt) / 86400000).toFixed(2)), due,
        paths: listed.map((f) => f.path), image_path: imagePath, sidecar_path: sidecarPath,
      });
    }
  }
  const dueItems = items.filter((i) => i.due);
  return {
    retain_days: cfg.trial_retention_days,
    batches: new Set(items.map((i) => i.batch_id)).size, files: items.reduce((s, i) => s + i.files, 0),
    bytes: items.reduce((s, i) => s + i.bytes, 0),
    pending_count: items.length, due_count: dueItems.length, due_bytes: dueItems.reduce((s, i) => s + i.bytes, 0),
    oldest_at: items.length ? items.slice().sort((a, b) => String(a.quarantined_at).localeCompare(String(b.quarantined_at)))[0].quarantined_at : null,
    items, last_maintenance_at: readJsonSafe(paths.configFile)?.last_maintenance_at || null,
  };
}

function readJsonSafe(file) { try { return readJson(file, {}) || {}; } catch { return {}; } }

function removeEmptyParents(dir, stopDir) {
  let cur = dir;
  while (cur !== stopDir && isWithin(stopDir, cur)) {
    try { if (fs.readdirSync(cur).length > 0) break; fs.rmdirSync(cur); cur = path.dirname(cur); } catch { break; }
  }
}

export function pruneExpiredProjectTrials(paths, options = {}) {
  const cfg = getConfig(paths);
  const dryRun = options.dry_run === true;
  const stats = trialQuarantineStats(paths);
  const due = stats.items.filter((i) => i.due);
  const at = nowIso();
  const deleted = [];
  if (!dryRun) {
    for (const item of due) {
      for (const filePath of item.paths) {
        try {
          assertWithin(paths.quarantineDir, filePath, '项目试验隔离文件');
          if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) continue;
          const bytes = fs.statSync(filePath).size;
          fs.unlinkSync(filePath);
          deleted.push({ path: filePath, bytes, project_id: item.project_id, batch_id: item.batch_id, kind: filePath.endsWith('.json') ? 'sidecar' : 'image' });
          removeEmptyParents(path.dirname(filePath), paths.quarantineDir);
        } catch {}
      }
    }
    const now = nowIso();
    for (const { manifest } of listBatchManifests(paths.batchesDir)) {
      let dirty = false;
      for (const q of manifest.cleanup?.quarantined || []) {
        if (q?.source !== 'project_close' || q.pruned_at) continue;
        const im = deleted.find((d) => d.path === q.to);
        const sc = deleted.find((d) => d.path === (q.sidecar_to || (String(q.to || '') + '.json')));
        if (im || sc) {
          q.pruned_at = now; q.pruned = true; dirty = true;
        }
      }
      if (dirty) writeJsonAtomic(path.join(paths.batchesDir, manifest.batch_id + '.json'), manifest);
    }
    if (deleted.length) appendJsonl(paths.runsFile, { event: 'trial_quarantine_pruned', at, retain_days: cfg.trial_retention_days, files: deleted.map((d) => d.path), bytes: deleted.reduce((s, d) => s + d.bytes, 0) });
  }
  return {
    ok: true, dry_run: dryRun, retain_days: cfg.trial_retention_days,
    candidates: due.map((i) => ({ batch_id: i.batch_id, image_id: i.image_id, files: i.files, bytes: i.bytes, retain_until: i.retain_until })),
    deleted, deleted_bytes: deleted.reduce((s, d) => s + d.bytes, 0),
  };
}

function makeEvidencePreview(paths, projectId, artifact, maxSide) {
  const dir = evidenceDir(paths, projectId);
  ensureDir(dir);
  const name = `${artifact.batch_id}__${artifact.image_id}`.replace(/[^a-zA-Z0-9._@-]+/g, '_');
  const outJpg = path.join(dir, name + '.jpg');
  const src = artifact.path;
  const srcBytes = fs.statSync(src).size;
  let width = artifact.width || null; let height = artifact.height || null;
  const ps = process.platform === 'win32' ? (process.env.ComSpec ? 'powershell.exe' : 'powershell.exe') : null;
  if (ps) {
    try {
      const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
      const script = [
        'Add-Type -AssemblyName System.Drawing',
        `$img=[System.Drawing.Image]::FromFile(${q(src)})`,
        'try {',
        `  $w=$img.Width; $h=$img.Height; $m=${maxSide}; if ($w -ge $h -and $w -gt $m) { $nw=$m; $nh=[int][math]::Round($h*$m/$w) } elseif ($h -gt $w -and $h -gt $m) { $nh=$m; $nw=[int][math]::Round($w*$m/$h) } else { $nw=$w; $nh=$h }`,
        '  $bmp=New-Object System.Drawing.Bitmap([int]$nw,[int]$nh)',
        '  try {',
        '    $g=[System.Drawing.Graphics]::FromImage($bmp); $g.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
        '    $g.PixelOffsetMode=[System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality; $g.DrawImage($img,0,0,[int]$nw,[int]$nh); $g.Dispose()',
        '    $codec=[System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" } | Select-Object -First 1',
        `    $ep=New-Object System.Drawing.Imaging.EncoderParameters(1); $ep.Param[0]=New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality,[long]82)`,
        `    $bmp.Save(${q(outJpg)},$codec,$ep); $ep.Dispose()`,
        '  } finally { $bmp.Dispose() }',
        '} finally { $img.Dispose() }',
      ].join('; ');
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { timeout: 20000, windowsHide: true });
      if (r.status === 0 && fs.existsSync(outJpg) && fs.statSync(outJpg).size > 0) {
        return { preview_name: name + '.jpg', preview_path: outJpg, mime: 'image/jpeg', bytes: fs.statSync(outJpg).size, source: 'jpeg_q82_resized', width, height, warning: null };
      }
    } catch {}
  }
  // Fallback: keep a local preview copy (still workspace-contained); never blocks closing.
  const ext = path.extname(src).toLowerCase();
  const outCopy = path.join(dir, name + ext);
  fs.copyFileSync(src, outCopy);
  return {
    preview_name: name + ext, preview_path: outCopy, mime: ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg',
    bytes: fs.statSync(outCopy).size, source: 'copied', width, height,
    warning: '图像预览压缩工具不可用，已保留未压缩预览副本。',
  };
}

function moveToQuarantine(src, dest) {
  ensureDir(path.dirname(dest));
  try { fs.renameSync(src, dest); }
  catch (error) {
    if (error?.code === 'EXDEV') { fs.copyFileSync(src, dest); fs.unlinkSync(src); }
    else throw error;
  }
  return dest;
}

export function projectEvidencePreview(paths, projectId, name) {
  const dir = projectDir(paths, projectId);
  if (!fs.existsSync(summaryFile(paths, projectId))) throw new Error('项目尚未收尾或没有证据预览');
  const summary = readJson(summaryFile(paths, projectId));
  const rec = (summary.evidence || []).find((e) => e.preview_name === name);
  if (!rec) throw new Error('证据预览未登记');
  const file = path.join(dir, 'evidence', path.basename(name));
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error('证据预览文件不存在');
  assertWithin(paths.workspaceRoot, file, '证据预览');
  return { path: file, mime: rec.mime || (name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg'), bytes: fs.statSync(file).size };
}

function summarizeExperiment(exp) {
  const d = decorateExperiment(exp);
  return {
    id: d.id, backbone_version_id: d.backbone_version_id, backbone_family: d.backbone_family,
    prompt_skeleton: d.prompt_skeleton, negative_skeleton: d.negative_skeleton, loras: d.loras, key_params: d.key_params,
    sample_count: d.sample_count, distinct_seeds: d.distinct_seeds, effect_status: d.effect_status,
    human_notes: d.human_notes || [], ai_assessment: d.ai_assessment || null,
    samples: d.samples || [], created_at: d.created_at, updated_at: d.updated_at,
  };
}

export function buildSummaryHtml(summary, project) {
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const cards = (summary.evidence || []).map((e) => `<figure style="margin:0;background:#1b2026;border:1px solid #303844;border-radius:10px;padding:8px"><img src="evidence/${esc(e.preview_name)}" alt="${esc(e.image_id)}" style="width:100%;height:220px;object-fit:contain;border-radius:6px;background:#111417"><figcaption style="font-size:12px;margin-top:6px">${esc(e.batch_id)} / #${esc(e.image_id)} · ${esc(e.recipe_id || '')}<br>证据预览（${Math.round((e.bytes || 0) / 1024)} KB）</figcaption></figure>`).join('');
  const finals = (summary.finals || []).map((f) => `<li><code>${esc(f.batch_id)} / ${esc(f.image_id)}</code> · 配方 ${esc(f.recipe_id || '—')} · seed ${esc(f.seed ?? '—')} · 角色 ${esc((f.roles || []).join(', '))} · 文件 <code>${esc(f.path || '')}</code></li>`).join('') || '<li>无</li>';
  const exps = (summary.experiments || []).map((e) => `<tr><td><code>${esc(e.id)}</code></td><td>${esc(e.backbone_version_id)}</td><td>${esc(e.prompt_skeleton).slice(0, 140)}</td><td>${esc((e.loras || []).map((l) => l.name + '@' + (l.strength_model ?? '—')).join('; '))}</td><td>${esc(e.effect_status)}</td><td>${e.sample_count}</td></tr>`).join('') || '<tr><td colspan="6">无试验记录</td></tr>';
  const tests = (summary.test_cases || []).map((t) => `<li><code>${esc(t.id)}</code> · ${esc(t.backbone_version_id)} · ${esc(t.status)} · ${esc(t.expected_observation)}</li>`).join('') || '<li>无</li>';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>项目收尾 · ${esc(project.title)}</title><style>body{font-family:system-ui,"Segoe UI",sans-serif;background:#111417;color:#e6edf3;margin:0}main{max-width:1100px;margin:auto;padding:20px}h1{font-size:22px}h2{font-size:16px;color:#9ecbff;margin-top:24px}table{width:100%;border-collapse:collapse;font-size:12.5px;background:#1b2026}td,th{padding:6px 8px;border-bottom:1px solid #303844;text-align:left;vertical-align:top}code{color:#ffa657}a{color:#79c0ff}.gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px}</style></head><body><main><h1>项目收尾 · ${esc(project.title)} <small>${esc(project.id)}</small></h1><p>${esc(summary.conclusion?.label || summary.conclusion?.type || '')} · ${esc(summary.closed_at)}</p><p>目标：${esc(project.goal || '（未填写）')}</p><p>试验组合 ${summary.counts.experiments} · 样本 ${summary.counts.samples} · 成品 ${summary.counts.finals} · 证据预览 ${summary.counts.evidence} · 原始试验移出 ${summary.counts.quarantined} 个文件（保留 ${summary.trial_retention_days} 天可恢复）</p><h2>采用成品</h2><ul>${finals}</ul><h2>证据预览（永久保留）</h2><div class="gallery">${cards || '<p>未选证据预览</p>'}</div><h2>试验账本摘要</h2><table><thead><tr><th>ID</th><th>骨干版本</th><th>提示词骨架</th><th>LoRA/权重</th><th>评估</th><th>样本</th></tr></thead><tbody>${exps}</tbody></table><h2>测试数据</h2><ul>${tests}</ul><h2>结构化台账</h2><p><a href="experiments.json">experiments.json</a> · <a href="summary.json">summary.json</a> · <a href="project.json">project.json</a></p></main></body></html>`;
}

function resourceNameSet(version) {
  const out = new Set();
  for (const name of [...(version?.base_models || []), ...(version?.loras || [])]) {
    const normalized = path.basename(String(name)).toLowerCase();
    if (normalized) out.add(normalized);
  }
  return out;
}

export function searchExperience(paths, args = {}) {
  const query = String(args.query || '').trim();
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  let target = null;
  let familyFilter = null;
  if (args.backbone_version_id) {
    target = getBackboneVersion(paths, args.backbone_version_id);
    familyFilter = target.family;
  }
  if (args.family) familyFilter = normalizeFamily(args.family);
  let filterResources = target ? resourceNameSet(target) : new Set();
  if (!target && familyFilter) {
    const idx = loadFamilyIndex(paths, familyFilter);
    if (!idx) throw new Error('骨干家族不存在: ' + familyFilter);
    try {
      const current = idx.current_version_id ? getBackboneVersion(paths, idx.current_version_id) : null;
      filterResources = resourceNameSet(current);
    } catch {}
  }
  const allProjects = listProjects(paths);
  const allTests = listAllTestCases(paths);
  const results = [];
  for (const project of allProjects) {
    if (args.project_id && project.id !== assertProjectId(args.project_id)) continue;
    const data = loadExperiments(paths, project.id);
    for (const exp of data.records) {
      let relation;
      if (target && exp.backbone_version_id === target.id) relation = 'same_backbone';
      else if (familyFilter && exp.backbone_family === familyFilter) relation = 'same_family_other_version';
      else {
        let overlap = [];
        if (filterResources.size > 0) {
          const expResources = new Set((exp.loras || []).map((l) => path.basename(String(l.name || '')).toLowerCase()));
          for (const v of Object.values(exp.key_params || {})) {
            if (typeof v === 'string' && /\.(safetensors|ckpt|pt|pth|gguf)$/i.test(v)) expResources.add(path.basename(v).toLowerCase());
          }
          overlap = [...expResources].filter((x) => x && filterResources.has(x));
        }
        if (overlap.length > 0) relation = 'related_backbone';
        else if (familyFilter) continue;
        else relation = 'all';
      }
      const decorated = decorateExperiment(exp, 0);
      const haystack = [
        exp.id, project.id, project.title, exp.prompt_skeleton, exp.negative_skeleton,
        ...(exp.loras || []).map((l) => `${l.name} ${l.strength_model ?? ''}`),
        ...(exp.human_notes || []).map((n) => n.text),
        exp.ai_assessment?.summary || '',
      ].join(' ').toLowerCase();
      if (tokens.length && !tokens.every((t) => haystack.includes(t))) continue;
      const tests = allTests.filter((t) => t.backbone_version_id === exp.backbone_version_id && ['active', 'retest_pending'].includes(t.status));
      let confidence;
      const warnings = [];
      if (tests.length > 0) confidence = 'testdata_supported';
      else if (relation === 'same_backbone' || relation === 'same_family_other_version') {
        confidence = 'observed_low_confidence';
        warnings.push('无测试数据支撑，仅根据试验观察推断；置信度低，建议在当前项目补测试数据。');
      } else {
        confidence = 'related_unverified';
        warnings.push('来自相关底模/LoRA 的其他骨干或仅按关键词命中，无测试数据支撑，尚未在当前骨干验证；仅作参考。');
      }
      if (relation === 'same_family_other_version') warnings.push('来自同家族其他骨干版本，参数骨架可参考，但不能当作当前骨干已实证。');
      if (relation === 'related_backbone') warnings.push('关联来自底模/LoRA 名称重叠，需重新调参验证。');
      const finals = (exp.samples || []).filter((s) => s.final_state === 'final').length;
      results.push({
        experiment_id: exp.id, project_id: project.id, project_title: project.title,
        backbone_version_id: exp.backbone_version_id, backbone_family: exp.backbone_family, template_id: exp.template_id,
        prompt_skeleton: exp.prompt_skeleton, negative_skeleton: exp.negative_skeleton, loras: exp.loras, key_params: exp.key_params,
        sample_count: decorated.sample_count, distinct_seeds: decorated.distinct_seeds, final_samples: finals,
        effect_status: decorated.effect_status, human_notes: exp.human_notes || [], ai_assessment: exp.ai_assessment || null,
        test_support: { count: tests.length, case_ids: tests.map((t) => t.id), retest_pending: tests.filter((t) => t.status === 'retest_pending').length },
        confidence, relation, warnings, created_at: exp.created_at, updated_at: exp.updated_at,
      });
    }
  }
  const relationRank = { same_backbone: 0, same_family_other_version: 1, related_backbone: 2, all: 3 };
  const evidenceRank = (r) => (r.test_support.count > 0 ? 0 : 1) * 10 + relationRank[r.relation];
  results.sort((a, b) => evidenceRank(a) - evidenceRank(b) || String(b.updated_at).localeCompare(String(a.updated_at)));
  const limit = Number.isFinite(Number(args.limit)) && Number(args.limit) > 0 ? Math.min(50, Math.trunc(Number(args.limit))) : 10;
  return {
    ok: true, query, filters: { backbone_version_id: target?.id || null, family: familyFilter },
    total: results.length, results: results.slice(0, limit),
  };
}

export function createProjectsApi(paths, hooks = {}) {
  const log = (event) => { try { appendJsonl(paths.runsFile, event); } catch {} };

  function findProjectArtifact(project, batchId, imageId) {
    return projectArtifacts(paths, project).find((a) => a.batch_id === batchId && a.image_id === imageId) || null;
  }

  function closeProject(args = {}, options = {}) {
    ensureProjectDirs(paths);
    const id = assertProjectId(args.project_id || args.id || args.project_slug);
    const project = loadProject(paths, id);
    if (!project) throw new Error('项目不存在: ' + id);
    if (project.status === 'closed') return { ok: true, already_closed: true, project, summary: readJsonSafe(summaryFile(paths, id)) };
    if (args.confirm !== true && args.confirmed !== true) throw new Error('项目收尾必须由用户确认：请先查看预览，再传 confirm:true');
    const cfg = getConfig(paths);
    const maxEvidence = project.evidence_max || cfg.evidence_max;
    const overview = projectOverview(paths, project);
    const mode = project.mode;
    let conclusionType = String(args.conclusion_type || (mode === 'data_test' ? '' : 'delivery_only')).trim();
    if (!CONCLUSION_TYPES.includes(conclusionType)) throw new Error('conclusion_type 必须是 data_only / backbone_update_with_tests / backbone_update_no_tests' + (mode === 'data_test' ? '' : ' / delivery_only'));
    if (mode === 'data_test' && conclusionType === 'delivery_only') throw new Error('数据测试型项目收尾需选择：只沉淀数据、新建/更新骨干并加测试数据、或新建/更新骨干不加测试数据');
    const allArtifacts = overview.artifacts;
    // Candidate decisions: require an explicit decision if any candidate exists.
    const candidateIds = overview.candidates.map((c) => c.image_id);
    const hasConfirmAll = args.confirm_candidates === true;
    const explicitApproved = Array.isArray(args.approved_candidate_ids);
    if (candidateIds.length > 0 && !hasConfirmAll && !explicitApproved) throw new Error('存在成品候选，需明确确认：传 approved_candidate_ids（可空数组表示全部不采用）或 confirm_candidates:true');
    const approvedSet = new Set(hasConfirmAll ? candidateIds : (explicitApproved ? args.approved_candidate_ids.map(String) : []));
    const unknownApproved = [...approvedSet].filter((x) => !candidateIds.includes(x));
    if (unknownApproved.length) throw new Error('approved_candidate_ids 不属于当前候选: ' + unknownApproved.join('、'));
    // Evidence selection.
    const activeById = new Map(allArtifacts.filter((a) => a.active).map((a) => [a.image_id, a]));
    let evidenceIds;
    if (Array.isArray(args.evidence_ids)) {
      evidenceIds = [...new Set(args.evidence_ids.map(String))];
    } else {
      evidenceIds = [...new Set(overview.evidence_defaults)];
    }
    const unknownEvidence = evidenceIds.filter((x) => !activeById.has(x));
    if (unknownEvidence.length) throw new Error('evidence_ids 包含不存在或已移出的产物: ' + unknownEvidence.join('、'));
    if (evidenceIds.length > maxEvidence) throw new Error(`证据预览最多 ${maxEvidence} 张（当前选择 ${evidenceIds.length} 张），请只选最支撑结论和边界的代表图`);
    // Backbone + test case pre-validation.
    let backboneDraft = null; let backboneResult = null; let newVersionId = null; let newVersionDraft = null;
    const updatesBackbone = conclusionType === 'backbone_update_with_tests' || conclusionType === 'backbone_update_no_tests';
    if (updatesBackbone) {
      backboneDraft = args.backbone && typeof args.backbone === 'object' ? clone(args.backbone) : defaultBackboneArgs(paths, project);
      if (!backboneDraft) throw new Error('项目尚未绑定骨干，无法更新：请提供 backbone 定义（family/template_id/baseline_vars 等）');
      backboneDraft.source_project_id = project.id;
      backboneDraft.family = backboneDraft.family || project.backbone_family;
      if (!backboneDraft.family) throw new Error('backbone.family 必填');
      if (!backboneDraft.template_id) throw new Error('backbone.template_id 必填');
      const dry = saveBackbone(paths, { ...backboneDraft, dry_run: true }, { workbenchDir: options.workbenchDir });
      newVersionId = dry.version.id;
      newVersionDraft = dry.version;
      backboneResult = { dry_version: dry.version };
    }
    let testCaseDrafts = [];
    if (conclusionType === 'backbone_update_with_tests') {
      let casesInput = Array.isArray(args.test_cases) ? clone(args.test_cases) : [];
      if (casesInput.length === 0) {
        const expected = String(args.expected_observation || '').trim();
        if (!expected) throw new Error('加测试数据需提供 test_cases 或 expected_observation（测试用例的预期观察）');
        const repIds = evidenceIds.length ? evidenceIds : [...new Set([...overview.finals.map((f) => f.image_id), ...overview.candidates.map((c) => c.image_id), ...allArtifacts.filter((a) => a.active).map((a) => a.image_id)])];
        const reps = repIds.map((rid) => activeById.get(rid)).filter((a) => a && a.exists).slice(0, MAX_TESTCASE_IMAGES);
        if (reps.length === 0) throw new Error('没有可用于测试用例的代表原图，请传 test_cases 并包含存在的代表性图片');
        const first = reps[0];
        const exp = overview.experiments.find((e) => (e.samples || []).some((s) => s.image_id === first.image_id && s.batch_id === first.batch_id)) || {};
        casesInput = [{
          prompt_skeleton: exp.prompt_skeleton || args.prompt_skeleton || first.notes || '（项目收尾生成用例）',
          key_params: exp.key_params || {},
          expected_observation: expected,
          representative_images: reps.map((r) => r.path),
          source_project_id: project.id, source_experiment_id: exp.id || null,
          notes: '项目收尾确认时生成的测试用例',
        }];
      }
      for (const tc of casesInput) {
        const draft = validateTestCaseArgs(paths, tc, { backbone_version_id: newVersionId, version: newVersionDraft });
        testCaseDrafts.push({ args: tc, preview: draft.test_case });
      }
    }
    // Auto-close open batches (data_test deferred keeps trial images until below).
    for (const batchId of overview.open_batch_ids) {
      if (typeof hooks.cleanupBatch !== 'function') throw new Error('内部错误：缺少清理回调');
      hooks.cleanupBatch({ batch_id: batchId, ...(mode === 'data_test' ? {} : {}) });
    }
    // Persist candidate decisions.
    const at = nowIso();
    const decisions = new Map();
    for (const c of overview.candidates) decisions.set(c.image_id, approvedSet.has(c.image_id) ? 'approved' : 'rejected');
    const touchedManifests = new Map();
    for (const { manifest } of listBatchManifests(paths.batchesDir)) touchedManifests.set(manifest.batch_id, manifest);
    for (const art of allArtifacts) {
      if (!decisions.has(art.image_id)) continue;
      const manifest = touchedManifests.get(art.batch_id);
      const a = (manifest.artifacts || []).find((x) => x.image_id === art.image_id);
      if (!a) continue;
      const approved = decisions.get(art.image_id) === 'approved';
      a.candidate_decision = approved ? 'approved' : 'rejected';
      const roles = new Set(Array.isArray(a.roles) ? a.roles : ['trial']);
      roles.delete('candidate');
      if (approved) { a.final_state = 'final'; a.final_source = 'project_close'; roles.add('final'); }
      else { a.final_state = 'none'; roles.delete('final'); }
      a.roles = [...roles]; a.updated_at = at;
    }
    for (const m of touchedManifests.values()) writeJsonAtomic(path.join(paths.batchesDir, m.batch_id + '.json'), m);
    // Save backbone version and add test cases before raw trials leave workspace.
    if (updatesBackbone) {
      const saved = saveBackbone(paths, backboneDraft, { workbenchDir: options.workbenchDir });
      backboneResult = saved;
      newVersionId = saved.version.id;
      if (newVersionId !== testCaseDrafts[0]?.preview?.backbone_version_id && testCaseDrafts.length) {
        // Pre-validation used the same next version number; mismatch means concurrent change.
        throw new Error('骨干版本在收尾期间发生变化，请重试');
      }
    }
    const addedTests = [];
    for (const tc of testCaseDrafts) {
      const added = addTestCase(paths, { ...tc.args, source_project_id: tc.args.source_project_id || project.id }, { backbone_version_id: newVersionId });
      addedTests.push(added.test_case);
    }
    // Evidence previews before moving source trials.
    const projectDirPath = projectDir(paths, id);
    const evidenceRecords = [];
    const warnings = [];
    // Refresh artifacts from disk after decisions.
    const refreshed = projectArtifacts(paths, project);
    const refreshedById = new Map(refreshed.map((a) => [a.image_id, a]));
    for (const eid of evidenceIds) {
      const art = refreshedById.get(eid);
      if (!art || !art.path || !fs.existsSync(art.path)) { warnings.push(`证据图 ${eid} 原文件不存在，已跳过预览`); continue; }
      try {
        const detailSide = Number.isFinite(Number(args.evidence_max_side)) && Number(args.evidence_max_side) >= 64 ? Math.trunc(Number(args.evidence_max_side)) : cfg.evidence_max_side;
        const prev = makeEvidencePreview(paths, id, art, detailSide);
        if (prev.warning) warnings.push(prev.warning);
        const roles = new Set(art.roles || []); roles.add('evidence');
        const record = {
          image_id: art.image_id, batch_id: art.batch_id, recipe_id: art.recipe_id || null, seed: art.seed ?? null,
          preview_name: prev.preview_name, preview_path: relPosix(paths.workspaceRoot, prev.preview_path),
          mime: prev.mime, bytes: prev.bytes, preview_source: prev.source,
          original_sha256: art.sha256 || null, original_path: relPosix(paths.workspaceRoot, art.path),
          selected_at: at, roles: [...roles],
        };
        evidenceRecords.push(record);
        const manifest = touchedManifests.get(art.batch_id) || readJson(path.join(paths.batchesDir, art.batch_id + '.json'));
        const a = (manifest.artifacts || []).find((x) => x.image_id === art.image_id);
        if (a) { a.roles = [...new Set([...(a.roles || ['trial']), 'evidence'])]; a.evidence_preview = record.preview_path; a.updated_at = at; writeJsonAtomic(path.join(paths.batchesDir, manifest.batch_id + '.json'), manifest); }
      } catch (error) { warnings.push(`证据预览 ${eid} 生成失败: ${error?.message || error}`); }
    }
    // Quarantine raw trial images for data_test track and rejected candidates; keep finals.
    const retainDays = cfg.trial_retention_days;
    const stamp = formatLocalStamp(new Date());
    const retainUntil = new Date(Date.now() + retainDays * 86400000).toISOString();
    const moveLog = [];
    let movedFiles = 0; let movedBytes = 0;
    const manifestsFresh = listBatchManifests(paths.batchesDir).map(({ manifest }) => manifest);
    for (const manifest of manifestsFresh) {
      if ((manifest.project_slug || '') !== project.id) continue;
      const modeForBatch = effectiveTrackMode(manifest, project);
      let dirty = false;
      manifest.cleanup = manifest.cleanup || { kept: [], quarantined: [], deleted: [], missing: [] };
      manifest.cleanup.quarantined = manifest.cleanup.quarantined || [];
      for (const a of manifest.artifacts || []) {
        if (['quarantined', 'deleted'].includes(a.disposition)) continue;
        const fsState = a.final_state || (a.verdict === 'adopted' ? 'final' : 'none');
        const isFinal = fsState === 'final';
        const isRejectedCandidate = a.candidate_decision === 'rejected';
        const shouldQuarantine = modeForBatch === 'data_test' ? !isFinal : (isRejectedCandidate && !isFinal);
        if (!shouldQuarantine) continue;
        if (!a.path || !fs.existsSync(a.path)) continue;
        const destDir = path.join(paths.quarantineDir, 'projects', id, stamp, manifest.batch_id);
        const base = path.basename(a.path);
        const dest = path.join(destDir, base);
        try {
          assertWithin(paths.workspaceRoot, a.path, '项目原始试验图');
          const bytes = fs.statSync(a.path).size;
          moveToQuarantine(a.path, dest);
          let sidecarTo = null;
          if (a.sidecar && fs.existsSync(a.sidecar)) {
            assertWithin(paths.workspaceRoot, a.sidecar, '项目原始试验 sidecar');
            sidecarTo = dest + '.json';
            moveToQuarantine(a.sidecar, sidecarTo);
          }
          const entry = {
            index: a.index, image_id: a.image_id, from: a.path, to: dest, sidecar_to: sidecarTo,
            bytes, quarantined_at: at, retain_until: retainUntil, source: 'project_close', project_id: id,
          };
          manifest.cleanup.quarantined.push(entry);
          movedFiles += 1 + (sidecarTo ? 1 : 0); movedBytes += bytes + (sidecarTo ? fs.statSync(sidecarTo).size : 0);
          moveLog.push({ batch_id: manifest.batch_id, image_id: a.image_id, to: dest, bytes });
          a.disposition = 'quarantined'; a.quarantine_path = dest; a.removed_at = at; a.project_quarantine = true;
          a.roles = [...new Set([...(a.roles || ['trial']), 'trial'])];
          dirty = true;
        } catch (error) { warnings.push(`原始试验图 ${a.image_id} 移出失败: ${error?.message || error}`); }
      }
      if (dirty) writeJsonAtomic(path.join(paths.batchesDir, manifest.batch_id + '.json'), manifest);
    }
    // Sync experiment samples with final decisions / roles.
    const expData = loadExperiments(paths, id);
    const latestManifests = new Map(listBatchManifests(paths.batchesDir).map(({ manifest }) => [manifest.batch_id, manifest]));
    for (const exp of expData.records) {
      for (const s of exp.samples || []) {
        const m = latestManifests.get(s.batch_id);
        const a = (m?.artifacts || []).find((x) => x.image_id === s.image_id);
        if (!a) continue;
        s.final_state = a.final_state || 'none'; s.roles = [...new Set([...(s.roles || ['trial']), ...(a.roles || [])])];
        s.verdict = a.verdict || s.verdict; s.updated_at = at;
      }
    }
    saveExperiments(paths, id, expData);
    // Final summary files.
    const finalArtifacts = latestManifests.size ? (() => { const res = []; for (const m of latestManifests.values()) if ((m.project_slug || '') === id) for (const a of m.artifacts || []) { const fs = a.final_state || (a.verdict === 'adopted' ? 'final' : 'none'); if (fs === 'final' && !['quarantined', 'deleted'].includes(a.disposition)) res.push({ image_id: a.image_id, batch_id: m.batch_id, index: a.index, recipe_id: a.recipe_id, seed: a.seed ?? null, path: relPosix(paths.workspaceRoot, a.path), roles: [...new Set([...(a.roles || ['trial']), 'final'])], sidecar: relPosix(paths.workspaceRoot, a.sidecar || '') }); } return res; })() : [];
    const conclusionLabels = { data_only: '只沉淀数据', backbone_update_with_tests: '新建/更新骨干并加测试数据', backbone_update_no_tests: '新建/更新骨干，不加测试数据', delivery_only: '交付收尾' };
    const experimentsSummary = expData.records.map(summarizeExperiment);
    const closedAt = nowIso();
    const summary = {
      schema: 'dsh_sop_project_summary/v1', project_id: id, title: project.title, goal: project.goal, mode,
      closed_at: closedAt, conclusion: {
        type: conclusionType, label: conclusionLabels[conclusionType],
        backbone_version_id: newVersionId || null,
        test_case_ids: addedTests.map((t) => t.id),
      },
      counts: {
        experiments: experimentsSummary.length, samples: experimentsSummary.reduce((s, e) => s + e.sample_count, 0),
        artifacts: allArtifacts.length, finals: finalArtifacts.length, evidence: evidenceRecords.length,
        candidates_approved: approvedSet.size, candidates_rejected: candidateIds.length - approvedSet.size,
        quarantined: moveLog.length, quarantined_files: movedFiles, quarantined_bytes: movedBytes,
      },
      trial_retention_days: retainDays, finals: finalArtifacts, evidence: evidenceRecords,
      experiments: experimentsSummary, test_cases: addedTests, test_case_ids: addedTests.map((t) => t.id),
      candidate_decisions: [...decisions.entries()].map(([image_id, decision]) => ({ image_id, decision })),
      quarantine: { project_id: id, stamp, retain_days: retainDays, retain_until: retainUntil, moved: moveLog },
      warnings,
    };
    writeJsonAtomic(summaryFile(paths, id), summary);
    const html = buildSummaryHtml(summary, project);
    const htmlFile = path.join(projectDirPath, 'summary.html');
    writeTextAtomic(htmlFile, html);
    project.status = 'closed'; project.closed_at = closedAt; project.updated_at = closedAt;
    project.summary = {
      file: relPosix(paths.workspaceRoot, summaryFile(paths, id)), html: relPosix(paths.workspaceRoot, htmlFile),
      generated_at: at, json_path: relPosix(paths.workspaceRoot, summaryFile(paths, id)), html_path: relPosix(paths.workspaceRoot, htmlFile),
      conclusion: summary.conclusion, counts: summary.counts, evidence: evidenceRecords,
      experiment_file: relPosix(paths.workspaceRoot, experimentsFile(paths, id)),
    };
    writeJsonAtomic(projectFile(paths, id), project);
    log({ event: 'project_closed', at: closedAt, project_id: id, mode, conclusion: summary.conclusion, counts: summary.counts, warnings });
    return { ok: true, project, summary, summary_file: project.summary.file, summary_html: project.summary.html, warnings };
  }

  return {
    ensureProjectDirs, getConfig, createProject, updateProject, loadProject, listProjects, ensureProjectForRecord,
    effectiveTrackMode, getBackboneVersion, getProjectBackbone, saveBackbone, listBackbones, rollbackBackbone,
    loadExperiments, addExperimentSampleForArtifact, syncExperimentSample, assessExperiment,
    listTestData, addTestCase, validateTestCaseArgs, markTestCaseRetested, getConfig,
    projectOverview, projectArtifacts, projectTestCases, defaultBackboneArgs, closeProject,
    projectEvidencePreview, trialQuarantineStats, pruneExpiredProjectTrials,
    findExperimentFile, searchExperience,
    listUnregisteredProjects: () => listUnregisteredProjects(paths),
    adoptLegacyProjects: (args = {}) => adoptLegacyProjects(paths, args),
  };
}
