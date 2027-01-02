import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import { entryCommandsSchema } from '../shared/planner'
import { db } from '../server/db'
import { chats, entries } from '../server/db/schema'
import { applyPlan, changeEntries, describeCatalog, readEntry, undoGroup } from '../server/engine'
import type { AgentScope } from '../server/engine/agent-access'
import { readNoteTemplates } from '../server/engine/note-template'
import { saveFile } from '../server/files'
import { localFiles } from '../server/files/storage'
import { privateStore, signal } from './restore-fixture'
import { withTemporaryDatabase } from './temp-db'

privateStore()

const context = (pool: Pool) => ({ pool, clientId: randomUUID(), source: 'Тест шаблонов' })

function markTemplate(pool: Pool, id: string) {
  return changeEntries([{ op: 'setTemplate', id, expectedVersion: 1, template: true }], context(pool))
}

it('создаёт заметку с тегами, теми же файлами и меткой выбранной папки, поддерживает повтор и отмену', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs: labels } = await applyPlan([
      { op: 'createSection', name: 'Эскизы', ref: 'source' },
      { op: 'createSection', name: 'Макеты', ref: 'destination' },
    ], context(pool))
    const file = await saveFile(pool, localFiles(), randomUUID(), 'Лист.bin', Readable.from([Buffer.from('Образец')]), signal())
    const body = `## Проверка\r\n![[${file.name}]]`
    const { refs } = await changeEntries([
      { op: 'create', area: 'notes', title: 'Пробный лист', body, labelSectionId: labels.source, addTags: ['Образец'], ref: 'source' },
      { op: 'create', area: 'notes', title: 'Макеты', folder: true, labelSectionId: labels.destination, ref: 'folder' },
    ], context(pool))
    const id = refs.source!
    await markTemplate(pool, id)
    const command = [{ op: 'applyTemplate', id, expectedVersion: 2, parentId: refs.folder, title: 'Мой лист' }]
    const onCommit = vi.fn()
    const request = { ...context(pool), onCommit }
    const result = await changeEntries(command, request)
    const note = result.refs.note!
    expect(await changeEntries(command, request)).toEqual(result)
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ entryIds: [note, refs.folder] }))

    const { entry, files } = await readEntry(note, { pool })
    expect(entry).toMatchObject({ title: 'Мой лист', body, parentId: refs.folder, labelSectionId: labels.destination, tags: ['Образец'], version: 1 })
    expect(entry.template).toBeUndefined()
    expect(files).toMatchObject([{ id: file.id, name: file.name }])
    const root = await changeEntries([{ op: 'applyTemplate', id, expectedVersion: 2, at: 0 }], context(pool))
    const rootEntry = (await readEntry(root.refs.note!, { pool })).entry
    expect(rootEntry).toMatchObject({ title: '', body, labelSectionId: null })
    expect(rootEntry.tags).toBeUndefined()
    await expect(changeEntries([{ ...command[0], expectedVersion: 1 }], context(pool))).rejects.toMatchObject({ code: 'CONFLICT' })

    await undoGroup(result.groupId, context(pool))
    await expect(readEntry(note, { pool })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect((await readEntry(id, { pool })).entry).toMatchObject({ template: true, body, version: 2 })
  }))

