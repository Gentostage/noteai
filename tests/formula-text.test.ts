import { expect, it } from 'vitest'
import type { FormulaTree, NamedInput } from '../shared/formula'
import { formulaLookups, parseFormula } from '../shared/formula-text/parse'
import { printFormula } from '../shared/formula-text/print'
import { formulaCompletions, recordHint, recordHints } from '../shared/formula-text/scope'
import { FormulaTextError, type FormulaDocument, type FormulaProblem, type FormulaScope } from '../shared/formula-text/types'
import type { CollectionMeta, FieldMeta } from '../shared/model'
import { querySchema } from '../shared/query'
import type { WidgetFormulaBinding } from '../shared/widgets'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const entity = { position: 0, version: 1, archived: false }
const sectionId = id(100)
const materials: CollectionMeta = { ...entity, id: id(1), sectionId, name: 'Материалы', titleFieldId: null, event: { dateFieldId: id(14) } }
const supplier: CollectionMeta = { ...entity, id: id(2), sectionId, name: 'Поставщики', titleFieldId: null }
const field = (n: number, name: string, type: FieldMeta['type'], collection = materials): FieldMeta => ({
  ...entity, id: id(n), name, type, collectionId: collection.id, unit: null, targetCollectionId: null,
  aggregates: type === 'decimal' || type === 'money' ? ['sum', 'avg', 'min', 'max', 'count'] : ['count'],
})
const cost = field(11, 'Стоимость', 'money')
const volume = { ...field(12, 'Объём', 'decimal'), unit: 'м³' }
const delivered = field(13, 'Получено', 'boolean')
const date = field(14, 'Дата', 'date')
const link = { ...field(15, 'Поставщик', 'link'), targetCollectionId: supplier.id }
const grade = field(16, 'Сорт', 'choice')
const spruce = { ...entity, fieldId: grade.id, id: id(17), name: 'А + Б' }
const buyer = { collectionId: materials.id, id: id(21), name: 'Ящик [А] 🧰' }
const mill = { collectionId: supplier.id, id: id(22), name: 'Лесной двор', detail: 'Первая запись' }
const scope: FormulaScope = {
  catalog: { collections: [materials, supplier], fields: [cost, volume, delivered, date, link, grade], options: [spruce] },
  records: [buyer, mill], sectionId, currency: 'RUB',
}
const doc = (text: string): FormulaDocument => ({ text, refs: [] })
const parse = (text: string) => parseFormula(doc(text), scope)
const print = (binding: WidgetFormulaBinding) => printFormula(binding, { ...scope, original: binding })
const constant = (value: string | number) => ({ op: 'value' as const, value })

function problem(run: () => unknown): FormulaProblem {
  try { run() }
  catch (error) {
    if (error instanceof FormulaTextError) return error.problem
    throw error
  }
  throw new Error('Ожидалась ошибка формулы')
}

function saved(extra: Partial<ReturnType<typeof querySchema.parse>> = {}): WidgetFormulaBinding {
  return {
    kind: 'formula',
    inputs: { materialCost: { kind: 'query', query: querySchema.parse({
      collectionId: materials.id, aggregates: [{ key: 'total', op: 'sum', field: { fieldId: cost.id } }],
      ...extra,
    }) } },
    formula: { op: 'input', name: 'materialCost' },
  }
}

it('разбирает локализованные действия, переносы, проценты и точное число', () => {
  const parsed = parse('rOuNd( 1000000000000000000,00001 +\n (3 × 10% − 1) \\ 5; 12)')
  expect(print(parsed).text).toBe('ОКРУГЛ(1000000000000000000,00001 + (3 * 0,10 - 1) / 5; 12)')
  expect(parseFormula(print(parsed), scope)).toEqual(parsed)
  expect(print(parse('5 ÷ 2 : 1')).text).toBe('5 / 2 / 1')
  expect(parse('−,5 + +.25').formula).toEqual({ op: 'add', left: constant('-0.5'), right: constant('0.25') })
})

it('берёт валюту аккаунта и единицу соседа для сложения и firstOf', () => {
  const text = 'ЕСЛИПУСТО(СУММ(Материалы.Стоимость) / 12; 500) + 10 EUR'
  const currencyAt: number[] = []
  const parsed = parseFormula(doc(text), scope, currencyAt)
  expect(currencyAt).toEqual([text.indexOf('500') + 3])
  expect(print(parsed).text).toBe('ЕСЛИПУСТО(СУММ(Материалы.Стоимость) / 12; 500 RUB) + 10 EUR')
  expect(print(parse('СРЕДНЕЕ(Материалы.Объём) - 2 * 50%')).text).toBe('СРЕДНЕЕ(Материалы.Объём) - 2 * 0,50')
  expect(print(parse('ЕСЛИПУСТО(1; МАКС(Материалы.Объём); 3)')).text).toBe('ЕСЛИПУСТО(1 [м³]; МАКС(Материалы.Объём); 3 [м³])')
  expect(print(parse('МИН(Материалы.Стоимость) * 5')).text).toBe('МИН(Материалы.Стоимость) * 5')
})

