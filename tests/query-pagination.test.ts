import { beforeAll, describe, expect, it } from 'vitest'
import { applyPlan, runQuery } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
let ids: Record<string, string>
let recordOrder: string[]
let groupOrder: string[]

beforeAll(async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Пагинация', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Оценки', ref: 'entries' },
    { op: 'createCollection', sectionId: '$section', name: 'Команды', ref: 'owners' },
    { op: 'addField', collectionId: '$entries', type: 'choice', name: 'Вид', ref: 'kind' },
    { op: 'addOption', fieldId: '$kind', name: 'First', ref: 'optionOne' },
    { op: 'addOption', fieldId: '$kind', name: 'Second', ref: 'optionTwo' },
    {
      op: 'addField', collectionId: '$entries', type: 'link', targetCollectionId: '$owners', name: 'Команда', ref: 'owner',
    },
    { op: 'addField', collectionId: '$owners', type: 'text', name: 'Название', ref: 'title' },
    { op: 'setTitleField', collectionId: '$owners', fieldId: '$title' },
    { op: 'createRecord', collectionId: '$owners', ref: 'ownerOne', values: {} },
    { op: 'createRecord', collectionId: '$owners', ref: 'ownerTwo', values: {} },
    { op: 'createRecord', collectionId: '$owners', ref: 'ownerThree', values: {} },
    { op: 'createRecord', collectionId: '$entries', ref: 'first', values: {} },
    { op: 'createRecord', collectionId: '$entries', ref: 'second', values: {} },
    { op: 'createRecord', collectionId: '$entries', ref: 'third', values: {} },
    { op: 'createRecord', collectionId: '$entries', ref: 'empty', values: {} },
  ], { pool, clientId: 'query-pagination-fixture', source: 'Тестовые оценки и команды' })
  ids = refs

  // UUID и подписи упорядочены противоположно. При равных подписях UUID двух ссылок
  // также упорядочены противоположно UUID строк.
  const [recordOne, recordTwo] = [ids.first!, ids.second!].sort()
  const [zulu, alphaOne, alphaTwo] = [ids.ownerOne!, ids.ownerTwo!, ids.ownerThree!].sort()
  const [zuluOption, alphaOption] = [ids.optionOne!, ids.optionTwo!].sort()
  recordOrder = [recordOne!, recordTwo!, ids.third!, ids.empty!]
  groupOrder = [alphaOne!, alphaTwo!, zulu!]
  await applyPlan([
    { op: 'renameOption', optionId: zuluOption, name: 'Zulu' },
    { op: 'renameOption', optionId: alphaOption, name: 'Alpha' },
    { op: 'updateRecord', collectionId: ids.owners, recordId: zulu, values: { [ids.title!]: 'Zulu' } },
    { op: 'updateRecord', collectionId: ids.owners, recordId: alphaOne, values: { [ids.title!]: 'Alpha' } },
    { op: 'updateRecord', collectionId: ids.owners, recordId: alphaTwo, values: { [ids.title!]: 'Alpha' } },
    { op: 'updateRecord', collectionId: ids.entries, recordId: recordOne, values: { [ids.owner!]: alphaTwo, [ids.kind!]: alphaOption } },
    { op: 'updateRecord', collectionId: ids.entries, recordId: recordTwo, values: { [ids.owner!]: alphaOne, [ids.kind!]: alphaOption } },
    { op: 'updateRecord', collectionId: ids.entries, recordId: ids.third, values: { [ids.owner!]: zulu, [ids.kind!]: zuluOption } },
  ], { pool, clientId: 'query-pagination-values', source: 'Подготовить обратный порядок идентификаторов и подписей' })
})

describe('постраничная выборка', () => {
  it.each(['owner', 'kind'])('сортирует %s по видимой подписи до взятия страницы', async (field) => {
    const query = {
      collectionId: ids.entries,
      select: [{ key: 'column', field: { fieldId: ids[field] } }],
      orderBy: [{ key: 'column', direction: 'asc' }],
    }
    const all = await runQuery(query, { pool })
    expect(all.rows.map(row => row.id)).toEqual(recordOrder)

    const first = await runQuery({ ...query, limit: 1 }, { pool })
    const next = await runQuery({ ...query, limit: 2, offset: 1 }, { pool })
    const afterEnd = await runQuery({ ...query, limit: 2, offset: 4 }, { pool })
    expect(first.rows).toEqual(all.rows.slice(0, 1))
    expect(next.rows).toEqual(all.rows.slice(1, 3))
    expect(afterEnd.rows).toEqual([])

    const descending = await runQuery({ ...query, orderBy: [{ key: 'column', direction: 'desc' }], limit: 1 }, { pool })
    expect(descending.rows.map(row => row.id)).toEqual([ids.third])
  })

  it('сохраняет разные группы с одинаковыми подписями и упорядочивает их по UUID', async () => {
    const query = {
      collectionId: ids.entries,
      groupBy: [{ key: 'owner', field: { fieldId: ids.owner } }],
      aggregates: [{ key: 'count', op: 'count' }],
      orderBy: [{ key: 'owner', direction: 'asc' }],
    }
    const all = await runQuery(query, { pool })
    expect(all.rows).toEqual([
      { owner: { id: groupOrder[0], label: 'Alpha' }, count: '1' },
      { owner: { id: groupOrder[1], label: 'Alpha' }, count: '1' },
      { owner: { id: groupOrder[2], label: 'Zulu' }, count: '1' },
      { owner: null, count: '1' },
    ])
    const page = await runQuery({ ...query, limit: 2, offset: 1 }, { pool })
    expect(page.rows).toEqual(all.rows.slice(1, 3))
  })

  it('принимает нулевое смещение и отклоняет отрицательные и дробные значения', async () => {
    const query = { collectionId: ids.entries, limit: 2 }
    expect(await runQuery({ ...query, offset: 0 }, { pool })).toEqual(await runQuery(query, { pool }))
    await expect(runQuery({ ...query, offset: -1 }, { pool })).rejects.toMatchObject({ code: 'VALIDATION' })
    await expect(runQuery({ ...query, offset: 0.5 }, { pool })).rejects.toMatchObject({ code: 'VALIDATION' })
  })
})
