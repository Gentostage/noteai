import type { Plan } from '#shared/commands'

type Receipt = { groupId: string, refs: Record<string, string> }
export type TableSave = (commands: Plan, expectedSchemaVersion: number, undoLabel?: string) => Promise<Receipt>

export function useTablePlan(refresh: () => Promise<void>): TableSave {
  const api = useNoteApi()
  const offerUndo = useEntryUndo(() => void refresh(), 'Вернуть')
  let pending: { key: string, clientId: string } | undefined
  return async (commands, expectedSchemaVersion, undoLabel) => {
    const key = JSON.stringify([commands, expectedSchemaVersion])
    if (pending?.key !== key) pending = { key, clientId: newClientId() }
    const request = pending
    try {
      const result = await api<Receipt>('/plan', {
        method: 'POST', body: { commands, expectedSchemaVersion, clientId: request.clientId },
      })
      await refresh()
      if (pending === request) pending = undefined
      if (result.groupId && undoLabel) offerUndo(result.groupId, undoLabel)
      return result
    }
    catch (error) {
      if (error instanceof RequestError) {
        if (error.code === 'CONFLICT') await refresh()
        throw error
      }
      throw new Error('Не удалось сохранить. Проверьте подключение и повторите.', { cause: error })
    }
  }
}
