import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats, journal } from '../server/db/schema'
import { applyPlan, runQuery, undoGroup } from '../server/engine'
import { upcoming } from '../server/engine/upcoming'
import type { Command } from '../shared/commands'
import type { QueryResult } from '../shared/model'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const timeZone = 'Europe/Moscow'
const before = new Date('2030-07-14T20:59:59Z')
const midnight = new Date('2030-07-14T21:00:00Z')
const after = new Date('2030-07-16T21:00:00Z')
const context = (now = before) => ({ pool, timeZone, now, source: 'Тест распределения времени', clientId: randomUUID() })

const goals = [
  { ref: 'early', label: 'Оцифровка', due: '2030-07-15', norm: '1.5', priority: null },
  { ref: 'tieA', label: 'Реставрация', due: '2030-07-16', norm: '2.25', priority: 1 },
  { ref: 'tieB', label: 'Печать', due: '2030-07-16', norm: '2.25', priority: 1 },
  { ref: 'unprioritized', label: 'Разметка', due: '2030-07-16', norm: '3.5', priority: null },
]

function withoutVersions(result: QueryResult) {
  return result.rows.map(({ version: _version, ...row }) => row)
}

it('распределяет часы по сроку и приоритету, сохраняет источник и пересчитывает план при исполнении и отмене', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Медиалаборатория', ref: 'section' },
    { op: 'createSection', name: 'Другой раздел', ref: 'foreignSection' },
    { op: 'createCollection', sectionId: '$section', name: 'Рабочие зоны', ref: 'objects' },
    { op: 'addField', collectionId: '$objects', name: 'Название', type: 'text', ref: 'objectName' },
    { op: 'setTitleField', collectionId: '$objects', fieldId: '$objectName' },
    ...goals.map(goal => ({ op: 'createRecord', collectionId: '$objects', ref: `${goal.ref}Object`, values: { $objectName: goal.label } })),
    { op: 'createRecord', collectionId: '$objects', ref: 'ordinaryObject', values: { $objectName: 'Монтаж' } },
    { op: 'createCollection', sectionId: '$section', name: 'Доступное время', ref: 'sources' },
    { op: 'addField', collectionId: '$sources', name: 'Часы', type: 'decimal', unit: 'ч', ref: 'capacity' },
    { op: 'setEvent', collectionId: '$sources', event: { valueFieldId: '$capacity' } },
    { op: 'createRecord', collectionId: '$sources', ref: 'spare', values: { $capacity: '10' } },
    { op: 'createCollection', sectionId: '$section', name: 'Нормы по зонам', ref: 'goals' },
    { op: 'addField', collectionId: '$goals', name: 'Зона', type: 'link', targetCollectionId: '$objects', ref: 'goalObject' },
    { op: 'addField', collectionId: '$goals', name: 'Срок', type: 'date', ref: 'due' },
    { op: 'addField', collectionId: '$goals', name: 'Норма', type: 'decimal', unit: 'ч', ref: 'norm' },
    { op: 'addField', collectionId: '$goals', name: 'Очередь', type: 'integer', ref: 'priority' },
    { op: 'createCollection', sectionId: '$section', name: 'Работы', ref: 'actions' },
    { op: 'addField', collectionId: '$actions', name: 'День', type: 'date', ref: 'actionDate' },
    { op: 'addField', collectionId: '$actions', name: 'Часы', type: 'decimal', unit: 'ч', ref: 'actionAmount' },
    { op: 'addField', collectionId: '$actions', name: 'Зона', type: 'link', targetCollectionId: '$objects', ref: 'actionObject' },
    { op: 'addField', collectionId: '$actions', name: 'Норма', type: 'link', targetCollectionId: '$goals', ref: 'actionGoal' },
    { op: 'addField', collectionId: '$actions', name: 'Источник', type: 'link', targetCollectionId: '$sources', ref: 'actionSource' },
    { op: 'setEvent', collectionId: '$actions', event: { dateFieldId: '$actionDate', valueFieldId: '$actionAmount', labelFieldId: '$actionObject' } },
    { op: 'setEvent', collectionId: '$goals', event: {
      dateFieldId: '$due', valueFieldId: '$norm', labelFieldId: '$goalObject',
      obligation: { linkFieldId: '$actionGoal', priorityFieldId: '$priority', sourceFieldId: '$actionSource', direction: 'positive' },
    } },
    ...goals.map(goal => ({ op: 'createRecord', collectionId: '$goals', ref: goal.ref, values: {
      $goalObject: `$${goal.ref}Object`, $due: goal.due, $norm: goal.norm, $priority: goal.priority,
    } })),
    { op: 'createRecord', collectionId: '$actions', ref: 'ordinary', values: {
      $actionDate: '2030-07-15', $actionAmount: '0.75', $actionObject: '$ordinaryObject',
    } },
  ], context())
  const future = (now = before, includeCompleted = false) => upcoming({ sectionId: refs.section, includeCompleted }, { pool, timeZone, now })
  const readActions = (timeline: 'all' | 'future' | 'current' = 'all', now = before, goalId?: string) => runQuery({
    collectionId: refs.actions, timeline, orderBy: [{ key: 'createdAt', direction: 'asc' }],
    filters: goalId ? [{ field: { fieldId: refs.actionGoal }, op: 'eq', value: goalId }] : [],
    select: [
      { key: 'day', field: { fieldId: refs.actionDate } }, { key: 'amount', field: { fieldId: refs.actionAmount } },
      { key: 'object', field: { fieldId: refs.actionObject } }, { key: 'goal', field: { fieldId: refs.actionGoal } },
      { key: 'source', field: { fieldId: refs.actionSource } },
    ],
  }, { pool, timeZone, now })

  const byId = refs.tieA! < refs.tieB! ? ['tieA', 'tieB'] : ['tieB', 'tieA']
  const expectedOrder = ['early', ...byId, 'unprioritized']
  const result = await applyPlan([
    { op: 'createRecord', collectionId: refs.sources, ref: 'whole', values: { [refs.capacity!]: '8.25' } },
    { op: 'allocate', collectionId: refs.goals, sourceId: '$whole', targets: [...expectedOrder].reverse().map(ref => ({
      recordId: refs[ref], ref: `${ref}Action`,
    })) },
  ], context())
  const sourceId = result.refs.whole!
  expect(result).toMatchObject({ allocations: [{ sourceId, allocated: '8.25', remaining: expect.stringMatching(/^0(?:\.0+)?$/) }] })
  const entries = await db(pool).select().from(journal).where(eq(journal.groupId, result.groupId)).orderBy(journal.position)
  expect(entries.filter(entry => entry.kind === 'record' && entry.parentId === refs.actions).map(entry => entry.after.id))
    .toEqual(expectedOrder.map(ref => result.refs[`${ref}Action`]))
  const planned = await readActions('future')
  expect(planned.rows).toHaveLength(5)
  for (const goal of goals) {
    expect(planned.rows.find(row => row.id === result.refs[`${goal.ref}Action`])).toMatchObject({
      day: goal.due,
      amount: goal.ref === 'unprioritized' ? '2.25' : goal.norm,
      goal: { id: refs[goal.ref] }, source: { id: sourceId }, object: { id: refs[`${goal.ref}Object`], label: goal.label },
    })
  }
  const initial = await future()
  expect(initial.items.filter(item => item.collectionId === refs.goals).map(item => item.id)).toEqual(expectedOrder.map(ref => refs[ref]))
  expect(initial.items.filter(item => item.collectionId === refs.actions)).toMatchObject([
    { id: refs.ordinary, label: 'Монтаж', status: 'upcoming' },
  ])
  expect(initial.items.find(item => item.id === refs.early)).toMatchObject({
    label: 'Оцифровка', value: '1.5', remaining: '1.5', reserved: '1.5', status: 'open',
  })

  const extra = (target: string, source: string): Command => ({
    op: 'createRecord', collectionId: refs.actions!, values: {
      [refs.actionDate!]: '2030-07-16', [refs.actionAmount!]: '0.25', [refs.actionGoal!]: refs[target]!,
      [refs.actionSource!]: source, [refs.actionObject!]: refs[`${target}Object`]!,
    },
  })
  for (const command of [
    extra('unprioritized', sourceId),
    extra('tieA', refs.spare!),
    { op: 'updateRecord', collectionId: refs.sources, recordId: sourceId, values: { [refs.capacity!]: '8.24' } },
    { op: 'updateRecord', collectionId: refs.actions, recordId: result.refs.unprioritizedAction, values: { [refs.actionAmount!]: '2.26' } },
  ]) await expect(applyPlan([command], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  expect(await readActions('future')).toEqual(planned)

  const small = await applyPlan([{
    op: 'fulfill', collectionId: refs.actions, recordId: result.refs.earlyAction, expectedVersion: 1,
    date: '2030-07-14', amount: '1.1',
  }], context())
  const firstGoal = refs.early!
  const fact = await readActions('current', before, firstGoal)
  expect(fact.rows).toMatchObject([{ id: result.refs.earlyAction, day: '2030-07-14', amount: '1.1', source: { id: sourceId } }])
  const remainder = await readActions('future', before, firstGoal)
  expect(remainder.rows).toMatchObject([{ day: '2030-07-15', amount: '0.4', source: { id: sourceId }, object: { id: refs.earlyObject } }])
  expect(remainder.rows[0]?.id).not.toBe(result.refs.earlyAction)
  expect((await future()).items.find(item => item.id === firstGoal)).toMatchObject({ done: '1.1', remaining: '0.4', reserved: '0.4', status: 'open' })

  expect((await readActions('future', midnight, firstGoal)).rows).toEqual([])
  expect((await future(midnight)).items.map(item => item.id)).toEqual([...byId, 'unprioritized'].map(ref => refs[ref]))
  expect((await future(midnight, true)).items.find(item => item.id === firstGoal)).toMatchObject({ status: 'completed', done: '1.5' })
  expect((await future(after)).items).toMatchObject([{ id: refs.unprioritized, status: 'overdue', done: '2.25', remaining: '1.25' }])
  expect((await readActions('future', after)).rows).toEqual([])
  const allocateLate = {
    op: 'allocate', collectionId: refs.goals, sourceId: refs.spare, targets: [{ recordId: refs.unprioritized }],
  }
  await expect(applyPlan([allocateLate], context(after))).rejects.toMatchObject({ code: 'VALIDATION' })

  await undoGroup(small.groupId, context())
  expect(withoutVersions(await readActions('future'))).toEqual(withoutVersions(planned))
  expect((await readActions('current', before, firstGoal)).rows).toEqual([])
  expect(await future()).toEqual(initial)

  const [main, foreign] = await db(pool).insert(chats).values([
    { title: 'Главная' }, { title: 'Чужой чат', sectionId: refs.foreignSection },
  ]).returning()
  await expect(applyPlan([allocateLate], { ...context(), scope: { chatId: main!.id, sectionId: null } }))
    .rejects.toMatchObject({ code: 'SECTION_REQUIRED' })
  await expect(applyPlan([allocateLate], { ...context(), scope: { chatId: foreign!.id, sectionId: refs.foreignSection! } }))
    .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  expect(await future()).toEqual(initial)

  const topUp = await applyPlan([allocateLate], context())
  expect(topUp).toMatchObject({ allocations: [{ sourceId: refs.spare, allocated: '1.25', remaining: '8.75' }] })
  // Оба выделения внесены в один момент. При равном createdAt сортировка идёт по ID.
  const portions = (await readActions('future', before, refs.unprioritized)).rows
  expect(portions).toHaveLength(2)
  expect(portions.find(row => row.id === result.refs.unprioritizedAction)).toMatchObject({ amount: '2.25', source: { id: sourceId } })
  expect(portions.find(row => row.id !== result.refs.unprioritizedAction)).toMatchObject({ amount: '1.25', source: { id: refs.spare } })
  await undoGroup(topUp.groupId, context())
  expect(await future()).toEqual(initial)
})
