import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import type { BoardColor } from '../shared/boards'
import type { Command } from '../shared/commands'
import type { TableColumn } from '../shared/table-columns'
import { callTool } from '../server/assistant/tools'
import { prepareTurn } from '../server/assistant/turn-context'
import { db } from '../server/db'
import { chats, collections, fields } from '../server/db/schema'
import { applyPlan, describeCatalog, undoGroup } from '../server/engine'
import { asAgent, type AgentScope } from '../server/engine/agent-access'
import { table } from '../server/engine/names'
import { validateSavedFilter } from '../server/engine/table-filters'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Настройка таблиц' })
const catalog = () => describeCatalog({ pool })
const columns = (collectionId: string, expectedVersion: number, columns: TableColumn[]): Command =>
  ({ op: 'setColumns', collectionId, expectedVersion, columns })
const setColor = (optionId: string, expectedVersion: number, color: BoardColor): Command =>
  ({ op: 'setOptionColor', optionId, expectedVersion, color })

async function fixture(name: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Папки', ref: 'parent' },
    { op: 'createCollection', sectionId: '$section', name: 'Листы', ref: 'child' },
    { op: 'addField', collectionId: '$parent', type: 'integer', name: 'Код', ref: 'code' },
    { op: 'addField', collectionId: '$parent', type: 'text', name: 'Название', ref: 'title' },
    { op: 'addField', collectionId: '$parent', type: 'date', name: 'Дата', ref: 'date' },
    { op: 'addField', collectionId: '$parent', type: 'choice', name: 'Тип', ref: 'choice' },
    { op: 'addField', collectionId: '$child', type: 'link', targetCollectionId: '$parent', name: 'Папка', ref: 'link' },
    { op: 'addField', collectionId: '$child', type: 'choice', name: 'Вид листа', ref: 'childChoice' },
    { op: 'addOption', fieldId: '$choice', name: 'Рабочая', ref: 'option' },
    { op: 'addOption', fieldId: '$childChoice', name: 'Линованный', ref: 'childOption' },
  ], context())
  return refs as Record<'section' | 'parent' | 'child' | 'code' | 'title' | 'date' | 'choice' | 'link' | 'childChoice' | 'option' | 'childOption', string>
}

async function chat(sectionId: string | null) {
  const [row] = await db(pool).insert(chats).values({ sectionId, title: 'Пробный чат' }).returning()
  return { chatId: row!.id, sectionId }
}

const row = async (id: string) => (await catalog()).collections.find(table => table.id === id)!
const getOption = async (id: string) => (await catalog()).options.find(option => option.id === id)!

