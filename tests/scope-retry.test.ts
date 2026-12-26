import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import { createChat } from '../server/assistant/chat'
import type { ModelProvider, ModelStep } from '../server/assistant/provider'
import { db } from '../server/db'
import { changeGroups } from '../server/db/schema'
import { applyPlan, describeCatalog, runQuery } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
type Step = ReturnType<ModelProvider['start']>['step']

const phrase = 'Запиши покупку с моей карты и комиссию.'
const purchaseNote = 'Покупка по личному заказу'
const amount = { amount: '-84731.92', currency: 'RUB' }
const saved = { calls: [], reply: { kind: 'saved' as const, text: 'Изменения сохранены.' } }
const location = { command: 'createRecord', commandIndex: 2, argument: 'values' }
const scopeError = { code: 'SCOPE_VIOLATION', details: location }
const uuid = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i

const plan = (commands: unknown) => ({
  calls: [{ id: randomUUID(), name: 'applyPlan', arguments: JSON.stringify({ commands }) }],
})

async function fixture(suffix: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: `Расходы ${suffix}`, ref: 'section' },
    { op: 'createSection', name: `Мастерская ${suffix}`, ref: 'foreignSection' },
    { op: 'createCollection', sectionId: '$section', name: 'Счета', ref: 'accounts' },
    { op: 'createCollection', sectionId: '$section', name: 'Категории', ref: 'categories' },
    { op: 'createCollection', sectionId: '$section', name: 'Покупки', ref: 'purchases' },
    { op: 'createCollection', sectionId: '$foreignSection', name: 'Материалы', ref: 'materials' },
    { op: 'addField', collectionId: '$accounts', name: 'Название', type: 'text', ref: 'accountName' },
    { op: 'addField', collectionId: '$purchases', name: 'Назначение', type: 'text', ref: 'note' },
    { op: 'addField', collectionId: '$purchases', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$purchases', name: 'Счёт', type: 'link', targetCollectionId: '$accounts', ref: 'accountLink' },
    { op: 'setTitleField', collectionId: '$accounts', fieldId: '$accountName' },
    { op: 'createRecord', collectionId: '$accounts', values: { $accountName: 'Карта' }, ref: 'account' },
    { op: 'createRecord', collectionId: '$categories', values: {}, ref: 'category' },
    { op: 'createRecord', collectionId: '$materials', values: {}, ref: 'material' },
  ], { pool, clientId: randomUUID(), source: 'Тест повторного применения плана' })
  return refs
}

function purchases(ids: Record<string, string>, accountId: string) {
  return plan([
    { op: 'createRecord', collectionId: ids.purchases, values: { [ids.note!]: 'Комиссия' } },
    {
      op: 'createRecord', collectionId: ids.purchases,
      values: { [ids.note!]: purchaseNote, [ids.amount!]: amount, [ids.accountLink!]: accountId },
    },
  ])
}

async function purchaseRows(ids: Record<string, string>) {
  return (await runQuery({
    collectionId: ids.purchases,
    select: [
      { key: 'note', field: { fieldId: ids.note } },
      { key: 'amount', field: { fieldId: ids.amount } },
      { key: 'account', field: { fieldId: ids.accountLink } },
    ],
    orderBy: [{ key: 'note', direction: 'asc' }],
  }, { pool })).rows
}

function groups(messageId: string) {
  return db(pool).select({ id: changeGroups.id }).from(changeGroups).where(eq(changeGroups.messageId, messageId))
}

async function runChat(step: Step, text: string, sectionId: string | null) {
  const start = vi.fn<ModelProvider['start']>(() => ({ step }))
  const chat = createChat({ pool, provider: { start }, timeZone: 'Europe/Moscow' })
  try {
    const { id, chatId } = await chat.send({ clientId: randomUUID(), sectionId, text })
    await chat.idle()
    const { items } = await chat.list({ chatId })
    return { id, reply: items.find(item => item.replyTo === id), modelInput: start.mock.calls[0]?.[0] }
  }
  finally {
    await chat.close()
  }
}

function modelError(step: ModelStep | undefined) {
  expect(step?.results).toHaveLength(1)
  return (JSON.parse(step!.results[0]!.output) as { error: unknown }).error
}