it('вставляет текст между переводами строки и сохраняет старые и новые привязки после переименования и архива', () =>
  withTemporaryDatabase(async (pool) => {
    const body = '🪵 Схема\r\n[[Деталь#Раздел|Подпись]]\r[[Вход]]'
    const text = '[[Вход]]\r\n🧩 Лево право\r[[Вход]]'
    const { refs } = await changeEntries([
      { op: 'create', area: 'notes', title: 'Вход', ref: 'archived' },
      { op: 'create', area: 'notes', title: 'Деталь', body: '## Раздел', ref: 'renamed' },
      { op: 'create', area: 'notes', title: 'Схема', body, ref: 'template', addTags: ['Образец'],
        links: [{ at: '🪵 Схема\n'.length, targetId: '$renamed', headingAt: 'Деталь'.length }] },
      { op: 'create', area: 'notes', title: 'Работа', body: text, ref: 'note', addTags: ['Рабочее'] },
    ], context(pool))
    await markTemplate(pool, refs.template!)
    await changeEntries([
      { op: 'update', id: refs.renamed, expectedVersion: 1, title: 'Основа' },
      { op: 'create', area: 'notes', title: 'Деталь', ref: 'duplicate' },
      { op: 'delete', id: refs.archived, expectedVersion: 1 },
    ], context(pool))

    const command = { op: 'applyTemplate', id: refs.template, expectedVersion: 2, noteId: refs.note,
      noteVersion: 1, at: '[[Вход]]\n🧩 Лево '.length }
    const result = await changeEntries([command], context(pool))
    expect(result.refs.note).toBe(refs.note)
    const inserted = '[[Вход]]\r\n🧩 Лево \r\n' + body + '\r\nправо\r[[Вход]]'
    const positions = inserted.replace(/\r\n?/gu, '\n')
    const read = () => readEntry(refs.note!, { pool })
    expect(await read()).toMatchObject({
      entry: { title: 'Работа', body: inserted, version: 2, tags: ['Рабочее'] },
      links: [
        { at: 0, targetId: refs.archived, title: null },
        { at: positions.indexOf('[[Деталь'), targetId: refs.renamed, title: 'Основа', headingAt: 'Деталь'.length },
        { at: positions.indexOf('[[Вход]]', 1), targetId: refs.archived, title: null },
        { at: positions.lastIndexOf('[[Вход]]'), targetId: refs.archived, title: null },
      ],
    })
    await expect(changeEntries([command], context(pool))).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(changeEntries([{ ...command, noteVersion: 2, at: undefined }], context(pool))).rejects.toMatchObject({ code: 'CONFLICT' })
    await undoGroup(result.groupId, context(pool))
    expect(await read()).toMatchObject({
      entry: { body: text, tags: ['Рабочее'], version: 3 },
      links: [{ at: 0, targetId: refs.archived }, { at: text.replace(/\r\n?/gu, '\n').lastIndexOf('[[Вход]]'), targetId: refs.archived }],
    })
  }))

it('заменяет сохранённую slash-команду одной правкой с сохранением текста, привязок и тегов', () =>
  withTemporaryDatabase(async (pool) => {
    const body = '## Описание\r\nСм. [[Лист]]'
    const leading = '[[Лист]]\r\n🙂 '
    const trailing = '\r\n[[Лист]] и ![[схема.png]]'
    const text = leading + '/шаб' + trailing
    const protectedText = '`текст /шаб`'
    const { refs } = await changeEntries([
      { op: 'create', area: 'notes', title: 'Лист', ref: 'target' },
      { op: 'create', area: 'notes', title: 'Шаблон', body, addTags: ['Образец'], ref: 'template' },
      { op: 'create', area: 'notes', title: 'Мой лист', body: text, addTags: ['В работе'], ref: 'note' },
      { op: 'create', area: 'notes', body: '/шаб', ref: 'untitled' },
      { op: 'create', area: 'notes', body: protectedText, ref: 'protected' },
    ], context(pool))
    await markTemplate(pool, refs.template!)
    const at = leading.replace(/\r\n/gu, '\n').length
    const base = { op: 'applyTemplate', id: refs.template, expectedVersion: 2, noteId: refs.note, noteVersion: 1 }
    for (const range of [{ to: at + 4 }, { at, to: at - 1 }, { at, to: at + 6 }, { at: at - 2, to: at + 4 }]) {
      await expect(changeEntries([{ ...base, ...range }], context(pool))).rejects.toMatchObject({ code: 'VALIDATION' })
    }
    await expect(changeEntries([{
      ...base, noteId: refs.protected, at: protectedText.indexOf('/'), to: protectedText.length - 1,
    }], context(pool))).rejects.toMatchObject({ code: 'VALIDATION' })

    const { groupId } = await changeEntries([{ ...base, at, to: at + 4 }], context(pool))
    const expected = leading + '\r\n' + body + trailing
    const after = expected.replace(/\r\n/gu, '\n')
    const offsets = [...after.matchAll(/\[\[/gu)].map(match => match.index!).slice(0, 3)
    expect(await readEntry(refs.note!, { pool })).toMatchObject({
      entry: { title: 'Мой лист', body: expected, version: 2, tags: ['В работе'] },
      links: offsets.map(at => ({ at, targetId: refs.target })),
    })
    await undoGroup(groupId, context(pool))
    expect((await readEntry(refs.note!, { pool })).entry).toMatchObject({ title: 'Мой лист', body: text, version: 3, tags: ['В работе'] })

    await changeEntries([{ ...base, noteId: refs.untitled, at: 0, to: 4 }], context(pool))
    const untitled = (await readEntry(refs.untitled!, { pool })).entry
    expect(untitled).toMatchObject({ title: '', body, version: 2 })
    expect(untitled).not.toHaveProperty('tags')
  }))

it('добавляет теги к пустой заметке с сохранённым названием и запрещает команду чату и агенту', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs } = await changeEntries([
      { op: 'create', area: 'notes', title: 'Образец', body: 'Порядок правки', addTags: ['Порядок', 'Схема'], ref: 'source' },
      { op: 'create', area: 'notes', title: 'Мой лист', addTags: ['Работа', 'Порядок'], ref: 'note' },
    ], context(pool))
    await markTemplate(pool, refs.source!)
    const command = [{ op: 'applyTemplate', id: refs.source, expectedVersion: 2, noteId: refs.note, noteVersion: 1 }]
    const request = context(pool)
    const result = await changeEntries(command, request)
    expect((await readEntry(refs.note!, { pool })).entry).toMatchObject({ title: 'Мой лист', body: 'Порядок правки', tags: ['Работа', 'Порядок', 'Схема'] })
    expect(entryCommandsSchema.safeParse(command).success).toBe(false)
    const { notes } = await describeCatalog({ pool })
    const [chat] = await db(pool).insert(chats).values({ sectionId: notes!.id, title: 'Заметки' }).returning()
    const agent: AgentScope = { kind: 'agent', key: { id: randomUUID(), name: 'Ключ', access: 'write' }, sectionId: null }
    for (const scope of [agent, { chatId: chat!.id, sectionId: notes!.id }]) {
      await expect(changeEntries(command, { ...request, scope })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    }
    await undoGroup(result.groupId, context(pool))
    expect((await readEntry(refs.note!, { pool })).entry).toMatchObject({ title: 'Мой лист', body: '', tags: ['Работа', 'Порядок'] })
  }))

