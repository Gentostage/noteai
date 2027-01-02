import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { applyPlan, changeWidgets, describeCatalog, saveChart, undoGroup } from '../server/engine'
import { previewFieldConversion } from '../server/engine/field-conversion/preview'
import type { FieldConversionRequest } from '../shared/field-conversion'
import { querySchema } from '../shared/query'
import type { WidgetInput } from '../shared/widgets'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест смены вида столбца' })

async function fixture(name: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Шаблоны', ref: 'templates' },
    { op: 'addField', collectionId: '$templates', name: 'Имя', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$templates', fieldId: '$title' },
    { op: 'createRecord', collectionId: '$templates', ref: 'template', values: { $title: 'Калибровка' } },
    { op: 'createCollection', sectionId: '$section', name: 'Замеры', ref: 'measurements' },
    { op: 'addField', collectionId: '$measurements', name: 'Шаблон', type: 'link', targetCollectionId: '$templates', ref: 'link' },
    { op: 'addField', collectionId: '$measurements', name: 'Количество', type: 'integer', ref: 'amount' },
    { op: 'addField', collectionId: '$measurements', name: 'Дата замера', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$measurements', name: 'Контроль', type: 'boolean', ref: 'flag' },
    { op: 'addField', collectionId: '$measurements', name: 'Метод', type: 'text', ref: 'method' },
    { op: 'createRecord', collectionId: '$measurements', ref: 'first',
      values: { $link: '$template', $amount: 3, $date: '2026-03-04', $flag: true, $method: 'Ручной' } },
  ], context())
  const r = refs as Record<'section' | 'templates' | 'template' | 'title' | 'measurements'
    | 'link' | 'amount' | 'date' | 'flag' | 'method' | 'first', string>
  const preview = (fieldId: string, type: FieldConversionRequest['type'], options: Partial<FieldConversionRequest> = {}) =>
    previewFieldConversion({ sectionId: r.section, collectionId: r.measurements, fieldId, type, ...options }, { pool })
  return { r, preview }
}

function record(collectionId: string, recordId: string, fieldId: string): WidgetInput {
  return { kind: 'record', collectionId, recordId, fieldId }
}

function formula(input: WidgetInput) {
  return { kind: 'formula', inputs: { input }, formula: { op: 'input', name: 'input' } }
}

it('разрешает перевод целого в десятичное для суммы, карточки и обеих целей', async () => {
  const { r, preview } = await fixture('Совместимые числа')
  const input = record(r.measurements, r.first, r.amount)
  await applyPlan([
    { op: 'setEvent', collectionId: r.measurements, event: { dateFieldId: r.date, valueFieldId: r.amount } },
    { op: 'addComputedField', collectionId: r.templates, name: 'Сумма замеров',
      computed: { sourceCollectionId: r.measurements, linkFieldId: r.link, aggregate: 'sum', fieldId: r.amount } },
    { op: 'createGoal', name: 'Норма за месяц', direction: 'atLeast', period: 'month', target: '10',
      query: { collectionId: r.measurements, aggregate: 'sum', fieldId: r.amount } },
    { op: 'createGoal', name: 'Текущая норма', sectionId: r.section, direction: 'atLeast', period: 'all', target: '10',
      query: { kind: 'current', binding: formula(input) } },
  ], context())
  await changeWidgets([{
    op: 'create', sectionId: r.section, title: 'Размер замера', template: 'number', bindings: { value: input },
  }], context())
  const result = await preview(r.amount, 'decimal')
  expect(result.reason).toBeUndefined()
  expect(result.converted).toBe(1)
})

it.each(['запись', 'формула', 'запрос'] as const)('называет карточку с несовместимым входом — %s', async (kind) => {
  const { r, preview } = await fixture('Вход карточки ' + kind)
  const input = record(r.measurements, r.first, r.amount)
  const inputs = {
    'запись': input,
    'формула': formula(input),
    'запрос': { kind: 'query', query: querySchema.parse({ collectionId: r.measurements,
      aggregates: [{ key: 'total', op: 'sum', field: { fieldId: r.amount } }] }) },
  }
  await changeWidgets([{
    op: 'create', sectionId: r.section, title: 'Размер замера', template: 'number', bindings: { value: inputs[kind] },
  }], context())
  expect((await preview(r.amount, 'text')).reason).toContain('Карточка «Размер замера»')
})

it.each([false, true])('защищает единицу цели после перевода показателя в деньги (%s)', async (current) => {
  const { r, preview } = await fixture('Число цели ' + current)
  await applyPlan([{
    op: 'createGoal', name: 'Контрольный результат', sectionId: r.section, direction: 'atLeast', period: 'all', target: '10',
    query: current ? { kind: 'current', binding: formula(record(r.measurements, r.first, r.amount)) }
      : { collectionId: r.measurements, aggregate: 'sum', fieldId: r.amount },
  }], context())
  expect((await preview(r.amount, 'money', { currency: 'EUR' })).reason).toContain('Цель «Контрольный результат»')
})

