import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan, describeCatalog, runQuery, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест обязательности' })
const requireField = (fieldId: string, required = true) => ({ op: 'setFieldRequired', fieldId, required })

async function fixture(name: string, required = false) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Образцы', ref: 't' },
    { op: 'addField', collectionId: '$t', type: 'text', name: 'Оттенок', ref: 'f', required },
  ], context())
  const { s: sectionId, t: collectionId, f: fieldId } = refs as Record<'s' | 't' | 'f', string>
  const field = async () => (await describeCatalog({ pool })).fields.find(f => f.id === fieldId)
  const create = (value?: string | null, ref?: string) => ({
    op: 'createRecord', collectionId, ref, values: value === undefined ? {} : { [fieldId]: value },
  })
  const update = (recordId: string, value: string | null) => ({
    op: 'updateRecord', collectionId, recordId, values: { [fieldId]: value },
  })
  const rows = async () => (await runQuery({ collectionId, select: [{ key: 'color', field: { fieldId } }] }, { pool })).rows
  const error = { code: 'VALIDATION', details: { collectionId, fieldId }, message: expect.stringMatching(/Образцы.*Оттенок/) }
  return { sectionId, collectionId, fieldId, field, create, update, rows, error }
}

it('проверяет только итог плана, не даёт оставить пустую строку и откатывает соседние команды', async () => {
  const { field, create, update, rows, error } = await fixture('Эмали', true)
  expect(await field()).toMatchObject({ required: true, version: 1 })
  for (const empty of [undefined, null, '', ' \n\t \u00a0', '\u2003']) {
    await expect(applyPlan([create('Белый'), create(empty)], context())).rejects.toMatchObject({
      ...error, details: { ...error.details, index: 1 },
    })
  }
  expect(await rows()).toEqual([])
  const plan = [create(null, 'r'), update('$r', 'Синий')]
  const ctx = context()
  const saved = await applyPlan(plan, ctx)
  expect(await applyPlan(plan, ctx)).toEqual(saved)
  const id = saved.refs.r!
  await expect(applyPlan([update(id, '  ')], context())).rejects.toMatchObject(error)
  expect(await rows()).toMatchObject([{ id, version: 2, color: 'Синий' }])
  await applyPlan([update(id, null), update(id, 'Лазурь')], context())
  expect(await rows()).toMatchObject([{ id, color: 'Лазурь' }])
})

it('считает пустые строки при включении, пропускает удалённые и разрешает заполнить тем же планом', async () => {
  const { fieldId, field, create, update, collectionId, rows, error } = await fixture('Палитра')
  const { refs } = await applyPlan([
    create('', 'a'), create('  ', 'b'), create(null, 'c'), create('Белый'), create(undefined, 'gone'),
    { op: 'deleteRecord', collectionId, recordId: '$gone' },
  ], context())
  await expect(applyPlan([requireField(fieldId)], context())).rejects.toMatchObject({
    ...error, message: expect.stringMatching(/Образцы.*Оттенок.*3/), details: { ...error.details, emptyCount: 3 },
  })
  expect(await field()).toMatchObject({ required: false, version: 1 })
  const original = await rows()
  const result = await applyPlan([
    requireField(fieldId), update(refs.a!, 'Охра'), update(refs.b!, 'Серый'), update(refs.c!, 'Алый'),
  ], context())
  expect(await field()).toMatchObject({ required: true, version: 2 })
  await undoGroup(result.groupId, context())
  expect(await field()).toMatchObject({ required: false, version: 3 })
  expect((await rows()).map(row => row.color)).toEqual(original.map(row => row.color))
})

it('проверяет ссылку, сохраняет ноль и «нет» при создании структуры и поддерживает локальные ссылки', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Керамика', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Партии', ref: 'p' },
    { op: 'createRecord', collectionId: '$p', values: {}, ref: 'batch' },
    { op: 'createCollection', sectionId: '$s', name: 'Изделия', ref: 't' },
    { op: 'addField', collectionId: '$t', type: 'link', targetCollectionId: '$p', name: 'Партия', ref: 'link' },
    requireField('$link'),
    { op: 'addField', collectionId: '$t', type: 'boolean', name: 'Готово', required: true, ref: 'ready' },
    { op: 'addField', collectionId: '$t', type: 'integer', name: 'Проходы', required: true, ref: 'n' },
    { op: 'createRecord', collectionId: '$t', values: { $link: '$batch', $ready: false, $n: 0 }, ref: 'item' },
  ], context())
  for (const id of [refs.link!, refs.ready!, refs.n!]) {
    for (const empty of [null, '   ']) {
      await expect(applyPlan([{
        op: 'updateRecord', collectionId: refs.t, recordId: refs.item, values: { [id]: empty },
      }], context())).rejects.toMatchObject({ code: 'VALIDATION', details: { fieldId: id } })
    }
  }
  expect((await runQuery({ collectionId: refs.t, select: ['ready', 'n'].map(key => ({ key, field: { fieldId: refs[key] } })) },
    { pool })).rows).toMatchObject([{ id: refs.item, ready: false, n: 0, version: 1 }])
})

