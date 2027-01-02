import type { EventSpec } from '../../shared/events'
import type { CatalogLookup } from './catalog'
import { EngineError } from './errors'

// Архивный срок не участвует в schedulesFrom, но его ссылки сохраняются в ZIP.
export function validateArchivedObligation(
  collectionId: string, sectionId: string, obligation: NonNullable<EventSpec['obligation']>, catalog: CatalogLookup,
) {
  const action = catalog.field(obligation.linkFieldId)
  const target = obligation.objectFieldId ? catalog.field(obligation.objectFieldId).targetCollectionId : collectionId
  if (action.type !== 'link' || !target || action.targetCollectionId !== target || action.collectionId === collectionId
    || catalog.collection(action.collectionId).sectionId !== sectionId) {
    throw new EngineError('VALIDATION', 'Для обязательства нужна ссылка из таблицы исполнений того же раздела.')
  }
  if (obligation.priorityFieldId) {
    const priority = catalog.field(obligation.priorityFieldId)
    if (priority.type !== 'integer' || priority.collectionId !== collectionId) {
      throw new EngineError('VALIDATION', 'Для приоритета выберите целое число в таблице обязательств.')
    }
  }
  if (obligation.sourceFieldId) {
    const source = catalog.field(obligation.sourceFieldId)
    if (source.type !== 'link' || source.id === action.id || source.collectionId !== action.collectionId
      || catalog.collection(source.targetCollectionId!).sectionId !== sectionId) {
      throw new EngineError('VALIDATION', 'Источник должен ссылаться на таблицу этого раздела.')
    }
  }
}
