import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { applyPlan } from '../server/engine'

export async function seedExpenses(pool: Pool) {
  await applyPlan([
    { op: 'createSection', name: 'Бюджет', ref: 'budget' },
    { op: 'createCollection', sectionId: '$budget', name: 'Расходы', ref: 'expenses' },
    { op: 'addField', collectionId: '$expenses', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$expenses', fieldId: '$title' },
    { op: 'addField', collectionId: '$expenses', name: 'Сумма', type: 'money' },
  ], { pool, clientId: randomUUID(), source: 'Тестовая таблица расходов' })
}
