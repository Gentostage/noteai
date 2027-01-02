import type { CollectionMeta } from '../model'
import { fail, resolveName } from './names'
import { tokenHint } from './reader'
import type { SourceReader } from './sources'
import { comparisonAliases, normalizeName, periodHints, readPeriod } from './syntax'
import { readPlainValue } from './values'
import type { Query } from '../query'
import type { FormulaLeaf } from './tree'

const fieldDelimiter = /[=<>;)]/u
const valueDelimiter = /[;)]/u
const comparisonToken = /^(?:<>|[<>]=?|=)/u
const booleanHints = ['да', 'нет'].map(value => tokenHint(value))

export function readFilter(sources: SourceReader<FormulaLeaf>, collection: CollectionMeta): Query['filters'][number] {
  const { reader, names, scope } = sources
  const token = reader.name(fieldDelimiter)
  const fieldRef = reader.ref(token, 'field')
  const fields = names.fields(collection)
  const date = names.date(collection)
  const next = reader.text.slice(token.to).trimStart()
  const period = !fieldRef && !token.quoted && !comparisonToken.test(next) ? readPeriod(token.text) : undefined
  if (period) {
    reader.takeName(token, 'Укажите период.')
    if (!date) fail(token, 'Для периода нужна главная дата таблицы.')
    return { field: { fieldId: date.id }, op: 'inDateRange', value: period }
  }

  const periods = date ? periodHints.map(value => tokenHint(value)) : []
  reader.suggestNames(token, 'field', fields.filter(item => item.id !== scope.fieldId), { extra: periods, delimiter: fieldDelimiter })
  reader.takeName(token, 'Укажите период или столбец для сравнения.')
  const field = resolveName('field', token, fields, fieldRef)
  if (field.id === scope.fieldId) fail(token, 'Столбец не может ссылаться на себя.')
  const equalityOnly = field.type === 'choice' || field.type === 'link' || field.type === 'boolean'
  const operator = reader.match(comparisonToken)
  if (!operator) {
    const options = equalityOnly ? ['=', '<>'] : [...comparisonAliases.keys()]
    reader.suggestTokens(options.map(value => tokenHint(value, ` ${value} `)))
    fail(reader.point(), 'Укажите знак сравнения.')
  }
  const op = comparisonAliases.get(operator.text)!
  if (equalityOnly && op !== 'eq' && op !== 'ne') fail(operator, 'Для этого столбца доступны только «=» и «<>».')

  const operand = reader.name(valueDelimiter)
  let value
  if (field.type === 'choice') {
    const options = names.options(field)
    reader.suggestNames(operand, 'option', options, { delimiter: valueDelimiter })
    reader.takeName(operand, 'Выберите вариант.')
    value = resolveName('option', operand, options, reader.ref(operand, 'option')).id
  }
  else if (field.type === 'link') {
    const target = names.collections.find(item => item.id === field.targetCollectionId)
    if (!target) fail(token, 'Таблица по этой ссылке недоступна в разделе.')
    value = sources.record(target, operand, valueDelimiter)
  }
  else {
    if (field.type === 'boolean' && reader.atCursor(operand.to) && !['да', 'нет'].includes(normalizeName(operand.text))) {
      reader.suggest(operand, booleanHints.filter(hint => hint.label.startsWith(normalizeName(operand.text))))
    }
    reader.takeName(operand, 'Укажите значение для сравнения.', field.type === 'text')
    value = readPlainValue(field.type, operand.text, operand, scope.currency)
  }
  return { field: { fieldId: field.id }, op, value }
}
