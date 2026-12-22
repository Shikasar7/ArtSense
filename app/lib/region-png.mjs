import zlib from 'node:zlib'
import { isPngBuffer, parsePngChunks } from './pngmeta.mjs'

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const MAX_DIMENSION = 16384
const MAX_PIXELS = 33_554_432
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024
const ANIMATION_CHUNKS = new Set(['acTL', 'fcTL', 'fdAT'])
const CRITICAL_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND'])

function asBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes
  if (bytes instanceof Uint8Array) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  throw new TypeError('PNG 必须为 Buffer 或 Uint8Array')
}

function paeth(left, up, upperLeft) {
  const estimate = left + up - upperLeft
  const leftDistance = Math.abs(estimate - left)
  const upDistance = Math.abs(estimate - up)
  const diagonalDistance = Math.abs(estimate - upperLeft)
  if (leftDistance <= upDistance && leftDistance <= diagonalDistance) return left
  if (upDistance <= diagonalDistance) return up
  return upperLeft
}

function parseStrictChunks(bytes) {
  const buffer = asBuffer(bytes)
  if (!isPngBuffer(buffer)) throw new Error('不是有效 PNG 文件')
  let chunks
  try {
    chunks = parsePngChunks(buffer)
  } catch (error) {
    throw new Error(`PNG 文件无效：${error instanceof Error ? error.message : String(error)}`)
  }
  let parsedLength = 8
  for (const chunk of chunks) parsedLength += 12 + chunk.data.length
  if (parsedLength !== buffer.length) throw new Error('PNG 在 IEND 后存在多余数据')
  return chunks
}

function validateHeader(header) {
  const width = header.readUInt32BE(0)
  const height = header.readUInt32BE(4)
  const bitDepth = header[8]
  const colorType = header[9]
  const compression = header[10]
  const filterMethod = header[11]
  const interlace = header[12]
  if (width < 1 || height < 1) throw new Error('PNG 尺寸无效')
  if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw new Error(`PNG 尺寸超过上限 ${MAX_DIMENSION}`)
  }
  if (width * height > MAX_PIXELS) throw new Error('PNG 像素总数超过上限')
  if (bitDepth !== 8) throw new Error('仅支持 8 位 PNG')
  if (colorType !== 0 && colorType !== 2) {
    throw new Error('仅支持非透明 RGB 或灰度 PNG')
  }
  if (compression !== 0 || filterMethod !== 0) throw new Error('PNG 压缩或过滤方法无效')
  if (interlace !== 0) throw new Error('仅支持非隔行 PNG')
  return { width, height, colorType }
}

function inflateIdat(parts, expectedBytes) {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  if (total === 0) throw new Error('PNG IDAT 解压失败')
  if (total > MAX_DECOMPRESSED_BYTES) throw new Error('PNG 压缩数据超过上限')
  const compressed = parts.length === 1 ? parts[0] : Buffer.concat(parts, total)
  let inflated
  try {
    inflated = zlib.inflateSync(compressed, {
      info: true,
      maxOutputLength: expectedBytes,
    })
  } catch (error) {
    if (error && error.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error('PNG 解压数据超过上限')
    }
    throw new Error('PNG IDAT 解压失败')
  }
  if (!inflated.engine || inflated.engine.bytesWritten !== compressed.length) {
    throw new Error('PNG IDAT 包含多余压缩数据')
  }
  if (!inflated.buffer || inflated.buffer.length !== expectedBytes) {
    throw new Error('PNG 解压长度与 IHDR 不匹配')
  }
  return inflated.buffer
}

function unfilter(raw, width, height, channels) {
  const rowBytes = width * channels
  const stride = rowBytes + 1
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride
    const filter = raw[rowStart]
    if (filter > 4) throw new Error(`PNG 行过滤器类型无效：${filter}`)
    if (filter === 0) continue
    const previousStart = rowStart - stride
    for (let i = 0; i < rowBytes; i++) {
      const index = rowStart + 1 + i
      const left = i >= channels ? raw[index - channels] : 0
      const up = y > 0 ? raw[previousStart + 1 + i] : 0
      const upperLeft = y > 0 && i >= channels
        ? raw[previousStart + 1 + i - channels]
        : 0
      let predicted = 0
      if (filter === 1) predicted = left
      else if (filter === 2) predicted = up
      else if (filter === 3) predicted = (left + up) >> 1
      else if (filter === 4) predicted = paeth(left, up, upperLeft)
      raw[index] = (raw[index] + predicted) & 0xff
    }
  }
}

