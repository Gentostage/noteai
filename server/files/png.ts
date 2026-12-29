import { crc32 } from 'node:zlib'
import { orientationExif, readExifOrientation } from './exif'
import { check, ImageEdits, oriented, type CleanImage } from './image-format'

const pngKeep = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'bKGD', 'pHYs',
  'cICP', 'mDCv', 'cLLi', 'acTL', 'fcTL', 'fdAT',
])

function pngExif(orientation: number) {
  const data = orientationExif(orientation)
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length)
  chunk.write('eXIf', 4)
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}

export function cleanPng(input: Buffer, staticOnly: boolean): CleanImage {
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
