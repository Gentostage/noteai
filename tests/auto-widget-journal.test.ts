import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { WidgetMeta } from '../shared/widgets'
import { createChat } from '../server/assistant/chat'
import { changeLabel } from '../server/assistant/change-summary'
import { changesByMessage, journalPage } from '../server/assistant/feed'
import type { ModelInput } from '../server/assistant/provider'
import { db } from '../server/db'
import { messages } from '../server/db/schema'
import { applyPlan, changeWidgets, listWidgets, undoGroup, undoMessage } from '../server/engine'
import { useTestChat, useTestDatabase } from './database'

const pool = useTestDatabase()
const chatId = useTestChat(pool)
const timeZone = 'Europe/Moscow'
const context = (messageId?: string) => ({ pool, timeZone, source: 'Тест истории обзора', clientId: randomUUID(), messageId })
const target = ({ sectionId, id, version }: WidgetMeta) => ({ sectionId, widgetId: id, expectedVersion: version })

async function overview(name: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Пробежки', ref: 'runs' },
    { op: 'addField', collectionId: '$runs', name: 'Путь', type: 'integer', unit: 'км' },
  ], context())
  const sectionId = refs.s!
  const read = () => listWidgets({ pool, sectionId })
  const previous = await read()
  expect(previous).toHaveLength(2)
  expect(previous.every(widget => widget.automatic && widget.version === 0)).toBe(true)
  return { sectionId, read, previous }
}

async function addTurn(text: string) {
  const [message] = await db(pool).insert(messages).values({
    chatId, role: 'user', text, clientId: randomUUID(), status: 'done',
  }).returning({ id: messages.id })
  return message!.id
}

async function summary(messageId: string) {
  return (await changesByMessage(pool, [messageId], timeZone)).get(messageId)!
}

it('показывает первую правку автоматической карты в журнале, шаге и контексте следующего хода', async () => {
  const { sectionId, previous } = await overview('Мой бег')
  const histories: ModelInput['history'][] = []
  const command = { op: 'edit', ...target(previous[0]!), title: 'Всего тренировок' }
  const detail = { label: 'Название виджета', value: 'Пробежки → Всего тренировок' }
  const description = `${detail.label} ${detail.value}`
  const chat = createChat({
    pool, timeZone,
    provider: {
      start({ history }) {
        histories.push(history)
        return {
          async step({ results }) {
            if (histories.length === 1 && !results.length) return { calls: [{
              id: 'edit', name: 'changeWidgets', arguments: JSON.stringify({ commands: [command] }),
            }] }
            return { calls: [], reply: { kind: 'answer', text: 'Готово' } }
          },
        }
      },
    },
  })
  try {
    const turn = await chat.send({ clientId: randomUUID(), sectionId, text: 'Назови карточку «Всего тренировок»' })
    await chat.idle()
    const page = await chat.list({ chatId: turn.chatId })
    const outcome = { label: 'Изменён 1 виджет', details: [detail] }
    expect(page.items.find(item => item.replyTo === turn.id)).toMatchObject({
      status: 'done', text: description, changes: [description], steps: [{ ok: true, label: description }],
      outcome, undo: 'available',
    })
    expect((await journalPage(pool, {}, timeZone)).items.find(item => item.messageId === turn.id)).toMatchObject({ outcome })

    await chat.send({ clientId: randomUUID(), chatId: turn.chatId, text: 'Что мы меняли?' })
    await chat.idle()
    expect(histories[1]?.filter(item => item.role === 'assistant')).toEqual([{ role: 'assistant', content: description }])
  }
  finally {
    await chat.close()
  }
})

it.each([
  { action: { op: 'pin', pinned: true }, label: 'Изменён 1 виджет', detail: 'Закрепил виджет «Пробежки» на Главной' },
  { action: { op: 'resize', size: 'wide' }, label: 'Изменён 1 виджет', detail: 'Размер «Пробежки»' },
  { action: { op: 'remove' }, label: 'Удалён 1 виджет', detail: 'Удалил виджет «Пробежки»' },
])('сохраняет только действие $action.op в истории до и после отмены и повторной правки', async ({ action, label, detail }) => {
  const { read, previous } = await overview(`Раздел для ${action.op}`)
  const command = { ...action, ...target(previous[0]!) }
  const first = await addTurn('Настрой карту')
  await changeWidgets([command], context(first))
  const original = await summary(first)
  expect(changeLabel(original.entries)).toBe(label)
  expect(original.details.map(item => item.label)).toEqual([detail])
  expect(original.entries[0]!.after.version).toBe(2)
  expect((await read()).some(widget => widget.id === command.widgetId)).toBe(action.op !== 'remove')

  const undo = await addTurn('Отмени настройку карты')
  await undoMessage(first, context(undo))
  expect(await read()).toEqual(previous)
  expect(changeLabel((await summary(first)).entries)).toBe('Отменено')
  const reversed = await summary(undo)
  expect(changeLabel(reversed.entries)).toBe('Отменено')
  expect(reversed.entries).toHaveLength(1)
  expect(reversed.details).toHaveLength(1)

  const retry = await addTurn('Повтори настройку карты')
  await changeWidgets([command], context(retry))
  const repeated = await summary(retry)
  expect(changeLabel(repeated.entries)).toBe(label)
  expect(repeated.details.map(item => item.label)).toEqual([detail])
  expect(repeated.entries[0]!.after.version).toBe(6)
  expect((await read()).find(widget => widget.id === previous[1]!.id)?.version).toBe(3)

  await undoMessage(retry, context())
  expect(await read()).toEqual(previous)
})

it('учитывает версии изменённой карты и остальных сохранённых карт при конфликте отмены', async () => {
  const { read, previous } = await overview('Раздел с конфликтом')
  const command = { op: 'edit', ...target(previous[1]!), title: 'Недавние тренировки' }
  const result = await changeWidgets([command], context())
  await expect(changeWidgets([command], context())).rejects.toMatchObject({ code: 'CONFLICT' })

  const [other] = await read()
  await changeWidgets([{ op: 'pin', ...target(other!), pinned: true }], context())
  const current = await read()
  await expect(undoGroup(result.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await read()).toEqual(current)
})

it('учитывает создание собственного виджета вместо автоматической подборки', async () => {
  const { read, previous, sectionId } = await overview('Собственный обзор')
  const { root, style, bindings } = previous[0]!
  const messageId = await addTurn('Создай свою карту')
  await changeWidgets([{ op: 'create', sectionId, title: 'Своя карта', root, style, bindings }], context(messageId))
  const created = await summary(messageId)
  expect(changeLabel(created.entries)).toBe('Добавлен 1 виджет')
  expect(created.details).toEqual([{ label: 'Добавил виджет «Своя карта»', value: 'Собственный обзор' }])
  expect(await read()).toMatchObject([{ title: 'Своя карта', version: 1 }])

  await undoMessage(messageId, context())
  expect(await read()).toEqual(previous)
})
