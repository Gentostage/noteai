import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats, journal } from '../server/db/schema'
import { applyPlan, describeCatalog, runQuery, undoGroup } from '../server/engine'
import { table } from '../server/engine/names'
import type { Command } from '../shared/commands'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const now = new Date('2030-07-14T12:00:00Z')
const context = () => ({ pool, now, source: 'Тест преобразования перемещения', clientId: randomUUID() })
const amount = (amount: string, currency = 'RUB') => ({ amount, currency })

async function fixture(name: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Площадки', ref: 'owners' },
    { op: 'addField', collectionId: '$owners', name: 'Название', type: 'text', ref: 'ownerTitle' },
    { op: 'setTitleField', collectionId: '$owners', fieldId: '$ownerTitle' },
    { op: 'addField', collectionId: '$owners', name: 'Единица', type: 'text', ref: 'unit' },
    { op: 'createRecord', collectionId: '$owners', ref: 'origin', values: { $ownerTitle: 'Север', $unit: 'RUB' } },
    { op: 'createRecord', collectionId: '$owners', ref: 'local', values: { $ownerTitle: 'Юг', $unit: 'RUB' } },
    { op: 'createRecord', collectionId: '$owners', ref: 'otherUnit', values: { $ownerTitle: 'Восток', $unit: 'EUR' } },
    { op: 'createCollection', sectionId: '$section', name: 'Записи', ref: 'events' },
    { op: 'addField', collectionId: '$events', name: 'Дата события', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$events', name: 'Величина', type: 'money', ref: 'value' },
    { op: 'addField', collectionId: '$events', name: 'Откуда', type: 'link', targetCollectionId: '$owners', ref: 'from' },
    { op: 'addField', collectionId: '$events', name: 'Заметка', type: 'text', ref: 'text' },
    { op: 'addField', collectionId: '$events', name: 'Рядом', type: 'link', targetCollectionId: '$owners', ref: 'near' },
    { op: 'createRecord', collectionId: '$events', ref: 'event', values: {
      $day: '2030-07-13', $value: amount('-75.25'), $from: '$origin', $text: 'Ввод из журнала', $near: '$local',
    } },
    { op: 'createRecord', collectionId: '$events', values: { $day: '2030-07-15', $value: amount('-40'), $from: '$origin' } },
  ], context())
  const command: Extract<Command, { op: 'asTransfer' }> = {
    op: 'asTransfer', collectionId: refs.events!, recordId: refs.event!, fromFieldId: refs.from!,
    dateFieldId: refs.day, valueFieldId: refs.value, expectedVersion: 1,
  }
  const read = (toFieldId?: string) => runQuery({
    collectionId: refs.events, recordIds: [refs.event], select: [
      { key: 'date', field: { fieldId: refs.day } }, { key: 'value', field: { fieldId: refs.value } },
      { key: 'origin', field: { fieldId: refs.from } }, { key: 'near', field: { fieldId: refs.near } },
      { key: 'note', field: { fieldId: refs.text } },
      ...(toFieldId ? [{ key: 'destination', field: { fieldId: toFieldId } }] : []),
    ],
  }, context())
  return { refs, command, read }
}

