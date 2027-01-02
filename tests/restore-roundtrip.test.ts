import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import type { InsideField } from '../shared/commands'
import { formulaNow, formulaRows, setupFormulas } from '../scripts/eval/formulas'
import { createChat } from '../server/assistant/chat'
import { db } from '../server/db'
import { chats, entries, messages, tags, widgets } from '../server/db/schema'
import { applyPlan, changeEntries, changeNote, changeWidgets, describeCatalog, readNotebookPage, readOverview, readReminders, respondToReminders, runQuery, undoGroup, upcoming } from '../server/engine'
import { saveFile } from '../server/files'
import { localFiles } from '../server/files/storage'
import { png } from './image-fixtures'
import { capture, context, pack, privateStore, replace, settings, signal } from './restore-fixture'
import { withTemporaryDatabase } from './temp-db'

const root = privateStore()
const when = new Date('2033-06-11T08:20:00Z')
const clock = (pool: Pool) => ({ ...settings(pool), now: when })
const instructions = Buffer.from('Чертёж и порядок проверки.')

it('сохраняет закрепление, время правки и подписи целей, включая удалённые цели', () => withTemporaryDatabase(async (pool) => {
  const { refs } = await changeEntries([{ op: 'create', area: 'notes', title: 'Пробный лист', ref: 'note' }],
    { ...context(pool), now: new Date('2033-06-11T08:00:00Z') })
  await changeEntries([{ op: 'pin', id: refs.note, expectedVersion: 1, pinned: true }], { ...context(pool), now: when })
  const [chat] = await db(pool).insert(chats).values({ title: 'Пробный чат' }).returning()
  const chatId = chat!.id
  const [user] = await db(pool).insert(messages).values({ chatId, role: 'user', text: 'Открой лист', clientId: randomUUID(), status: 'done' }).returning()
  const targets = [
    { kind: 'entry' as const, id: refs.note!, label: 'Пробный лист', open: true },
    { kind: 'collection' as const, id: randomUUID(), label: 'Уже удалённые пункты' },
    { kind: 'help' as const, id: 'notes', label: 'Заметки' },
    { kind: 'roadmap' as const, id: 'roadmap', label: 'Карта' },
  ]
  await db(pool).insert(messages).values({ chatId, role: 'assistant', text: 'Пробный лист', replyTo: user!.id, status: 'done', targets })
  const { data, bytes, parts } = await capture(pool)
  expect(data.entries[0]).toMatchObject({ pinned: true, editedAt: '2033-06-11T08:00:00+00:00', updatedAt: '2033-06-11T08:20:00+00:00' })
  expect(data.messages.map((message: { targets: unknown }) => message.targets)).toEqual([[], targets])
  await replace(pool, bytes)
  expect((await capture(pool)).data).toEqual({ ...data, exportedAt: expect.any(String) })
  expect((await readNotebookPage(30, { pool })).pinned).toMatchObject([{ id: refs.note, editedAt: '2033-06-11T08:00:00.000000Z' }])

  for (const badTarget of [
    { ...targets[0], url: 'https://example.com' }, { ...targets[0], id: '#пробный' }, { ...targets[0], open: 'true' },
    { ...targets[2], id: '../notes' }, { ...targets[3], open: true },
  ]) {
    const invalid = structuredClone(data)
    invalid.messages[1].targets = [badTarget]
    await expect(replace(pool, await pack(invalid, parts))).rejects.toThrow('messages')
  }
  const invalid = structuredClone(data)
  invalid.entries[0].folder = true
  await expect(replace(pool, await pack(invalid, parts))).rejects.toThrow('entries')
}))

