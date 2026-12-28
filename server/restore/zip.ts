import { addAbortListener } from 'node:events'
import { open, rm, type FileHandle } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createInflateRaw, crc32 } from 'node:zlib'
import { maxFileSize } from '../../shared/files'
import { EngineError } from '../engine/errors'

type ArchiveLimits = {
  upload: number
  expanded: number
  manifest: number
  files: number
  entries: number
}

export const archiveLimits = Object.freeze<ArchiveLimits>({
  upload: 2 * 1024 ** 3,
  expanded: 4 * 1024 ** 3,
  manifest: 512 * 1024 ** 2,
  files: maxFileSize,
  entries: 100_000,
})

const endSignature = 0x06054b50
const zip64EndSignature = 0x06064b50
const locatorSignature = 0x07064b50
const centralSignature = 0x02014b50
const localSignature = 0x04034b50
const descriptorSignature = 0x08074b50
const max16 = 0xffff
const max32 = 0xffffffff
const descriptorFlag = 0x08
const utf8Flag = 0x0800
const store = 0
const deflate = 8
const blockSize = 128 * 1024
// Экспорт ограничивает путь 240 единицами UTF-16. Запас оставляем для перепаковки.
const maxNameBytes = 1024
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

type Entry = {
  name: string
  folder: boolean
  flags: number
  method: number
  crc: number
  packed: number
  size: number
  offset: number
}

function invalid(message = 'Архив ZIP повреждён или обрезан.'): never {
  throw new EngineError('VALIDATION', message)
}

// Прерываем ожидание следующего блока, даже если его источник ещё открыт.
async function* uploadChunks(source: AsyncIterable<Uint8Array>, limit: number, signal: AbortSignal) {
  const iterator = source[Symbol.asyncIterator]()
  let total = 0
  let done = false
  try {
    for (;;) {
      signal.throwIfAborted()
      let abort: ReturnType<typeof addAbortListener> | undefined
      const part = await new Promise<IteratorResult<Uint8Array>>((accept, reject) => {
        abort = addAbortListener(signal, () => reject(signal.reason))
        iterator.next().then(accept, reject)
      }).finally(() => abort?.[Symbol.dispose]())
      if (part.done) {
        done = true
        break
      }
      total += part.value.byteLength
      if (total > limit) invalid('Архив превышает допустимый размер загрузки.')
      yield part.value
    }
  }
  finally {
    if (!done) void Promise.resolve().then(() => iterator.return?.()).catch(() => {})
  }
}

async function readBlock(file: FileHandle, position: number, length: number, signal: AbortSignal) {
  const block = Buffer.allocUnsafe(length)
  let read = 0
  while (read < length) {
    signal.throwIfAborted()
    const { bytesRead } = await file.read(block, read, length - read, position + read)
    if (!bytesRead) invalid()
    read += bytesRead
  }
  return block
}

class DirectoryReader {
  private start = 0
  private block = Buffer.alloc(0)

  constructor(private readonly file: FileHandle, readonly end: number, private readonly signal: AbortSignal) {}

  async read(position: number, length: number) {
    this.signal.throwIfAborted()
    if (position < 0 || position + length > this.end) invalid()
    if (position < this.start || position + length > this.start + this.block.length) {
      this.start = position
      const size = Math.min(this.end - position, Math.max(length, blockSize))
      this.block = await readBlock(this.file, position, size, this.signal)
    }
    return this.block.subarray(position - this.start, position - this.start + length)
  }
}

function uint64(data: Buffer, offset: number) {
  const value = Number(data.readBigUInt64LE(offset))
  if (!Number.isSafeInteger(value)) invalid('Слишком большое значение в ZIP64.')
  return value
}

