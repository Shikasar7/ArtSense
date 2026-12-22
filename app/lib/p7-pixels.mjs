import zlib from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_DIMENSION = 16384;
const MAX_PIXELS = 33_554_432;
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let value = 0xffffffff;
  for (let index = 0; index < buffer.length; index++) {
    value = CRC_TABLE[(value ^ buffer[index]) & 0xff] ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function asBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('analyzePng(buffer) 需要 Buffer 或 Uint8Array');
}

function paeth(left, up, upperLeft) {
  const estimate = left + up - upperLeft;
  const leftDistance = Math.abs(estimate - left);
  const upDistance = Math.abs(estimate - up);
  const diagonalDistance = Math.abs(estimate - upperLeft);
  if (leftDistance <= upDistance && leftDistance <= diagonalDistance) return left;
  if (upDistance <= diagonalDistance) return up;
  return upperLeft;
}

function parseChunks(buffer) {
  if (buffer.length < PNG_SIGNATURE.length || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('PNG 签名无效');
  }

  let position = 8;
  let chunkIndex = 0;
  let header = null;
  let sawPalette = false;
  let sawIdat = false;
  let idatClosed = false;
  let sawIend = false;
  const idatParts = [];

  while (position < buffer.length) {
    if (buffer.length - position < 12) throw new Error('PNG chunk 截断');

    const length = buffer.readUInt32BE(position);
    const typeStart = position + 4;
    const dataStart = typeStart + 4;
    const dataEnd = dataStart + length;
    const chunkEnd = dataEnd + 4;
    if (chunkEnd > buffer.length) throw new Error('PNG chunk 数据截断');

    const typeBytes = buffer.subarray(typeStart, dataStart);
    for (const byte of typeBytes) {
      if (!((byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122))) {
        throw new Error('PNG chunk 类型无效');
      }
    }
    if ((typeBytes[2] & 0x20) !== 0) throw new Error('PNG chunk 保留位无效');
    const type = typeBytes.toString('latin1');

    const storedCrc = buffer.readUInt32BE(dataEnd);
    const actualCrc = crc32(buffer.subarray(typeStart, dataEnd));
    if (storedCrc !== actualCrc) throw new Error(`PNG CRC 校验失败: ${type}`);

    const data = buffer.subarray(dataStart, dataEnd);
    if (chunkIndex === 0 && type !== 'IHDR') throw new Error('PNG 首块必须为 IHDR');
    if (type !== 'IHDR' && type !== 'PLTE' && type !== 'IDAT' && type !== 'IEND'
      && typeBytes[0] >= 65 && typeBytes[0] <= 90) {
      throw new Error(`不支持的 PNG 关键块: ${type}`);
    }

    if (type === 'IHDR') {
      if (chunkIndex !== 0 || header) throw new Error('PNG IHDR 重复或位置无效');
      if (length !== 13) throw new Error('PNG IHDR 长度无效');
      header = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filterMethod: data[11],
        interlace: data[12],
      };
    } else if (type === 'PLTE') {
      if (sawIdat) throw new Error('PNG PLTE 必须位于 IDAT 前');
      if (sawPalette) throw new Error('PNG PLTE 重复');
      if (length === 0 || length > 768 || length % 3 !== 0) throw new Error('PNG PLTE 长度无效');
      sawPalette = true;
    } else if (type === 'IDAT') {
      if (idatClosed) throw new Error('PNG IDAT 必须连续');
      sawIdat = true;
      idatParts.push(data);
    } else if (type === 'IEND') {
      if (length !== 0) throw new Error('PNG IEND 长度必须为 0');
      if (!sawIdat) throw new Error('PNG 缺少 IDAT');
      if (chunkEnd !== buffer.length) throw new Error('PNG IEND 后存在多余数据');
      sawIend = true;
      position = chunkEnd;
      break;
    }

    if (type !== 'IDAT' && sawIdat) idatClosed = true;

    position = chunkEnd;
    chunkIndex++;
  }

  if (!header) throw new Error('PNG 缺少 IHDR');
  if (!sawIdat) throw new Error('PNG 缺少 IDAT');
  if (!sawIend) throw new Error('PNG 缺少 IEND');
  return { header, idatParts };
}

function validateHeader(header) {
  const { width, height, bitDepth, colorType, compression, filterMethod, interlace } = header;
  if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw new Error(`PNG 尺寸超出允许范围 1..${MAX_DIMENSION}`);
  }
  if (width * height > MAX_PIXELS) throw new Error('PNG 像素总数超过上限');
  if (bitDepth !== 8) throw new Error('仅支持 8 位 PNG');
  if (colorType !== 2 && colorType !== 6) throw new Error('仅支持 RGB 或 RGBA PNG');
  if (compression !== 0 || filterMethod !== 0) throw new Error('PNG 压缩或过滤方法无效');
  if (interlace !== 0) throw new Error('仅支持非隔行 PNG');
}

