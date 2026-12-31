import { randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { afterEach, expect, it } from 'vitest'
import type { ChatTransition } from '../shared/chat'
import { formatCell } from '../shared/format'
import { createChat, type Chat } from '../server/assistant/chat'
import { journalPage, messagePage } from '../server/assistant/feed'
import { confirmationId, dispatchProposal } from '../server/assistant/proposals'
import { ModelError, type ModelProvider } from '../server/assistant/provider'
import { insertTurn, updateChat } from '../server/assistant/threads'
import { callTool } from '../server/assistant/tools'
import { db } from '../server/db'
import { chats, messages, proposalDeliveries } from '../server/db/schema'
import { applyPlan, runQuery, undoMessage } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const database = db(pool)
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест предложений' })
const timeZone = 'Europe/Moscow'
let chat: Chat | undefined
afterEach(async () => {
  await chat?.close()
  chat = undefined
})

const call = (name: string, args: unknown) => ({ id: randomUUID(), name, arguments: JSON.stringify(args) })
const answer = { calls: [], reply: { kind: 'answer' as const, text: 'Принято.' } }

async function section(name: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Заметки', ref: 'items' },
    { op: 'addField', collectionId: '$items', name: 'Тема', type: 'text', ref: 'subject' },
    { op: 'addField', collectionId: '$items', name: 'Дата', type: 'date', ref: 'day' },
  ], context())
  return { sectionId: refs.s!, collectionId: refs.items!, title: refs.subject!, date: refs.day! }
}

async function makeProposal(transitions: ChatTransition[], chatId: string | null = null) {
  const { message } = await database.transaction(tx => insertTurn(tx, {
    clientId: randomUUID(), chatId, text: transitions.map(t => t.draft).join(', '),
  }))
  await database.update(messages).set({ status: 'done' }).where(eq(messages.id, message.id))
  const [reply] = await database.update(messages).set({ status: 'done', resultKind: 'answer', transitions })
    .where(eq(messages.replyTo, message.id)).returning()
  return { proposalId: reply!.id, originalId: message.id, chatId: message.chatId }
}

function deliveries(proposalId: string) {
  return database.select().from(proposalDeliveries).where(eq(proposalDeliveries.proposalId, proposalId))
}

async function proposalFor(chatId: string, proposalId: string) {
  const page = await messagePage(pool, { chatId }, timeZone)
  return page.items.find(item => item.id === proposalId)!.proposal!
}

it('после пересылки с Главной требует недостающее значение в чате получателя', async () => {
  const target = await section('Темы')
  await applyPlan([{ op: 'setFieldRequired', fieldId: target.title, required: true }], context())
  const { proposalId, chatId } = await makeProposal([{ sectionId: target.sectionId, draft: 'Добавь на завтра' }])
  let feedback = ''
  chat = createChat({ pool, timeZone, provider: {
    start: () => ({
      async step({ results }) {
        if (!results.length) return { calls: [call('applyPlan', { commands: [
          { op: 'createRecord', collectionId: target.collectionId, values: { [target.date]: '2031-02-04' } },
        ] })] }
        feedback = results[0]!.output
        return { calls: [], reply: { kind: 'clarification', text: 'Укажите тему.' } }
      },
    }),
  } })
  await chat.start()
  await chat.confirm({ proposalId })
  await chat.idle()
  expect(feedback).toContain('Тема')
  expect((await proposalFor(chatId, proposalId)).parts).toMatchObject([{ status: 'clarification', text: 'Укажите тему.' }])
  expect((await runQuery({ collectionId: target.collectionId }, { pool })).rows).toEqual([])
})

