import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db } from '../../server/db'
import { changeGroups } from '../../server/db/schema'
import { applyPlan, describeCatalog, runQuery } from '../../server/engine'
import type { CellValue } from '../../shared/model'
import { evalTimeZone, ok, onlySectionChat, type DialogueScenario } from './dialogues'

export const formulaNow = new Date('2032-04-10T09:00:00Z')
const context = (pool: Pool) => ({ pool, now: formulaNow, timeZone: evalTimeZone, clientId: randomUUID(), source: 'Пример с формулами' })
const eur = (amount: string) => ({ amount, currency: 'EUR' })
const key = 'Исходная структура для проверки формул'

export async function setupFormulas(pool: Pool, same = false) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Конверты', ref: 'a' },
    { op: 'addField', collectionId: '$a', name: 'Название', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$a', fieldId: '$name' },
    { op: 'addField', collectionId: '$a', name: 'Предел', type: 'money', ref: 'cap' },
    { op: 'addField', collectionId: '$a', name: 'Использовано', type: 'money', ref: 'used' },
    { op: 'addField', collectionId: '$a', name: 'Доступно', type: 'money', ref: 'free' },
    { op: 'addField', collectionId: '$a', name: 'Коэффициент', type: 'decimal', ref: 'rate' },
    { op: 'createCollection', sectionId: '$section', name: 'Проекты', ref: 'b' },
    { op: 'addField', collectionId: '$b', name: 'Проект', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$b', fieldId: '$title' },
    { op: 'addField', collectionId: '$b', name: 'Конверт', type: 'link', targetCollectionId: '$a', ref: 'owner' },
    { op: 'createCollection', sectionId: '$section', name: 'История', ref: 'history' },
    { op: 'addField', collectionId: '$history', name: 'Дата', type: 'date', ref: 'oldDate' },
    { op: 'addField', collectionId: '$history', name: 'Количество', type: 'money', ref: 'oldAmount' },
    { op: 'addField', collectionId: '$history', name: 'Конверт', type: 'link', targetCollectionId: '$a', ref: 'oldLink' },
    { op: 'createCollection', sectionId: '$section', name: 'Изменения', ref: 'events' },
    { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$events', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$events', name: 'Начало серии', type: 'boolean', ref: 'marker' },
    { op: 'addField', collectionId: '$events', name: 'Конверт', type: 'link', targetCollectionId: '$a', ref: 'aLink' },
    { op: 'addField', collectionId: '$events', name: 'Проект', type: 'link', targetCollectionId: '$b', ref: 'bLink' },
    { op: 'createRecord', collectionId: '$a', ref: 'north',
      values: { $name: 'Север', $cap: eur('1200.00'), $used: eur(same ? '318.25' : '316.00'), $free: eur(same ? '881.75' : '884.00'), $rate: '2' } },
    { op: 'createRecord', collectionId: '$a', ref: 'south', values: { $name: 'Юг', $free: eur('611.50'), $rate: '3' } },
    { op: 'createRecord', collectionId: '$b', ref: 'project', values: { $title: 'Лён', $owner: '$north' } },
    { op: 'trackValue', fieldId: '$used', sourceCollectionId: '$history', dateFieldId: '$oldDate',
      linkFieldId: '$oldLink', valueFieldId: '$oldAmount', operation: 'add', ref: 'start' },
    { op: 'trackValue', fieldId: '$free', sourceCollectionId: '$events', dateFieldId: '$date',
      linkFieldId: '$aLink', valueFieldId: '$amount', operation: 'subtract', ref: 'base',
      parts: { names: ['Первая часть', 'Вторая часть'], rateFieldId: '$rate', divisor: '100', scale: 2 } },
    { op: 'addComputedField', collectionId: '$b', name: 'Итог', ref: 'sum', computed: {
      aggregate: 'sum', fieldId: '$amount', linkFieldId: '$bLink', sourceCollectionId: '$events',
      sinceLast: { dateFieldId: '$date', partitionFieldId: '$bLink', markerFieldId: '$marker', markerValue: true, orderWithinDate: true },
    } },
    { op: 'createRecord', collectionId: '$events', values: { $date: '2032-04-02', $bLink: '$project', $amount: eur('900') } },
    { op: 'createRecord', collectionId: '$events', ref: 'mark', values: {
      $date: '2032-04-06', $bLink: '$project', $amount: eur('318.25'), $marker: true,
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'actual', values: {
      $date: '2032-04-07', $aLink: '$south', $amount: eur('12.30'), $baseFirst: eur('1.23'), $baseSecond: eur('11.07'),
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'later', values: {
      $date: '2032-04-18', $aLink: '$north', $bLink: '$project', $amount: eur('140'), $baseEstimate: true,
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'last', values: {
      $date: '2032-05-18', $aLink: '$north', $bLink: '$project', $amount: eur('100'), $baseEstimate: true,
    } },
  ], { ...context(pool), source: key })
  await applyPlan([{
    op: 'markValue', fieldId: refs.free, recordId: refs.south, value: eur('611.50'), at: '2032-04-03T08:00:00Z',
  }], context(pool))
  return refs
}

export async function formulaRows(pool: Pool, ids: Record<string, string>, now = formulaNow) {
  async function read(table: string, names: string[]) {
    const { rows } = await runQuery({
      collectionId: ids[table], select: names.map(key => ({ key, field: { fieldId: ids[key] } })),
    }, { pool, now, timeZone: evalTimeZone })
    return (ref: string) => rows.find(row => row.id === ids[ref])!
  }
  const owner = await read('a', ['used', 'free'])
  const project = await read('b', ['sum'])
  const event = await read('events', ['baseFirst', 'baseSecond'])
  return { north: owner('north'), south: owner('south'), project: project('project'), later: event('later'), last: event('last') }
}

function amount(cell: CellValue | undefined) {
  return cell && typeof cell === 'object' && 'currency' in cell && cell.currency === 'EUR' ? cell.amount : undefined
}

export const formulaScenarios: DialogueScenario[] = [
  {
    name: 'Расчёт через обратную связь и прежний свод', dialogue: 'formula-linked', now: formulaNow,
    phrases: [
      'В конвертах «Использовано» бери из итога связанного проекта, без проекта оставляй пустым. «Доступно» считай как предел минус использовано, а когда данных не хватает, оставь прежний расчёт от отметки.',
      'Добавь в изменения за сегодня 25,10 евро по проекту «Лён» и конверту «Север». Разбивать на части не нужно.',
      'Сколько сейчас использовано и доступно в каждом конверте?',
    ],
    stepNames: ['Заменить оба расчёта', 'Учесть одно событие', 'Проверить итог'], readOnly: [2], stopOnFailure: true,
    setup: async pool => { await setupFormulas(pool) }, chatTarget: onlySectionChat,
    async verify(pool, index, turns, note) {
      const [group] = await db(pool).select().from(changeGroups).where(eq(changeGroups.source, key))
      const refs = group!.refs
      const { fields } = await describeCatalog({ pool })
      const used = fields.find(f => f.id === refs.used)?.computed
      const free = fields.find(f => f.id === refs.free)?.computed
      const rows = await formulaRows(pool, refs)
      const actual = index === 0 ? ['318.25', '881.75', '17.64', '14.84'] : ['343.35', '856.65', '17.13', '14.33']
      const values = [rows.north.used, rows.north.free, rows.later.baseFirst, rows.last.baseFirst].map(amount)
      note('Значения и две будущие оценки ' + values.join(' / '))
      ok(used && 'op' in used && free && 'op' in free, 'Оба исходных столбца должны стать формулами')
      ok(index !== 0 || turns[0]?.steps.filter(s => s.name === 'applyPlan' && s.ok).length === 1, 'Нужен один план')
      ok(values.every((value, i) => value === actual[i]) && amount(rows.project.sum) === actual[0], 'Расчёты и оценки должны совпасть')
      ok(rows.south.used === null && amount(rows.south.free) === '600.43', 'Нужен прежний расчёт без предела')
    },
  },
  {
    name: 'Доля готовности тиража', dialogue: 'formula-ratio', now: formulaNow,
    phrases: ['Добавь столбец с долей готовности тиража в процентах. Напечатано разделить на объём и умножить на сто, округли до десятой.'],
    stepNames: ['Вложенная формула с округлением'], readOnly: [], chatTarget: onlySectionChat,
    async setup(pool) {
      await applyPlan([
        { op: 'createSection', name: 'Печать', ref: 'section' },
        { op: 'createCollection', sectionId: '$section', name: 'Тиражи', ref: 'print' },
        { op: 'addField', collectionId: '$print', ref: 'all', name: 'Объём', type: 'integer', unit: 'шт.' },
        { op: 'addField', collectionId: '$print', ref: 'done', name: 'Напечатано', type: 'integer', unit: 'шт.' },
        { op: 'createRecord', collectionId: '$print', values: { $all: 19, $done: 7 } },
      ], context(pool))
    },
    async verify(pool, _index, _turns, note) {
      const { fields } = await describeCatalog({ pool })
      const calculated = fields.filter(f => f.computed)
      ok(calculated.length === 1 && calculated[0], 'Нужен один вычисляемый столбец')
      const { collectionId, id } = calculated[0]
      const { rows } = await runQuery({ collectionId, select: [{ key: 'ratio', field: { fieldId: id } }] }, context(pool))
      note('Готовность ' + rows[0]?.ratio)
      ok(rows[0]?.ratio === '36.8', 'Неверная доля тиража')
    },
  },
]
