import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan, describeCatalog, runQuery, saveChart, undoGroup } from '../server/engine'
import { asAgent, type AgentScope } from '../server/engine/agent-access'
import { readFieldArchive } from '../server/engine/catalog'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест архива столбца' })
const archive = (fieldId: string, expectedVersion = 1) => ({ op: 'archiveField', fieldId, expectedVersion })
const catalog = () => describeCatalog({ pool })

async function fixture(name: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Занятия', ref: 'table' },
    { op: 'addField', collectionId: '$table', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$table', name: 'Тема', type: 'text', ref: 'caption' },
    { op: 'addField', collectionId: '$table', name: 'Зал', type: 'text', ref: 'room' },
    { op: 'addField', collectionId: '$table', name: 'Длительность', type: 'decimal', ref: 'amount' },
  ], context())
  const ids = refs as Record<'section' | 'table' | 'date' | 'caption' | 'room' | 'amount', string>
  const title = (fieldId: string) => ({ op: 'setTitleField', collectionId: ids.table, fieldId })
  const event = (labelFieldId: string) => ({ op: 'setEvent', collectionId: ids.table, event: {
    dateFieldId: ids.date, valueFieldId: ids.amount, labelFieldId,
  } })
  const collection = async () => (await catalog()).collections.find(table => table.id === ids.table)!
  return { ids, title, event, collection }
}

async function expectBlocked(command: ReturnType<typeof archive>, text: RegExp) {
  const { reason } = await readFieldArchive(command.fieldId, { pool })
  expect(reason).toMatch(text)
  await expect(applyPlan([command], context())).rejects.toMatchObject({
    code: 'DEPENDENCY', message: expect.stringContaining(reason!),
  })
}

it.each([
  ['подпись', false, true],
  ['название', true, false],
  ['оба назначения', true, true],
] as const)('снимает %s одной группой и возвращает при отмене', async (name, isTitle, isCaption) => {
  const { ids, title, event, collection } = await fixture(name)
  const { schemaVersion } = await applyPlan([
    title(isTitle ? ids.caption : ids.room),
    event(isCaption ? ids.caption : ids.room),
    { op: 'createRecord', collectionId: ids.table, values: { [ids.caption]: 'Рисование', [ids.room]: 'Ателье' } },
  ], context())
  const before = await collection()
  expect(await readFieldArchive(ids.caption, { pool })).toEqual({})
  expect(await collection()).toEqual(before)
  expect((await catalog()).schemaVersion).toBe(schemaVersion)

  const onCommit = vi.fn()
  const request = { ...context(), expectedSchemaVersion: schemaVersion, onCommit }
  const command = archive(ids.caption)
  const result = await applyPlan([command], request)
  expect(await applyPlan([command], request)).toEqual(result)
  expect(onCommit).toHaveBeenCalledTimes(1)
  expect(result.schemaVersion).toBe(schemaVersion + 1)
  expect(await collection()).toMatchObject({
    titleFieldId: isTitle ? null : ids.room,
    event: isCaption ? { dateFieldId: ids.date, valueFieldId: ids.amount } : before.event,
    version: before.version + 1,
  })
  if (isCaption) expect((await collection()).event?.labelFieldId).toBeUndefined()
  const journal = await pool.query('select kind, after from app.journal where group_id = $1 order by position', [result.groupId])
  expect(journal.rows).toMatchObject([
    { kind: 'collection', after: { id: ids.table, version: before.version + 1 } },
    { kind: 'field', after: { id: ids.caption, version: 2, archived: true } },
  ])
  expect((await catalog()).fields.some(field => field.id === ids.caption)).toBe(false)

  await undoGroup(result.groupId, context())
  expect(await collection()).toEqual({ ...before, version: before.version + 2 })
  const { rows } = await runQuery({
    collectionId: ids.table, select: [{ key: 'name', field: { fieldId: ids.caption } }],
  }, { pool })
  expect(rows).toMatchObject([{ name: 'Рисование' }])
})

