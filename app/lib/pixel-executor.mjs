import zlib from 'node:zlib'
import {isPngBuffer,parsePngChunks} from './pngmeta.mjs'
import {
  normalizeEditSource,
  readFamilySourceSync,
  uploadFamilyMask,
} from './family-source.mjs'
import {
  applyOutsideComposite,
  encoderUsesOriginalImage,
} from './edit-preservation.mjs'
import {FAMILY_INPUT_PLACEHOLDER} from './family-plan.mjs'

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const EDIT_FAMILIES = new Set(['qwen', 'fibo2', 'moss', 'krea2'])
const NATIVE_ORIGINAL_FAMILIES = new Set(['moss', 'krea2'])
const MASK_POLARITIES = new Set(['white_edit', 'black_edit'])
const MAX_DIMENSION = 16384
const MAX_PIXELS = 33_554_432
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024
const PREVIEW_MASK_NAME = 'studio-mask-preflight.png'
const ANIMATION_CHUNKS = new Set(['acTL', 'fcTL', 'fdAT'])
const STRICT_ORIGINAL_ERROR = '严格局部编辑只接受普通 8 位、无透明通道的 RGB（或灰度）PNG 原图，请先将原图转换为无透明、无动画、无方向信息的静态 PNG 后重试'

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  throw Error('遮罩必须为有效 PNG 字节')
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

function readExifUInt16(data, offset, littleEndian) {
  return littleEndian ? data.readUInt16LE(offset) : data.readUInt16BE(offset)
}

function readExifUInt32(data, offset, littleEndian) {
  return littleEndian ? data.readUInt32LE(offset) : data.readUInt32BE(offset)
}

function validateExifOrientation(payload) {
  const prefixed = payload.length >= 6
    && payload.subarray(0, 6).equals(Buffer.from([0x45, 0x78, 0x69, 0x66, 0, 0]))
  const base = prefixed ? 6 : 0
  if (payload.length < base + 8) throw Error('遮罩 PNG 的 EXIF 数据无效')
  const byteOrder = payload.toString('ascii', base, base + 2)
  if (byteOrder !== 'II' && byteOrder !== 'MM') throw Error('遮罩 PNG 的 EXIF 字节序无效')
  const littleEndian = byteOrder === 'II'
  if (readExifUInt16(payload, base + 2, littleEndian) !== 42) {
    throw Error('遮罩 PNG 的 EXIF 数据无效')
  }
  const ifdOffset = readExifUInt32(payload, base + 4, littleEndian)
  const ifdStart = base + ifdOffset
  if (ifdOffset < 8 || ifdStart + 2 > payload.length) {
    throw Error('遮罩 PNG 的 EXIF 目录无效')
  }
  const count = readExifUInt16(payload, ifdStart, littleEndian)
  const entriesStart = ifdStart + 2
  const entriesEnd = entriesStart + count * 12
  if (entriesEnd > payload.length) throw Error('遮罩 PNG 的 EXIF 条目无效')
  for (let index = 0; index < count; index += 1) {
    const entry = entriesStart + index * 12
    const tag = readExifUInt16(payload, entry, littleEndian)
    if (tag !== 0x0112) continue
    const type = readExifUInt16(payload, entry + 2, littleEndian)
    const valueCount = readExifUInt32(payload, entry + 4, littleEndian)
    if (valueCount !== 1 || (type !== 3 && type !== 4)) {
      throw Error('遮罩 PNG 的 EXIF 方向字段无效')
    }
    const orientation = type === 3
      ? readExifUInt16(payload, entry + 8, littleEndian)
      : readExifUInt32(payload, entry + 8, littleEndian)
    if (orientation !== 1) {
      throw Error('遮罩 PNG 的 EXIF 方向会改变选区，已拒绝')
    }
  }
}