it('сохраняет роль названия, назначение даты и исключение из итогов', async () => {
  const { r, preview } = await fixture('Назначения столбцов')
  await applyPlan([
    { op: 'setEvent', collectionId: r.measurements, event: { dateFieldId: r.date } },
    { op: 'setExclusionField', collectionId: r.measurements, fieldId: r.flag },
  ], context())
  expect((await preview(r.date, 'text')).reason).toContain('для даты события в таблице «Замеры»')
  expect((await preview(r.date, 'datetime')).reason).toBeUndefined()
  expect((await preview(r.flag, 'text')).reason).toContain('Исключение из итогов')
  const result = await preview(r.title, 'link', { collectionId: r.templates, targetCollectionId: null })
  expect(result.reason).toContain('Название записи')
})

it('учитывает отбор через ссылку и отдельный столбец группировки', async () => {
  const { r, preview } = await fixture('Порядок отбора')
  await applyPlan([{
    op: 'saveTableFilter', collectionId: r.measurements, name: 'Ручные замеры', groupBy: r.flag,
    filter: [{ op: 'contains', value: 'Калибр', field: { fieldId: r.title, via: r.link } }],
  }], context())
  expect((await preview(r.link, 'text')).reason).toContain('Отбор «Ручные замеры»')
  expect((await preview(r.flag, 'text')).reason).toContain('Отбор «Ручные замеры»')
})

it('сохраняет настройку строк и тип сохранённого вычисляемого результата', async () => {
  const { r, preview } = await fixture('Строки и формулы')
  await applyPlan([
    { op: 'setInside', fieldId: r.link, expectedVersion: 1, inside: { orderFieldId: r.amount } },
    { op: 'setFormula', collectionId: r.measurements, name: 'Двойной замер',
      formula: { op: 'multiply', left: { op: 'field', fieldId: r.amount }, right: { op: 'value', value: 2 } } },
  ], context())
  expect((await preview(r.link, 'text')).reason).toContain('Для строк внутри записи')
  expect((await preview(r.amount, 'decimal')).reason).toContain('порядка')
  await applyPlan([{ op: 'setInside', fieldId: r.link, expectedVersion: 2, inside: null }], context())
  expect((await preview(r.amount, 'text')).reason).toContain('Расчёт «Двойной замер»')
  await applyPlan([{
    op: 'addComputedField', collectionId: r.templates, name: 'Меньший замер',
    computed: { sourceCollectionId: r.measurements, linkFieldId: r.link, aggregate: 'min', fieldId: r.amount },
  }], context())
  expect((await preview(r.amount, 'decimal')).reason).toContain('Расчёт «Меньший замер»')
})

it('проверяет запрос таблицы при переводе в ссылку до создания таблицы назначения', async () => {
  const { r, preview } = await fixture('Ссылка при просмотре')
  await saveChart({
    sectionId: r.section, title: 'Порядок замеров', type: 'table',
    query: { collectionId: r.measurements, select: [{ key: 'method', field: { fieldId: r.method } }] },
  }, context())
  const result = await preview(r.method, 'link', { targetCollectionId: null })
  expect(result.reason).toBeUndefined()
  expect(result.created).toEqual(['Ручной'])
})

it('сохраняет числовую ось отдельного графика', async () => {
  const { r, preview } = await fixture('Ось графика')
  await saveChart({
    sectionId: r.section, title: 'График замеров', type: 'bar',
    query: { collectionId: r.measurements, select: [{ key: 'amount', field: { fieldId: r.amount } }] },
  }, context())
  expect((await preview(r.amount, 'decimal')).reason).toBeUndefined()
  expect((await preview(r.amount, 'text')).reason).toContain('График замеров')
})

it.each([
  ['удаления отбора', true, false],
  ['правки условия', false, false],
  ['правки группировки', false, true],
] as const)('отклоняет отмену %s после несовместимой смены вида', async (name, archived, grouping) => {
  const { r, preview } = await fixture('Отмена ' + name)
  const original = {
    op: 'saveTableFilter', collectionId: r.measurements, name: 'Пробный отбор',
    groupBy: grouping ? r.flag : null,
    filter: grouping ? [] : [{ op: 'contains', value: 'Ручной', field: { fieldId: r.method } }],
  } as const
  await applyPlan([original], context())
  const read = async () => (await describeCatalog({ pool, sectionId: r.section })).tableFilters ?? []
  const [saved] = await read()
  const change = await applyPlan(archived
    ? [{ op: 'archiveTableFilter', filterId: saved!.id, expectedVersion: saved!.version }]
    : [{ ...original, filterId: saved!.id, expectedVersion: saved!.version, groupBy: null, filter: [] }], context())
  const fieldId = grouping ? r.flag : r.method
  const type = grouping ? 'text' : 'integer'
  const { revision, expectedVersion, reason } = await preview(fieldId, type)
  expect(reason).toBeUndefined()
  await applyPlan([{ op: 'convertField', sectionId: r.section, collectionId: r.measurements, fieldId, type, revision, expectedVersion }], context())
  const after = await read()
  await expect(undoGroup(change.groupId, context())).rejects.toMatchObject({
    code: 'CONFLICT', message: expect.stringContaining('Пробный отбор'),
  })
  expect(await read()).toEqual(after)
})

