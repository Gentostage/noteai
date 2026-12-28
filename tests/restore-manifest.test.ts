import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readManifest } from '../server/restore/manifest'

let root: string

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'noteai-manifest-test-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function manifest(contents: string | Buffer) {
  const path = join(root, 'noteai.json')
  await writeFile(path, contents)
  return path
}

async function collect(contents: string | Buffer) {
  const result = []
  for await (const part of readManifest(await manifest(contents), new AbortController().signal)) result.push(part)
  return result
}

it('возвращает скаляры, пустые массивы и объекты строк с вложениями JSON', async () => {
  const row = { text: 'Текст с "кавычками" и \n и \\', data: [[], { '[]{}': [null, 1, false] }] }
  const contents = JSON.stringify({ 'массив': [row], 'пусто': [], 'null': null, 'число': -1.5e25, 'нет': false, 'имя': 'Значение' }, null, 2)
  await expect(collect(`\t${contents}\r\n`)).resolves.toEqual([
    { key: 'массив', rows: [row] },
    { key: 'пусто', rows: [] },
    { key: 'null', value: null },
    { key: 'число', value: -1.5e25 },
    { key: 'нет', value: false },
    { key: 'имя', value: 'Значение' },
  ])
  await expect(collect(' {\n} ')).resolves.toEqual([])
})

it('сохраняет UTF-8 и экранирование на стыках блоков', async () => {
  const block = 64 * 1024
  const prefix = '{"rows":[{"text":"'
  const beginning = 'x'.repeat(block - 1 - Buffer.byteLength(prefix)) + '🙂'
  const middle = 'y'.repeat(2 * block - 1 - Buffer.byteLength(prefix + beginning))
  const text = beginning + middle + '"}]'
  await expect(collect(prefix + JSON.stringify(text).slice(1) + '}]}')).resolves.toEqual([
    { key: 'rows', rows: [{ text }] },
  ])
})

it('отдаёт не более 256 строк за порцию без добавления пустых порций', async () => {
  const rows = Array.from({ length: 512 }, (_, index) => ({ index }))
  await expect(collect(JSON.stringify({ records: rows }))).resolves.toEqual([
    { key: 'records', rows: rows.slice(0, 256) },
    { key: 'records', rows: rows.slice(256) },
  ])
})

it('учитывает байты UTF-8 при выдаче порций и отдаёт длинную строку отдельно', async () => {
  const rows = [
    { text: 'я'.repeat(70 * 1024) },
    { text: 'ю'.repeat(70 * 1024) },
    { text: 'д'.repeat(150 * 1024) },
    { text: 'ох' },
  ]
  await expect(collect(JSON.stringify({ notes: rows }))).resolves.toEqual(
    rows.map(row => ({ key: 'notes', rows: [row] })),
  )
})

it.each([
  ['нет документа', ''],
  ['массив вместо объекта в корне', '[]'],
  ['лишнее после корня', '{"rows":[{}]}[]'],
  ['неэкранированный перевод строки', '{"key":"строка\nстрока"}'],
  ['недопустимый пробел', '{\f}'],
  ['нет двоеточия после ключа', '{"key" 1}'],
  ['повтор ключа с экранированием', '{"key":1,"k\\u0065y":2}'],
  ['обрыв объекта', '{"key":1'],
  ['обрыв детали строки', '{"rows":[{"key":"строка'],
  ['запятая в конце объекта', '{"key":null,}'],
  ['запятая в конце массива', '{"rows":[{},]}'],
  ['неверное число', '{"key":001}'],
  ['объект вместо скаляра', '{"key":{}}'],
  ['массив вместо объекта в строке', '{"rows":[[]]}'],
  ['null вместо объекта в строке', '{"rows":[null]}'],
  ['ошибка синтаксиса внутри строки', '{"rows":[{"key":}]}'],
  ['обрыв вложенного массива', '{"rows":[{"key":[1,2}]}'],
])('отклоняет JSON, если %s', async (_title, contents) => {
  await expect(collect(contents)).rejects.toMatchObject({ code: 'VALIDATION' })
})

it('отклоняет битый UTF-8 внутри строки', async () => {
  const contents = Buffer.concat([Buffer.from('{"key":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')])
  await expect(collect(contents)).rejects.toMatchObject({ code: 'VALIDATION' })
})

it('сообщает об ошибке синтаксиса без содержания архива', async () => {
  await expect(collect('{"rows":[{"key":маркер}]}')).rejects.toMatchObject({
    code: 'VALIDATION',
    message: 'Файл noteai.json повреждён или обрезан.',
    details: {},
  })
})

it('отклоняет чрезмерную вложенность и суммарный размер ключей', async () => {
  const nested = '['.repeat(65) + 'null' + ']'.repeat(65)
  await expect(collect(`{"rows":[{"x":${nested}}]}`)).rejects.toMatchObject({ code: 'VALIDATION' })
  const key = 'x'.repeat(32 * 1024)
  await expect(collect(JSON.stringify({ [key]: true, [`${key}y`]: false }))).rejects.toMatchObject({ code: 'VALIDATION' })
})

it('ограничивает размер элемента восемью МиБ в UTF-8', async () => {
  const size = 8 * 1024 ** 2
  const row = { x: 'я'.repeat((size - 8) / 2) }
  expect(Buffer.byteLength(JSON.stringify(row))).toBe(size)
  await expect(collect(JSON.stringify({ rows: [row] }))).resolves.toEqual([{ key: 'rows', rows: [row] }])
  await expect(collect(JSON.stringify({ rows: [{ x: row.x + 'x' }] }))).rejects.toMatchObject({ code: 'VALIDATION' })
})

it('останавливает чтение по сигналу между порциями', async () => {
  const rows = Array.from({ length: 512 }, () => ({}))
  const controller = new AbortController()
  const source = readManifest(await manifest(JSON.stringify({ rows })), controller.signal)
  expect(await source.next()).toEqual({ value: { key: 'rows', rows: rows.slice(0, 256) }, done: false })
  controller.abort()
  await expect(source.next()).rejects.toBe(controller.signal.reason)
})