export function decodeRgb(bytes) {
  const chunks = parseStrictChunks(bytes)
  if (chunks.length < 3 || chunks[0].type !== 'IHDR' || chunks[0].data.length !== 13) {
    throw new Error('PNG IHDR 缺失或位置无效')
  }
  if (chunks.at(-1).type !== 'IEND' || chunks.at(-1).data.length !== 0) {
    throw new Error('PNG IEND 缺失或位置无效')
  }

  let sawIdat = false
  let idatClosed = false
  let sawPalette = false
  let sawIend = false
  let headerCount = 0
  const idatParts = []
  for (let index = 0; index < chunks.length; index++) {
    const { type, data } = chunks[index]
    if (!/^[A-Za-z]{4}$/.test(type) || (type.charCodeAt(2) & 0x20) !== 0) {
      throw new Error('PNG chunk 类型无效')
    }
    if (ANIMATION_CHUNKS.has(type)) throw new Error('不接受动画 PNG')
    if (type.toLowerCase() === 'exif') throw new Error('不接受带 EXIF 的 PNG')
    if (type === 'tRNS') throw new Error('不接受透明或 tRNS PNG')
    if (type[0] >= 'A' && type[0] <= 'Z' && !CRITICAL_CHUNKS.has(type)) {
      throw new Error(`PNG 包含不支持的关键块：${type}`)
    }

    if (type === 'IHDR') {
      headerCount += 1
      if (index !== 0 || headerCount !== 1 || data.length !== 13) {
        throw new Error('PNG IHDR 重复或位置无效')
      }
    } else if (type === 'PLTE') {
      if (sawIdat || sawPalette || data.length === 0 || data.length > 768 || data.length % 3 !== 0) {
        throw new Error('PNG PLTE 无效或位置错误')
      }
      sawPalette = true
    } else if (type === 'IDAT') {
      if (idatClosed) throw new Error('PNG IDAT 必须连续')
      sawIdat = true
      idatParts.push(data)
    } else if (type === 'IEND') {
      if (index !== chunks.length - 1 || data.length !== 0 || sawIend) {
        throw new Error('PNG IEND 无效')
      }
      sawIend = true
    }
    if (type !== 'IDAT' && sawIdat) idatClosed = true
  }
  if (!sawIdat) throw new Error('PNG 缺少 IDAT')
  if (!sawIend) throw new Error('PNG 缺少 IEND')

  const { width, height, colorType } = validateHeader(chunks[0].data)
  if (colorType === 0 && sawPalette) throw new Error('灰度 PNG 不应包含 PLTE')
  const channels = colorType === 0 ? 1 : 3
  const expectedBytes = height * (width * channels + 1)
  if (expectedBytes > MAX_DECOMPRESSED_BYTES) throw new Error('PNG 解压数据超过上限')
  const raw = inflateIdat(idatParts, expectedBytes)
  unfilter(raw, width, height, channels)

  const rgb = new Uint8Array(width * height * 3)
  const rowBytes = width * channels
  const stride = rowBytes + 1
  if (channels === 3) {
    for (let y = 0; y < height; y++) {
      rgb.set(raw.subarray(y * stride + 1, y * stride + 1 + rowBytes), y * rowBytes)
    }
  } else {
    let out = 0
    for (let y = 0; y < height; y++) {
      const row = y * stride + 1
      for (let x = 0; x < width; x++) {
        const gray = raw[row + x]
        rgb[out++] = gray
        rgb[out++] = gray
        rgb[out++] = gray
      }
    }
  }
  return { width, height, rgb }
}

function validateDimensions(width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new Error('图片尺寸无效')
  }
  if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw new Error(`图片尺寸超过上限 ${MAX_DIMENSION}`)
  }
  if (width * height > MAX_PIXELS) throw new Error('图片像素总数超过上限')
}

