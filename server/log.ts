import { DrizzleQueryError } from 'drizzle-orm'

// Текст исключения и параметры запроса могут содержать записи пользователя.
// В журнал идут только тип, код и место в программе.
function describe(error: unknown) {
  if (!(error instanceof Error)) return { type: typeof error }
  const code = 'code' in error && typeof error.code === 'string' && /^[\w.-]{1,60}$/.test(error.code) ? error.code : undefined
  const stack = error.stack?.split('\n').filter(line => /^\s+at /.test(line)).slice(0, 6).map(line => line.trim())
  return { type: error.name, ...(code && { code }), ...(stack?.length && { stack }) }
}

export function logFailure(place: string, error: unknown) {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined
  // У ошибки запроса Drizzle полезна только причина от PostgreSQL.
  const main = error instanceof DrizzleQueryError && cause ? cause : error
  console.error('NoteAI: ' + JSON.stringify({
    time: new Date().toISOString(), place, ...describe(main), ...(cause && cause !== main && { cause: describe(cause) }),
  }))
}
