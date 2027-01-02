import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import type { FieldMeta } from '../shared/model'
import { applyPlan, describeCatalog, undoGroup } from '../server/engine'
import { previewFieldConversion } from '../server/engine/field-conversion/preview'
import { previewFormula } from '../server/engine/formula-preview'
import { capture, context, pack, privateStore, replace } from './restore-fixture'
import { withTemporaryDatabase } from './temp-db'

privateStore()

async function fixture(pool: Pool) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Печать', ref: 's' },
    { op: 'createSection', name: 'Черновики', ref: 'other' },
    { op: 'createCollection', sectionId: '$s', name: 'Издания', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Имя', type: 'text', ref: 'name' },
    { op: 'addField', collectionId: '$t', name: 'План', type: 'decimal', unit: 'шт', ref: 'size' },
    { op: 'createRecord', collectionId: '$t', values: { $name: 'Каталог', $size: '100' }, ref: 'edition' },
    { op: 'createCollection', sectionId: '$s', name: 'Тиражи', ref: 'b' },
    { op: 'addField', collectionId: '$b', name: 'Издание', type: 'link', targetCollectionId: '$t', ref: 'book' },
    { op: 'addField', collectionId: '$b', name: 'Число', type: 'decimal', unit: 'шт', ref: 'qty' },
    { op: 'addField', collectionId: '$b', name: 'Выпуск', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$b', name: 'Правка', type: 'datetime', ref: 'changed' },
    { op: 'createRecord', collectionId: '$b', values: { $book: '$edition', $qty: '6', $day: '2035-02-01' } },
    { op: 'createRecord', collectionId: '$b', values: { $book: '$edition', $qty: '10', $day: '2035-02-02' } },
  ], context(pool))
  const preview = (text?: string, fieldId?: string, expectedVersion?: number) => previewFormula({
    sectionId: refs.s, column: { collectionId: refs.t, fieldId, expectedVersion },
    document: text ? { text, refs: [] } : undefined,
  }, context(pool))
  return { refs, preview, fields: async () => (await describeCatalog({ pool })).fields }
}

it('считает первую строку без записи, сохраняет и убирает входы вместе с владельцем, отменяет и восстанавливает ZIP', () =>
  withTemporaryDatabase(async pool => {
    const { preview, refs, fields } = await fixture(pool)
    const text = 'СУММ(Тиражи.Число) / План'
    const before = await fields()
    const { column, result, document } = await preview(text)
    expect(result).toMatch(/0,16/)
    expect(await fields()).toEqual(before)
    const create = [{ op: 'setFormula', collectionId: refs.t, ref: 'result', name: 'Доля', ...column }]
    const request = context(pool)
    const made = await applyPlan(create, request)
    const id = made.refs.result!
    expect((await applyPlan(create, request)).groupId).toBe(made.groupId)
    const input = (f: FieldMeta) => f.computed && 'technicalRole' in f.computed && f.computed.technicalRole === 'input'
    const hidden = (await fields()).find(input)!
    expect(hidden).toMatchObject({ unit: 'шт', computed: { technicalFor: id } })
    expect(await preview(undefined, id, 1)).toMatchObject({ result, document: { text: document!.text, refs: expect.arrayContaining(document!.refs) } })
    await expect(applyPlan([{ op: 'setFormula', collectionId: refs.t, name: 'Чужой вход',
      formula: { op: 'field', fieldId: hidden.id },
    }], context(pool))).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('только в своём расчёте') })
    await expect(applyPlan([{ op: 'archiveField', fieldId: refs.qty }], context(pool)))
      .rejects.toMatchObject({ code: 'DEPENDENCY', message: expect.stringContaining('«Доля»') })
    const extra = await preview(text + ' + 1', id, 1)
    await applyPlan([{ op: 'setFormula', fieldId: id, expectedVersion: 1, ...extra.column }], context(pool))
    expect((await fields()).find(input)?.id).toBe(hidden.id)
    await expect(preview(text, id, 1)).rejects.toMatchObject({ code: 'CONFLICT' })
    const changed = await preview('План / План', id, 2)
    const update = [{ op: 'setFormula', fieldId: id, expectedVersion: 2, ...changed.column }]
    const saved = await applyPlan(update, context(pool))
    expect((await fields()).some(input)).toBe(false)
    await expect(applyPlan(update, context(pool))).rejects.toMatchObject({ code: 'CONFLICT' })
    await undoGroup(saved.groupId, context(pool))
    expect((await fields()).find(input)?.id).toBe(hidden.id)
    expect((await preview(undefined, id, 4)).result).toBe(extra.result)
    const archived = await applyPlan([{ op: 'archiveField', fieldId: id, expectedVersion: 4 }], context(pool))
    expect((await fields()).some(input)).toBe(false)
    await undoGroup(archived.groupId, context(pool))
    const { bytes, data, parts } = await capture(pool)
    expect(data.formatVersion).toBe(7)
    await replace(pool, bytes)
    expect((await preview(undefined, id, 6)).result).toBe(extra.result)
    const item = data.fields.find((f: FieldMeta) => f.id === hidden.id)
    item.computed.technicalFor = refs.size
    await expect(replace(pool, await pack(data, parts))).rejects.toMatchObject({ code: 'VALIDATION' })
  }))

