import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, readJson, writeJsonAtomic, sanitizeSlug, listBatchManifests } from './util.mjs';

export const RESEARCH_SCHEMA = 'dsh_sop_research_directions/v1';
export const RESEARCH_RUN_SCHEMA = 'dsh_sop_research_run/v1';
const DIRECTION_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const RUN_ID_RE = /^run-\d{3,}$/;

export function ensureResearchWorkspace(paths) {
  ensureDir(paths.researchDir);
  if (!fs.existsSync(paths.directionsFile)) {
    const now = new Date().toISOString();
    writeJsonAtomic(paths.directionsFile, { schema: RESEARCH_SCHEMA, created_at: now, updated_at: now, directions: [] });
  }
}

export function loadDirections(paths) {
  ensureResearchWorkspace(paths);
  const data = readJson(paths.directionsFile);
  if (!data || typeof data !== 'object') throw new Error('directions.json 不是有效对象');
  if (!Array.isArray(data.directions)) data.directions = [];
  return data;
}

export function saveDirections(paths, data) {
  data.schema = RESEARCH_SCHEMA;
  if (!Array.isArray(data.directions)) data.directions = [];
  data.updated_at = new Date().toISOString();
  writeJsonAtomic(paths.directionsFile, data);
}

export function expandGrid(grid) {
  if (!grid || typeof grid !== 'object' || Array.isArray(grid)) return [];
  const keys = Object.keys(grid);
  if (keys.length === 0) return [];
  let points = [{}];
  for (const key of keys) {
    const values = grid[key];
    if (!Array.isArray(values) || values.length === 0) throw new Error(`grid.${key} 必须是非空数组`);
    if (values.some((v) => v !== null && typeof v === 'object')) throw new Error(`grid.${key} 只接受字符串、数字或布尔值`);
    if (points.length * values.length > 20) throw new Error('L1 参数网格最多 20 个运行点');
    const next = [];
    for (const point of points) for (const value of values) next.push({ ...point, [key]: value });
    points = next;
  }
  return points;
}

export function evaluateIdleGate({ queue = null, reachable = true, open_batches = 0, now = Date.now() } = {}) {
  const reasons = [];
  let running = 0; let pending = 0;
  if (reachable === false || !queue) reasons.push('comfy_unreachable');
  else {
    running = Array.isArray(queue.queue_running) ? queue.queue_running.length : Number(queue.running) || 0;
    pending = Array.isArray(queue.queue_pending) ? queue.queue_pending.length : Number(queue.pending) || 0;
    if (running > 0) reasons.push('queue_running');
    if (pending > 0) reasons.push('queue_pending');
  }
  if (Number(open_batches) > 0) reasons.push('open_production_batches');
  return { idle: reasons.length === 0, reachable: reachable !== false && Boolean(queue), reasons, queue_running: running, queue_pending: pending, open_batches: Number(open_batches) || 0, checked_at: new Date(now).toISOString() };
}

function normalizeBudget(direction) {
  const b = direction.budget && typeof direction.budget === 'object' ? direction.budget : {};
  const num = (value, fallback, min, integer = false) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < min) return fallback;
    return integer ? Math.floor(n) : n;
  };
  return {
    max_runs: num(b.max_runs, 6, 1, true),
    max_wall_minutes: num(b.max_wall_minutes, 60, 0.01),
    max_no_improve: num(b.max_no_improve, 3, 1, true),
    max_disk_mb: num(b.max_disk_mb, 200, 0.01),
  };
}

function directionRuns(paths, directionId) {
  const root = path.join(paths.researchDir, directionId);
  if (!fs.existsSync(root)) return [];
  const runs = [];
  for (const name of fs.readdirSync(root).sort()) {
    if (!RUN_ID_RE.test(name)) continue;
    const file = path.join(root, name, 'manifest.json');
    if (!fs.existsSync(file)) continue;
    try { const manifest = readJson(file); runs.push({ run_id: name, dir: path.dirname(file), file, manifest }); } catch {}
  }
  return runs;
}

function dirBytes(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirBytes(full);
    else if (entry.isFile()) { try { total += fs.statSync(full).size; } catch {} }
  }
  return total;
}