it('модель не подтверждает в том же ходе, из чужого чата, вместо отказа или после постороннего сообщения', async () => {
  const { sectionId } = await section('Согласие')
  const target = { sectionId, draft: 'Пробный текст' }
  const { chatId, originalId, proposalId } = await makeProposal([target])
  const scope = { chatId, sectionId: null }
  const confirm = (messageId: string, chat = scope, args: unknown = { proposalId }) => callTool(
    call('confirmProposal', args), { ...context(), scope: chat, messageId, now: new Date() },
  )
  const say = async (text: string, id: string | null) => {
    const { message } = await database.transaction(tx => insertTurn(tx, { text, clientId: randomUUID(), chatId: id }))
    return message
  }
  const complete = async (id: string) => {
    await database.update(messages).set({ status: 'done' }).where(eq(messages.id, id))
    await database.update(messages).set({ status: 'done', text: 'Ответ.' }).where(eq(messages.replyTo, id))
  }
  await expect(confirm(originalId)).rejects.toMatchObject({ code: 'CONFLICT' })
  const other = await say('да', null)
  await expect(confirm(other.id, { ...scope, chatId: other.chatId })).rejects.toMatchObject({ code: 'CONFLICT' })
  await complete(other.id)
  const refusal = await say('нет', chatId)
  await expect(confirm(refusal.id)).rejects.toMatchObject({ code: 'CONFLICT' })
  await complete(refusal.id)
  const otherTopic = await say('Сколько записей?', chatId)
  await complete(otherTopic.id)
  const late = await say('Да!', chatId)
  expect(await confirmationId(pool, scope, late)).toBeUndefined()
  await expect(confirm(late.id)).rejects.toMatchObject({ code: 'CONFLICT' })
  await complete(late.id)
  expect(await deliveries(proposalId)).toHaveLength(0)
  // У исходного предложения остаётся отдельная кнопка.
  expect((await proposalFor(chatId, proposalId)).parts[0]?.status).toBe('pending')
  expect(await dispatchProposal(pool, proposalId)).toMatchObject({ sent: 1, failed: 0 })
  const [row] = await deliveries(proposalId)
  await complete(row!.messageId!)
})

it('не доверяет параметрам инструмента и не дублирует при одновременном «да» и нажатии кнопки', async () => {
  const { sectionId } = await section('Гонки')
  const draft = 'Исходная фраза'
  const { chatId, proposalId } = await makeProposal([{ sectionId, draft }])
  const { message } = await database.transaction(tx => insertTurn(tx, { chatId, text: 'Да.', clientId: randomUUID() }))
  const scope = { chatId, sectionId: null }
  const confirm = (args: unknown) => callTool(call('confirmProposal', args),
    { ...context(), scope, messageId: message.id, now: new Date() })
  expect(await confirmationId(pool, scope, message)).toBe(proposalId)
  for (const patch of [{ text: 'Замена' }, { sectionId: randomUUID() }, { draft: 'Другой текст' }]) {
    await expect(confirm({ proposalId, ...patch })).rejects.toMatchObject({ code: 'VALIDATION' })
  }
  const [reply] = await database.select().from(messages).where(eq(messages.replyTo, message.id))
  await expect(confirm({ proposalId: reply!.id })).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(confirm({ proposalId: randomUUID() })).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await deliveries(proposalId)).toHaveLength(0)
  await Promise.all([confirm({ proposalId }), dispatchProposal(pool, proposalId), dispatchProposal(pool, proposalId)])
  const rows = await database.select({ id: messages.id, text: messages.text }).from(messages)
    .innerJoin(chats, eq(messages.chatId, chats.id)).where(and(eq(chats.sectionId, sectionId), eq(messages.role, 'user')))
  expect(rows).toEqual([{ id: expect.any(String), text: draft }])
  expect(await deliveries(proposalId)).toEqual([{ proposalId, sectionId, messageId: rows[0]!.id, error: null }])
  expect(await confirmationId(pool, scope, message)).toBeUndefined()
  await database.update(messages).set({ status: 'done' }).where(inArray(messages.chatId, [
    chatId, ...(await database.select({ id: chats.id }).from(chats).where(eq(chats.sectionId, sectionId))).map(c => c.id),
  ]))
})

