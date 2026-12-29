import { check, ImageEdits, type CleanImage } from './image-format'

function gifBlocks(input: Buffer, start: number) {
  let offset = start
  while (offset < input.length) {
    const length = input.readUInt8(offset++)
    if (length === 0) return offset
    offset += length
  }
  throw new RangeError('Оборванный блок GIF')
}

export function cleanGif(input: Buffer, staticOnly: boolean): CleanImage {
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