it('создаёт простой свод без служебного поля, проверяет связь, права и передачу черновых ID', () =>
  withTemporaryDatabase(async pool => {
    const { preview, refs, fields } = await fixture(pool)
    const { result, column } = await preview('СРЕДНЕЕ(Тиражи.Число)')
    expect(result).toContain('8')
    const count = (await fields()).length
    const saved = await applyPlan([{ op: 'setFormula', name: 'Среднее', ref: 'avg', collectionId: refs.t, ...column }], context(pool))
    expect(await fields()).toHaveLength(count + 1)
    expect((await fields()).find(f => f.id === saved.refs.avg)?.computed).toMatchObject({ aggregate: 'avg', fieldId: refs.qty })
    expect((await preview(undefined, saved.refs.avg, 1)).document?.text).toBe('СРЕДНЕЕ(Тиражи.Число)')
    expect((await preview('СУММ(Издания.План)')).problem).toBeDefined()
    await expect(previewFormula({ sectionId: refs.other, column: { collectionId: refs.t }, document: { text: '1', refs: [] } }, context(pool)))
      .rejects.toMatchObject({ code: 'NOT_FOUND' })
    const { refs: other } = await applyPlan([{ op: 'createCollection', name: 'Сторона', sectionId: refs.other, ref: 'table' }], context(pool))
    const fake = { ...column, rollups: { rollup1: { ...column?.rollups?.rollup1, sourceCollectionId: other.table } } }
    await expect(applyPlan([{ op: 'setFormula', collectionId: refs.t, name: 'Нет', ...fake }], context(pool)))
      .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    const draft = [
      { ref: 'ref1', type: 'link', name: 'Книга', targetCollectionId: refs.t },
      { ref: 'ref2', type: 'decimal', name: 'Множитель' },
    ]
    const formula = await previewFormula({
      sectionId: refs.s, column: { collectionId: '$table', draft },
      document: { text: 'Книга.План * Множитель', refs: [] },
    }, context(pool))
    expect(formula.column?.formula).toMatchObject({
      left: { via: '$ref1', fieldId: refs.size }, right: { fieldId: '$ref2' },
    })
    await applyPlan([
      { op: 'createCollection', ref: 'table', sectionId: refs.s, name: 'Образцы' },
      ...draft.map(f => ({ op: 'addField', collectionId: '$table', ...f })),
      { op: 'setFormula', collectionId: '$table', name: 'Объём', ...formula.column },
    ], context(pool))
    await undoGroup(saved.groupId, context(pool))
    expect((await fields()).some(f => f.id === saved.refs.avg)).toBe(false)
  }))

it('назначает только выбранные роли, переносит дату и сохраняет подпись и сумму, предупреждает о зависимости', () =>
  withTemporaryDatabase(async pool => {
    const { refs: r } = await fixture(pool)
    const set = (event: object) => ({ op: 'setEvent', collectionId: r.b, event, inferRoles: false })
    const state = async () => (await describeCatalog({ pool })).collections.find(c => c.id === r.b)!.event
    await applyPlan([set({ dateFieldId: r.day })], context(pool))
    expect(await state()).toEqual({ dateFieldId: r.day })
    const first = { dateFieldId: r.day, labelFieldId: r.book, valueFieldId: r.qty }
    await applyPlan([set(first)], context(pool))
    const next = { ...first, dateFieldId: r.changed }
    const change = await applyPlan([set(next)], context(pool))
    expect(await state()).toEqual(next)
    await undoGroup(change.groupId, context(pool))
    expect(await state()).toEqual(first)
    await applyPlan([{
      op: 'addComputedField', name: 'Отпечатано', collectionId: r.t,
      computed: { sourceCollectionId: r.b, linkFieldId: r.book, aggregate: 'sum', fieldId: r.qty },
    }], context(pool))
    await expect(applyPlan([set({ valueFieldId: r.qty, labelFieldId: r.book })], context(pool)))
      .rejects.toMatchObject({ code: 'DEPENDENCY', message: expect.stringContaining('Отпечатано') })
    expect(await state()).toEqual(first)
  }))

