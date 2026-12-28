import { orientationExif, readExifOrientation } from './exif'

interface Box { name: string, start: number, data: number, end: number }
interface Extent { start: number, end: number }
interface Dimensions { width: number, height: number }

const brands = new Set(['avif', 'avis', 'avio'])
const metadataItems = new Set(['Exif', 'mime', 'uri '])
const movieChildren = ['trak', 'mdia', 'minf', 'stbl']
const metadataBoxes = new Set(['udta', 'xml ', 'bxml', 'XMP_', 'loci', '©xyz', 'uuid', 'free', 'skip'])
const emptyXmp = Buffer.from('<x:xmpmeta xmlns:x="adobe:ns:meta/"/>')

function check(condition: unknown): asserts condition {
  if (!condition) throw new RangeError('Некорректная структура AVIF')
}

class Fields {
  offset: number

  constructor(private input: Buffer, box: Box) {
    this.offset = box.data
    this.end = box.end
  }

  private end: number

  read(size: number) {
    check(this.offset + size <= this.end)
    let value = 0
    if (size === 8) value = Number(this.input.readBigUInt64BE(this.offset))
    else if (size > 0) value = this.input.readUIntBE(this.offset, size)
    check(Number.isSafeInteger(value))
    this.offset += size
    return value
  }

  finish() {
    check(this.offset === this.end)
  }
}

function boxes(input: Buffer, start: number, end: number): Box[] {
  const result: Box[] = []
  for (let offset = start; offset < end;) {
    check(offset + 8 <= end && result.length < 0xffff)
    const size = input.readUInt32BE(offset)
    const data = offset + (size === 1 ? 16 : 8)
    check(data <= end)
    const next = size === 0 ? end : offset + (size === 1 ? Number(input.readBigUInt64BE(offset + 8)) : size)
    check(next >= data && next <= end)
    result.push({ name: input.toString('latin1', offset + 4, offset + 8), start: offset, data, end: next })
    offset = next
  }
  return result
}

function single(boxes: Box[], name: string): Box | undefined {
  const match = boxes.filter(box => box.name === name)
  check(match.length <= 1)
  return match[0]
}

function itemInfo(input: Buffer, iinf: Box): Map<number, { type: string, name: Extent }> {
  const fields = new Fields(input, iinf)
  const version = fields.read(4) >>> 24
  check(version <= 1)
  const count = fields.read(version === 0 ? 2 : 4)
  const entries = boxes(input, fields.offset, iinf.end)
  check(entries.length === count)
  const items = new Map<number, { type: string, name: Extent }>()
  for (const entry of entries) {
    check(entry.name === 'infe')
    const info = new Fields(input, entry)
    const version = info.read(4) >>> 24
    check(version === 2 || version === 3)
    const id = info.read(version === 2 ? 2 : 4)
    check(id && !items.has(id) && info.read(2) === 0)
    info.read(4)
    const type = input.toString('latin1', info.offset - 4, info.offset)
    const end = input.indexOf(0, info.offset)
    check(end >= info.offset && end < entry.end)
    items.set(id, { type, name: { start: info.offset, end } })
  }
  return items
}

function itemLocations(input: Buffer, iloc: Box, media: Box[], idat?: Box) {
  const fields = new Fields(input, iloc)
  const version = fields.read(4) >>> 24
  check(version <= 2)
  const sizes = fields.read(2)
  const offsetSize = sizes >>> 12
  const lengthSize = (sizes >>> 8) & 15
  const baseSize = (sizes >>> 4) & 15
  const indexSize = sizes & 15
  check([offsetSize, lengthSize, baseSize, indexSize].every(size => size === 0 || size === 4 || size === 8))
  const idSize = version === 2 ? 4 : 2
  const count = fields.read(idSize)
  const result = new Map<number, Extent[]>()
  check(count <= 0xffff)
  let extentCount = 0
  for (let item = 0; item < count; item++) {
    const id = fields.read(idSize)
    check(id && !result.has(id))
    const method = version > 0 ? fields.read(2) : 0
    check(method <= 1 && fields.read(2) === 0 && (method === 0 || idat))
    const base = fields.read(baseSize) + (method === 1 && idat ? idat.data : 0)
    const extents = fields.read(2)
    extentCount += extents
    check(extentCount <= 0xffff)
    const ranges: Extent[] = []
    for (let extent = 0; extent < extents; extent++) {
      if (version > 0) fields.read(indexSize)
      const start = base + fields.read(offsetSize)
      const length = fields.read(lengthSize)
      const backing = method === 1 ? idat : containingMedia(media, start)
      check(backing && start >= backing.data)
      const end = length ? start + length : backing.end
      check(end > start && end <= backing.end)
      ranges.push({ start, end })
    }
    result.set(id, ranges)
  }
  fields.finish()
  return result
}

