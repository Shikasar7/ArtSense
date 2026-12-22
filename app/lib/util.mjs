import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

export function readJson(file, fallback = undefined) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error?.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  }
}

export function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

export function writeTextAtomic(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

export function appendJsonl(file, value) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, JSON.stringify(value) + '\n', 'utf8');
}

export function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

export function sha256(data, len = 64) {
  return crypto.createHash('sha256').update(data).digest('hex').slice(0, len);
}

export function sha256File(file, len = 64) {
  return sha256(fs.readFileSync(file), len);
}

export function pad2(value) {
  return String(value).padStart(2, '0');
}

export function formatLocalStamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) throw new Error('无效时间');
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function sanitizeSlug(input, fallbackPrefix = 'project') {
  const raw = String(input ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let slug = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');
  if (slug.length > 40) slug = slug.slice(0, 40).replace(/-+$/g, '');
  if (!slug) {
    const digest = sha256(Buffer.from(String(input ?? '')), 8);
    slug = `${fallbackPrefix}-${digest}`;
  }
  return slug;
}

export function sanitizeRecipeId(input) {
  let id = String(input ?? '').trim().replace(/[^A-Za-z0-9-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').toUpperCase();
  if (!id) throw new Error('recipe_id 不能为空');
  if (id.length > 32) id = id.slice(0, 32).replace(/-+$/g, '');
  return id;
}

export function isWithin(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function assertWithin(parent, child, label = '路径') {
  if (!isWithin(parent, child)) throw new Error(`${label}超出工作区范围: ${child}`);
  return path.resolve(child);
}

export function listBatchManifests(batchesDir) {
  if (!fs.existsSync(batchesDir)) return [];
  return fs.readdirSync(batchesDir).filter((name) => name.endsWith('.json')).sort().map((name) => {
    const file = path.join(batchesDir, name);
    try { return { file, manifest: readJson(file) }; } catch { return null; }
  }).filter(Boolean);
}

export function imageExt(file) {
  return path.extname(file).toLowerCase();
}

export function stampFromDate(dateLike) {
  const d = new Date(dateLike ?? Date.now());
  return formatLocalStamp(Number.isNaN(d.getTime()) ? new Date() : d);
}

export function nextStamp(baseStamp, isTaken) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(baseStamp);
  if (!m) throw new Error('bad stamp ' + baseStamp);
  let d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  let stamp = baseStamp;
  while (isTaken(stamp)) {
    d = new Date(d.getTime() + 1000);
    stamp = formatLocalStamp(d);
  }
  return stamp;
}