it('не записывает ничего при неверном месте вставки, недоступной записи или превышении лимита текста', () =>
  withTemporaryDatabase(async (pool) => {
    const body = '🧩 ![[лист.pdf]]\r\n' + 'э'.repeat(60_000)
    const { refs } = await changeEntries([
      { op: 'create', area: 'notes', title: 'Шаблон', body: 'а'.repeat(60_000), ref: 'source' },
      { op: 'create', area: 'notes', title: 'Короткий', body: 'Короткий', ref: 'short' },
      { op: 'create', area: 'notes', title: 'Заметка', body, ref: 'note' },
      { op: 'create', area: 'notes', title: 'Папка', folder: true, ref: 'folder' },
      { op: 'create', area: 'notes', title: 'Удалённая', ref: 'archived' },
    ], context(pool))
    await markTemplate(pool, refs.source!)
    await markTemplate(pool, refs.short!)
    await changeEntries([{ op: 'delete', id: refs.archived, expectedVersion: 1 }], context(pool))
    const command = { op: 'applyTemplate', id: refs.source, expectedVersion: 2, noteId: refs.note, noteVersion: 1, at: 0 }
    await expect(changeEntries([command], context(pool))).rejects.toThrow('100 000')
    for (const at of [1, body.length + 1]) {
      await expect(changeEntries([{ ...command, id: refs.short, at }], context(pool))).rejects.toThrow('позицию вставки')
    }
    await expect(changeEntries([{ ...command, id: refs.short, at: body.indexOf('лист') + 1 }], context(pool))).rejects.toThrow('вне ссылки на вложение')
    for (const noteId of [refs.folder, refs.archived]) {
      await expect(changeEntries([{ ...command, noteId }], context(pool))).rejects.toMatchObject({ code: 'NOT_FOUND' })
    }
    expect((await readEntry(refs.note!, { pool })).entry).toMatchObject({ version: 1, body })
  }))

it('читает до пяти действующих шаблонов по заголовку и ID с признаком следующей страницы', () =>
  withTemporaryDatabase(async (pool) => {
    const database = db(pool)
    const names = ['Эскиз', 'Альбом', 'Деталь', 'Альбом', 'Обрезка', 'Бумага']
    const rows = await database.insert(entries).values(names.map(title => ({ area: 'notes' as const, template: true, title }))).returning()
    await database.insert(entries).values([
      { area: 'notes', title: 'А', archived: true },
      { area: 'notes', title: 'А', folder: true },
      { area: 'notes', title: 'А' },
    ])
    const expected = rows.map(({ id, title, version }) => ({ id, title, version }))
      .sort((a, b) => a.title.localeCompare(b.title, 'ru') || a.id.localeCompare(b.id))
    expect(await readNoteTemplates(pool, 0)).toEqual({ items: expected.slice(0, 5), more: true })
    expect(await readNoteTemplates(pool, 5)).toEqual({ items: expected.slice(5), more: false })
    expect(await readNoteTemplates(pool, 6)).toEqual({ items: [], more: false })
  }))
