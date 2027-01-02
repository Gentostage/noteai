import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { EntryCommand, EntryExtension } from '../shared/planner'
import { db } from '../server/db'
import { chats, entries, journal } from '../server/db/schema'
import { applyPlan, changeEntries, EngineError, readEntry, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const timeZone = 'Europe/Moscow'
const context = (zone = timeZone) => ({ pool, clientId: randomUUID(), timeZone: zone, source: 'Календарь' })
const read = async (id: string) => (await readEntry(id, context())).entry
const at = (hours: string) => '2030-07-14T' + hours

async function rejected(commands: EntryCommand[]) {
  try { await changeEntries(commands, context()) }
  catch (error) {
    if (!(error instanceof EngineError)) throw error
    expect(error.code).toBe('VALIDATION')
    return error
  }
  throw new Error('Ветка вышла за границы без отказа')
}

it('считает длительность, допускает касание границ, пересечение соседей и только совпадающие моменты', async () => {
  const { refs } = await changeEntries([
    { op: 'create', title: 'Монтаж', startAt: at('10:00'), durationMinutes: 90, ref: 'a' },
    { op: 'create', parentId: '$a', title: 'Сверка', startAt: at('10:00'), endAt: at('11:30') },
    { op: 'create', parentId: '$a', title: 'Снимок', startAt: at('11:30'), ref: 'b' },
    { op: 'create', parentId: '$b', title: 'Деталь', startAt: at('11:30') },
    { op: 'create', parentId: '$b', title: 'Без часа', startDate: '2030-07-14' },
    { op: 'create', parentId: '$b', title: 'Без даты' },
  ], context())
  expect(await read(refs.a!)).toMatchObject({ endAt: '2030-07-14T08:30:00.000Z' })
  for (const data of [{ startAt: at('11:29') }, { startAt: at('11:30'), durationMinutes: 1 }, { startDate: '2030-07-15' }]) {
    const error = await rejected([{ op: 'create', parentId: refs.b, title: 'Мимо', ...data }])
    expect(error.details.parent).toMatchObject({ id: refs.b, startAt: '2030-07-14T08:30:00.000Z', endAt: null })
  }
  await changeEntries([{ op: 'update', id: refs.a, extendMinutes: 30 }], context())
  expect(await read(refs.a!)).toMatchObject({ endAt: '2030-07-14T09:00:00.000Z', version: 2 })
  expect(await read(refs.b!)).toMatchObject({ version: 1 })
})

it('отделяет имя подзаписи от даты одной точкой в отказе с предложением продлить родителя', async () => {
  const { refs } = await changeEntries([
    { op: 'create', title: 'Ремонт', ref: 'parent' },
    { op: 'create', title: 'Краска', parentId: '$parent', startDate: '2032-05-03' },
  ], context())
  const error = await rejected([{ op: 'update', id: refs.parent!, expectedVersion: 1, startDate: '2032-05-05' }])
  expect(error.message).toMatch(/5 мая 2032\sг\. «Краска»/)
  expect(error.details.extension).toBeDefined()
})

it('проверяет всю ветку при переносе через предка без даты и продлении, в том числе при отмене', async () => {
  const { refs } = await changeEntries([
    { op: 'create', title: 'Лаборатория', startAt: at('10:00'), endAt: at('17:00'), ref: 'root' },
    { op: 'create', title: 'Сессия', parentId: '$root', startAt: at('10:00'), endAt: at('14:00'), ref: 'session' },
    { op: 'create', title: 'Папка', ref: 'branch' },
    { op: 'create', title: 'Прогон', startAt: at('13:30'), endAt: at('15:00'), parentId: '$branch', ref: 'run' },
  ], context())
  const move = { op: 'move', id: refs.branch!, parentId: refs.session!, expectedVersion: 1 } as const
  const error = await rejected([move])
  expect(error.message).toMatch(/Сессия.*10:00.*14:00.*Прогон/)
  const extension = error.details.extension as EntryExtension
  expect(extension.label).toBe('Продлить «Сессия» до 15:00')
  expect(await read(refs.branch!)).toMatchObject({ parentId: null, version: 1 })
  const plan = await changeEntries([move, extension.command], context())
  expect(await read(refs.session!)).toMatchObject({ endAt: '2030-07-14T12:00:00.000Z' })
  const later = await rejected([{ op: 'update', id: refs.session!, extendMinutes: 150 }])
  expect(later.details.parent).toMatchObject({ id: refs.root })
  await undoGroup(plan.groupId, context())
  expect(await read(refs.branch!)).toMatchObject({ parentId: null })
  expect(await read(refs.session!)).toMatchObject({ endAt: '2030-07-14T11:00:00.000Z' })

  const longer = await changeEntries([{ op: 'update', id: refs.session!, extendMinutes: 60 }], context())
  await changeEntries([{ ...move, expectedVersion: 3 }], context())
  await expect(undoGroup(longer.groupId, context())).rejects.toMatchObject({ code: 'VALIDATION', details: { parent: { id: refs.session } } })
  expect(await read(refs.session!)).toMatchObject({ endAt: '2030-07-14T12:00:00.000Z' })
})

it('показывает все не поместившиеся подзаписи при сокращении и откатывает группу целиком', async () => {
  const { refs } = await changeEntries([
    { op: 'create', title: 'Поездка', startDate: '2030-07-14', endDate: '2030-07-16', ref: 'root' },
    { op: 'create', title: 'План', parentId: '$root', ref: 'plan' },
    { op: 'create', title: 'Утро', parentId: '$plan', ref: 'first', startAt: '2030-07-15T21:00Z' },
    { op: 'create', title: 'Вечер', parentId: '$plan', ref: 'last', startAt: '2030-07-16T20:59:59.999Z' },
  ], context())
  const error = await rejected([
    { op: 'update', id: refs.plan!, body: 'Изменить описание' },
    { op: 'update', id: refs.root!, endDate: '2030-07-15' },
  ])
  expect(error.details.outside).toEqual([{ id: refs.first, title: 'Утро' }, { id: refs.last, title: 'Вечер' }])
  expect(error.details.extension).toBeUndefined()
  expect(await read(refs.plan!)).toMatchObject({ body: '', version: 1 })
  await rejected([{ op: 'create', title: 'Следующий день', parentId: refs.plan!, startAt: '2030-07-16T21:00Z' }])
})

it('двигает три уровня один раз, не трогает недатированную запись и разделяет сдвиги ветки при автосохранении', async () => {
  const { refs } = await changeEntries([
    { op: 'create', ref: 'a', title: 'Ночная работа', startAt: at('22:00'), durationMinutes: 210 },
    { op: 'create', parentId: '$a', ref: 'b', title: 'Первый зал', startAt: at('23:30'), durationMinutes: 80 },
    { op: 'create', parentId: '$b', ref: 'c', title: 'Проверка', startAt: '2030-07-15T00:15' },
    { op: 'create', parentId: '$a', ref: 'd', title: 'Вопросы' },
  ], context())
  const editId = randomUUID()
  const request = { ...context(), editId }
  const commands = [{ op: 'update', id: refs.a, expectedVersion: 1, startAt: at('23:00'), endAt: '2030-07-15T02:30' }]
  const first = await changeEntries(commands, request)
  const next = await changeEntries([{ op: 'update', id: refs.a, expectedVersion: 2, shiftMinutes: 30 }], { ...context(), editId })
  expect(next.groupId).not.toBe(first.groupId)
  expect(await changeEntries(commands, request)).toEqual(first)
  expect(await read(refs.b!)).toMatchObject({ startAt: '2030-07-14T22:00:00.000Z', endAt: '2030-07-14T23:20:00.000Z', version: 3 })
  expect(await read(refs.c!)).toMatchObject({ startAt: '2030-07-14T22:45:00.000Z', version: 3 })
  expect(await read(refs.d!)).toMatchObject({ version: 1 })
  expect(await db(pool).select().from(journal).where(eq(journal.groupId, first.groupId))).toHaveLength(3)
  expect(await db(pool).select().from(journal).where(eq(journal.groupId, next.groupId))).toHaveLength(3)
  await undoGroup(next.groupId, context())
  expect(await read(refs.a!)).toMatchObject({ startAt: '2030-07-14T20:00:00.000Z' })
  expect(await read(refs.b!)).toMatchObject({ startAt: '2030-07-14T21:30:00.000Z' })
  expect(await read(refs.c!)).toMatchObject({ startAt: '2030-07-14T22:15:00.000Z' })
})

it.each([
  ['2030-03-09', '2030-03-10', '13:00', '14:00'],
  ['2030-11-02', '2030-11-03', '14:00', '13:00'],
])('перенос на целый день от %s сохраняет местный час через смену смещения', async (day, next, utc, previous) => {
  const zone = 'America/New_York'
  const { refs } = await changeEntries([
    { op: 'create', title: 'День', ref: 'a', startDate: day },
    { op: 'create', title: 'Этап', ref: 'b', parentId: '$a' },
    { op: 'create', title: 'Настройка', ref: 'c', parentId: '$b', startAt: day + 'T09:00', durationMinutes: 60 },
  ], context(zone))
  const request = context(zone)
  const commands = [{ op: 'update', id: refs.a, shiftDays: 1 }]
  const saved = await changeEntries(commands, request)
  expect(await changeEntries(commands, request)).toEqual(saved)
  expect(await read(refs.a!)).toMatchObject({ startDate: next })
  expect(await read(refs.c!)).toMatchObject({ startAt: next + 'T' + utc + ':00.000Z', version: 2 })
  await undoGroup(saved.groupId, context(zone))
  expect(await read(refs.c!)).toMatchObject({ startAt: day + 'T' + previous + ':00.000Z' })
})

it('не меняет время молча, если местного часа при переносе не существует', async () => {
  const zone = 'America/New_York'
  const { refs } = await changeEntries([
    { op: 'create', title: 'День', ref: 'a', startDate: '2030-03-09' },
    { op: 'create', title: 'Часы', parentId: '$a', startAt: '2030-03-09T02:10' },
  ], context(zone))
  await expect(changeEntries([{ op: 'update', id: refs.a, startDate: '2030-03-10' }], context(zone)))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  expect(await read(refs.a!)).toMatchObject({ version: 1 })
})

it('разрешает читать и редактировать текст старой некорректной ветки и отменять такую правку', async () => {
  const id = randomUUID()
  const child = randomUUID()
  await db(pool).insert(entries).values([
    { id, title: 'Студия', startAt: '2030-07-14T07:15Z' },
    { id: child, parentId: id, title: 'Предыдущий показ', startAt: '2030-07-14T06:00Z' },
  ])
  const { groupId } = await changeEntries([{ op: 'update', id: child, body: 'Описание', startAt: at('09:00') }], context())
  expect(await read(child)).toMatchObject({ body: 'Описание' })
  await undoGroup(groupId, context())
  expect(await read(child)).toMatchObject({ body: '', version: 3 })
  await rejected([{ op: 'update', id: child, startAt: at('09:30') }])
  await changeEntries([{ op: 'update', id: child, startAt: at('10:15') }], context())
})

it('конкурирующие правки ветки не выполняются по устаревшей версии и не открывают чужой раздел', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Школа', ref: 'one' },
    { op: 'createSection', name: 'Сцена', ref: 'two' },
  ], context())
  const [chat] = await db(pool).insert(chats).values({ sectionId: refs.one, title: 'Первый чат' }).returning()
  const scoped = () => ({ ...context(), scope: { chatId: chat!.id, sectionId: refs.one! } })
  const { refs: ids } = await changeEntries([
    { op: 'create', title: 'Скрытый проект', labelSectionId: refs.two, startAt: at('10:00'), durationMinutes: 60, ref: 'foreign' },
    { op: 'create', title: 'Настройка', labelSectionId: refs.one, ref: 'a', startAt: at('12:00'), durationMinutes: 60 },
    { op: 'create', title: 'Подготовка', parentId: '$a', startAt: at('12:10'), ref: 'b' },
  ], context())
  const result = await Promise.allSettled([20, 40].map(shiftMinutes =>
    changeEntries([{ op: 'update', id: ids.a, expectedVersion: 1, shiftMinutes }], scoped())))
  expect(result.filter(item => item.status === 'fulfilled')).toHaveLength(1)
  expect(result.find(item => item.status === 'rejected')).toMatchObject({ reason: { code: 'CONFLICT' } })
  const parent = await read(ids.a!)
  const child = await read(ids.b!)
  expect(Date.parse(child.startAt!) - Date.parse(parent.startAt!)).toBe(600000)
  for (const command of [
    { op: 'update', id: ids.foreign, extendMinutes: 30 },
    { op: 'move', id: ids.a, parentId: ids.foreign },
    { op: 'create', title: 'Подзапись', parentId: ids.foreign, startAt: at('13:00') },
  ]) await expect(changeEntries([command], scoped())).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
})
