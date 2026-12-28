import { addAbortListener } from 'node:events'
import { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { crc32 } from 'node:zlib'

export type ZipEntry = { path: string, size: number, open?: () => Promise<AsyncIterable<Uint8Array>> }

const max16 = 0xffff
const max32 = 0xffffffff
const zip64Version = 45
// При метке DOS старый Info-ZIP перекодирует даже имена с флагом UTF-8.
const madeByUnix = (3 << 8) | zip64Version

function dosTimestamp(date: Date) {
  const timestamp = Math.max(Date.UTC(1980, 0, 1), Math.min(Date.UTC(2107, 11, 31, 23, 59, 58), date.getTime()))
  const utc = new Date(timestamp)
  const day = ((utc.getUTCFullYear() - 1980) << 9) | ((utc.getUTCMonth() + 1) << 5) | utc.getUTCDate()
  const time = (utc.getUTCHours() << 11) | (utc.getUTCMinutes() << 5) | (utc.getUTCSeconds() >> 1)
  return day * 0x10000 + time
}

function zip64Extra(values: bigint[]) {
  if (!values.length) return Buffer.alloc(0)
  const extra = Buffer.alloc(4 + values.length * 8)
  extra.writeUInt16LE(0x0001, 0)
  extra.writeUInt16LE(values.length * 8, 2)
  values.forEach((value, index) => extra.writeBigUInt64LE(value, 4 + index * 8))
  return extra
}

function dataDescriptor(crc: number, size: number) {
  const large = size >= max32
  const descriptor = Buffer.alloc(large ? 24 : 16)
  descriptor.writeUInt32LE(0x08074b50, 0)
  descriptor.writeUInt32LE(crc, 4)
  if (large) {
    descriptor.writeBigUInt64LE(BigInt(size), 8)
    descriptor.writeBigUInt64LE(BigInt(size), 16)
  }
  else {
    descriptor.writeUInt32LE(size, 8)
    descriptor.writeUInt32LE(size, 12)
  }
  return descriptor
}

function directoryEnd(count: number, size: bigint, offset: bigint) {
  const largeSize = size >= BigInt(max32)
  const largeOffset = offset >= BigInt(max32)
  const classic = Buffer.alloc(22)
  classic.writeUInt32LE(0x06054b50, 0)
  classic.writeUInt16LE(Math.min(count, max16), 8)
  classic.writeUInt16LE(Math.min(count, max16), 10)
  classic.writeUInt32LE(largeSize ? max32 : Number(size), 12)
  classic.writeUInt32LE(largeOffset ? max32 : Number(offset), 16)
  if (count < max16 && !largeSize && !largeOffset) return classic

  const end = Buffer.alloc(56)
  end.writeUInt32LE(0x06064b50, 0)
  end.writeBigUInt64LE(44n, 4)
  end.writeUInt16LE(madeByUnix, 12)
  end.writeUInt16LE(zip64Version, 14)
  end.writeBigUInt64LE(BigInt(count), 24)
  end.writeBigUInt64LE(BigInt(count), 32)
  end.writeBigUInt64LE(size, 40)
  end.writeBigUInt64LE(offset, 48)

  const locator = Buffer.alloc(20)
  locator.writeUInt32LE(0x07064b50, 0)
  locator.writeBigUInt64LE(offset + size, 8)
  locator.writeUInt32LE(1, 16)
  return Buffer.concat([end, locator, classic])
}

export async function* zip(entries: Iterable<ZipEntry>, date: Date, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const directory: Buffer[] = []
  const time = dosTimestamp(date)
  let offset = 0n
  let source: Readable | undefined
  const abort = addAbortListener(signal, () => source?.destroy())
  try {
    signal.throwIfAborted()
    for (const { path, size, open } of entries) {
      signal.throwIfAborted()
      const name = Buffer.from(path, 'utf8')
      const folder = path.endsWith('/')
      if (!name.length || name.length > max16 || path.includes('\0')) throw new Error('Недопустимый путь записи ZIP.')
      if (!Number.isSafeInteger(size) || size < 0 || (folder ? size !== 0 || open !== undefined : open === undefined)) {
        throw new Error(`Недопустимая запись ZIP: ${path}`)
      }

      // STORE: несжатые данные и CRC-32 в дескрипторе после файла.
      const flags = (1 << 11) | (size ? 1 << 3 : 0)
      const large = size >= max32
      const sizes64 = large ? [BigInt(size), BigInt(size)] : []
      const localExtra = zip64Extra(sizes64)
      const local = Buffer.alloc(30 + name.length + localExtra.length)
      local.writeUInt32LE(0x04034b50, 0)
      local.writeUInt16LE(large ? zip64Version : 20, 4)
      local.writeUInt16LE(flags, 6)
      local.writeUInt32LE(time, 10)
      local.writeUInt32LE(large ? max32 : 0, 18)
      local.writeUInt32LE(large ? max32 : 0, 22)
      local.writeUInt16LE(name.length, 26)
      local.writeUInt16LE(localExtra.length, 28)
      name.copy(local, 30)
      localExtra.copy(local, 30 + name.length)
      const localOffset = offset
      offset += BigInt(local.length) + BigInt(size)
      yield local

      signal.throwIfAborted()
      let crc = 0
      if (open) {
        const input = await open()
        source = input instanceof Readable ? input : Readable.from(input, { highWaterMark: 0 })
        try {
          signal.throwIfAborted()
          let read = 0
          for await (const chunk of source as AsyncIterable<Uint8Array>) {
            signal.throwIfAborted()
            if (chunk.byteLength > size - read) throw new Error(`Изменился размер файла: ${path}`)
            read += chunk.byteLength
            crc = crc32(chunk, crc)
            yield chunk
          }
          signal.throwIfAborted()
          if (read !== size) throw new Error(`Изменился размер файла: ${path}`)
        }
        finally {
          source.destroy()
          await finished(source, { cleanup: true }).catch(() => {})
          source = undefined
        }
      }
      if (size) {
        const descriptor = dataDescriptor(crc, size)
        offset += BigInt(descriptor.length)
        yield descriptor
      }

      const largeOffset = localOffset >= BigInt(max32)
      const centralExtra = zip64Extra(largeOffset ? [...sizes64, localOffset] : sizes64)
      const central = Buffer.alloc(46 + name.length + centralExtra.length)
      central.writeUInt32LE(0x02014b50, 0)
      central.writeUInt16LE(madeByUnix, 4)
      central.writeUInt16LE(large || largeOffset ? zip64Version : 20, 6)
      central.writeUInt16LE(flags, 8)
      central.writeUInt32LE(time, 12)
      central.writeUInt32LE(crc, 16)
      central.writeUInt32LE(large ? max32 : size, 20)
      central.writeUInt32LE(large ? max32 : size, 24)
      central.writeUInt16LE(name.length, 28)
      central.writeUInt16LE(centralExtra.length, 30)
      central.writeUInt16LE(folder ? 0x10 : 0x20, 38)
      central.writeUInt16LE(folder ? 0o40700 : 0o100600, 40)
      central.writeUInt32LE(largeOffset ? max32 : Number(localOffset), 42)
      name.copy(central, 46)
      centralExtra.copy(central, 46 + name.length)
      directory.push(central)
    }

    const directoryOffset = offset
    for (const central of directory) {
      signal.throwIfAborted()
      offset += BigInt(central.length)
      yield central
    }
    signal.throwIfAborted()
    yield directoryEnd(directory.length, offset - directoryOffset, directoryOffset)
  }
  catch (error) {
    signal.throwIfAborted()
    throw error
  }
  finally {
    abort[Symbol.dispose]()
  }
}