// Выгружены кодом d0e410e и 2f5375c на пустых базах с одной заметкой и диалогом.
it('восстанавливает заметки и чат из обоих прежних форматов и добавляет встроенные доски', () => withTemporaryDatabase(async (pool) => {
  for (const version of ['0023', '0025']) {
    const old = JSON.parse(await readFile(`tests/fixtures/export-${version}.json`, 'utf8'))
    const { sidebarGroups: _sidebarGroups, ...withoutSidebar } = old
    for (const legacy of [old, withoutSidebar]) {
      await replace(pool, await pack(legacy))
      const restored = await capture(pool)
      expect(restored.data.entries[0]).toMatchObject({
        ...old.entries[0], pinned: false, template: false, editedAt: old.entries[0].updatedAt, related: [], tags: [], important: false,
        dueDate: null, shelvedAt: null, color: null,
      })
      expect(restored.data.tags).toEqual([])
      expect(restored.data.messages.map((message: { targets: unknown }) => message.targets)).toEqual([[], []])
      expect(restored.data.sections).toEqual(expect.arrayContaining([
        ...old.sections, expect.objectContaining({ builtin: 'boards', name: 'Доски', hiddenOnHome: true, path: 'Доски/' }),
      ]))
      expect(restored.data.sidebarGroups).toEqual(expect.arrayContaining([
        ...old.sidebarGroups, { id: 'boards', name: 'Доски', version: 1 },
      ]))
    }
  }
}))

it('переносит важность и общие теги и читает формат 6 с тегами досок', () =>
  withTemporaryDatabase(async (source) => {
    const database = db(source)
    const shared = randomUUID()
    const archived = randomUUID()
    const later = randomUUID()
    await database.insert(tags).values([
      { id: shared, name: 'Эскиз', color: 'green' },
      { id: archived, name: 'Старый', color: 'blue', archived: true },
      { id: later, name: 'Пробный', color: 'gray' },
    ])
    const event = randomUUID()
    const board = randomUUID()
    const column = randomUUID()
    const card = randomUUID()
    const ordered = [later, archived, shared]
    await database.insert(entries).values([
      { id: event, title: 'Выставка', body: 'Схемы и эскизы', startDate: '2033-06-11', important: true, tags: ordered },
      { id: board, area: 'boards', folder: true, title: 'Мастерская' },
      { id: column, area: 'boards', folder: true, title: 'Работа', parentId: board },
      { id: card, area: 'boards', title: 'Обложка', parentId: column, tags: [shared] },
    ])

    const { data, bytes, parts } = await capture(source)
    const markdownPath = 'Ежедневник/Выставка.md'
    expect(data.formatVersion).toBe(8)
    expect(data.tags).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: shared, name: 'Эскиз', color: 'green' }),
      expect.objectContaining({ id: archived, name: 'Старый', archived: true }),
    ]))
    expect(data.entries).toMatchObject([
      { id: event, done: null, important: true, tags: ordered },
      { id: board, important: false, tags: [] },
      { id: column, important: false, tags: [] },
      { id: card, important: false, tags: [shared] },
    ])
    expect(parts.get(markdownPath)?.toString())
      .toBe('---\nstartDate: "2033-06-11"\nimportant: true\ntags: ["Пробный","Эскиз"]\n---\n\nСхемы и эскизы')

    await withTemporaryDatabase(async (target) => {
      await replace(target, bytes)
      const restored = await capture(target)
      expect(restored.data).toEqual({ ...data, exportedAt: expect.any(String) })
      expect(restored.parts.get(markdownPath)).toEqual(parts.get(markdownPath))
      const old = structuredClone(data)
      old.formatVersion = 6
      await expect(replace(target, await pack(old))).rejects.toThrow('с версии 7')
      for (const entry of old.entries) delete entry.important
      old.entries[0].tags = []
      await replace(target, await pack(old))
      expect((await capture(target)).data).toEqual({
        ...data,
        exportedAt: expect.any(String),
        entries: [{ ...data.entries[0], important: false, tags: [] }, ...data.entries.slice(1)],
      })
    })
  }))

