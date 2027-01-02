import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import * as connection from '../server/db'
import { applyPlan, changeEntries, undoGroup } from '../server/engine'
import * as exporting from '../server/export'
import { saveFile } from '../server/files'
import { localFiles } from '../server/files/storage'
import * as backups from '../server/restore/backups'
import { replaceArchive } from '../server/restore'
import { capture, context, pack, privateStore, replace, settings, signal } from './restore-fixture'
import { withTemporaryDatabase } from './temp-db'

const root = privateStore()
const sample = Buffer.from('Данные образца.')
const attach = (pool: Pool) => saveFile(pool, localFiles(), randomUUID(), 'Лист.bin', Readable.from([sample]), signal())

async function setup(pool: Pool) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Проект', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Черновики', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Порядок', type: 'integer', ref: 'n' },
    { op: 'addField', collectionId: '$t', name: 'Предыдущий', type: 'link', targetCollectionId: '$t', ref: 'link' },
    { op: 'setFormula', collectionId: '$t', name: 'Копия', ref: 'calc', formula: { op: 'field', fieldId: '$n' } },
    { op: 'createRecord', collectionId: '$t', values: { $n: 7 }, ref: 'first' },
    { op: 'createRecord', collectionId: '$t', values: { $n: 8, $link: '$first' }, ref: 'last' },
  ], context(pool))
  await changeEntries([
    { op: 'create', area: 'notes', folder: true, title: 'Внешняя', ref: 'folder' },
    { op: 'create', area: 'notes', folder: true, parentId: '$folder', title: 'Внутренняя', ref: 'inner' },
    { op: 'create', area: 'notes', parentId: '$inner', title: 'Лист', body: '[[Лист]]' },
  ], context(pool))
  const file = await attach(pool)
  return { refs, file, ...await capture(pool) }
}

async function clean(folder: string, kept: string[]) {
  const files = await readdir(folder)
  expect(files.filter(s => s !== '.restore').sort()).toEqual(kept.sort())
  if (files.includes('.restore')) expect(await readdir(join(folder, '.restore'))).toEqual([])
}

it('потерянный ответ на уже прошедший COMMIT не удаляет ни новые файлы, ни копию прежних', () =>
  withTemporaryDatabase(async (pool) => {
    const { data, parts, file } = await setup(pool)
    const newId = randomUUID()
    data.files[0].id = newId
    const input = await pack(data, parts)
    const database = connection.db(pool)
    const transaction = database.transaction.bind(database)
    vi.spyOn(database, 'transaction').mockImplementationOnce(async (fn, config) => {
      await transaction(fn, config)
      throw new Error('В тесте оборвалось соединение.')
    })
    vi.spyOn(connection, 'db').mockReturnValueOnce(database)
    const { backup } = await replace(pool, input)
    expect(await backups.availableBackups(pool)).toEqual([backup])
    expect(await readFile(localFiles().path(newId))).toEqual(sample)
    await replaceArchive(settings(pool), backup.id, signal())
    expect(await readFile(localFiles().path(file.id))).toEqual(sample)
  }))