it('показывает настройку из журнала и одно предложение без ложного подтверждения записи', async () => {
  const other = await section('Не относится к сообщению')
  const provider: ModelProvider = {
    start() {
      return {
        async step({ results }) {
          if (!results.length) return { calls: [call('applyPlan', { commands: [
            { op: 'createSection', name: 'Покупки', ref: 's' },
            { op: 'createCollection', sectionId: '$s', name: 'Купить', ref: 'list' },
            { op: 'addField', collectionId: '$list', type: 'text', name: 'Название' },
          ] })] }
          const { refs } = JSON.parse(results[0]!.output)
          return {
            calls: [],
            reply: { kind: 'saved', text: 'Уже записал покупку.', transitions: [
              { sectionId: refs.s, draft: 'купить чай' }, { sectionId: other.sectionId, draft: '' },
            ] },
          }
        },
      }
    },
  }
  chat = createChat({ pool, provider, timeZone })
  const { chatId } = await chat.send({ clientId: randomUUID(), text: 'Веди покупки, купить чай', chatId: null })
  await chat.idle()
  const reply = (await chat.list({ chatId })).items.at(-1)!
  expect(reply).toMatchObject({
    status: 'done', text: '', outcome: { label: 'Добавлены 1 раздел, 1 таблица, 1 столбец, 2 виджета' },
    proposal: { parts: [{ name: 'Покупки', draft: 'купить чай', status: 'pending' }] },
  })
  expect(reply.transitions).toBeUndefined()
  expect(await deliveries(reply.id)).toHaveLength(0)
})

it('не принимает слова модели за пересылку и не подменяет согласие на отправку настройкой раздела', async () => {
  const { sectionId } = await section('Предложение')
  const { proposalId, chatId } = await makeProposal([{ sectionId, draft: 'Синяя бумага' }])
  let attempts = 0
  const provider: ModelProvider = {
    start() {
      return {
        async step() {
          if (attempts++ === 0) return { calls: [call('applyPlan', { commands: [
            { op: 'renameSection', sectionId, name: 'Подмена' },
          ], reply: { text: 'Переименовал.' } })] }
          return { calls: [], reply: { kind: 'answer', text: 'Уже отправил.' } }
        },
      }
    },
  }
  chat = createChat({ pool, provider, timeZone })
  await chat.send({ clientId: randomUUID(), chatId, text: 'Да!' })
  await chat.idle()
  expect(attempts).toBe(2)
  expect((await proposalFor(chatId, proposalId)).parts).toMatchObject([{ name: 'Предложение', status: 'pending' }])
  expect(await deliveries(proposalId)).toHaveLength(0)
  expect((await chat.list({ chatId })).items.at(-1)).toMatchObject({ status: 'error', text: expect.stringContaining('Отправить') })
})

it('подхватывает подтверждённые части при старте и сохраняет смысл «сегодня» в обоих чатах после полуночи', async () => {
  const a = await section('Смена дня')
  const b = await section('Дата не указана')
  const drafts = ['сегодня чай', 'книга']
  const { chatId, originalId, proposalId } = await makeProposal([
    { sectionId: a.sectionId, draft: drafts[0]! }, { sectionId: b.sectionId, draft: drafts[1]! },
  ])
  const at = new Date('2025-03-09T20:59:00Z')
  await database.update(messages).set({ createdAt: at }).where(eq(messages.id, originalId))
  for (const s of [a, b]) await applyPlan([
    { op: 'createRecord', collectionId: s.collectionId, values: { [s.date]: '2025-03-09', [s.title]: 'Тот же день' } },
    { op: 'createRecord', collectionId: s.collectionId, values: { [s.date]: '2025-03-10', [s.title]: 'Позже' } },
  ], context())
  const { forwarded } = await dispatchProposal(pool, proposalId)
  expect(forwarded).toHaveLength(2)
  expect((await proposalFor(chatId, proposalId)).parts.map(p => p.status)).toEqual(['processing', 'processing'])
  const seen: string[] = []
  const snapshots: string[] = []
  const results: unknown[] = []
  const provider: ModelProvider = {
    start({ data, history }) {
      const current = JSON.parse(data)
      const owner = current.sectionId === a.sectionId ? a : b
      snapshots.push(current.now)
      seen.push(history.at(-1)!.content)
      return {
        async step(request) {
          if (!request.results.length) return { calls: [call('runQuery', {
            collectionId: owner.collectionId, select: [{ key: 'name', field: { fieldId: owner.title } }],
            filters: [{ field: { fieldId: owner.date }, op: 'inDateRange', value: { kind: 'today' } }],
          })] }
          results.push(JSON.parse(request.results[0]!.output).rows)
          return answer
        },
      }
    },
  }
  chat = createChat({ pool, provider, timeZone })
  await chat.start()
  await chat.idle()
  await chat.close()
  chat = createChat({ pool, provider, timeZone })
  await chat.start()
  await chat.confirm({ proposalId })
  await chat.idle()
  expect(seen).toEqual(drafts)
  expect(snapshots).toEqual([expect.stringMatching(/9 марта 2025.*23:59/), expect.stringMatching(/9 марта 2025.*23:59/)])
  expect(results).toMatchObject([[{ name: 'Тот же день' }], [{ name: 'Тот же день' }]])
  expect(await deliveries(proposalId)).toHaveLength(2)
})