it('проверяет обе версии при архиве и целиком откатывает отмену при изменении таблицы', async () => {
  const { ids, title, event, collection } = await fixture('Проверка версий')
  const { schemaVersion } = await applyPlan([title(ids.caption), event(ids.caption)], context())
  expect(await readFieldArchive(ids.caption, { pool })).toEqual({})
  const changed = await applyPlan([title(ids.room)], context())
  await expect(applyPlan([archive(ids.caption)], { ...context(), expectedSchemaVersion: schemaVersion }))
    .rejects.toMatchObject({ code: 'CONFLICT', details: { expected: schemaVersion, actual: changed.schemaVersion } })
  await applyPlan([{ op: 'renameField', fieldId: ids.caption, name: 'Заголовок' }], context())
  await expect(applyPlan([archive(ids.caption)], context()))
    .rejects.toMatchObject({ code: 'CONFLICT', details: { id: ids.caption, expected: 1, actual: 2 } })
  expect((await collection()).event?.labelFieldId).toBe(ids.caption)

  const result = await applyPlan([archive(ids.caption, 2)], context())
  await applyPlan([event(ids.room)], context())
  const newer = await collection()
  await expect(undoGroup(result.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT', details: { id: ids.table } })
  expect(await collection()).toEqual(newer)
  expect((await catalog()).fields.some(field => field.id === ids.caption)).toBe(false)
})

it.each(['подпись', 'название'] as const)('запрещает отмену создания столбца, когда ему позднее назначили %s', async (role) => {
  const { ids, event, title, collection } = await fixture('Отмена создания: ' + role)
  const { groupId, refs } = await applyPlan([
    { op: 'addField', collectionId: ids.table, name: 'Описание', type: 'text', ref: 'label' },
  ], context())
  const fieldId = refs.label!
  await applyPlan([role === 'подпись' ? event(fieldId) : title(fieldId)], context())
  const before = await collection()
  expect(await readFieldArchive(fieldId, { pool })).toEqual({})
  await expect(undoGroup(groupId, context())).rejects.toMatchObject({
    code: 'DEPENDENCY', message: expect.stringContaining(role === 'подпись' ? 'подписи' : 'названием'),
  })
  expect(await collection()).toEqual(before)
  expect((await catalog()).fields.find(field => field.id === fieldId)).toMatchObject({ version: 1 })
})

it('объясняет запреты для даты, величины, перемещения, частей, сроков и исключения из итогов', async () => {
  const { ids } = await fixture('Роли вычислений')
  const { refs } = await applyPlan([
    { op: 'createCollection', sectionId: ids.section, name: 'Залы', ref: 'rooms' },
    { op: 'addField', collectionId: ids.table, name: 'Откуда', type: 'link', targetCollectionId: '$rooms', ref: 'from' },
    { op: 'addField', collectionId: ids.table, name: 'Куда', type: 'link', targetCollectionId: '$rooms', ref: 'to' },
    { op: 'addField', collectionId: ids.table, name: 'Подготовка', type: 'decimal', ref: 'firstPart' },
    { op: 'addField', collectionId: ids.table, name: 'Занятие', type: 'decimal', ref: 'secondPart' },
    { op: 'addField', collectionId: ids.table, name: 'Пропустить', type: 'boolean', ref: 'exclude' },
    { op: 'setExclusionField', collectionId: ids.table, fieldId: '$exclude' },
    { op: 'createCollection', sectionId: ids.section, name: 'Сроки', ref: 'deadlines' },
    { op: 'addField', collectionId: '$deadlines', name: 'Срок', type: 'date', ref: 'due' },
    { op: 'addField', collectionId: '$deadlines', name: 'Норма', type: 'decimal', ref: 'norm' },
    { op: 'addField', collectionId: ids.table, name: 'Срок', type: 'link', targetCollectionId: '$deadlines', ref: 'deadlineLink' },
    { op: 'setEvent', collectionId: ids.table, event: {
      dateFieldId: ids.date, valueFieldId: ids.amount, labelFieldId: '$from',
      transfer: { fromFieldId: '$from', toFieldId: '$to' }, parts: { fieldIds: ['$firstPart', '$secondPart'] },
    } },
    { op: 'setEvent', collectionId: '$deadlines', event: {
      dateFieldId: '$due', valueFieldId: '$norm', obligation: { linkFieldId: '$deadlineLink' },
    } },
  ], context())
  const reasons = [
    [ids.date, /даты события.*в чате раздела/],
    [ids.amount, /величины события.*в чате раздела/],
    [refs.from!, /учёта перемещений.*в чате раздела/],
    [refs.firstPart!, /разбивки величины на части.*в чате раздела/],
    [refs.deadlineLink!, /учёта сроков и исполнений.*в чате раздела/],
    [refs.exclude!, /исключает записи из итогов.*в чате раздела/],
  ] as const
  for (const [fieldId, reason] of reasons) await expectBlocked(archive(fieldId), reason)
})

it('показывает причины для занятых ссылок, группировки и порядка строк внутри записи', async () => {
  const { ids } = await fixture('Ссылки и строки')
  const { refs } = await applyPlan([
    { op: 'createCollection', sectionId: ids.section, name: 'Площадки', ref: 'places' },
    { op: 'addField', collectionId: ids.table, name: 'Площадка', type: 'link', targetCollectionId: '$places', ref: 'link' },
    { op: 'addField', collectionId: ids.table, name: 'Вид', type: 'choice', ref: 'group' },
    { op: 'addField', collectionId: ids.table, name: 'Порядок', type: 'integer', ref: 'order' },
    { op: 'setInside', fieldId: '$link', inside: { groupFieldId: '$group', orderFieldId: '$order' } },
    { op: 'createRecord', collectionId: '$places', ref: 'place', values: {} },
    { op: 'createRecord', collectionId: ids.table, values: { $link: '$place' } },
  ], context())
  await expectBlocked(archive(refs.link!, 2), /есть ссылки на записи.*Очистите их/)
  await applyPlan([{ op: 'setFieldRequired', fieldId: refs.link, required: true, expectedVersion: 2 }], context())
  await expectBlocked(archive(refs.link!, 3), /снимите галочку «Обязательный».*Очистите их/)
  await expectBlocked(archive(refs.group!), /группировку строк внутри записи.*в чате раздела/)
  await expectBlocked(archive(refs.order!), /порядок строк внутри записи.*в чате раздела/)
})

it('называет зависимый график, цель, свод или формулу и показывает, что сделать', async () => {
  const { ids } = await fixture('Зависимые расчёты')
  const { refs } = await applyPlan([
    { op: 'createCollection', sectionId: ids.section, name: 'Площадки', ref: 'places' },
    { op: 'addField', collectionId: ids.table, name: 'Площадка', type: 'link', targetCollectionId: '$places', ref: 'link' },
    { op: 'addComputedField', collectionId: '$places', name: 'Проведено занятий', computed: {
      sourceCollectionId: ids.table, linkFieldId: '$link', aggregate: 'count',
    } },
    { op: 'setFormula', collectionId: ids.table, name: 'Часы', formula: { op: 'field', fieldId: ids.amount } },
    { op: 'createGoal', name: 'Встречи в зале', period: 'all', direction: 'atLeast', target: '2', query: {
      collectionId: ids.table, aggregate: 'count', filters: [{ field: { fieldId: ids.room }, op: 'eq', value: 'Ателье' }],
    } },
  ], context())
  await saveChart({
    sectionId: ids.section, title: 'Темы занятий', type: 'table',
    query: { collectionId: ids.table, select: [{ key: 'caption', field: { fieldId: ids.caption } }] },
  }, context())
  await expectBlocked(archive(ids.caption), /графике «Темы занятий».*через меню в обзоре раздела/)
  await expectBlocked(archive(ids.room), /цели «Встречи в зале».*в чате раздела/)
  await expectBlocked(archive(refs.link!), /свода «Проведено занятий».*в чате раздела/)
  await expectBlocked(archive(ids.amount), /формулы «Часы».*в чате раздела/)
})

it('проверяет области чата и сохраняет проверку разрешений и владельца группы MCP', async () => {
  const { ids, event, title, collection } = await fixture('Права на архив')
  const { ids: foreign } = await fixture('Чужой раздел')
  await applyPlan([event(ids.caption), title(ids.caption)], context())
  const [chat] = await db(pool).insert(chats).values({ sectionId: ids.section, title: 'Проверка архива' }).returning()
  const local = () => ({ ...context(), scope: { chatId: chat!.id, sectionId: ids.section } })
  await expect(applyPlan([archive(foreign.caption)], local())).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  const viaChat = await applyPlan([archive(ids.caption)], local())
  expect((await collection()).titleFieldId).toBeNull()
  await undoGroup(viaChat.groupId, context())

  const key = { id: randomUUID(), name: 'Проверка MCP', access: 'write' } as const
  const scope: AgentScope = { kind: 'agent', sectionId: null, key }
  const run = <T>(scope: AgentScope, call: () => Promise<T>) =>
    asAgent({ pool, signal: new AbortController().signal, scope, write: true }, call)
  const reader: AgentScope = { ...scope, key: { ...key, access: 'read' } }
  await expect(run(reader, () => applyPlan([archive(ids.caption, 3)], { ...context(), scope: reader })))
    .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  const viaAgent = await run(scope, () => applyPlan([archive(ids.caption, 3)], { ...context(), scope }))
  const other: AgentScope = { ...scope, key: { ...key, id: randomUUID() } }
  await expect(run(other, () => undoGroup(viaAgent.groupId, { ...context(), scope: other })))
    .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await run(scope, () => undoGroup(viaAgent.groupId, { ...context(), scope }))
  expect(await collection()).toMatchObject({ titleFieldId: ids.caption, event: { labelFieldId: ids.caption } })
})