async function directoryEnd(reader: DirectoryReader) {
  const length = Math.min(reader.end, 22 + max16)
  const buffer = await reader.read(reader.end - length, length)
  let position = length - 22
  while (position >= 0) {
    if (buffer.readUInt32LE(position) === endSignature && position + 22 + buffer.readUInt16LE(position + 20) === length) break
    position--
  }
  if (position < 0) invalid()
  const classic = buffer.subarray(position)
  let end = reader.end - length + position
  let count = classic.readUInt16LE(10)
  let size = classic.readUInt32LE(12)
  let offset = classic.readUInt32LE(16)
  if (classic.readUInt32LE(4) !== 0 || classic.readUInt16LE(8) !== count) invalid('Многотомные ZIP не поддерживаются.')

  if (end >= 20) {
    const locator = await reader.read(end - 20, 20)
    if (locator.readUInt32LE(0) === locatorSignature) {
      if (locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) !== 1) invalid('Многотомные ZIP не поддерживаются.')
      const extendedOffset = uint64(locator, 8)
      if (extendedOffset > end - 20 - 56) invalid()
      const extended = await reader.read(extendedOffset, 56)
      if (extended.readUInt32LE(0) !== zip64EndSignature || uint64(extended, 4) !== end - 20 - extendedOffset - 12) invalid()
      const extendedCount = uint64(extended, 32)
      if (uint64(extended, 16) !== 0 || uint64(extended, 24) !== extendedCount) invalid('Многотомные ZIP не поддерживаются.')
      const extendedSize = uint64(extended, 40)
      const extendedStart = uint64(extended, 48)
      if ((count !== max16 && count !== extendedCount) || (size !== max32 && size !== extendedSize)
        || (offset !== max32 && offset !== extendedStart)) invalid()
      end = extendedOffset
      count = extendedCount
      size = extendedSize
      offset = extendedStart
    }
  }
  if (offset > end || size !== end - offset || count > size / 46) invalid()
  return { count, offset, end }
}

function zip64Values(extra: Buffer) {
  let zip64: Buffer | undefined
  for (let position = 0; position < extra.length;) {
    if (extra.length - position < 4) invalid()
    const kind = extra.readUInt16LE(position)
    const length = extra.readUInt16LE(position + 2)
    position += 4
    if (position + length > extra.length) invalid()
    if (kind === 1) {
      if (zip64) invalid()
      zip64 = extra.subarray(position, position + length)
    }
    position += length
  }
  let position = 0
  return (value: number, disk = false) => {
    if (value !== (disk ? max16 : max32)) return value
    const width = disk ? 4 : 8
    if (!zip64 || position + width > zip64.length) invalid()
    const extended = disk ? zip64.readUInt32LE(position) : uint64(zip64, position)
    position += width
    return extended
  }
}

function entryName(bytes: Buffer) {
  if (bytes.length > maxNameBytes) invalid('В архиве ZIP слишком длинный путь.')
  let name: string
  try { name = utf8.decode(bytes) }
  catch { invalid('Имена в архиве ZIP должны быть записаны в UTF-8.') }
  const parts = (name.endsWith('/') ? name.slice(0, -1) : name).split('/')
  if (/[\\:\p{Cc}]/u.test(name) || parts.some(part => !part || /[ .]$/.test(part))) {
    invalid('В архиве ZIP есть небезопасный путь.')
  }
  return name
}