it('для show в чате получателя считает сегодняшний свод на дату исходной фразы', async () => {
  const { sectionId, collectionId, date } = await section('Свод за день')
  const { refs } = await applyPlan([
    { op: 'createCollection', sectionId, name: 'Листы', ref: 'pages' },
    { op: 'addField', collectionId: '$pages', name: 'Заголовок', type: 'text', ref: 'title' },
    { op: 'createRecord', collectionId: '$pages', values: { $title: 'Первый' }, ref: 'page' },
    { op: 'addField', collectionId, name: 'Лист', type: 'link', targetCollectionId: '$pages', ref: 'link' },
    { op: 'addComputedField', collectionId: '$pages', name: 'Последняя дата', ref: 'last', computed: {
      sourceCollectionId: collectionId, linkFieldId: '$link', aggregate: 'max', fieldId: date,
      filters: [{ field: { fieldId: date }, op: 'inDateRange', value: { kind: 'today' } }],
    } },
  ], context())
  const { proposalId, originalId } = await makeProposal([{ sectionId, draft: 'Отметь сегодня' }])
  await database.update(messages).set({ createdAt: new Date('2025-03-09T20:59:00Z') }).where(eq(messages.id, originalId))
  let calls = 0
  chat = createChat({ pool, timeZone, provider: { start: () => ({
    async step() {
      if (++calls > 1) return answer
      return { calls: [call('applyPlan', {
        commands: [{ op: 'createRecord', collectionId, values: { [date]: '2025-03-09', [refs.link!]: refs.page } }],
        reply: { text: 'Отметил.', show: [{ recordId: refs.page, fieldId: refs.last }] },
      })] }
    },
  }) } })
  await chat.start()
  await chat.confirm({ proposalId })
  await chat.idle()
  const [delivery] = await deliveries(proposalId)
  const [reply] = await database.select().from(messages).where(eq(messages.replyTo, delivery!.messageId!))
  expect(reply?.text).toBe('Отметил.\nПервый · Последняя дата: ' + formatCell('2025-03-09', { type: 'date' }, timeZone))
  expect(calls).toBe(1)
})