it('передаёт модели одинаковую ошибку для трёх неверных UUID и позволяет исправить ссылку в том же ходе', async () => {
  const errors: unknown[] = []
  for (const reason of ['foreign', 'unknown', 'wrong_collection'] as const) {
    const ids = await fixture(reason)
    const incorrectId = { foreign: ids.material!, unknown: randomUUID(), wrong_collection: ids.category! }[reason]
    let rowsBeforeRetry: Awaited<ReturnType<typeof purchaseRows>> | undefined
    const step = vi.fn<Step>()
      .mockResolvedValueOnce(purchases(ids, incorrectId))
      .mockImplementationOnce(async () => {
        rowsBeforeRetry = await purchaseRows(ids)
        return purchases(ids, ids.account!)
      })
      .mockResolvedValueOnce(saved)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { id, reply, modelInput } = await runChat(step, phrase, ids.section!)

      expect(step).toHaveBeenCalledTimes(3)
      const error = modelError(step.mock.calls[1]?.[0])
      expect(error).toMatchObject({ ...scopeError, message: expect.stringMatching(/2 .*values.*каталога.*справочников.*runQuery/u) })
      errors.push(error)
      expect(JSON.parse(modelInput!.data).directories[ids.accounts!]).toContainEqual({ id: ids.account, label: 'Карта' })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.at(-1)).toEqual({ code: 'SCOPE_VIOLATION', ...location, reason })
      expect(JSON.stringify(error)).not.toContain(reason)
      for (const serialized of [JSON.stringify(error), JSON.stringify(warn.mock.calls)]) {
        expect(serialized).not.toMatch(uuid)
        for (const value of [phrase, purchaseNote, amount.amount]) expect(serialized).not.toContain(value)
      }

      expect(rowsBeforeRetry).toEqual([])
      expect(await groups(id)).toHaveLength(1)
      expect(await purchaseRows(ids)).toMatchObject([
        { note: 'Комиссия', amount: null, account: null },
        { note: purchaseNote, amount, account: { id: ids.account, label: 'Карта' } },
      ])
      expect(reply).toMatchObject({ status: 'done', text: saved.reply.text, steps: [{ ok: false }, { ok: true }] })
      expect(reply?.transitions).toBeUndefined()
    }
    finally {
      warn.mockRestore()
    }
  }
  expect(errors.slice(1)).toEqual([errors[0], errors[0]])
})

it.each(['foreign', 'unknown', 'wrong_collection'] as const)('после трёх отказов %s завершает ход без записей и перехода', async (reason) => {
  const ids = await fixture('три попытки ' + reason)
  const bad = { foreign: ids.material!, unknown: randomUUID(), wrong_collection: ids.category! }[reason]
  const step = vi.fn<Step>(async () => purchases(ids, bad))
  const { id, reply } = await runChat(step, phrase, ids.section!)

  expect(step).toHaveBeenCalledTimes(3)
  expect(modelError(step.mock.calls[1]?.[0])).toMatchObject(scopeError)
  expect(modelError(step.mock.calls[2]?.[0])).toMatchObject(scopeError)
  expect(reply).toMatchObject({
    status: 'error', text: 'Не удалось записать, ничего не изменено.', steps: [{ ok: false }, { ok: false }, { ok: false }],
  })
  expect(reply?.transitions).toBeUndefined()
  expect(await purchaseRows(ids)).toEqual([])
  expect(await groups(id)).toEqual([])
})

it.each(['SCOPE_VIOLATION', 'VALIDATION'])('отклоняет переход на Главную, если модель предлагает его после %s', async (code) => {
  const ids = await fixture(code)
  const incorrectId = code === 'SCOPE_VIOLATION' ? ids.material! : 'не UUID'
  const step = vi.fn<Step>()
    .mockResolvedValueOnce(purchases(ids, incorrectId))
    .mockResolvedValueOnce({
      calls: [], reply: { kind: 'answer', text: 'Это не про этот раздел.', transitions: [{ sectionId: null, draft: phrase }] },
    })
  const { id, reply } = await runChat(step, phrase, ids.section!)

  expect(step).toHaveBeenCalledTimes(2)
  expect(modelError(step.mock.calls[1]?.[0])).toMatchObject({ code })
  expect(reply).toMatchObject({ status: 'error', changes: [], steps: [{ ok: false }] })
  expect(reply?.transitions).toBeUndefined()
  expect(await purchaseRows(ids)).toEqual([])
  expect(await groups(id)).toEqual([])
})

it('на Главной повторяет настройку после неизвестного UUID раздела', async () => {
  const ids = await fixture('настройка таблицы')
  const addCollection = (sectionId: string) => plan([{ op: 'createCollection', sectionId, name: 'Квитанции' }])
  const step = vi.fn<Step>()
    .mockResolvedValueOnce(addCollection(randomUUID()))
    .mockResolvedValueOnce(addCollection(ids.section!))
    .mockResolvedValueOnce(saved)
  const { id, reply } = await runChat(step, 'Добавь таблицу «Квитанции» в раздел расходов.', null)

  expect(step).toHaveBeenCalledTimes(3)
  expect(modelError(step.mock.calls[1]?.[0])).toMatchObject({ code: 'NOT_FOUND' })
  expect(reply).toMatchObject({ status: 'done', text: saved.reply.text, steps: [{ ok: false }, { ok: true }] })
  expect(reply?.transitions).toBeUndefined()
  expect(await groups(id)).toHaveLength(1)
  expect((await describeCatalog({ pool, sectionId: ids.section })).collections).toContainEqual(expect.objectContaining({ name: 'Квитанции' }))
})

