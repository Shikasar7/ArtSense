import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDir, sanitizeSlug, writeJsonAtomic } from './util.mjs';

const positiveInt = (value, fallback, name) => { const n = Number(value ?? fallback); if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} 必须是正整数`); return n; };
const nonNegativeInt = (value, fallback, name) => { const n = Number(value ?? fallback); if (!Number.isInteger(n) || n < 0) throw new Error(`${name} 必须是非负整数`); return n; };
const finite = (value, fallback, name, min = -Infinity) => { const n = Number(value ?? fallback); if (!Number.isFinite(n) || n < min) throw new Error(`${name} 必须是 >= ${min} 的有限数字`); return n; };
const text = (value, fallback, name, required = false) => { const s = String(value ?? fallback ?? ''); if (required && !s.trim()) throw new Error(`${name} 不能为空`); return s; };

/** L3: construct a new API graph from primitive blocks (not a copy of a workbench template). */
export function buildGraph(args = {}) {
  const name = sanitizeSlug(args.name || 'l3-graph', 'graph');
  const model = args.model && typeof args.model === 'object' ? args.model : {};
  const unet = text(args.unet_name ?? model.unet, '', 'unet_name', true);
  const clip = text(args.clip_name ?? model.clip, '', 'clip_name', true);
  const vae = text(args.vae_name ?? model.vae, '', 'vae_name', true);
  const clipType = text(args.clip_type ?? model.clip_type, 'krea2', 'clip_type');
  const prompt = text(args.prompt, '', 'prompt', true);
  const negative = text(args.negative, '', 'negative');
  const width = positiveInt(args.width, 832, 'width');
  const height = positiveInt(args.height, 1216, 'height');
  const batchSize = positiveInt(args.batch_size, 1, 'batch_size');
  const steps = positiveInt(args.steps, 4, 'steps');
  const cfg = finite(args.cfg, 1, 'cfg', 0);
  const shift = finite(args.shift, 1.73, 'shift', 0);
  const denoise = finite(args.denoise, 1, 'denoise', 0);
  if (denoise > 1) throw new Error('denoise 必须在 0..1');
  const seed = args.seed === undefined || args.seed === null ? crypto.randomInt(0, 2147483647) : nonNegativeInt(args.seed, 0, 'seed');
  const sampler = text(args.sampler_name ?? args.sampler, 'euler', 'sampler_name');
  const scheduler = text(args.scheduler, 'simple', 'scheduler');
  const prefix = text(args.filename_prefix, 'sop-graph/' + name, 'filename_prefix');
  const graph = {
    '10': { class_type: 'UNETLoader', inputs: { unet_name: unet, weight_dtype: 'default' }, _meta: { title: 'L3 UNET' } },
    '11': { class_type: 'CLIPLoader', inputs: { clip_name: clip, type: clipType, device: 'default' }, _meta: { title: 'L3 CLIP' } },
    '12': { class_type: 'VAELoader', inputs: { vae_name: vae }, _meta: { title: 'L3 VAE' } },
    '15': { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['10', 0], shift }, _meta: { title: 'L3 shift' } },
    '30': { class_type: 'CLIPTextEncode', inputs: { clip: ['11', 0], text: prompt }, _meta: { title: 'L3 positive' } },
    '31': { class_type: 'CLIPTextEncode', inputs: { clip: ['11', 0], text: negative }, _meta: { title: 'L3 negative' } },
    '40': { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: batchSize }, _meta: { title: 'L3 latent' } },
    '50': { class_type: 'KSampler', inputs: { model: ['15', 0], positive: ['30', 0], negative: ['31', 0], latent_image: ['40', 0], seed, steps, cfg, sampler_name: sampler, scheduler, denoise }, _meta: { title: 'L3 sampler' } },
    '60': { class_type: 'VAEDecode', inputs: { samples: ['50', 0], vae: ['12', 0] }, _meta: { title: 'L3 decode' } },
    '70': { class_type: 'SaveImage', inputs: { images: ['60', 0], filename_prefix: prefix }, _meta: { title: 'L3 save' } },
  };
  return { ok: true, name, graph, summary: { name, nodes: Object.keys(graph).length, unet, clip, vae, prompt, width, height, steps, cfg, seed, sampler, scheduler } };
}

export function materializeGraph(paths, args = {}) {
  const built = buildGraph(args);
  const explicitName = args.name ? sanitizeSlug(args.name, 'graph') : built.name;
  if (!explicitName) throw new Error('name 不能为空');
  const dir = paths.graphsDir; ensureDir(dir);
  let file = path.join(dir, explicitName + '.api.json');
  if (fs.existsSync(file) && !args.overwrite) throw new Error('L3 图已存在（可传 overwrite:true 或换 name）: ' + file);
  writeJsonAtomic(file, built.graph);
  return { ...built, path: file, call: { workflow: { path: file }, tags: ['sop-l3', explicitName] } };
}