function containingMedia(media: Box[], offset: number): Box | undefined {
  let low = 0
  let high = media.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (media[middle]!.end <= offset) low = middle + 1
    else high = middle
  }
  const box = media[low]
  return box && offset >= box.data ? box : undefined
}

function primaryProperties(input: Buffer, iprp: Box, primary: number) {
  const children = boxes(input, iprp.data, iprp.end)
  const ipco = single(children, 'ipco')
  check(ipco)
  const properties = boxes(input, ipco.data, ipco.end)
  const associated: Box[] = []
  for (const ipma of children.filter(box => box.name === 'ipma')) {
    const fields = new Fields(input, ipma)
    const versionFlags = fields.read(4)
    const idSize = (versionFlags >>> 24) === 0 ? 2 : 4
    const indexSize = (versionFlags & 1) === 0 ? 1 : 2
    const indexMask = indexSize === 1 ? 0x7f : 0x7fff
    check((versionFlags >>> 24) <= 1)
    const count = fields.read(4)
    for (let association = 0; association < count; association++) {
      const id = fields.read(idSize)
      const length = fields.read(1)
      for (let index = 0; index < length; index++) {
        const property = fields.read(indexSize) & indexMask
        check(property <= properties.length)
        if (id === primary && property) associated.push(properties[property - 1]!)
      }
    }
    fields.finish()
  }
  return associated
}

function displayedDimensions(input: Buffer, size: Dimensions, properties: Box[]): Dimensions {
  let { width, height } = size
  const crop = single(properties, 'clap')
  if (crop) {
    check(crop.end - crop.data === 32)
    const fields = new Fields(input, crop)
    const cropWidth = fields.read(4) / fields.read(4)
    const cropHeight = fields.read(4) / fields.read(4)
    const x = input.readInt32BE(fields.offset) / input.readUInt32BE(fields.offset + 4)
    const y = input.readInt32BE(fields.offset + 8) / input.readUInt32BE(fields.offset + 12)
    if (cropWidth > 0 && cropHeight > 0 && Number.isInteger(cropWidth) && Number.isInteger(cropHeight)
      && x === (cropWidth - width) / 2 && y === (cropHeight - height) / 2
      && cropWidth <= width && cropHeight <= height) {
      width = cropWidth
      height = cropHeight
    }
  }
  const rotation = single(properties, 'irot')
  if (!rotation) return { width, height }
  check(rotation.end - rotation.data === 1)
  const angle = input.readUInt8(rotation.data)
  check(angle <= 3)
  return angle % 2 ? { width: height, height: width } : { width, height }
}

function stillDimensions(input: Buffer, primary: number, iprp: Box, type: string) {
  const properties = primaryProperties(input, iprp, primary)
  const ispe = single(properties, 'ispe')
  check(ispe && ispe.end - ispe.data === 12 && input.readUInt32BE(ispe.data) === 0)
  const width = input.readUInt32BE(ispe.data + 4)
  const height = input.readUInt32BE(ispe.data + 8)
  check(width && height && width <= 0x7fffffff && height <= 0x7fffffff)
  if (type === 'av01') {
    const codec = single(properties, 'av1C')
    check(codec && codec.end - codec.data >= 4 && input.readUInt8(codec.data) === 0x81)
  }
  return displayedDimensions(input, { width, height }, properties)
}

function stillPrimary(input: Buffer, pitm: Box): number {
  const fields = new Fields(input, pitm)
  const version = fields.read(4) >>> 24
  check(version <= 1)
  const primary = fields.read(version === 0 ? 2 : 4)
  fields.finish()
  return primary
}

