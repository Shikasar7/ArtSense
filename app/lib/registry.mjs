import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, readJson, writeJsonAtomic, readJsonl, listBatchManifests, writeTextAtomic } from './util.mjs';

export const REGISTRY_SCHEMA = 'dsh_comfyui_sop_registry/v1';

export function seedRecipes(now = new Date().toISOString()) {
  const base = (id, title, family, intent, template_id, keywords, notes, pitfalls = [], recommended = {}) => ({
    id, title, family, intent, template_id, keywords, status: 'documented', recipe_version: 1,
    notes, pitfalls, recommended, created_at: now, updated_at: now,
  });
  return [
    base('R001', 'Krea2 基础文生图', 'Krea2', 'text2img', 'k2基础-文生图',
      ['文生图', '写实', '真实', '照片', '人像', '肖像', '插画', '二次元', '动漫', '风格', 'krea2', 'k2', 'portrait', 'photo', 'anime', 'text2img', 'base'],
      '工作台模板路由种子；首次使用需实时查询模板 inputs、模型枚举和 hash。',
      ['CFG=1 时负向提示词不参与引导，限制条件写入正向具体描述。', '启用 4 步 turbo 蒸馏件时维持对应步数档（krea2_turbo_4step_* 必须 steps=4、cfg=1）；需要更高步数先关闭加速件或换非加速底模路线。', 'RealismSlider-v1：−1~+1 为甜点，正值会明显压暗画面（underexposure），+0.5 起步已能解塑料感；权重 > 1 提交前会被硬校验拦截，画面偏暗先降权重。'],
      { steps: 4, cfg: 1, sampler_name: 'euler', scheduler: 'simple', shift: 1.73, megapixels: 1 }),
    base('R002', 'Krea2 原生大图', 'Krea2', 'text2img', 'k2文生图-原生大图',
      ['原生大图', '高分辨率', '大图', '高清', '锐度', '细节', '文生图', '写实', '人像', 'k2', 'krea2', 'hires'],
      '原生高分辨率路线；先用基础路线定稿再尝试大图。',
      ['大图显存与耗时更高，先确认当前队列与显存。']),
    base('R003', 'MOSS 文生图 / 海报版式', 'MOSS', 'text2img', 'moss-image-8step',
      ['moss', '海报', '文字', '排版', '中文', '版式', '文生图', 'poster', 'layout', 'typography'],
      'MOSS 模板路由种子；精确中文文字优先走对应版式提示词技能。',
      ['先核对底模族与编码器、VAE 配对。']),
    base('R004', 'Qwen 图生图 / 图像编辑', 'Qwen', 'edit', 'whale-maid-eating-rice-797277ca',
      ['图生图', '图像编辑', '编辑', '换装', '换衣服', '换发型', '姿势', '参考图', '改图', '修图', '抠图', 'qwen', 'edit', 'img2img', 'reference'],
      'Qwen 图生图模板路由种子；输入图槽位以实时模板 inputs 为准。',
      ['参考图尺寸、裁剪和输入槽位需核对，避免默认中心裁切导致比例不符。']),
    base('R005', 'SeedVR2 3B 放大 2x', 'SeedVR2', 'upscale', 'seedvr2-3b-放大2x',
      ['放大', '超分', '清晰', '2x', 'upscale', 'seedvr2', '3b', '速度', '快速'],
      '3B 速度优先的图像放大路线。'),
    base('R006', 'SeedVR2 7B 放大 2x', 'SeedVR2', 'upscale', 'seedvr2-7b-放大2x',
      ['放大', '超分', '清晰', '2x', 'upscale', 'seedvr2', '7b', '高质量', '质量', '细节', '精修放大'],
      '7B 质量优先的图像放大路线；用户自测通常优于 3B，耗时更高。'),
    base('R007', 'FIBO 修图 / 提示词增强', 'FIBO', 'edit', 'fibo2_edit_turbo_提示词增强_修图',
      ['修图', '编辑', '图像修改', '提示词增强', 'fibo', 'fibo2', 'edit', 'retouch'],
      'FIBO 编辑模板路由种子；实际接入槽位以工作台 inputs 为准。'),
    base('R008', 'Krea2 壁纸 / 长文海报', 'Krea2', 'text2img', 'k2壁纸',
      ['壁纸', '海报', '长文', 'editorial', '插画', '场景', '角色', 'k2', 'krea2', 'wallpaper'],
      '壁纸与长文编辑提示词路线；长文模板参数和触发词需按模板核对。'),
    base('R009', 'Qwen 金鱼多合一编辑', 'Qwen', 'edit', 'yz金鱼-qwen_image_2',
      ['qwen', '多合一', '编辑', '换装', '参考图', '图像编辑', 'img2img', 'edit', '金鱼'],
      'Qwen 多合一模板路由种子，按实时模板选择。'),
    base('R010', 'MiniMax H3 视频低配二采', 'MiniMax H3', 'video', '低配二采v1',
      ['视频', '图生视频', '视频二采', 'h3', 'minimax', 'video', 'i2v', '二采'],
      '视频二采路线种子；默认研究平面之外的视频分支，先核对帧数、时长与显存。'),
  ];
}

