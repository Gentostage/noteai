import { crc32 } from 'node:zlib'
import { EngineError } from '../engine/errors'
import { cleanAvif } from './avif'
import { exifSignature, orientationExif, readExifOrientation } from './exif'

interface Dimensions { width: number, height: number }
interface CleanImage extends Dimensions {
  data: Buffer
  type: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'image/avif'
}

export class PhotoFormatError extends EngineError {
  constructor() {
    super('VALIDATION', 'Для чата подходят статические изображения PNG, JPEG, WebP и GIF.')
  }
}

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')
const pngKeep = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'bKGD', 'pHYs',
  'cICP', 'mDCv', 'cLLi', 'acTL', 'fcTL', 'fdAT',
])

function check(condition: unknown): asserts condition {
  if (!condition) throw new RangeError('Некорректная структура изображения')
}

// Заменяем только метаданные. Сжатые данные копируются целыми диапазонами.
class ImageEdits {
  private output?: Buffer
  private written = 0
  private copied = 0

  constructor(private input: Buffer) {}

  replace(start: number, end: number, replacement?: Buffer) {
    const output = this.output ??= Buffer.allocUnsafe(this.input.length)
    this.written += this.input.copy(output, this.written, this.copied, start)
    if (replacement) this.written += replacement.copy(output, this.written)
    this.copied = end
  }

  finish(end = this.input.length) {
    if (!this.output) return this.input.subarray(0, end)
    this.written += this.input.copy(this.output, this.written, this.copied, end)
    return this.output.subarray(0, this.written)
  }
}

function oriented({ width, height }: Dimensions, orientation?: number): Dimensions {
  return orientation && orientation >= 5 ? { width: height, height: width } : { width, height }
}

function pngExif(orientation: number) {
  const data = orientationExif(orientation)
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length)
  chunk.write('eXIf', 4)
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}

function cleanPng(input: Buffer, staticOnly: boolean): CleanImage {
  const edits = new ImageEdits(input)
  let width = 0
  let height = 0
  let color = 0
  let palette = false
  let sawIdat = false
  let imageBytes = 0
  let zlibHeader = 0
  let imageEnded = false
  let frames = 0
  let frameControls = 0
  let frameNeedsData = false
  let sequence = 0
  let orientation: number | undefined
  for (let offset = 8; offset < input.length;) {
    check(offset + 12 <= input.length)
    const length = input.readUInt32BE(offset)
    const start = offset + 8
    const end = start + length
    check(end + 4 <= input.length)
    const name = input.toString('latin1', offset + 4, start)
    check(/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(name))
    check(crc32(input.subarray(offset + 4, end)) === input.readUInt32BE(end))
    check(offset !== 8 || name === 'IHDR')
    if (sawIdat && name !== 'IDAT') imageEnded = true
    switch (name) {
      case 'IHDR': {
        check(offset === 8 && length === 13)
        width = input.readUInt32BE(start)
        height = input.readUInt32BE(start + 4)
        const depth = input.readUInt8(start + 8)
        color = input.readUInt8(start + 9)
        const depths: Readonly<Record<number, readonly number[]>> = {
          0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16],
        }
        check(width && height && width <= 0x7fffffff && height <= 0x7fffffff && depths[color]?.includes(depth))
        check(input.readUInt8(start + 10) === 0 && input.readUInt8(start + 11) === 0 && input.readUInt8(start + 12) <= 1)
        break
      }
      case 'PLTE':
        check(color !== 0 && color !== 4 && !palette && !sawIdat && length > 0 && length <= 768 && length % 3 === 0)
        palette = true
        break
      case 'IDAT':
        check(!imageEnded && (color !== 3 || palette))
        sawIdat = true
        for (let byte = 0; byte < Math.min(length, 2 - imageBytes); byte++) zlibHeader = (zlibHeader << 8) | input.readUInt8(start + byte)
        imageBytes += length
        if (length) frameNeedsData = false
        break
      case 'acTL':
        check(!staticOnly && !frames && !sawIdat && length === 8)
        frames = input.readUInt32BE(start)
        check(frames > 0)
        break
      case 'fcTL':
        check(frames && !frameNeedsData && length === 26 && input.readUInt32BE(start) === sequence++)
        frameControls++
        frameNeedsData = true
        check(frameControls <= frames)
        check(input.readUInt32BE(start + 4) > 0 && input.readUInt32BE(start + 8) > 0)
        check(input.readUInt32BE(start + 4) + input.readUInt32BE(start + 12) <= width)
        check(input.readUInt32BE(start + 8) + input.readUInt32BE(start + 16) <= height)
        check(input.readUInt8(start + 24) <= 2 && input.readUInt8(start + 25) <= 1)
        break
      case 'fdAT':
        check(imageBytes && frameControls && length >= 4 && input.readUInt32BE(start) === sequence++)
        if (length > 4) frameNeedsData = false
        break
      case 'eXIf': {
        const firstOrientation = orientation === undefined ? readExifOrientation(input.subarray(start, end)) : undefined
        orientation ??= firstOrientation
        edits.replace(offset, end + 4, firstOrientation && firstOrientation !== 1 ? pngExif(firstOrientation) : undefined)
        break
      }
      case 'IEND':
        check(length === 0 && end + 4 === input.length && imageBytes >= 6 && frameControls === frames && !frameNeedsData)
        check((zlibHeader & 0x0f20) === 0x0800 && zlibHeader >>> 12 <= 7 && zlibHeader % 31 === 0)
        return { data: edits.finish(), type: 'image/png', ...oriented({ width, height }, orientation) }
      default:
        if (!pngKeep.has(name)) {
          check(name.charAt(0) === name.charAt(0).toLowerCase())
          edits.replace(offset, end + 4)
        }
    }
    offset = end + 4
  }
  throw new RangeError('В PNG отсутствует IEND')
}

