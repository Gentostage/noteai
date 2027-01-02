import type { FormulaRecord } from '#shared/formula-text/types'

export function useFormulaChoices() {
  const api = useNoteApi()
  return (sectionId: string, search: { collectionId: string, term: string }, signal: AbortSignal, offset: number) => {
    return api<{ records: FormulaRecord[], more: boolean }>('/formulas/records', {
      method: 'POST', signal, body: { sectionId, ...search, ...(offset ? { offset } : {}) },
    })
  }
}
