import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { beforeAll, expect, it } from 'vitest'
import type { ChatScope } from '../shared/chat'
import type { EntryFilter } from '../shared/planner'
import { db } from '../server/db'
import { changeGroups, chats, journal, messages } from '../server/db/schema'
import { applyPlan, changeEntries, describeCatalog, findEntries, readEntry, undoMessage } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const database = db(pool)
const context = (scope?: ChatScope) => ({
  pool, scope, clientId: randomUUID(), source: 'Тест областей записей',
  timeZone: 'Europe/Moscow', now: new Date('2032-04-01T10:00:00Z'),
})
const invalid = { code: 'VALIDATION' }
const denied = { code: 'SCOPE_VIOLATION' }
const areas = ['notes', 'planner'] as const
let scopes: Record<'home' | 'custom' | typeof areas[number], ChatScope>
let foreignSectionId: string

async function createChat(sectionId: string | null): Promise<ChatScope> {
  const [row] = await database.insert(chats).values({ sectionId, title: 'Пробный чат' }).returning({ chatId: chats.id })
  return { sectionId, chatId: row!.chatId }
}

async function findIds(filter: EntryFilter, scope: ChatScope) {
  return (await findEntries(filter, context(scope))).items.map(entry => entry.id)
}

beforeAll(async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Макеты', ref: 'custom' },
    { op: 'createSection', name: 'Гравюры', ref: 'foreign' },
  ], context())
  const catalog = await describeCatalog({ pool })
  scopes = {
    home: await createChat(null), custom: await createChat(refs.custom!),
    notes: await createChat(catalog.notes!.id), planner: await createChat(catalog.planner!.id),
  }
  foreignSectionId = refs.foreign!
})

it('показывает Заметки как встроенный раздел с защищённой структурой', async () => {
  const catalog = await describeCatalog({ pool, scope: scopes.home })
  const sectionId = scopes.notes.sectionId!
  expect(catalog.notes).toMatchObject({ id: sectionId, builtin: 'notes', name: 'Заметки' })
  expect(catalog.sections.map(section => section.id)).not.toContain(sectionId)
  const scoped = await describeCatalog({ pool, scope: scopes.notes })
  expect(scoped).toMatchObject({ notes: catalog.notes, sections: [], collections: [] })
  expect(scoped).not.toHaveProperty('planner')

  for (const command of [
    { op: 'renameSection', sectionId, name: 'Эскизы' },
    { op: 'archiveSection', sectionId },
    { op: 'createCollection', sectionId, name: 'Краски' },
  ]) {
    await expect(applyPlan([command], context(scopes.home))).rejects.toMatchObject(invalid)
  }
  expect(await describeCatalog({ pool, scope: scopes.home })).toEqual(catalog)
})

it('наследует область родителя в пятиуровневом дереве и использует ежедневник по умолчанию', async () => {
  const { refs } = await changeEntries([
    { op: 'create', ref: 'default', title: 'Общий черновик' },
    { op: 'create', ref: 'root', area: 'notes', folder: true, title: 'Зарисовки' },
    { op: 'create', ref: 'album', folder: true, parentId: '$root', title: 'Альбом' },
    { op: 'create', ref: 'spread', folder: true, parentId: '$album', title: 'Разворот' },
    { op: 'create', ref: 'page', folder: true, parentId: '$spread', title: 'Страница' },
    { op: 'create', ref: 'palette', folder: true, parentId: '$page', title: 'Палитра' },
    { op: 'create', ref: 'sample', parentId: '$palette', title: 'Краплак', body: '## Образец' },
  ], context(scopes.home))
  expect((await readEntry(refs.default!, context(scopes.planner))).entry.area).toBe('planner')
  const detail = await readEntry(refs.sample!, context(scopes.notes))
  expect(detail.entry).toMatchObject({ area: 'notes', parentId: refs.palette, body: '## Образец', folder: false })
  expect(detail.path.map(item => item.id)).toEqual([refs.root, refs.album, refs.spread, refs.page, refs.palette])
  expect(await findIds({ area: 'notes', query: 'краплак' }, scopes.home)).toEqual([refs.sample])
  await expect(changeEntries([{ op: 'create', parentId: refs.palette, folder: true, title: 'Шестой уровень' }], context(scopes.notes)))
    .rejects.toMatchObject({ code: 'DEPENDENCY' })
  await expect(changeEntries([{ op: 'create', parentId: refs.sample, title: 'Вложенная запись' }], context(scopes.notes)))
    .rejects.toMatchObject(invalid)
})