const jpegFrames = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])

function jpegExif(orientation: number) {
  const data = orientationExif(orientation)
  const header = Buffer.from([0xff, 0xe1, 0, 2 + exifSignature.length + data.length])
  return Buffer.concat([header, exifSignature, data])
}

function jpegScanEnd(input: Buffer, offset: number): number {
  while (offset < input.length) {
    const start = input.indexOf(0xff, offset)
    check(start >= 0)
    offset = start + 1
    while (offset < input.length && input.readUInt8(offset) === 0xff) offset++
    check(offset < input.length)
    const marker = input.readUInt8(offset)
    if (marker !== 0 && !(marker >= 0xd0 && marker <= 0xd7)) return start
    offset++
  }
  return input.length
}

function cleanJpeg(input: Buffer): CleanImage {
  const edits = new ImageEdits(input)
  let width = 0
  let height = 0
  let components = 0
  let coding = 0
  let quantization = false
  let huffman = false
  let scans = 0
  let orientation: number | undefined
  for (let offset = 2; offset < input.length;) {
    const start = offset
    check(input.readUInt8(offset++) === 0xff)
    while (offset < input.length && input.readUInt8(offset) === 0xff) offset++
    check(offset < input.length)
    const marker = input.readUInt8(offset++)
    if (marker === 0xd9) {
      check(width && height && scans)
      return { data: edits.finish(offset), type: 'image/jpeg', ...oriented({ width, height }, orientation) }
    }
    if (marker === 0x01) continue
    check(marker >= 0xc0 && marker <= 0xfe && !(marker >= 0xd0 && marker <= 0xd8))
    check(offset + 2 <= input.length)
    const length = input.readUInt16BE(offset)
    const end = offset + length
    const payload = offset + 2
    check(length >= 2 && end <= input.length)
    offset = end
    if (jpegFrames.has(marker)) {
      check(!width && length >= 11)
      coding = marker
      height = input.readUInt16BE(payload + 1)
      width = input.readUInt16BE(payload + 3)
      components = input.readUInt8(payload + 5)
      check(width && height && components && length === 8 + 3 * components)
    } else if (marker === 0xda) {
      check(width && length >= 8)
      check(quantization || (coding & 3) === 3)
      check(huffman || (coding & 8) !== 0)
      const channels = input.readUInt8(payload)
      check(channels && channels <= components && length === 6 + 2 * channels)
      offset = jpegScanEnd(input, end)
      check(offset > end)
      scans++
    } else if (marker === 0xdb) {
      check(length >= 67)
      quantization = true
    } else if (marker === 0xc4) {
      check(length >= 20)
      huffman = true
    } else if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      const data = input.subarray(payload, end)
      const jpegColorInfo = (marker === 0xe0 && data.length >= 14 && data.toString('latin1', 0, 5) === 'JFIF\0'
          && data.length === 14 + 3 * data.readUInt8(12) * data.readUInt8(13))
        || (marker === 0xe2 && data.length >= 14 && data.toString('latin1', 0, 12) === 'ICC_PROFILE\0')
        || (marker === 0xee && data.length === 12 && data.toString('latin1', 0, 5) === 'Adobe')
      if (jpegColorInfo) continue
      const firstOrientation = marker === 0xe1 && orientation === undefined && data.subarray(0, 6).equals(exifSignature)
        ? readExifOrientation(data)
        : undefined
      orientation ??= firstOrientation
      edits.replace(start, end, firstOrientation && firstOrientation !== 1 ? jpegExif(firstOrientation) : undefined)
    }
  }
  throw new RangeError('В JPEG отсутствует EOI')
}

