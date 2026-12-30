import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { querySchema } from '../shared/query'
import type { WidgetFormulaBinding } from '../shared/widgets'
import { applyPlan, changeWidgets, readOverview } from '../server/engine'
import { capture, context, pack, privateStore, replace } from './restore-fixture'
import { withTemporaryDatabase } from './temp-db'

privateStore()

it('восстанавливает расчёт, оба вида входов и их идентификаторы из архива в пустую базу', () =>
  withTemporaryDatabase(async (source) => {
    const { refs: r } = await applyPlan([
      { op: 'createSection', name: 'Оранжерея', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Грядки', ref: 'beds' },
      { op: 'addField', collectionId: '$beds', name: 'Места', type: 'integer', ref: 'places' },
      { op: 'createRecord', collectionId: '$beds', ref: 'bed', values: { $places: 18 } },
      { op: 'createCollection', sectionId: '$section', name: 'Посевы', ref: 'seeds' },
      { op: 'addField', collectionId: '$seeds', name: 'Количество', type: 'integer', ref: 'number' },
      { op: 'addField', collectionId: '$seeds', name: 'Грядка', type: 'link', targetCollectionId: '$beds', ref: 'link' },
      { op: 'createRecord', collectionId: '$seeds', ref: 'flowers', values: { $number: 6, $link: '$bed' } },
      { op: 'createSection', name: 'Мастерская', ref: 'other' },
      { op: 'createCollection', sectionId: '$other', name: 'Наборы', ref: 'foreign' },
    ], context(source))
    const direct = { kind: 'record' as const, collectionId: r.beds!, recordId: r.bed!, fieldId: r.places! }
    const query = querySchema.parse({
      collectionId: r.seeds,
      recordIds: [r.flowers],
      filters: [{ field: { fieldId: r.link }, op: 'eq', value: r.bed }],
      aggregates: [{ op: 'sum', key: 'total', field: { fieldId: r.number } }],
    })
    const value: WidgetFormulaBinding = {
      kind: 'formula',
      inputs: { all: direct, used: { kind: 'query', query, key: 'total' } },
      formula: { op: 'subtract', left: { op: 'input', name: 'all' }, right: { op: 'input', name: 'used' } },
    }
    const { refs: { widget } } = await changeWidgets([{
      op: 'create', sectionId: r.section, title: 'Свободные места', template: 'number', bindings: { value },
    }], context(source))
    const original = await capture(source)
    expect(original.data.widgets).toMatchObject([{ id: widget, bindings: { value } }])

    await withTemporaryDatabase(async (destination) => {
      await replace(destination, original.bytes)
      const read = () => readOverview({ pool: destination, sectionId: r.section })
      expect((await read()).items).toMatchObject([{
        id: widget, bindings: { value }, errors: {}, data: { value: { rows: [{ value: '12' }] } },
      }])
      expect((await capture(destination)).data.widgets).toEqual(original.data.widgets)

      const invalid = [
        { ...value.inputs, all: { ...direct, recordId: randomUUID() } },
        { ...value.inputs, used: { ...value.inputs.used, query: { ...query, recordIds: [randomUUID()] } } },
        {
          ...value.inputs,
          used: { ...value.inputs.used, query: { ...query, filters: [{ field: { fieldId: r.link }, op: 'eq', value: randomUUID() }] } },
        },
        { ...value.inputs, used: { kind: 'query', query: querySchema.parse({
          collectionId: r.foreign, aggregates: [{ op: 'count', key: 'total' }],
        }) } },
      ]
      for (const inputs of invalid) {
        const archive = structuredClone(original.data)
        archive.widgets[0].bindings.value.inputs = inputs
        await expect(replace(destination, await pack(archive))).rejects.toMatchObject({
          code: 'VALIDATION', message: expect.stringContaining('Виджет «Свободные места»'),
        })
      }
      expect((await read()).items).toMatchObject([{ id: widget, bindings: { value } }])
    })
  }))