it('не меняет базу и убирает файлы при неверном формате, типе, SHA, ссылке, цикле, повторе ID и подмене результата', () =>
  withTemporaryDatabase(async (pool) => {
    const { data, bytes, refs: r, file, parts } = await setup(pool)
    const guard = await applyPlan([{ op: 'renameSection', sectionId: r.s, name: 'Актуальный' }], context(pool))
    const { data: before } = await capture(pool)
    async function rejected(label: string, input: Buffer) {
      await expect(replace(pool, input), label).rejects.toMatchObject({ code: expect.stringMatching(/VALIDATION|CONSTRAINT/) })
      expect(await backups.availableBackups(pool)).toEqual([])
      expect(await readFile(localFiles().path(file.id))).toEqual(sample)
      await clean(root(), [file.id])
      expect((await capture(pool)).data, label).toEqual({ ...before, exportedAt: expect.any(String) })
    }

    await rejected('Чужой JSON', await pack({ hello: 'мир' }))
    await rejected('Обрезан ZIP', bytes.subarray(0, -7))
    const broken = Buffer.from(bytes)
    broken[bytes.indexOf(sample)] = 0xff
    await rejected('Неверная CRC', broken)
    await rejected('Потерян файл', await pack(data))
    const cases: [string, (doc: typeof data) => void][] = [
      ['Новая версия', doc => doc.formatVersion = 999],
      ['Нет версии', doc => delete doc.formatVersion],
      ['Нет раздела данных', doc => delete doc.entries],
      ['Нет каталога тегов', doc => delete doc.tags],
      ['Нет сведений об архиве карточки', doc => delete doc.entries[0].shelvedAt],
      ['Нет признака важности', doc => delete doc.entries[0].important],
      ['Важность не флаг', doc => doc.entries[0].important = 'false'],
      ['Важность у заметки', doc => doc.entries[0].important = true],
      ['Нет признака шаблона', doc => delete doc.entries[0].template],
      ['Шаблон у папки', doc => doc.entries[0].template = true],
      ['Неверный SHA', doc => doc.files[0].sha256 = 'f'.repeat(64)],
      ['Подменён тип', doc => doc.files[0].type = 'image/png'],
      ['Неверное имя', doc => doc.files[0].name = '../Лист.bin'],
      ['Чужое свойство', doc => doc.sections[0].query = 'select 1'],
      ['Повтор ID', doc => doc.records.push(doc.records[0])],
      ['Цикл', doc => doc.entries[0].parentId = doc.entries[1].id],
      ['Несуществующая ссылка', doc => doc.records[0].values[r.link!] = randomUUID()],
      ['Потерянная запись', doc => doc.entryLinks[0].targetId = randomUUID()],
      ['Ссылка на папку', doc => doc.entryLinks[0].targetId = doc.entries[0].id],
      ['Нет признака ссылки на заголовок', doc => delete doc.entryLinks[0].headingAt],
      ['Смещение заголовка указывает на букву', doc => doc.entryLinks[0].headingAt = 1],
      ['Смещение заголовка выходит за текст', doc => doc.entryLinks[0].headingAt = 298],
      ['В ссылке пустой заголовок', (doc) => {
        doc.entries[2].body = '[[Лист#  ]]'
        doc.entryLinks[0].headingAt = 4
      }],
      ['Чужой столбец', doc => doc.records[0].values[randomUUID()] = 'текст'],
      ['Неверный тип', doc => doc.records[0].values[r.n!] = '7'],
      ['Повтор вложения в записи', doc => doc.records[0].fileIds = [file.id, file.id.toUpperCase()]],
      ['Слишком много вложений', doc => doc.records[0].fileIds = Array.from({ length: 21 }, () => randomUUID())],
      ['Потерянная ссылка на вложение', doc => doc.records[0].fileIds = [randomUUID()]],
      ['Вложения записей в формате 4', (doc) => {
        doc.formatVersion = 4
        doc.records[0].fileIds = [file.id]
      }],
      ['Подмена UUID', doc => doc.fields[0].id = 'x" --'],
      ['Цикл формулы', doc => doc.fields.find((f: { id: string }) => f.id === r.calc).computed.fieldId = r.calc],
      ['Неверная формула', doc => doc.fields.find((f: { id: string }) => f.id === r.calc).computed.op = 'unknown'],
      ['Неверный итог', doc => doc.computed[0].values[r.calc!] = 135],
      ['Нет части итогов', doc => doc.computed.pop()],
    ]
    for (const [label, mutate] of cases) {
      const bad = structuredClone(data)
      mutate(bad)
      await rejected(label, await pack(bad, parts))
    }
    const localOnly = { ...data, files: [], records: [{ ...data.records[0], fileIds: [file.id] }, ...data.records.slice(1)] }
    const remaining = new Map(parts)
    remaining.delete(data.files[0].path)
    await rejected('Вложение есть только в прежней базе', await pack(localOnly, remaining))
    await undoGroup(guard.groupId, context(pool))
    expect((await capture(pool)).data.sections).toContainEqual(expect.objectContaining({ name: 'Проект' }))
  }), 30000)

it('при ENOSPC и ошибке после публикации нового файла остаются старые файлы, журнал, таблицы и последовательности', () =>
  withTemporaryDatabase(async (pool) => {
    const { data, parts, file, refs } = await setup(pool)
    const newId = randomUUID()
    data.files[0].id = newId
    const input = await pack(data, parts)
    const group = await applyPlan([{ op: 'createCollection', name: 'Сверка', sectionId: refs.s }], context(pool))
    const before = (await capture(pool)).data
    vi.spyOn(exporting, 'prepareExport').mockRejectedValueOnce(Object.assign(new Error('no space'), { code: 'ENOSPC' }))
    await expect(replace(pool, input)).rejects.toThrow('сохранить копию')
    await clean(root(), [file.id])
    vi.spyOn(backups, 'recordRestore').mockImplementationOnce(async () => {
      expect(await readFile(localFiles().path(newId))).toEqual(sample)
      throw new Error('test failure')
    })
    await expect(replace(pool, input)).rejects.toThrow('Не удалось восстановить')
    await clean(root(), [file.id])
    expect((await capture(pool)).data).toEqual({ ...before, exportedAt: expect.any(String) })
    await undoGroup(group.groupId, context(pool))
    await applyPlan([{ op: 'createCollection', name: 'После ошибки', sectionId: refs.s }], context(pool))
    const result = await replace(pool, input)
    expect(await localFiles().available(file.id, sample.length)).toBe(false)
    expect(await readFile(localFiles().path(newId))).toEqual(sample)
    expect(await backups.availableBackups(pool)).toEqual([result.backup])
    await replaceArchive(settings(pool), result.backup.id, signal())
    expect(await localFiles().available(newId, sample.length)).toBe(false)
    expect(await readFile(localFiles().path(file.id))).toEqual(sample)
  }))
