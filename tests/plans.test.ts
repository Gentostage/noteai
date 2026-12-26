import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { applyPlan } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тестовое сообщение' })

async function counts() {
  const { rows } = await pool.query(`
    select version,
      (select count(*) from app.sections) as sections,
      (select count(*) from app.collections) as collections,
      (select count(*) from app.fields) as fields,
      (select count(*) from app.change_groups) as groups,
      (select count(*) from app.journal) as changes,
      (select count(*) from information_schema.tables where table_schema = 'data') as physical
    from app.catalog_state
  `)
  return rows[0]
}

it('откатывает DDL, данные и журнал при ошибке в середине плана', async () => {
  const initial = await counts()
  const message = context()
  const commands = [
    { op: 'createSection', name: 'Проба', ref: 's' },
    { op: 'createCollection', name: 'Замеры', sectionId: '$s', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Масса', type: 'decimal', ref: 'f' },
    { op: 'createRecord', collectionId: '$c', values: { $f: '1.0001' } },
    { op: 'createRecord', collectionId: '$c', values: { $f: 'не число' } },
    { op: 'archiveSection', sectionId: '$s' },
  ]
  await expect(applyPlan(commands, message)).rejects.toMatchObject({
    code: 'VALIDATION', details: { index: 4, op: 'createRecord' },
  })
  expect(await counts()).toEqual(initial)
  const retry = await applyPlan(commands.slice(0, 4), message)
  expect(retry.schemaVersion).toBe(initial.version + 1)
  const entries = await pool.query(`
    select g.source, j.position, j.kind, j.before, j.after
    from app.change_groups g join app.journal j on j.group_id = g.id
    where g.id = $1 order by j.position
  `, [retry.groupId])
  expect(entries.rows.map(row => row.kind)).toEqual(['section', 'collection', 'field', 'record'])
  expect(entries.rows[3]).toMatchObject({
    source: message.source, position: 3, before: null, after: { values: { [retry.refs.f!]: '1.0001' } },
  })
})

it('применяет параллельные повторы сообщения ровно один раз даже с устаревшей версией', async () => {
  const initial = await counts()
  const message = { ...context(), expectedSchemaVersion: initial.version }
  const commands = [{ op: 'createSection', name: 'Одно сообщение', ref: 's' }]
  const [a, b, c] = await Promise.all(Array.from({ length: 3 }, () => applyPlan(commands, message)))
  expect(a).toEqual(b)
  expect(b).toEqual(c)
  expect((await counts()).version).toBe(initial.version + 1)
  const result = await pool.query('select count(*)::int as n from app.change_groups where client_id = $1', [message.clientId])
  expect(result.rows).toEqual([{ n: 1 }])
  await expect(applyPlan(commands, { ...message, source: 'Другое сообщение' })).rejects.toMatchObject({ code: 'CONFLICT' })
})

it('из параллельных правок одной версии проходит одна, без потери первого изменения', async () => {
  const { refs, schemaVersion } = await applyPlan([{ op: 'createSection', name: 'Оригинал', ref: 's' }], context())
  const results = await Promise.allSettled(['Альфа', 'Бета'].map(name =>
    applyPlan([{ op: 'renameSection', sectionId: refs.s, name }], { ...context(), expectedSchemaVersion: schemaVersion }),
  ))
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(results.find(result => result.status === 'rejected')?.reason).toMatchObject({
    code: 'CONFLICT', details: { expected: schemaVersion, actual: schemaVersion + 1 },
  })
  const { rows } = await pool.query('select name, version from app.sections where id = $1', [refs.s])
  expect(rows).toEqual([{ name: results[0]?.status === 'fulfilled' ? 'Альфа' : 'Бета', version: 2 }])
})

it('два независимых сообщения с одинаковыми данными сохраняют обе записи, версию схемы не меняют', async () => {
  const { refs, schemaVersion } = await applyPlan([
    { op: 'createSection', name: 'Два занятия', ref: 's' },
    { op: 'createCollection', name: 'Занятия', ref: 'c', sectionId: '$s' },
  ], context())
  const [a, b] = await Promise.all([context(), context()].map(message =>
    applyPlan([{ op: 'createRecord', collectionId: refs.c, ref: 'r', values: {} }], { ...message, expectedSchemaVersion: schemaVersion }),
  ))
  expect(a!.schemaVersion).toBe(schemaVersion)
  expect(b!.schemaVersion).toBe(schemaVersion)
  expect(a!.refs.r).not.toBe(b!.refs.r)
})

it('отклоняет повторы локальных имён, ссылки вперёд и неподдерживаемые команды', async () => {
  const initial = await counts()
  await expect(applyPlan([
    { op: 'createSection', ref: 's', name: 'Раздел' },
    { op: 'createCollection', ref: 's', sectionId: '$s', name: 'Второй' },
  ], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(applyPlan([
    { op: 'createCollection', sectionId: '$later', name: 'Слишком рано' },
    { op: 'createSection', ref: 'later', name: 'Раздел' },
  ], context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await expect(applyPlan([{ op: 'createSection', name: 'A', sql: 'SELECT 1' }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  expect(await counts()).toEqual(initial)
})

it('возвращает типизированный конфликт PostgreSQL и не сохраняет часть плана', async () => {
  const initial = await counts()
  await expect(applyPlan([
    { op: 'createSection', name: 'Дубль' },
    { op: 'createSection', name: 'Дубль' },
  ], context())).rejects.toMatchObject({ name: 'EngineError', code: 'CONFLICT', details: { index: 1 } })
  expect(await counts()).toEqual(initial)
})

it('указывает проблемное поле, его тип и номер команды для исправления плана', async () => {
  await expect(applyPlan([
    { op: 'createSection', name: 'Диагностика', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Образцы', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Длина', ref: 'length', type: 'decimal' },
    { op: 'createRecord', collectionId: '$c', values: { $length: '1 кг' } },
  ], context())).rejects.toMatchObject({
    code: 'VALIDATION', details: { index: 3, field: '$length', type: 'decimal' },
  })
})

it('отвечает BUSY при занятом каталоге, после снятия блокировки принимает повтор', async () => {
  const client = await pool.connect()
  const message = context()
  const commands = [{ op: 'createSection', name: 'Блокировка', ref: 's' }]
  const initial = await counts()
  try {
    await client.query('begin')
    await client.query('select * from app.catalog_state for update')
    await expect(applyPlan(commands, message)).rejects.toMatchObject({ name: 'EngineError', code: 'BUSY' })
    expect(await counts()).toEqual(initial)
  }
  finally {
    await client.query('rollback')
    client.release()
  }
  expect((await applyPlan(commands, message)).schemaVersion).toBe(initial.version + 1)
})