function inflateMaskData(parts, expectedBytes) {
  const compressed = parts.length === 1 ? parts[0] : Buffer.concat(parts)
  let inflated
  try {
    inflated = zlib.inflateSync(compressed, {
      info: true,
      maxOutputLength: expectedBytes,
    })
  } catch (error) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE') throw Error('遮罩 PNG 解压数据超过上限')
    throw Error('遮罩 PNG 的 IDAT 解压失败')
  }
  if (!inflated.engine || inflated.engine.bytesWritten !== compressed.length) {
    throw Error('遮罩 PNG 的 IDAT 包含多余压缩数据')
  }
  if (inflated.buffer.length !== expectedBytes) {
    throw Error('遮罩 PNG 解压数据长度与 IHDR 不匹配')
  }
  return inflated.buffer
}

function checkBinaryMaskPixels(raw, width, height, channels) {
  const rowBytes = width * channels
  const rowLength = rowBytes + 1
  let hasBlack = false
  let hasWhite = false

  for (let row = 0; row < height; row += 1) {
    const rowStart = row * rowLength
    const filter = raw[rowStart]
    if (filter > 4) throw Error(`不支持的遮罩 PNG 过滤器类型: ${filter}`)
    const currentStart = rowStart + 1
    const previousStart = row > 0 ? currentStart - rowLength : -1

    if (filter === 1) {
      for (let index = 0; index < rowBytes; index += 1) {
        const left = index >= channels ? raw[currentStart + index - channels] : 0
        raw[currentStart + index] = (raw[currentStart + index] + left) & 0xff
      }
    } else if (filter === 2) {
      for (let index = 0; index < rowBytes; index += 1) {
        const up = previousStart >= 0 ? raw[previousStart + index] : 0
        raw[currentStart + index] = (raw[currentStart + index] + up) & 0xff
      }
    } else if (filter === 3) {
      for (let index = 0; index < rowBytes; index += 1) {
        const left = index >= channels ? raw[currentStart + index - channels] : 0
        const up = previousStart >= 0 ? raw[previousStart + index] : 0
        raw[currentStart + index] = (raw[currentStart + index] + ((left + up) >> 1)) & 0xff
      }
    } else if (filter === 4) {
      for (let index = 0; index < rowBytes; index += 1) {
        const left = index >= channels ? raw[currentStart + index - channels] : 0
        const up = previousStart >= 0 ? raw[previousStart + index] : 0
        const upperLeft = previousStart >= 0 && index >= channels
          ? raw[previousStart + index - channels]
          : 0
        raw[currentStart + index] = (
          raw[currentStart + index] + paeth(left, up, upperLeft)
        ) & 0xff
      }
    }

    for (let column = 0; column < width; column += 1) {
      const red = raw[currentStart + column * channels]
      if (red !== 0 && red !== 255) {
        throw Error('遮罩红通道必须为 0 或 255 的二值图像')
      }
      if (red === 0) hasBlack = true
      else hasWhite = true
    }
  }

  if (!hasBlack || !hasWhite) throw Error('遮罩不能是空选区或全选')
}

