import { expect, it } from 'vitest'
import type { RollupField } from '../shared/commands'
import { formulaLookups, parseColumnFormula } from '../shared/formula-text/parse'
import { printColumnFormula } from '../shared/formula-text/print'
import { formulaCompletions } from '../shared/formula-text/scope'
import { FormulaTextError, type ColumnExpression, type FormulaDocument, type FormulaProblem, type FormulaScope } from '../shared/formula-text/types'
import type { CollectionMeta, FieldMeta } from '../shared/model'

const entity = { position: 0, version: 1, archived: false }
const collection = (id: string, name: string, sectionId = 'section'): CollectionMeta => ({ ...entity, id, name, sectionId, titleFieldId: null })
const accounts = collection('accounts', 'Счета')
const prices = collection('prices', 'Расценки')
const payments = { ...collection('payments', 'Платежи'), event: { dateFieldId: 'paymentDate' } }
const foreign = collection('foreign', 'Закрытая', 'foreign-section')
const field = (id: string, name: string, type: FieldMeta['type'], owner = accounts, extras: Partial<FieldMeta> = {}): FieldMeta => ({
  ...entity, id, name, type, collectionId: owner.id, unit: null, targetCollectionId: null,
  aggregates: type === 'decimal' || type === 'money' ? ['sum', 'avg', 'min', 'max', 'count'] : ['count'],
  ...extras,
})
const value = (amount: number | { amount: string, currency: string }, unit?: string) => ({
  op: 'value' as const, value: amount, ...(unit && { unit }),
})
const price = field('price', 'Цена', 'money')
const quantity = field('quantity', 'Количество', 'integer')
const weight = field('weight', 'Вес', 'decimal', accounts, { unit: 'кг' })
const toPrices = field('toPrices', 'Поставщик', 'link', accounts, { targetCollectionId: prices.id })
const toForeign = field('toForeign', 'Чужая ссылка', 'link', accounts, { targetCollectionId: foreign.id })
const discount = field('discount', 'Скидка', 'decimal', prices)
const sum = field('sum', 'Сумма', 'money', payments)
const date = field('paymentDate', 'Дата', 'date', payments)
const status = field('status', 'Статус', 'choice', payments)
const toSupplier = field('toSupplier', 'Поставщик', 'link', payments, { targetCollectionId: prices.id })
const paid = { ...entity, id: 'paid', fieldId: status.id, name: 'Проведён' }
const recipient = field('recipient', 'Получатель', 'link', payments, { targetCollectionId: accounts.id })
const payer = field('payer', 'Плательщик', 'link', payments, { targetCollectionId: accounts.id })
const sawmill = { id: 'sawmill', collectionId: prices.id, name: 'Лесной двор' }
const privateField = field('secret', 'Особое значение', 'money', foreign)
const scope: FormulaScope = {
  catalog: {
    collections: [accounts, prices, payments, foreign],
    fields: [price, quantity, weight, toPrices, toForeign, discount, sum, date, recipient, status, toSupplier, privateField],
    options: [paid],
  },
  records: [sawmill], sectionId: accounts.sectionId, collectionId: accounts.id, currency: 'RUB',
}
const more = (...fields: FieldMeta[]): FormulaScope => ({ ...scope, catalog: { ...scope.catalog, fields: [...scope.catalog.fields, ...fields] } })
const doc = (text: string): FormulaDocument => ({ text, refs: [] })
const parse = (text: string, context = scope) => parseColumnFormula(doc(text), context)
const savedRollup = (extras: Partial<RollupField> = {}): RollupField => ({
  sourceCollectionId: payments.id, linkFieldId: recipient.id, fieldId: sum.id, aggregate: 'sum', filters: [], timeline: 'current', ...extras,
})

function problem(run: () => unknown): FormulaProblem {
  try { run() }
  catch (error) {
    if (error instanceof FormulaTextError) return error.problem
    throw error
  }
  throw new Error('Ожидалась ошибка формулы')
}