function schemaVarNames(workbenchDir, templateId) {
  if (!templateId || path.basename(templateId) !== templateId) return null;
  const file = path.join(workbenchDir, templateId + '.schema.json');
  if (!fs.existsSync(file)) return null;
  const schema = readJson(file);
  const names = new Set((schema.vars || []).map((v) => v?.name).filter(Boolean));
  const required = (schema.vars || []).filter((v) => v?.required).map((v) => v.name);
  const internal = new Set(schema.internalInputs || []);
  return { names, required, internal };
}

function findDirection(data, id) {
  if (typeof id !== 'string' || !DIRECTION_ID_RE.test(id)) throw new Error('direction_id 必填，且必须是 1-32 位小写字母/数字/连字符');
  const direction = data.directions.find((d) => d.id === id);
  if (!direction) throw new Error('研究方向不存在: ' + id);
  return direction;
}

function directionStageDefs(direction) {
  if (Array.isArray(direction.stages) && direction.stages.length > 0) {
    return direction.stages.map((s, i) => ({ name: s.name || `stage-${i + 1}`, recipe_id: s.recipe_id || direction.recipe_id, template_id: s.template_id || null, base_vars: { ...(direction.base_vars || {}), ...(s.base_vars || {}) }, grid: s.grid || {}, inputs_from_previous: s.inputs_from_previous || null }));
  }
  return [{ name: 'main', recipe_id: direction.recipe_id, template_id: direction.template_id, base_vars: { ...(direction.base_vars || {}) }, grid: direction.grid || {}, inputs_from_previous: null }];
}
function stagePoints(direction, stage, index) {
  const grid = stage.grid && Object.keys(stage.grid).length > 0 ? stage.grid : (index === 0 ? direction.grid : null);
  return grid && Object.keys(grid).length > 0 ? expandGrid(grid) : [{}];
}
function summarizeDirection(direction, paths) {
  const runs = directionRuns(paths, direction.id);
  const stages = directionStageDefs(direction);
  return {
    id: direction.id, title: direction.title || direction.id, status: direction.status || 'queued',
    recipe_id: direction.recipe_id || null, template_id: direction.template_id || null,
    planned_runs: runs.length, completed_runs: runs.filter((r) => ['evaluated', 'rejected', 'promoted'].includes(r.manifest.status)).length,
    best_score: direction.best_score ?? null, no_improve_count: Number(direction.no_improve_count) || 0,
    budget: normalizeBudget(direction), started_at: direction.started_at || null,
    grid_points: stages.reduce((sum, s, i) => { try { return sum + stagePoints(direction, s, i).length; } catch { return sum; } }, 0),
    stage_count: stages.length, mode: stages.length > 1 || Array.isArray(direction.stages) ? 'L2-orchestration' : 'L1-grid',
    notes: direction.notes || '',
  };
}

export function researchStatus(paths) {
  const data = loadDirections(paths);
  return { ok: true, directions_file: paths.directionsFile, research_dir: paths.researchDir, directions: data.directions.map((d) => summarizeDirection(d, paths)) };
}

