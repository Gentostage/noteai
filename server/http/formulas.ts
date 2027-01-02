import type { H3Event } from 'h3'
import { previewFormula } from '../engine/formula-preview'
import { searchFormulaRecords } from '../engine/formula-records'
import type { ApiContext } from './api'
import { readJson } from './body'

export function formulaRoutes({ pool, timeZone }: ApiContext, currency: string) {
  return {
    preview: async (event: H3Event) => previewFormula(await readJson(event), { pool, timeZone, currency }),
    records: async (event: H3Event) => searchFormulaRecords(await readJson(event), pool),
  }
}
