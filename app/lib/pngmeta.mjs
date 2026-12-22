import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { writeTextAtomic } from './util.mjs';

export const SOP_PNG_KEY = 'dsh_sop_recipe';
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function isPngBuffer(buf) {
  return buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG);
}

export function parsePngChunks(buf) {
  if (!isPngBuffer(buf)) throw new Error('不是有效 PNG 文件');
  const chunks = [];
  let pos = 8;
  while (pos + 12 <= buf.length) {
    const length = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error('PNG chunk 截断: ' + type);
    const data = buf.subarray(dataStart, dataEnd);
    const storedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf.subarray(pos + 4, dataEnd));
    if (storedCrc !== actualCrc) throw new Error('PNG CRC 校验失败: ' + type);
    chunks.push({ type, data: Buffer.from(data) });
    pos = dataEnd + 4;
    if (type === 'IEND') break;
  }
  if (!chunks.some((c) => c.type === 'IHDR') || !chunks.some((c) => c.type === 'IEND')) throw new Error('PNG 缺少 IHDR/IEND');
  if (!chunks.some((c) => c.type === 'IDAT')) throw new Error('PNG 缺少 IDAT');
  return chunks;
}

function makeChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 8 + data.length);
  return out;
}

function decodeTextChunk(type, data) {
  const zero = data.indexOf(0);
  const keyword = (zero < 0 ? data : data.subarray(0, zero)).toString('latin1');
  if (type === 'tEXt') return { keyword, text: (zero < 0 ? '' : data.subarray(zero + 1)).toString('utf8') };
  if (type === 'zTXt') {
    if (zero < 0 || data[zero + 1] !== 0) return { keyword, text: '' };
    return { keyword, text: zlib.inflateSync(data.subarray(zero + 2)).toString('utf8') };
  }
  if (type === 'iTXt') {
    if (zero < 0) return { keyword, text: '' };
    let pos = zero + 1;
    const compressionFlag = data[pos++];
    const compressionMethod = data[pos++];
    let end = data.indexOf(0, pos);
    if (end < 0) return { keyword, text: '' };
    pos = end + 1;
    end = data.indexOf(0, pos);
    if (end < 0) return { keyword, text: '' };
    pos = end + 1;
    const raw = data.subarray(pos);
    if (compressionFlag === 1) {
      if (compressionMethod !== 0) throw new Error('不支持的 iTXt 压缩方法');
      return { keyword, text: zlib.inflateSync(raw).toString('utf8') };
    }
    return { keyword, text: raw.toString('utf8') };
  }
  return { keyword, text: '' };
}

export function readPngTextsFromBuffer(buf) {
  const chunks = parsePngChunks(buf);
  const texts = new Map();
  for (const chunk of chunks) {
    if (chunk.type === 'tEXt' || chunk.type === 'zTXt' || chunk.type === 'iTXt') {
      const { keyword, text } = decodeTextChunk(chunk.type, chunk.data);
      if (keyword) texts.set(keyword, text);
    }
  }
  return texts;
}

export function readPngTexts(file) {
  return readPngTextsFromBuffer(fs.readFileSync(file));
}

export function readEmbeddedRecipe(file) {
  const texts = readPngTexts(file);
  const raw = texts.get(SOP_PNG_KEY);
  if (!raw) return null;
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') throw new Error('内嵌配方不是 JSON 对象');
  return parsed;
}

export function readEmbeddedRecipeFromBuffer(buf) {
  const raw = readPngTextsFromBuffer(buf).get(SOP_PNG_KEY);
  return raw ? JSON.parse(raw) : null;
}

function idatFingerprint(chunks) {
  const h = crypto.createHash('sha256');
  for (const chunk of chunks) if (chunk.type === 'IDAT') h.update(chunk.data);
  return h.digest('hex');
}

function encodeITxt(keyword, text) {
  const compressed = zlib.deflateSync(Buffer.from(text, 'utf8'), { level: 9 });
  const parts = [
    Buffer.from(keyword, 'latin1'), Buffer.from([0, 1, 0, 0, 0]), compressed,
  ];
  return Buffer.concat(parts);
}

export function embedRecipeInPng(file, recipe) {
  const original = fs.readFileSync(file);
  const chunks = parsePngChunks(original);
  const beforeIdat = idatFingerprint(chunks);
  const filtered = chunks.filter((chunk) => {
    if (chunk.type !== 'tEXt' && chunk.type !== 'zTXt' && chunk.type !== 'iTXt') return true;
    const { keyword } = decodeTextChunk(chunk.type, chunk.data);
    return keyword !== SOP_PNG_KEY;
  });
  const iend = filtered.findIndex((chunk) => chunk.type === 'IEND');
  const custom = { type: 'iTXt', data: encodeITxt(SOP_PNG_KEY, JSON.stringify(recipe)) };
  const rebuiltChunks = [...filtered.slice(0, iend), custom, ...filtered.slice(iend)];
  const afterIdat = idatFingerprint(rebuiltChunks);
  if (beforeIdat !== afterIdat) throw new Error('内嵌元数据后像素数据指纹发生变化，已中止写入');
  const out = Buffer.concat([PNG_SIG, ...rebuiltChunks.map((chunk) => makeChunk(chunk.type, chunk.data))]);
  const tmp = `${file}.meta-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(tmp, out);
  fs.renameSync(tmp, file);
  const verify = readEmbeddedRecipe(file);
  if (!verify || verify.schema !== recipe.schema) throw new Error('写入后回读内嵌配方失败');
  return { file, bytes: out.length, idatFingerprint: afterIdat, metadataBytes: custom.data.length };
}

export function inspectPngFile(file) {
  const buf = fs.readFileSync(file);
  const texts = readPngTextsFromBuffer(buf);
  let recipe = null;
  if (texts.has(SOP_PNG_KEY)) recipe = JSON.parse(texts.get(SOP_PNG_KEY));
  let nativePrompt = null;
  if (texts.has('prompt')) { try { nativePrompt = JSON.parse(texts.get('prompt')); } catch { nativePrompt = null; } }
  let nativeWorkflow = null;
  if (texts.has('workflow')) { try { nativeWorkflow = JSON.parse(texts.get('workflow')); } catch { nativeWorkflow = null; } }
  return { recipe, nativePrompt, nativeWorkflow, textKeys: [...texts.keys()], chunks: parsePngChunks(buf).length };
}