it('привязывает условия к главной дате, вариантам и целевым записям', () => {
  const text = 'сумм(материалы.стоимость; последние 30 дн.; Объём >= 0.125; Получено <> нет; Сорт = [А + Б]; Поставщик = Лесной двор)'
  const binding = parse(text)
  expect(formulaLookups(doc(text), scope)).toEqual([{ collectionId: supplier.id, name: mill.name }])
  expect(binding.inputs.input1).toMatchObject({ query: { filters: [
    { field: { fieldId: date.id }, op: 'inDateRange', value: { kind: 'lastDays', days: 30 } },
    { field: { fieldId: volume.id }, op: 'gte', value: '0.125' },
    { field: { fieldId: delivered.id }, op: 'ne', value: false },
    { field: { fieldId: grade.id }, op: 'eq', value: spruce.id },
    { field: { fieldId: link.id }, op: 'eq', value: mill.id },
  ] } })
  expect(parseFormula(print(binding), { ...scope, original: binding })).toEqual(binding)
  const withoutRecords = { ...scope, records: [] }
  const combined = doc('Материалы.[Ящик [А]] 🧰].Стоимость + СУММ(Материалы.Стоимость; Поставщик = Лесной двор)')
  expect(formulaLookups(combined, withoutRecords)).toEqual([
    { collectionId: materials.id, name: buyer.name },
    { collectionId: supplier.id, name: mill.name },
  ])
})

it('показывает различимые совпадения и держит выбранный ID при переименовании', () => {
  const duplicate = { ...mill, id: id(23), detail: 'Вторая запись' }
  const repeated = { ...scope, records: [mill, duplicate] }
  const text = 'КОЛИЧЕСТВО(Материалы; Поставщик = Лесной двор)'
  const range = { from: text.indexOf('Лесной'), to: text.length - 1 }
  const ambiguity = problem(() => parseFormula(doc(text), repeated))
  expect(ambiguity).toMatchObject({ ...range, choices: [
    { detail: mill.detail, insert: '[Лесной двор]' }, { detail: duplicate.detail, insert: '[Лесной двор]' },
  ] })
  const chosen = { text, refs: [{ ...range, kind: 'record' as const, id: duplicate.id }] }
  expect(formulaLookups(chosen, { ...scope, records: [] })).toEqual([
    { collectionId: supplier.id, name: 'Лесной двор', id: duplicate.id },
  ])
  const binding = parseFormula(chosen, repeated)
  const printed = printFormula(binding, { ...repeated, original: binding, records: [{ ...duplicate, name: 'Столярная' }] })
  expect(printed.text).toBe('КОЛИЧЕСТВО(Материалы; Поставщик = Столярная)')
  const unchanged = { ...repeated, records: [{ ...duplicate, name: 'Столярная' }], original: binding }
  expect(parseFormula(chosen, unchanged)).toEqual(binding)
  expect(recordHints([mill, { ...duplicate, detail: mill.detail }]).map(item => item.detail))
    .toEqual(['Первая запись · 000022', 'Первая запись · 000023'])
})

it('экранирует знаки в именах и использует диапазоны UTF-16', () => {
  const parsed = parse('Материалы.[Ящик [А]] 🧰].Объём')
  const original = print(parsed)
  const row = original.refs.find(ref => ref.kind === 'record')!
  expect(original.text.slice(row.from, row.to)).toBe(recordHint(buyer).insert)
  expect(original.text.slice(row.to)).toBe('.Объём')
  const newCollection = { ...materials, name: 'Сырьё / листы' }
  const newField = { ...volume, name: 'Вес]\\день\n🪵' }
  const other = { ...scope, catalog: {
    ...scope.catalog, collections: [newCollection, supplier], fields: [newField],
  }, original: parsed }
  const canonical = printFormula(parsed, other)
  expect(canonical.text).toContain('[Сырьё / листы].')
  expect(parseFormula(canonical, other)).toEqual(parsed)
})

it('показывает подсказки для нужного места, включая середину имени и поиск записей', () => {
  expect(formulaCompletions(doc(''), 0, scope).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ insert: 'СУММ(' }), expect.objectContaining({ label: materials.name }),
  ]))
  const typedFunction = 'СУММ(Материалы.Стоимость)'
  expect(formulaCompletions(doc(typedFunction), 3, scope)).toMatchObject({
    from: 0, to: 4, items: [{ insert: 'СУММ' }],
  })
  const query = 'СУММ(Материалы.Стоимость; Поставщик = Лесной двор)'
  const at = query.indexOf('Ст') + 2
  const fieldChoice = formulaCompletions(doc(query), at, scope)
  expect(query.slice(fieldChoice.from, fieldChoice.to)).toBe(cost.name)
  expect(fieldChoice.items).toMatchObject([{ insert: cost.name, ref: { id: cost.id, kind: 'field' } }])
  expect(formulaCompletions(doc(query), query.indexOf('двор'), scope)).toMatchObject({
    search: { collectionId: supplier.id, term: 'Лесной' },
  })
  const period = 'СУММ(Материалы.Стоимость; этот '
  expect(formulaCompletions(doc(period), period.length, scope).items).toContainEqual({ label: 'этот месяц', insert: 'этот месяц' })
})

