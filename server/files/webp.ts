import { exifSignature, orientationExif, readExifOrientation } from './exif'
import { check, ImageEdits, oriented, type CleanImage, type Dimensions } from './image-format'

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

export function cleanWebp(input: Buffer, staticOnly: boolean): CleanImage {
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