async function readDirectory(reader: DirectoryReader, limits: typeof archiveLimits) {
  const { count, offset, end } = await directoryEnd(reader)
  if (count > limits.entries) invalid('В архиве ZIP слишком много записей.')
  const entries: Entry[] = []
  const paths = new Map<string, boolean>()
  let position = offset
  let expanded = 0
  for (let index = 0; index < count; index++) {
    const header = await reader.read(position, 46)
    if (header.readUInt32LE(0) !== centralSignature) invalid()
    const flags = header.readUInt16LE(8)
    const method = header.readUInt16LE(10)
    if ((method !== store && method !== deflate) || flags & ~(utf8Flag | descriptorFlag | (method === deflate ? 6 : 0))) {
      invalid('Архив ZIP зашифрован или использует неподдерживаемый метод упаковки.')
    }
    const nameSize = header.readUInt16LE(28)
    const extraSize = header.readUInt16LE(30)
    const next = position + 46 + nameSize + extraSize + header.readUInt16LE(32)
    if (next > end) invalid()
    const data = await reader.read(position + 46, nameSize + extraSize)
    const name = entryName(data.subarray(0, nameSize))
    const folder = name.endsWith('/')
    const type = header.readUInt16LE(40) & 0xf000
    if ((type !== 0 && type !== (folder ? 0x4000 : 0x8000)) || (!folder && header.readUInt8(38) & 0x10)) {
      invalid('В архиве ZIP есть ссылка или специальный файл.')
    }
    const path = (folder ? name : name + '/').normalize('NFC').toUpperCase()
    if (paths.has(path)) invalid('В архиве ZIP повторяется путь.')
    paths.set(path, folder)
    const extended = zip64Values(data.subarray(nameSize))
    const size = extended(header.readUInt32LE(24))
    const packed = extended(header.readUInt32LE(20))
    const localOffset = extended(header.readUInt32LE(42))
    if (extended(header.readUInt16LE(34), true)) invalid('Многотомные ZIP не поддерживаются.')
    if (localOffset > offset - 30 || packed > offset || (method === store && packed !== size) || (folder && size !== 0)) invalid()
    if (name === 'noteai.json' && size > limits.manifest) invalid('Файл noteai.json слишком большой.')
    if (!folder && name.startsWith('Файлы/') && size > limits.files) invalid('В архиве ZIP слишком большое вложение.')
    if (size > limits.expanded - expanded) invalid('Архив ZIP превышает допустимый размер после распаковки.')
    expanded += size
    entries.push({ name, folder, flags, method, crc: header.readUInt32LE(16), packed, size, offset: localOffset })
    position = next
  }
  if (position !== end) invalid()
  const names = [...paths.keys()].sort()
  for (let index = 1; index < names.length; index++) {
    const previous = names[index - 1]!
    if (!paths.get(previous) && names[index]!.startsWith(previous)) invalid('В архиве ZIP совпадают пути файла и папки.')
  }
  entries.sort((a, b) => a.offset - b.offset)
  return { entries, offset }
}

function checkDescriptor(descriptor: Buffer, entry: Entry) {
  const signed = descriptor.length === 16 || descriptor.length === 24
  const large = descriptor.length === 20 || descriptor.length === 24
  const start = signed ? 4 : 0
  if (signed && descriptor.readUInt32LE(0) !== descriptorSignature) invalid()
  const packed = large ? uint64(descriptor, start + 4) : descriptor.readUInt32LE(start + 4)
  const size = large ? uint64(descriptor, start + 12) : descriptor.readUInt32LE(start + 8)
  if (descriptor.readUInt32LE(start) !== entry.crc || packed !== entry.packed || size !== entry.size) invalid()
}

async function dataOffset(reader: DirectoryReader, entry: Entry, next: number) {
  if (next - entry.offset < 30) invalid()
  const header = await reader.read(entry.offset, 30)
  if (header.readUInt32LE(0) !== localSignature || header.readUInt16LE(6) !== entry.flags
    || header.readUInt16LE(8) !== entry.method) invalid()
  const nameSize = header.readUInt16LE(26)
  const extraSize = header.readUInt16LE(28)
  const start = entry.offset + 30 + nameSize + extraSize
  const tail = start + entry.packed
  if (tail > next || !nameSize || nameSize > maxNameBytes) invalid()
  const bytes = await reader.read(entry.offset + 30, nameSize + extraSize)
  if (entryName(bytes.subarray(0, nameSize)) !== entry.name) invalid()
  const extended = zip64Values(bytes.subarray(nameSize))
  const size = extended(header.readUInt32LE(22))
  const packed = extended(header.readUInt32LE(18))
  const crc = header.readUInt32LE(14)
  const remainder = next - tail
  if (entry.flags & descriptorFlag) {
    if ((crc !== 0 && crc !== entry.crc) || (size !== 0 && size !== entry.size) || (packed !== 0 && packed !== entry.packed)
      || ![12, 16, 20, 24].includes(remainder)) invalid()
    checkDescriptor(await reader.read(tail, remainder), entry)
  }
  else if (remainder || crc !== entry.crc || size !== entry.size || packed !== entry.packed) invalid()
  return start
}