it('сохраняет прежний запрос и имя входа при дописывании делителя и правке периода', () => {
  const original = saved({ timeline: 'current', excludeMarked: true, limit: 1 })
  const withOriginal = { ...scope, original }
  const source = printFormula(original, withOriginal)
  expect(source.text).toBe('СУММ(Материалы.Стоимость)')
  expect(parseFormula(source, withOriginal)).toEqual(original)
  const parsed = parseFormula({ ...source, text: source.text + ' / 12' }, withOriginal)
  expect(parsed).toEqual({ ...original, formula: { op: 'divide', left: original.formula, right: constant(12) } })
  const period = parseFormula({ ...source, text: source.text.slice(0, -1) + '; этот месяц)' }, withOriginal)
  expect(period.inputs.materialCost).toMatchObject({
    query: { timeline: 'current', excludeMarked: true, limit: 1, filters: [{ value: { kind: 'thisMonth' } }] },
  })
  expect(parseFormula(printFormula(period, withOriginal), withOriginal)).toEqual(period)
})

it('возвращает исходный непрозрачный запрос целиком и требует его привязку', () => {
  const original = saved({ movements: true, filters: [{ field: { fieldId: cost.id }, op: 'isNotNull' }] })
  const printed = print(original)
  expect(printed.refs).toEqual([{ from: 0, to: printed.text.length, kind: 'block', id: 'materialCost' }])
  expect(parseFormula({ ...printed, text: printed.text + ' / 12' }, { ...scope, original })).toEqual({
    ...original, formula: { op: 'divide', left: original.formula, right: constant(12) },
  })
  expect(problem(() => parse(printed.text)).message).toContain('Не нашёл таблицу')
  expect(problem(() => parseFormula(printed, scope)).message).toContain('недоступен')
})

it('отклоняет чужие, лишние и перекрывающиеся ID и называет место ошибки', () => {
  const newCollection = { ...materials, id: id(99), sectionId: id(998) }
  const other = { ...scope, catalog: { ...scope.catalog, collections: [materials, supplier, newCollection] } }
  const text = 'СУММ(Материалы.Колво)'
  expect(problem(() => parse(text))).toEqual({ from: 15, to: 20, message: 'Не нашёл столбец «Колво».' })
  const ref = { from: 5, to: 14, kind: 'collection' as const, id: newCollection.id }
  expect(problem(() => formulaLookups({ text, refs: [ref] }, other))).toMatchObject({ from: 5, to: 14 })
  const unused = { ...ref, from: 0, to: 4 }
  expect(problem(() => parseFormula({ text: '1 + 2', refs: [unused] }, scope)).message).toContain('вне своего имени')
  expect(problem(() => parseFormula({ text, refs: [ref, ref] }, other)).message).toContain('недействительны')
})

it('ограничивает глубину, число узлов и число различных входов', () => {
  const nest = (levels: number) => Array.from({ length: levels }, () => 'ОКРУГЛ(').join('') + '1' + '; 0)'.repeat(levels)
  expect(() => parse(nest(5))).not.toThrow()
  expect(problem(() => parse(nest(6))).message).toContain('6 уровней')
  const many = (parts: string[]) => `ЕСЛИПУСТО(${parts.join('; ')})`
  expect(() => parse(many(Array.from({ length: 29 }, () => '1')))).not.toThrow()
  expect(problem(() => parse(many(Array.from({ length: 30 }, () => '1')))).message).toContain('30 частей')
  const records = Array.from({ length: 17 }, (_, n) => ({ collectionId: materials.id, name: `Партия ${n}`, id: id(300 + n) }))
  const sources = records.map(record => `Материалы.${record.name}.Стоимость`)
  expect(() => parseFormula(doc(many(sources.slice(0, 16))), { ...scope, records })).not.toThrow()
  expect(problem(() => parseFormula(doc(many(sources)), { ...scope, records })).message).toContain('16 источников')
  expect(problem(() => parse('ОКРУГЛ(3; 1,5)')).message).toContain('от 0 до 12')
})

it('воспроизводит структуру случайных деревьев, включая правые скобки и тип константы', () => {
  let state = 1437
  const random = (bound: number) => {
    state = Math.imul(1664525, state) + 1013904223 >>> 0
    return (state >>> 8) % bound
  }
  function tree(depth: number): FormulaTree<NamedInput> {
    if (!depth || random(5) === 0) return constant(random(2) ? random(100) - 50 : String(random(100) - 50))
    if (random(4) === 0) return { op: 'round', scale: random(13), value: tree(depth - 1) }
    if (random(4) === 1) return { op: 'firstOf', items: [tree(depth - 1), tree(depth - 1)] }
    const op = (['add', 'subtract', 'multiply', 'divide'] as const)[random(4)]!
    return { op, left: tree(depth - 1), right: tree(depth - 1) }
  }
  for (let n = 0; n < 180; n++) {
    const original: WidgetFormulaBinding = { kind: 'formula', inputs: {}, formula: tree(3) }
    expect(parseFormula(print(original), scope)).toEqual(original)
  }
})