it('откатывает настройку и перемещение, если у нового получателя не заполнен обязательный столбец', async () => {
  const { refs, command, read } = await fixture('Получатель с единицей')
  await applyPlan([{ op: 'setFieldRequired', fieldId: refs.unit, required: true }], context())
  const before = await read()
  await expect(applyPlan([{ ...command, newTargetName: 'Новая площадка' }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION', details: { collectionId: refs.owners, fieldId: refs.unit } })
  expect(await read()).toEqual(before)
  expect((await runQuery({ collectionId: refs.owners }, context())).rows).toHaveLength(3)
  expect((await describeCatalog(context())).collections.find(c => c.id === refs.events)?.event).toBeNull()
})

it('добавляет направление и новую запись один раз, меняет только выбранный свод и отменяет все шаги', async () => {
  const { refs, command, read } = await fixture('Преобразование и отмена')
  const computed = { sourceCollectionId: refs.events, linkFieldId: refs.from, aggregate: 'sum', fieldId: refs.value }
  const { refs: totals } = await applyPlan([
    { op: 'addComputedField', collectionId: refs.owners, name: 'Итог', ref: 'total', computed },
    { op: 'addComputedField', collectionId: refs.owners, name: 'Прочий свод', ref: 'other', computed },
  ], context())
  const readTotals = () => runQuery({ collectionId: refs.owners, select: [
    { key: 'total', field: { fieldId: totals.total } }, { key: 'other', field: { fieldId: totals.other } },
  ] }, context())
  const { rows: [before] } = await read()
  const createdAt = async () => (await db(pool).execute<{ created: string }>(sql`
    SELECT created_at::text AS created FROM ${table(refs.events!)} WHERE id = ${refs.event}
  `)).rows[0]!.created
  const timestamp = await createdAt()
  const conversion = { ...command, newTargetName: 'Запад', totalFieldId: totals.total, ref: 'destination' }
  const { groupId, refs: changed } = await applyPlan([conversion], context())
  const destination = changed.destination!
  const catalog = await describeCatalog({ pool })
  const event = catalog.collections.find(collection => collection.id === refs.events)?.event
  expect(event).toMatchObject({ dateFieldId: refs.day, valueFieldId: refs.value, transfer: { fromFieldId: refs.from } })
  const to = event!.transfer!.toFieldId
  expect(catalog.fields.find(field => field.id === to)).toMatchObject({ name: 'Куда', type: 'link', targetCollectionId: refs.owners })
  const { rows: after } = await read(to)
  expect(after).toEqual([{ ...before, version: 2, destination: { id: destination, label: 'Запад' } }])
  expect(await createdAt()).toBe(timestamp)
  expect((await readTotals()).rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: refs.origin, total: amount('-75.25'), other: amount('-115.25') }),
    expect.objectContaining({ id: destination, total: amount('75.25'), other: null }),
  ]))
  const other = catalog.fields.find(field => field.id === totals.other)
  expect(other).toMatchObject({ version: 1 })
  expect(other?.computed).not.toHaveProperty('movements')
  expect(other?.computed).not.toHaveProperty('timeline')
  const changes = await db(pool).select().from(journal).where(eq(journal.groupId, groupId)).orderBy(journal.position)
  expect(changes.map(change => change.kind)).toEqual(['field', 'collection', 'record', 'record', 'field'])

  const replay = await applyPlan([conversion], context())
  expect(replay.refs.destination).toBe(destination)
  expect(replay.groupId).toBe('')
  expect((await read(to)).rows).toEqual(after)
  expect((await runQuery({ collectionId: refs.owners }, context())).rows).toHaveLength(4)
  await undoGroup(groupId, context())
  expect((await read()).rows).toEqual([{ ...before, version: 3 }])
  expect(await createdAt()).toBe(timestamp)
  const restored = await describeCatalog({ pool })
  expect(restored.collections.find(collection => collection.id === refs.events)?.event).toBeNull()
  expect(restored.fields.some(field => field.id === to)).toBe(false)
  expect((await readTotals()).rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: refs.origin, total: amount('-115.25'), other: amount('-115.25') }),
  ]))
  expect((await readTotals()).rows.some(row => row.id === destination)).toBe(false)
})

