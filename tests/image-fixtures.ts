import { crc32, deflateSync } from 'node:zlib'

export const location = 'Test GPS location'
export const xmp = Buffer.from(`<x:xmpmeta xmlns:x="adobe:ns:meta/">${location}</x:xmpmeta>`)

export function uint32(value: number) {
  const data = Buffer.alloc(4)
  data.writeUInt32BE(value)
  return data
}

export function gpsExif(orientation = 6, bigEndian = false) {
  const data = Buffer.alloc(94)
  const u16 = (value: number, offset: number) => bigEndian ? data.writeUInt16BE(value, offset) : data.writeUInt16LE(value, offset)
  const u32 = (value: number, offset: number) => bigEndian ? data.writeUInt32BE(value, offset) : data.writeUInt32LE(value, offset)
  const entry = (offset: number, tag: number, type: number, count: number, value: number) => {
    u16(tag, offset)
    u16(type, offset + 2)
    u32(count, offset + 4)
    if (type === 3 && count === 1) u16(value, offset + 8)
    else u32(value, offset + 8)
  }
  data.write(bigEndian ? 'MM' : 'II')
  u16(42, 2)
  u32(8, 4)
  u16(2, 8)
  entry(10, 0x0112, 3, 1, orientation)
  entry(22, 0x8825, 4, 1, 38)
  u16(2, 38)
  entry(40, 0x0002, 5, 3, 70)
  entry(52, 0x0012, 2, location.length + 1, 94)
  for (let offset = 70; offset < 94; offset += 8) {
    u32(37, offset)
    u32(1, offset + 4)
  }
  return Buffer.concat([data, Buffer.from(`${location}\0`)])
}

export function jpegSegment(marker: number, data: Buffer) {
  const header = Buffer.from([0xff, marker, 0, 0])
  header.writeUInt16BE(data.length + 2, 2)
  return Buffer.concat([header, data])
}

export const jpegPixels = Buffer.from([0x3f, 0xff, 0xd9])

export function jpeg(...metadata: Buffer[]) {
  // Один блок 8×8. Нулевые DC и AC дают сплошной серый кадр.
  const table = Buffer.concat([Buffer.from([1]), Buffer.alloc(15), Buffer.from([0])])
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...metadata,
    jpegSegment(0xdb, Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)])),
    jpegSegment(0xc0, Buffer.from([8, 0, 2, 0, 3, 1, 1, 0x11, 0])),
    jpegSegment(0xc4, Buffer.concat([Buffer.from([0]), table, Buffer.from([0x10]), table])),
    jpegSegment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])),
    jpegPixels,
  ])
}

export function pngChunk(name: string, data = Buffer.alloc(0)) {
  const content = Buffer.concat([Buffer.from(name), data])
  return Buffer.concat([uint32(data.length), content, uint32(crc32(content))])
}

export const pngPixels = deflateSync(Buffer.alloc(2 * (1 + 3 * 3)))

export function png(metadata: Buffer[] = [], animation = false) {
  const dimensions = Buffer.concat([uint32(3), uint32(2)])
  const header = pngChunk('IHDR', Buffer.concat([dimensions, Buffer.from([8, 2, 0, 0, 0])]))
  const firstFrame = animation ? [
    pngChunk('acTL', Buffer.concat([uint32(2), uint32(0)])),
    pngChunk('fcTL', Buffer.concat([uint32(0), dimensions, Buffer.alloc(8), Buffer.from([0, 1, 0, 10, 0, 0])])),
  ] : []
  const secondFrame = animation ? [
    pngChunk('fcTL', Buffer.concat([uint32(1), dimensions, Buffer.alloc(8), Buffer.from([0, 1, 0, 10, 0, 0])])),
    pngChunk('fdAT', Buffer.concat([uint32(2), pngPixels])),
  ] : []
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), header, ...metadata,
    ...firstFrame, pngChunk('IDAT', pngPixels), ...secondFrame, pngChunk('IEND'),
  ])
}

export function webpChunk(name: string, payload: Buffer) {
  const header = Buffer.alloc(8)
  header.write(name)
  header.writeUInt32LE(payload.length, 4)
  return Buffer.concat([header, payload, Buffer.alloc(payload.length % 2)])
}