it('оставляет вход у архивного владельца, опускает прежний после правки и требует отменять несовместимые изменения по порядку', () =>
  withTemporaryDatabase(async pool => {
    const { preview, refs, fields } = await fixture(pool)
    const source = { sectionId: refs.s!, collectionId: refs.b!, fieldId: refs.qty!, type: 'text' }
    const original = await preview('СУММ(Тиражи.Число) / План')
    const { refs: ids } = await applyPlan([{
      op: 'setFormula', collectionId: refs.t, ref: 'a', name: 'Процент', ...original.column,
    }], context(pool))
    const id = ids.a!
    const input = (await fields()).find(f => f.computed && 'technicalRole' in f.computed && f.computed.technicalRole === 'input')!.id
    const archive = await applyPlan([{ op: 'archiveField', fieldId: id, expectedVersion: 1 }], context(pool))
    expect((await previewFieldConversion(source, context(pool))).reason).toContain('«Процент»')
    const both = await capture(pool)
    expect(both.data.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ id, archived: true }), expect.objectContaining({ id: input, archived: true }),
    ]))
    await withTemporaryDatabase(other => replace(other, both.bytes))
    await undoGroup(archive.groupId, context(pool))
    const updated = await preview('План / План', id, 3)
    const edit = await applyPlan([{ op: 'setFormula', fieldId: id, expectedVersion: 3, ...updated.column }], context(pool))
    const { revision, expectedVersion, reason } = await previewFieldConversion(source, context(pool))
    expect(reason).toBeUndefined()
    const changed = await applyPlan([{ op: 'convertField', ...source, revision, expectedVersion }], context(pool))
    const without = await capture(pool)
    expect(without.data.fields.some((f: FieldMeta) => f.id === input)).toBe(false)
    await withTemporaryDatabase(other => replace(other, without.bytes))
    const before = await fields()
    await expect(undoGroup(edit.groupId, context(pool))).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await fields()).toEqual(before)
    await undoGroup(changed.groupId, context(pool))
    await undoGroup(edit.groupId, context(pool))
    expect((await fields()).some(f => f.id === input)).toBe(true)
    expect((await preview(undefined, id, 5)).result).toBe(original.result)
  }))

it('требует вернуть вид прямого входа перед отменой замены формулы', () =>
  withTemporaryDatabase(async pool => {
    const { preview, refs, fields } = await fixture(pool)
    const { refs: other } = await applyPlan([
      { op: 'addField', collectionId: refs.t, name: 'Остаток', type: 'decimal', unit: 'шт', ref: 'rest' },
    ], context(pool))
    const original = await preview('Остаток / План')
    const { refs: result } = await applyPlan([{
      op: 'setFormula', collectionId: refs.t, ref: 'ratio', name: 'Доля', ...original.column,
    }], context(pool))
    const fieldId = result.ratio!
    const updated = await preview('План / План', fieldId, 1)
    const edit = await applyPlan([{ op: 'setFormula', fieldId, expectedVersion: 1, ...updated.column }], context(pool))
    const source = { sectionId: refs.s!, collectionId: refs.t!, fieldId: other.rest!, type: 'text' }
    const { revision, expectedVersion } = await previewFieldConversion(source, context(pool))
    const changed = await applyPlan([{ op: 'convertField', ...source, revision, expectedVersion }], context(pool))
    const before = await fields()
    await expect(undoGroup(edit.groupId, context(pool))).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await fields()).toEqual(before)
    await undoGroup(changed.groupId, context(pool))
    await undoGroup(edit.groupId, context(pool))
    expect((await preview(undefined, fieldId, 3)).document?.text).toBe('Остаток / План')
  }))
