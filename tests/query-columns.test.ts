import { beforeAll, describe, expect, it } from 'vitest'
import { applyPlan } from '../server/engine'
import { runQuery } from '../server/engine/query'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
let ids: Record<string, string>

beforeAll(async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', ref: 'section', name: 'Пробный каталог' },
    { op: 'createCollection', ref: 'owners', sectionId: '$section', name: 'Команды' },
    { op: 'createCollection', ref: 'entries', sectionId: '$section', name: 'Записи' },
    { op: 'addField', ref: 'title', collectionId: '$owners', type: 'text', name: 'Название' },
    { op: 'addField', ref: 'badge', collectionId: '$owners', type: 'choice', name: 'Категория' },
    { op: 'addOption', ref: 'gold', fieldId: '$badge', name: 'Золото' },
    { op: 'addField', ref: 'budget', collectionId: '$owners', type: 'money', name: 'Стоимость' },
    { op: 'addField', ref: 'note', collectionId: '$entries', type: 'text', name: 'Заметка' },
    { op: 'addField', ref: 'kind', collectionId: '$entries', type: 'choice', name: 'Вид' },
    { op: 'addOption', ref: 'option', fieldId: '$kind', name: 'Основная' },
    {
      op: 'addField', ref: 'owner', collectionId: '$entries', type: 'link',
      targetCollectionId: '$owners', name: 'Команда',
    },
    {
      op: 'createRecord', ref: 'named', collectionId: '$owners',
      values: { $title: 'Альфа', $badge: '$gold', $budget: { amount: '123.45', currency: 'RUB' } },
    },
    { op: 'createRecord', ref: 'unnamed', collectionId: '$owners', values: {} },
    {
      op: 'createRecord', ref: 'first', collectionId: '$entries',
      values: { $note: 'Первая', $kind: '$option', $owner: '$named' },
    },
    { op: 'createRecord', ref: 'second', collectionId: '$entries', values: { $note: 'Вторая', $owner: '$unnamed' } },
    { op: 'createRecord', ref: 'third', collectionId: '$entries', values: { $note: 'Третья' } },
  ], { pool, clientId: 'query-columns-fixture', source: 'Тестовые команды и записи' })
  ids = refs
})