export function recipeSearchText(recipe) {
  return [recipe.id, recipe.title, recipe.family, recipe.intent, recipe.template_id, recipe.notes, ...(recipe.keywords || []), ...(recipe.pitfalls || [])].join(' ').toLowerCase();
}

export function scoreRecipe(recipe, query) {
  const q = String(query || '').toLowerCase();
  if (!q.trim()) return 0;
  let score = 0;
  for (const kw of recipe.keywords || []) {
    const k = String(kw).toLowerCase();
    if (k.length >= 2 && q.includes(k)) score += Math.max(1, Math.min(5, k.length / 2));
  }
  const tokens = q.match(/[a-z0-9][a-z0-9_-]{2,}/g) || [];
  const text = recipeSearchText(recipe);
  for (const token of tokens) if (text.includes(token)) score += 1.5;
  if (q.includes(recipe.title.toLowerCase())) score += 4;
  if (q.includes(recipe.template_id.toLowerCase())) score += 4;
  if (q.includes(String(recipe.family).toLowerCase())) score += 2;
  return score;
}

export function loadRegistry(paths) {
  return readJson(paths.registryFile);
}

export function saveRegistry(paths, registry) {
  registry.updated_at = new Date().toISOString();
  writeJsonAtomic(paths.registryFile, registry);
}

export function getRecipe(registry, id) {
  return registry.recipes.find((r) => r.id === id);
}

export function refreshRegistryStats(paths) {
  const registry = loadRegistry(paths);
  const stats = new Map();
  const batches = listBatchManifests(paths.batchesDir).map((x) => x.manifest);
  const open = [];
  for (const batch of batches) {
    if (batch.status !== 'closed' && batch.artifacts?.some((a) => a.verdict === 'pending')) open.push(batch.batch_id);
    for (const art of batch.artifacts || []) {
      const id = art.recipe_id;
      if (!id) continue;
      if (!stats.has(id)) stats.set(id, { records: 0, adopted: 0, rejected: 0, kept: 0, pending: 0, adopted_batches: new Set(), last_used_at: null, seeds: new Set() });
      const s = stats.get(id);
      if (!art.removed_at) {
        s.records += 1;
        if (art.verdict === 'adopted') { s.adopted += 1; s.adopted_batches.add(batch.batch_id); }
        else if (art.verdict === 'rejected') s.rejected += 1;
        else if (art.verdict === 'kept') s.kept += 1;
        else s.pending += 1;
        if (art.seed !== undefined) s.seeds.add(String(art.seed));
        const t = art.recorded_at || art.created_at || batch.created_at;
        if (t && (!s.last_used_at || t > s.last_used_at)) s.last_used_at = t;
      }
    }
  }
  let changed = false;
  for (const recipe of registry.recipes) {
    const s = stats.get(recipe.id) || { records: 0, adopted: 0, rejected: 0, kept: 0, pending: 0, adopted_batches: new Set(), last_used_at: null, seeds: new Set() };
    const next = { records: s.records, adopted: s.adopted, rejected: s.rejected, kept: s.kept, pending: s.pending, independent_adopted_batches: s.adopted_batches.size, distinct_adopted_seeds: s.seeds.size, last_used_at: s.last_used_at };
    if (JSON.stringify(recipe.stats || {}) !== JSON.stringify(next)) { recipe.stats = next; changed = true; }
    if (recipe.status !== 'deprecated') {
      let status = recipe.status;
      if (s.adopted > 0 && status === 'documented') status = 'candidate';
      if (s.adopted_batches.size >= 2 && (status === 'candidate' || status === 'documented')) status = 'reusable';
      if (status !== recipe.status) { recipe.status = status; recipe.updated_at = new Date().toISOString(); changed = true; }
    }
  }
  registry.open_batches = open;
  if (changed || registry.open_batches?.length !== open.length) saveRegistry(paths, registry);
  return { registry, open };
}

