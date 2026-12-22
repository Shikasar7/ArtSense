import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {
  ensureDir, readJson, writeJsonAtomic, appendJsonl, readJsonl, sha256File, pad2,
  formatLocalStamp, stampFromDate, nextStamp, sanitizeSlug, sanitizeRecipeId,
  isWithin, assertWithin, listBatchManifests, writeTextAtomic,
} from './util.mjs';
import { inspectPngFile, embedRecipeInPng, readEmbeddedRecipe, SOP_PNG_KEY } from './pngmeta.mjs';
import { SUPPORTED_IMAGE_EXTS, isSupportedImage, mimeOfImage, embedRecipeInImage, inspectImageFile } from './formats.mjs';
import {
  REGISTRY_SCHEMA, ensureWorkspace as ensureRegistryWorkspace, loadRegistry, getRecipe,
  scoreRecipe, refreshRegistryStats, renderQuickref, seedRecipes, saveRegistry,
} from './registry.mjs';
import {
  ensureResearchWorkspace, loadDirections, saveDirections, expandGrid, evaluateIdleGate,
  researchStatus, planNextResearch, recordResearch, countOpenBatches,
} from './research.mjs';
import { buildGraph, materializeGraph } from './graphbuilder.mjs';
import { createProjectsApi, ensureProjectDirs } from './projects.mjs';

export function extractModels(graph) {
  const loaders = [];
  const loras = [];
  if (!graph || typeof graph !== 'object') return { loaders, loras };
  for (const [nodeId, node] of Object.entries(graph)) {
    const ct = node?.class_type || 'unknown';
    const inputs = node?.inputs || {};
    for (const [key, value] of Object.entries(inputs)) {
      if (typeof value !== 'string' || !value || value === 'None') continue;
      if (key === 'lora_name') {
        loras.push({ node_id: nodeId, name: value, enabled: inputs.lora_switch !== false, strength_model: inputs.strength_model ?? inputs.lora_strength ?? null, strength_clip: inputs.strength_clip ?? inputs.clip_strength ?? null });
        continue;
      }
      const m = /^lora_name_(\d+)$/.exec(key);
      if (m) {
        const i = m[1];
        loras.push({ node_id: nodeId, slot: Number(i), name: value, enabled: inputs['lora_switch_' + i] !== false, strength_model: inputs['strength_model_' + i] ?? null, strength_clip: inputs['strength_clip_' + i] ?? null });
        continue;
      }
      if (/(unet|diffusion_model|clip|vae|control_net|upscale_model|loras|checkpoint).*name$/i.test(key)) {
        loaders.push({ node_id: nodeId, class_type: ct, field: key, name: value });
      }
    }
  }
  return { loaders, loras };
}

function resolveTemplate(workbenchDir, templateId) {
  if (!templateId || path.basename(templateId) !== templateId) return { exists: false, enabled: false, path: null };
  const file = path.join(workbenchDir, templateId + '.json');
  const metaFile = path.join(workbenchDir, templateId + '.meta.json');
  const exists = fs.existsSync(file);
  let enabled = exists;
  try { const meta = readJson(metaFile, {}); if (meta.enabled === false || meta.disabled === true) enabled = false; } catch {}
  return { exists, enabled, path: exists ? file : null };
}

function normalizeVerdict(value) {
  const v = String(value || '').trim().toLowerCase();
  if (!['adopted', 'rejected', 'kept', 'evidence', 'pending'].includes(v)) throw new Error('verdict 必须是 adopted、rejected、kept、evidence 或 pending');
  return v;
}

function normalizeProject(value, fallbackSource) {
  const source = value || path.basename(path.dirname(fallbackSource || '')) || 'default';
  return { slug: sanitizeSlug(source, 'project'), title: String(value || path.basename(path.dirname(fallbackSource || '')) || 'default') };
}

function compactVars(vars) {
  const out = {};
  if (!vars || typeof vars !== 'object') return out;
  for (const [key, value] of Object.entries(vars)) {
    if (/^(prompt|negative|negative_prompt)$/i.test(key)) continue;
    if (typeof value === 'string' && value.length > 160) { out[key] = value.slice(0, 160) + '…'; continue; }
    if (value !== null && typeof value === 'object') continue;
    out[key] = value;
  }
  return out;
}

function validateApiGraph(graph) {
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) return { ok: false, errors: ['api_graph 缺失或不是对象'] };
  const ids = Object.keys(graph);
  const errors = [];
  if (ids.length === 0) errors.push('api_graph 为空');
  const placeholders = [];
  const walk = (value, where) => {
    if (typeof value === 'string') { if (/\{\{[^{}]+\}\}/.test(value)) placeholders.push(where); return; }
    if (Array.isArray(value)) { value.forEach((v, i) => walk(v, `${where}[${i}]`)); return; }
    if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, `${where}.${k}`);
  };
  for (const id of ids) {
    const node = graph[id];
    if (!node || typeof node !== 'object' || Array.isArray(node)) { errors.push(`节点 ${id} 不是对象`); continue; }
    if (typeof node.class_type !== 'string' || !node.class_type.trim()) errors.push(`节点 ${id} 缺少 class_type`);
    if (!node.inputs || typeof node.inputs !== 'object' || Array.isArray(node.inputs)) { errors.push(`节点 ${id} 缺少 inputs 对象`); continue; }
    walk(node.inputs, `${id}.inputs`);
  }
  if (placeholders.length > 0) errors.push('api_graph 含未解析占位符: ' + placeholders.slice(0, 5).join('、'));
  return { ok: errors.length === 0, errors };
}

function isLinkValue(value) {
  return Array.isArray(value) && value.length === 2 && (typeof value[0] === 'string' || typeof value[0] === 'number') && typeof value[1] === 'number';
}

function setGraphInput(graph, key, value) {
  let hits = 0;
  for (const node of Object.values(graph)) {
    if (!node || typeof node !== 'object' || !node.inputs || typeof node.inputs !== 'object') continue;
    if (!Object.prototype.hasOwnProperty.call(node.inputs, key)) continue;
    if (isLinkValue(node.inputs[key])) continue;
    node.inputs[key] = value;
    hits += 1;
  }
  return hits;
}

function applyOfflineOverrides(graph, mode, overrides, schemaVars = null) {
  const changed = {};
  if (mode === 'reuse') {
    const seedKey = Object.values(graph).some((node) => node?.inputs && typeof node.inputs.noise_seed === 'number') ? 'noise_seed' : 'seed';
    const seed = crypto.randomInt(0, 2147483647);
    if (setGraphInput(graph, seedKey, seed) === 0) throw new Error(`图内 api_graph 没有可改写的 ${seedKey} 数值输入，无法执行 reuse`);
    changed[seedKey] = seed;
  }
  if (mode === 'override') {
    const unsupported = [];
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) continue;
      let hits = 0;
      const schemaDef = Array.isArray(schemaVars) ? schemaVars.find((v) => v && v.name === key) : null;
      if (schemaDef && schemaDef.bind) {
        const binds = Array.isArray(schemaDef.bind) ? schemaDef.bind : [schemaDef.bind];
        for (const bind of binds) {
          const parts = String(bind).split('.');
          if (parts.length === 3 && parts[1] === 'inputs') {
            const node = graph[parts[0]];
            if (node && node.inputs && Object.prototype.hasOwnProperty.call(node.inputs, parts[2]) && !isLinkValue(node.inputs[parts[2]])) {
              node.inputs[parts[2]] = value; hits += 1;
            }
          }
        }
      }
      if (hits === 0) hits = setGraphInput(graph, key, value);
      if (hits === 0 && (key === 'seed' || key === 'noise_seed')) hits = setGraphInput(graph, key === 'seed' ? 'noise_seed' : 'seed', value);
      if (hits > 0) changed[key] = value;
      else unsupported.push(key);
    }
    if (unsupported.length > 0) throw new Error('内嵌 API graph 离线复跑覆盖键未匹配（可用模板 schema 变量名或与节点输入同名的键）：' + unsupported.join('、'));
  }
  return changed;
}

function normalizeInputDependencies(workspaceRoot, paths, imageId, args = {}) {
  const raw = Array.isArray(args.input_dependencies) ? args.input_dependencies : [];
  const roles = args.attachment_roles && typeof args.attachment_roles === 'object' ? args.attachment_roles : {};
  const entries = [];
  raw.forEach((item, idx) => {
    const rawPath = typeof item === 'string' ? item : item?.path;
    if (!rawPath) return;
    const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(workspaceRoot, rawPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) throw new Error('输入依赖不存在: ' + rawPath);
    const stat = fs.statSync(resolved); const hash = sha256File(resolved, 64);
    const role = String((typeof item === 'object' && item.role) || roles[rawPath] || roles[path.basename(rawPath)] || ('attachment_' + (idx + 1)));
    let originalPath = resolved; let cachedPath = null;
    try {
      assertWithin(workspaceRoot, resolved, '输入依赖');
      originalPath = path.relative(workspaceRoot, resolved).replace(/\\/g, '/');
      const cacheDir = path.join(paths.workspaceRoot, '_archive', 'sop-recipe-attachments', imageId);
      ensureDir(cacheDir);
      const ext = path.extname(resolved).toLowerCase();
      const cached = path.join(cacheDir, sanitizeSlug(path.basename(resolved, ext), 'file') + '-' + hash.slice(0, 12) + ext);
      if (!fs.existsSync(cached) || sha256File(cached, 64) !== hash) fs.copyFileSync(resolved, cached);
      cachedPath = path.relative(workspaceRoot, cached).replace(/\\/g, '/');
    } catch {}
    entries.push({ role, name: path.basename(resolved), original_path: originalPath, sha256: hash, bytes: stat.size, cached_path: cachedPath });
  });
  return entries;
}

function verifyInputDependencies(workspaceRoot, deps = []) {
  return (Array.isArray(deps) ? deps : []).map((dep) => {
    const original = path.resolve(workspaceRoot, dep.original_path || '');
    const cached = dep.cached_path ? path.resolve(workspaceRoot, dep.cached_path) : null;
    const origExists = fs.existsSync(original) && fs.statSync(original).isFile();
    const origOk = origExists && sha256File(original, 64) === dep.sha256;
    const cacheExists = Boolean(cached) && fs.existsSync(cached) && fs.statSync(cached).isFile();
    const cacheOk = cacheExists && sha256File(cached, 64) === dep.sha256;
    let status = 'ok'; let resolved = original;
    if (!origOk) {
      if (cacheOk) { status = origExists ? 'hash_mismatch_restored_cache' : 'restored_from_cache'; resolved = cached; }
      else status = origExists ? 'hash_mismatch' : 'missing';
    }
    return { role: dep.role || 'attachment', name: dep.name || path.basename(original), sha256: dep.sha256 || null, original_path: original, resolved_path: resolved, cached_path: cached, status };
  });
}