it('возвращает отбор по удалённой записи и временно скрывает его при архивном поле группировки', async () => {
  const { r } = await fixture('Исторический отбор')
  const { refs: { spare } } = await applyPlan([
    { op: 'createRecord', collectionId: r.templates, ref: 'spare', values: { [r.title]: 'Проба' } },
  ], context())
  const filter = [{ op: 'in', field: { fieldId: r.link }, values: [spare] }]
  await applyPlan([{
    op: 'saveTableFilter', collectionId: r.measurements, name: 'По удалённому образцу', groupBy: r.flag, filter,
  }], context())
  const read = async () => (await describeCatalog({ pool, sectionId: r.section })).tableFilters
  const [saved] = (await read())!
  const removed = await applyPlan([{ op: 'archiveTableFilter', filterId: saved!.id, expectedVersion: 1 }], context())
  await applyPlan([{ op: 'deleteRecord', collectionId: r.templates, recordId: spare, expectedVersion: 1 }], context())
  const field = await applyPlan([{ op: 'archiveField', fieldId: r.flag, expectedVersion: 1 }], context())
  await undoGroup(removed.groupId, context())
  expect(await read()).toEqual([])
  await undoGroup(field.groupId, context())
  expect(await read()).toMatchObject([{ id: saved!.id, groupBy: r.flag, filter }])
})

it('не возвращает условие с прежним ID после смены таблицы назначения ссылки', async () => {
  const { r, preview } = await fixture('Таблица назначения отбора')
  await applyPlan([{
    op: 'saveTableFilter', collectionId: r.measurements, name: 'Прежний шаблон', groupBy: null,
    filter: [{ op: 'in', field: { fieldId: r.link }, values: [r.template] }],
  }], context())
  const [saved] = (await describeCatalog({ pool, sectionId: r.section })).tableFilters!
  const archived = await applyPlan([{ op: 'archiveTableFilter', filterId: saved!.id, expectedVersion: 1 }], context())
  for (const [type, destination] of [['text', {}], ['link', { targetCollectionId: null }]] as const) {
    const { revision, expectedVersion, reason } = await preview(r.link, type, destination)
    expect(reason).toBeUndefined()
    await applyPlan([{
      op: 'convertField', sectionId: r.section, collectionId: r.measurements, fieldId: r.link,
      type, ...destination, revision, expectedVersion,
    }], context())
  }
  await expect(undoGroup(archived.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect((await describeCatalog({ pool, sectionId: r.section })).tableFilters).toEqual([])
})

it('защищает ссылку исполнения, которая нужна архивному сроку', async () => {
  const { r, preview } = await fixture('Архив обязательства')
  const { refs: { plan } } = await applyPlan([
    { op: 'setEvent', collectionId: r.measurements, event: { dateFieldId: r.date, valueFieldId: r.amount } },
    { op: 'createCollection', sectionId: r.section, name: 'Калибровки к сроку', ref: 'plan' },
    { op: 'addField', collectionId: '$plan', name: 'Срок', type: 'date', ref: 'due' },
    { op: 'addField', collectionId: '$plan', name: 'Норма', type: 'integer', ref: 'norm' },
    { op: 'addField', collectionId: '$plan', name: 'Объект', type: 'link', targetCollectionId: r.templates, ref: 'place' },
    { op: 'setEvent', collectionId: '$plan', event: { dateFieldId: '$due', valueFieldId: '$norm',
      obligation: { linkFieldId: r.link, objectFieldId: '$place' } } },
  ], context())
  await applyPlan([{ op: 'archiveCollection', collectionId: plan }], context())
  const catalog = () => describeCatalog({ pool, sectionId: r.section })
  expect((await catalog()).collections.some(({ id }) => id === plan)).toBe(false)
  const { revision, expectedVersion, reason } = await preview(r.link, 'text')
  expect(reason).toContain('сроков и исполнений в таблице «Калибровки к сроку»')
  await expect(applyPlan([{
    op: 'convertField', sectionId: r.section, collectionId: r.measurements, fieldId: r.link, type: 'text', revision, expectedVersion,
  }], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  expect((await catalog()).fields.find(({ id }) => id === r.link)?.type).toBe('link')
})
