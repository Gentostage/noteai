import { exifSignature, orientationExif, readExifOrientation } from './exif'
import { check, ImageEdits, oriented, type CleanImage } from './image-format'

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

export function cleanJpeg(input: Buffer): CleanImage {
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