export function createSop(options = {}) {
  const workspaceRoot = path.resolve(options.workspaceRoot || path.join(process.cwd(), 'local-data'));
  const workbenchDir = path.resolve(options.workbenchDir || path.join(os.homedir(), '.dsh-comfyui-workbench', 'workflows'));
  const quarantineDir = path.resolve(options.quarantineDir || path.join(path.dirname(workspaceRoot), '.dsh-sop-trash', path.basename(workspaceRoot)));
  const dataDir = path.join(workspaceRoot, 'docs', '生图SOP');
  const paths = {
    workspaceRoot, workbenchDir, quarantineDir, dataDir,
    registryFile: path.join(dataDir, 'registry.json'),
    runsFile: path.join(dataDir, 'runs.jsonl'),
    quickrefFile: path.join(dataDir, '速查表.md'),
    batchesDir: path.join(dataDir, 'batches'),
    cardsDir: path.join(dataDir, '配方卡'),
    replayDir: path.join(workspaceRoot, '_archive', 'sop-replay'),
    researchDir: path.join(dataDir, 'research'),
    directionsFile: path.join(dataDir, 'research', 'directions.json'),
    graphsDir: path.join(workspaceRoot, '_archive', 'sop-graphs'),
    panelFile: path.join(dataDir, 'panel.html'),
    configFile: path.join(dataDir, 'config.json'),
    projectsDir: path.join(dataDir, 'projects'),
    backbonesDir: path.join(dataDir, 'backbones'),
    testDataDir: path.join(dataDir, 'test-data'),
  };
  const projects = createProjectsApi(paths, { cleanupBatch: (a = {}) => cleanupBatch(a) });

  function ensure() {
    ensureRegistryWorkspace(paths);
    ensureProjectDirs(paths);
    if (!fs.existsSync(paths.registryFile)) {
      writeJsonAtomic(paths.registryFile, { schema: REGISTRY_SCHEMA, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), recipes: seedRecipes(), open_batches: [] });
    }
    if (!fs.existsSync(paths.runsFile)) fs.writeFileSync(paths.runsFile, '', 'utf8');
    if (!fs.existsSync(paths.configFile)) writeJsonAtomic(paths.configFile, { schema: 'dsh_sop_config/v1', auto_prune: { enabled: false, older_than_days: 30, max_bytes: null, min_interval_minutes: 60 }, open_warn_days: 7, last_maintenance_at: null, evidence_max: 20, evidence_max_side: 1600, trial_retention_days: 7, trial_quarantine: { enabled: true, retain_days: 7, min_interval_minutes: 60 }, test_data_soft_limit_mb: 500 });
    const started = Date.now();
    if (!fs.existsSync(paths.quickrefFile)) renderQuickref(paths, loadRegistry(paths));
    return paths;
  }

  // v0.7 经验回写：把实测教训追加到配方 pitfalls，preflight/速查表立即可见。
  function learn(args = {}) {
    ensure();
    const recipeId = sanitizeRecipeId(args.recipe_id || args.recipeId || '');
    if (!recipeId) throw new Error('recipe_id 必填');
    let items = args.pitfalls ?? args.lessons ?? args.pitfall ?? args.lesson ?? [];
    if (typeof items === 'string') items = items.split(/\r?\n|；|;/).map((x) => x.trim()).filter(Boolean);
    items = (Array.isArray(items) ? items : [items]).map((x) => String(x ?? '').trim()).filter(Boolean);
    if (!items.length) throw new Error('pitfalls/lessons 至少给一条');
    const registry = loadRegistry(paths);
    const recipe = getRecipe(registry, recipeId);
    if (!recipe) throw new Error('配方不存在: ' + recipeId + '（先用 sop_record 登记，或给已存在的 recipe_id）');
    recipe.pitfalls = Array.isArray(recipe.pitfalls) ? recipe.pitfalls : [];
    const added = [];
    for (const text of items) {
      const norm = (s) => String(s).replace(/\s+/g, ' ').trim().toLowerCase();
      if (recipe.pitfalls.some((p) => norm(p) === norm(text))) continue;
      recipe.pitfalls.push(text);
      added.push(text);
    }
    if (added.length) {
      recipe.updated_at = new Date().toISOString();
      saveRegistry(paths, registry);
      appendJsonl(paths.runsFile, { event: 'pitfall_added', at: new Date().toISOString(), recipe_id: recipeId, added });
      renderQuickref(paths, registry);
    }
    return { ok: true, recipe_id: recipeId, added, pitfalls: recipe.pitfalls };
  }

  function preflight({ task, top_k = 3 } = {}) {
    ensure();
    const query = String(task || '').trim();
    if (!query) throw new Error('task 不能为空，请用一句话描述用户想要的图像、编辑或放大目标');
    const registry = loadRegistry(paths);
    const active = registry.recipes.filter((r) => r.status !== 'deprecated');
    const scored = active.map((r) => ({ recipe: r, score: scoreRecipe(r, query) })).sort((a, b) => b.score - a.score || a.recipe.id.localeCompare(b.recipe.id));
    const best = scored[0]?.score || 0;
    const fallback = best === 0;
    const limited = fallback ? scored : scored.filter((x) => x.score > 0).slice(0, Math.max(1, Number(top_k) || 3));
    const candidates = limited.map(({ recipe, score }) => {
      const t = resolveTemplate(workbenchDir, recipe.template_id);
      return {
        recipe_id: recipe.id, title: recipe.title, status: recipe.status, score: Number(score.toFixed(2)),
        template_id: recipe.template_id, family: recipe.family, intent: recipe.intent,
        template_exists: t.exists, template_enabled: t.enabled,
        recommended: recipe.recommended || {}, notes: recipe.notes || '', pitfalls: recipe.pitfalls || [],
        stats: recipe.stats || {},
      };
    });
    const warnings = [];
    if (fallback) warnings.push('未命中已有配方关键词，已返回全部未弃用模板路由作为探索起点；请结合实时 comfyui_workflow 核对后选择，并在记录时使用临时 recipe_id。');
    for (const c of candidates) if (!c.template_exists || !c.template_enabled) warnings.push(`模板 ${c.template_id} 在当前工作台缺失或未启用，执行前需先修复。`);
    return { query, generated_at: new Date().toISOString(), fallback, candidates, warnings };
  }

  function recordRun(args = {}) {
    ensure();
    const rawSidecar = args.sidecar || args.sidecar_path || args.json;
    if (!rawSidecar) throw new Error('sidecar 路径必填（.png.json 或 .json）');
    const sidecarPath = assertWithin(workspaceRoot, path.isAbsolute(rawSidecar) ? rawSidecar : path.resolve(workspaceRoot, rawSidecar), 'sidecar ');
    if (!fs.existsSync(sidecarPath)) throw new Error('sidecar 不存在: ' + sidecarPath);
    const sidecar = readJson(sidecarPath);
    if (!sidecar || typeof sidecar !== 'object') throw new Error('sidecar 内容无效');
    let verdict = normalizeVerdict(args.verdict || 'pending');
    let defects = Array.isArray(args.defects) ? args.defects.map(String) : (args.defects ? [String(args.defects)] : []);
    let notes = String(args.notes || '');
    const promptId = sidecar.comfy?.promptId || null;
    const manifests = listBatchManifests(paths.batchesDir);
    let found = null;
    let manifest = null;
    // Output filenames can be reused after the original file was moved.
    found = (promptId && manifests.find(({manifest:m}) => m.prompt_id === promptId))
      || manifests.find(({manifest:m}) => (!promptId || !m.prompt_id) &&
        m.artifacts?.some(a => a.sidecar === sidecarPath));
    manifest = found?.manifest;
    if (manifest?.status === 'closed') throw new Error('批次已收口，无法重复登记');
    if (manifests.some(({manifest:m}) => m !== manifest && m.artifacts?.some(a => a.sidecar === sidecarPath))) {
      throw new Error('文件已关联其他批次，请核对任务编号');
    }
    if (!manifest) {
      const taken = new Set(manifests.map((x) => x.manifest.batch_id));
      const baseStamp = stampFromDate(sidecar.createdAt || new Date());
      const batchId = nextStamp(baseStamp, (s) => taken.has(s));
      const firstArtifact = (sidecar.artifacts || []).find((a) => typeof a?.path === 'string' && fs.existsSync(a.path));
      const proj = normalizeProject(args.project_slug, firstArtifact?.path || sidecarPath);
      const ensured = projects.ensureProjectForRecord(paths, { ...args, project_slug: proj.slug, project_title: args.project_title ? String(args.project_title) : proj.title });
      manifest = {
        schema: 'dsh_sop_batch/v1', batch_id: batchId, created_at: new Date().toISOString(),
        project_slug: proj.slug, project_title: args.project_title ? String(args.project_title) : proj.title,
        track_mode: ensured.project.mode, prompt_id: promptId, status: 'open', closed_at: null, cleanup: null, artifacts: [],
      };
    }
    const ensuredProject = projects.ensureProjectForRecord(paths, { ...args, project_slug: manifest.project_slug, project_title: manifest.project_title || manifest.project_slug });
    const existingArt = (manifest.artifacts || []).find((a) => a.original_sidecar === sidecarPath || a.sidecar === sidecarPath);
    if (existingArt) {
      const before = existingArt.verdict;
      if (args.verdict == null) verdict = before;
      if (args.defects === undefined) defects = existingArt.defects ?? [];
      if (args.notes === undefined) notes = existingArt.notes ?? '';
      existingArt.verdict = verdict; existingArt.defects = defects; existingArt.notes = notes; existingArt.updated_at = new Date().toISOString();
      const currentState = existingArt.final_state || (before === 'adopted' ? 'candidate' : 'none');
      if (currentState !== 'final') {
        existingArt.final_state = verdict === 'adopted' ? 'candidate' : 'none';
        const roles = new Set(Array.isArray(existingArt.roles) ? existingArt.roles : ['trial']);
        roles.delete('candidate');
        if (verdict === 'adopted') roles.add('candidate');
        if (verdict === 'evidence') roles.add('evidence');
        existingArt.roles = [...roles];
      }
      writeJsonAtomic(path.join(paths.batchesDir, manifest.batch_id + '.json'), manifest);
      appendJsonl(paths.runsFile, { event: 'run_updated', at: new Date().toISOString(), batch_id: manifest.batch_id, image_id: existingArt.image_id, before_verdict: before, verdict, defects, notes });
      const sync = projects.syncExperimentSample(paths, manifest.project_slug, manifest.batch_id, existingArt.image_id, { verdict, run_notes: notes, final_state: existingArt.final_state, roles: existingArt.roles || ['trial'] });
      refreshRegistryStats(paths); renderQuickref(paths);
      let learned = null;
      if (args.lessons || args.pitfalls) { try { learned = learn({ recipe_id: existingArt.recipe_id, pitfalls: args.lessons ?? args.pitfalls }); } catch (e) { learned = { ok: false, error: e?.message || String(e) }; } }
      return { ok: true, updated: true, batch_id: manifest.batch_id, image_id: existingArt.image_id, index: existingArt.index, path: existingArt.path, sidecar: existingArt.sidecar, recipe_id: existingArt.recipe_id, verdict, embedded: existingArt.embedded !== false, track_mode: projects.effectiveTrackMode(manifest, ensuredProject.project), final_state: existingArt.final_state || (verdict === 'adopted' ? 'candidate' : 'none'), experiment_id: sync, learned };
    }
    const rawRecipeId = args.recipe_id || manifest.artifacts[0]?.recipe_id;
    if (!rawRecipeId) throw new Error('recipe_id 必填，使用 sop_preflight 返回的配方 ID（探索路线可给临时 ID）');
    const recipeId = sanitizeRecipeId(rawRecipeId);
    let registry = loadRegistry(paths);
    let recipe = getRecipe(registry, recipeId);
    const nowIso = new Date().toISOString();
    if (!recipe) {
      recipe = { id: recipeId, title: args.recipe_title ? String(args.recipe_title) : `探索配方 ${recipeId}`, family: args.family ? String(args.family) : 'unknown', intent: args.intent ? String(args.intent) : 'unknown', template_id: sidecar.workflowId || null, keywords: [], status: 'documented', recipe_version: 1, notes: '由运行记录自动登记的探索配方，验证前仅作候选路线。', pitfalls: [], recommended: {}, created_at: nowIso, updated_at: nowIso };
      registry.recipes.push(recipe);
      saveRegistry(paths, registry);
    }
    const candidates = (sidecar.artifacts || []).filter((a) => typeof a?.path === 'string');
    let primary = candidates.find((a) => isSupportedImage(a.path) && fs.existsSync(a.path));
    if (!primary && sidecarPath.endsWith('.json') && fs.existsSync(sidecarPath.slice(0, -5))) primary = { path: sidecarPath.slice(0, -5) };
    if (!primary) throw new Error('未在 sidecar 中找到存在的 PNG/JPEG/WebP 产物');
    const source = assertWithin(workspaceRoot, primary.path, '产物图片');
    const sourceExt = path.extname(source).toLowerCase();
    if (!SUPPORTED_IMAGE_EXTS.includes(sourceExt)) throw new Error('当前只归档 PNG/JPEG/WebP 产物并内嵌配方: ' + sourceExt);
    const projTitle = manifest.project_title;
    const projSlug = manifest.project_slug;
    let n = Math.max(0, ...manifest.artifacts.map((a) => Number(a.index) || 0)) + 1;
    let index; let target; let canonical;
    do {
      index = pad2(n); canonical = `${manifest.batch_id}_${projSlug}_${recipeId}_${index}${sourceExt}`;
      target = path.join(path.dirname(source), canonical);
      n += 1;
    } while (fs.existsSync(target) && path.resolve(target) !== path.resolve(source));
    const pngBefore = inspectImageFile(source);
    let templateGraph = null;
    try { templateGraph = readJson(path.join(workbenchDir, sidecar.workflowId + '.json'), null); } catch {}
    const apiGraph = pngBefore.nativePrompt || templateGraph || null;
    const models = extractModels(apiGraph);
    const vars = sidecar.vars && typeof sidecar.vars === 'object' ? { ...sidecar.vars } : {};
    const imageId = `${manifest.batch_id}-${index}`;
    const runId = imageId;
    const recordedAt = new Date().toISOString();
    const recipeMeta = {
      schema: 'dsh_sop_recipe/v1', naming_version: 'v1', image_id: imageId, run_id: runId, batch_id: manifest.batch_id,
      created_at: recordedAt, generation_created_at: sidecar.createdAt || null, source: 'production',
      project: { slug: projSlug, title: projTitle },
      recipe: { id: recipeId, version: recipe.recipe_version || 1, title: recipe.title, family: recipe.family, status_at_record: recipe.status },
      workflow: { engine: 'dsh-comfyui-workbench', template_id: sidecar.workflowId || null, workflow_hash: sidecar.workflowHash || null, api_graph: apiGraph, schema_vars: (() => { try { const schema = readJson(path.join(workbenchDir, (sidecar.workflowId || '') + '.schema.json'), null); return Array.isArray(schema?.vars) ? schema.vars.map((v) => ({ name: v.name, bind: v.bind ?? null, type: v.type || null, options: v.options || null })) : null; } catch { return null; } })() },
      generation: {
        effective_vars: vars, prompt: sidecar.prompt ?? vars.prompt ?? null, negative: vars.negative ?? vars.negative_prompt ?? null,
        seed: sidecar.seed ?? vars.seed ?? vars.noise_seed ?? null, width: sidecar.width ?? null, height: sidecar.height ?? null, duration_ms: sidecar.durationMs ?? null,
        steps: vars.steps ?? null, cfg: vars.cfg ?? null, sampler_name: vars.sampler_name ?? null, scheduler: vars.scheduler ?? null, shift: vars.shift ?? null, denoise: vars.denoise ?? null,
      },
      models, input_dependencies: normalizeInputDependencies(workspaceRoot, paths, imageId, args),
      lineage: { parent_image_id: args.parent_image_id || null, change_note: args.change_note || null },
      tags: Array.isArray(sidecar.tags) ? sidecar.tags : [],
    };
    const artifactFinalState = verdict === 'adopted' ? 'candidate' : 'none';
    const artifactRoles = ['trial', ...(verdict === 'adopted' ? ['candidate'] : []), ...(verdict === 'evidence' ? ['evidence'] : [])];
    let experimentLinked = null;
    if (args.backbone_version_id) {
      // Validate explicit backbone binding before touching files.
      projects.getBackboneVersion(paths, args.backbone_version_id);
    }
    const originalSidecar = sidecarPath;
    const targetSidecar = target + '.json';
    let moved = false;
    try {
      if (path.resolve(source) !== path.resolve(target)) { fs.renameSync(source, target); moved = true; }
      const embedded = embedRecipeInImage(target, recipeMeta);
      sidecar.artifacts = Array.isArray(sidecar.artifacts) ? sidecar.artifacts : [];
      let art = sidecar.artifacts.find((a) => path.resolve(a.path) === path.resolve(source));
      if (!art) { art = { path: target }; sidecar.artifacts.push(art); }
      art.path = target; art.digest = sha256File(target, 12); art.bytes = fs.statSync(target).size; art.mime = mimeOfImage(target);
      sidecar.renamedFrom = sidecar.renamedFrom || (path.resolve(source) !== path.resolve(target) ? source : undefined);
      if (sidecar.renamedFrom === undefined) delete sidecar.renamedFrom;
      sidecar.sop = { ...(sidecar.sop || {}), schema: 'dsh_sop_recipe/v1', image_id: imageId, run_id: runId, batch_id: manifest.batch_id, recipe_id: recipeId, canonical_name: canonical, embedded: true, embedded_at: recordedAt };
      writeJsonAtomic(targetSidecar, sidecar);
      if (path.resolve(originalSidecar) !== path.resolve(targetSidecar) && fs.existsSync(originalSidecar)) fs.unlinkSync(originalSidecar);
      const entry = {
        index, image_id: imageId, run_id: runId, original_path: source, original_sidecar: originalSidecar, path: target, sidecar: targetSidecar,
        recipe_id: recipeId, verdict, defects, notes, seed: recipeMeta.generation.seed, width: recipeMeta.generation.width, height: recipeMeta.generation.height,
        recorded_at: recordedAt, updated_at: recordedAt, embedded: true, mime: mimeOfImage(target), metadata_schema: 'dsh_sop_recipe/v1', metadata_bytes: embedded.metadataBytes,
        image_sha256: sha256File(target, 64), bytes: fs.statSync(target).size, disposition: 'pending', removed_at: null,
        final_state: artifactFinalState, candidate_decision: null, roles: artifactRoles, final_source: null,
      };
      manifest.artifacts.push(entry);
      writeJsonAtomic(path.join(paths.batchesDir, manifest.batch_id + '.json'), manifest);
      experimentLinked = projects.addExperimentSampleForArtifact(paths, manifest.project_slug, args, recipeMeta, vars, entry);
      appendJsonl(paths.runsFile, { event: 'run_recorded', at: recordedAt, batch_id: manifest.batch_id, image_id: imageId, recipe_id: recipeId, verdict, defects, notes, path: target, sha256: entry.image_sha256 });
      refreshRegistryStats(paths); renderQuickref(paths);
      let learned = null;
      if (args.lessons || args.pitfalls) { try { learned = learn({ recipe_id: recipeId, pitfalls: args.lessons ?? args.pitfalls }); } catch (e) { learned = { ok: false, error: e?.message || String(e) }; } }
      return { ok: true, updated: false, batch_id: manifest.batch_id, image_id: imageId, index, path: target, sidecar: targetSidecar, recipe_id: recipeId, verdict, embedded: true, canonical_name: canonical, recipe_schema: recipeMeta.schema, track_mode: projects.effectiveTrackMode(manifest, ensuredProject.project), final_state: artifactFinalState, experiment_id: experimentLinked?.experiment_id || null, learned };
    } catch (error) {
      try { if (moved && fs.existsSync(target) && !fs.existsSync(source)) fs.renameSync(target, source); } catch {}
      throw error;
    }
  }

  function inspectImage(args = {}) {
    ensure();
    const raw = args.path || args.image;
    if (!raw) throw new Error('path 必填（图片路径）');
    const file = assertWithin(workspaceRoot, path.isAbsolute(raw) ? raw : path.resolve(workspaceRoot, raw), '图片');
    if (!fs.existsSync(file)) throw new Error('图片不存在: ' + file);
    if (!isSupportedImage(file)) throw new Error('当前只读取 PNG/JPEG/WebP 母版的内嵌配方');
    const info = inspectImageFile(file);
    if (info.recipe) {
      const r = info.recipe;
      return {
        ok: true, found: true, source: 'embedded', schema: r.schema, image_id: r.image_id, batch_id: r.batch_id, recipe_id: r.recipe?.id || null,
        recipe_title: r.recipe?.title || null, template_id: r.workflow?.template_id || null, workflow_hash: r.workflow?.workflow_hash || null,
        project: r.project || null, seed: r.generation?.seed ?? null, width: r.generation?.width ?? null, height: r.generation?.height ?? null,
        steps: r.generation?.steps ?? null, cfg: r.generation?.cfg ?? null, sampler_name: r.generation?.sampler_name ?? null, scheduler: r.generation?.scheduler ?? null,
        models: r.models || null, parameters: compactVars(r.generation?.effective_vars), prompt_excerpt: typeof r.generation?.prompt === 'string' ? r.generation.prompt.slice(0, 240) : null,
        native_metadata: { prompt: Boolean(info.nativePrompt), workflow: Boolean(info.nativeWorkflow) }, warnings: [],
      };
    }
    const sidecarFile = file + '.json';
    if (fs.existsSync(sidecarFile)) {
      const s = readJson(sidecarFile);
      return { ok: true, found: false, source: 'sidecar', legacy: true, image_id: null, recipe_id: null, template_id: s.workflowId || null, workflow_hash: s.workflowHash || null, seed: s.seed ?? null, width: s.width ?? null, height: s.height ?? null, parameters: compactVars(s.vars), native_metadata: { prompt: Boolean(info.nativePrompt), workflow: Boolean(info.nativeWorkflow) }, prompt_excerpt: typeof s.prompt === 'string' ? s.prompt.slice(0, 240) : null, warnings: ['旧图没有 dsh_sop_recipe 内嵌块；仅能依据 sidecar 摘要，缺少完整配方快照。'] };
    }
    return { ok: true, found: false, source: 'none', legacy: true, native_metadata: { prompt: Boolean(info.nativePrompt), workflow: Boolean(info.nativeWorkflow) }, warnings: ['图片没有 dsh_sop_recipe 内嵌块，也没有同名 sidecar。'] };
  }

  function prepareReplay(args = {}) {
    ensure();
    const raw = args.path || args.image;
    if (!raw) throw new Error('path 必填（PNG/JPEG/WebP 路径）');
    const file = assertWithin(workspaceRoot, path.isAbsolute(raw) ? raw : path.resolve(workspaceRoot, raw), '图片');
    if (!fs.existsSync(file)) throw new Error('图片不存在: ' + file);
    const info = inspectImageFile(file);
    const r = info.recipe;
    if (!r) throw new Error('图片缺少 dsh_sop_recipe 内嵌块，无法从图片恢复完整配方');
    const mode = String(args.mode || 'exact');
    if (!['exact', 'reuse', 'override'].includes(mode)) throw new Error('mode 必须是 exact、reuse 或 override');
    const templateId = r.workflow?.template_id;
    const t = resolveTemplate(workbenchDir, templateId);
    const vars = { ...(r.generation?.effective_vars || {}) };
    const overrides = args.overrides && typeof args.overrides === 'object' ? { ...args.overrides } : {};
    if (mode === 'exact') {
      const seedKey = 'noise_seed' in vars ? 'noise_seed' : 'seed';
      if ((vars[seedKey] === undefined || vars[seedKey] === null) && r.generation?.seed !== null && r.generation?.seed !== undefined) vars[seedKey] = r.generation.seed;
    } else {
      Object.assign(vars, overrides);
      if (mode === 'reuse') {
        const seedKey = Object.prototype.hasOwnProperty.call(vars, 'noise_seed') && !Object.prototype.hasOwnProperty.call(vars, 'seed') ? 'noise_seed' : 'seed';
        if (overrides[seedKey] === undefined) vars[seedKey] = crypto.randomInt(0, 2147483647);
      }
    }
    const warnings = [];
    const attachments = verifyInputDependencies(workspaceRoot, r.input_dependencies || []);
    for (const att of attachments) if (att.status !== 'ok') warnings.push(`附件 ${att.name}（${att.role}）状态 ${att.status}：${att.status.includes('cache') ? '已从工作区缓存恢复并通过哈希校验' : '文件缺失或哈希不匹配且无可用缓存'}`);
    const common = { recipe_id: r.recipe?.id || null, recipe_version: r.recipe?.version ?? null, image_id: r.image_id || null, template_id: templateId, workflow_hash: r.workflow?.workflow_hash || null, restored_hash: sha256File(file, 64), mode, warnings, attachments, api_graph_available: Boolean(r.workflow?.api_graph) };
    if (t.exists && !t.enabled) {
      warnings.push(`模板 ${templateId} 当前未启用。`);
      const replay = { ...common, ok: false, call: null, vars, warnings };
      throw Object.assign(new Error(warnings.join('；') || '模板不可用'), replay);
    }
    if (!t.exists) {
      warnings.push(`当前工作台缺少模板 ${templateId}；已切换为 PNG 内嵌 API graph 离线复跑；所用模型与节点类仍需在当前 ComfyUI 中可用。`);
      let changed;
      let graph;
      try {
        const check = validateApiGraph(r.workflow?.api_graph);
        if (!check.ok) throw new Error('内嵌 API graph 不可用：' + check.errors.join('；'));
        graph = structuredClone(r.workflow.api_graph);
        let schemaVars = r.workflow?.schema_vars || null;
        if (!schemaVars && templateId) { try { const schema = readJson(path.join(workbenchDir, templateId + '.schema.json'), null); if (Array.isArray(schema?.vars)) schemaVars = schema.vars.map((v) => ({ name: v.name, bind: v.bind ?? null, type: v.type || null, options: v.options || null })); } catch {} }
        changed = applyOfflineOverrides(graph, mode, overrides, schemaVars);
      } catch (error) {
        const wrapped = new Error(error?.message || String(error));
        wrapped.recipe_id = common.recipe_id; wrapped.warnings = warnings; wrapped.api_graph_available = common.api_graph_available;
        throw wrapped;
      }
      const imagePart = sanitizeSlug(r.image_id || path.basename(file, path.extname(file)), 'image');
      const replayDir = path.join(paths.replayDir, imagePart);
      ensureDir(replayDir);
      const workflowPath = path.join(replayDir, 'replay-' + sanitizeRecipeId(r.recipe?.id || 'EMBEDDED') + '.api.json');
      writeJsonAtomic(workflowPath, graph);
      const call = { workflow: { path: workflowPath }, tags: ['sop-replay', r.recipe?.id || 'unknown'] };
      warnings.push('离线复跑使用图内 api_graph 的最终参数；override 仅支持与节点输入同名的键。');
      return { ...common, ok: true, restored_from: 'embedded_api_graph', fallback: 'embedded_api_graph', workflow_path: workflowPath, call, vars: changed, warnings, models: extractModels(graph) };
    }
    if (r.workflow?.workflow_hash) warnings.push('模板 hash 与当时记录是否一致请结合 comfyui_workflow 核对。');
    const call = { workflow: { id: templateId }, vars, tags: ['sop-replay', r.recipe?.id || 'unknown'] };
    return { ...common, ok: true, restored_from: 'template', call, vars };
  }

  function cleanupBatch(args = {}) {
    ensure();
    const batchId = String(args.batch_id || '').trim();
    if (!batchId || path.basename(batchId) !== batchId) throw new Error('batch_id 必填且只能是批次 ID');
    const manifestFile = path.join(paths.batchesDir, batchId + '.json');
    if (!fs.existsSync(manifestFile)) throw new Error('批次不存在: ' + batchId);
    const manifest = readJson(manifestFile);
    if (manifest.status === 'closed') return { ok: true, already_closed: true, batch_id: batchId, cleanup: manifest.cleanup };
    const owningProject = projects.loadProject(paths, manifest.project_slug);
    const trackMode = projects.effectiveTrackMode(manifest, owningProject);
    if (trackMode === 'data_test') {
      // Data-test batches keep raw artifacts in place until the project is
      // explicitly closed; project close moves only non-final raw trials out.
      const at = new Date().toISOString();
      const kept = [];
      for (const art of manifest.artifacts || []) {
        if (['quarantined', 'deleted'].includes(art.disposition)) continue;
        art.disposition = 'kept';
        art.kept_at = at;
        art.kept_by_data_test_deferred = true;
        const state = art.final_state || (art.verdict === 'adopted' ? 'candidate' : 'none');
        if (state === 'none' && art.verdict === 'adopted') art.final_state = 'candidate';
        kept.push({ index: art.index, path: art.path, verdict: art.verdict, final_state: art.final_state || 'none' });
      }
      manifest.status = 'closed'; manifest.closed_at = at;
      manifest.cleanup = { at, keep_mode: 'data_test_deferred', kept, quarantined: [], deleted: [], missing: [], quarantine_dir: null, permanent: false, recovered_bytes: 0, deferred_to_project_close: true };
      writeJsonAtomic(manifestFile, manifest);
      appendJsonl(paths.runsFile, { event: 'batch_cleaned', at, batch_id: batchId, keep_list: null, kept: kept.map((x) => x.index), quarantined: [], deleted: 0, quarantine_dir: null, deferred_to_project_close: true, track_mode: 'data_test' });
      refreshRegistryStats(paths); renderQuickref(paths);
      return { ok: true, batch_id: batchId, status: 'closed', kept, quarantined: [], deleted: [], missing: [], quarantine_dir: null, recovered_bytes: 0, deferred_to_project_close: true };
    }
    const explicitKeep = Array.isArray(args.keep) ? new Set(args.keep.map((x) => pad2(String(x).trim()))) : null;
    const permanent = args.permanent === true;
    const stamp = formatLocalStamp(new Date());
    const qBatchDir = path.join(quarantineDir, batchId, stamp);
    const kept = []; const quarantined = []; const deleted = []; const missing = [];
    const moveFile = (src) => {
      const dest = path.join(qBatchDir, path.basename(src));
      ensureDir(qBatchDir);
      try { fs.renameSync(src, dest); }
      catch (error) { if (error?.code === 'EXDEV') { fs.copyFileSync(src, dest); fs.unlinkSync(src); } else throw error; }
      return dest;
    };
    for (const art of manifest.artifacts || []) {
      const state = art.final_state || (art.verdict === 'adopted' ? 'candidate' : 'none');
      const keep = explicitKeep ? explicitKeep.has(art.index) : (['adopted', 'kept', 'evidence'].includes(art.verdict) || state === 'final' || state === 'candidate');
      if (keep) { art.disposition = 'kept'; art.kept_at = new Date().toISOString(); if (explicitKeep) art.kept_by_keep_list = true; kept.push({ index: art.index, path: art.path, verdict: art.verdict }); continue; }
      const movedOne = { index: art.index, image: art.path, sidecar: art.sidecar, bytes: 0 };
      if (!fs.existsSync(art.path)) missing.push({ index: art.index, path: art.path });
      else {
        assertWithin(workspaceRoot, art.path, '待清理图片');
        movedOne.bytes += fs.statSync(art.path).size;
        if (permanent) { fs.unlinkSync(art.path); deleted.push(art.path); art.disposition = 'deleted'; }
        else { art.quarantine_path = moveFile(art.path); quarantined.push({ index: art.index, from: art.path, to: art.quarantine_path, bytes: movedOne.bytes }); art.disposition = 'quarantined'; }
      }
      if (art.sidecar && fs.existsSync(art.sidecar)) {
        assertWithin(workspaceRoot, art.sidecar, '待清理 sidecar');
        movedOne.bytes += fs.statSync(art.sidecar).size;
        if (permanent) { fs.unlinkSync(art.sidecar); }
        else { const qs = moveFile(art.sidecar); if (!art.quarantine_path) art.quarantine_path = qs; }
      }
      art.removed_at = new Date().toISOString(); art.permanent_deleted = permanent;
    }
    manifest.status = 'closed'; manifest.closed_at = new Date().toISOString();
    manifest.cleanup = { at: manifest.closed_at, keep_mode: explicitKeep ? 'explicit' : 'verdict', kept, quarantined, deleted, missing, quarantine_dir: permanent ? null : qBatchDir, permanent, recovered_bytes: [...quarantined, ...deleted].reduce((sum, x) => sum + (x.bytes || 0), 0) };
    writeJsonAtomic(manifestFile, manifest);
    appendJsonl(paths.runsFile, { event: 'batch_cleaned', at: manifest.closed_at, batch_id: batchId, keep_list: explicitKeep ? [...explicitKeep] : null, kept: kept.map((x) => x.index), quarantined: quarantined.map((x) => x.index), deleted: deleted.length, quarantine_dir: manifest.cleanup.quarantine_dir });
    refreshRegistryStats(paths); renderQuickref(paths);
    return { ok: true, batch_id: batchId, status: 'closed', kept, quarantined, deleted, missing, quarantine_dir: manifest.cleanup.quarantine_dir, recovered_bytes: manifest.cleanup.recovered_bytes };
  }

  function registeredQuarantineFiles() {
    const manifests = listBatchManifests(paths.batchesDir);
    const files = [];
    const seen = new Set();
    const add = (filePath, meta) => {
      if (typeof filePath !== 'string' || !filePath) return;
      const resolved = path.resolve(filePath);
      if (seen.has(resolved)) return;
      try {
        assertWithin(quarantineDir, resolved, '隔离区文件');
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) return;
        seen.add(resolved);
        files.push({ path: resolved, bytes: stat.size, mtimeMs: stat.mtimeMs, age_ms: Math.max(0, Date.now() - stat.mtimeMs), ...meta });
      } catch {}
    };
    for (const { manifest } of manifests) {
      for (const q of manifest.cleanup?.quarantined || []) {
        add(q?.to, { batch_id: manifest.batch_id, kind: 'image' });
        add(String(q?.to || '') + '.json', { batch_id: manifest.batch_id, kind: 'sidecar' });
      }
    }
    return { files, manifests };
  }

  function quarantineStats() {
    const { files } = registeredQuarantineFiles();
    const batches = new Set(files.map((f) => f.batch_id));
    const bytes = files.reduce((sum, f) => sum + f.bytes, 0);
    const oldest = files.slice().sort((a, b) => a.mtimeMs - b.mtimeMs)[0] || null;
    return {
      batches: batches.size, files: files.length, bytes,
      oldest_file: oldest ? oldest.path : null,
      oldest_at: oldest ? new Date(oldest.mtimeMs).toISOString() : null,
      oldest_age_days: oldest ? Number((oldest.age_ms / 86400000).toFixed(3)) : null,
      quarantine_dir: quarantineDir,
    };
  }

  function pruneQuarantine(args = {}) {
    ensure();
    const hasAge = args.older_than_days !== undefined && args.older_than_days !== null && args.older_than_days !== '';
    const hasMax = args.max_bytes !== undefined && args.max_bytes !== null && args.max_bytes !== '';
    if (!hasAge && !hasMax) throw new Error('需要 older_than_days 或 max_bytes 至少一项清理条件');
    const ageDays = hasAge ? Number(args.older_than_days) : null;
    const maxBytes = hasMax ? Number(args.max_bytes) : null;
    if (hasAge && (!Number.isFinite(ageDays) || ageDays < 0)) throw new Error('older_than_days 必须是非负数字');
    if (hasMax && (!Number.isFinite(maxBytes) || maxBytes < 0)) throw new Error('max_bytes 必须是非负数字');
    const dryRun = args.dry_run === true;
    const { files } = registeredQuarantineFiles();
    const selected = new Map();
    if (hasAge) {
      const thresholdMs = ageDays * 86400000;
      for (const f of files) if (f.age_ms >= thresholdMs) selected.set(f.path, f);
    }
    if (hasMax) {
      const remaining = files.filter((f) => !selected.has(f.path)).sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
      let remainingBytes = remaining.reduce((sum, f) => sum + f.bytes, 0);
      for (const f of remaining) {
        if (remainingBytes <= maxBytes) break;
        selected.set(f.path, f);
        remainingBytes -= f.bytes;
      }
    }
    const candidates = [...selected.values()].sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path)).map((f) => ({ path: f.path, bytes: f.bytes, batch_id: f.batch_id, kind: f.kind, age_days: Number((f.age_ms / 86400000).toFixed(3)) }));
    const deleted = [];
    const at = new Date().toISOString();
    if (!dryRun && candidates.length > 0) {
      for (const f of [...selected.values()]) {
        assertWithin(quarantineDir, f.path, '隔离区文件');
        if (!fs.existsSync(f.path)) continue;
        const stat = fs.statSync(f.path);
        if (!stat.isFile()) continue;
        fs.unlinkSync(f.path);
        deleted.push({ path: f.path, bytes: stat.size, batch_id: f.batch_id, kind: f.kind });
        let dir = path.dirname(f.path);
        while (dir !== quarantineDir && isWithin(quarantineDir, dir)) {
          try { if (fs.readdirSync(dir).length > 0) break; fs.rmdirSync(dir); dir = path.dirname(dir); } catch { break; }
        }
      }
      const criteria = { older_than_days: ageDays, max_bytes: maxBytes };
      for (const { file, manifest } of listBatchManifests(paths.batchesDir)) {
        const mine = deleted.filter((d) => d.batch_id === manifest.batch_id);
        if (mine.length === 0) continue;
        manifest.cleanup = manifest.cleanup || {};
        manifest.cleanup.prunes = [...(manifest.cleanup.prunes || []), { at, files: mine.map((d) => d.path), bytes: mine.reduce((s, d) => s + d.bytes, 0), criteria }];
        writeJsonAtomic(file, manifest);
      }
      appendJsonl(paths.runsFile, { event: 'quarantine_pruned', at, dry_run: false, criteria, files: deleted.map((d) => d.path), bytes: deleted.reduce((s, d) => s + d.bytes, 0) });
    }
    const deletedSet = new Set(deleted.map((d) => d.path));
    const remainingFiles = files.filter((f) => !deletedSet.has(f.path));
    return {
      ok: true, dry_run: dryRun, criteria: { older_than_days: ageDays, max_bytes: maxBytes },
      candidates, deleted, deleted_bytes: deleted.reduce((s, d) => s + d.bytes, 0),
      remaining: { files: remainingFiles.length, bytes: remainingFiles.reduce((s, f) => s + f.bytes, 0) },
      quarantine_dir: quarantineDir,
    };
  }

  function readMaintenanceConfig() {
    ensure();
    const cfg = readJson(paths.configFile, null) || {};
    const ap = cfg.auto_prune && typeof cfg.auto_prune === 'object' ? cfg.auto_prune : {};
    const tq = cfg.trial_quarantine && typeof cfg.trial_quarantine === 'object' ? cfg.trial_quarantine : {};
    const retainDays = Number(tq.retain_days ?? cfg.trial_retention_days);
    const evidenceMax = Number(cfg.evidence_max);
    const evidenceMaxSide = Number(cfg.evidence_max_side);
    const testLimitMb = Number(cfg.test_data_soft_limit_mb);
    return {
      schema: 'dsh_sop_config/v1', ...cfg,
      auto_prune: { enabled: ap.enabled === true, older_than_days: Number.isFinite(Number(ap.older_than_days)) ? Number(ap.older_than_days) : 30, max_bytes: ap.max_bytes === null || ap.max_bytes === undefined || ap.max_bytes === '' ? null : Number(ap.max_bytes), min_interval_minutes: Number.isFinite(Number(ap.min_interval_minutes)) ? Number(ap.min_interval_minutes) : 60 },
      open_warn_days: Number.isFinite(Number(cfg.open_warn_days)) ? Number(cfg.open_warn_days) : 7,
      evidence_max: Number.isFinite(evidenceMax) && evidenceMax > 0 ? Math.trunc(evidenceMax) : 20,
      evidence_max_side: Number.isFinite(evidenceMaxSide) && evidenceMaxSide >= 64 ? Math.trunc(evidenceMaxSide) : 1600,
      trial_retention_days: Number.isFinite(retainDays) && retainDays >= 0 ? retainDays : 7,
      trial_quarantine: { enabled: tq.enabled !== false, retain_days: Number.isFinite(retainDays) && retainDays >= 0 ? retainDays : 7, min_interval_minutes: Number.isFinite(Number(tq.min_interval_minutes)) ? Math.max(0, Number(tq.min_interval_minutes)) : 60 },
      test_data_soft_limit_mb: Number.isFinite(testLimitMb) && testLimitMb > 0 ? testLimitMb : 500,
    };
  }

  function maintenance(args = {}) {
    ensure();
    const cfg = readMaintenanceConfig();
    const ap = cfg.auto_prune;
    const tq = cfg.trial_quarantine;
    const enabled = args.force === true || ap.enabled === true;
    const trialStats = tq.enabled ? projects.trialQuarantineStats(paths) : null;
    const trialDue = Boolean(tq.enabled && trialStats && trialStats.due_count > 0);
    if (!enabled && !trialDue) return { ok: true, skipped: true, reason: 'auto_prune_disabled', config_file: paths.configFile, auto_prune: ap };
    let prune = null; let older = null; let maxBytes = null;
    if (enabled) {
      older = args.older_than_days !== undefined ? Number(args.older_than_days) : ap.older_than_days;
      maxBytes = args.max_bytes !== undefined ? Number(args.max_bytes) : ap.max_bytes;
      prune = pruneQuarantine({ older_than_days: older, ...(maxBytes !== null && maxBytes !== undefined ? { max_bytes: maxBytes } : {}), dry_run: args.dry_run === true });
    }
    const trialPrune = trialDue || (enabled && args.force === true) ? projects.pruneExpiredProjectTrials(paths, { dry_run: args.dry_run === true }) : { ok: true, dry_run: args.dry_run === true, candidates: [], deleted: [], deleted_bytes: 0 };
    const at = new Date().toISOString();
    if (args.dry_run !== true) {
      cfg.last_maintenance_at = at; writeJsonAtomic(paths.configFile, cfg);
      appendJsonl(paths.runsFile, { event: 'maintenance_run', at, auto_prune: enabled ? { older_than_days: older, max_bytes: maxBytes } : null, deleted: prune?.deleted.length || 0, deleted_bytes: prune?.deleted_bytes || 0, trial_deleted: trialPrune.deleted.length, trial_deleted_bytes: trialPrune.deleted_bytes });
    }
    return { ok: true, skipped: false, at, auto_prune: enabled ? { older_than_days: older, max_bytes: maxBytes } : null, prune, trial_quarantine: { retain_days: cfg.trial_retention_days, due_count: trialStats?.due_count || 0 }, trial_prune: trialPrune };
  }

  function maybeAutoMaintenance() {
    ensure();
    const cfg = readMaintenanceConfig();
    const last = cfg.last_maintenance_at ? new Date(cfg.last_maintenance_at).getTime() : 0;
    const elapsed = Date.now() - last;
    const apIntervalElapsed = elapsed >= cfg.auto_prune.min_interval_minutes * 60000;
    const tqIntervalElapsed = elapsed >= cfg.trial_quarantine.min_interval_minutes * 60000;
    const tqStats = cfg.trial_quarantine.enabled ? projects.trialQuarantineStats(paths) : null;
    const trialDue = Boolean(cfg.trial_quarantine.enabled && tqStats && tqStats.due_count > 0);
    const runGeneral = cfg.auto_prune.enabled && apIntervalElapsed;
    const runTrial = trialDue && tqIntervalElapsed;
    if (!runGeneral && !runTrial) {
      if (!cfg.auto_prune.enabled && !trialDue) return { ok: true, skipped: true, reason: 'auto_prune_disabled' };
      return { ok: true, skipped: true, reason: 'interval_not_elapsed', last_maintenance_at: cfg.last_maintenance_at || null };
    }
    return maintenance({ dry_run: false });
  }

  function checkWorkspace(options = {}) {
    ensure();
    const { registry, open } = refreshRegistryStats(paths);
    const issues = [];
    for (const r of registry.recipes) {
      if (r.status === 'deprecated') continue;
      const t = resolveTemplate(workbenchDir, r.template_id);
      if (!t.exists) issues.push({ severity: 'error', code: 'template_missing', recipe_id: r.id, template_id: r.template_id });
      else if (!t.enabled) issues.push({ severity: 'error', code: 'template_disabled', recipe_id: r.id, template_id: r.template_id });
    }
    const manifests = listBatchManifests(paths.batchesDir);
    let openBatches = 0; let artifacts = 0; let missingArtifacts = 0;
    const openWarnDays = Number.isFinite(Number(options.open_warn_days)) ? Math.max(0, Number(options.open_warn_days)) : 7;
    const nowMs = Date.now();
    const staleOpen = [];
    for (const { manifest } of manifests) {
      if (manifest.status !== 'closed') {
        openBatches += 1;
        const createdMs = new Date(manifest.created_at || nowMs).getTime();
        const ageDays = Number.isFinite(createdMs) ? Math.max(0, (nowMs - createdMs) / 86400000) : 0;
        if (ageDays >= openWarnDays) {
          staleOpen.push({ batch_id: manifest.batch_id, created_at: manifest.created_at || null, age_days: Number(ageDays.toFixed(2)), project_slug: manifest.project_slug || null });
          issues.push({ severity: 'warn', code: 'open_batch_stale', batch_id: manifest.batch_id, age_days: Number(ageDays.toFixed(2)) });
        }
      }
      for (const art of manifest.artifacts || []) {
        artifacts += 1;
        if (!['quarantined', 'deleted'].includes(art.disposition) && !fs.existsSync(art.path)) { missingArtifacts += 1; issues.push({ severity: 'warn', code: 'artifact_missing', batch_id: manifest.batch_id, image_id: art.image_id, path: art.path }); }
      }
    }
    const quarantine = quarantineStats();
    const trialQuarantine = projects.trialQuarantineStats(paths);
    const backbones = projects.listBackbones(paths);
    const testData = projects.listTestData(paths);
    for (const td of testData) if (td.over_soft_limit) issues.push({ severity: 'warn', code: 'test_data_soft_limit', family: td.family, bytes: td.bytes, message: td.warnings[0] || '测试数据超过软阈值' });
    const projectList = projects.listProjects(paths);
    const openProjects = projectList.filter((p) => p.status !== 'closed').length;
    renderQuickref(paths, registry);
    return { ok: issues.filter((i) => i.severity === 'error').length === 0, generated_at: new Date().toISOString(), workspace_root: workspaceRoot, workbench_dir: workbenchDir, registry_file: paths.registryFile, runs_file: paths.runsFile, quickref_file: paths.quickrefFile, recipes: registry.recipes.length, active_recipes: registry.recipes.filter((r) => r.status !== 'deprecated').length, batches: manifests.length, open_batches: openBatches, stale_open_batches: staleOpen, artifacts, missing_artifacts: missingArtifacts, quarantine, trial_quarantine: trialQuarantine, projects: { total: projectList.length, open: openProjects, closed: projectList.length - openProjects }, backbones: backbones.length, test_data: testData, issues };
  }

  function listBatches() {
    ensure();
    return listBatchManifests(paths.batchesDir).map(({ manifest }) => ({ batch_id: manifest.batch_id, project_slug: manifest.project_slug, status: manifest.status, created_at: manifest.created_at, artifacts: (manifest.artifacts || []).map((a) => ({ index: a.index, image_id: a.image_id, recipe_id: a.recipe_id, verdict: a.verdict, path: a.path, disposition: a.disposition, defects: a.defects || [], notes: a.notes || '' })) }));
  }

  function research(args = {}) {
    return researchStatus(paths);
  }
  function researchAdd(args = {}) {
    ensure();
    const data = loadDirections(paths);
    const id = String(args.id || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) throw new Error('id 必填，需为 1-32 位小写字母/数字/连字符');
    if (data.directions.some((d) => d.id === id)) throw new Error('研究方向已存在: ' + id);
    const stagesInput = Array.isArray(args.stages) && args.stages.length > 0 ? args.stages : null;
    const primaryRecipeId = args.recipe_id || stagesInput?.[0]?.recipe_id;
    if (!primaryRecipeId) throw new Error('recipe_id 必填，且必须指向 candidate 或 reusable 已验证配方');
    const registry = loadRegistry(paths);
    const recipe = registry.recipes.find((r) => r.id === String(primaryRecipeId));
    if (!recipe) throw new Error('配方不存在: ' + primaryRecipeId);
    if (!['candidate', 'reusable'].includes(recipe.status)) throw new Error(`配方 ${recipe.id} 尚未实证（当前 ${recipe.status}），L1 只允许 candidate/reusable`);
    const grid = args.grid && typeof args.grid === 'object' ? args.grid : {};
    expandGrid(grid);
    let stages = null;
    if (stagesInput) {
      stages = stagesInput.map((stage, idx) => {
        if (!stage || typeof stage !== 'object') throw new Error(`stages[${idx}] 必须是对象`);
        const stageRecipeId = stage.recipe_id || (idx === 0 ? primaryRecipeId : null);
        if (!stageRecipeId) throw new Error(`stages[${idx}].recipe_id 必填`);
        const stageGrid = stage.grid && typeof stage.grid === 'object' ? stage.grid : {};
        expandGrid(stageGrid);
        return { ...stage, name: String(stage.name || `stage-${idx + 1}`), recipe_id: stageRecipeId, grid: stageGrid, base_vars: stage.base_vars && typeof stage.base_vars === 'object' ? { ...stage.base_vars } : {} };
      });
    }
    const now = new Date().toISOString();
    const direction = {
      id, title: String(args.title || id), status: 'queued', recipe_id: recipe.id,
      template_id: String(args.template_id || recipe.template_id || ''),
      base_vars: args.base_vars && typeof args.base_vars === 'object' ? { ...args.base_vars } : {},
      grid, budget: args.budget && typeof args.budget === 'object' ? { ...args.budget } : {},
      ...(stages ? { stages } : {}),
      notes: String(args.notes || ''), created_at: now, updated_at: now, started_at: null,
      best_score: null, no_improve_count: 0,
    };
    if (!direction.template_id) throw new Error('template_id 不能为空');
    data.directions.push(direction);
    saveDirections(paths, data);
    return { ok: true, direction: direction };
  }

  // ── Interactively-grade & panel support (v0.5.0) ──────────────────────────
  // Update one artifact's verdict / notes while its batch is still open. The
  // same ledger file, runs.jsonl audit trail and registry statistics are used
  // as the tool path, so the sidebar and the tools never diverge.
  function setVerdict(args = {}) {
    ensure();
    const batchId = String(args.batch_id || '').trim();
    if (!batchId || path.basename(batchId) !== batchId) throw new Error('batch_id 必填且只能是批次 ID');
    const manifestFile = path.join(paths.batchesDir, batchId + '.json');
    if (!fs.existsSync(manifestFile)) throw new Error('批次不存在: ' + batchId);
    const manifest = readJson(manifestFile);
    if (manifest.status === 'closed') throw new Error('批次已收口，不能再修改 verdict: ' + batchId);
    const rawIndex = args.index !== undefined && args.index !== null ? pad2(String(args.index).trim()) : null;
    const imageId = args.image_id !== undefined && args.image_id !== null ? String(args.image_id).trim() : null;
    const art = (manifest.artifacts || []).find((a) => (rawIndex && a.index === rawIndex) || (imageId && (a.image_id === imageId || a.index === imageId || pad2(imageId) === a.index)));
    if (!art) throw new Error('批次内找不到产物: ' + String(args.index ?? args.image_id ?? ''));
    if (['quarantined', 'deleted'].includes(art.disposition)) throw new Error('产物已移出工作区，不能修改 verdict: ' + art.image_id);
    const verdict = normalizeVerdict(args.verdict);
    art.verdict = verdict;
    if (Array.isArray(args.defects)) art.defects = args.defects.map(String);
    if (args.notes !== undefined) art.notes = String(args.notes ?? '');
    const wasFinal = art.final_state === 'final' || (!art.final_state && (art.roles || []).includes('final'));
    if (!wasFinal) {
      art.final_state = verdict === 'adopted' ? 'candidate' : 'none';
    }
    const roles = new Set(Array.isArray(art.roles) ? art.roles : ['trial']);
    roles.delete('candidate');
    if (art.final_state === 'candidate') roles.add('candidate');
    if (verdict === 'evidence') roles.add('evidence');
    art.roles = [...roles];
    art.updated_at = new Date().toISOString();
    writeJsonAtomic(manifestFile, manifest);
    appendJsonl(paths.runsFile, { event: 'verdict_updated', at: art.updated_at, batch_id: batchId, image_id: art.image_id, index: art.index, verdict, via: String(args.via || 'tool') });
    const linked = projects.syncExperimentSample(paths, manifest.project_slug, batchId, art.image_id, { verdict, run_notes: art.notes || '', final_state: art.final_state, roles: art.roles });
    refreshRegistryStats(paths); renderQuickref(paths);
    return { ok: true, batch_id: batchId, image_id: art.image_id, index: art.index, verdict, notes: art.notes || '', defects: art.defects || [], updated_at: art.updated_at, final_state: art.final_state, experiment_id: linked };
  }

  // Resolve a registered artifact to its on-disk image for the sidebar preview.
  // Only manifest-registered, still-present files inside the workspace qualify.
  function resolveArtifactImage(args = {}) {
    ensure();
    const batchId = String(args.batch_id || '').trim();
    if (!batchId || path.basename(batchId) !== batchId) throw new Error('batch_id 非法');
    const manifestFile = path.join(paths.batchesDir, batchId + '.json');
    if (!fs.existsSync(manifestFile)) throw new Error('批次不存在: ' + batchId);
    const manifest = readJson(manifestFile);
    const key = String(args.image_id || '').trim();
    if (!key) throw new Error('image_id 必填');
    const art = (manifest.artifacts || []).find((a) => a.image_id === key || a.index === key || pad2(key) === a.index);
    if (!art) throw new Error('产物不存在: ' + key);
    if (['quarantined', 'deleted'].includes(art.disposition)) throw new Error('产物已移出工作区');
    assertWithin(workspaceRoot, art.path, '产物图片');
    if (!fs.existsSync(art.path) || !fs.statSync(art.path).isFile()) throw new Error('产物图片文件不存在');
    return { path: art.path, mime: art.mime || mimeOfImage(art.path), bytes: fs.statSync(art.path).size };
  }

  // Everything the interactive sidebar needs to render without touching disk.
  // Returns workspace-relative paths only; absolute paths stay on the host.
  function panelState() {
    ensure();
    const registry = loadRegistry(paths);
    const manifests = listBatchManifests(paths.batchesDir).map(({ manifest }) => manifest);
    const cfg = readMaintenanceConfig();
    const q = quarantineStats();
    const { files: qFiles } = registeredQuarantineFiles();
    const research = researchStatus(paths);
    const rel = (p) => path.relative(workspaceRoot, p).replace(/\\/g, '/');
    const relQ = (p) => path.relative(quarantineDir, p).replace(/\\/g, '/');
    const nowMs = Date.now();
    const issues = [];
    const recipes = registry.recipes.map((r) => {
      const t = resolveTemplate(workbenchDir, r.template_id);
      if (r.status !== 'deprecated') {
        if (!t.exists) issues.push({ severity: 'error', code: 'template_missing', recipe_id: r.id, message: `配方 ${r.id} 的模板 ${r.template_id} 不存在` });
        else if (!t.enabled) issues.push({ severity: 'error', code: 'template_disabled', recipe_id: r.id, message: `配方 ${r.id} 的模板 ${r.template_id} 已停用` });
      }
      return { id: r.id, title: r.title || r.id, status: r.status, template_id: r.template_id, template_exists: t.exists, template_enabled: t.enabled, stats: r.stats || {}, notes: r.notes || '' };
    });
    let missingArtifacts = 0; let staleOpen = 0; let artifactsTotal = 0; let adoptedCount = 0;
    const batches = manifests.map((m) => {
      const open = m.status !== 'closed';
      const createdMs = new Date(m.created_at || nowMs).getTime();
      const ageDays = open && Number.isFinite(createdMs) ? Math.max(0, (nowMs - createdMs) / 86400000) : null;
      if (open && ageDays !== null && ageDays >= cfg.open_warn_days) {
        staleOpen += 1;
        issues.push({ severity: 'warn', code: 'open_batch_stale', batch_id: m.batch_id, message: `批次 ${m.batch_id} 已打开 ${ageDays.toFixed(1)} 天未收口` });
      }
      const artifacts = (m.artifacts || []).map((a) => {
        artifactsTotal += 1;
        const exists = typeof a.path === 'string' && fs.existsSync(a.path);
        const removed = ['quarantined', 'deleted'].includes(a.disposition);
        if (!removed && !exists) {
          missingArtifacts += 1;
          issues.push({ severity: 'warn', code: 'artifact_missing', batch_id: m.batch_id, image_id: a.image_id, message: `批次 ${m.batch_id} 的产物 ${a.image_id} 文件缺失` });
        }
        if (exists && !removed && a.verdict === 'adopted') adoptedCount += 1;
        const version = String(a.image_sha256 || a.updated_at || '').slice(0, 16);
        return {
          index: a.index, image_id: a.image_id, recipe_id: a.recipe_id, verdict: a.verdict || 'pending',
          notes: a.notes || '', defects: a.defects || [], seed: a.seed ?? null, width: a.width ?? null, height: a.height ?? null,
          disposition: a.disposition || 'pending', exists, bytes: exists ? fs.statSync(a.path).size : (a.bytes || null),
          file: typeof a.path === 'string' ? rel(a.path) : null,
          recorded_at: a.recorded_at || null, updated_at: a.updated_at || null,
          preview_url: exists && !removed ? `/plugins/comfyui-sop/image?batch_id=${encodeURIComponent(m.batch_id)}&image_id=${encodeURIComponent(a.image_id)}&v=${encodeURIComponent(version)}` : null,
        };
      });
      const c = m.cleanup || null;
      return {
        batch_id: m.batch_id, project_slug: m.project_slug || '', project_title: m.project_title || null,
        status: open ? 'open' : 'closed', created_at: m.created_at || null, closed_at: m.closed_at || null,
        age_days: ageDays === null ? null : Number(ageDays.toFixed(2)),
        artifacts,
        cleanup: c ? {
          at: c.at || m.closed_at || null, keep_mode: c.keep_mode || 'verdict',
          kept: (c.kept || []).map((k) => k.index), quarantined_count: (c.quarantined || []).length,
          deleted_count: (c.deleted || []).length, missing_count: (c.missing || []).length,
          permanent: !!c.permanent, recovered_bytes: c.recovered_bytes || 0,
          quarantine_dir: c.quarantine_dir ? relQ(c.quarantine_dir) : null,
        } : null,
      };
    }).sort((a, b) => (Number(a.status === 'closed') - Number(b.status === 'closed')) || String(b.created_at || '').localeCompare(String(a.created_at || '')));
    const qFilesOut = qFiles.map((f) => ({
      path: relQ(f.path), batch_id: f.batch_id, kind: f.kind, bytes: f.bytes,
      age_days: Number((f.age_ms / 86400000).toFixed(2)), mtime: new Date(f.mtimeMs).toISOString(),
    })).sort((a, b) => String(a.mtime).localeCompare(String(b.mtime)));
    const openBatches = batches.filter((b) => b.status !== 'closed').length;
    const toPanelUrl = (m, a) => `/plugins/comfyui-sop/image?batch_id=${encodeURIComponent(m.batch_id)}&image_id=${encodeURIComponent(a.image_id)}&v=${encodeURIComponent(String(a.image_sha256 || a.updated_at || '').slice(0, 16))}`;
    const projectsView = projects.listProjects(paths).map((p) => {
      const ov = projects.projectOverview(paths, p);
      const conv = (a) => {
        const { path: absPath, sidecar, quarantine_path, ...rest } = a;
        return {
          ...rest, file: typeof absPath === 'string' ? rel(absPath) : null,
          preview_url: a.exists && a.active && absPath ? `/plugins/comfyui-sop/image?batch_id=${encodeURIComponent(a.batch_id)}&image_id=${encodeURIComponent(a.image_id)}&v=${encodeURIComponent(String(a.sha256 || a.updated_at || '').slice(0, 16))}` : null,
        };
      };
      const summary = ov.summary ? {
        ...ov.summary,
        evidence: (ov.summary.evidence || []).map((e) => ({ ...e, preview_url: `/plugins/comfyui-sop/evidence?project_id=${encodeURIComponent(p.id)}&name=${encodeURIComponent(e.preview_name)}&v=${encodeURIComponent(String(e.bytes || 0))}` })),
      } : null;
      return {
        ...ov, summary,
        candidates: ov.candidates.map(conv), finals: ov.finals.map(conv), artifacts: ov.artifacts.map(conv),
      };
    });
    const trialQ = projects.trialQuarantineStats(paths);
    const trialQuarantineView = {
      ...trialQ,
      items: trialQ.items.map((it) => ({ ...it, paths: it.paths.map((p) => relQ(p)), image_path: relQ(it.image_path), sidecar_path: relQ(it.sidecar_path) })),
    };
    const backbonesView = projects.listBackbones(paths);
    const testDataView = projects.listTestData(paths);
    const projectsCounts = projects.listProjects(paths);
    const unregisteredProjects = projects.listUnregisteredProjects(paths);
    return {
      ok: true, generated_at: new Date().toISOString(), workspace_root: workspaceRoot,
      health: { ok: !issues.some((i) => i.severity === 'error'), issues, missing_artifacts: missingArtifacts, stale_open_batches: staleOpen, template_errors: issues.filter((i) => i.severity === 'error').length },
      counts: {
        recipes: recipes.length, active_recipes: recipes.filter((r) => r.status !== 'deprecated').length,
        batches: batches.length, open_batches: openBatches, artifacts: artifactsTotal, adopted: adoptedCount,
        quarantine_files: q.files, quarantine_bytes: q.bytes, research_directions: research.directions.length,
        projects: projectsView.length, open_projects: projectsView.filter((p) => p.status !== 'closed').length,
        backbones: backbonesView.length, trial_quarantine_pending: trialQuarantineView.pending_count, trial_quarantine_due: trialQuarantineView.due_count,
        unregistered_projects: unregisteredProjects.length, unregistered_project_batches: unregisteredProjects.reduce((n, g) => n + g.batches, 0),
      },
      recipes, batches, research: research.directions,
      projects: projectsView, unregistered_projects: unregisteredProjects, backbones: backbonesView, test_data: testDataView,
      trial_quarantine: trialQuarantineView,
      quarantine: {
        batches: q.batches, files: q.files, bytes: q.bytes, quarantine_dir: quarantineDir,
        oldest_at: q.oldest_at, oldest_age_days: q.oldest_age_days, registered: qFilesOut,
      },
      config: { auto_prune: cfg.auto_prune, open_warn_days: cfg.open_warn_days, last_maintenance_at: cfg.last_maintenance_at || null, config_file: rel(paths.configFile), trial_quarantine: cfg.trial_quarantine, trial_retention_days: cfg.trial_retention_days, evidence_max: cfg.evidence_max, evidence_max_side: cfg.evidence_max_side, test_data_soft_limit_mb: cfg.test_data_soft_limit_mb },
    };
  }

  function renderPanel() {
    ensure();
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const registry = loadRegistry(paths);
    const manifests = listBatchManifests(paths.batchesDir).map(({ manifest }) => manifest);
    const q = quarantineStats();
    const research = researchStatus(paths);
    const openBatches = manifests.filter((m) => m.status !== 'closed');
    const adopted = manifests.flatMap((m) => (m.artifacts || []).filter((a) => a.verdict === 'adopted').map((a) => ({ ...a, batch_id: m.batch_id })));
    const rowsRecipes = registry.recipes.map((r) => `<tr><td>${esc(r.id)}</td><td>${esc(r.title)}</td><td>${esc(r.status)}</td><td>${esc(r.template_id)}</td><td>${esc(r.stats?.adopted ?? 0)}</td></tr>`).join('');
    const rowsBatches = manifests.slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 30).map((m) => `<tr><td>${esc(m.batch_id)}</td><td>${esc(m.project_slug)}</td><td>${esc(m.status)}</td><td>${(m.artifacts || []).length}</td><td>${esc(m.created_at)}</td></tr>`).join('');
    const rowsResearch = research.directions.map((d) => `<tr><td>${esc(d.id)}</td><td>${esc(d.title)}</td><td>${esc(d.status)}</td><td>${esc(d.mode)}</td><td>${d.planned_runs}/${d.grid_points}</td><td>${esc(d.best_score ?? '-')}</td></tr>`).join('') || '<tr><td colspan="6">暂无研究方向</td></tr>';
    const rowsAdopted = adopted.slice(-20).reverse().map((a) => `<tr><td>${esc(a.batch_id)}</td><td>${esc(a.recipe_id)}</td><td><a href="../../${esc(String(a.path).replace(/\\/g, '/').replace(workspaceRoot.replace(/\\/g, '/') + '/', ''))}">${esc(path.basename(a.path || ''))}</a></td><td>${esc(a.seed)}</td></tr>`).join('') || '<tr><td colspan="4">暂无采用图</td></tr>';
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ComfyUI SOP 面板</title><style>body{font-family:system-ui,'Segoe UI',sans-serif;margin:0;background:#111417;color:#e6edf3}main{max-width:1100px;margin:auto;padding:20px}h1{font-size:22px}h2{font-size:16px;margin-top:24px;color:#9ecbff}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}.card{background:#1b2026;border:1px solid #303844;border-radius:10px;padding:12px}.card b{display:block;font-size:24px;color:#7ee787}table{width:100%;border-collapse:collapse;font-size:13px;background:#1b2026}th,td{padding:7px 9px;border-bottom:1px solid #303844;text-align:left;vertical-align:top}th{color:#9ecbff}a{color:#79c0ff}code{color:#ffa657}footer{margin-top:24px;color:#8b949e;font-size:12px}</style></head><body><main><h1>ComfyUI 生图 SOP 面板</h1><p>更新时间：${esc(new Date().toISOString())} · <a href="速查表.md">速查表</a> · <a href="research/directions.json">research/directions.json</a></p><div class="cards"><div class="card">配方<b>${registry.recipes.length}</b></div><div class="card">批次<b>${manifests.length}</b></div><div class="card">未收口<b>${openBatches.length}</b></div><div class="card">采用图<b>${adopted.length}</b></div><div class="card">隔离文件<b>${q.files}</b></div><div class="card">隔离字节<b>${q.bytes}</b></div><div class="card">研究方向<b>${research.directions.length}</b></div></div><h2>配方</h2><table><thead><tr><th>ID</th><th>标题</th><th>状态</th><th>模板</th><th>采用</th></tr></thead><tbody>${rowsRecipes}</tbody></table><h2>最近批次</h2><table><thead><tr><th>批次</th><th>项目</th><th>状态</th><th>产物</th><th>创建</th></tr></thead><tbody>${rowsBatches}</tbody></table><h2>研究实验室</h2><table><thead><tr><th>ID</th><th>标题</th><th>状态</th><th>模式</th><th>已计划/网格</th><th>最佳分</th></tr></thead><tbody>${rowsResearch}</tbody></table><h2>最近采用图</h2><table><thead><tr><th>批次</th><th>配方</th><th>文件</th><th>seed</th></tr></thead><tbody>${rowsAdopted}</tbody></table><footer>由 comfyui-sop renderPanel 生成；只读展示，不执行删除或提交。嵌入 DSH 侧边栏或浏览器打开即可查看。</footer></main></body></html>`;
    writeTextAtomic(paths.panelFile, html);
    return { ok: true, panel_file: paths.panelFile, bytes: Buffer.byteLength(html, 'utf8'), generated_at: new Date().toISOString(), recipes: registry.recipes.length, batches: manifests.length, open_batches: openBatches.length, quarantine: q, research_directions: research.directions.length };
  }

  // ── Project / backbone / evidence API surface (v0.6.0) ────────────────────
  function projectDetail(args = {}) {
    ensure();
    const id = sanitizeSlug(String(args.project_id ?? args.id ?? ''));
    const project = projects.loadProject(paths, id);
    if (!project) throw new Error('项目不存在: ' + id);
    return projects.projectOverview(paths, project);
  }

  function projectMethods() {
    return {
      listProjects: () => { ensure(); return projects.listProjects(paths); },
      createProject: (args = {}) => { ensure(); return projects.createProject(paths, args, { workbenchDir }); },
      updateProject: (args = {}) => { ensure(); return projects.updateProject(paths, args, { workbenchDir }); },
      projectOverview: (args = {}) => projectDetail(args),
      closeProject: (args = {}) => projects.closeProject(args, { workbenchDir }),
      listUnregisteredProjects: () => { ensure(); return projects.listUnregisteredProjects(paths); },
      adoptLegacyProjects: (args = {}) => { ensure(); return projects.adoptLegacyProjects(paths, args); },
      projectEvidencePreview: (args = {}) => {
        ensure();
        const id = sanitizeSlug(String(args.project_id ?? args.id ?? ''));
        const name = path.basename(String(args.name ?? ''));
        if (!name) throw new Error('预览名称必填');
        return projects.projectEvidencePreview(paths, id, name);
      },
      listBackbones: () => { ensure(); return projects.listBackbones(paths); },
      getBackboneVersion: (args = {}) => { ensure(); return projects.getBackboneVersion(paths, String(args.version_id ?? args.id ?? '')); },
      saveBackbone: (args = {}) => { ensure(); return projects.saveBackbone(paths, args, { workbenchDir }); },
      rollbackBackbone: (args = {}) => { ensure(); return projects.rollbackBackbone(paths, args); },
      listTestData: () => { ensure(); return projects.listTestData(paths); },
      addTestCase: (args = {}) => { ensure(); return projects.addTestCase(paths, args); },
      markTestCaseRetested: (args = {}) => { ensure(); return projects.markTestCaseRetested(paths, args); },
      assessExperiment: (args = {}) => { ensure(); return projects.assessExperiment(paths, args); },
      searchExperiments: (args = {}) => { ensure(); return projects.searchExperience(paths, args); },
      trialQuarantineStats: () => { ensure(); return projects.trialQuarantineStats(paths); },
    };
  }

  return { paths, ensure, preflight, learn, recordRun, setVerdict, resolveArtifactImage, panelState, inspectImage, prepareReplay, cleanupBatch, quarantineStats, pruneQuarantine, checkWorkspace, listBatches, loadRegistry: () => loadRegistry(paths), refreshRegistryStats: () => refreshRegistryStats(paths), renderQuickref: () => renderQuickref(paths), resolveTemplate: (id) => resolveTemplate(workbenchDir, id), runs: () => readJsonl(paths.runsFile), research, researchAdd, evaluateIdleGate, planResearch: (args = {}) => planNextResearch(paths, args, { loadRegistry: () => loadRegistry(paths), resolveTemplate: (id) => resolveTemplate(workbenchDir, id), workbenchDir }), recordResearch: (args = {}) => recordResearch(paths, args), countOpenBatches: () => countOpenBatches(paths), buildGraph, buildGraphFile: (args = {}) => materializeGraph(paths, args), readMaintenanceConfig, maintenance, maybeAutoMaintenance, renderPanel, ...projectMethods() };
}

export { SOP_PNG_KEY };