export function validateMaskPng(value) {
  const bytes = asBuffer(value)
  if (!isPngBuffer(bytes)) throw Error('遮罩必须是有效 PNG 文件')

  let chunks
  try {
    chunks = parsePngChunks(bytes)
  } catch (error) {
    throw Error(error?.message || '遮罩 PNG 无效')
  }
  if (chunks.length < 3 || chunks[0]?.type !== 'IHDR' || chunks[0].data.length !== 13) {
    throw Error('遮罩 PNG 缺少有效 IHDR')
  }

  let totalBytes = 8
  let headerCount = 0
  let sawIdat = false
  let idatClosed = false
  let sawIend = false
  let sawExif = false
  const idatParts = []
  const allowedCritical = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND'])
  for (const entry of chunks) {
    totalBytes += 12 + entry.data.length
    if (ANIMATION_CHUNKS.has(entry.type)) {
      throw Error('遮罩不允许动画 PNG')
    }
    if (/^[A-Z]/.test(entry.type) && !allowedCritical.has(entry.type)) {
      throw Error(`遮罩 PNG 包含不支持的关键块: ${entry.type}`)
    }
    if (entry.type === 'eXIf') {
      if (sawExif) throw Error('遮罩 PNG 包含重复的 EXIF 数据')
      sawExif = true
      validateExifOrientation(entry.data)
      if (sawIdat) idatClosed = true
      continue
    }
    if (entry.type === 'IHDR') {
      headerCount += 1
      if (headerCount !== 1) throw Error('遮罩 PNG 的 IHDR 重复')
    } else if (entry.type === 'IDAT') {
      if (idatClosed) throw Error('遮罩 PNG 的 IDAT 必须连续')
      sawIdat = true
      idatParts.push(entry.data)
    } else if (entry.type === 'IEND') {
      if (entry.data.length !== 0) throw Error('遮罩 PNG 的 IEND 无效')
      sawIend = true
    } else if (sawIdat) {
      idatClosed = true
    }
  }
  if (totalBytes !== bytes.length || !sawIdat || !sawIend || chunks.at(-1)?.type !== 'IEND') {
    throw Error('遮罩 PNG 块结构无效')
  }

  const header = chunks[0].data
  const width = header.readUInt32BE(0)
  const height = header.readUInt32BE(4)
  const bitDepth = header[8]
  const colorType = header[9]
  const compression = header[10]
  const filterMethod = header[11]
  const interlace = header[12]
  if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw Error(`遮罩 PNG 尺寸超出允许范围 1..${MAX_DIMENSION}`)
  }
  if (width * height > MAX_PIXELS) throw Error('遮罩 PNG 像素总数超过上限')
  if (bitDepth !== 8) throw Error('遮罩 PNG 必须为 8 位')
  if (colorType !== 0 && colorType !== 2 && colorType !== 6) {
    throw Error('遮罩 PNG 必须为 8 位灰度、RGB 或 RGBA')
  }
  if (compression !== 0 || filterMethod !== 0 || interlace !== 0) {
    throw Error('遮罩 PNG 压缩、过滤或隔行格式不受支持')
  }

  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 1
  const expectedBytes = height * (width * channels + 1)
  if (expectedBytes > MAX_DECOMPRESSED_BYTES) throw Error('遮罩 PNG 解压数据超过上限')
  const raw = inflateMaskData(idatParts, expectedBytes)
  checkBinaryMaskPixels(raw, width, height, channels)
  return {width, height}
}

