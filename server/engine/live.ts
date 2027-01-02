import type { DataChange, DataTarget } from '../../shared/live'
import type { Change } from '../db/schema'

// Ограничиваем размер события даже при сдвиге или удалении большого дерева.
const maxIds = 64

export function describeChange(changes: Change[], { affectsChat = false, byMessage = false } = {}): DataChange {
  const targets = new Set<DataTarget>()
  const entries = new Set<string>()
  const sections = new Set<string | null>()
  const highlights = new Map<string, number>()
  let allEntries = false
  if (affectsChat) targets.add('chats')
  for (const { kind, before, after } of changes) {
    if (byMessage && ((kind === 'entry' && 'body' in after) || (kind === 'record' && 'values' in after))) {
      // Не включаем родителей и цели ссылок, которые нужно только перечитать.
      if (('archived' in after && after.archived) || ('deleted' in after && after.deleted)) highlights.delete(after.id)
      else if (highlights.has(after.id) || highlights.size < maxIds) highlights.set(after.id, after.version)
    }
    switch (kind) {
      case 'tag':
        targets.add('boards')
        targets.add('planner')
        allEntries = true
        break
      case 'entry':
        // Счётчики удаления тега общие для обеих областей.
        if ('body' in after) {
          const old = before && 'body' in before && !before.archived ? before.tags : undefined
          const next = after.archived ? undefined : after.tags
          if ((old?.join() ?? '') !== (next?.join() ?? '')) {
            targets.add('planner')
            targets.add('boards')
          }
        }
        // Переименование доски и перенос колонки меняют подпись всех обратных ссылок её карточек.
        if (before && 'body' in before && 'body' in after && after.area === 'boards' && after.folder
          && (before.parentId !== after.parentId || (!after.parentId && before.title !== after.title))) allEntries = true
        for (const snapshot of [before, after]) {
          if (!snapshot || !('body' in snapshot)) continue
          targets.add(snapshot.area)

          if (allEntries) continue
          entries.add(snapshot.id)
          if (snapshot.parentId) entries.add(snapshot.parentId)
          // Меняется и отрывок «Ссылаются сюда». При удалении ветки привязки
          // в журнал не дублируются, поэтому список затронутых ID неполон.
          if (!snapshot.links && snapshot.body.includes('[[')) allEntries = true
          for (const target of snapshot.related ?? []) entries.add(target)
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
        if (kind === 'field' && before && 'computed' in before && 'computed' in after && before.type !== after.type) {
          targets.add('records')
        }
        targets.add('catalog')
    }
  }
  return {
    targets: [...targets],
    ...(!allEntries && entries.size > 0 && { entryIds: [...entries] }),
    ...(sections.size > 0 && sections.size <= maxIds && { sectionIds: [...sections] }),
    ...(highlights.size > 0 && { highlights: [...highlights].map(([id, version]) => ({ id, version })) }),
  }
}
