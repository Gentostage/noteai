import { EngineError } from '../engine/errors'
import { cleanAvif } from './avif'
import { cleanGif } from './gif'
import type { CleanImage } from './image-format'
import { cleanJpeg } from './jpeg'
import { cleanPng } from './png'
import { cleanWebp } from './webp'

export class PhotoFormatError extends EngineError {
  constructor() {
    super('VALIDATION', 'Для чата подходят статические изображения PNG, JPEG, WebP и GIF.')
  }
}

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')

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