function checkMetadataExtents(items: Map<number, { type: string }>, locations: Map<number, Extent[]>) {
  const ranges = []
  for (const [id, extents] of locations) {
    const item = items.get(id)
    check(item)
    const metadata = metadataItems.has(item.type)
    for (const extent of extents) ranges.push({ ...extent, metadata })
  }
  ranges.sort((left, right) => left.start - right.start)
  let metadataEnd = 0
  let imageEnd = 0
  for (const range of ranges) {
    check(range.start >= metadataEnd)
    if (range.metadata) {
      check(range.start >= imageEnd)
      metadataEnd = range.end
    } else {
      imageEnd = Math.max(imageEnd, range.end)
    }
  }
}

function checkAv1Item(input: Buffer, extents: Extent[]) {
  const length = extents.reduce((total, { start, end }) => total + end - start, 0)
  check(length <= input.length)
  const parts = extents.map(({ start, end }) => input.subarray(start, end))
  const data = parts.length === 1 ? parts[0]! : Buffer.concat(parts, length)
  let header = false
  let frame = false
  for (let offset = 0; offset < data.length;) {
    const obu = data.readUInt8(offset++)
    check((obu & 0x81) === 0)
    if (obu & 4) {
      check(offset < data.length && (data.readUInt8(offset) & 7) === 0)
      offset++
    }
    let size = data.length - offset
    if (obu & 2) {
      size = 0
      for (let shift = 0; ; shift += 7) {
        check(shift < 56 && offset < data.length)
        const byte = data.readUInt8(offset++)
        size += (byte & 0x7f) * 2 ** shift
        if (!(byte & 0x80)) break
      }
    }
    check(size <= data.length - offset)
    const type = (obu >>> 3) & 15
    if (type === 1) {
      check(!header && size > 0)
      header = true
    }
    if (type === 4 || type === 6) {
      check(header && size > 0)
      frame = true
    }
    offset += size
  }
  check(header && frame)
}

function sequenceDimensions(input: Buffer, movie: Box, media: Box[]): Dimensions | undefined {
  for (const track of boxes(input, movie.data, movie.end).filter(box => box.name === 'trak')) {
    const children = boxes(input, track.data, track.end)
    const references = single(children, 'tref')
    if (references && boxes(input, references.data, references.end).some(box => box.name === 'auxl')) continue
    let container = track
    for (const name of ['mdia', 'minf', 'stbl']) {
      const next = single(boxes(input, container.data, container.end), name)
      check(next)
      container = next
    }
    const table = boxes(input, container.data, container.end)
    const descriptions = single(table, 'stsd')
    check(descriptions && descriptions.end - descriptions.data >= 8)
    const entries = boxes(input, descriptions.data + 8, descriptions.end)
    check(entries.length === input.readUInt32BE(descriptions.data + 4))
    const sample = single(entries, 'av01')
    if (!sample) continue
    const sampleSizes = single(table, 'stsz') ?? single(table, 'stz2')
    const chunks = single(table, 'stco') ?? single(table, 'co64')
    check(sampleSizes && sampleSizes.end - sampleSizes.data >= 12 && input.readUInt32BE(sampleSizes.data + 8) > 0)
    check(chunks && chunks.end - chunks.data >= 12)
    const offsets = new Fields(input, chunks)
    offsets.read(4)
    const count = offsets.read(4)
    const chunkSize = chunks.name === 'stco' ? 4 : 8
    check(count && count * chunkSize === chunks.end - offsets.offset)
    for (let index = 0; index < count; index++) check(containingMedia(media, offsets.read(chunkSize)))
    check(sample.end - sample.data >= 78)
    const width = input.readUInt16BE(sample.data + 24)
    const height = input.readUInt16BE(sample.data + 26)
    check(width && height)
    const properties = boxes(input, sample.data + 78, sample.end)
    const codec = single(properties, 'av1C')
    check(codec && codec.end - codec.data >= 4 && input.readUInt8(codec.data) === 0x81)
    const header = single(children, 'tkhd')
    check(header && header.end - header.data >= 84)
    const dimensions = displayedDimensions(input, { width, height }, properties)
    if (properties.some(box => box.name === 'irot')) return dimensions
    const matrix = header.end - 44
    const quarterTurn = input.readInt32BE(matrix) === 0 && input.readInt32BE(matrix + 16) === 0
      && Math.abs(input.readInt32BE(matrix + 4)) === 65536 && Math.abs(input.readInt32BE(matrix + 12)) === 65536
    return quarterTurn ? { width: dimensions.height, height: dimensions.width } : dimensions
  }
}