export function planNextResearch(paths, args = {}, deps = {}) {
  ensureResearchWorkspace(paths);
  const data = loadDirections(paths);
  const direction = findDirection(data, args.direction_id || args.directionId || args.id);
  const gate = args.gate || null;
  const now = new Date();
  const summarize = () => summarizeDirection(direction, paths);
  const blocked = (reason, extra = {}) => ({ ok: false, blocked: true, reason, direction_id: direction.id, direction: summarize(), gate, ...extra });
  if (direction.status === 'paused') return blocked('direction_paused');
  if (direction.status === 'done') return blocked('direction_done');
  if (!gate || typeof gate !== 'object') throw new Error('gate 必填：先评估空闲门禁 evaluateIdleGate');
  if (!gate.idle) return blocked('not_idle', { gate_reasons: gate.reasons || [] });
  const runs = directionRuns(paths, direction.id);
  const budget = normalizeBudget(direction);
  const stages = directionStageDefs(direction);
  let stageIndex = -1; let stage = null; let points = null; let stageRuns = null;
  for (let i = 0; i < stages.length; i++) {
    const pts = stagePoints(direction, stages[i], i);
    const ownRuns = runs.filter((r) => (r.manifest.stage_index || 0) === i);
    if (ownRuns.length < pts.length) { stageIndex = i; stage = stages[i]; points = pts; stageRuns = ownRuns; break; }
  }
  if (!stage) return blocked('grid_exhausted');
  const recipeId = stage.recipe_id || direction.recipe_id;
  const registry = typeof deps.loadRegistry === 'function' ? deps.loadRegistry() : null;
  const recipe = registry?.recipes?.find((r) => r.id === recipeId);
  if (!recipe) return blocked('recipe_missing', { stage_index: stageIndex });
  if (!['candidate', 'reusable'].includes(recipe.status)) return blocked('recipe_not_verified', { recipe_status: recipe.status, stage_index: stageIndex });
  const templateId = stage.template_id || direction.template_id || recipe.template_id;
  const template = typeof deps.resolveTemplate === 'function' ? deps.resolveTemplate(templateId) : { exists: false, enabled: false };
  if (!template.exists) return blocked('template_missing', { template_id: templateId, stage_index: stageIndex });
  if (!template.enabled) return blocked('template_disabled', { template_id: templateId, stage_index: stageIndex });
  const baseVars = { ...(direction.base_vars || {}), ...(stage.base_vars || {}) };
  const schema = deps.workbenchDir ? schemaVarNames(deps.workbenchDir, templateId) : null;
  if (schema) {
    const usedKeys = [...new Set([...Object.keys(baseVars), ...Object.keys(stage.grid || {})])];
    const unknown = usedKeys.filter((key) => !schema.names.has(key));
    if (unknown.length > 0) throw new Error(`方向 ${direction.id} 包含模板未声明的变量: ${unknown.join('、')}`);
    const dynamic = new Set(Object.keys(stage.inputs_from_previous || {}));
    const missing = schema.required.filter((name) => !(name in baseVars) && !usedKeys.includes(name) && !dynamic.has(name));
    if (missing.length > 0) throw new Error(`方向 ${direction.id} 缺少模板必填变量: ${missing.join('、')}`);
  }
  if (runs.length >= budget.max_runs) return blocked('budget_runs_exhausted');
  if (direction.started_at) {
    const startedMs = new Date(direction.started_at).getTime();
    if (Number.isFinite(startedMs) && (now.getTime() - startedMs) / 60000 >= budget.max_wall_minutes) return blocked('budget_wall_exhausted');
  }
  if ((Number(direction.no_improve_count) || 0) >= budget.max_no_improve) return blocked('budget_no_improve_exhausted');
  const usedBytes = dirBytes(path.join(paths.researchDir, direction.id));
  if (usedBytes >= budget.max_disk_mb * 1024 * 1024) return blocked('budget_disk_exhausted', { used_bytes: usedBytes });
  const gridPoint = points[stageRuns.length];
  const vars = { ...baseVars, ...gridPoint };
  if (stage.inputs_from_previous && typeof stage.inputs_from_previous === 'object' && Object.keys(stage.inputs_from_previous).length > 0) {
    if (stageIndex === 0) return blocked('previous_stage_result_missing', { stage_index: stageIndex });
    const prevRuns = runs.filter((r) => (r.manifest.stage_index || 0) === stageIndex - 1 && r.manifest.result).sort((a, b) => String(a.manifest.updated_at || '').localeCompare(String(b.manifest.updated_at || '')));
    const prev = prevRuns[prevRuns.length - 1];
    if (!prev) return blocked('previous_stage_result_missing', { stage_index: stageIndex, previous_stage_index: stageIndex - 1 });
    for (const [varName, source] of Object.entries(stage.inputs_from_previous)) {
      let value = null;
      if (source === 'artifact') value = Array.isArray(prev.manifest.result.artifacts) ? prev.manifest.result.artifacts[0] : prev.manifest.result.artifact;
      else if (source === 'sidecar') value = prev.manifest.result.sidecar;
      else if (source === 'prompt') value = prev.manifest.vars?.prompt;
      if (value === null || value === undefined || value === '') return blocked('previous_stage_result_missing', { stage_index: stageIndex, variable: varName });
      vars[varName] = (source === 'artifact' || source === 'sidecar') && !path.isAbsolute(String(value)) ? path.resolve(paths.workspaceRoot, String(value)) : value;
    }
  }
  let seq = runs.length + 1; let runId = 'run-' + String(seq).padStart(3, '0');
  while (fs.existsSync(path.join(paths.researchDir, direction.id, runId))) { seq += 1; runId = 'run-' + String(seq).padStart(3, '0'); }
  const runDir = path.join(paths.researchDir, direction.id, runId);
  const manifestPath = path.join(runDir, 'manifest.json');
  const call = { workflow: { id: templateId }, vars, tags: ['sop-research', direction.id, runId], outputPath: path.join('_archive', 'sop-research-output', direction.id, runId) };
  const manifest = {
    schema: RESEARCH_RUN_SCHEMA, run_id: runId, direction_id: direction.id, recipe_id: recipeId, template_id: templateId,
    stage_index: stageIndex, stage_name: stage.name, stage_count: stages.length,
    created_at: now.toISOString(), updated_at: now.toISOString(), status: 'planned',
    grid_point: gridPoint, vars, call, gate, budget,
    result: null, score: null, notes: '', promotion: null,
  };
  ensureDir(runDir);
  writeJsonAtomic(manifestPath, manifest);
  direction.status = 'running';
  if (!direction.started_at) direction.started_at = now.toISOString();
  direction.updated_at = now.toISOString();
  saveDirections(paths, data);
  return { ok: true, blocked: false, direction_id: direction.id, run_id: runId, run_dir: runDir, manifest_path: manifestPath, stage_index: stageIndex, stage_name: stage.name, stage_count: stages.length, grid_point: gridPoint, vars, call, gate, budget: { ...budget, used_bytes: usedBytes }, direction: summarize() };
}