it('пишет настройки столбцов с версией, квитанцией, событием и отменой', async () => {
  const { parent, title, code, date, choice } = await fixture('Раскладка')
  expect((await row(parent)).columns).toBeNull()
  const before = (await catalog()).fields.filter(field => field.collectionId === parent)
  const onCommit = vi.fn()
  const first = { ...context(), onCommit }
  const layout = [{ fieldId: title, width: 640 }, { fieldId: choice }, { fieldId: code, hidden: true }, { fieldId: date, width: 88 }]
  const plan = [columns(parent, 1, layout)]
  const receipt = await applyPlan(plan, first)
  expect(await applyPlan(plan, first)).toEqual(receipt)
  expect(onCommit).toHaveBeenCalledExactlyOnceWith({ targets: ['catalog'] })
  expect(await row(parent)).toMatchObject({ version: 2, columns: layout, titleFieldId: null })
  expect((await catalog()).fields.filter(field => field.collectionId === parent)).toEqual(before)
  await expect(applyPlan(plan, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(applyPlan([columns(parent, 2, [{ fieldId: title, hidden: true }])], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  const undo = context()
  const undone = await undoGroup(receipt.groupId, undo)
  expect(await undoGroup(receipt.groupId, undo)).toEqual(undone)
  expect(await row(parent)).toMatchObject({ version: 3, columns: null })
})

it('повторяет пустую ручную правку столбцов после добавления нового поля', async () => {
  const { parent, title } = await fixture('Повтор раскладки')
  const selected = [{ fieldId: title, width: 140 }]
  await applyPlan([columns(parent, 1, selected)], context())
  const request = { ...context(), onCommit: vi.fn() }
  const plan = [columns(parent, 2, selected)]
  const empty = await applyPlan(plan, request)
  expect(empty.groupId).toBe('')
  const added = await applyPlan([{
    op: 'addField', collectionId: parent, type: 'text', name: 'Примечание', ref: 'newField',
  }], context())
  expect(added.schemaVersion).toBeGreaterThan(empty.schemaVersion)
  expect(await applyPlan(plan, request)).toEqual(empty)
  expect(request.onCommit).not.toHaveBeenCalled()
  const [stored] = await db(pool).select().from(collections).where(eq(collections.id, parent))
  expect(stored?.version).toBe(2)
  expect(stored?.columns).not.toContainEqual({ fieldId: added.refs.newField })
  expect((await row(parent)).columns).toContainEqual({ fieldId: added.refs.newField })
})

it('при возврате таблицы проверяет поле названия и исключение из итогов в той же транзакции', async () => {
  const { child, childChoice } = await fixture('Возврат таблицы')
  const { refs: { exclude } } = await applyPlan([
    { op: 'addField', collectionId: child, type: 'boolean', name: 'Вне итогов', ref: 'exclude' },
    { op: 'setTitleField', collectionId: child, fieldId: childChoice },
    { op: 'setExclusionField', collectionId: child, fieldId: '$exclude' },
  ], context())
  const receipt = await applyPlan([{ op: 'archiveCollection', collectionId: child, expectedVersion: 3 }], context())
  expect(await row(child)).toBeUndefined()

  // Отказ в проверке столбца должен откатить уже снятый признак архива.
  await db(pool).update(fields).set({ archived: true }).where(eq(fields.id, exclude!))
  await expect(undoGroup(receipt.groupId, context())).rejects.toMatchObject({ code: 'NOT_FOUND', details: { id: exclude } })
  expect(await row(child)).toBeUndefined()
  await db(pool).update(fields).set({ archived: false }).where(eq(fields.id, exclude!))
  await undoGroup(receipt.groupId, context())
  expect(await row(child)).toMatchObject({ titleFieldId: childChoice, excludeFromTotalsFieldId: exclude, version: 5 })
})

it('сохраняет настройки при смене поля названия, архиве столбцов и отключении строк внутри', async () => {
  const { parent, title, code, date, choice, link } = await fixture('Столбцы и части')
  await applyPlan([{ op: 'setInside', fieldId: link, expectedVersion: 1, inside: {} }], context())
  const layout = [{ fieldId: title }, { fieldId: link, width: 180 }, { fieldId: date }, { fieldId: code, hidden: true }, { fieldId: choice }]
  await applyPlan([columns(parent, 1, layout)], context())
  expect((await row(parent)).columns).toEqual(layout)
  const { refs: { mark } } = await applyPlan([{ op: 'addField', collectionId: parent, type: 'boolean', name: 'Проверено', ref: 'mark' }], context())
  const withMark = [...layout, { fieldId: mark }]
  expect((await row(parent)).columns).toEqual(withMark)
  const archived = await applyPlan([{ op: 'archiveField', fieldId: title, expectedVersion: 1 }], context())
  expect((await row(parent)).columns).toEqual(withMark.filter(c => c.fieldId !== title).map(c => c.fieldId === code ? { fieldId: code } : c))
  await undoGroup(archived.groupId, context())
  const detached = await applyPlan([{ op: 'setInside', fieldId: link, expectedVersion: 2, inside: null }], context())
  expect((await row(parent)).columns).toEqual(withMark.filter(c => c.fieldId !== link))
  await expect(applyPlan([columns(parent, 2, [{ fieldId: link }])], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  await undoGroup(detached.groupId, context())
  expect((await row(parent)).columns).toEqual(withMark)
  await applyPlan([{ op: 'setTitleField', collectionId: parent, fieldId: date }], context())
  await expect(applyPlan([columns(parent, 3, [{ fieldId: date, hidden: true }])], context())).rejects.toMatchObject({ code: 'VALIDATION' })
})

it('в начале хода передаёт только ID скрытых столбцов, а по запросу показывает порядок и цвета', async () => {
  const { section, parent, child, date, option } = await fixture('Каталог хода')
  const scope = await chat(section)
  await applyPlan([columns(parent, 1, [{ fieldId: date, hidden: true }]), setColor(option, 1, 'blue')], context())
  let data = ''
  await prepareTurn({
    pool, scope, timeZone: 'UTC', currency: 'RUB', history: [], signal: new AbortController().signal,
    message: { id: randomUUID(), text: 'Что скрыто в таблице?' }, onStep: async () => {},
    provider: { start(input) {
      data = input.data
      return { step: vi.fn() }
    } },
  })
  const { catalog } = JSON.parse(data)
  expect(catalog.collections).toMatchObject([{ id: parent, hiddenFieldIds: [date] }, { id: child }])
  expect(catalog.collections[1]).not.toHaveProperty('hiddenFieldIds')
  for (const table of catalog.collections) expect(table).not.toHaveProperty('columns')
  for (const item of catalog.options) expect(item).not.toHaveProperty('color')

  const { result } = await callTool({ id: randomUUID(), name: 'describeCatalog', arguments: '{}' }, { ...context(), scope, now: new Date() })
  expect(result).toMatchObject({
    collections: [{ id: parent, columns: expect.arrayContaining([{ fieldId: date, hidden: true }]) }, { id: child }],
    options: expect.arrayContaining([expect.objectContaining({ id: option, color: 'blue' })]),
  })
})

it('чат меняет часть раскладки без потери ширин, скрытых столбцов и порядка остальных', async () => {
  const { section, parent, title, code, date, choice } = await fixture('Столбцы из чата')
  const scope = await chat(section)
  await applyPlan([columns(parent, 1, [
    { fieldId: title }, { fieldId: code, width: 220 }, { fieldId: date, hidden: true }, { fieldId: choice, width: 420 },
  ])], context())
  const request = { ...context(), scope }
  const plan = [columns(parent, 2, [{ fieldId: choice }, { fieldId: code, hidden: true }])]
  const receipt = await applyPlan(plan, request)
  expect(await applyPlan(plan, request)).toEqual(receipt)
  expect((await row(parent)).columns).toEqual([
    { fieldId: title }, { fieldId: choice, width: 420 }, { fieldId: date, hidden: true }, { fieldId: code, hidden: true, width: 220 },
  ])
  const scoped = await describeCatalog({ pool, scope })
  expect(scoped.collections.find(table => table.id === parent)?.columns).toEqual([
    { fieldId: title }, { fieldId: choice }, { fieldId: date, hidden: true }, { fieldId: code, hidden: true },
  ])
  expect(scoped.tableFilters).toBeUndefined()
  const one = await applyPlan([columns(parent, 3, [{ fieldId: date, hidden: false }])], { ...context(), scope })
  expect((await row(parent)).columns?.map(c => c.fieldId)).toEqual([title, choice, date, code])
  expect((await row(parent)).columns?.find(c => c.fieldId === date)).toEqual({ fieldId: date })
  await undoGroup(one.groupId, context())
  expect((await row(parent)).columns?.find(c => c.fieldId === date)).toEqual({ fieldId: date, hidden: true })
})

it('проверяет целевую таблицу, вложенные ID, размеры, повторы и права на ручные настройки', async () => {
  const own = await fixture('Своё хранилище')
  const foreign = await fixture('Другое хранилище')
  const scope = await chat(own.section)
  const home = await chat(null)
  for (const command of [
    columns(foreign.parent, 1, [{ fieldId: foreign.code }]), columns(own.parent, 1, [{ fieldId: foreign.code }]),
    columns(own.parent, 1, [{ fieldId: own.code, width: 180 }]), setColor(foreign.option, 1, 'blue'),
  ]) {
    await expect(applyPlan([command], { ...context(), scope })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  }
  await expect(applyPlan([columns(own.parent, 1, [{ fieldId: own.code }])], { ...context(), scope: home })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  for (const column of [{ fieldId: own.code, width: 87 }, { fieldId: own.code, width: 641 }, { fieldId: own.code, width: 115.5 }, { fieldId: own.link }]) {
    await expect(applyPlan([columns(own.parent, 1, [column])], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  }
  await expect(applyPlan([columns(own.parent, 1, [{ fieldId: own.code }, { fieldId: own.code }])], context())).rejects.toMatchObject({ code: 'VALIDATION' })

  const spoof = context()
  await applyPlan([columns(own.parent, 1, [{ fieldId: own.code, width: 148 }])], { ...spoof, clientId: `scope:${scope.chatId}:${spoof.clientId}` })
  await expect(applyPlan([columns(own.parent, 1, [{ fieldId: own.code }])], { ...spoof, scope })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
})

it('выбирает свободный цвет и проверяет версию, квитанцию и отмену смены цвета', async () => {
  const { choice, option } = await fixture('Палитра вариантов')
  const { refs: { second, third } } = await applyPlan([
    { op: 'addOption', fieldId: choice, name: 'Прозрачная', color: 'green', ref: 'second' },
    { op: 'addOption', fieldId: choice, name: 'Запасная', ref: 'third' },
  ], context())
  expect((await getOption(option)).color).toBe('orange')
  expect((await getOption(second!)).color).toBe('green')
  expect((await getOption(third!)).color).toBe('blue')
  const first = { ...context(), onCommit: vi.fn() }
  const plan = [setColor(option, 1, 'red'), { op: 'renameOption', optionId: option, name: 'Основная', expectedVersion: 2 }]
  const receipt = await applyPlan(plan, first)
  expect(await applyPlan(plan, first)).toEqual(receipt)
  expect(await getOption(option)).toMatchObject({ name: 'Основная', color: 'red', version: 3 })
  expect(first.onCommit).toHaveBeenCalledExactlyOnceWith({ targets: ['catalog'] })
  await expect(applyPlan([setColor(option, 2, 'gray')], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await undoGroup(receipt.groupId, context())
  expect(await getOption(option)).toMatchObject({ name: 'Рабочая', color: 'orange', version: 5 })
})

it('агент меняет раскладку и цвет, но ручные ширины и отборы ему недоступны', async () => {
  const { parent, code, option } = await fixture('Настройки через агента')
  const scope: AgentScope = { kind: 'agent', sectionId: null, key: { id: randomUUID(), name: 'Тестовый ключ', access: 'write' } }
  const run = <T>(fn: () => Promise<T>) => asAgent({ pool, scope, write: true, signal: new AbortController().signal }, fn)
  const ctx = { ...context(), scope }
  const plan = [columns(parent, 1, [{ fieldId: code, hidden: true }]), setColor(option, 1, 'blue')]
  const receipt = await run(() => applyPlan(plan, ctx))
  expect(await run(() => applyPlan(plan, ctx))).toEqual(receipt)
  expect((await row(parent)).columns?.find(column => column.fieldId === code)).toEqual({ fieldId: code, hidden: true })
  expect(await getOption(option)).toMatchObject({ color: 'blue', version: 2 })
  await expect(run(() => applyPlan([columns(parent, 2, [{ fieldId: code, width: 150 }])], { ...context(), scope }))).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(run(() => applyPlan([{
    op: 'saveTableFilter', collectionId: parent, name: 'Вид агента', groupBy: null, filter: [],
  }], { ...context(), scope }))).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await run(() => undoGroup(receipt.groupId, { ...context(), scope }))
  expect((await row(parent)).columns).toBeNull()
  expect(await getOption(option)).toMatchObject({ color: 'orange', version: 3 })
})

it('сохраняет и обновляет отбор, проверяет имя и версию, отменяет создание, изменение и архив', async () => {
  const { parent, title, date } = await fixture('Сохранённые условия')
  const create: Command = {
    op: 'saveTableFilter', collectionId: parent, name: 'По месяцам', filter: [{ op: 'contains', value: 'Синяя', field: { fieldId: title } }], groupBy: date,
  }
  const current = async () => (await catalog()).tableFilters?.find(item => item.collectionId === parent)
  const first = { ...context(), onCommit: vi.fn() }
  const created = await applyPlan([create], first)
  expect(await applyPlan([create], first)).toEqual(created)
  expect(first.onCommit).toHaveBeenCalledExactlyOnceWith({ targets: ['catalog'] })
  const saved = (await current())!
  expect(saved).toMatchObject({ name: create.name, filter: create.filter, groupBy: date, version: 1 })
  await expect(applyPlan([{ ...create, name: 'ПО МЕСЯЦАМ' }], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(applyPlan([{ ...create, filterId: saved.id }], context())).rejects.toMatchObject({ code: 'VALIDATION' })

  const replacement = { ...create, filterId: saved.id, expectedVersion: 1, name: 'Надпись', groupBy: null }
  const changedCtx = context()
  const changed = await applyPlan([replacement], changedCtx)
  expect(await applyPlan([replacement], changedCtx)).toEqual(changed)
  expect(await current()).toMatchObject({ name: 'Надпись', groupBy: null, version: 2 })
  await expect(applyPlan([replacement], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await undoGroup(changed.groupId, context())
  expect(await current()).toMatchObject({ name: create.name, groupBy: date, version: 3 })

  const archive = (expectedVersion: number): Command => ({ op: 'archiveTableFilter', filterId: saved.id, expectedVersion })
  await expect(applyPlan([archive(1)], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  const archiveCtx = context()
  const archived = await applyPlan([archive(3)], archiveCtx)
  expect(await applyPlan([archive(3)], archiveCtx)).toEqual(archived)
  expect(await current()).toBeUndefined()
  await undoGroup(archived.groupId, context())
  expect(await current()).toMatchObject({ version: 5, filter: create.filter })
  await expect(undoGroup(created.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })

  const another = await applyPlan([{ ...create, name: 'Второй' }], context())
  await undoGroup(another.groupId, context())
  expect((await catalog()).tableFilters?.filter(item => item.collectionId === parent)).toHaveLength(1)
})

it('скрывает отбор при архивировании поля условия или группировки и возвращает его после отмены', async () => {
  const { parent, date, choice, option } = await fixture('Архив отбора')
  const plan = [{ op: 'saveTableFilter', collectionId: parent, name: 'Подборка', filter: [
    { op: 'in', values: [option], field: { fieldId: choice } },
  ], groupBy: date }]
  await applyPlan(plan, context())
  const current = async () => (await catalog()).tableFilters?.find(item => item.collectionId === parent)
  const saved = (await current())!
  await applyPlan([{ op: 'archiveOption', optionId: option, expectedVersion: 1 }], context())
  expect(await current()).toEqual(saved)
  for (const fieldId of [date, choice]) {
    const archived = await applyPlan([{ op: 'archiveField', fieldId }], context())
    expect(await current()).toBeUndefined()
    await undoGroup(archived.groupId, context())
    expect(await current()).toEqual(saved)
  }
})

it('проверяет историю отбора по исходному типу вычисляемого поля и возвращает отбор после отмены формулы', async () => {
  const { parent } = await fixture('Вычисляемое значение отбора')
  const { refs: { amount } } = await applyPlan([{
    op: 'addField', collectionId: parent, type: 'decimal', name: 'Величина', ref: 'amount',
  }], context())
  const filter = [{ op: 'range', field: { fieldId: amount! }, from: '2' }] as const
  const saved = { op: 'saveTableFilter', collectionId: parent, name: 'От двух', filter: [...filter], groupBy: null }
  await applyPlan([saved], context())
  const current = async () => (await catalog()).tableFilters?.find(item => item.collectionId === parent)
  const before = (await current())!
  const converted = await applyPlan([{
    op: 'setFormula', fieldId: amount, expectedVersion: 1, formula: { op: 'value', value: '10' },
  }], context())
  expect(await current()).toBeUndefined()
  await expect(applyPlan([{ ...saved, name: 'Другой отбор' }], context())).rejects.toMatchObject({ code: 'VALIDATION' })

  const allCollections = await db(pool).select().from(collections)
  const allFields = await db(pool).select().from(fields)
  const available = { collections: new Map(allCollections.map(item => [item.id, item])), fields: new Map(allFields.map(item => [item.id, item])) }
  expect(validateSavedFilter(available, available.collections.get(parent)!, before, true)).toMatchObject([
    { condition: filter[0], field: { id: amount, type: 'decimal', computed: { op: 'value' } } },
  ])
  await undoGroup(converted.groupId, context())
  expect(await current()).toEqual(before)
})

it('оставляет отсутствующую цель только в прежнем поле и пути того же сохранённого отбора', async () => {
  const { parent, child, link } = await fixture('Удалённая цель отбора')
  const { refs } = await applyPlan([
    { op: 'addField', collectionId: parent, type: 'link', targetCollectionId: parent, name: 'Связанная папка', ref: 'related' },
    { op: 'addField', collectionId: child, type: 'link', targetCollectionId: parent, name: 'Архивная папка', ref: 'otherLink' },
    { op: 'createRecord', collectionId: parent, values: {}, ref: 'record' },
  ], context())
  const condition = { op: 'in', field: { fieldId: refs.related!, via: link }, values: [refs.record!] }
  const saved = { op: 'saveTableFilter', collectionId: child, name: 'По связи', groupBy: null, filter: [condition] }
  await applyPlan([saved], context())
  const current = async () => (await catalog()).tableFilters?.find(item => item.collectionId === child)
  const original = (await current())!

  // В ZIP удалённая строка не попадает, сохранённый ID условия остаётся.
  await db(pool).execute(sql`delete from ${table(parent)} where id = ${refs.record}`)
  const rename = { ...saved, filterId: original.id, expectedVersion: 1, name: 'Связанные папки' }
  await applyPlan([rename], context())
  expect(await current()).toMatchObject({ id: original.id, version: 2, name: rename.name, filter: [condition] })

  const update = { ...rename, expectedVersion: 2 }
  for (const command of [
    { ...saved, name: 'Другой отбор' },
    { ...update, filter: [{ ...condition, field: { fieldId: refs.related, via: refs.otherLink } }] },
    { ...update, filter: [{ ...condition, values: [...condition.values, randomUUID()] }] },
  ]) {
    await expect(applyPlan([command], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  }
})

it('проверяет каждое поле, связь и значение отбора в разделе, скрывает ручной отбор от чата', async () => {
  const own = await fixture('Локальные условия')
  const foreign = await fixture('Посторонние условия')
  const scope = await chat(own.section)
  const plan = (filter: Extract<Command, { op: 'saveTableFilter' }>['filter'], groupBy: string | null = null): Command =>
    ({ op: 'saveTableFilter', collectionId: own.child, name: 'По папкам', filter, groupBy })
  const viaChoice = { fieldId: own.choice, via: own.link }
  const valid = plan([{ op: 'in', field: viaChoice, values: [own.option] }], own.childChoice)
  await expect(applyPlan([valid], { ...context(), scope })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  const created = await applyPlan([valid], context())
  const saved = (await catalog()).tableFilters!.find(view => view.collectionId === own.child)!
  const scoped = await describeCatalog({ pool, scope })
  expect(scoped.tableFilters).toBeUndefined()
  await expect(applyPlan([{ op: 'archiveTableFilter', filterId: saved.id, expectedVersion: 1 }], { ...context(), scope })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(applyPlan([{ ...valid, collectionId: foreign.child, filterId: saved.id, expectedVersion: 9 }], context()))
    .rejects.toMatchObject({ code: 'NOT_FOUND' })
  const { refs: { cross } } = await applyPlan([{
    op: 'addField', collectionId: own.child, type: 'link', targetCollectionId: foreign.parent, name: 'Удалённая папка', ref: 'cross',
  }], context())
  for (const command of [
    plan([{ op: 'in', field: viaChoice, values: [own.childOption] }]),
    plan([{ op: 'in', field: { fieldId: foreign.choice, via: own.link }, values: [foreign.option] }]),
    plan([{ op: 'in', field: { fieldId: foreign.choice, via: cross }, values: [foreign.option] }]),
    plan([{ op: 'in', field: { fieldId: own.choice }, values: [own.option] }]),
    plan([{ op: 'in', field: { fieldId: own.link }, values: [randomUUID()] }]),
    plan([{ op: 'contains', field: { fieldId: own.childChoice }, value: 'Лист' }]),
    plan([], foreign.choice), plan([], cross),
  ]) {
    await expect(applyPlan([command], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  }
  const archived = await applyPlan([{ op: 'archiveField', fieldId: own.link }], context())
  expect((await catalog()).tableFilters).not.toContainEqual(saved)
  await undoGroup(archived.groupId, context())
  expect((await catalog()).tableFilters).toContainEqual(saved)
  await undoGroup(created.groupId, context())
  expect((await catalog()).tableFilters).not.toContainEqual(saved)
})