export function cleanAvif(input: Buffer) {
  const top = boxes(input, 0, input.length)
  const fileType = top[0]
  check(fileType?.name === 'ftyp' && fileType.end - fileType.data >= 8 && (fileType.end - fileType.data) % 4 === 0)
  const declared = new Set([input.toString('latin1', fileType.data, fileType.data + 4)])
  for (let offset = fileType.data + 8; offset < fileType.end; offset += 4) declared.add(input.toString('latin1', offset, offset + 4))
  if (![...declared].some(brand => brands.has(brand))) return null

  let copy: Buffer | undefined
  function emptyBox(box: Box) {
    const data = copy ??= Buffer.from(input)
    data.write('free', box.start + 4)
    data.fill(0, box.data, box.end)
  }
  function cleanMetadata(children: Box[], depth = movieChildren.length) {
    for (const box of children) {
      if (metadataBoxes.has(box.name) || box.name === 'meta') emptyBox(box)
      else if (box.name === movieChildren[depth]) cleanMetadata(boxes(input, box.data, box.end), depth + 1)
    }
  }

  const media = top.filter(box => box.name === 'mdat')
  const meta = single(top, 'meta')
  let still: Dimensions | undefined
  if (meta) {
    check(meta.data + 4 <= meta.end && input.readUInt32BE(meta.data) === 0)
    const children = boxes(input, meta.data + 4, meta.end)
    const pitm = single(children, 'pitm')
    const iinf = single(children, 'iinf')
    const iloc = single(children, 'iloc')
    const iprp = single(children, 'iprp')
    check(pitm && iinf && iloc && iprp)
    const items = itemInfo(input, iinf)
    const primary = stillPrimary(input, pitm)
    const type = items.get(primary)?.type
    check(type === 'av01' || type === 'grid')
    const locations = itemLocations(input, iloc, media, single(children, 'idat'))
    check(locations.get(primary)?.length)
    const coded = type === 'av01' ? primary : [...items].find(([id, item]) => item.type === 'av01' && locations.get(id)?.length)?.[0]
    const codedExtents = coded === undefined ? undefined : locations.get(coded)
    check(codedExtents?.length)
    checkAv1Item(input, codedExtents)
    still = stillDimensions(input, primary, iprp, type)
    checkMetadataExtents(items, locations)
    for (const [id, { type, name }] of items) {
      if (!metadataItems.has(type)) continue
      const extents = locations.get(id) ?? []
      const length = extents.reduce((total, { start, end }) => total + end - start, 0)
      const payload = type === 'Exif' ? Buffer.concat(extents.map(({ start, end }) => input.subarray(start, end))) : undefined
      let replacement = type === 'mime' && length >= emptyXmp.length ? emptyXmp : undefined
      if (payload && payload.length >= 30) {
        const offset = payload.readUInt32BE(0) + 4
        const orientation = offset < payload.length ? readExifOrientation(payload.subarray(offset)) : undefined
        replacement = Buffer.concat([Buffer.alloc(4), orientationExif(orientation ?? 1)])
      } else if (payload && payload.length >= 18) {
        replacement = Buffer.from('0000000049492a0008000000000000000000', 'hex')
      }
      const data = copy ??= Buffer.from(input)
      data.fill(0x20, name.start, name.end)
      let written = 0
      for (const { start, end } of extents) {
        // Размеры и смещения элементов и кадров остаются прежними.
        data.fill(type === 'mime' ? 0x20 : 0, start, end)
        if (replacement && written < replacement.length) written += replacement.copy(data, start, written, written + end - start)
      }
    }
    cleanMetadata(children)
  }

  const movie = single(top, 'moov')
  const sequence = movie && media.length ? sequenceDimensions(input, movie, media) : undefined
  if (declared.has('avis')) check(sequence)
  const dimensions = sequence ?? still
  check(dimensions)
  if (movie) cleanMetadata(boxes(input, movie.data, movie.end), 0)
  for (const box of top) if (metadataBoxes.has(box.name)) emptyBox(box)
  return { data: copy ?? input, type: 'image/avif' as const, ...dimensions }
}