it('на Главной исправляет ссылочный столбец после попытки связать таблицы из разных разделов', async () => {
  const ids = await fixture('настройка столбца')
  const addLink = (targetCollectionId: string) => plan([
    { op: 'addField', collectionId: ids.purchases, name: 'Категория', type: 'link', targetCollectionId },
  ])
  const step = vi.fn<Step>()
    .mockResolvedValueOnce(addLink(ids.materials!))
    .mockResolvedValueOnce(addLink(ids.categories!))
    .mockResolvedValueOnce(saved)
  const { id, reply } = await runChat(step, 'Добавь категорию покупок в разделе расходов.', null)

  expect(step).toHaveBeenCalledTimes(3)
  const error = modelError(step.mock.calls[1]?.[0])
  expect(error).toMatchObject({ code: 'SCOPE_VIOLATION' })
  expect(JSON.stringify(error)).not.toContain(ids.materials)
  expect(reply).toMatchObject({ status: 'done', text: saved.reply.text, steps: [{ ok: false }, { ok: true }] })
  expect(reply?.transitions).toBeUndefined()
  expect(await groups(id)).toHaveLength(1)
  expect((await describeCatalog({ pool, sectionId: ids.section })).fields).toContainEqual(expect.objectContaining({
    collectionId: ids.purchases, name: 'Категория', targetCollectionId: ids.categories,
  }))
})

it('после исправления поиска можно ответить в разделе, промежуточный отказ не попадает в текст', async () => {
  const ids = await fixture('чтение')
  const find = (id: string) => ({
    calls: [{ id: randomUUID(), name: 'runQuery', arguments: JSON.stringify({
      collectionId: ids.accounts, recordIds: [id], select: [{ key: 'name', field: { fieldId: ids.accountName } }],
    }) }],
  })
  const step = vi.fn<Step>()
    .mockResolvedValueOnce(find(ids.category!))
    .mockResolvedValueOnce(find(ids.account!))
    .mockResolvedValueOnce({ calls: [], reply: { kind: 'answer', text: 'Карта' } })
  const { reply } = await runChat(step, 'Как называется счёт?', ids.section!)
  expect(modelError(step.mock.calls[1]?.[0])).toMatchObject({
    code: 'SCOPE_VIOLATION', details: { command: 'runQuery', argument: 'recordIds' },
  })
  expect(reply).toMatchObject({ status: 'done', text: 'Карта', changes: [] })
  expect(reply?.transitions).toBeUndefined()
})

it('при частичном успехе сообщает уже записанное и не предлагает уйти с темы', async () => {
  const ids = await fixture('частичное применение')
  const step = vi.fn<Step>()
    .mockResolvedValueOnce(plan([{ op: 'createRecord', collectionId: ids.purchases, values: { [ids.note!]: 'Мастерская' } }]))
    .mockResolvedValueOnce(purchases(ids, randomUUID()))
    .mockResolvedValueOnce({ calls: [], reply: { kind: 'answer', text: 'Это не про «Расходы».' } })
  const { reply } = await runChat(step, phrase, ids.section!)
  expect(reply?.status).toBe('error')
  expect(reply?.text).toContain('Уже применено')
  expect(reply?.text).not.toMatch(/Это не про|ничего не изменено/iu)
  expect(reply?.transitions).toBeUndefined()
  expect(await purchaseRows(ids)).toMatchObject([{ note: 'Мастерская' }])
})

it('не игнорирует неудавшуюся настройку на Главной после постороннего успешного чтения', async () => {
  const ids = await fixture('отказ Главной')
  const step = vi.fn<Step>()
    .mockResolvedValueOnce(plan([{
      op: 'addField', collectionId: ids.purchases, name: 'Категория', type: 'link', targetCollectionId: ids.materials,
    }]))
    .mockResolvedValueOnce({ calls: [{ id: randomUUID(), name: 'describeCatalog', arguments: '{}' }] })
    .mockResolvedValueOnce({ calls: [], reply: { kind: 'answer', text: 'Всё готово.' } })
  const { id, reply } = await runChat(step, 'Добавь категорию', null)
  expect(reply).toMatchObject({ status: 'error', text: 'Не удалось записать, ничего не изменено.' })
  expect(await groups(id)).toHaveLength(0)
  expect(reply?.transitions).toBeUndefined()
})