function validateStrictOriginalPng(value) {
  const bytes = Buffer.isBuffer(value)
    ? value
    : value instanceof Uint8Array
      ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      : value instanceof ArrayBuffer
        ? Buffer.from(value)
        : null
  if (!bytes || !isPngBuffer(bytes)) {
    throw Error(`${STRICT_ORIGINAL_ERROR}；当前输入不是 PNG 格式`)
  }

  let chunks
  try {
    chunks = parsePngChunks(bytes)
  } catch (error) {
    throw Error(`严格局部编辑读取原图 PNG 失败，请重新导出为普通 8 位无透明 RGB PNG：${error?.message || 'PNG 无效'}`)
  }
  if (chunks.length < 3 || chunks[0]?.type !== 'IHDR' || chunks[0].data.length !== 13) {
    throw Error(`原图 PNG 文件头无效，${STRICT_ORIGINAL_ERROR}`)
  }

  let totalBytes = 8
  let headerCount = 0
  let sawIdat = false
  let idatClosed = false
  let sawIend = false
  const allowedCritical = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND'])
  for (const entry of chunks) {
    totalBytes += 12 + entry.data.length
    if (ANIMATION_CHUNKS.has(entry.type)) {
      throw Error('严格局部编辑不接受动画 PNG 原图，请使用静态 PNG 原图')
    }
    if (entry.type === 'tRNS') {
      throw Error('严格局部编辑不接受带 tRNS 透明信息的 PNG 原图，请转换为无透明 RGB PNG')
    }
    if (entry.type === 'eXIf') {
      throw Error('严格局部编辑不接受带 EXIF 方向或旋转元数据的 PNG 原图，请转换为无方向信息的静态 PNG')
    }
    if (/^[A-Z]/.test(entry.type) && !allowedCritical.has(entry.type)) {
      throw Error(`严格局部编辑的原图 PNG 包含不支持的关键块：${entry.type}`)
    }
    if (entry.type === 'IHDR') {
      headerCount += 1
      if (headerCount !== 1) throw Error('原图 PNG 的 IHDR 重复，已拒绝')
    } else if (entry.type === 'IDAT') {
      if (idatClosed) throw Error('原图 PNG 的 IDAT 必须连续')
      sawIdat = true
    } else if (entry.type === 'IEND') {
      if (entry.data.length !== 0) throw Error('原图 PNG 的 IEND 无效')
      sawIend = true
    } else if (sawIdat) {
      idatClosed = true
    }
  }
  if (totalBytes !== bytes.length || !sawIdat || !sawIend || chunks.at(-1)?.type !== 'IEND') {
    throw Error(`原图 PNG 块结构无效，${STRICT_ORIGINAL_ERROR}`)
  }

  const header = chunks[0].data
  const width = header.readUInt32BE(0)
  const height = header.readUInt32BE(4)
  const bitDepth = header[8]
  const colorType = header[9]
  const compression = header[10]
  const filterMethod = header[11]
  const interlace = header[12]
  if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw Error(`原图尺寸超出严格局部编辑允许范围 1..${MAX_DIMENSION}`)
  }
  if (width * height > MAX_PIXELS) throw Error('原图像素总数超过严格局部编辑上限')
  if (colorType === 4 || colorType === 6) {
    throw Error('严格局部编辑不接受带 alpha 或透明通道的原图 PNG，请先移除透明通道并转换为无透明 RGB PNG')
  }
  if (bitDepth !== 8) throw Error('严格局部编辑要求原图 PNG 为 8 位，请重新导出为普通 8 位 PNG')
  if (colorType !== 0 && colorType !== 2) {
    throw Error('严格局部编辑只接受 8 位无透明 RGB 或灰度 PNG 原图，请转换为普通 RGB PNG')
  }
  if (compression !== 0 || filterMethod !== 0 || interlace !== 0) {
    throw Error('严格局部编辑只接受普通非隔行 PNG 原图，请重新导出后重试')
  }
  return {width, height}
}

function normalizeMask(mask) {
  if (!isRecord(mask)) throw Error('局部编辑缺少受信遮罩')
  if (mask.channel !== undefined && mask.channel !== 'red') {
    throw Error('遮罩只支持 red 通道')
  }
  const source = normalizeEditSource({source: mask.source, id: mask.id})
  const polarity = mask.polarity === undefined ? 'white_edit' : mask.polarity
  if (!MASK_POLARITIES.has(polarity)) {
    throw Error('遮罩极性只支持 white_edit 或 black_edit')
  }
  return {source: source.source, id: source.id, polarity}
}

function inspectWithBytes({root, studio, editSource, mask} = {}) {
  const normalizedEdit = normalizeEditSource(editSource)
  const normalizedMask = normalizeMask(mask)
  const image = readFamilySourceSync({root, studio, source: normalizedEdit})
  const original = validateStrictOriginalPng(image.bytes)
  if (image.width !== original.width || image.height !== original.height) {
    throw Error('原图 PNG 头尺寸与读取结果不一致，请重新导出后重试')
  }
  const maskImage = readFamilySourceSync({
    root,
    studio,
    source: {source: normalizedMask.source, id: normalizedMask.id},
  })
  const dimensions = validateMaskPng(maskImage.bytes)
  if (original.width !== dimensions.width || original.height !== dimensions.height) {
    throw Error('遮罩尺寸必须与原图一致，请重新选择同尺寸遮罩')
  }
  return {
    width: dimensions.width,
    height: dimensions.height,
    imageDigest: image.digest,
    maskDigest: maskImage.digest,
    bytes: maskImage.bytes,
    editSource: normalizedEdit,
    mask: normalizedMask,
  }
}

