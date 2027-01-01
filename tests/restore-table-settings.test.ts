import { expect, it } from 'vitest'
import { boardColors } from '../shared/boards'
import { applyPlan, describeCatalog } from '../server/engine'
import { capture, context, pack, privateStore, replace } from './restore-fixture'
import { withTemporaryDatabase } from './temp-db'

privateStore()

it('возвращает вид таблицы из ZIP и проверяет владельцев полей и значений до замены данных', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs: r } = await applyPlan([
      { op: 'createSection', name: 'Формы', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Образцы', ref: 'c' },
      { op: 'addField', collectionId: '$c', name: 'Название', type: 'text', ref: 'title' },
      { op: 'addField', collectionId: '$c', name: 'Цвет', type: 'choice', ref: 'kind' },
      { op: 'addField', collectionId: '$c', name: 'Дата', type: 'date', ref: 'date' },
      { op: 'addOption', fieldId: '$kind', name: 'Тёмный', ref: 'dark', color: 'purple' },
      { op: 'addOption', fieldId: '$kind', name: 'Светлый', ref: 'light', color: 'gray' },
      { op: 'createSection', name: 'Другая область', ref: 'other' },
      { op: 'createCollection', sectionId: '$other', name: 'Фигуры', ref: 'foreign' },
      { op: 'addField', collectionId: '$foreign', name: 'Вид', type: 'choice', ref: 'type' },
      { op: 'addOption', fieldId: '$type', name: 'Круг', ref: 'circle' },
    ], context(pool))
    const columns = [{ fieldId: r.title, width: 225 }, { fieldId: r.date, hidden: true }, { fieldId: r.kind }]
    const filter = [{ op: 'in', field: { fieldId: r.kind }, values: [r.dark], empty: true }]
    await applyPlan([
      { op: 'setColumns', collectionId: r.c, expectedVersion: 1, columns },
      { op: 'saveTableFilter', collectionId: r.c, name: 'Пробный', groupBy: r.date, filter },
      { op: 'archiveOption', optionId: r.dark },
    ], context(pool))
    const snapshot = await capture(pool)
    await withTemporaryDatabase(async (target) => {
      await replace(target, snapshot.bytes)
      const catalog = await describeCatalog({ pool: target })
      expect(catalog.collections.find(item => item.id === r.c)?.columns).toEqual(columns)
      expect(catalog.tableFilters).toMatchObject([{ filter, name: 'Пробный', groupBy: r.date }])
      expect(catalog.options.find(item => item.id === r.light)?.color).toBe('gray')
      expect((await capture(target)).data).toEqual({ ...snapshot.data, exportedAt: expect.any(String) })
      for (const change of ['columns', 'field', 'value', 'group']) {
        const bad = structuredClone(snapshot.data)
        const view = bad.tableFilters[0]
        if (change === 'columns') bad.collections[0].columns[1].fieldId = r.type
        if (change === 'field') view.filter[0].field.fieldId = r.type
        if (change === 'value') view.filter[0].values[0] = r.circle
        if (change === 'group') view.groupBy = r.type
        await expect(replace(target, await pack(bad, snapshot.parts))).rejects.toMatchObject({ code: 'VALIDATION' })
      }
      expect(await describeCatalog({ pool: target })).toEqual(catalog)
    })

    await applyPlan([{ op: 'archiveField', fieldId: r.date }], context(pool))
    const hidden = await capture(pool)
    await replace(pool, hidden.bytes)
    expect((await describeCatalog({ pool })).tableFilters).toEqual([])
    expect((await capture(pool)).data.tableFilters).toEqual(snapshot.data.tableFilters)

    const old = snapshot.data
    delete old.tableFilters
    for (const table of old.collections) delete table.columns
    for (const option of old.options) delete option.color
    old.options.reverse()
    await expect(replace(pool, await pack(old, snapshot.parts))).rejects.toMatchObject({ code: 'VALIDATION' })
    for (const formatVersion of [1, 2, 3]) {
      await replace(pool, await pack({ ...old, formatVersion }, snapshot.parts))
      const catalog = await describeCatalog({ pool })
      expect(catalog.collections.find(item => item.id === r.c)?.columns).toBeNull()
      expect(catalog.tableFilters).toEqual([])
      expect((await capture(pool)).data.options).toMatchObject([
        { id: r.dark, color: boardColors[0] }, { id: r.light, color: boardColors[1] }, { id: r.circle, color: boardColors[0] },
      ])
    }
  }))

it('читает свои отборы после преобразования поля в формулу и удаления цели ссылки', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs: r } = await applyPlan([
      { op: 'createSection', name: 'Подборка', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Материалы', ref: 'c' },
      { op: 'addField', collectionId: '$c', name: 'Количество', type: 'decimal', ref: 'amount' },
      { op: 'addField', collectionId: '$c', name: 'Образец', type: 'link', targetCollectionId: '$c', ref: 'owner' },
      { op: 'createRecord', collectionId: '$c', values: {}, ref: 'record' },
    ], context(pool))
    const link = [{ op: 'in', field: { fieldId: r.owner }, values: [r.record] }]
    await applyPlan([
      { op: 'saveTableFilter', collectionId: r.c, name: 'Количество', groupBy: null,
        filter: [{ op: 'range', field: { fieldId: r.amount }, from: '2' }] },
      { op: 'saveTableFilter', collectionId: r.c, name: 'По образцу', groupBy: null, filter: link },
      { op: 'setFormula', fieldId: r.amount, expectedVersion: 1, formula: { op: 'value', value: '10' } },
      { op: 'deleteRecord', collectionId: r.c, recordId: r.record, expectedVersion: 1 },
    ], context(pool))
    const snapshot = await capture(pool)
    await replace(pool, snapshot.bytes)
    expect((await capture(pool)).data.tableFilters).toEqual(snapshot.data.tableFilters)
    const { tableFilters } = await describeCatalog({ pool })
    expect(tableFilters).toMatchObject([{ name: 'По образцу', filter: link }])
    const view = tableFilters![0]!
    await applyPlan([{ op: 'saveTableFilter', collectionId: r.c, name: 'Без образца', groupBy: null, filter: link,
      filterId: view.id, expectedVersion: view.version }], context(pool))
    expect((await describeCatalog({ pool })).tableFilters).toMatchObject([{ name: 'Без образца', filter: link }])
  }))