function gifBlocks(input: Buffer, start: number) {
  let offset = start
  while (offset < input.length) {
    const length = input.readUInt8(offset++)
    if (length === 0) return offset
    offset += length
  }
  throw new RangeError('Оборванный блок GIF')
}

function cleanGif(input: Buffer, staticOnly: boolean): CleanImage {
  check(input.length >= 14)
  const width = input.readUInt16LE(6)
  const height = input.readUInt16LE(8)
  const flags = input.readUInt8(10)
  const globalPalette = (flags & 0x80) !== 0
  const edits = new ImageEdits(input)
  let images = 0
  check(width && height)
  for (let offset = globalPalette ? 13 + 3 * (2 << (flags & 7)) : 13; offset < input.length;) {
    const start = offset
    const block = input.readUInt8(offset++)
    if (block === 0x3b) {
      check(images && offset === input.length)
      return { data: edits.finish(), type: 'image/gif', width, height }
    }
    if (block === 0x2c) {
      check(!staticOnly || images === 0)
      check(offset + 9 <= input.length)
      const frameWidth = input.readUInt16LE(offset + 4)
      const frameHeight = input.readUInt16LE(offset + 6)
      const frameFlags = input.readUInt8(offset + 8)
      const localPalette = (frameFlags & 0x80) !== 0
      check(frameWidth && frameHeight && (globalPalette || localPalette))
      check(input.readUInt16LE(offset) + frameWidth <= width && input.readUInt16LE(offset + 2) + frameHeight <= height)
      offset += 9 + (localPalette ? 3 * (2 << (frameFlags & 7)) : 0)
      check(offset + 2 <= input.length)
      const codeSize = input.readUInt8(offset)
      check(codeSize >= 2 && codeSize <= 8 && input.readUInt8(offset + 1) > 0)
      offset = gifBlocks(input, offset + 1)
      images++
      continue
    }
    check(block === 0x21 && offset < input.length)
    const label = input.readUInt8(offset++)
    if (label === 0xf9) {
      check(offset + 6 <= input.length && input.readUInt8(offset) === 4 && input.readUInt8(offset + 5) === 0)
      offset += 6
      continue
    }
    if (label === 0x01) check(!staticOnly && offset + 13 <= input.length && input.readUInt8(offset) === 12)
    if (label === 0xff) check(offset + 12 <= input.length && input.readUInt8(offset) === 11)
    const application = label === 0xff ? input.toString('latin1', offset + 1, offset + 12) : ''
    offset = gifBlocks(input, offset)
    if (label !== 0x01 && !['NETSCAPE2.0', 'ANIMEXTS1.0', 'ICCRGBG1012'].includes(application)) {
      edits.replace(start, offset)
    }
  }
  throw new RangeError('В GIF отсутствует конец потока')
}

function webpChunk(input: Buffer, offset: number, limit: number) {
  check(offset + 8 <= limit)
  const length = input.readUInt32LE(offset + 4)
  const start = offset + 8
  const end = start + length
  const next = end + (length & 1)
  check(next <= limit && (next === end || input.readUInt8(end) === 0))
  return { name: input.toString('latin1', offset, offset + 4), start, end, next, length }
}

function webpDimensions(input: Buffer, start: number, end: number, name: string): Dimensions {
  const length = end - start
  if (name === 'VP8 ') {
    check(length > 10 && (input.readUInt8(start) & 1) === 0 && input.readUIntBE(start + 3, 3) === 0x9d012a)
    const partition = input.readUIntLE(start, 3) >>> 5
    check(partition > 0 && partition <= length - 10)
    const width = input.readUInt16LE(start + 6) & 0x3fff
    const height = input.readUInt16LE(start + 8) & 0x3fff
    check(width && height)
    return { width, height }
  }
  check(length > 5 && input.readUInt8(start) === 0x2f)
  const dimensions = input.readUInt32LE(start + 1)
  check((dimensions >>> 29) === 0)
  return { width: (dimensions & 0x3fff) + 1, height: ((dimensions >>> 14) & 0x3fff) + 1 }
}

function cleanWebpFrame(input: Buffer, canvas: Dimensions) {
  check(input.length >= 16)
  const width = input.readUIntLE(6, 3) + 1
  const height = input.readUIntLE(9, 3) + 1
  check(input.readUIntLE(0, 3) * 2 + width <= canvas.width)
  check(input.readUIntLE(3, 3) * 2 + height <= canvas.height && input.readUInt8(15) <= 3)
  const edits = new ImageEdits(input)
  let alpha = false
  let image = false
  for (let offset = 16; offset < input.length;) {
    const chunk = webpChunk(input, offset, input.length)
    if (chunk.name === 'ALPH') {
      check(!alpha && !image && chunk.length > 1)
      alpha = true
    } else if (chunk.name === 'VP8 ' || chunk.name === 'VP8L') {
      check(!image && (chunk.name === 'VP8 ' || !alpha))
      const dimensions = webpDimensions(input, chunk.start, chunk.end, chunk.name)
      check(dimensions.width === width && dimensions.height === height)
      image = true
    } else {
      edits.replace(offset, chunk.next)
    }
    offset = chunk.next
  }
  check(image)
  return edits.finish()
}

