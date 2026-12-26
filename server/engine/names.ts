import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { parse } from './errors'

function physicalId(id: string) {
  return parse(z.uuid(), id).replaceAll('-', '').toLowerCase()
}

export const table = (id: string) => sql`"data".${sql.identifier('t_' + physicalId(id))}`
export const column = (id: string) => sql`${sql.identifier('f_' + physicalId(id))}`
export const currencyColumn = (id: string) => sql`${sql.identifier('f_' + physicalId(id) + '_currency')}`
export const relationTable = (id: string) => sql`"data".${sql.identifier('r_' + physicalId(id))}`
