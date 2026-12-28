import { describe, expect, it } from 'vitest'
import { cleanImage } from '../server/files/image'
import { avif, gif, gpsExif, jpeg, jpegPixels, jpegSegment, location, png, pngChunk, pngPixels, webp, webpChunk, webpPixels, xmp } from './image-fixtures'

describe('Проверка и очистка картинок', () => {
  it('сохраняет поворот JPEG и отсечки скана, удаляет GPS, XMP и комментарий', () => {
    const input = jpeg(
      jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), gpsExif(6, true)])),
      jpegSegment(0xe1, Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0'), xmp])),
      jpegSegment(0xfe, Buffer.from(location)),
    )
    const result = cleanImage(input)
    expect(result).toMatchObject({ type: 'image/jpeg', width: 2, height: 3 })
    expect(result?.data.includes(location)).toBe(false)
    expect(result?.data.subarray(-jpegPixels.length)).toEqual(jpegPixels)
    expect(cleanImage(result!.data)).toEqual(result)
    expect(input.includes(location)).toBe(true)
  })

  it('удаляет EXIF GPS и текстовые геометки PNG, сохраняет поворот и кадры APNG', () => {
    const input = png([
      pngChunk('eXIf', gpsExif(8)),
      pngChunk('tEXt', Buffer.from(`Location\0${location}`)),
      pngChunk('iTXt', Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\0\0\0\0'), xmp])),
    ], true)
    const result = cleanImage(input)
    expect(result).toMatchObject({ type: 'image/png', width: 2, height: 3 })
    expect(result?.data.includes(location)).toBe(false)
    expect(result?.data.includes(pngPixels)).toBe(true)
    expect(result?.data.subarray(result.data.indexOf('acTL') - 4)).toEqual(
      png([], true).subarray(png([], true).indexOf('acTL') - 4),
    )
    expect(cleanImage(result!.data)).toEqual(result)
  })

  it('сохраняет поворот и кадры WebP при удалении GPS и XMP', () => {
    const input = webp([webpChunk('EXIF', gpsExif(5)), webpChunk('XMP ', xmp)], 0x0c, true)
    const result = cleanImage(input)
    expect(result).toMatchObject({ type: 'image/webp', width: 2, height: 3 })
    expect(result?.data.includes(location)).toBe(false)
    expect(result?.data.includes(webpPixels)).toBe(true)
    expect(result?.data[20]).toBe(0x0a)
    expect(result?.data.readUInt32LE(4)).toBe(result!.data.length - 8)
    expect(result?.data.subarray(30, result.data.indexOf('EXIF'))).toEqual(webp([], 0, true).subarray(30))
    expect(cleanImage(result!.data)).toEqual(result)
  })

  it('сохраняет все кадры GIF, удаляет комментарий', () => {
    expect(cleanImage(gif(true))).toEqual({ data: gif(), type: 'image/gif', width: 1, height: 1 })
  })

  it('проверяет свойства основного изображения AVIF и сохраняет смещения при очистке', () => {
    const input = avif({ withMetadata: true, rotation: 1, crop: true })
    const result = cleanImage(input)
    expect(result).toMatchObject({ type: 'image/avif', width: 1, height: 2 })
    expect(result?.data.length).toBe(input.length)
    expect(result?.data.indexOf('mdat')).toBe(input.indexOf('mdat'))
    expect(result?.data.includes(location)).toBe(false)
    expect(result?.data.includes('irot')).toBe(true)
    expect(result?.data.subarray(input.indexOf('mdat'), input.indexOf('mdat') + 33)).toEqual(
      input.subarray(input.indexOf('mdat'), input.indexOf('mdat') + 33),
    )
    expect(cleanImage(result!.data)).toEqual(result)
  })

  it('сохраняет смещения и сжатые кадры анимации AVIF при удалении метаданных', () => {
    const input = avif({ withMetadata: true, animation: true })
    const result = cleanImage(input)
    expect(result).toMatchObject({ type: 'image/avif', width: 2, height: 2 })
    expect(result?.data.length).toBe(input.length)
    expect(result?.data.includes(location)).toBe(false)
    expect(result?.data.subarray(input.indexOf('stco'), input.indexOf('udta') - 4)).toEqual(
      input.subarray(input.indexOf('stco'), input.indexOf('udta') - 4),
    )
    expect(result?.data.subarray(-58)).toEqual(input.subarray(-58))
  })

  it('сохраняет файлы без метаданных', () => {
    for (const data of [jpeg(), png(), webp(), gif(), avif()]) expect(cleanImage(data)?.data).toEqual(data)
  })

  it('отклоняет чужую сигнатуру, обрыв и повреждённую структуру', () => {
    expect(cleanImage(Buffer.from('<svg></svg>'))).toBeNull()
    for (const data of [jpeg(), png(), webp(), gif(), avif()]) {
      for (let length = 0; length < data.length; length++) {
        expect(cleanImage(data.subarray(0, length))).toBeNull()
      }
    }
    const invalidPng = png()
    invalidPng.writeUInt8(invalidPng.readUInt8(20) ^ 1, 20)
    expect(cleanImage(invalidPng)).toBeNull()
    const invalidAvif = avif()
    invalidAvif.writeUInt32BE(0xffffff, invalidAvif.indexOf('mdat') - 4)
    expect(cleanImage(invalidAvif)).toBeNull()
    const invalidWebp = webp()
    invalidWebp[20] = 0
    expect(cleanImage(invalidWebp)).toBeNull()
  })
})
