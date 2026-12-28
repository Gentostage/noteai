import { getEventListeners } from 'node:events'
import { Readable } from 'node:stream'
import { crc32 } from 'node:zlib'
import { expect, it } from 'vitest'
import { zip, type ZipEntry } from '../server/export/zip'

const date = new Date('2026-01-02T03:04:05Z')

async function* chunks(...parts: Buffer[]) {
  yield* parts
}

async function collect(entries: ZipEntry[]) {
  const parts: Uint8Array[] = []
  for await (const part of zip(entries, date, new AbortController().signal)) parts.push(part)
  return Buffer.concat(parts)
}

it('сохраняет порядок, русские имена, содержимое и пустые записи', async () => {
  const text = Buffer.from('Копия заметки\n')
  const entries = [
    { path: 'Заметки/Папка/', size: 0 },
    { path: 'Заметки/Текст.md', size: text.length, open: async () => chunks(text.subarray(0, 7), text.subarray(7)) },
    { path: 'Заметки/Пустая.md', size: 0, open: async () => chunks() },
  ]
  const archive = await collect(entries)
  const end = archive.subarray(-22)
  expect(end.readUInt32LE(0)).toBe(0x06054b50)
  expect(end.readUInt16LE(10)).toBe(entries.length)
  const directoryOffset = end.readUInt32LE(16)
  expect(directoryOffset + end.readUInt32LE(12)).toBe(archive.length - 22)

  let position = directoryOffset
  let expectedLocalOffset = 0
  for (const { path, size } of entries) {
    const central = archive.subarray(position)
    expect(central.readUInt32LE(0)).toBe(0x02014b50)
    const flags = central.readUInt16LE(8)
    expect(flags & 0x0800).toBe(0x0800)
    expect(central.readUInt16LE(10)).toBe(0)
    expect(central.readUInt32LE(12)).toBe(0x5c221882)
    const nameSize = central.readUInt16LE(28)
    const nameEnd = 46 + nameSize
    expect(central.toString('utf8', 46, nameEnd)).toBe(path)
    expect(central.readUInt8(5)).toBe(3)
    expect(central.readUInt32LE(38) & 0x10).toBe(path.endsWith('/') ? 0x10 : 0)
    const localOffset = central.readUInt32LE(42)
    expect(localOffset).toBe(expectedLocalOffset)
    const local = archive.subarray(localOffset)
    expect(local.readUInt32LE(0)).toBe(0x04034b50)
    expect(local.readUInt16LE(6)).toBe(flags)
    expect(local.toString('utf8', 30, 30 + local.readUInt16LE(26))).toBe(path)
    const contentOffset = 30 + local.readUInt16LE(26) + local.readUInt16LE(28)
    const storedSize = central.readUInt32LE(20)
    expect(storedSize).toBe(size)
    expect(central.readUInt32LE(24)).toBe(storedSize)
    const content = local.subarray(contentOffset, contentOffset + storedSize)
    expect(content).toEqual(size ? text : Buffer.alloc(0))
    const crc = crc32(content)
    expect(central.readUInt32LE(16)).toBe(crc)
    expectedLocalOffset = localOffset + contentOffset + storedSize
    if (flags & 8) {
      expect(local.readUInt32LE(14)).toBe(0)
      expect(local.readUInt32LE(18)).toBe(0)
      expect(local.readUInt32LE(22)).toBe(0)
      expect(archive.readUInt32LE(expectedLocalOffset)).toBe(0x08074b50)
      expect(archive.readUInt32LE(expectedLocalOffset + 4)).toBe(crc)
      expect(archive.readUInt32LE(expectedLocalOffset + 8)).toBe(size)
      expect(archive.readUInt32LE(expectedLocalOffset + 12)).toBe(size)
      expectedLocalOffset += 16
    }
    position += nameEnd + central.readUInt16LE(30) + central.readUInt16LE(32)
  }
  expect(expectedLocalOffset).toBe(directoryOffset)
  expect(position).toBe(archive.length - 22)
})

it('записывает ZIP64 на границе числа записей', async () => {
  function* folders() {
    for (let i = 0; i < 0xffff; i++) yield { path: `${i}/`, size: 0 }
  }
  let trailer = Buffer.alloc(0)
  let length = 0
  for await (const part of zip(folders(), date, new AbortController().signal)) {
    trailer = Buffer.from(part)
    length += part.byteLength
  }
  expect(trailer.readUInt32LE(0)).toBe(0x06064b50)
  expect(trailer.readBigUInt64LE(32)).toBe(0xffffn)
  expect(trailer.readBigUInt64LE(40) + trailer.readBigUInt64LE(48)).toBe(BigInt(length - 98))
  expect(trailer.readUInt32LE(56)).toBe(0x07064b50)
  expect(trailer.readBigUInt64LE(64)).toBe(BigInt(length - 98))
  expect(trailer.readUInt32LE(76)).toBe(0x06054b50)
  expect(trailer.readUInt16LE(86)).toBe(0xffff)
})