export function recordResearch(paths, args = {}, deps = {}) {
  ensureResearchWorkspace(paths);
  const data = loadDirections(paths);
  const direction = findDirection(data, args.direction_id || args.directionId || args.id);
  const runId = String(args.run_id || args.runId || '').trim();
  if (!RUN_ID_RE.test(runId)) throw new Error('run_id 必填，格式如 run-001');
  const manifestFile = path.join(paths.researchDir, direction.id, runId, 'manifest.json');
  if (!fs.existsSync(manifestFile)) throw new Error('研究运行不存在: ' + path.join(direction.id, runId));
  const manifest = readJson(manifestFile);
  const status = String(args.status || 'evaluated');
  if (!['planned', 'submitted', 'evaluated', 'rejected', 'promoted'].includes(status)) throw new Error('status 必须是 planned、submitted、evaluated、rejected 或 promoted');
  const nowIso = new Date().toISOString();
  let score = manifest.score;
  if (args.score !== undefined && args.score !== null && args.score !== '') {
    const n = Number(args.score);
    if (!Number.isFinite(n)) throw new Error('score 必须是有限数字');
    score = n;
    const prevBest = direction.best_score;
    if (prevBest === null || prevBest === undefined || n > prevBest) { direction.best_score = n; direction.no_improve_count = 0; }
    else { direction.no_improve_count = (Number(direction.no_improve_count) || 0) + 1; }
  }
  manifest.status = status; manifest.score = score; manifest.updated_at = nowIso;
  if (args.notes !== undefined) manifest.notes = String(args.notes || '');
  if (args.result !== undefined) manifest.result = args.result;
  else if (args.sidecar || args.artifacts) manifest.result = { sidecar: args.sidecar || null, artifacts: Array.isArray(args.artifacts) ? args.artifacts : (args.artifacts ? [args.artifacts] : []), bytes: Number(args.bytes) || null };
  let hint = null;
  const verdict = args.verdict ? String(args.verdict) : null;
  if (verdict) {
    if (!['adopted', 'kept', 'evidence', 'rejected', 'pending'].includes(verdict)) throw new Error('verdict 必须是 adopted、kept、evidence、rejected 或 pending');
    if (['adopted', 'kept', 'evidence'].includes(verdict)) { manifest.status = 'promoted'; manifest.promotion = { at: nowIso, verdict }; }
    hint = { verdict, project_slug: 'research-' + direction.id, notes: manifest.notes || `研究 ${direction.id}/${runId}，score=${score ?? 'n/a'}` };
  }
  writeJsonAtomic(manifestFile, manifest);
  direction.updated_at = nowIso;
  saveDirections(paths, data);
  if (typeof deps.onRecorded === 'function') deps.onRecorded({ direction_id: direction.id, run_id: runId, manifest, hint });
  return { ok: true, direction_id: direction.id, run_id: runId, manifest, direction: summarizeDirection(direction, paths), sop_record_hint: hint };
}

export function countOpenBatches(paths) {
  return listBatchManifests(paths.batchesDir).filter(({ manifest }) => manifest.status !== 'closed').length;
}