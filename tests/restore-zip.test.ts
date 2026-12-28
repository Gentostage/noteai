import { getEventListeners } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { afterEach, expect, it } from 'vitest'
import { zip, type ZipEntry } from '../server/export/zip'
import { unpackArchive, type archiveLimits } from '../server/restore/zip'

const temporary: string[] = []
const date = new Date('2026-01-02T03:04:05Z')
const json = Buffer.from('{"formatVersion":1}')
const state = { name: 'noteai.json', data: json }

afterEach(async () => {
  for (const root of temporary.splice(0)) await rm(root, { recursive: true, force: true })
})

async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'noteai-restore-zip-'))
  temporary.push(root)
  return root
}

async function collect(parts: AsyncIterable<Uint8Array>) {
  const buffers: Uint8Array[] = []
  for await (const part of parts) buffers.push(part)
  return Buffer.concat(buffers)
}

async function* chunks(data: Buffer, size = 17) {
  for (let offset = 0; offset < data.length; offset += size) yield data.subarray(offset, offset + size)
}

type TestEntry = {
  name: string
  data: Buffer
  method?: 0 | 8
  packed?: Buffer
  claimedSize?: number
  descriptor?: 'short' | 'signed' | 'zip64'
  attributes?: number
  flags?: number
}

// Независимая запись DEFLATE и вариантов дескрипторов обычных упаковщиков.
function fixture(entries: TestEntry[], comment = Buffer.alloc(0)) {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let localOffset = 0
  let centralSize = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const method = entry.method ?? 0
    const flags = (entry.flags ?? 0x0800) | (entry.descriptor ? 8 : 0)
    const packed = entry.packed ?? (method === 8 ? deflateRawSync(entry.data) : entry.data)
    const crc = crc32(entry.data)
    const size = entry.claimedSize ?? entry.data.length
    const extra = Buffer.alloc(entry.descriptor === 'zip64' ? 20 : 0)
    if (extra.length) {
      extra.writeUInt16LE(1)
      extra.writeUInt16LE(16, 2)
    }

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(extra.length ? 45 : 20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(extra.length, 28)
    if (!entry.descriptor) {
      local.writeUInt32LE(crc, 14)
      local.writeUInt32LE(packed.length, 18)
      local.writeUInt32LE(size, 22)
    }
    if (extra.length) {
      local.writeUInt32LE(0xffffffff, 18)
      local.writeUInt32LE(0xffffffff, 22)
    }

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(0x0314, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(packed.length, 20)
    central.writeUInt32LE(size, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(entry.attributes ?? 0, 38)
    central.writeUInt32LE(localOffset, 42)
    const centralExtra = Buffer.alloc(extra.length ? 28 : 0)
    if (centralExtra.length) {
      central.writeUInt32LE(0xffffffff, 20)
      central.writeUInt32LE(0xffffffff, 24)
      central.writeUInt16LE(centralExtra.length, 30)
      central.writeUInt32LE(0xffffffff, 42)
      centralExtra.writeUInt16LE(1)
      centralExtra.writeUInt16LE(24, 2)
      centralExtra.writeBigUInt64LE(BigInt(size), 4)
      centralExtra.writeBigUInt64LE(BigInt(packed.length), 12)
      centralExtra.writeBigUInt64LE(BigInt(localOffset), 20)
    }

    const descriptorLength = { short: 12, signed: 16, zip64: 24 }
    const tail = Buffer.alloc(entry.descriptor ? descriptorLength[entry.descriptor] : 0)
    if (tail.length) {
      const start = tail.length === 12 ? 0 : 4
      if (start) tail.writeUInt32LE(0x08074b50)
      tail.writeUInt32LE(crc, start)
      if (tail.length === 24) {
        tail.writeBigUInt64LE(BigInt(packed.length), 8)
        tail.writeBigUInt64LE(BigInt(size), 16)
      }
      else {
        tail.writeUInt32LE(packed.length, start + 4)
        tail.writeUInt32LE(size, start + 8)
      }
    }

    locals.push(local, name, extra, packed, tail)
    // Порядок центрального каталога может отличаться от порядка локальных записей.
    centrals.unshift(central, name, centralExtra)
    localOffset += local.length + name.length + extra.length + packed.length + tail.length
    centralSize += central.length + name.length + centralExtra.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(localOffset, 16)
  end.writeUInt16LE(comment.length, 20)
  return Buffer.concat([...locals, ...centrals, end, comment])
}

async function parse(archive: Buffer, limits?: Partial<typeof archiveLimits>) {
  return unpackArchive(chunks(archive), await directory(), new AbortController().signal, limits)
}

async function rejects(archive: Buffer, message: RegExp, limits?: Partial<typeof archiveLimits>) {
  await expect(parse(archive, limits)).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(message) })
}

it('восстанавливает STORE из экспорта через дескриптор, пишет только JSON и вложения', async () => {
  const bytes = Buffer.concat([Buffer.from('Пример'), Buffer.from([0x50, 0x4b, 0x07, 0x08, 0x50, 0x4b, 0x03, 0x04])])
  const attachment = 'Файлы/Папка/Файл.txt'
  const empty = 'Файлы/Пустой.txt'
  const entries: ZipEntry[] = [
    { path: 'Заметки/Папка/', size: 0 },
    { path: 'Заметки/Текст.md', size: bytes.length, open: async () => chunks(bytes) },
    { path: attachment, size: bytes.length, open: async () => chunks(bytes) },
    { path: empty, size: 0, open: async () => chunks(Buffer.alloc(0)) },
    { path: state.name, size: json.length, open: async () => chunks(json) },
  ]
  const archive = await collect(zip(entries, date, new AbortController().signal))
  const { manifest, files } = await parse(archive)
  expect(await readFile(manifest)).toEqual(json)
  expect([...files.keys()]).toEqual([attachment, empty])
  expect(await readFile(files.get(attachment)!)).toEqual(bytes)
  expect(await readFile(files.get(empty)!)).toHaveLength(0)
  expect(await readdir(dirname(manifest))).toEqual(['2', '3', 'manifest'])
  expect(dirname(files.get(attachment)!)).toBe(dirname(manifest))
})

it.each([undefined, 'short', 'signed', 'zip64'] as const)('распаковывает DEFLATE с дескриптором %s', async (descriptor) => {
  const data = Buffer.alloc(300_000, 13)
  const name = 'Файлы/Файл.txt'
  const archive = fixture([
    { ...state, method: 8, descriptor },
    { name, data, method: 8, descriptor, flags: 4 },
    { name: 'Заметки/', data: Buffer.alloc(0), method: 8, descriptor },
  ], Buffer.from('Комментарий к архиву'))
  const { manifest, files } = await parse(archive)
  expect(await readFile(manifest)).toEqual(json)
  expect(await readFile(files.get(name)!)).toEqual(data)
})

it('читает каталог ZIP64 при числе записей больше 65535', async () => {
  function* entries() {
    yield { path: state.name, size: json.length, open: async () => chunks(json) }
    for (let index = 0; index < 0xffff; index++) yield { path: `Заметки/${index}/`, size: 0 }
  }
  const archive = await collect(zip(entries(), date, new AbortController().signal))
  const { manifest, files } = await unpackArchive(chunks(archive, 131_072), await directory(), new AbortController().signal)
  expect(await readFile(manifest)).toEqual(json)
  expect(files.size).toBe(0)
})

it.each(['../noteai.json', 'Заметки/../текст.md', '/Файлы/файл', 'Файлы//файл', 'Файлы\\файл', 'C:/файл', 'Файлы/.. /файл', 'Файлы/а\0б'])(
  'отклоняет небезопасный путь %j',
  async name => rejects(fixture([state, { name, data: Buffer.alloc(0) }]), /небезопасный путь/),
)

it('отклоняет дубликаты с разным регистром, нормализацией или видом записи', async () => {
  for (const [first, second] of [['Заметки/Й.md', 'заметки/и\u0306.md'], ['Файлы/Файл', 'Файлы/Файл/']] as const) {
    await rejects(fixture([state, { name: first, data: json }, { name: second, data: Buffer.alloc(0) }]), /повторяется путь/)
  }
  await rejects(fixture([state, { name: 'Файлы/Папка', data: json }, { name: 'Файлы/Папка/Файл', data: json }]), /совпадают пути/)
})

it('отклоняет ссылку, зашифрованную запись и архив без JSON', async () => {
  await rejects(fixture([state, { name: 'Файлы/Ссылка', data: json, attributes: 0xa0000000 }]), /специальный файл/)
  await rejects(fixture([{ ...state, flags: 0x0801 }]), /зашифрован/)
  await rejects(fixture([{ name: 'Заметка.md', data: json }]), /нет файла noteai.json/)
})

it('проверяет CRC у Markdown и обнаруживает обрезку архива', async () => {
  const archive = fixture([{ name: 'Текст.md', data: Buffer.from('Пример') }, state])
  await rejects(archive.subarray(0, -1), /повреждён или обрезан/)
  const content = 30 + Buffer.byteLength('Текст.md')
  archive.writeUInt8(archive.readUInt8(content) ^ 1, content)
  await rejects(archive, /контрольной суммой/)
})

it('отклоняет неверный дескриптор, расхождение имён и пересечение записей', async () => {
  const make = () => fixture([{ ...state, descriptor: 'signed' }, { name: 'Текст.md', data: json }])
  const descriptor = make()
  descriptor.writeUInt32LE(0, 30 + Buffer.byteLength(state.name) + json.length + 4)
  await rejects(descriptor, /повреждён или обрезан/)

  const name = make()
  name.write('noTeai.json', 30)
  await rejects(name, /повреждён или обрезан/)

  const overlap = make()
  const central = overlap.readUInt32LE(overlap.length - 6)
  overlap.writeUInt32LE(0, central + 42)
  await rejects(overlap, /повреждён или обрезан/)
})

it('ограничивает размер загрузки, распаковки, JSON, вложений и число записей', async () => {
  const archive = fixture([state, { name: 'Файлы/Файл.txt', data: json }, { name: 'Заметка.md', data: json, method: 8 }])
  await expect(parse(archive, {
    upload: archive.length, expanded: json.length * 3, manifest: json.length, files: json.length, entries: 3,
  })).resolves.toMatchObject({ manifest: expect.any(String) })
  await rejects(archive, /размер загрузки/, { upload: archive.length - 1 })
  await rejects(archive, /размер после распаковки/, { expanded: json.length * 3 - 1 })
  await rejects(archive, /noteai.json слишком большой/, { manifest: json.length - 1 })
  await rejects(archive, /слишком большое вложение/, { files: json.length - 1 })
  await rejects(archive, /слишком много записей/, { entries: 2 })
})

it('измеряет фактический размер DEFLATE и проверяет его границы', async () => {
  const packed = deflateRawSync(json)
  await rejects(fixture([{ ...state, method: 8, claimedSize: 1 }]), /больше размера/)
  await rejects(fixture([{ ...state, method: 8, packed: packed.subarray(0, -1) }]), /повреждённую запись/)
  await rejects(fixture([{ ...state, method: 8, packed: Buffer.concat([packed, packed]) }]), /лишние данные/)
})

it('останавливает ожидающую загрузку, закрывает итератор и удаляет временный ZIP', async () => {
  const root = await directory()
  const controller = new AbortController()
  const started = Promise.withResolvers<undefined>()
  let returned = false
  const source: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          started.resolve(undefined)
          return new Promise<IteratorResult<Uint8Array>>(() => {})
        },
        async return() {
          returned = true
          return { done: true, value: undefined }
        },
      }
    },
  }
  const pending = unpackArchive(source, root, controller.signal)
  await started.promise
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1)
  const reason = new Error('Загрузка прервана')
  controller.abort(reason)
  await expect(pending).rejects.toBe(reason)
  expect(returned).toBe(true)
  expect(await readdir(root)).toEqual([])
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
})