function packWebpChunk(name: string, payload: Buffer) {
  const chunk = Buffer.alloc(8 + payload.length + (payload.length & 1))
  chunk.write(name)
  chunk.writeUInt32LE(payload.length, 4)
  payload.copy(chunk, 8)
  return chunk
}

function webpExif(original: Buffer, orientation: number) {
  const data = orientationExif(orientation)
  const prefixed = original.subarray(0, exifSignature.length).equals(exifSignature)
  const payload = prefixed ? Buffer.concat([exifSignature, data]) : data
  return packWebpChunk('EXIF', payload)
}

function cleanWebp(input: Buffer, staticOnly: boolean): CleanImage {
  check(input.length >= 20 && input.readUInt32LE(4) + 8 === input.length)
  const edits = new ImageEdits(input)
  let canvas: Dimensions | undefined
  let still: Dimensions | undefined
  let flags = 0
  let animation = false
  let frames = 0
  let alpha = false
  let orientation: number | undefined
  for (let offset = 12; offset < input.length;) {
    const { name, start, end, next, length } = webpChunk(input, offset, input.length)
    switch (name) {
      case 'VP8X': {
        check(offset === 12 && length === 10)
        const width = input.readUIntLE(start + 4, 3) + 1
        const height = input.readUIntLE(start + 7, 3) + 1
        flags = input.readUInt8(start)
        check(width * height <= 0xffffffff && (flags & 0xc1) === 0 && input.readUIntLE(start + 1, 3) === 0)
        canvas = { width, height }
        break
      }
      case 'VP8 ':
      case 'VP8L':
        check(!still && !animation && (name === 'VP8 ' || !alpha))
        still = webpDimensions(input, start, end, name)
        break
      case 'ALPH':
        check(canvas && !alpha && !still && !animation && length > 1)
        alpha = true
        break
      case 'ANIM':
        check(!staticOnly && canvas && (flags & 2) && !animation && !still && !alpha && length === 6)
        animation = true
        break
      case 'ANMF': {
        check(canvas && animation)
        const frame = cleanWebpFrame(input.subarray(start, end), canvas)
        if (frame.length !== length) edits.replace(offset, next, packWebpChunk('ANMF', frame))
        frames++
        break
      }
      case 'ICCP':
        check(canvas && length > 0)
        break
      case 'EXIF': {
        check(canvas)
        const original = input.subarray(start, end)
        const firstOrientation = orientation === undefined ? readExifOrientation(original) : undefined
        orientation ??= firstOrientation
        edits.replace(offset, next, firstOrientation && firstOrientation !== 1 ? webpExif(original, firstOrientation) : undefined)
        break
      }
      default:
        edits.replace(offset, next)
    }
    offset = next
  }

  check(animation ? frames > 0 : still && !(flags & 2))
  if (canvas && still) check(canvas.width === still.width && canvas.height === still.height)
  const dimensions = canvas ?? still
  check(dimensions)
  const newFlags = (flags & ~0x0c) | (orientation && orientation !== 1 ? 0x08 : 0)
  let data = edits.finish()
  if (data.length !== input.length || newFlags !== flags) {
    if (data.buffer === input.buffer) data = Buffer.from(data)
    data.writeUInt32LE(data.length - 8, 4)
    if (canvas) data[20] = newFlags
  }
  return { data, type: 'image/webp', ...oriented(dimensions, orientation) }
}

export function cleanImage(input: Buffer, { staticOnly = false } = {}): CleanImage | null {
  if (input.length < 8) return null
  try {
    if (input.subarray(0, 8).equals(pngSignature)) return cleanPng(input, staticOnly)
    if (input.readUInt16BE() === 0xffd8) return cleanJpeg(input)
    const signature = input.toString('latin1', 0, 6)
    if (signature === 'GIF87a' || signature === 'GIF89a') return cleanGif(input, staticOnly)
    if (input.length >= 12 && input.toString('latin1', 0, 4) === 'RIFF' && input.toString('latin1', 8, 12) === 'WEBP') return cleanWebp(input, staticOnly)
    if (!staticOnly && input.toString('latin1', 4, 8) === 'ftyp') return cleanAvif(input)
    return null
  } catch (error) {
    if (error instanceof RangeError) return null
    throw error
  }
}
