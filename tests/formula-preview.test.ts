import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { beforeAll, expect, it, vi } from 'vitest'
import type { FormulaDocument } from '../shared/formula-text/types'
import { widgetCell } from '../shared/widgets'
import { applyPlan, changeWidgets, listWidgets, readOverview, undoGroup } from '../server/engine'
import { previewFormula } from '../server/engine/formula-preview'
import { searchFormulaRecords } from '../server/engine/formula-records'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const ctx = () => ({
  pool, timeZone: 'Europe/Moscow', currency: 'RUB', now: new Date('2031-04-04T10:00:00Z'),
  clientId: randomUUID(), source: 'Ручная настройка',
})
let ids: Record<string, string>
const doc = (text: string): FormulaDocument => ({ text, refs: [] })
const money = (amount: string) => ({ amount, currency: 'RUB' })

beforeAll(async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Станки', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Имя', type: 'text', ref: 'title' },
    { op: 'addField', collectionId: '$t', name: 'Метка', type: 'text', ref: 'label' },
    { op: 'setTitleField', collectionId: '$t', fieldId: '$title' },
    { op: 'addField', collectionId: '$t', name: 'Цена', type: 'money', ref: 'cost' },
    { op: 'createRecord', collectionId: '$t', ref: 'first', values: { $title: 'Круг', $label: 'Синий', $cost: money('10') } },
    { op: 'createRecord', collectionId: '$t', ref: 'second', values: { $title: 'Круг', $label: 'Зелёный', $cost: money('15') } },
    { op: 'createRecord', collectionId: '$t', ref: 'third', values: { $title: 'Овал', $label: 'Синий', $cost: money('11') } },
    { op: 'createCollection', sectionId: '$s', name: 'Партии', ref: 'b' },
    { op: 'addField', collectionId: '$b', name: 'Когда', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$b', name: 'Станок', type: 'link', targetCollectionId: '$t', ref: 'machine' },
    { op: 'addField', collectionId: '$b', name: 'Размер', type: 'decimal', ref: 'size', unit: 'м' },
    { op: 'createRecord', collectionId: '$b', values: { $day: '2031-04-02', $machine: '$third', $size: '12' } },
    { op: 'createRecord', collectionId: '$b', values: { $day: '2031-03-29', $machine: '$first', $size: '6' } },
    { op: 'createSection', name: 'Соседний', ref: 'other' },
    { op: 'createCollection', sectionId: '$other', name: 'Чужая', ref: 'otherTable' },
  ], ctx())
  ids = refs
})