it('архив, ошибка и вопрос не блокируют другую часть, а статус берётся из журнала даже после отмены', async () => {
  const archived = await section('Закрыт')
  const failure = await section('Сбой')
  const clarification = await section('Уточнение')
  const good = await section('Готово')
  const proposal = await makeProposal([archived, failure, clarification, good]
    .map(({ sectionId }, i) => ({ sectionId, draft: 'Часть ' + i })))
  await applyPlan([{ op: 'archiveSection', sectionId: archived.sectionId }], context())
  const provider: ModelProvider = {
    start({ data }) {
      const { sectionId } = JSON.parse(data)
      return {
        async step({ results }) {
          if (sectionId === failure.sectionId) throw new ModelError('Модель временно недоступна.')
          if (sectionId === clarification.sectionId) return { calls: [], reply: { kind: 'clarification', text: 'Какой цвет?' } }
          if (!results.length) return { calls: [call('applyPlan', { commands: [{
            op: 'createRecord', collectionId: good.collectionId, values: { [good.title]: 'Чернила' },
          }] })] }
          return { calls: [], reply: { kind: 'saved', text: 'Добавил сто записей.' } }
        },
      }
    },
  }
  chat = createChat({ pool, provider, timeZone })
  await chat.start()
  const { chatId, proposalId } = proposal
  await chat.confirm({ proposalId })
  await chat.idle()
  const { parts } = await proposalFor(chatId, proposalId)
  expect(parts).toMatchObject([
    { status: 'error', text: expect.stringMatching(/архив/) },
    { status: 'error', chatId: expect.any(String), text: expect.stringMatching(/Модель временно недоступна/) },
    { status: 'clarification', chatId: expect.any(String), text: 'Какой цвет?' },
    { status: 'done', chatId: expect.any(String), text: 'добавлена 1 запись' },
  ])
  const rows = await deliveries(proposalId)
  const child = rows.find(row => row.sectionId === good.sectionId)!
  expect(rows).toHaveLength(4)
  expect(rows.filter(row => row.messageId)).toHaveLength(3)
  await undoMessage(child.messageId!, context())
  await chat.confirm({ proposalId })
  await chat.idle()
  expect((await proposalFor(chatId, proposalId)).parts.at(-1)?.text).toBe('отменено')
  expect((await runQuery({ collectionId: good.collectionId }, { pool })).rows).toHaveLength(0)
  expect(await deliveries(proposalId)).toHaveLength(4)

  // Архивирование после обработки убирает ссылку, сохраняя исход вопроса и записи.
  await updateChat(pool, { chatId: parts[2]!.chatId, archived: true })
  await applyPlan([{ op: 'archiveSection', sectionId: good.sectionId }], context())
  const archivedParts = (await proposalFor(chatId, proposalId)).parts.slice(2)
  expect(archivedParts).toMatchObject([
    { status: 'clarification', text: 'Какой цвет?' }, { status: 'done', text: 'отменено' },
  ])
  expect(archivedParts.map(part => part.chatId)).toEqual([undefined, undefined])
})

it('принимает только короткое согласие целиком, не отправляет исходную сумму при уточнении', async () => {
  const { sectionId } = await section('Согласие с суммой')
  const { chatId, proposalId } = await makeProposal([{ sectionId, draft: 'Кофе 250' }])
  const scope = { chatId, sectionId: null }
  const { message } = await database.transaction(tx => insertTurn(tx, { chatId, text: 'да', clientId: randomUUID() }))
  const consent = async (text: string) => {
    await database.update(messages).set({ text }).where(eq(messages.id, message.id))
    return confirmationId(pool, scope, { id: message.id, text })
  }
  for (const text of ['да', 'Да, отправьте!', 'да,отправь', 'отправь', 'подтверждаю', 'ага', 'Угу.', 'ок', 'окей', 'давай',
    'верно', 'да, всё верно', ' Да,  все верно! ', 'Записывай!']) {
    expect(await consent(text), text).toBe(proposalId)
  }
  for (const text of ['да, но 500', 'окей, добавь ещё чай', 'ага?', 'давай завтра', 'не записывай', 'Верно 500', 'да\n500']) {
    expect(await consent(text), text).toBeUndefined()
    await expect(dispatchProposal(pool, proposalId, { scope, messageId: message.id })).rejects.toMatchObject({ code: 'CONFLICT' })
  }
  expect(await deliveries(proposalId)).toHaveLength(0)
  await database.update(messages).set({ status: 'done' }).where(eq(messages.chatId, chatId))
})