it('записывает перенос всей ветки между областями одной группой и восстанавливает её отменой', async () => {
  const { refs } = await changeEntries([
    { op: 'create', ref: 'target', area: 'notes', folder: true, title: 'Камни' },
    { op: 'create', ref: 'root', area: 'planner', title: 'Отпечаток' },
    { op: 'create', ref: 'child', parentId: '$root', title: 'Слепок' },
    { op: 'create', ref: 'leaf', parentId: '$child', title: 'Аммонит', body: 'Спираль из гипса' },
  ], context(scopes.home))
  const [message] = await database.insert(messages).values({
    chatId: scopes.home.chatId, role: 'user', text: 'Перенеси ветку', status: 'done', clientId: randomUUID(),
  }).returning()
  const moved = await changeEntries([{ op: 'move', id: refs.root, parentId: refs.target, area: 'notes' }],
    { ...context(scopes.home), messageId: message!.id })
  const changes = await database.select().from(journal).where(eq(journal.groupId, moved.groupId))
  expect(changes).toHaveLength(5)
  expect(changes.filter(c => !c.before)).toMatchObject([
    { after: { folder: true, setupStep: true } }, { after: { folder: true, setupStep: true } },
  ])
  expect(moved.entries).toEqual([{ id: refs.root, version: 2 }])
  expect(changes).toEqual(expect.arrayContaining([refs.root, refs.child, refs.leaf].map(id => expect.objectContaining({
    kind: 'entry', before: expect.objectContaining({ id, area: 'planner' }), after: expect.objectContaining({ id, area: 'notes' }),
  }))))
  const detail = await readEntry(refs.leaf!, context(scopes.notes))
  expect(detail.path.map(item => item.title)).toEqual(['Камни', 'Отпечаток', 'Слепок'])
  const [target, first, second] = detail.path
  expect(target!.id).toBe(refs.target)
  expect((await readEntry(refs.root!, context(scopes.notes))).entry.parentId).toBe(first!.id)
  expect((await readEntry(refs.child!, context(scopes.notes))).entry.parentId).toBe(second!.id)
  expect(detail.entry).toMatchObject({ area: 'notes', parentId: second!.id, body: 'Спираль из гипса' })
  expect(await findIds({ area: 'planner', query: 'аммонит' }, scopes.home)).toEqual([])

  for (const area of areas) await expect(undoMessage(message!.id, context(scopes[area]))).rejects.toMatchObject(denied)
  await undoMessage(message!.id, context(scopes.home))
  const restored = await readEntry(refs.leaf!, context(scopes.planner))
  expect(restored.entry).toMatchObject({ area: 'planner', parentId: refs.child, body: 'Спираль из гипса' })
  expect(restored.path.map(item => item.id)).toEqual([refs.root, refs.child])
  expect((await readEntry(refs.root!, context(scopes.planner))).entry.parentId).toBeNull()
  expect(await findIds({ area: 'notes', parentId: refs.target }, scopes.home)).toEqual([])
})