it('записывает ZIP64 для большого файла и следующих за ним смещений', async () => {
  const block = Buffer.alloc(8 * 1024 ** 2)
  const size = 0xffffffff
  async function* large() {
    for (let left = size; left > 0; left -= block.length) yield block.subarray(0, Math.min(left, block.length))
  }
  const entries = [{ path: 'large', size, open: async () => large() }, { path: 'tail/', size: 0 }]
  const records = new Map<bigint, Buffer>()
  let offset = 0n
  for await (const part of zip(entries, date, new AbortController().signal)) {
    // Поток имеет реальный размер, но все данные используют один блок памяти.
    if (part.buffer !== block.buffer) records.set(offset, Buffer.from(part))
    offset += BigInt(part.byteLength)
  }
  const first = records.get(0n)!
  expect(first.readUInt16LE(4)).toBe(45)
  expect(first.readUInt32LE(18)).toBe(0xffffffff)
  expect(first.readUInt32LE(22)).toBe(0xffffffff)
  const localExtra = first.subarray(30 + first.readUInt16LE(26))
  expect(localExtra.readUInt16LE(0)).toBe(1)
  expect(localExtra.readBigUInt64LE(4)).toBe(BigInt(size))
  expect(localExtra.readBigUInt64LE(12)).toBe(BigInt(size))

  const descriptorOffset = BigInt(first.length) + BigInt(size)
  const descriptor = records.get(descriptorOffset)!
  expect(descriptor.readUInt32LE(0)).toBe(0x08074b50)
  expect(descriptor.readBigUInt64LE(8)).toBe(BigInt(size))
  expect(descriptor.readBigUInt64LE(16)).toBe(BigInt(size))
  const tailOffset = descriptorOffset + BigInt(descriptor.length)
  expect(records.get(tailOffset)!.readUInt32LE(0)).toBe(0x04034b50)

  const trailer = records.get(offset - 98n)!
  expect(trailer.readUInt32LE(0)).toBe(0x06064b50)
  expect(trailer.readUInt32LE(92)).toBe(0xffffffff)
  const centralOffset = trailer.readBigUInt64LE(48)
  const firstCentral = records.get(centralOffset)!
  expect(firstCentral.readUInt32LE(0)).toBe(0x02014b50)
  expect(firstCentral.readUInt32LE(20)).toBe(0xffffffff)
  expect(firstCentral.readUInt32LE(16)).toBe(descriptor.readUInt32LE(4))
  const firstExtra = firstCentral.subarray(46 + firstCentral.readUInt16LE(28))
  expect(firstExtra.readBigUInt64LE(4)).toBe(BigInt(size))
  expect(firstExtra.readBigUInt64LE(12)).toBe(BigInt(size))
  const tailCentral = records.get(centralOffset + BigInt(firstCentral.length))!
  expect(tailCentral.readUInt32LE(42)).toBe(0xffffffff)
  expect(tailCentral.readBigUInt64LE(50 + tailCentral.readUInt16LE(28))).toBe(tailOffset)
})

it.each([1, 3])('прерывает экспорт при несовпадении заявленного размера %i', async (size) => {
  await expect(collect([{ path: 'file', size, open: async () => chunks(Buffer.from('12')) }]))
    .rejects.toThrow('Изменился размер файла: file')
})

it('передаёт ошибку чтения и закрывает источник', async () => {
  const failure = new Error('Ошибка чтения')
  const source = new Readable({ read() { this.destroy(failure) } })
  await expect(collect([{ path: 'file', size: 1, open: async () => source }])).rejects.toBe(failure)
  expect(source.closed).toBe(true)
})

it('открывает файлы по мере записи и закрывает текущий источник при остановке потребителя', async () => {
  let opened = 0
  let closed = false
  const first = Buffer.from('1')
  async function* source() {
    try { yield first }
    finally { closed = true }
  }
  const open = async () => {
    opened++
    return source()
  }
  const { signal } = new AbortController()
  const archive = zip([{ path: 'first', size: 1, open }, { path: 'second', size: 1, open }], date, signal)
  await archive.next()
  expect(opened).toBe(0)
  expect((await archive.next()).value).toBe(first)
  expect(opened).toBe(1)
  expect(closed).toBe(false)
  await archive.return(undefined)
  expect(closed).toBe(true)
  expect(opened).toBe(1)
  expect(getEventListeners(signal, 'abort')).toHaveLength(0)
})

it('отменяет ожидающее чтение и снимает обработчик сигнала', async () => {
  const started = Promise.withResolvers<undefined>()
  const source = new Readable({ read() { started.resolve(undefined) } })
  const controller = new AbortController()
  const archive = zip([{ path: 'file', size: 1, open: async () => source }], date, controller.signal)
  await archive.next()
  const reading = archive.next()
  await started.promise
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1)
  const reason = new Error('Скачивание закрыто')
  controller.abort(reason)
  await expect(reading).rejects.toBe(reason)
  expect(source.closed).toBe(true)
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
})