const opaqueWebp = Buffer.from([0x2f, 2, 0x40, 0, 0, 0x88, 0x88, 0xfe, 0x07])
export const webpPixels = webpChunk('VP8L', opaqueWebp)

export function webp(metadata: Buffer[] = [], flags = 0, animation = false) {
  // VP8L 3×2: односимвольные деревья для R=G=B=0, A=255, без преобразований.
  const extended = flags || animation
    ? [webpChunk('VP8X', Buffer.from([flags | (animation ? 2 : 0), 0, 0, 0, 2, 0, 0, 1, 0, 0]))]
    : []
  const frame = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0, 2, 0, 0, 1, 0, 0, 100, 0, 0, 0]), webpPixels])
  const pixels = animation ? [webpChunk('ANIM', Buffer.alloc(6)), webpChunk('ANMF', frame), webpChunk('ANMF', frame)] : [webpPixels]
  const payload = Buffer.concat([Buffer.from('WEBP'), ...extended, ...pixels, ...metadata])
  const header = Buffer.alloc(8)
  header.write('RIFF')
  header.writeUInt32LE(payload.length, 4)
  return Buffer.concat([header, payload])
}

export function gif(comment = false) {
  const header = Buffer.concat([Buffer.from('GIF89a'), Buffer.from('01000100800000000000ffffff', 'hex')])
  const loop = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0'), Buffer.from([3, 1, 0, 0, 0])])
  const frame = Buffer.from('21f904000a0000002c0000000001000100000202440100', 'hex')
  const metadata = comment ? Buffer.concat([Buffer.from([0x21, 0xfe, location.length]), Buffer.from(location), Buffer.from([0])]) : Buffer.alloc(0)
  return Buffer.concat([header, loop, frame, metadata, frame, Buffer.from([0x3b])])
}

function avifBox(name: string, ...data: Buffer[]) {
  return Buffer.concat([uint32(8 + data.reduce((length, part) => length + part.length, 0)), Buffer.from(name), ...data])
}

const av1Codec = Buffer.from([0x81, 13, 12, 0])

function avifMovie(pixelLength: number, mediaOffset: number) {
  const matrix = Buffer.from('000100000000000000000000000000000001000000000000000000000000000040000000', 'hex')
  const trackHeader = Buffer.concat([uint32(7), Buffer.alloc(8), uint32(1), uint32(0), uint32(2), Buffer.alloc(16), matrix, uint32(2 << 16), uint32(2 << 16)])
  const sample = Buffer.alloc(78)
  sample.writeUInt16BE(1, 6)
  sample.writeUInt16BE(2, 24)
  sample.writeUInt16BE(2, 26)
  sample.writeUInt32BE(72 << 16, 28)
  sample.writeUInt32BE(72 << 16, 32)
  sample.writeUInt16BE(1, 40)
  sample.writeUInt16BE(24, 74)
  sample.writeInt16BE(-1, 76)
  const sampleTable = avifBox('stbl',
    avifBox('stsd', uint32(0), uint32(1), avifBox('av01', sample, avifBox('av1C', av1Codec))),
    avifBox('stts', uint32(0), uint32(1), uint32(2), uint32(1)),
    avifBox('stsc', uint32(0), uint32(1), uint32(1), uint32(2), uint32(1)),
    avifBox('stsz', uint32(0), uint32(pixelLength), uint32(2)),
    avifBox('stco', uint32(0), uint32(1), uint32(mediaOffset)),
  )
  const media = avifBox('mdia',
    avifBox('mdhd', uint32(0), Buffer.alloc(8), uint32(1), uint32(2), Buffer.from([0x55, 0xc4, 0, 0])),
    avifBox('hdlr', uint32(0), uint32(0), Buffer.from('pict'), Buffer.alloc(12), Buffer.from('libavif\0')),
    avifBox('minf', avifBox('vmhd', uint32(1), Buffer.alloc(8)),
      avifBox('dinf', avifBox('dref', uint32(0), uint32(1), avifBox('url ', uint32(1)))), sampleTable))
  const movieHeader = Buffer.concat([Buffer.alloc(12), uint32(1), uint32(2), uint32(1 << 16),
    Buffer.from([1, 0]), Buffer.alloc(10), matrix, Buffer.alloc(24), uint32(2)])
  return avifBox('moov', avifBox('mvhd', movieHeader), avifBox('trak', avifBox('tkhd', trackHeader), media),
    avifBox('udta', avifBox('loci', Buffer.from(location))))
}