it('откатывает план при попытке создать подзапись в другой области', async () => {
  const request = context(scopes.home)
  await expect(changeEntries([
    { op: 'create', ref: 'root', area: 'notes', title: 'Флюорит' },
    { op: 'create', parentId: '$root', area: 'planner', title: 'Флюорит крупным планом' },
  ], request)).rejects.toMatchObject(invalid)
  for (const area of areas) expect(await findIds({ area, query: 'флюорит' }, scopes.home)).toEqual([])
  expect(await database.select().from(changeGroups).where(eq(changeGroups.clientId, `entries:scope:${scopes.home.chatId}:${request.clientId}`))).toEqual([])
})

const noteFields = [
  { field: 'состояние открытого дела', fields: { done: false } },
  { field: 'состояние закрытого дела', fields: { done: true } },
  { field: 'дата', fields: { startDate: '2032-05-01', endDate: '2032-05-02' } },
  { field: 'время', fields: { startAt: '2032-05-01T09:00', endAt: '2032-05-01T10:00' } },
  { field: 'галочки списка', fields: { checkedLines: [0] } },
  { field: 'пустой список галочек', fields: { checkedLines: [] } },
]

it('заметка не принимает поля ежедневника при создании и изменении', async () => {
  const { refs } = await changeEntries([{ op: 'create', ref: 'note', body: 'Песок\nГлина', quick: false }], context(scopes.notes))
  for (const { field, fields } of noteFields) {
    await expect(changeEntries([{ op: 'create', body: 'Кисть\nКарандаш', ...fields }], context(scopes.notes)), field)
      .rejects.toMatchObject(invalid)
    await expect(changeEntries([{ op: 'update', id: refs.note, ...fields }], context(scopes.notes)), field)
      .rejects.toMatchObject(invalid)
  }
  await expect(changeEntries([{ op: 'mark', id: refs.note, done: false }], context(scopes.notes))).rejects.toMatchObject(invalid)
  await expect(changeEntries([{ op: 'create', title: 'Конспект', quick: true }], context(scopes.notes))).rejects.toMatchObject(invalid)
  expect((await readEntry(refs.note!, context(scopes.notes))).entry).toMatchObject({
    area: 'notes', done: null, startDate: null, endDate: null, startAt: null, endAt: null, expiresAt: null, checkedLines: null, version: 1,
  })
})

it.each(noteFields)('откатывает перенос ветки, если у потомка есть $field', async ({ fields }) => {
  const { refs } = await changeEntries([
    { op: 'create', ref: 'root', title: 'Мастерская' },
    { op: 'create', ref: 'child', parentId: '$root', body: 'Холст\nПодрамник', ...fields },
  ], context(scopes.planner))
  const before = await readEntry(refs.root!, context(scopes.planner))
  const request = context(scopes.home)
  await expect(changeEntries([
    { op: 'update', id: refs.root, title: 'Обновлённая мастерская' },
    { op: 'move', id: refs.root, parentId: null, area: 'notes' },
  ], request)).rejects.toMatchObject(invalid)
  expect(await readEntry(refs.root!, context(scopes.planner))).toEqual(before)
  expect(await database.select().from(changeGroups).where(eq(changeGroups.clientId, `entries:scope:${scopes.home.chatId}:${request.clientId}`))).toEqual([])
})

it('отклоняет перенос без явной смены области и перенос быстрой записи в Заметки', async () => {
  const { refs } = await changeEntries([
    { op: 'create', ref: 'target', area: 'notes', title: 'Техника печати' },
    { op: 'create', ref: 'regular', title: 'Офорт' },
    { op: 'create', ref: 'quick', quick: true, title: 'Линогравюра' },
  ], context(scopes.home))
  for (const command of [
    { op: 'move', id: refs.regular, parentId: refs.target },
    { op: 'move', id: refs.quick, parentId: refs.target, area: 'notes' },
  ]) {
    await expect(changeEntries([command], context(scopes.home))).rejects.toMatchObject(invalid)
  }
  expect((await readEntry(refs.target!, context(scopes.notes))).children).toEqual([])
  expect((await readEntry(refs.quick!, context(scopes.planner))).entry).toMatchObject({
    area: 'planner', parentId: null, expiresAt: expect.any(String),
  })
})

