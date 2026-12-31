// Уведомление только указывает, что перечитать. Отсутствие ID означает всю указанную область.
export type DataTarget = 'catalog' | 'records' | 'widgets' | 'goals' | 'memory' | 'planner' | 'notes' | 'boards' | 'chats' | 'sidebar' | 'reminders'
export type DataChange = {
  targets: DataTarget[]
  entryIds?: string[]
  sectionIds?: (string | null)[]
  highlights?: { id: string, version: number }[]
}