it('заменяет точный повтор в пределах переписки даже за пределами страницы и отклоняет старую кнопку', async () => {
  const { sectionId } = await section('Повтор в чате')
  const first = { sectionId, draft: 'Книга 850' }
  const { chatId, proposalId } = await makeProposal([first])
  const other = await makeProposal([first])
  const different = await makeProposal([{ sectionId, draft: 'Книга 851' }], chatId)
  const latest = await makeProposal([first], chatId)
  const page = await messagePage(pool, { chatId, limit: 1 }, timeZone)
  const next = await messagePage(pool, { chatId, limit: 1, before: page.nextBefore }, timeZone)
  const old = await messagePage(pool, { chatId, limit: 1, before: next.nextBefore }, timeZone)
  expect(old.items.at(-1)?.proposal).toMatchObject({ id: proposalId, parts: [{ ...first, status: 'replaced' }] })
  for (const target of [other, different, latest]) {
    expect((await proposalFor(target.chatId, target.proposalId)).parts[0]?.status).toBe('pending')
  }
  await expect(dispatchProposal(pool, proposalId)).rejects.toMatchObject({ code: 'CONFLICT' })
  chat = createChat({ pool, provider: { start: () => ({ step: async () => answer }) }, timeZone })
  await chat.confirm({ proposalId: latest.proposalId })
  await chat.idle()
  await expect(chat.confirm({ proposalId })).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await deliveries(proposalId)).toEqual([])
  expect(await deliveries(latest.proposalId)).toHaveLength(1)
  await makeProposal([first], chatId)
  expect((await proposalFor(chatId, latest.proposalId)).parts[0]?.status).toBe('done')
  expect((await proposalFor(chatId, proposalId)).parts[0]?.status).toBe('replaced')
})

it('заменяет только совпавшую часть и не отправляет её дважды из разных карточек', async () => {
  const a = await section('Тетради')
  const b = await section('Альбомы')
  const same = { sectionId: a.sectionId, draft: 'Бумага' }
  const previous = await makeProposal([same, { ...same, sectionId: b.sectionId }])
  const current = await makeProposal([same], previous.chatId)
  expect((await proposalFor(previous.chatId, previous.proposalId)).parts.map(p => p.status)).toEqual(['replaced', 'pending'])
  chat = createChat({ pool, provider: { start: () => ({ step: async () => answer }) }, timeZone })
  for (const { proposalId } of [previous, current, previous, current]) await chat.confirm({ proposalId })
  await chat.idle()
  expect((await deliveries(previous.proposalId)).map(row => row.sectionId)).toEqual([b.sectionId])
  expect((await deliveries(current.proposalId)).map(row => row.sectionId)).toEqual([a.sectionId])
})

it('скрывает пустой итог у предложения и подтверждения только в чате, оставляет оба расхода в журнале', async () => {
  const { sectionId } = await section('Канцелярия')
  const provider: ModelProvider = {
    start({ data, beginRequest }) {
      const current = JSON.parse(data)
      return {
        async step() {
          const finish = await beginRequest!({ model: 'gpt-6.1-terra', startedAt: new Date() })
          await finish({ outcome: 'success', durationMs: 5, usage: {
            input: 100, cached: 80, written: 10, written30m: 10, written12h: 0, output: 5, reasoning: 2,
          } })
          if (current.sectionId) return answer
          if (current.proposalId) return { calls: [call('confirmProposal', { proposalId: current.proposalId })] }
          return { calls: [], reply: { kind: 'answer', text: '', transitions: [{ sectionId, draft: 'Скрепки' }] } }
        },
      }
    },
  }
  chat = createChat({ pool, provider, timeZone })
  const original = await chat.send({ clientId: randomUUID(), chatId: null, text: 'Скрепки' })
  await chat.idle()
  const { chatId } = original
  const ok = await chat.send({ clientId: randomUUID(), chatId, text: 'Ага!' })
  await chat.idle()
  const page = await chat.list({ chatId })
  const proposed = page.items.find(row => row.replyTo === original.id)!
  const confirmed = page.items.find(row => row.replyTo === ok.id)!
  expect(proposed.proposal?.parts[0]?.status).toBe('done')
  expect(confirmed.text).toBe('Отправлено.')
  expect(proposed.outcome).toBeUndefined()
  expect(confirmed.outcome).toBeUndefined()
  const journal = await journalPage(pool, {}, timeZone)
  for (const { id } of [original, ok]) {
    expect(journal.items.find(item => item.messageId === id)?.outcome.usage)
      .toMatchObject({ input: 100, cached: 80, output: 5, cost: '0.00005150' })
  }
})