it('просит ID для уже существующего названия и защищает занятое имя ссылки назначения', async () => {
  const { refs, command, read } = await fixture('Совпадение названий')
  await expect(applyPlan([{ ...command, newTargetName: ' юГ ' }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('targetId') })
  await expect(applyPlan([{ ...command, targetId: refs.local, newTargetName: 'Запад' }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  await applyPlan([{ op: 'addField', collectionId: refs.events, type: 'text', name: 'Куда' }], context())
  await expect(applyPlan([{ ...command, targetId: refs.local }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('Столбец «Куда» уже существует') })
  expect((await read()).rows[0]?.version).toBe(1)
  expect((await describeCatalog({ pool })).collections.find(collection => collection.id === refs.events)?.event).toBeNull()
  expect((await runQuery({ collectionId: refs.owners }, context())).rows).toHaveLength(3)
})

it('сохраняет настроенные роли, соблюдает доступ и проверяет единицы через обычные проверки события', async () => {
  const { refs, command, read } = await fixture('Настроенные направления и части')
  const { refs: extra } = await applyPlan([
    { op: 'addField', collectionId: refs.events, name: 'Получатель', type: 'link', targetCollectionId: refs.owners, ref: 'to' },
    { op: 'addField', collectionId: refs.events, name: 'Ввод', type: 'date', ref: 'otherDay' },
    { op: 'addField', collectionId: refs.events, name: 'Часть А', type: 'money', ref: 'firstPart' },
    { op: 'addField', collectionId: refs.events, name: 'Часть Б', type: 'money', ref: 'secondPart' },
    { op: 'setEvent', collectionId: refs.events, event: {
      dateFieldId: refs.day, valueFieldId: refs.value,
      transfer: { fromFieldId: refs.from, toFieldId: '$to', unitFieldId: refs.unit },
      parts: { fieldIds: ['$firstPart', '$secondPart'] },
    } },
    { op: 'updateRecord', collectionId: refs.events, recordId: refs.event, values: { $firstPart: amount('50'), $secondPart: amount('25.25') } },
  ], context())
  const configured = () => describeCatalog({ pool }).then(catalog => catalog.collections.find(collection => collection.id === refs.events))
  const before = await configured()
  const beforeRow = (await read(extra.to)).rows[0]!
  const [main, local] = await db(pool).insert(chats).values([
    { title: 'Проверка Главной' }, { title: 'Проверка раздела', sectionId: refs.section },
  ]).returning()
  const scope = { chatId: local!.id, sectionId: refs.section! }
  const convert = { op: 'asTransfer', collectionId: refs.events, recordId: refs.event, fromFieldId: refs.from, expectedVersion: 2 }
  await expect(applyPlan([{ ...convert, targetId: refs.local }], { ...context(), scope: { chatId: main!.id, sectionId: null } }))
    .rejects.toMatchObject({ code: 'SECTION_REQUIRED' })
  await expect(applyPlan([{ ...convert, targetId: refs.local, dateFieldId: extra.otherDay }], { ...context(), scope }))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(applyPlan([{ ...convert, targetId: refs.otherUnit }], { ...context(), scope }))
    .rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('разных единицах') })
  expect((await read(extra.to)).rows[0]).toEqual(beforeRow)

  const { refs: foreign } = await fixture('Другой раздел')
  await expect(applyPlan([{ ...convert, targetId: foreign.local }], { ...context(), scope }))
    .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(applyPlan([{ ...convert, targetId: refs.local, dateFieldId: foreign.day }], { ...context(), scope }))
    .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  const { refs: converted } = await applyPlan([{ ...convert, targetId: refs.local, ref: 'destination' }], { ...context(), scope })
  expect(converted.destination).toBe(refs.local)
  expect(await configured()).toEqual(before)
  expect((await read(extra.to)).rows[0]).toEqual({ ...beforeRow, version: 3, destination: { id: refs.local, label: 'Юг' } })
  const parts = await runQuery({ collectionId: refs.events, recordIds: [refs.event], select: [
    { key: 'first', field: { fieldId: extra.firstPart } }, { key: 'second', field: { fieldId: extra.secondPart } },
  ] }, context())
  expect(parts.rows[0]).toMatchObject({ first: amount('50'), second: amount('25.25') })
  await expect(applyPlan([{ ...command, expectedVersion: 3, targetId: refs.otherUnit }], { ...context(), scope }))
    .rejects.toMatchObject({ code: 'CONFLICT' })
})