it('переносит отдельную ширину карточки на Главной и читает архив без этой настройки', () =>
  withTemporaryDatabase(async (source) => {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Печать', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Партии', ref: 'batches' },
    ], context(source))
    const { refs: { widget } } = await changeWidgets([{
      op: 'create', sectionId: refs.section, title: 'Партии', style: { size: 'wide' },
      root: { id: 'root', kind: 'stack', children: [
        { id: 'title', kind: 'title' },
        { id: 'total', kind: 'value', slot: 'value' },
        { id: 'details', kind: 'columns', children: [
          { id: 'first', kind: 'caption', text: 'Учёт печати' },
          { id: 'second', kind: 'caption', text: 'Все партии' },
        ] },
        { id: 'unit', kind: 'caption', text: 'Штуки' },
      ] },
      bindings: { value: { kind: 'query', query: { collectionId: refs.batches, aggregates: [{ op: 'count', key: 'total' }] } } },
    }], context(source))
    await db(source).update(widgets).set({ homePosition: 9, homeSize: 'medium' }).where(eq(widgets.id, widget!))
    const { data, bytes } = await capture(source)
    expect(data.widgets).toMatchObject([{ id: widget, homePosition: 9, homeSize: 'medium', style: { size: 'wide' } }])

    await withTemporaryDatabase(async (target) => {
      await replace(target, bytes)
      expect((await capture(target)).data.widgets).toEqual(data.widgets)

      for (const [homeSize, message] of [['narrow', 'widgets'], ['small', 'помещается 6 блоков']] as const) {
        const invalid = structuredClone(data)
        invalid.widgets[0].homeSize = homeSize
        await expect(replace(target, await pack(invalid))).rejects.toMatchObject({
          code: 'VALIDATION', message: expect.stringContaining(message),
        })
      }
      expect((await capture(target)).data.widgets).toEqual(data.widgets)

      const old = structuredClone(data)
      delete old.widgets[0].homeSize
      await replace(target, await pack(old))
      expect((await capture(target)).data.widgets).toEqual([{ ...data.widgets[0], homeSize: null }])
    })
  }))

it('переносит назначение строк в пустую базу и отклоняет несовместимые настройки', () => withTemporaryDatabase(async (pool) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Пробный', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Листы', ref: 'parent' },
    { op: 'createCollection', sectionId: '$section', name: 'Ячейки', ref: 'child' },
    { op: 'addField', collectionId: '$child', type: 'link', targetCollectionId: '$parent', name: 'Лист', ref: 'link' },
    { op: 'addField', collectionId: '$child', type: 'link', targetCollectionId: '$parent', name: 'Соседний лист', ref: 'otherLink' },
    { op: 'addField', collectionId: '$child', type: 'choice', name: 'Оттенок', ref: 'group' },
    { op: 'addField', collectionId: '$child', type: 'integer', name: 'Позиция', ref: 'order' },
    { op: 'addField', collectionId: '$parent', type: 'choice', name: 'Разметка', ref: 'otherGroup' },
    { op: 'setInside', fieldId: '$link', inside: { groupFieldId: '$group', orderFieldId: '$order' } },
  ], context(pool))
  const { data, bytes, parts } = await capture(pool)
  const find = (manifest: { fields: { id: string, inside?: InsideField | null }[] }, id: string) =>
    manifest.fields.find(field => field.id === id)!
  const inside = { groupFieldId: refs.group, orderFieldId: refs.order }
  expect(find(data, refs.link!).inside).toEqual(inside)
  expect(find(data, refs.otherLink!).inside).toBeNull()

  await withTemporaryDatabase(async (target) => {
    await replace(target, bytes)
    expect((await describeCatalog({ pool: target })).fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: refs.link, inside }),
      expect.objectContaining({ id: refs.otherLink, inside: null }),
    ]))
    const invalid = [
      { id: refs.link!, inside: { groupFieldId: '$group' }, message: 'fields' },
      { id: refs.link!, inside: { groupFieldId: refs.otherGroup }, message: 'Для группы' },
      { id: refs.link!, inside: { orderFieldId: refs.group }, message: 'Для порядка' },
      { id: refs.otherLink!, inside: {}, message: 'уже показываются' },
    ]
    for (const { id, inside, message } of invalid) {
      const archive = structuredClone(data)
      find(archive, id).inside = inside
      await expect(replace(target, await pack(archive, parts))).rejects.toMatchObject({
        code: 'VALIDATION', message: expect.stringContaining(message),
      })
    }
    expect((await capture(target)).data).toEqual({ ...data, exportedAt: expect.any(String) })
  })
}))

it('сохраняет обратную ссылку, свод с отметкой, предыдущие расчёты и расчёт частей от формулы', () =>
  withTemporaryDatabase(async (pool) => {
    const ids = await setupFormulas(pool)
    await applyPlan([
      { op: 'setFormula', fieldId: ids.used, formula: { op: 'field', via: ids.owner, fieldId: ids.sum } },
      { op: 'setFormula', fieldId: ids.free, formula: { op: 'firstOf', items: [
        { op: 'subtract', left: { op: 'field', fieldId: ids.cap }, right: { op: 'field', fieldId: ids.used } },
        { op: 'previous' },
      ] } },
    ], { ...context(pool), now: formulaNow })
    const before = await formulaRows(pool, ids)
    const { data, bytes } = await capture(pool)
    await replace(pool, bytes)
    expect(await formulaRows(pool, ids)).toEqual(before)
    expect((await capture(pool)).data).toEqual({ ...data, exportedAt: expect.any(String) })
  }))

