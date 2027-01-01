import { DrizzleQueryError } from 'drizzle-orm'
import { z } from 'zod'
import { describeValidation } from './validation-reason'

export type ErrorCode =
  | 'SECTION_REQUIRED' | 'SCOPE_VIOLATION'
  | 'VALIDATION' | 'NOT_FOUND' | 'CONFLICT' | 'DEPENDENCY'
  | 'MIXED_CURRENCIES' | 'INVALID_AGGREGATE' | 'DATABASE' | 'BUSY' | 'CONSTRAINT'

export class EngineError extends Error {
  declare readonly validationReason?: string

  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
    validationReason?: string,
  ) {
    super(message)
    this.name = 'EngineError'
    if (validationReason !== undefined) Object.defineProperty(this, 'validationReason', { value: validationReason })
  }
}

const locale = z.locales.ru().localeError

type ValidationPath = 'commands[].amount' | 'commands[].date' | 'filters[].value' | 'filters[].value[]' | 'text'
type Location = { field: string, type: string, validationPath?: ValidationPath } | ValidationPath

export function parse<T>(schema: z.ZodType<T>, input: unknown, location?: Location): T {
  const result = schema.safeParse(input, { error: locale })
  if (result.success) return result.data
  const issues = result.error.issues.map(({ path, message }) => ({ path, message }))
  const first = issues[0]!
  const column = typeof location === 'object' ? location : undefined
  const { validationPath, ...columnDetails } = column ?? {}
  const path = column ? [column.field, ...first.path] : first.path
  // Поле values известно только во время выполнения. В журнале нужен путь без его ID.
  const prefix = typeof location === 'string' ? location : validationPath ?? (column ? 'commands[].values' : '')
  throw new EngineError('VALIDATION', `Проверьте ${path.join('.') || 'входные данные'}: ${first.message}`,
    { ...columnDetails, issues }, describeValidation(schema, result.error.issues[0]!, prefix))
}

export function databaseError(error: unknown): never {
  if (error instanceof EngineError) throw error
  const cause = error instanceof DrizzleQueryError ? error.cause : error
  const code = cause instanceof Error && 'code' in cause ? cause.code : undefined
  switch (code) {
    case '55P03':
    case '40P01':
    case '40001':
    case '57014':
      throw new EngineError('BUSY', 'Не удалось выполнить операцию вовремя. Повторите запрос.')
    case '23505':
      throw new EngineError('CONFLICT', 'Такое имя или такая связь уже существует.')
    case '23503':
      throw new EngineError('DEPENDENCY', 'Связанная запись отсутствует или ещё используется.')
    case '23514':
    case '23502':
    case '22003':
    case '22007':
    case '22008':
    case '22P02':
    case '22021':
      throw new EngineError('CONSTRAINT', 'Значение поля нарушает ограничения базы данных.')
    default:
      if (error instanceof DrizzleQueryError) {
        const failure = new EngineError('DATABASE', 'Не удалось выполнить запрос к базе данных.', { code })
        failure.cause = cause
        throw failure
      }
      throw error
  }
}
