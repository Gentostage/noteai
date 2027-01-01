import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { planSchema } from '../shared/commands'
import { entryCommandsSchema, findEntriesSchema } from '../shared/planner'
import { querySchema } from '../shared/query'
import { EngineError, parse } from '../server/engine/errors'
import { fieldTypes } from '../server/engine/field-types'

const id = '00000000-0000-4000-8000-000000000001'
const otherId = '00000000-0000-4000-8000-000000000002'
const entries = z.strictObject({ commands: entryCommandsSchema })
const plan = z.strictObject({ commands: planSchema })

function failure(schema: z.ZodType, input: unknown, location?: Parameters<typeof parse>[2]): EngineError {
  try {
    parse(schema, input, location)
  } catch (error) {
    if (error instanceof EngineError) return error
    throw error
  }
  throw new Error('Ожидалась ошибка проверки параметров')
}

describe('Причина ошибки VALIDATION для журнала', () => {
  it('обобщает индексы команд и различает неверный тип и формат', () => {
    const invalid = { op: 'create', parentId: 42 }
    expect(failure(entries, { commands: [invalid] }).validationReason).toBe('commands[].parentId, неверный тип')
    expect(failure(entries, { commands: [{ op: 'create' }, invalid] }).validationReason).toBe('commands[].parentId, неверный тип')
    expect(failure(entries, { commands: [{ ...invalid, parentId: 'посторонний текст' }] }).validationReason)
      .toBe('commands[].parentId, неверный формат')
  })

  it('называет параметр в обоих вариантах поиска записей', () => {
    const search = z.union([findEntriesSchema, z.strictObject({
      list: z.literal('titles'), query: z.string().optional(), offset: z.int().nonnegative().optional(),
    })])
    expect(failure(search, { parentId: false }).validationReason).toBe('parentId, неверный тип')
    expect(failure(search, { list: 'titles', offset: -1 }).validationReason).toBe('offset, меньше допустимого')
  })

  it('сохраняет путь внутри вложенных вариантов и имя discriminant', () => {
    const field = { fieldId: id }
    expect(failure(querySchema, { collectionId: id, filters: [{ field, op: 'inDateRange', value: { kind: 'lastDays', days: 'два' } }] }).validationReason)
      .toBe('filters[].value.days, неверный тип')
    expect(failure(entries, { commands: [{ op: 'посторонняя операция' }] }).validationReason).toBe('commands[].op, недопустимое значение')
  })

  it('предпочитает более точный путь при равном числе ошибок вариантов', () => {
    expect(failure(entries, { commands: [{ op: 'create', addTags: [{ id: false }] }] }).validationReason)
      .toBe('commands[].addTags[].id, неверный тип')
    expect(failure(entries, { commands: [{ op: 'create', addTags: [false] }] }).validationReason)
      .toBe('commands[].addTags[], неверный тип')

    const schema = z.strictObject({ data: z.union([z.record(z.string(), z.boolean()), z.boolean()]) })
    expect(failure(schema, { data: { 'личное имя': 42 } }).validationReason).toBe('data, неверный тип')
  })

  it('находит ошибку во вложенной формуле', () => {
    const formula = { op: 'round', scale: 2, value: { op: 'round', scale: 'два', value: { op: 'value', value: 1 } } }
    const command = { op: 'setFormula', collectionId: id, name: 'Формула', formula }
    expect(failure(plan, { commands: [command] }).validationReason).toBe('commands[].formula.value.scale, неверный тип')
  })

  it('не сохраняет имена незнакомых параметров', () => {
    expect(failure(entries, { commands: [{ op: 'create', 'моя запись': 'текст' }] }).validationReason)
      .toBe('commands[], неизвестный параметр')
    expect(failure(entries, { 'моя запись': 'текст', commands: [{ op: 'create' }] }).validationReason)
      .toBe('неизвестный параметр')
  })

  it('обобщает ошибки ключей и значений в values без ID столбцов', () => {
    const command = { op: 'createRecord', collectionId: id }
    expect(failure(plan, { commands: [{ ...command, values: { 'личное название': 3 } }] }).validationReason)
      .toBe('commands[].values, недопустимый ключ')
    for (const field of [id, otherId]) {
      expect(failure(plan, { commands: [{ ...command, values: { [field]: ['текст'] } }] }).validationReason)
        .toBe('commands[].values, недопустимое значение')
    }
  })

  it('сохраняет прежние сообщение и details отдельно от причины для журнала', () => {
    const schema = z.strictObject({ label: z.string().superRefine((value, context) => {
      context.addIssue({ code: 'custom', message: `Пример: ${value}` })
    }) })
    const error = failure(schema, { label: 'личный текст' }, { field: id, type: 'text' })
    expect(error.code).toBe('VALIDATION')
    expect(error.message).toBe(`Проверьте ${id}.label: Пример: личный текст`)
    expect(error.details).toEqual({ field: id, type: 'text', issues: [{ path: ['label'], message: 'Пример: личный текст' }] })
    expect(error.validationReason).toBe('commands[].values.label, не выполнено условие')
    expect(Object.keys(error)).not.toContain('validationReason')
  })

  it('различает параметры исполнения и плановые поля динамической таблицы', () => {
    const column = { field: id, type: 'integer' }
    const planned = failure(fieldTypes.integer.schema, '4.20', column)
    const amount = failure(fieldTypes.integer.schema, '4.20', { ...column, validationPath: 'commands[].amount' })
    expect(planned.validationReason).toBe('commands[].values, неверный тип')
    expect(amount.validationReason).toBe('commands[].amount, неверный тип')
    expect(amount.message).toBe(planned.message)
    expect(amount.details).toEqual(planned.details)

    const dateInput = '2026-01-02T00:00:00Z'
    const unlocated = failure(fieldTypes.date.schema, dateInput)
    const date = failure(fieldTypes.date.schema, dateInput, 'commands[].date')
    expect(date.validationReason).toBe('commands[].date, неверный формат')
    expect(date.message).toBe(unlocated.message)
    expect(date.details).toEqual(unlocated.details)
  })
})