async function seed(pool: Pool) {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Пробный цех', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Станции', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Код', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$t', fieldId: '$name' },
    { op: 'addField', collectionId: '$t', name: 'Места', type: 'integer', ref: 'count' },
    { op: 'addField', collectionId: '$t', name: 'Авто', type: 'boolean', ref: 'auto' },
    { op: 'addField', collectionId: '$t', name: 'Вид', type: 'choice', ref: 'kind' },
    { op: 'addOption', fieldId: '$kind', name: 'Пробный', ref: 'kindA' },
    { op: 'addField', collectionId: '$t', name: 'Другая станция', type: 'link', targetCollectionId: '$t', ref: 'neighbor' },
    { op: 'createRecord', collectionId: '$t', values: { $name: 'Ряд 4', $count: 18, $auto: false, $kind: '$kindA' }, ref: 'station' },
    { op: 'createRecord', collectionId: '$t', values: { $name: 'Ряд 8', $neighbor: '$station' }, ref: 'adjacent' },
    { op: 'updateRecord', collectionId: '$t', recordId: '$station', expectedVersion: 1, values: { $neighbor: '$adjacent' } },
    { op: 'createCollection', sectionId: '$s', name: 'Нормы', ref: 'norm' },
    { op: 'addField', collectionId: '$norm', name: 'До', type: 'date', ref: 'due' },
    { op: 'addField', collectionId: '$norm', name: 'Нужно', type: 'decimal', unit: 'ч', ref: 'planned' },
    { op: 'createRecord', collectionId: '$norm', values: { $due: '2033-06-30', $planned: '7.5' }, ref: 'dueRow' },
    { op: 'createCollection', sectionId: '$s', name: 'Замеры', ref: 'events' },
    { op: 'addField', collectionId: '$events', name: 'Время', type: 'datetime', ref: 'instant' },
    { op: 'addField', collectionId: '$events', name: 'Часы', type: 'decimal', unit: 'ч', ref: 'duration' },
    { op: 'addField', collectionId: '$events', name: 'Тариф', type: 'money', ref: 'rate' },
    { op: 'addField', collectionId: '$events', name: 'Станция', type: 'link', targetCollectionId: '$t', ref: 'link' },
    { op: 'addField', collectionId: '$events', name: 'План', type: 'link', targetCollectionId: '$norm', ref: 'target' },
    { op: 'setEvent', collectionId: '$events', event: { dateFieldId: '$instant', valueFieldId: '$duration', labelFieldId: '$link' } },
    { op: 'setEvent', collectionId: '$norm', event: {
      dateFieldId: '$due', valueFieldId: '$planned', obligation: { linkFieldId: '$target', direction: 'positive' },
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'sample', values: {
      $instant: '2021-11-02T03:04:59.213459+04:00', $duration: '2.125', $rate: { amount: '-98765432106789012.3210', currency: 'CAD' },
      $link: '$station', $target: '$dueRow',
    } },
    { op: 'addComputedField', collectionId: '$t', name: 'Время', computed: {
      sourceCollectionId: '$events', linkFieldId: '$link', aggregate: 'sum', fieldId: '$duration',
    }, ref: 'sum' },
    { op: 'setFormula', collectionId: '$t', name: 'Двойное время', ref: 'formula', formula: {
      op: 'multiply', left: { op: 'field', fieldId: '$sum' }, right: { op: 'value', value: '2' },
    } },
    { op: 'createRelation', sourceCollectionId: '$t', targetCollectionId: '$events', name: 'Зависимость', ref: 'relation' },
    { op: 'linkRecords', relationId: '$relation', sourceId: '$station', targetId: '$sample' },
    { op: 'createCollection', name: 'Скрытое', sectionId: '$s', ref: 'old' },
    { op: 'addField', collectionId: '$old', name: 'Код', type: 'text', ref: 'hidden' },
    { op: 'createRecord', collectionId: '$old', values: { $hidden: 'Сохраняется' }, ref: 'hiddenRow' },
    { op: 'archiveField', fieldId: '$hidden' },
    { op: 'archiveCollection', collectionId: '$old' },
    { op: 'createGoal', name: 'Проверки', period: 'week', direction: 'atLeast', target: '4', ref: 'goal',
      query: { collectionId: '$events', aggregate: 'count' } },
  ], { ...context(pool), now: new Date('2032-05-04') })
  await applyPlan([{ op: 'setGoalTarget', goalId: r.goal, expectedVersion: 1, target: '8' }], { ...context(pool), now: when })
  const { refs: { widget } } = await changeWidgets([{
    op: 'create', sectionId: r.s, title: 'Время', template: 'number',
    bindings: { value: { kind: 'record', collectionId: r.t, recordId: r.station, fieldId: r.formula } },
  }], context(pool))
  await changeWidgets([
    { op: 'saveTemplate', widgetId: widget, expectedVersion: 1, name: 'Результат', sectionId: r.s },
    { op: 'pin', widgetId: widget, expectedVersion: 1, pinned: true, sectionId: r.s },
    { op: 'create', sectionId: r.s, title: 'Дни', root: { id: 'value', kind: 'value', slot: 'amount', view: 'bar', comparison: true },
      bindings: { amount: { kind: 'query', query: { collectionId: r.events, aggregates: [{ op: 'count', key: 'n' }],
        filters: [{ field: { fieldId: r.instant }, op: 'inDateRange', value: { kind: 'thisMonth' } }] } } } },
  ], context(pool))
  await changeNote({ title: 'Подписи', sectionId: r.s, text: 'Не сокращать', enabled: true }, context(pool))
  const file = await saveFile(pool, localFiles(), randomUUID(), 'Схема.png', Readable.from([png()]), signal())
  const document = await saveFile(pool, localFiles(), randomUUID(), 'Инструкция.txt', Readable.from([instructions]), signal())
  const fileIds = [file.id, document.id].sort().reverse()
  await applyPlan([{
    op: 'updateRecord', collectionId: r.t, recordId: r.station, expectedVersion: 2, values: {}, fileIds,
  }], context(pool))
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Материалы', folder: true, labelSectionId: r.s, ref: 'folder' },
    { op: 'create', area: 'notes', title: 'Схема', parentId: '$folder', body: '## Образец\r\n\r\n![[Схема.png]]', ref: 'page' },
    { op: 'create', area: 'planner', title: 'Показ', body: 'См. [[Схема|чертёж]]', done: false,
      startAt: '2033-06-11T08:25:00Z', reminder: '15m', ref: 'task' },
  ], { ...context(pool), now: new Date('2033-06-11T07:00Z') })
  await changeEntries([{ op: 'update', id: refs.task, reminder: '30m' }],
    { ...context(pool), now: new Date('2033-06-11T07:40Z') })
  const due = await readReminders(clock(pool))
  expect(due.items).toHaveLength(1)
  await respondToReminders({ action: '1h', clientIds: [due.items[0]!.clientId] }, clock(pool))

  const chat = createChat({ ...settings(pool), provider: { start: () => ({ async step({ results }) {
    if (results.length) return { calls: [], reply: { kind: 'saved', text: 'Готово.' } }
    return { calls: [{ id: 'apply', name: 'applyPlan', arguments: JSON.stringify({ commands: [{
      op: 'createRecord', collectionId: r.t, values: { [r.name!]: 'Третий ряд' },
    }] }) }] }
  } }) } })
  try {
    const message = await chat.send({ text: 'Перенеси строку с изображения', sectionId: r.s, clientId: randomUUID(), fileIds: [file.id] })
    await chat.idle()
    const { items } = await chat.list({ chatId: message.chatId })
    const plan = items.at(-1)?.photoPlan
    expect(plan?.status).toBe('pending')
    return { r, file, document, fileIds, chatId: message.chatId, planId: plan!.id }
  }
  finally { await chat.close() }
}

