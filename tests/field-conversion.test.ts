import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { Client, type Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import type { FieldConversionRequest } from '../shared/field-conversion'
import { planSchema } from '../shared/commands'
import type { FieldType } from '../shared/fields'
import { db } from '../server/db'
import { journal, options } from '../server/db/schema'
import { applyPlan, changeRecords, describeCatalog, runQuery, undoGroup } from '../server/engine'
import { column, currencyColumn, table } from '../server/engine/names'
import { previewFieldConversion } from '../server/engine/field-conversion/preview'
import { capture, context, privateStore, replace } from './restore-fixture'
import { withTemporaryDatabase } from './temp-db'

privateStore()

async function fixture(pool: Pool, type: FieldType = 'text', required = false) {
  const write = (commands: unknown) => applyPlan(commands, context(pool))
  const { refs } = await write([
    { op: 'createSection', name: 'Материалы', ref: 's' },
    { op: 'createSection', name: 'Пробные партии', ref: 'other' },
    { op: 'createCollection', sectionId: '$s', name: 'Реестр', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$t', fieldId: '$title' },
    { op: 'addField', collectionId: '$t', name: 'Параметр', type, required, ref: 'f' },
    { op: 'createCollection', sectionId: '$other', name: 'Прочее', ref: 'foreign' },
  ])
  const { s: sectionId, t: collectionId, f: fieldId } = refs as Record<'s' | 't' | 'f', string>
  const id = { sectionId, collectionId, fieldId }
  const insert = async (value: unknown, title = 'Проба') => (await write([{
    op: 'createRecord', collectionId, ref: 'item', values: { [fieldId]: value, [refs.title!]: title },
  }])).refs.item!
  const preview = async (type: FieldType, extra: Partial<FieldConversionRequest> = {}) => {
    const input = { ...id, type, ...extra }
    const result = await previewFieldConversion(input, context(pool))
    const { expectedVersion, revision } = result
    const plan = [{ ...input, op: 'convertField', expectedVersion, revision }]
    const request = { ...context(pool), expectedSchemaVersion: result.schemaVersion }
    return { ...result, plan, commit: () => applyPlan(plan, request) }
  }
  async function values() {
    const { rows } = await runQuery({ collectionId, select: [{ key: 'value', field: { fieldId } }] }, context(pool))
    return Object.fromEntries(rows.map(row => [String(row.id), row.value]))
  }
  return { ...id, write, refs, insert, preview, values }
}

it('переводит 5 000 строк пакетом, не округляет, теряет только указанное и точно отменяет', () =>
  withTemporaryDatabase(async pool => {
    const { collectionId, fieldId, preview, refs } = await fixture(pool)
    const source = table(collectionId)
    const value = column(fieldId)
    const title = column(refs.title!)
    const query = db(pool)
    await query.execute(sql`insert into ${source} (${title}, ${value})
      select 'Лист ' || n, case when n % 1000 = 0 then ' ? ' || n
        else ' ' || n || ',123456789012345678901234567890 ' end
      from generate_series(1, 5000) n`)
    const snapshot = () => query.execute(sql`select id, ${title}, ${value} from ${source} order by id`).then(r => r.rows)
    const before = await snapshot()
    const result = await preview('money', { currency: 'CAD' })
    expect(result.reason).toBeUndefined()
    expect(result.converted).toBe(4995)
    expect(result.failed).toEqual(Array.from({ length: 5 }, (_, i) => ({
      title: 'Лист ' + (i + 1) * 1000, value: ' ? ' + (i + 1) * 1000, id: expect.any(String),
    })))
    expect(await snapshot()).toEqual(before)
    const calls = vi.spyOn(Client.prototype, 'query')
    const start = performance.now()
    let statements = 0
    const saved = await result.commit().finally(() => {
      statements = calls.mock.calls.length
      calls.mockRestore()
    })
    expect(statements).toBeLessThan(100)
    const elapsed = performance.now() - start
    const steps = await query.select().from(journal).where(eq(journal.groupId, saved.groupId))
    expect(steps).toHaveLength(1)
    expect(steps[0]!.kind).toBe('field')
    expect(await result.commit()).toEqual(saved)
    expect((await query.execute(sql`select count(*)::int as n from ${source} where version = 2 and
      case when split_part(${title}, ' ', 2)::int % 1000 = 0 then ${value} is null and ${currencyColumn(fieldId)} is null
      else ${value}::text = split_part(${title}, ' ', 2) || '.123456789012345678901234567890'
        and ${currencyColumn(fieldId)} = 'CAD' end`)).rows).toEqual([{ n: 5000 }])
    const undo = context(pool)
    const undone = await undoGroup(saved.groupId, undo)
    expect(await undoGroup(saved.groupId, undo)).toEqual(undone)
    expect(await snapshot()).toEqual(before)
    console.info(`Смена вида на 5 000 строках, мс ${elapsed.toFixed(1)}, запросов ${statements}`)
  }))

it('не меняет версию удалённой записи, её удаление можно отменить после перевода', () =>
  withTemporaryDatabase(async pool => {
    const { collectionId, insert, preview, write, values } = await fixture(pool)
    const recordId = await insert('25,40')
    const deletion = await write([{ op: 'deleteRecord', collectionId, recordId, expectedVersion: 1 }])
    const result = await preview('decimal')
    expect(result).toMatchObject({ removed: 1, converted: 1 })
    await result.commit()
    expect(await values()).toEqual({})
    await undoGroup(deletion.groupId, context(pool))
    expect(await values()).toEqual({ [recordId]: '25.40' })
  }))

it('сверяет вставки и удаления между просмотром и сменой и не затирает введённое после неё', () =>
  withTemporaryDatabase(async pool => {
    const { collectionId, fieldId, insert, write, preview, values } = await fixture(pool)
    const first = await insert('нет')
    const beforeInsert = await preview('integer')
    const second = await insert('13')
    await expect(beforeInsert.commit()).rejects.toMatchObject({ code: 'CONFLICT' })
    const beforeDelete = await preview('integer')
    await write([{ op: 'deleteRecord', collectionId, recordId: second, expectedVersion: 1 }])
    await expect(beforeDelete.commit()).rejects.toMatchObject({ code: 'CONFLICT' })
    const saved = await (await preview('integer')).commit()
    expect(await values()).toEqual({ [first]: null })
    await write([{ op: 'updateRecord', collectionId, recordId: first, expectedVersion: 2, values: { [fieldId]: 7 } }])
    await expect(undoGroup(saved.groupId, context(pool))).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await values()).toEqual({ [first]: 7 })
    const text = await (await preview('text')).commit()
    const third = await insert('15')
    await expect(undoGroup(text.groupId, context(pool))).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await values()).toEqual({ [first]: '7', [third]: '15' })
  }))

