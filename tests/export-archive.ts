import { crc32, inflateRawSync } from 'node:zlib'
import { expect } from 'vitest'

// Независимый читатель небольших тестовых ZIP. Содержимое находим по
// центральному каталогу, независимо от разбиения потока и дескрипторов.
export function unpack(zip: Buffer) {
  const end = zip.subarray(-22)
  expect(end.readUInt32LE(0)).toBe(0x06054b50)
  let index = end.readUInt32LE(16)
  const files = new Map<string, Buffer>()
  for (let i = 0; i < end.readUInt16LE(10); i++) {
    const header = zip.subarray(index)
    expect(header.readUInt32LE(0)).toBe(0x02014b50)
    expect(header.readUInt16LE(8) & 0x800).toBe(0x800)
    const length = header.readUInt16LE(28)
    const path = header.toString('utf8', 46, 46 + length)
    expect(files.has(path)).toBe(false)
    const entry = zip.subarray(header.readUInt32LE(42))
    expect(entry.readUInt32LE(0)).toBe(0x04034b50)
    const start = 30 + entry.readUInt16LE(26) + entry.readUInt16LE(28)
    const compressed = entry.subarray(start, start + header.readUInt32LE(20))
    const data = header.readUInt16LE(10) === 8 ? inflateRawSync(compressed) : compressed
    expect(data.length).toBe(header.readUInt32LE(24))
    expect(crc32(data)).toBe(header.readUInt32LE(16))
    files.set(path, data)
    index += 46 + length + header.readUInt16LE(30) + header.readUInt16LE(32)
  }
  expect(index).toBe(zip.length - 22)
  return files
}