export function inspectPixelInputs({root, studio, editSource, mask} = {}) {
  const inspected = inspectWithBytes({root, studio, editSource, mask})
  return {
    width: inspected.width,
    height: inspected.height,
    imageDigest: inspected.imageDigest,
    maskDigest: inspected.maskDigest,
  }
}

function normalizeEditFamily(value) {
  const family = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!EDIT_FAMILIES.has(family)) {
    throw Error('局部像素合成只支持 Qwen、FIBO2、MOSS 或 Krea2')
  }
  return family
}

function assertDigest(value, label) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw Error(`${label}摘要无效`)
  }
}

function assertDimension(value, label) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_DIMENSION) {
    throw Error(`${label}尺寸无效`)
  }
}

function entriesOfType(workflow, classType) {
  return Object.entries(workflow).filter(([, node]) => node?.class_type === classType)
}

function safeUploadName(value) {
  if (typeof value !== 'string' || !value || value.length > 512 || CONTROL.test(value)) return false
  const normalized = value.replaceAll('\\', '/')
  if (normalized.startsWith('/') || /^[a-z]:\//i.test(normalized)) return false
  return normalized.split('/').every(part => part && part !== '.' && part !== '..')
}

function assertAttachedOriginal(workflow, family, imageDigest) {
  if (!isRecord(workflow)) throw Error('局部编辑工作流无效')
  const loads = entriesOfType(workflow, 'LoadImage')
  if (loads.length !== 1) {
    throw Error('局部编辑工作流需要且只能包含一个已上传原图 LoadImage')
  }
  const [loadId, load] = loads[0]
  const imageName = load?.inputs?.image
  if (!safeUploadName(imageName) || imageName === FAMILY_INPUT_PLACEHOLDER) {
    throw Error('局部编辑工作流尚未挂载真实上传原图')
  }
  const contentAddressed = imageName.match(
    /^studio-edit-([a-f0-9]{64})(?: \(\d+\))?\.(?:png|jpg|jpeg|webp)$/,
  )
  if (contentAddressed && contentAddressed[1] !== imageDigest) {
    throw Error('工作流原图与已核验图片摘要不一致')
  }

  const editorClass = family === 'qwen' ? 'TextEncodeQwenImage21' : 'TextEncodeFibo2'
  const editors = entriesOfType(workflow, editorClass)
  if (editors.length !== 1) throw Error(`局部编辑工作流缺少唯一的 ${editorClass} 编码器`)
  if (!encoderUsesOriginalImage(workflow, family, editors[0][0], loadId)) {
    throw Error('原图 LoadImage 未接入编辑编码器')
  }
}

function assertNativeOriginalUpload(uploaded, imageDigest) {
  if (!safeUploadName(uploaded) || uploaded === FAMILY_INPUT_PLACEHOLDER) {
    throw Error('MOSS/Krea2 局部编辑需要由受信上传接口提供的真实 uploaded 原图文件名')
  }
  const match = uploaded.match(/^studio-edit-([a-f0-9]{64})(?: \(\d+\))?\.png$/)
  if (!match) {
    throw Error('MOSS/Krea2 原图上传名必须来自受信 PNG 上传，不能使用占位名或非 PNG 文件')
  }
  if (match[1] !== imageDigest) {
    throw Error('上传原图与已核验原图摘要不一致，请重新上传后再提交')
  }
  return uploaded
}

function autoRegionFeatherPx(localEdit) {
  if (localEdit.autoRegion === undefined || localEdit.autoRegion === null) return 0
  if (!isRecord(localEdit.autoRegion)) {
    throw Error('自动区域参数 autoRegion 无效，请重新规划')
  }
  const value = localEdit.autoRegion.featherPx
  if (value === undefined || value === null) {
    throw Error('自动区域缺少羽化半径 featherPx，请重新规划')
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw Error('自动区域羽化半径 featherPx 必须是 0 到 100 的数字，请重新规划')
  }
  return value
}

function verifyLocalEdit(localEdit, family, root, studio) {
  if (!isRecord(localEdit)) throw Error('局部编辑缺少服务端签发的参数')
  const normalizedFamily = normalizeEditFamily(family)
  if (normalizeEditFamily(localEdit.family) !== normalizedFamily) {
    throw Error('局部编辑系列与计划不一致')
  }
  assertDimension(localEdit.width, '局部编辑')
  assertDimension(localEdit.height, '局部编辑')
  assertDigest(localEdit.imageDigest, '原图')
  assertDigest(localEdit.maskDigest, '遮罩')
  const featherPx = autoRegionFeatherPx(localEdit)
  const editSource = normalizeEditSource(localEdit.editSource)
  const mask = normalizeMask(localEdit.mask)
  const actual = inspectWithBytes({root, studio, editSource, mask})
  if (actual.width !== localEdit.width || actual.height !== localEdit.height) {
    throw Error('局部编辑尺寸与真实图片不一致，请重新规划')
  }
  if (actual.imageDigest !== localEdit.imageDigest) {
    throw Error('原图摘要已变化，请重新规划局部编辑')
  }
  if (actual.maskDigest !== localEdit.maskDigest) {
    throw Error('遮罩摘要已变化，请重新规划局部编辑')
  }
  return {family: normalizedFamily, actual, editSource, mask, featherPx}
}

export async function attachPixelComposite({
  root,
  studio,
  client,
  workflow,
  family,
  localEdit,
  objectInfo,
  uploaded,
} = {}) {
  const verified = verifyLocalEdit(localEdit, family, root, studio)
  const {actual, editSource, mask, featherPx} = verified
  const nativeOriginal = NATIVE_ORIGINAL_FAMILIES.has(verified.family)
  const nativeUploaded = nativeOriginal
    ? assertNativeOriginalUpload(uploaded, actual.imageDigest)
    : undefined
  if (!nativeOriginal) {
    assertAttachedOriginal(workflow, verified.family, actual.imageDigest)
  }
  const geometry = {
    image: {width: actual.width, height: actual.height},
    mask: {width: actual.width, height: actual.height},
  }

  applyOutsideComposite(workflow, {
    family: verified.family,
    objectInfo,
    maskImage: PREVIEW_MASK_NAME,
    maskChannel: 'red',
    maskPolarity: mask.polarity,
    threshold: 0.5,
    geometry,
    maskDigest: actual.maskDigest,
    featherPx,
    ...(nativeOriginal ? {uploaded: nativeUploaded} : {}),
  })

  const maskImage = await uploadFamilyMask({
    client,
    bytes: actual.bytes,
    digest: actual.maskDigest,
  })
  const beforeCommit = inspectWithBytes({root, studio, editSource, mask})
  if (beforeCommit.width !== actual.width || beforeCommit.height !== actual.height
    || beforeCommit.imageDigest !== actual.imageDigest
    || beforeCommit.maskDigest !== actual.maskDigest) {
    throw Error('局部编辑输入在执行前发生变化，请重新规划')
  }

  const attached = applyOutsideComposite(workflow, {
    family: verified.family,
    objectInfo,
    maskImage,
    maskChannel: 'red',
    maskPolarity: mask.polarity,
    threshold: 0.5,
    geometry,
    maskDigest: actual.maskDigest,
    featherPx,
    ...(nativeOriginal ? {uploaded: nativeUploaded} : {}),
  })
  return {workflow: attached.graph, record: attached.record}
}