it('пишет столбцы текущей и связанной записи в прежнее дерево', () => {
  const parsed = parse('ОКРУГЛ(Цена * (Количество - Поставщик.Скидка); 2)')
  expect(parsed).toEqual({ formula: {
    op: 'round', scale: 2, value: {
      op: 'multiply', left: { op: 'field', fieldId: price.id }, right: {
        op: 'subtract', left: { op: 'field', fieldId: quantity.id },
        right: { op: 'field', fieldId: discount.id, via: toPrices.id },
      },
    },
  } })
  expect(printColumnFormula(parsed, scope).text).toBe('ОКРУГЛ(Цена * (Количество - Поставщик.Скидка); 2)')
  expect(parseColumnFormula(printColumnFormula(parsed, scope), scope)).toEqual(parsed)
  expect(parse('ЕСЛИПУСТО(Вес; 2)').formula).toEqual({ op: 'firstOf', items: [{ op: 'field', fieldId: weight.id }, value(2, 'кг')] })
  expect(parse('Цена + 100').formula).toEqual({
    op: 'add', left: { op: 'field', fieldId: price.id }, right: value({ amount: '100', currency: 'RUB' }),
  })
})

it('собирает связанные итоги с общим периодом и сравнениями, возвращает поиск записи', () => {
  const text = 'СУММ(Платежи.Сумма; этот месяц; Статус = Проведён; Поставщик = Лесной двор) + 10'
  const parsed = parse(text)
  expect(parsed).toEqual({
    formula: { op: 'add', left: { op: 'field', fieldId: '$rollup1' }, right: value({ amount: '10', currency: 'RUB' }) },
    rollups: { rollup1: savedRollup({ filters: [
      { field: { fieldId: date.id }, op: 'inDateRange', value: { kind: 'thisMonth' } },
      { field: { fieldId: status.id }, op: 'eq', value: paid.id },
      { field: { fieldId: toSupplier.id }, op: 'eq', value: sawmill.id },
    ] }) },
  })
  expect(formulaLookups(doc(text), { ...scope, records: [] })).toEqual([{ collectionId: prices.id, name: sawmill.name }])
  const printed = printColumnFormula(parsed, scope)
  expect(printed.text).toBe(text.replace(' + 10', ' + 10 RUB'))
  expect(formulaLookups(printed, { ...scope, records: [] })).toEqual([{ collectionId: prices.id, name: sawmill.name, id: sawmill.id }])
  expect(parseColumnFormula(printed, scope)).toEqual(parsed)
  const repeated = parse('КОЛИЧЕСТВО(Платежи) + КОЛИЧЕСТВО(Платежи)')
  expect(repeated).toEqual({
    formula: { op: 'add', left: { op: 'field', fieldId: '$rollup1' }, right: { op: 'field', fieldId: '$rollup1' } },
    rollups: { rollup1: {
      sourceCollectionId: payments.id, linkFieldId: recipient.id, aggregate: 'count', filters: [], timeline: 'current',
    } },
  })
})

it('просит однозначно выбрать входящую связь и печатает её по ID после переименования', () => {
  const context = more(payer)
  const text = 'СУММ(Платежи.Сумма)'
  const issue = problem(() => parse(text, context))
  expect(text.slice(issue.from, issue.to)).toBe('Платежи')
  expect(issue.choices).toMatchObject([
    { label: recipient.name, insert: payments.name, ref: { kind: 'link', id: recipient.id } },
    { label: payer.name, insert: payments.name, ref: { kind: 'link', id: payer.id } },
  ])
  const picked = parseColumnFormula({ text, refs: [{ from: issue.from, to: issue.to, ...issue.choices![1]!.ref! }] }, context)
  expect(picked.rollups?.rollup1?.linkFieldId).toBe(payer.id)
  const printed = printColumnFormula(picked, context)
  expect(printed.text).toBe('СУММ(Платежи @ Плательщик.Сумма)')
  expect(parseColumnFormula(printed, context)).toEqual(picked)
  const renamed = more({ ...payer, name: 'Источник @ счёт' })
  expect(parseColumnFormula(printed, renamed)).toEqual(picked)
  expect(printColumnFormula(picked, renamed).text).toBe('СУММ(Платежи @ [Источник @ счёт].Сумма)')
  expect(parse('СУММ(Платежи @ Получатель.Сумма)', context).rollups?.rollup1?.linkFieldId).toBe(recipient.id)
})

