import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { commandSchema, type InsideField } from '../shared/commands'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan, describeCatalog, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Настройка строк' })
const configure = (fieldId: string, inside: InsideField | null, expectedVersion?: number) =>
  ({ op: 'setInside', fieldId, inside, expectedVersion })
const archive = (fieldId: string) => ({ op: 'archiveField', fieldId })
const field = async (id: string) => (await describeCatalog({ pool })).fields.find(row => row.id === id)

async function section(name: string) {
  const { refs } = await applyPlan([{ op: 'createSection', name, ref: 'section' }], context())
  return refs.section!
}

async function chat(sectionId: string | null) {
  const [row] = await db(pool).insert(chats).values({ sectionId, title: 'Пробный чат' }).returning()
  return { chatId: row!.id, sectionId }
}

function structure(sectionId: string) {
  return [
    { op: 'createCollection', sectionId, name: 'Папки', ref: 'parent' },
    { op: 'createCollection', sectionId, name: 'Листы', ref: 'child' },
    { op: 'addField', collectionId: '$child', type: 'link', targetCollectionId: '$parent', name: 'Папка', ref: 'link' },
    { op: 'addField', collectionId: '$child', type: 'link', targetCollectionId: '$parent', name: 'Соседняя папка', ref: 'second' },
    { op: 'addField', collectionId: '$child', type: 'choice', name: 'Разметка', ref: 'group' },
    { op: 'addField', collectionId: '$child', type: 'integer', name: 'Номер', ref: 'order' },
    { op: 'addField', collectionId: '$parent', type: 'integer', name: 'Код', ref: 'otherOrder' },
  ]
}

async function fixture(name: string) {
  const sectionId = await section(name)
  const { refs } = await applyPlan(structure(sectionId), context())
  return { sectionId, ...refs as Record<'parent' | 'child' | 'link' | 'second' | 'group' | 'order' | 'otherOrder', string> }
}

it('требует версию для существующего столбца и принимает только ожидаемую настройку', () => {
  const id = randomUUID()
  expect(commandSchema.safeParse(configure(id, {})).success).toBe(false)
  expect(commandSchema.safeParse(configure(id, { orderFieldId: 'посторонний текст' }, 1)).success).toBe(false)
  expect(commandSchema.safeParse({ ...configure(id, {}, 1), inside: { order: id } }).success).toBe(false)
  expect(commandSchema.safeParse(configure(id, null, 1)).success).toBe(true)
  expect(commandSchema.safeParse(configure('$link', { groupFieldId: '$group', orderFieldId: '$order' })).success).toBe(true)
})

it('настраивает новый столбец из чата раздела и разрешает локальные ссылки внутри настройки', async () => {
  const sectionId = await section('Карточки')
  const scope = await chat(sectionId)
  const { refs } = await applyPlan([
    ...structure(sectionId), configure('$link', { groupFieldId: '$group', orderFieldId: '$order' }),
  ], { ...context(), scope })
  expect(await field(refs.link!)).toMatchObject({ version: 2, inside: { groupFieldId: refs.group, orderFieldId: refs.order } })
  expect(await field(refs.second!)).toMatchObject({ version: 1, inside: null })
})

it('проверяет версию, не меняет каталог на повторе и восстанавливает прежнее назначение при отмене', async () => {
  const { sectionId, link, group, order } = await fixture('Тетради')
  const scope = await chat(sectionId)
  const onCommit = vi.fn()
  const first = { ...context(), scope, onCommit }
  const commands = [configure(link, { groupFieldId: group }, 1)]
  const receipt = await applyPlan(commands, first)
  expect(await applyPlan(commands, first)).toEqual(receipt)
  expect(onCommit).toHaveBeenCalledExactlyOnceWith({ targets: ['catalog'] })
  expect(await applyPlan([configure(link, { groupFieldId: group }, 2)], { ...context(), scope })).toMatchObject({
    groupId: '', schemaVersion: receipt.schemaVersion,
  })
  await expect(applyPlan([configure(link, null, 1)], { ...context(), scope })).rejects.toMatchObject({ code: 'CONFLICT' })
  await applyPlan([configure(link, { orderFieldId: order }, 2)], { ...context(), scope })
  const removed = await applyPlan([configure(link, null, 3)], { ...context(), scope })
  expect(await field(link)).toMatchObject({ version: 4, inside: null })
  await undoGroup(removed.groupId, context())
  expect(await field(link)).toMatchObject({ version: 5, inside: { orderFieldId: order } })
})

