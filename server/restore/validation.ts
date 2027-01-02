import { isDeepStrictEqual } from 'node:util'
import type { z } from 'zod'
import { EngineError, parse } from '../engine/errors'

export function invalid(message: string): never {
  throw new EngineError('VALIDATION', message)
}

export function parseStored<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = parse(schema, value)
  if (!isDeepStrictEqual(parsed, value)) invalid('Сохранённое описание неполное или неверно оформлено.')
  return parsed
}

export async function check(context: string, validate: () => void | Promise<void>) {
  try { await validate() }
  catch (error) {
    if (!(error instanceof EngineError) || error.code === 'DATABASE' || error.code === 'BUSY') throw error
    throw new EngineError('VALIDATION', `${context}. ${error.message}`, error.details)
  }
}
