import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { describeEntry } from '../server/assistant/change-details'
import type { History } from '../server/assistant/change-history'
import { journalPage } from '../server/assistant/feed'
import { db } from '../server/db'
import { messages, type GoalSnapshot } from '../server/db/schema'
import { applyPlan, undoMessage } from '../server/engine'
import { useTestChat, useTestDatabase } from './database'

const pool = useTestDatabase()
const chatId = useTestChat(pool)
const timeZone = 'Europe/Moscow'
const firstWeek = new Date('2026-01-05T12:00:00Z')
const nextWeek = new Date('2026-01-12T12:00:00Z')
const context = (now: Date, messageId?: string) => ({
  pool, clientId: randomUUID(), source: 'Тест журнала целей', now, messageId, timeZone,
})

async function addTurn(text: string, createdAt: Date) {
  const [message] = await db(pool).insert(messages).values({
    chatId, clientId: randomUUID(), role: 'user', text, status: 'done', createdAt,
  }).returning({ id: messages.id })
  return message!.id
}

it('показывает создание, изменение числа, удаление и отмену удаления цели в журнале', async () => {
  const { refs: { checks } } = await applyPlan([
    { op: 'createSection', name: 'Проверка', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Проверки', ref: 'checks' },
    { op: 'addField', collectionId: '$checks', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'setEvent', collectionId: '$checks', event: { dateFieldId: '$date' } },
  ], context(firstWeek))

  const create = await addTurn('Добавь недельную цель', firstWeek)
  const { refs: { goal } } = await applyPlan([{
    op: 'createGoal', name: 'Регулярные проверки', query: { collectionId: checks, aggregate: 'count' },
    period: 'week', direction: 'atLeast', target: '3', ref: 'goal',
  }], context(firstWeek, create))

  const edit = await addTurn('Подними цель до пяти', nextWeek)
  await applyPlan([{ op: 'setGoalTarget', goalId: goal, target: '5' }], context(nextWeek, edit))

  const remove = await addTurn('Убери цель', nextWeek)
  await applyPlan([{ op: 'removeGoal', goalId: goal }], context(nextWeek, remove))

  const page = await journalPage(pool, {}, timeZone, nextWeek)
  const outcome = (id: string) => page.items.find(row => row.messageId === id)?.outcome
  expect(outcome(create)).toMatchObject({
    label: 'Добавлена 1 цель', details: [{ label: 'Добавил цель «Регулярные проверки»', value: '3' }],
  })
  expect(outcome(edit)).toMatchObject({
    label: 'Изменена 1 цель', details: [{ label: 'Изменил число цели «Регулярные проверки»', value: '3 → 5' }],
  })
  expect(outcome(remove)).toMatchObject({
    label: 'Удалена 1 цель', details: [{ label: 'Удалил цель «Регулярные проверки»', value: '5' }],
  })

  const restore = await addTurn('Отмени удаление цели', nextWeek)
  await undoMessage(remove, context(nextWeek, restore))
  const restoredPage = await journalPage(pool, {}, timeZone, nextWeek)
  expect(restoredPage.items.find(row => row.messageId === restore)?.outcome).toMatchObject({
    label: 'Отменено', details: [{ label: 'Восстановил цель «Регулярные проверки»', value: '5' }],
  })
})

it('показывает изменение числа цели в её валюте без потери точности', () => {
  const history: History = { lookup: () => undefined, field: () => undefined, name: () => undefined }
  const before: GoalSnapshot = {
    id: randomUUID(), sectionId: randomUUID(), name: 'Общий объём', period: 'month', direction: 'atMost',
    query: { collectionId: randomUUID(), fieldId: randomUUID(), aggregate: 'sum', filters: [] },
    position: 1, version: 1, archived: false, currency: 'RUB', unit: null,
    targets: [{ from: '2026-01-01', amount: '9007199254740993.25' }],
  }
  const after = { ...before, version: 2, targets: [...before.targets, { from: '2026-02-01', amount: '0' }] }
  expect(describeEntry({
    kind: 'goal', parentId: before.sectionId, groupPosition: 2, position: 0, undoOf: null, undone: false, before, after,
  }, history, timeZone)).toEqual([{
    label: 'Изменил число цели «Общий объём»', value: '9\u00a0007\u00a0199\u00a0254\u00a0740\u00a0993,25\u00a0₽ → 0\u00a0₽',
  }])
})
