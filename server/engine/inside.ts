import type { InsideField } from '../../shared/commands'
import type { collections, Field } from '../db/schema'
import { EngineError } from './errors'

type Collection = typeof collections.$inferSelect

export function validateInside(field: Field, inside: InsideField, source: Collection, target: Collection | undefined,
  siblings: ReadonlyMap<string, Field>) {
  if (field.type !== 'link' || field.computed || field.archived || !target || target.archived
    || target.id === source.id || target.sectionId !== source.sectionId) {
    throw new EngineError('VALIDATION', 'Для строк внутри записи нужна действующая ссылка на другую таблицу того же раздела.', {},
      'commands[].fieldId, нужна ссылка внутри раздела')
  }
  const configured = [...siblings.values()].find(sibling => !sibling.archived && sibling.id !== field.id && sibling.inside)
  if (configured) {
    throw new EngineError('DEPENDENCY', `Строки этой таблицы уже показываются по ссылке «${configured.name}». Сначала снимите её настройку.`, { id: configured.id })
  }
  if (inside.groupFieldId) {
    const group = siblings.get(inside.groupFieldId)
    if (!group || group.archived || group.id === field.id || group.computed || (group.type !== 'link' && group.type !== 'choice')) {
      throw new EngineError('VALIDATION', 'Для группы выберите другой действующий столбец-ссылку или столбец с вариантами в таблице строк.', {},
        'commands[].inside.groupFieldId, нужна другая ссылка или поле выбора')
    }
  }
  if (inside.orderFieldId) {
    const order = siblings.get(inside.orderFieldId)
    if (!order || order.archived || order.type !== 'integer' || order.computed) {
      throw new EngineError('VALIDATION', 'Для порядка выберите действующий вводимый столбец с целым числом в таблице строк.', {},
        'commands[].inside.orderFieldId, нужен вводимый целочисленный столбец')
    }
  }
}