async function* entryBytes(file: FileHandle, start: number, packed: number, signal: AbortSignal) {
  for (let read = 0; read < packed;) {
    const block = await readBlock(file, start + read, Math.min(blockSize, packed - read), signal)
    read += block.length
    yield block
  }
}

async function extract(file: FileHandle, entry: Entry, start: number, signal: AbortSignal, target?: string) {
  const output = target ? await open(target, 'wx', 0o600) : undefined
  async function check(source: AsyncIterable<Uint8Array>) {
    let crc = 0
    let size = 0
    for await (const chunk of source) {
      signal.throwIfAborted()
      size += chunk.byteLength
      if (size > entry.size) invalid('Распакованный файл больше размера, заявленного в ZIP.')
      crc = crc32(chunk, crc)
      if (output) await output.writeFile(chunk)
    }
    if (size !== entry.size || crc !== entry.crc) invalid('Содержимое файла не совпадает с контрольной суммой или размером в ZIP.')
  }

  const source = entryBytes(file, start, entry.packed, signal)
  try {
    if (entry.method === store) {
      await check(source)
    }
    else {
      const inflate = createInflateRaw()
      await pipeline(source, inflate, check, { signal })
      if (inflate.bytesWritten !== entry.packed) invalid('В сжатой записи ZIP есть лишние данные.')
    }
  }
  catch (error) {
    signal.throwIfAborted()
    if (error instanceof Error && 'code' in error && (error.code === 'Z_DATA_ERROR' || error.code === 'Z_BUF_ERROR')) {
      invalid('Не удалось распаковать повреждённую запись ZIP.')
    }
    throw error
  }
  finally {
    await output?.close()
  }
}

export async function unpackArchive(
  source: AsyncIterable<Uint8Array>,
  directory: string,
  signal: AbortSignal,
  overrides?: Partial<typeof archiveLimits>,
): Promise<{ manifest: string, files: Map<string, string> }> {
  const limits = { ...archiveLimits }
  for (const key of Object.keys(limits) as (keyof ArchiveLimits)[]) {
    const limit = overrides?.[key]
    if (limit !== undefined && Number.isSafeInteger(limit) && limit >= 0) limits[key] = Math.min(limits[key], limit)
  }
  signal.throwIfAborted()
  const upload = resolve(directory, 'upload.zip')
  const archive = await open(upload, 'wx+', 0o600)
  try {
    // У STORE с дескриптором границы данных известны только из центрального каталога.
    await archive.writeFile(uploadChunks(source, limits.upload, signal), { signal })
    const { size } = await archive.stat()
    const { entries, offset } = await readDirectory(new DirectoryReader(archive, size, signal), limits)
    if (!entries.some(entry => entry.name === 'noteai.json')) invalid('В архиве ZIP нет файла noteai.json.')
    if (entries[0]?.offset !== 0) invalid()
    const reader = new DirectoryReader(archive, offset, signal)
    const manifest = resolve(directory, 'manifest')
    const files = new Map<string, string>()
    for (const [index, entry] of entries.entries()) {
      const start = await dataOffset(reader, entry, entries[index + 1]?.offset ?? offset)
      const attachment = !entry.folder && entry.name.startsWith('Файлы/')
      const target = entry.name === 'noteai.json' ? manifest : attachment ? resolve(directory, String(index)) : undefined
      await extract(archive, entry, start, signal, target)
      if (attachment && target) files.set(entry.name, target)
    }
    signal.throwIfAborted()
    return { manifest, files }
  }
  catch (error) {
    signal.throwIfAborted()
    throw error
  }
  finally {
    try { await archive.close() }
    finally { await rm(upload, { force: true }) }
  }
}