export function avif({ withMetadata = false, rotation = 0, crop = false, animation = false } = {}) {
  // Сжатые данные однотонного кадра 2×2 из примера libavif.
  // https://stackoverflow.com/questions/70033579/smallest-valid-base64-avif-image
  const pixels = Buffer.from('EgAKCBgANogQEAwgMg8f8D///8WfhwB8+ErK42A=', 'base64')
  const fileType = avifBox('ftyp', Buffer.from(animation ? 'avis' : 'avif'), uint32(0),
    Buffer.from(animation ? 'avisavifmif1msf1miafMA1B' : 'avifmif1miafMA1B'))
  const tiff = Buffer.concat([uint32(0), gpsExif(6)])
  const payloads = withMetadata ? [pixels, tiff, xmp] : [pixels]
  const images = avifBox('mdat', ...payloads, ...(animation ? [pixels, pixels] : []))
  function info(id: number, type: string, name: string) {
    return avifBox('infe', Buffer.from([2, 0, 0, 0, 0, id, 0, 0]), Buffer.from(type), Buffer.from(`${name}\0`))
  }
  const iinf = avifBox('iinf', uint32(0), Buffer.from([0, payloads.length]), info(1, 'av01', 'Color'),
    ...(withMetadata ? [info(2, 'Exif', location), info(3, 'mime', `${location}\0application/rdf+xml\0`)] : []))
  const transforms = [
    ...(crop ? [avifBox('clap', uint32(2), uint32(1), uint32(1), uint32(1), uint32(0), uint32(1), uint32(0xffffffff), uint32(2))] : []),
    ...(rotation ? [avifBox('irot', Buffer.from([rotation]))] : []),
  ]
  const properties = avifBox('ipco',
    avifBox('ispe', uint32(0), uint32(2), uint32(2)),
    avifBox('pixi', uint32(0), Buffer.from([3, 8, 8, 8])),
    avifBox('av1C', av1Codec),
    avifBox('colr', Buffer.from('nclx'), Buffer.from('00020002000180', 'hex')),
    ...transforms,
  )
  const associations = avifBox('ipma', uint32(0), uint32(1),
    Buffer.from([0, 1, 4 + transforms.length, 1, 2, 0x83, 4, ...transforms.map((_, index) => 0x85 + index)]))
  const references = avifBox('iref', uint32(0), ...[2, 3].map(id => avifBox('cdsc', Buffer.from([0, id, 0, 1, 0, 1]))))
  function meta(mediaOffset: number) {
    let offset = mediaOffset
    const entries = payloads.map((payload, index) => {
      const row = Buffer.concat([Buffer.from([0, index + 1, 0, 0, 0, 1]), uint32(offset), uint32(payload.length)])
      offset += payload.length
      return row
    })
    return avifBox('meta', uint32(0),
      avifBox('hdlr', uint32(0), uint32(0), Buffer.from('pict'), Buffer.alloc(12), Buffer.from('libavif\0')),
      avifBox('pitm', uint32(0), Buffer.from([0, 1])),
      avifBox('iloc', uint32(0), Buffer.from([0x44, 0, 0, payloads.length]), ...entries),
      iinf, ...(withMetadata ? [references] : []), avifBox('iprp', properties, associations))
  }
  const movieSize = animation ? avifMovie(pixels.length, 0).length : 0
  const imageOffset = fileType.length + meta(0).length + movieSize + 8
  const sequenceOffset = imageOffset + payloads.reduce((length, payload) => length + payload.length, 0)
  const movie = animation ? [avifMovie(pixels.length, sequenceOffset)] : []
  return Buffer.concat([fileType, meta(imageOffset), ...movie, images])
}