it.each(areas)('чат %s читает и меняет только свою область', async (area) => {
  const scope = scopes[area]
  const foreignArea = area === 'notes' ? 'planner' : 'notes'
  const query = `Беседка ${area}`
  const { refs } = await changeEntries([
    { op: 'create', ref: 'root', folder: area === 'notes', title: query },
    { op: 'create', ref: 'first', parentId: '$root', title: 'Чертёж' },
  ], context(scope))
  const { refs: other } = await changeEntries([{ op: 'create', ref: 'root', title: query }], context(scopes[foreignArea]))
  expect((await readEntry(refs.root!, context(scope))).entry.area).toBe(area)
  expect(await findIds({ query }, scope)).toEqual([refs.root])
  expect(await findIds({ query, area }, scope)).toEqual([refs.root])
  await expect(findEntries({ query, area: foreignArea }, context(scope))).rejects.toMatchObject(denied)
  await expect(findEntries({ parentId: other.root }, context(scope))).rejects.toMatchObject(denied)
  await expect(readEntry(other.root!, context(scope))).rejects.toMatchObject(denied)

  for (const command of [
    { op: 'create', title: 'План', area: foreignArea },
    { op: 'create', title: 'План', parentId: other.root },
    { op: 'update', id: other.root, title: 'План' },
    { op: 'delete', id: other.root },
    { op: 'move', id: other.root, parentId: refs.root },
    { op: 'move', id: refs.root, parentId: other.root },
    { op: 'move', id: refs.root, parentId: null, area: foreignArea },
    { op: 'move', id: refs.root, parentId: null, beforeId: other.root },
  ]) {
    await expect(changeEntries([command], context(scope)), command.op).rejects.toMatchObject(denied)
  }

  const { refs: added } = await changeEntries([{ op: 'create', ref: 'child', parentId: refs.root, title: 'Размеры' }], context(scope))
  await changeEntries([
    { op: 'update', id: added.child, title: 'Точные размеры' },
    { op: 'move', id: added.child, parentId: refs.root, beforeId: area === 'planner' ? refs.first : undefined },
  ], context(scope))
  expect((await readEntry(refs.root!, context(scope))).children).toMatchObject([
    { id: added.child, title: 'Точные размеры' }, { id: refs.first, title: 'Чертёж' },
  ])
  await changeEntries([{ op: 'delete', id: added.child }], context(scope))
  expect(await findIds({ parentId: refs.root }, scope)).toEqual([refs.first])
  expect((await readEntry(other.root!, context(scopes[foreignArea]))).entry).toMatchObject({ title: query, parentId: null })
})

it.each(areas)('чат пользовательского раздела в области %s работает только со своей меткой', async (area) => {
  const query = 'Складной трафарет'
  const { refs } = await changeEntries([
    { op: 'create', ref: 'local', area, title: query },
  ], context(scopes.custom))
  const { refs: other } = await changeEntries([
    { op: 'create', ref: 'foreign', area, title: query, labelSectionId: foreignSectionId },
    { op: 'create', ref: 'unlabelled', area, title: query },
  ], context(scopes.home))
  expect(await findIds({ area, query }, scopes.custom)).toEqual([refs.local])
  await changeEntries([{ op: 'update', id: refs.local, append: 'Контур' }], context(scopes.custom))
  expect((await readEntry(refs.local!, context(scopes.custom))).entry).toMatchObject({
    area, body: 'Контур', labelSectionId: scopes.custom.sectionId,
  })
  for (const id of [other.foreign!, other.unlabelled!]) {
    await expect(readEntry(id, context(scopes.custom))).rejects.toMatchObject(denied)
    await expect(changeEntries([{ op: 'move', id: refs.local, parentId: id }], context(scopes.custom))).rejects.toMatchObject(denied)
  }
})