it('проверяет раздел, права, границы плана и обязательность и при записи', () =>
  withTemporaryDatabase(async pool => {
    const { refs, sectionId, preview, insert, write, values } = await fixture(pool, 'text', true)
    const recordId = await insert('не число')
    await expect(preview('integer', { sectionId: refs.other! })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(preview('link', { targetCollectionId: refs.foreign! })).rejects.toMatchObject({ code: 'VALIDATION' })
    const blocked = await preview('integer')
    expect(blocked.reason).toMatch(/обязательном/)
    await expect(blocked.commit()).rejects.toMatchObject({ code: 'DEPENDENCY' })
    const { plan } = await preview('choice')
    expect(planSchema.safeParse(plan).success).toBe(false)
    await expect(write([...plan, { op: 'createCollection', sectionId, name: 'Лишняя' }])).rejects.toMatchObject({ code: 'VALIDATION' })
    await expect(applyPlan(plan, { ...context(pool), messageId: randomUUID() })).rejects.toMatchObject({ code: 'VALIDATION' })
    expect(await values()).toEqual({ [recordId]: 'не число' })
  }))

it('восстанавливает ID и цвет вариантов, в ZIP остаются варианты только у списков', () =>
  withTemporaryDatabase(async pool => {
    const { insert, preview, values, fieldId } = await fixture(pool)
    const one = await insert('Справа')
    const two = await insert('Слева')
    const three = await insert(' справа ')
    const list = await preview('choice')
    expect(list.created).toEqual(['Справа', 'Слева'])
    await list.commit()
    const visible = async () => (await describeCatalog({ pool })).options.filter(row => row.fieldId === fieldId)
    const created = await visible()
    expect(created).toHaveLength(2)
    const right = created.find(row => row.name === 'Справа')!
    expect(right.color).toBeTruthy()
    expect((await values())[one]).toEqual((await values())[three])
    const toText = await (await preview('text')).commit()
    expect(await values()).toEqual({ [one]: 'Справа', [two]: 'Слева', [three]: 'Справа' })
    expect(await visible()).toEqual([])
    const archived = await db(pool).select().from(options).where(eq(options.fieldId, fieldId))
    expect(archived.map(r => r.archived)).toEqual([true, true])
    const { data, bytes } = await capture(pool)
    expect(data.options).toEqual([])
    await undoGroup(toText.groupId, context(pool))
    expect(await visible()).toContainEqual(expect.objectContaining({ id: right.id, color: right.color }))
    await replace(pool, bytes)
    expect(await visible()).toEqual([])
    expect(await values()).toEqual({ [one]: 'Справа', [two]: 'Слева', [three]: 'Справа' })
  }))

it('не меняет число при смешанных валютах и ограничивает новый список сотней вариантов', () =>
  withTemporaryDatabase(async pool => {
    const { insert, preview, collectionId, fieldId } = await fixture(pool, 'money')
    for (const currency of ['EUR', 'GBP']) await insert({ currency, amount: '100.00' })
    const amount = await preview('decimal')
    expect(amount.reason).toMatch(/несколько валют/)
    await expect(amount.commit()).rejects.toMatchObject({ code: 'DEPENDENCY' })
    await (await preview('text')).commit()
    await db(pool).execute(sql`insert into ${table(collectionId)} (${column(fieldId)}) select n::text from generate_series(1, 99) n`)
    const choices = await preview('choice')
    expect(choices.reason).toMatch(/100 вариантов/)
    await expect(choices.commit()).rejects.toMatchObject({ code: 'DEPENDENCY' })
  }))

it('не возвращает вариант отдельно от прежнего списка при отмене не по порядку', () =>
  withTemporaryDatabase(async pool => {
    const { fieldId, write, preview } = await fixture(pool, 'choice')
    const { refs } = await write([{ op: 'addOption', fieldId, ref: 'option', name: 'Белый' }])
    const removed = await write([{ op: 'archiveOption', optionId: refs.option, expectedVersion: 1 }])
    const { groupId } = await (await preview('text')).commit()
    await expect(undoGroup(removed.groupId, context(pool))).rejects.toMatchObject({ code: 'CONFLICT' })
    await undoGroup(groupId, context(pool))
    await undoGroup(removed.groupId, context(pool))
    expect((await describeCatalog({ pool })).options).toMatchObject([{ id: refs.option, name: 'Белый' }])
  }))

it('не записывает ID в текст при отмене очистки, одиночной и групповой, после смены вида', () =>
  withTemporaryDatabase(async pool => {
    const { fieldId, collectionId, insert, write, preview, values } = await fixture(pool, 'choice')
    const { refs } = await write([{ op: 'addOption', fieldId, ref: 'option', name: 'Пробный' }])
    const one = await insert(refs.option)
    const two = await insert(refs.option)
    const three = await insert(refs.option)
    const before = await values()
    const first = await write([{ op: 'updateRecord', collectionId, recordId: one, expectedVersion: 1, values: { [fieldId]: null } }])
    const batch = await changeRecords({
      op: 'update', collectionId, records: [two, three].map(id => ({ id, expectedVersion: 1 })), fieldId, value: null,
    }, context(pool))
    const { groupId } = await (await preview('text')).commit()
    for (const edit of [first, batch]) {
      await expect(undoGroup(edit.groupId, context(pool))).rejects.toMatchObject({ code: 'CONFLICT' })
    }
    expect(await values()).toEqual({ [one]: null, [two]: null, [three]: null })
    await undoGroup(groupId, context(pool))
    await undoGroup(batch.groupId, context(pool))
    await undoGroup(first.groupId, context(pool))
    expect(await values()).toEqual(before)
  }))
