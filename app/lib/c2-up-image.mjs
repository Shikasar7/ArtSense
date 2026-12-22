import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const MAX_IMAGE_BYTES = 160 * 1024 * 1024
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i
const MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function isWithin(base, target) {
  const left = path.resolve(base)
  const right = path.resolve(target)
  const relative = path.relative(left, right)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function cleanId(value) {
  if (typeof value !== 'string') throw Error('作品编号无效')
  const id = value.trim()
  if (!id || id.length > 256 || CONTROL.test(id) || URL_LIKE.test(id)
    || path.isAbsolute(id) || /[\\/]/.test(id) || id === '.' || id === '..' || id.includes('..')) {
    throw Error('作品编号无效')
  }
  return id
}

export function sourceKey(kind, id) {
  return crypto.createHash('sha256').update(`${kind}\0${id}`).digest('hex').slice(0, 32)
}

export function mimeExtension(mime) {
  if (mime === 'image/png') return 'png'
  if (mime === 'image/jpeg') return 'jpg'
  if (mime === 'image/webp') return 'webp'
  throw Error('图片格式不受支持')
}

export function detectImageMime(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return ''
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return ''
}

function pngDimensions(bytes) {
  if (bytes.length < 24 || bytes.subarray(0, 8).compare(PNG_SIGNATURE) !== 0
    || bytes.subarray(12, 16).toString('ascii') !== 'IHDR') {
    throw Error('PNG 文件头无效')
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

function jpegDimensions(bytes) {
  let offset = 2
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1
      continue
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
    if (offset >= bytes.length) break
    const marker = bytes[offset]
    offset += 1
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > bytes.length) break
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) break
    const isSof = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf)
    if (isSof && length >= 7) {
      return {
        width: bytes.readUInt16BE(offset + 5),
        height: bytes.readUInt16BE(offset + 3),
      }
    }
    offset += length
  }
  throw Error('无法读取 JPEG 尺寸')
}

function webpDimensions(bytes) {
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const type = bytes.subarray(offset, offset + 4).toString('ascii')
    const size = bytes.readUInt32LE(offset + 4)
    const data = offset + 8
    if (data + size > bytes.length) break
    if (type === 'VP8X' && size >= 10) {
      const width = 1 + bytes[data + 4] + (bytes[data + 5] << 8) + (bytes[data + 6] << 16)
      const height = 1 + bytes[data + 7] + (bytes[data + 8] << 8) + (bytes[data + 9] << 16)
      return { width, height }
    }
    if (type === 'VP8 ' && size >= 10 && bytes[data + 3] === 0x9d
      && bytes[data + 4] === 0x01 && bytes[data + 5] === 0x2a) {
      return {
        width: bytes.readUInt16LE(data + 6) & 0x3fff,
        height: bytes.readUInt16LE(data + 8) & 0x3fff,
      }
    }
    if (type === 'VP8L' && size >= 5 && bytes[data] === 0x2f) {
      const packed = bytes.readUInt32LE(data + 1)
      return {
        width: (packed & 0x3fff) + 1,
        height: ((packed >>> 14) & 0x3fff) + 1,
      }
    }
    offset = data + size + (size % 2)
  }
  throw Error('无法读取 WebP 尺寸')
}

export function inspectImageBytes(input, claimedMime = '') {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input ?? [])
  if (!bytes.length) throw Error('图片内容为空')
  if (bytes.length > MAX_IMAGE_BYTES) throw Error('图片文件过大，已拒绝超分')
  const mime = detectImageMime(bytes)
  if (!MIMES.has(mime)) throw Error('仅支持 PNG、JPEG 或 WebP 图片')
  if (claimedMime && claimedMime !== mime) throw Error('图片格式与内容不一致')
  const dimensions = mime === 'image/png'
    ? pngDimensions(bytes)
    : mime === 'image/jpeg'
      ? jpegDimensions(bytes)
      : webpDimensions(bytes)
  if (!Number.isSafeInteger(dimensions.width) || !Number.isSafeInteger(dimensions.height)
    || dimensions.width < 1 || dimensions.height < 1
    || dimensions.width > 100000 || dimensions.height > 100000) {
    throw Error('图片尺寸无效')
  }
  return { bytes, mime, width: dimensions.width, height: dimensions.height }
}

function readTrustedFile(root, filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) {
    throw Error('原图路径无效')
  }
  if (!isWithin(root, filePath)) throw Error('原图不在 Studio 数据目录内')
  const stat = fs.lstatSync(filePath)
  if (stat.isSymbolicLink() || !stat.isFile()) throw Error('原图不是受信文件')
  if (stat.size < 1 || stat.size > MAX_IMAGE_BYTES) throw Error('原图大小无效')
  const realRoot = fs.realpathSync(root)
  const realFile = fs.realpathSync(filePath)
  if (!isWithin(realRoot, realFile)) throw Error('原图路径越界')
  return fs.readFileSync(realFile)
}

export async function resolveSource({ root, studio, kind, rawId }) {
  const id = cleanId(rawId)
  let bytes
  let claimedMime = ''
  if (kind === 'studio') {
    if (!studio || typeof studio.image !== 'function') throw Error('Studio 图片接口不可用')
    const value = await studio.image(id)
    if (!isRecord(value)) throw Error('没有这张 Studio 原图')
    claimedMime = typeof value.mime === 'string' ? value.mime : ''
    if (Buffer.isBuffer(value.bytes) || value.bytes instanceof Uint8Array) {
      bytes = Buffer.from(value.bytes)
    } else if (typeof value.path === 'string') {
      bytes = readTrustedFile(root, value.path)
    } else {
      throw Error('Studio 原图返回格式无效')
    }
  } else if (kind === 'gallery') {
    if (!studio?.gallery || typeof studio.gallery.image !== 'function') throw Error('图库图片接口不可用')
    const value = await studio.gallery.image(id)
    if (!isRecord(value)) throw Error('没有这张图库原图')
    claimedMime = typeof value.mime === 'string' ? value.mime : ''
    if (!Buffer.isBuffer(value.bytes) && !(value.bytes instanceof Uint8Array)) {
      throw Error('图库原图返回格式无效')
    }
    bytes = Buffer.from(value.bytes)
  } else {
    throw Error('原图来源无效')
  }
  const inspected = inspectImageBytes(bytes, claimedMime)
  const digest = crypto.createHash('sha256').update(inspected.bytes).digest('hex')
  return {
    kind,
    id,
    key: sourceKey(kind, id),
    src: kind === 'gallery'
      ? `gallery-image?id=${encodeURIComponent(id)}`
      : `image?id=${encodeURIComponent(id)}`,
    width: inspected.width,
    height: inspected.height,
    mime: inspected.mime,
    sha256: digest,
    bytes: inspected.bytes,
  }
}

export { MAX_IMAGE_BYTES }
