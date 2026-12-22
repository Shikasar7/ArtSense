import fs from 'node:fs';
import path from 'node:path';
import { embedRecipeInPng, inspectPngFile, readEmbeddedRecipe, isPngBuffer } from './pngmeta.mjs';

export const SUPPORTED_IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp'];
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG_PREFIX = Buffer.from('DshSOPRecipe/v1\n', 'utf8');
const WEBP_RECIPE_CHUNK = 'DSSP';

export function isSupportedImage(file) { return SUPPORTED_IMAGE_EXTS.includes(path.extname(String(file)).toLowerCase()); }
export function mimeOfImage(file) { const ext = path.extname(String(file)).toLowerCase(); return ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'; }
function writeAtomic(file, buf) { const tmp = `${file}.meta-${process.pid}-${Date.now()}.tmp`; fs.writeFileSync(tmp, buf); fs.renameSync(tmp, file); }

function isJpegBuffer(buf) { return buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8; }
function jpegComDataUnits(buf) {
  if (!isJpegBuffer(buf)) throw new Error('不是有效 JPEG 文件');
  const segments = [];
  let pos = 2;
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) break;
    let markerPos = pos; while (markerPos < buf.length && buf[markerPos] === 0xff) markerPos += 1;
    if (markerPos >= buf.length) break;
    const marker = buf[markerPos]; pos = markerPos + 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (pos + 2 > buf.length) break;
    const len = buf.readUInt16BE(pos); if (len < 2 || pos + len > buf.length) throw new Error('JPEG 段长度非法');
    segments.push({ marker, start: pos - 2, end: pos + len, data: buf.subarray(pos + 2, pos + len) });
    pos += len;
  }
  return { segments, tailStart: pos };
}
export function readEmbeddedRecipeFromJpegBuffer(buf) {
  const { segments } = jpegComDataUnits(buf);
  for (const seg of segments) {
    if (seg.marker === 0xfe && seg.data.length >= JPEG_PREFIX.length && seg.data.subarray(0, JPEG_PREFIX.length).equals(JPEG_PREFIX)) return JSON.parse(seg.data.subarray(JPEG_PREFIX.length).toString('utf8'));
  }
  return null;
}
export function embedRecipeInJpegBuffer(original, recipe) {
  const { segments, tailStart } = jpegComDataUnits(original);
  const payload = Buffer.concat([JPEG_PREFIX, Buffer.from(JSON.stringify(recipe), 'utf8')]);
  if (payload.length + 2 > 65535) throw new Error('JPEG COM 元数据超过 65533 字节');
  const com = Buffer.alloc(4 + payload.length); com[0] = 0xff; com[1] = 0xfe; com.writeUInt16BE(payload.length + 2, 2); payload.copy(com, 4);
  const parts = [original.subarray(0, 2), com];
  let cursor = 2;
  for (const seg of segments) {
    const keep = !(seg.marker === 0xfe && seg.data.length >= JPEG_PREFIX.length && seg.data.subarray(0, JPEG_PREFIX.length).equals(JPEG_PREFIX));
    if (!keep) { parts.push(original.subarray(cursor, seg.start)); cursor = seg.end; }
  }
  parts.push(original.subarray(cursor));
  const out = Buffer.concat(parts);
  const verify = readEmbeddedRecipeFromJpegBuffer(out); if (!verify || verify.schema !== recipe.schema) throw new Error('写入后回读 JPEG 内嵌配方失败');
  return out;
}

function isWebpBuffer(buf) { return buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP'; }
function parseWebpChunks(buf) {
  if (!isWebpBuffer(buf)) throw new Error('不是有效 WebP 文件');
  const chunks = []; let pos = 12;
  while (pos + 8 <= buf.length) {
    const fourcc = buf.toString('ascii', pos, pos + 4); const size = buf.readUInt32LE(pos + 4);
    const end = pos + 8 + size; if (end > buf.length) throw new Error('WebP 块截断: ' + fourcc);
    const paddedEnd = end + (size % 2); if (paddedEnd > buf.length) throw new Error('WebP 块填充缺失: ' + fourcc);
    chunks.push({ fourcc, raw: buf.subarray(pos, paddedEnd), data: buf.subarray(pos + 8, end) }); pos = paddedEnd;
  }
  return chunks;
}
export function readEmbeddedRecipeFromWebpBuffer(buf) {
  for (const chunk of parseWebpChunks(buf)) { if (chunk.fourcc === WEBP_RECIPE_CHUNK) return JSON.parse(chunk.data.toString('utf8')); }
  return null;
}
export function embedRecipeInWebpBuffer(original, recipe) {
  const chunks = parseWebpChunks(original);
  const data = Buffer.from(JSON.stringify(recipe), 'utf8');
  const pad = data.length % 2 ? Buffer.from([0]) : Buffer.alloc(0);
  const chunk = Buffer.alloc(8); chunk.write(WEBP_RECIPE_CHUNK, 0, 4, 'ascii'); chunk.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks.filter((c) => c.fourcc !== WEBP_RECIPE_CHUNK).map((c) => c.raw), chunk, data, pad]);
  const header = Buffer.alloc(8); header.write('RIFF', 0, 4, 'ascii'); header.writeUInt32LE(body.length, 4);
  const out = Buffer.concat([header, body]);
  const verify = readEmbeddedRecipeFromWebpBuffer(out); if (!verify || verify.schema !== recipe.schema) throw new Error('写入后回读 WebP 内嵌配方失败');
  return out;
}

export function embedRecipeInImage(file, recipe) {
  const ext = path.extname(String(file)).toLowerCase();
  if (ext === '.png') return embedRecipeInPng(file, recipe);
  const original = fs.readFileSync(file);
  let out;
  if (ext === '.jpg' || ext === '.jpeg') { out = embedRecipeInJpegBuffer(original, recipe); writeAtomic(file, out); }
  else if (ext === '.webp') { out = embedRecipeInWebpBuffer(original, recipe); writeAtomic(file, out); }
  else throw new Error('不支持的图片格式，仅支持 PNG/JPEG/WebP: ' + ext);
  return { file, bytes: out.length, metadataBytes: JSON.stringify(recipe).length, format: ext.slice(1) };
}

export function inspectImageFile(file) {
  const ext = path.extname(String(file)).toLowerCase();
  const buf = fs.readFileSync(file);
  if (ext === '.png' || isPngBuffer(buf)) return { ...inspectPngFile(file), format: 'png' };
  if ((ext === '.jpg' || ext === '.jpeg') && isJpegBuffer(buf)) { const recipe = readEmbeddedRecipeFromJpegBuffer(buf); return { recipe, nativePrompt: null, nativeWorkflow: null, textKeys: recipe ? ['dsh_sop_recipe'] : [], chunks: jpegComDataUnits(buf).segments.length, format: 'jpeg' }; }
  if (ext === '.webp' && isWebpBuffer(buf)) { const recipe = readEmbeddedRecipeFromWebpBuffer(buf); return { recipe, nativePrompt: null, nativeWorkflow: null, textKeys: recipe ? ['dsh_sop_recipe'] : [], chunks: parseWebpChunks(buf).length, format: 'webp' }; }
  throw new Error('不支持的图片格式或文件头无效: ' + ext);
}
export function readRecipeFromImage(file) { return inspectImageFile(file).recipe; }