it('проверяет область чата и версию, повтор возвращает исходную квитанцию, отмена снимает признак', async () => {
  const own = await fixture('Бумага')
  const other = await fixture('Ткань')
  const [chat] = await db(pool).insert(chats).values({ sectionId: own.sectionId, title: 'Проверка' }).returning()
  const ctx = { ...context(), scope: { chatId: chat!.id, sectionId: own.sectionId } }
  await expect(applyPlan([requireField(other.fieldId)], ctx)).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  const command = { ...requireField(own.fieldId), expectedVersion: 1 }
  const enabled = await applyPlan([command], ctx)
  expect(await applyPlan([command], ctx)).toEqual(enabled)
  await expect(applyPlan([{ ...command, required: false }], { ...ctx, clientId: randomUUID() }))
    .rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await own.field()).toMatchObject({ version: 2, required: true })
  expect(await other.field()).toMatchObject({ version: 1, required: false })
  await undoGroup(enabled.groupId, context())
  await applyPlan([own.create()], context())
  expect(await own.rows()).toMatchObject([{ color: null }])
})

it('отмена заполнения или удаления не оставляет пустую обязательную ячейку', async () => {
  const { collectionId, fieldId, create, update, rows, error } = await fixture('Основа')
  const { refs } = await applyPlan([create(null, 'one'), create(null, 'two')], context())
  const filled = await applyPlan([update(refs.one!, 'Лиловый'), create('Красный')], context())
  const removed = await applyPlan([{ op: 'deleteRecord', collectionId, recordId: refs.two }], context())
  await applyPlan([requireField(fieldId)], context())
  const before = await rows()
  for (const { groupId } of [filled, removed]) {
    await expect(undoGroup(groupId, context())).rejects.toMatchObject(error)
    expect(await rows()).toEqual(before)
  }
  await applyPlan([requireField(fieldId, false)], context())
  await undoGroup(filled.groupId, context())
  expect(await rows()).toMatchObject([{ color: null }])
})

it.each(['архив', 'выключение'])('на время отключения можно пропускать значение, возврат проверяет данные — %s', async (mode) => {
  const { fieldId, collectionId, create, field, error } = await fixture('Покрытие ' + mode, true)
  const disabled = await applyPlan([mode === 'архив' ? { op: 'archiveField', fieldId } : requireField(fieldId, false)], context())
  const { refs } = await applyPlan([create(undefined, 'r')], context())
  await expect(undoGroup(disabled.groupId, context())).rejects.toMatchObject(error)
  expect((await field())?.required).toBe(mode === 'архив' ? undefined : false)
  await applyPlan([{ op: 'deleteRecord', collectionId, recordId: refs.r }], context())
  await undoGroup(disabled.groupId, context())
  expect(await field()).toMatchObject({ required: true, archived: false })
  await expect(applyPlan([create()], context())).rejects.toMatchObject(error)
})

it('включение и одновременная пустая запись не могут пройти вместе', async () => {
  const { fieldId, field, create, rows, error } = await fixture('Параллельная настройка')
  const results = await Promise.allSettled([applyPlan([requireField(fieldId)], context()), applyPlan([create()], context())])
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(results.find(result => result.status === 'rejected')?.reason).toMatchObject(error)
  expect(await rows()).toHaveLength((await field())!.required ? 0 : 1)
})

it('не совмещает признак исключения и обязательность независимо от порядка настройки', async () => {
  const { collectionId } = await fixture('Признаки')
  const { refs: { flag } } = await applyPlan([{ op: 'addField', collectionId, name: 'Флажок', type: 'boolean', ref: 'flag' }], context())
  const assign = { op: 'setExclusionField', collectionId, fieldId: flag }
  for (const commands of [[assign, requireField(flag!)], [requireField(flag!), assign]]) {
    await expect(applyPlan(commands, context())).rejects.toMatchObject({ code: 'VALIDATION', details: { fieldId: flag } })
  }
})
