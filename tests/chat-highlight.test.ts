import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { Change, PlannerEntry, RecordSnapshot } from '../server/db/schema'
import { describeChange } from '../server/engine/live'

it('передаёт только ID и версии сохранённых строк для подсветки хода', () => {
  const at = '2030-07-14T20:59:59Z'
  const parentId = randomUUID()
  const linkedId = randomUUID()
  const recordId = randomUUID()
  const removedId = randomUUID()
  const entry: PlannerEntry = {
    id: randomUUID(), area: 'planner', folder: false, parentId, position: 1, title: 'Порядок обхода',
    body: 'Сверить [[План зала]]', links: [{ at: 8, targetId: linkedId }],
    labelSectionId: null, done: null, doneAt: null, startDate: null, endDate: null, startAt: null, endAt: null,
    reminder: null, reminderVersion: 1, reminderSetAt: null, expiresAt: null, checkedLines: null, clearedAt: null,
    version: 3, archived: false, createdBy: 'ai', createdAt: at, updatedAt: at,
  }
  const record: RecordSnapshot = { id: recordId, version: 1, deleted: false, values: { title: 'Картон' } }
  const created: RecordSnapshot = { ...record, id: removedId }
  const collectionId = randomUUID()
  const changes: Change[] = [
    { kind: 'entry', parentId, before: { ...entry, version: 2, title: 'Обход' }, after: entry },
    { kind: 'record', parentId: collectionId, before: null, after: record },
    { kind: 'record', parentId: collectionId, before: record, after: { ...record, version: 2, values: { title: 'Цветной картон' } } },
    { kind: 'record', parentId: collectionId, before: null, after: created },
    { kind: 'record', parentId: collectionId, before: created, after: { ...created, version: 2, deleted: true } },
  ]
  const ordinary = { targets: ['planner', 'records'], entryIds: [entry.id, parentId, linkedId] }
  expect(describeChange(changes)).toEqual(ordinary)
  expect(describeChange(changes, { byMessage: true })).toEqual({
    ...ordinary,
    highlights: [{ id: entry.id, version: 3 }, { id: recordId, version: 2 }],
  })
})