it('разрешает имена одним пакетом, не подставляет первый из дублей и ограничивает поиск разделом', async () => {
  const sectionId = ids.s!
  const search = { sectionId, collectionId: ids.t, term: 'ру' }
  const { records } = await searchFormulaRecords(search, pool)
  expect(records.map(r => r.detail).sort()).toEqual(['Зелёный', 'Синий'])
  await expect(searchFormulaRecords({ ...search, collectionId: ids.otherTable }, pool)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  const document = doc('Станки.Круг.Цена + Станки.Овал.Цена')
  const ask = () => previewFormula({ sectionId, document }, ctx())
  const duplicate = await ask()
  expect(duplicate.problem).toMatchObject({ from: 7, to: 11 })
  expect(duplicate.problem?.choices).toHaveLength(2)
  document.refs.push({ kind: 'record', id: ids.second!, from: 7, to: 11 })
  const calls = vi.spyOn(Client.prototype, 'query')
  try {
    const chosen = await ask()
    expect(chosen.result).toMatch(/26.+₽/u)
    expect(calls.mock.calls.filter(([q]) => JSON.stringify(q).includes('as pos\\n'))).toHaveLength(1)
  }
  finally { calls.mockRestore() }
  document.refs[0]!.id = ids.otherTable!
  expect((await ask()).problem).toBeDefined()
  expect((await previewFormula({ sectionId: ids.other, document: doc('Станки.Овал.Цена') }, ctx())).problem).toBeDefined()
})

it('просмотр не пишет, сохраняет обычный итог с периодом, меняет его с формулой за одну версию и отменяет', async () => {
  const sectionId = ids.s!
  const count = () => pool.query('select (select count(*) from app.widgets) as cards, count(*) as groups from app.change_groups')
    .then(({ rows }) => rows[0])
  const before = await count()
  const draft = await previewFormula({
    sectionId, document: doc('СУММ(Партии.Размер; этот месяц; Станок = Овал)'), widget: { title: 'Показатель' },
  }, ctx())
  expect(draft.problem).toBeUndefined()
  expect(draft.result).toMatch(/12.+м/u)
  expect(draft.widget?.settings?.number?.period).toBe('month')
  expect(draft.command).toMatchObject({ op: 'create', bindings: { value: { kind: 'query' } } })
  expect(await count()).toEqual(before)
  const request = ctx()
  const inserted = await changeWidgets([draft.command], request)
  expect((await changeWidgets([draft.command], request)).groupId).toBe(inserted.groupId)
  const widget = { title: 'Показатель', widgetId: inserted.refs.widget!, expectedVersion: 1 }
  const opened = await previewFormula({ sectionId, widget }, ctx())
  expect(opened.document?.text).toContain('Овал')
  expect(opened.command).toBeUndefined()
  const adjusted = await previewFormula({ sectionId, widget: { ...widget, number: { period: 'all' } }, document: opened.document }, ctx())
  expect(adjusted.document?.text).not.toContain('этот месяц')
  const edit = await previewFormula({ sectionId, widget: { ...widget, baseNumber: { period: 'all' }, limit: '3,5' },
    document: { ...adjusted.document, text: adjusted.document!.text + ' / 12' } }, ctx())
  expect(edit.result).toMatch(/^1.+м/u)
  expect(edit.widget?.settings?.number).toBeUndefined()
  expect(edit.widget?.calculations?.limit?.rows[0]?.label).toBe('Цель')
  expect(edit.widget?.calculations?.value?.rows[0]).toMatchObject({ label: 'Партии', field: 'Сумма · Размер' })
  const changed = await changeWidgets([edit.command], ctx())
  const [shown] = (await readOverview({ ...ctx(), sectionId })).items
  expect(widgetCell(shown!, 'value')?.value).toBe('1')
  await expect(previewFormula({ sectionId, widget }, ctx())).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(changeWidgets([edit.command], ctx())).rejects.toMatchObject({ code: 'CONFLICT' })
  await undoGroup(changed.groupId!, ctx())
  expect((await listWidgets({ sectionId, pool }))[0]?.bindings).toEqual(draft.widget?.bindings)
})

it('подставляет валюту из профиля и восстанавливает имена входов после переименования', async () => {
  const sectionId = ids.s!
  const draft = await previewFormula({ sectionId, document: doc('Станки.Овал.Цена + 500'), widget: { title: 'Расчёт', limit: '1000' } }, ctx())
  expect(draft.document?.text).toContain('500 RUB')
  expect(draft.result).toMatch(/^511.+₽/u)
  const { refs } = await changeWidgets([draft.command], ctx())
  await applyPlan([
    { op: 'renameField', fieldId: ids.cost, name: 'Цена (шт.)' },
    { op: 'updateRecord', collectionId: ids.t, recordId: ids.third, expectedVersion: 1, values: { [ids.title!]: 'Сфера' } },
  ], ctx())
  const widget = { widgetId: refs.widget, expectedVersion: 1, title: 'Расчёт' }
  const reopened = await previewFormula({ sectionId, widget }, ctx())
  expect(reopened.document?.text).toContain('Сфера.[Цена (шт.)]')
  expect(reopened.result).toBe(draft.result)
  expect(reopened.command).toBeUndefined()
  const without = await previewFormula({ sectionId, document: reopened.document, widget: { ...widget, limit: '' } }, ctx())
  expect(without.widget?.bindings.limit).toBeUndefined()
  expect(without.command?.op).toBe('edit')
  expect((await previewFormula({ sectionId, document: doc('1 / 0') }, ctx())).problem?.message).toContain('Деление на ноль')
})
