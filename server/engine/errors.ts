import { DrizzleQueryError } from 'drizzle-orm'
import { z } from 'zod'

export type ErrorCode =
  | 'SECTION_REQUIRED' | 'SCOPE_VIOLATION'
  | 'VALIDATION' | 'NOT_FOUND' | 'CONFLICT' | 'DEPENDENCY'
  | 'MIXED_CURRENCIES' | 'INVALID_AGGREGATE' | 'DATABASE' | 'BUSY' | 'CONSTRAINT'

export class EngineError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'EngineError'
  }
}

const locale = z.locales.ru().localeError

export function parse<T>(schema: z.ZodType<T>, input: unknown, location?: { field: string, type: string }): T {
  const result = schema.safeParse(input, { error: locale })
  if (result.success) return result.data
  const issues = result.error.issues.map(({ path, message }) => ({ path, message }))
  const first = issues[0]!
  const path = location ? [location.field, ...first.path] : first.path
  throw new EngineError('VALIDATION', `Проверьте ${path.join('.') || 'входные данные'}: ${first.message}`, { ...location, issues })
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