function inflateIdat(idatParts, expectedBytes) {
  let compressed;
  if (idatParts.length === 1) {
    compressed = idatParts[0];
  } else {
    let total = 0;
    for (const part of idatParts) total += part.length;
    compressed = Buffer.allocUnsafe(total);
    let offset = 0;
    for (const part of idatParts) {
      part.copy(compressed, offset);
      offset += part.length;
    }
  }

  let inflated;
  try {
    inflated = zlib.inflateSync(compressed, {
      info: true,
      maxOutputLength: expectedBytes,
    });
  } catch (error) {
    if (error && error.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error('PNG 解压数据超过上限');
    }
    throw new Error('PNG IDAT 解压失败');
  }

  if (!inflated.engine || inflated.engine.bytesWritten !== compressed.length) {
    throw new Error('PNG IDAT 包含多余压缩数据');
  }
  if (inflated.buffer.length !== expectedBytes) {
    throw new Error('PNG 解压数据长度与 IHDR 不匹配');
  }
  return inflated.buffer;
}

function analyzePixels(raw, width, height, channels) {
  const rowBytes = width * channels;
  const rowLength = rowBytes + 1;

  for (let row = 0; row < height; row++) {
    const filter = raw[row * rowLength];
    if (filter > 4) throw new Error(`不支持的 PNG 过滤器类型: ${filter}`);
  }

  const previousLuma = new Float64Array(width);
  const currentLuma = new Float64Array(width);
  let lumaSum = 0;
  let lumaSquares = 0;
  let shadowCount = 0;
  let highlightCount = 0;
  let edgeSum = 0;
  let edgePairs = 0;

  for (let row = 0; row < height; row++) {
    const rowStart = row * rowLength;
    const filter = raw[rowStart];
    const currentStart = rowStart + 1;
    const previousStart = row > 0 ? currentStart - rowLength : -1;

    if (filter === 1) {
      for (let index = 0; index < rowBytes; index++) {
        const left = index >= channels ? raw[currentStart + index - channels] : 0;
        raw[currentStart + index] = (raw[currentStart + index] + left) & 0xff;
      }
    } else if (filter === 2) {
      for (let index = 0; index < rowBytes; index++) {
        const up = previousStart >= 0 ? raw[previousStart + index] : 0;
        raw[currentStart + index] = (raw[currentStart + index] + up) & 0xff;
      }
    } else if (filter === 3) {
      for (let index = 0; index < rowBytes; index++) {
        const left = index >= channels ? raw[currentStart + index - channels] : 0;
        const up = previousStart >= 0 ? raw[previousStart + index] : 0;
        raw[currentStart + index] = (raw[currentStart + index] + ((left + up) >> 1)) & 0xff;
      }
    } else if (filter === 4) {
      for (let index = 0; index < rowBytes; index++) {
        const left = index >= channels ? raw[currentStart + index - channels] : 0;
        const up = previousStart >= 0 ? raw[previousStart + index] : 0;
        const upperLeft = previousStart >= 0 && index >= channels
          ? raw[previousStart + index - channels]
          : 0;
        raw[currentStart + index] = (
          raw[currentStart + index] + paeth(left, up, upperLeft)
        ) & 0xff;
      }
    }

    for (let column = 0; column < width; column++) {
      const pixelStart = currentStart + column * channels;
      const luma = 0.2126 * raw[pixelStart]
        + 0.7152 * raw[pixelStart + 1]
        + 0.0722 * raw[pixelStart + 2];
      currentLuma[column] = luma;
      lumaSum += luma;
      lumaSquares += luma * luma;
      if (luma < 35) shadowCount++;
      if (luma > 240) highlightCount++;

      if (column > 0) {
        edgeSum += Math.abs(luma - currentLuma[column - 1]);
        edgePairs++;
      }
      if (row > 0) {
        edgeSum += Math.abs(luma - previousLuma[column]);
        edgePairs++;
      }
    }

    for (let column = 0; column < width; column++) {
      const exchange = previousLuma[column];
      previousLuma[column] = currentLuma[column];
      currentLuma[column] = exchange;
    }
  }

  const pixelCount = width * height;
  const mean = lumaSum / pixelCount;
  const variance = Math.max(0, lumaSquares / pixelCount - mean * mean);
  return {
    width,
    height,
    mean,
    shadow: shadowCount / pixelCount,
    highlight: highlightCount / pixelCount,
    contrast: Math.sqrt(variance),
    edge: edgePairs === 0 ? 0 : edgeSum / edgePairs,
  };
}

export function analyzePng(input) {
  const buffer = asBuffer(input);
  const { header, idatParts } = parseChunks(buffer);
  validateHeader(header);

  const channels = header.colorType === 6 ? 4 : 3;
  const expectedBytes = header.height * (header.width * channels + 1);
  if (expectedBytes > MAX_DECOMPRESSED_BYTES) {
    throw new Error('PNG 解压数据超过上限');
  }

  const raw = inflateIdat(idatParts, expectedBytes);
  return analyzePixels(raw, header.width, header.height, channels);
}