it('не меняет связь молча, когда у прежней таблицы появилась ещё одна', () => {
  const original = parse('СУММ(Платежи.Сумма)')
  const printed = printColumnFormula(original, scope)
  expect(printed.refs.find(ref => ref.kind === 'link')).toMatchObject({ id: recipient.id })
  expect(parseColumnFormula(printed, more(payer))).toEqual(original)
})

it('проходит подсказками от поля или функции до доступной связи и отборов', () => {
  const ctx = more(payer)
  const choices = (text: string) => formulaCompletions(doc(text), text.length, ctx)
  expect(choices('').items.map(item => item.label)).toEqual(expect.arrayContaining(['Цена', 'Поставщик', 'СУММ']))
  expect(choices('').items.map(item => item.label)).not.toContain('Чужая ссылка')
  expect(choices('Поставщик.').items).toMatchObject([{ label: 'Скидка', ref: { kind: 'field', id: discount.id } }])
  expect(choices('СУММ(').items).toMatchObject([{ label: 'Платежи' }])
  expect(choices('СУММ(Платежи').items.map(item => item.label)).toEqual([recipient.name, payer.name])
  expect(choices('СУММ(Платежи @ ').items.map(item => item.ref?.id)).toEqual([recipient.id, payer.id])
  expect(choices('СУММ(Платежи @ Плательщик.Сумма; Поставщик = Лес').search)
    .toEqual({ collectionId: prices.id, term: 'Лес' })
})

it('отклоняет отсутствие обратной связи, чужие и лишние ID, собственную формулу', () => {
  expect(problem(() => parse('СУММ(Расценки.Скидка)')).message).toContain('не ссылается')
  expect(problem(() => parse('Чужая ссылка.Особое значение')).message).toContain('доступной таблицей')
  expect(problem(() => parse('1', { ...scope, collectionId: foreign.id })).message).toContain('недоступна')
  expect(problem(() => parseColumnFormula({
    text: 'СУММ(Платежи.Сумма)', refs: [{ from: 5, to: 12, kind: 'link', id: toForeign.id }],
  }, scope)).message).toContain('недоступна')
  expect(problem(() => parse('Цена + 1', { ...scope, fieldId: price.id })).message).toContain('на себя')
  expect(problem(() => parse('СУММ(Платежи.Сумма)', { ...scope, collectionId: accounts.id, fieldId: sum.id })).message).toContain('на себя')
  expect(problem(() => parseColumnFormula({ text: 'Цена', refs: [{ from: 0, to: 4, kind: 'input', id: 'rollup1' }] }, scope)).message)
    .toContain('вне своего имени')
})

it('различает совпадающие имена полей и входящих связей', () => {
  const secondPrice = { ...price, id: 'price-2', unit: 'за шт.' }
  const sameLink = { ...payer, name: recipient.name }
  const same = more(secondPrice, sameLink)
  const fieldChoice = problem(() => parse('Цена', same))
  expect(fieldChoice.choices?.map(item => item.ref?.id)).toEqual([price.id, secondPrice.id])
  const linkChoice = problem(() => parse('СУММ(Платежи @ Получатель.Сумма)', same))
  expect(linkChoice.choices?.map(item => [item.insert, item.ref?.id])).toEqual([
    ['[Получатель]', recipient.id], ['[Получатель]', sameLink.id],
  ])
})

it('сохраняет версии ссылок черновика без UUID', () => {
  const draft = collection('$table', 'Черновик')
  const amount = field('$column1', 'Длина', 'decimal', draft, { unit: 'м' })
  const count = field('$column2', 'Число', 'integer', draft)
  const ctx = { ...scope, collectionId: draft.id, catalog: {
    ...scope.catalog, collections: [...scope.catalog.collections, draft], fields: [...scope.catalog.fields, amount, count],
  } }
  const expression = parse('Длина * Число', ctx)
  const printed = printColumnFormula(expression, ctx)
  expect(printed.refs.map(ref => ref.id)).toEqual([amount.id, count.id])
  expect(parseColumnFormula(printed, ctx)).toEqual(expression)
})