describe('служебные поля и подписи запросов', () => {
  it('позволяет запросить id и version у коллекции без полей', async () => {
    const { refs } = await applyPlan([
      { op: 'createCollection', ref: 'records', sectionId: ids.section, name: 'Без атрибутов' },
    ], { pool, clientId: 'query-id-only-collection', source: 'Создать коллекцию без полей' })
    const query = { collectionId: refs.records }
    expect(await runQuery(query, { pool })).toEqual({ columns: [], rows: [] })

    const { refs: record } = await applyPlan([
      { op: 'createRecord', collectionId: refs.records, ref: 'entry', values: {} },
    ], { pool, clientId: 'query-id-only-record', source: 'Добавить пустую запись' })
    expect(await runQuery(query, { pool })).toEqual({ columns: [], rows: [{ id: record.entry, version: 1 }] })
  })

  it('возвращает id и version и по умолчанию сортирует сырые строки от новых к старым', async () => {
    const result = await runQuery({
      collectionId: ids.entries,
      select: [{ key: 'note', field: { fieldId: ids.note } }],
    }, { pool })
    expect(result.rows).toEqual([
      { id: ids.third, version: 1, note: 'Третья' },
      { id: ids.second, version: 1, note: 'Вторая' },
      { id: ids.first, version: 1, note: 'Первая' },
    ])
  })

  it('сортирует сырые строки по датам создания и изменения по отдельности', async () => {
    const { refs } = await applyPlan([
      { op: 'createCollection', ref: 'rows', sectionId: ids.section, name: 'Порядок записей' },
      { op: 'addField', ref: 'note', collectionId: '$rows', name: 'Заметка', type: 'text' },
      { op: 'createRecord', ref: 'first', collectionId: '$rows', values: { $note: 'Первая' } },
      { op: 'createRecord', ref: 'second', collectionId: '$rows', values: { $note: 'Вторая' } },
      { op: 'createRecord', ref: 'third', collectionId: '$rows', values: { $note: 'Третья' } },
      { op: 'updateRecord', collectionId: '$rows', recordId: '$first', values: { $note: 'Обновлена' } },
    ], { pool, clientId: 'query-columns-update', source: 'Изменить раннюю запись' })
    const query = { collectionId: refs.rows, select: [{ key: 'note', field: { fieldId: refs.note } }] }
    const created = await runQuery({ ...query, orderBy: [{ key: 'createdAt', direction: 'asc' }] }, { pool })
    const updated = await runQuery({ ...query, orderBy: [{ key: 'updatedAt', direction: 'desc' }] }, { pool })
    expect(created.rows.map(row => row.id)).toEqual([refs.first, refs.second, refs.third])
    expect(updated.rows.map(row => row.id)).toEqual([refs.first, refs.third, refs.second])
    expect(updated.rows[0]).toEqual({ id: refs.first, version: 2, note: 'Обновлена' })
  })

  it.each(['id', 'version', 'createdAt', 'updatedAt'])('резервирует ключ select %s', async (key) => {
    await expect(runQuery({
      collectionId: ids.entries,
      select: [{ key, field: { fieldId: ids.note } }],
    }, { pool })).rejects.toMatchObject({ name: 'EngineError', code: 'VALIDATION' })
  })

  it('разрешает ключ id для группировки, оставляя ID-семантику поля выбора', async () => {
    const selected = await runQuery({
      collectionId: ids.entries,
      filters: [{ field: { fieldId: ids.kind }, op: 'eq', value: ids.option }],
      groupBy: [{ key: 'id', field: { fieldId: ids.kind } }],
      aggregates: [{ key: 'count', op: 'count' }],
    }, { pool })
    expect(selected.rows).toEqual([{ id: { id: ids.option, label: 'Основная' }, count: '1' }])
  })

  it('показывает подписи выбора и ссылки без настроенного заголовка', async () => {
    const select = [{ key: 'kind', field: { fieldId: ids.kind } }, { key: 'owner', field: { fieldId: ids.owner } }]
    const first = await runQuery({
      collectionId: ids.entries, select,
      filters: [{ field: { fieldId: ids.owner }, op: 'in', value: [ids.named] }],
    }, { pool })
    const empty = await runQuery({
      collectionId: ids.entries, select,
      filters: [{ field: { fieldId: ids.owner }, op: 'isNull' }],
    }, { pool })
    expect(first.rows).toEqual([
      {
        id: ids.first, version: 1,
        kind: { id: ids.option, label: 'Основная' }, owner: { id: ids.named, label: 'Без названия' },
      },
    ])
    expect(empty.rows).toEqual([{ id: ids.third, version: 1, kind: null, owner: null }])
  })

  it('показывает скалярные заголовки связанных записей и подставляет подпись для пустых', async () => {
    const display = (fieldId: string, value: string) => applyPlan([
      { op: 'setTitleField', collectionId: ids.owners, fieldId },
    ], { pool, clientId: `query-columns-${value}`, source: 'Настроить подпись команды' })
    const query = {
      collectionId: ids.entries,
      groupBy: [{ key: 'owner', field: { fieldId: ids.owner } }],
      aggregates: [{ key: 'count', op: 'count' }],
    }

    for (const [fieldId, type, label] of [
      [ids.title!, 'text', 'Альфа'],
      [ids.badge!, 'choice', 'Золото'],
      [ids.budget!, 'money', '123.45 RUB'],
    ] as const) {
      await display(fieldId, type)
      const { rows } = await runQuery(query, { pool })
      expect(rows).toHaveLength(3)
      expect(rows).toEqual(expect.arrayContaining([
        { owner: { id: ids.named, label }, count: '1' },
        { owner: { id: ids.unnamed, label: 'Без названия' }, count: '1' },
        { owner: null, count: '1' },
      ]))
    }
  })
})