export function renderQuickref(paths, registry = loadRegistry(paths)) {
  const statusLabel = { documented: '文档路线·待实测', candidate: '候选·已试用', reusable: '可复用·已复现', deprecated: '已弃用' };
  const lines = [];
  lines.push('# ComfyUI 生图速查表');
  lines.push('');
  lines.push('> 本文件由 SOP 核心从 `registry.json` 与运行批次生成，请勿手改表格；新增经验通过 `sop_record` 或更新注册表完成。');
  lines.push('> 生成时间：' + new Date().toISOString() + ' · 数据源：`registry.json` / `runs.jsonl` / `batches/`');
  lines.push('');
  lines.push('## 强制出图流程');
  lines.push('');
  lines.push('1. 任何 `comfyui_run` / `comfyui_run_batch` / `comfyui_rerun` 之前先调用 `sop_preflight({task:"用户目标"})`，按返回的候选模板和参数执行。');
  lines.push('2. 已登记的路线优先直接套用；无命中时按实时 `comfyui_workflow` 的 inputs/hash/models 核对后再探索，并登记缺口。');
  lines.push('3. 出图后看图验收，调用 `sop_record({sidecar, recipe_id, verdict, defects, notes, project_slug})`。记录时会统一命名并内嵌 PNG 配方。');
  lines.push('4. 选定后调用 `sop_cleanup({batch_id, keep:["01",...]})` 清理未采用候选；默认移到工作区外隔离回收区。');
  lines.push('5. 拿到图片时用 `sop_inspect_image({path})` 查配方，`sop_replay_image({path})` 生成复跑调用。');
  lines.push('');
  lines.push('## 配方路由');
  lines.push('');
  lines.push('| ID | 状态 | 用途 | 模板 | 关键词 | 记录 | 采用 | 证据 |');
  lines.push('|---|---|---|---|---|---:|---:|---|');
  for (const r of registry.recipes) {
    const s = r.stats || {};
    const ev = s.records ? ('见 batches/ 批次 ' + r.id) : '暂无本 SOP 记录';
    lines.push('| ' + r.id + ' | ' + (statusLabel[r.status] || r.status) + ' | ' + r.title + ' | `' + r.template_id + '` | ' + (r.keywords || []).slice(0, 10).join('、') + ' | ' + (s.records || 0) + ' | ' + (s.adopted || 0) + ' | ' + ev + ' |');
  }
  lines.push('');
  lines.push('## 各路线注意事项');
  lines.push('');
  for (const r of registry.recipes) {
    lines.push(`### ${r.id} · ${r.title}`);
    lines.push('- 模板：`' + r.template_id + '`；底模族：' + r.family + '；状态：' + (statusLabel[r.status] || r.status) + '；版本：v' + (r.recipe_version || 1));
    if (r.recommended && Object.keys(r.recommended).length) lines.push('- 起始参数：`' + Object.entries(r.recommended).map(([k, v]) => k + '=' + v).join(', ') + '`');
    if (r.notes) lines.push(`- 说明：${r.notes}`);
    for (const p of r.pitfalls || []) lines.push(`- 注意：${p}`);
    const s = r.stats || {};
    if (s.records) lines.push(`- 台账：记录 ${s.records}，采用 ${s.adopted}，弃用 ${s.rejected}，独立采用批次 ${s.independent_adopted_batches || 0}`);
    lines.push('');
  }
  lines.push('## 使用说明');
  lines.push('');
  lines.push('- `documented` 仅表示工作台存在此模板路由，仍须按实时 `comfyui_workflow` 核对；`candidate` 是至少一次采用，`reusable` 是至少两个独立批次采用。');
  lines.push('- 失败记录同样保存在台账；被否定的方向保留为避坑证据，不自动删除历史记录。');
  lines.push('- 图片文件名：`YYYYMMDD-HHMMSS_<project-slug>_<recipe-id>_<NN>.png`。PNG 内嵌 `dsh_sop_recipe` JSON 块是复现主凭据。');
  lines.push('');
  writeTextAtomic(paths.quickrefFile, lines.join('\n'));
  return paths.quickrefFile;
}

export function ensureWorkspace(paths) {
  for (const dir of [paths.dataDir, paths.batchesDir, paths.cardsDir]) ensureDir(dir);
  if (!fs.existsSync(paths.registryFile)) {
    writeJsonAtomic(paths.registryFile, {
      schema: REGISTRY_SCHEMA, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      recipes: seedRecipes(), open_batches: [],
    });
  }
  if (!fs.existsSync(paths.runsFile)) fs.writeFileSync(paths.runsFile, '', 'utf8');
  renderQuickref(paths, loadRegistry(paths));
}