it('проверяет область ссылки и каждого вложенного столбца при применении и повторе квитанции', async () => {
  const own = await fixture('Материалы')
  const other = await fixture('Образцы')
  const scope = await chat(own.sectionId)
  const foreign = await chat(other.sectionId)
  const home = await chat(null)
  for (const [command, selected] of [
    [configure(other.link, {}, 1), scope],
    [configure(own.link, { groupFieldId: other.group }, 1), scope],
    [configure(own.link, { orderFieldId: other.order }, 1), scope],
    [configure(own.link, {}, 1), home],
  ] as const) {
    await expect(applyPlan([command], { ...context(), scope: selected })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  }

  const request = context()
  const commands = [configure(own.link, {}, 1)]
  await applyPlan(commands, { ...request, clientId: `scope:${foreign.chatId}:${request.clientId}` })
  await expect(applyPlan(commands, { ...request, scope: foreign })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })

  const { refs: { remoteGroup } } = await applyPlan([{
    op: 'addField', collectionId: own.child, name: 'Чужой вид', type: 'link', targetCollectionId: other.parent, ref: 'remoteGroup',
  }], context())
  const withGroup = [configure(own.link, { groupFieldId: remoteGroup }, 2)]
  const groupRequest = context()
  await applyPlan(withGroup, { ...groupRequest, clientId: `scope:${scope.chatId}:${groupRequest.clientId}` })
  await expect(applyPlan(withGroup, { ...groupRequest, scope })).rejects.toMatchObject({
    code: 'SCOPE_VIOLATION', details: { argument: 'groupFieldId' },
  })
})

it('проверяет типы и принадлежность полей, целевую таблицу и единственность настройки', async () => {
  const { child, link, second, group, order, otherOrder } = await fixture('Заготовки')
  const other = await fixture('Цвета')
  const { refs } = await applyPlan([
    { op: 'addField', collectionId: child, name: 'Соседний лист', type: 'link', targetCollectionId: child, ref: 'self' },
    { op: 'addField', collectionId: child, name: 'Другой цвет', type: 'link', targetCollectionId: other.parent, ref: 'foreign' },
  ], context())
  for (const command of [
    configure(order, {}, 1), configure(refs.self!, {}, 1), configure(refs.foreign!, {}, 1),
    configure(link, { groupFieldId: link }, 1), configure(link, { groupFieldId: order }, 1),
    configure(link, { orderFieldId: group }, 1), configure(link, { orderFieldId: otherOrder }, 1),
  ]) {
    await expect(applyPlan([command], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  }
  const enabled = await applyPlan([configure(link, { groupFieldId: second, orderFieldId: order }, 1)], context())
  await expect(applyPlan([configure(second, {}, 1)], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  await undoGroup(enabled.groupId, context())
  expect(await field(link)).toMatchObject({ version: 3, inside: null })
})

it('защищает назначенную группу и порядок при архивировании, вычислении и отмене', async () => {
  const { link, group, order } = await fixture('Разметки')
  await applyPlan([configure(link, { groupFieldId: group, orderFieldId: order }, 1)], context())
  const formula = { op: 'setFormula', fieldId: order, expectedVersion: 1, formula: { op: 'value', value: '1' } }
  for (const command of [archive(group), archive(order), formula]) {
    await expect(applyPlan([command], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  }
  const disabled = await applyPlan([configure(link, null, 2)], context())
  const converted = await applyPlan([formula], context())
  await expect(undoGroup(disabled.groupId, context())).rejects.toMatchObject({ code: 'VALIDATION' })
  await undoGroup(converted.groupId, context())
  const archived = await applyPlan([archive(group)], context())
  await expect(undoGroup(disabled.groupId, context())).rejects.toMatchObject({ code: 'VALIDATION' })
  expect(await field(link)).toMatchObject({ version: 3, inside: null })
  await undoGroup(archived.groupId, context())
  await undoGroup(disabled.groupId, context())
  expect(await field(link)).toMatchObject({ version: 4, inside: { groupFieldId: group, orderFieldId: order } })
})

it('снимает настройку при архивировании свободной ссылки и проверяет её при восстановлении', async () => {
  const { parent, child, link, second } = await fixture('Матрицы')
  await applyPlan([configure(link, {}, 1)], context())
  const archived = await applyPlan([archive(link)], context())
  expect(await field(link)).toBeUndefined()
  await applyPlan([configure(second, {}, 1)], context())
  await expect(undoGroup(archived.groupId, context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  await applyPlan([configure(second, null, 2)], context())
  await undoGroup(archived.groupId, context())
  expect(await field(link)).toMatchObject({ version: 4, inside: {} })
  await applyPlan([
    { op: 'createRecord', collectionId: parent, ref: 'parent', values: {} },
    { op: 'createRecord', collectionId: child, values: { [link]: '$parent' } },
  ], context())
  await expect(applyPlan([archive(link)], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
})