function bytePixels(pixels, expected, label) {
  let view
  if (pixels instanceof Uint8Array) {
    view = pixels
  } else if (Array.isArray(pixels)) {
    if (pixels.length !== expected) throw new Error(`${label}像素长度与尺寸不匹配`)
    view = new Uint8Array(expected)
    for (let index = 0; index < expected; index++) {
      const value = pixels[index]
      if (!Number.isInteger(value) || value < 0 || value > 255) {
        throw new Error(`${label}像素值必须为 0..255`)
      }
      view[index] = value
    }
    return view
  } else {
    throw new TypeError(`${label}像素必须为 Uint8Array 或数组`)
  }
  if (view.length !== expected) throw new Error(`${label}像素长度与尺寸不匹配`)
  return view
}

function makeChunk(type, data) {
  const typeBytes = Buffer.from(type, 'latin1')
  const out = Buffer.allocUnsafe(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  typeBytes.copy(out, 4)
  data.copy(out, 8)
  let crc = zlib.crc32(typeBytes)
  crc = zlib.crc32(data, crc) >>> 0
  out.writeUInt32BE(crc, 8 + data.length)
  return out
}

function encodePng(width, height, channels, pixels) {
  const rowBytes = width * channels
  const stride = rowBytes + 1
  const raw = Buffer.allocUnsafe(height * stride)
  for (let y = 0; y < height; y++) {
    const offset = y * stride
    raw[offset] = 0
    raw.set(pixels.subarray(y * rowBytes, (y + 1) * rowBytes), offset + 1)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = channels === 1 ? 0 : 2
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    makeChunk('IEND', Buffer.alloc(0)),
  ])
}

function resampleRgb(source, sourceWidth, sourceHeight, width, height) {
  const out = new Uint8Array(width * height * 3)
  const xRatio = sourceWidth / width
  const yRatio = sourceHeight / height
  for (let y = 0; y < height; y++) {
    const fy = Math.min(
      sourceHeight - 1,
      Math.max(0, (y + 0.5) * yRatio - 0.5),
    )
    const y0 = Math.floor(fy)
    const y1 = Math.min(sourceHeight - 1, y0 + 1)
    const wy = fy - y0
    const row0 = y0 * sourceWidth * 3
    const row1 = y1 * sourceWidth * 3
    const outRow = y * width * 3
    for (let x = 0; x < width; x++) {
      const fx = Math.min(
        sourceWidth - 1,
        Math.max(0, (x + 0.5) * xRatio - 0.5),
      )
      const x0 = Math.floor(fx)
      const x1 = Math.min(sourceWidth - 1, x0 + 1)
      const wx = fx - x0
      const i00 = row0 + x0 * 3
      const i10 = row0 + x1 * 3
      const i01 = row1 + x0 * 3
      const i11 = row1 + x1 * 3
      const target = outRow + x * 3
      for (let channel = 0; channel < 3; channel++) {
        const top = source[i00 + channel] * (1 - wx) + source[i10 + channel] * wx
        const bottom = source[i01 + channel] * (1 - wx) + source[i11 + channel] * wx
        out[target + channel] = Math.round(top * (1 - wy) + bottom * wy)
      }
    }
  }
  return out
}

export function previewPng(image, maxSide = 768) {
  if (!image || typeof image !== 'object' || Array.isArray(image)) {
    throw new TypeError('previewPng 需要 {width,height,rgb}')
  }
  const { width, height, rgb } = image
  validateDimensions(width, height)
  if (!Number.isSafeInteger(maxSide) || maxSide < 1 || maxSide > MAX_DIMENSION) {
    throw new Error(`maxSide 限边必须是 1..${MAX_DIMENSION} 的整数`)
  }
  const pixels = bytePixels(rgb, width * height * 3, 'RGB ')
  if (Math.max(width, height) <= maxSide) {
    return encodePng(width, height, 3, pixels)
  }
  let outWidth
  let outHeight
  if (width >= height) {
    outWidth = maxSide
    outHeight = Math.max(1, Math.round(height * maxSide / width))
  } else {
    outHeight = maxSide
    outWidth = Math.max(1, Math.round(width * maxSide / height))
  }
  const resized = resampleRgb(pixels, width, height, outWidth, outHeight)
  return encodePng(outWidth, outHeight, 3, resized)
}

export function grayPng(width, height, pixels) {
  validateDimensions(width, height)
  const gray = bytePixels(pixels, width * height, '灰度')
  return encodePng(width, height, 1, gray)
}