it('экспорт → чистая база → экспорт сохраняет снимок, расчёты и вложения записей и чата', async () => {
  const source = await withTemporaryDatabase(async (pool) => {
    const seedData = await seed(pool)
    const snapshot = await capture(pool)
    const overview = await readOverview({ ...clock(pool), sectionId: seedData.r.s })
    const list = await upcoming({ sectionId: seedData.r.s }, clock(pool))
    expect(snapshot.data.widgets).toContainEqual(expect.objectContaining({
      title: 'Дни', root: { id: 'value', kind: 'value', slot: 'amount', view: 'bar', comparison: true },
    }))
    expect(snapshot.data.goalTargets).toHaveLength(2)
    expect(snapshot.data.entryLinks[0].targetId).toBeTruthy()
    expect(snapshot.data.reminders[0].snoozedUntil).toBeTruthy()
    const record = snapshot.data.records.find((row: { id: string }) => row.id === seedData.r.station)
    expect(record.fileIds).toEqual(seedData.fileIds)
    expect(record.values).not.toHaveProperty('fileIds')
    expect(snapshot.data.records.find((row: { id: string }) => row.id === seedData.r.adjacent)).not.toHaveProperty('fileIds')
    expect(snapshot.data.computed.find((row: { id: string }) => row.id === seedData.r.station).values)
      .toEqual({ [seedData.r.formula!]: '4.25', [seedData.r.sum!]: '2.125' })
    return { ...seedData, ...snapshot, overview, list }
  })
  const fresh = join(root(), 'destination')
  await mkdir(fresh)
  vi.stubEnv('NOTEAI_FILES_DIR', fresh)
  await withTemporaryDatabase(async (pool) => {
    const { r, data, parts, file, document, chatId, planId } = source
    for (const name of parts.keys()) if (/\.(md|csv)$/.test(name)) parts.set(name, Buffer.from('Правка вне приложения'))
    await replace(pool, await pack(data, parts))
    const result = await capture(pool)
    expect(result.data).toEqual({ ...data, exportedAt: expect.any(String) })
    expect(result.parts.get('Файлы/Схема.png')).toEqual(png())
    expect(await localFiles().readBytes(file.id, file.size)).toEqual(png())
    expect(result.parts.get('Файлы/Инструкция.txt')).toEqual(instructions)
    expect(await localFiles().readBytes(document.id, document.size)).toEqual(instructions)
    expect(await readOverview({ ...clock(pool), sectionId: r.s })).toEqual(source.overview)
    expect(await upcoming({ sectionId: r.s }, clock(pool))).toEqual(source.list)
    expect(await readReminders(clock(pool))).toMatchObject({ items: [], nextAt: new Date(source.data.reminders[0].snoozedUntil).toISOString() })
    const values = () => runQuery({ collectionId: r.t, filters: [{ field: { fieldId: r.name }, op: 'eq', value: 'Ряд 4' }],
      select: [{ key: 'doubled', field: { fieldId: r.formula } }] }, clock(pool))
    const inserted = await applyPlan([{
      op: 'createRecord', ref: 'record', collectionId: r.events, values: {
        [r.duration!]: '1.50', [r.instant!]: '2021-11-02T03:59:00Z', [r.link!]: r.station,
      },
    }], context(pool))
    expect((await values()).rows[0]?.doubled).toBe('7.25')
    const edited = await applyPlan([{
      op: 'updateRecord', collectionId: r.events, recordId: inserted.refs.record, expectedVersion: 1, values: { [r.duration!]: '2.5' },
    }], context(pool))
    expect((await values()).rows[0]?.doubled).toBe('9.25')
    await undoGroup(edited.groupId, context(pool))
    expect((await values()).rows[0]?.doubled).toBe('7.25')
    const chat = createChat({ ...settings(pool), provider: { start: () => ({
      async step() { return { calls: [], reply: { kind: 'answer', text: 'Можно продолжать.' } } },
    }) } })
    try {
      // Карточка не исполнилась при загрузке, но согласие по-прежнему работает.
      expect(await chat.decidePhoto({ id: planId, decision: 'accept' })).toMatchObject({ status: 'accepted' })
      await applyPlan([{ op: 'createCollection', sectionId: r.s, name: 'Новый журнал' }], context(pool))
      await chat.send({ chatId, text: 'Продолжим?', clientId: randomUUID() })
      await chat.idle()
      const { items } = await chat.list({ chatId })
      expect(items[0]!.photos).toEqual([file])
      expect(items.at(-1)).toMatchObject({ status: 'done', text: 'Можно продолжать.' })
      expect(items.at(-1)!.position).toBeGreaterThan(data.messages.at(-1).position)
    }
    finally { await chat.close() }
  })
}, 30000)
