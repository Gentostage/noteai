export const exifSignature = Buffer.from('Exif\0\0')

// Ориентация находится в IFD0. Остальные поля, ссылки и миниатюры переносить не нужно.
export function readExifOrientation(data: Buffer): number | undefined {
  if (data.subarray(0, exifSignature.length).equals(exifSignature)) data = data.subarray(exifSignature.length)
  if (data.length < 14) return
  const order = data.toString('latin1', 0, 2)
  if (order !== 'II' && order !== 'MM') return
  const uint16 = (offset: number) => order === 'II' ? data.readUInt16LE(offset) : data.readUInt16BE(offset)
  const uint32 = (offset: number) => order === 'II' ? data.readUInt32LE(offset) : data.readUInt32BE(offset)
  if (uint16(2) !== 42) return
  const start = uint32(4)
  if (start < 8 || start + 6 > data.length) return
  const end = start + 2 + uint16(start) * 12
  if (end + 4 > data.length) return
  for (let offset = start + 2; offset < end; offset += 12) {
    if (uint16(offset) !== 0x0112 || uint16(offset + 2) !== 3 || uint32(offset + 4) !== 1) continue
    const orientation = uint16(offset + 8)
    if (orientation >= 1 && orientation <= 8) return orientation
  }
}

export function orientationExif(orientation: number): Buffer {
  const data = Buffer.from('49492a0008000000010012010300010000000000000000000000', 'hex')
  data.writeUInt16LE(orientation, 18)
  return data
}
