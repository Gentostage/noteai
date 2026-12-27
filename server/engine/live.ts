import type { DataChange, DataTarget } from '../../shared/live'
import type { Change } from '../db/schema'

// Ограничиваем размер события даже при сдвиге или удалении большого дерева.
const maxIds = 64

export function describeChange(changes: Change[], affectsChat = false): DataChange {
  const targets = new Set<DataTarget>()
  const entries = new Set<string>()
  const sections = new Set<string | null>()
  let allEntries = false
  if (affectsChat) targets.add('chats')
  for (const { kind, before, after } of changes) {
    switch (kind) {
      case 'entry':
        for (const snapshot of [before, after]) {
          if (!snapshot || !('body' in snapshot)) continue
          targets.add(snapshot.area)
          if (allEntries) continue
          entries.add(snapshot.id)
          if (snapshot.parentId) entries.add(snapshot.parentId)
          // Меняется и отрывок «Ссылаются сюда». При удалении ветки привязки
          // в журнал не дублируются, поэтому список затронутых ID неполон.
          if (!snapshot.links && snapshot.body.includes('[[')) allEntries = true
          for (const link of snapshot.links ?? []) {
            entries.add(link.targetId)
            if (entries.size > maxIds) break
          }
          if (entries.size > maxIds) allEntries = true
        }
        break
      case 'rule':
      case 'goal':
      case 'widget':
      case 'template':
      case 'chart':
        targets.add(kind === 'rule' ? 'memory' : kind === 'goal' ? 'goals' : 'widgets')
        for (const snapshot of [before, after]) {
          if (snapshot && 'sectionId' in snapshot) sections.add(snapshot.sectionId ?? null)
        }
        break
      case 'edge':
      case 'record':
        // Расчёты и названия по ссылкам могут быть видны и в других таблицах.
        targets.add('records')
        break
      default:
        targets.add('catalog')
    }
  }
  return {
    targets: [...targets],
    ...(!allEntries && entries.size > 0 && { entryIds: [...entries] }),
    ...(sections.size > 0 && sections.size <= maxIds && { sectionIds: [...sections] }),
  }
}