it('оставляет прежний свод атомарным и проверяет владельца блока', () => {
  const current = field('result', 'Остаток', 'money', accounts, { computed: savedRollup({
    zeroFieldId: price.id, baseline: { valueFieldId: price.id, atFieldId: quantity.id, operation: 'add' },
  }) })
  const originalColumn: ColumnExpression = { formula: { op: 'previous' } }
  const ctx = { ...more(current), fieldId: current.id, originalColumn }
  const printed = printColumnFormula(originalColumn, ctx)
  expect(printed.text).toBe('[Прежний свод · Остаток]')
  expect(printed.refs).toEqual([{ from: 0, to: printed.text.length, kind: 'block', id: 'previous:result' }])
  expect(parseColumnFormula({ ...printed, text: printed.text + ' + 2' }, ctx).formula).toEqual({
    op: 'add', left: { op: 'previous' }, right: value({ amount: '2', currency: 'RUB' }),
  })
  expect(problem(() => parseColumnFormula(printed, { ...ctx, fieldId: price.id })).message).toContain('недоступен')
  expect(problem(() => parseColumnFormula(printed, { ...ctx, originalColumn: undefined })).message).toContain('недоступен')
  expect(problem(() => parse(printed.text, ctx)).message).toContain('Не нашёл столбец')
})

it('сохраняет видимые и особые исходные своды с их именами и флагами', () => {
  const ownerId = 'result'
  const keep = field(ownerId, 'Расчёт', 'money', accounts, { computed: value(0) })
  const visible = savedRollup({ timeline: 'all', excludeMarked: true, technicalFor: ownerId, technicalRole: 'input' })
  const opaque = savedRollup({ movements: true, technicalFor: ownerId, technicalRole: 'input' })
  const originalColumn: ColumnExpression = {
    formula: { op: 'add', left: { op: 'field', fieldId: '$rollup1' }, right: { op: 'field', fieldId: '$rollup2' } },
    rollups: { rollup1: visible, rollup2: opaque },
  }
  const ctx = { ...more(keep), originalColumn, fieldId: ownerId }
  const printed = printColumnFormula(originalColumn, ctx)
  expect(printed.text).toContain('СУММ(Платежи.Сумма) + [')
  expect(printed.refs.filter(ref => ['input', 'block'].includes(ref.kind)).map(ref => [ref.kind, ref.id]))
    .toEqual([['input', 'rollup1'], ['block', 'rollup2']])
  expect(parseColumnFormula(printed, ctx)).toEqual(originalColumn)
  const interval = '; этот месяц'
  const at = printed.text.indexOf(')')
  const replaced = {
    text: printed.text.slice(0, at) + interval + printed.text.slice(at),
    refs: printed.refs.map(ref => ref.from > at ? { ...ref, from: ref.from + interval.length, to: ref.to + interval.length } : ref),
  }
  const parsed = parseColumnFormula(replaced, ctx)
  expect(parsed.rollups?.rollup1).toMatchObject({ ...visible, filters: [{ value: { kind: 'thisMonth' } }] })
  expect(parsed.rollups?.rollup2).toEqual(opaque)
})

it('скрывает служебные столбцы и оставляет выбранную сторону перемещения', () => {
  const hidden = field('technical', 'Служебное', 'money', accounts, { computed: savedRollup({ technicalFor: 'result', technicalRole: 'input' }) })
  const multiple = more(hidden, payer)
  const transfer: CollectionMeta = { ...payments, event: {
    dateFieldId: date.id, valueFieldId: sum.id, transfer: { fromFieldId: payer.id, toFieldId: recipient.id },
  } }
  const transferScope = { ...multiple, catalog: {
    ...multiple.catalog, collections: multiple.catalog.collections.map(collection => collection.id === payments.id ? transfer : collection),
  } }
  expect(formulaCompletions(doc(''), 0, transferScope).items.some(item => item.label === hidden.name)).toBe(false)
  expect(problem(() => parse('Служебное', transferScope)).message).toContain('Не нашёл столбец')
  expect(parse('СУММ(Платежи @ Плательщик.Сумма)', transferScope).rollups?.rollup1?.movements).toBe(false)
})
