import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, expect, it } from 'vitest'
import { createChat, type Chat, type ChatEvent } from '../server/assistant/chat'
import type { ModelProvider, ModelStep } from '../server/assistant/provider'
import { db } from '../server/db'
import { changeGroups, entries, journal, messages } from '../server/db/schema'
import { applyPlan, changeEntries, runQuery, undoMessage } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const database = db(pool)
const now = new Date('2032-03-19T08:30:00Z')
const timeZone = 'Europe/Moscow'
const context = () => ({ pool, now, timeZone, source: 'Проверка ответа', clientId: randomUUID() })
const call = (name: string, args: object) => ({ id: randomUUID(), name, arguments: JSON.stringify(args) })
const plan = (commands: object[], reply: unknown) => call('applyPlan', { commands, reply })
type Response = Awaited<ReturnType<ReturnType<ModelProvider['start']>['step']>>
const saved: Response = { calls: [], reply: { kind: 'saved', text: 'Проверил результат.' } }
const question: Response = { calls: [], reply: { kind: 'clarification', text: 'Что ещё добавить?' } }
const draft = { text: 'Записал замер. Верно понял единицу?' }
let chat: Chat
afterEach(async () => { await chat?.close() })

function start(...script: Response[]) {
  const attempts: ModelStep[] = []
  chat = createChat({ pool, timeZone, now, provider: { start: () => ({
    async step(step) {
      attempts.push(step)
      return script.shift() ?? saved
    },
  }) } })
  return attempts
}

async function send(sectionId: string | null, input = {}) {
  const request = { clientId: randomUUID(), sectionId, text: 'Добавь замер', chatId: null, ...input }
  const receipt = await chat.send(request)
  await chat.idle()
  const [reply] = await database.select().from(messages).where(eq(messages.replyTo, receipt.id))
  return { request, receipt, reply: reply! }
}

async function setup() {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Проба ' + randomUUID(), ref: 's' },
    { op: 'createCollection', name: 'Замеры', ref: 'c', sectionId: '$s' },
    { op: 'addField', collectionId: '$c', name: 'Длина', type: 'decimal', unit: 'м', ref: 'length' },
  ], context())
  const record = { op: 'createRecord', collectionId: refs.c, values: { [refs.length!]: '3.25' } }
  const rows = async () => (await runQuery({ collectionId: refs.c }, context())).rows
  return { sectionId: refs.s!, collectionId: refs.c!, fieldId: refs.length!, record, rows }
}

it('показывает ответ с вопросом после шага и фиксации, не дублирует текст, сообщение или запись и допускает отмену', async () => {
  const data = await setup()
  const attempts = start({ calls: [plan([data.record], draft)] })
  const events: ChatEvent[] = []
  chat.subscribe(event => events.push(event))
  const { request, receipt, reply } = await send(data.sectionId)
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved', text: draft.text })
  expect(events.filter(event => ['step', 'data_changed', 'text', 'done'].includes(event.type))).toMatchObject([
    { type: 'step' }, { type: 'data_changed' }, { type: 'text', delta: draft.text }, { type: 'done', status: 'done' },
  ])
  expect((await chat.send(request)).id).toBe(receipt.id)
  await chat.idle()
  expect(attempts).toHaveLength(1)
  const changes = await database.select().from(changeGroups).innerJoin(journal, eq(journal.groupId, changeGroups.id))
    .where(eq(changeGroups.messageId, receipt.id))
  expect(changes).toHaveLength(1)
  expect(JSON.stringify([changes, reply.steps])).not.toContain(draft.text)
  expect(await data.rows()).toHaveLength(1)
  await undoMessage(receipt.id, context())
  expect(await data.rows()).toHaveLength(0)
})

async function totals() {
  const data = await setup()
  const { refs } = await applyPlan([
    { op: 'createCollection', name: 'Объекты', ref: 'owner', sectionId: data.sectionId },
    { op: 'addField', collectionId: '$owner', name: 'Имя', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$owner', fieldId: '$name' },
    { op: 'addField', collectionId: data.collectionId, type: 'money', name: 'Стоимость', ref: 'cost' },
    { op: 'addField', collectionId: data.collectionId, type: 'link', targetCollectionId: '$owner', name: 'Объект', ref: 'link' },
    { op: 'addComputedField', collectionId: '$owner', name: 'Итого', ref: 'total', computed: {
      sourceCollectionId: data.collectionId, linkFieldId: '$link', aggregate: 'sum', fieldId: '$cost',
    } },
    { op: 'addComputedField', collectionId: '$owner', name: 'Средняя длина', ref: 'avg', computed: {
      sourceCollectionId: data.collectionId, linkFieldId: '$link', aggregate: 'avg', fieldId: data.fieldId,
    } },
    { op: 'createRecord', collectionId: '$owner', ref: 'empty', values: { $name: 'Без замеров' } },
  ], context())
  return { ...data, refs }
}

it('читает после записи деньги и дробь с единицей по $ref, соблюдает порядок show и пропускает пустое значение', async () => {
  const { sectionId, record, refs } = await totals()
  const attempts = start({ calls: [plan([
    { op: 'createRecord', collectionId: refs.owner, ref: 'new', values: { [refs.name!]: 'Витрина' } },
    { ...record, values: { ...record.values, [refs.link!]: '$new', [refs.cost!]: { amount: '875000', currency: 'RUB' } } },
  ], { ...draft, show: [
    { recordId: '$new', fieldId: refs.avg }, { recordId: refs.empty, fieldId: refs.avg },
    { recordId: '$new', fieldId: refs.total },
  ] })] })
  const { reply } = await send(sectionId)
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved' })
  expect(reply.text).toBe(draft.text + '\nВитрина · Средняя длина: 3,25\u00a0м\nВитрина · Итого: 875\u00a0000\u00a0₽')
  expect(attempts).toHaveLength(1)
})

it('показывает значения двух таблиц и сверку формулы из предыдущей группы того же хода', async () => {
  const { sectionId, collectionId, fieldId, record, refs } = await totals()
  const source = { op: 'field', fieldId }
  const { refs: calc } = await applyPlan([
    { op: 'setFormula', collectionId, name: 'Расчёт', formula: source, ref: 'field' }, record,
  ], context())
  const attempts = start(
    { calls: [plan([{ op: 'setFormula', fieldId: calc.field, formula: { op: 'add', left: source, right: source } }], undefined)] },
    { calls: [plan([{ ...record, ref: 'new', values: { ...record.values, [refs.link!]: refs.empty } }], {
      ...draft, show: [{ recordId: '$new', fieldId: calc.field }, { recordId: refs.empty, fieldId: refs.avg }],
    })] },
  )
  const { reply } = await send(sectionId)
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved' })
  expect(reply.text).toContain(draft.text)
  expect(reply.text).toContain('· Расчёт: 6,5\u00a0м')
  expect(reply.text).toContain('Без замеров · Средняя длина: 3,25\u00a0м')
  expect(reply.text).toContain('3,25\u00a0м → 6,5\u00a0м')
  expect(attempts).toHaveLength(2)
})

it.each(['чужой раздел', 'архивный столбец', 'неизвестный $ref', 'вводимый столбец'])(
  'возвращает модели квитанцию без повторной записи, если show недоступен (%s)', async (reason) => {
    const data = await totals()
    const own = reason === 'чужой раздел' ? await setup() : data
    const { empty, total, name } = data.refs
    if (reason === 'архивный столбец') await applyPlan([{ op: 'archiveField', fieldId: total }], context())
    const show = [{
      recordId: reason === 'неизвестный $ref' ? '$missing' : empty,
      fieldId: reason === 'вводимый столбец' ? name : total,
    }]
    const attempts = start({ calls: [plan([own.record], { ...draft, show })] })
    const { reply } = await send(own.sectionId)
    expect(reply).toMatchObject({ status: 'done', resultKind: 'saved', text: saved.reply!.text })
    expect(attempts).toHaveLength(2)
    expect(JSON.parse(attempts[1]!.results[0]!.output)).toMatchObject({ groupId: expect.any(String) })
    expect(attempts[1]!.results[0]!.output).not.toContain('Без замеров')
    expect(await own.rows()).toHaveLength(1)
  })

it('добавляет к ответу выполненную цель, превышение и остаток из итогов плана', async () => {
  const data = await setup()
  // Квитанция goals лежит на первой строке плана, даже если у неё нет отличий для ленты.
  const values = { [data.fieldId]: '0' }
  const { refs } = await applyPlan([{ ...data.record, values, ref: 'zero' }], context())
  const query = { collectionId: data.collectionId, aggregate: 'sum', fieldId: data.fieldId }
  await applyPlan([
    { op: 'createGoal', name: 'Минимум', direction: 'atLeast', period: 'all', target: '3', query },
    { op: 'createGoal', name: 'Предел', direction: 'atMost', period: 'all', target: '2', query },
    { op: 'createGoal', name: 'План', direction: 'atLeast', period: 'all', target: '5', query },
  ], context())
  const attempts = start({ calls: [plan([
    { op: 'updateRecord', recordId: refs.zero, collectionId: data.collectionId, expectedVersion: 1, values }, data.record,
  ], draft)] })
  const { reply } = await send(data.sectionId)
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved' })
  expect(reply.text.split('\n')).toEqual(expect.arrayContaining([
    draft.text, 'Минимум: 3,25\u00a0м из 3 · Выполнено',
    'Предел: 3,25\u00a0м из 2 · Больше предела на 1,25\u00a0м',
    'План: 3,25\u00a0м из 5 · Осталось 1,75\u00a0м',
  ]))
  expect(attempts).toHaveLength(1)
})

it('на Главной сохраняет заметку и дело с напоминанием, добавляет обе ссылки', async () => {
  const text = 'Сохранил заметку и дело с напоминанием.'
  const attempts = start({ calls: [call('changeEntries', { commands: [
    { op: 'create', quick: false, area: 'notes', title: 'Порядок сборки', body: 'Сверить схему.' },
    { op: 'create', quick: false, area: 'planner', title: 'Собрать макет', done: false,
      startAt: '2032-03-20T16:00:00+03:00', reminder: '15m' },
  ], reply: { text } })] })
  const { receipt, reply } = await send(null)
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved', text })
  expect(attempts).toHaveLength(1)
  const item = (await chat.list({ chatId: receipt.chatId })).items.find(row => row.replyTo === receipt.id)!
  expect(item.targets).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'entry', label: 'Порядок сборки', area: 'notes' }),
    expect.objectContaining({ kind: 'entry', label: 'Собрать макет', area: 'planner' }),
  ]))
  const [task] = await database.select().from(entries).where(eq(entries.title, 'Собрать макет'))
  expect(task?.reminder).toBe('15m')
  expect(new Date(task!.startAt!).toISOString()).toBe('2032-03-20T13:00:00.000Z')
})

it('сохраняет прежнюю подпись onlyNewRules при записи в память', async () => {
  const attempts = start({ calls: [call('saveNote', { title: 'Подпись', text: 'Указывать дату.', reply: draft })] })
  const { reply } = await send(null)
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved', text: 'Сохранил запись в памяти «Подпись».' })
  expect(attempts).toHaveLength(1)
})

it.each([
  ['пустой текст', { text: '  ' }],
  ['слишком длинный текст', { text: 'А'.repeat(12_001) }],
  ['ответ больше команды', { text: 'Б'.repeat(64_001) }],
  ['ошибка типа', { text: 5 }],
  ['лишняя пара', { ...draft, show: Array(4).fill({ recordId: '$new', fieldId: randomUUID() }) }],
] as const)('не мешает записи, если в reply %s', async (_, invalid) => {
  const data = await setup()
  const attempts = start({ calls: [plan([data.record], invalid)] })
  const { reply } = await send(data.sectionId)
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved', text: saved.reply!.text })
  expect(attempts).toHaveLength(2)
  expect(await data.rows()).toHaveLength(1)
})

it('после ошибки записи принимает ответ только исправленного плана', async () => {
  const data = await setup()
  const attempts = start({ calls: [plan([{ ...data.record, values: { [data.fieldId]: 'три' } }], { text: 'Рано.' })] },
    { calls: [plan([data.record], draft)] })
  const { reply } = await send(data.sectionId)
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved', text: draft.text })
  expect(attempts).toHaveLength(2)
  expect(JSON.parse(attempts[1]!.results[0]!.output)).toHaveProperty('error')
  expect(await data.rows()).toHaveLength(1)
})

it('даёт модели увидеть ошибку первого из двух планов одного ответа до подтверждения второго', async () => {
  const data = await setup()
  const attempts = start({ calls: [
    plan([{ ...data.record, values: { [data.fieldId]: 'три' } }], draft),
    plan([data.record], { text: 'Сохранил оба.' }),
  ] }, question)
  const { reply } = await send(data.sectionId)
  expect(attempts).toHaveLength(2)
  expect(attempts[1]!.results.map(item => JSON.parse(item.output))).toMatchObject([
    { error: { code: 'VALIDATION' } }, { groupId: expect.any(String) },
  ])
  expect(reply.text).toContain(question.reply!.text)
  expect(await data.rows()).toHaveLength(1)
})

it('после настройки таблицы передаёт модели созданные ID', async () => {
  const data = await setup()
  const attempts = start({ calls: [plan([{
    op: 'addField', collectionId: data.collectionId, type: 'text', name: 'Подпись', ref: 'caption',
  }], draft)] })
  const { reply } = await send(data.sectionId)
  expect(attempts).toHaveLength(2)
  expect(JSON.parse(attempts[1]!.results[0]!.output)).toMatchObject({ refs: { caption: expect.any(String) } })
  expect(reply.text).toBe(saved.reply!.text)
})

it('не заканчивает ход, если команда ничего не изменила', async () => {
  const data = await setup()
  const attempts = start({ calls: [plan([{ op: 'setFieldRequired', fieldId: data.fieldId, required: false }], draft)] },
    { calls: [], reply: { kind: 'answer', text: 'Ничего не менял.' } })
  const { reply } = await send(data.sectionId)
  expect(attempts).toHaveLength(2)
  expect(JSON.parse(attempts[1]!.results[0]!.output)).toMatchObject({ groupId: '' })
  expect(reply).toMatchObject({ status: 'done', resultKind: 'answer', text: 'Ничего не менял.' })
})

it('не принимает готовый ответ при повторной установке того же признака заметки', async () => {
  const { refs } = await changeEntries([{ op: 'create', area: 'notes', title: 'Пробный план', ref: 'note' }], context())
  const attempts = start({ calls: [call('changeEntries', {
    commands: [{ op: 'pin', id: refs.note, expectedVersion: 1, pinned: false }], reply: { text: 'Открепил.' },
  })] })
  const { reply } = await send(null)
  expect(reply.steps).toMatchObject([{ ok: true }])
  expect(attempts).toHaveLength(2)
  expect(reply.text).toBe(saved.reply!.text)
})

it('сверяет с журналом именно последнюю группу, если в ней изменилась только версия записи', async () => {
  const data = await setup()
  const { refs } = await applyPlan([{ ...data.record, ref: 'row' }], context())
  const attempts = start({ calls: [
    plan([{ ...data.record, values: { [data.fieldId]: '1' } }], undefined),
    plan([{ ...data.record, op: 'updateRecord', recordId: refs.row, expectedVersion: 1 }], draft),
  ] })
  const { reply } = await send(data.sectionId)
  expect(attempts).toHaveLength(2)
  expect(reply.steps).toMatchObject([{ ok: true }, { ok: true }])
  expect(reply.text).toBe(saved.reply!.text)
})

it('продолжает после непоследнего вызова и не принимает повтор с другим ответом', async () => {
  const data = await setup()
  const attempts = start({ calls: [plan([data.record], draft), plan([data.record], { text: 'Другой ответ.' })] })
  const { reply } = await send(data.sectionId)
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved', text: saved.reply!.text })
  expect(attempts).toHaveLength(2)
  const results = attempts[1]!.results.map(item => JSON.parse(item.output))
  expect(results[1]).toMatchObject({ alreadyApplied: true, groupId: results[0].groupId })
  expect(await data.rows()).toHaveLength(1)
})

it.each(['ошибка записи', 'отказ в доступе'])('не скрывает нерешённую проблему после успешной записи (%s)', async (reason) => {
  const data = await setup()
  const first = reason === 'ошибка записи'
    ? call('changeEntries', { commands: [], reply: draft })
    : call('runQuery', { collectionId: (await setup()).collectionId })
  const attempts = start({ calls: [first] }, { calls: [plan([data.record], draft)] }, question)
  const { reply } = await send(data.sectionId)
  expect(attempts).toHaveLength(3)
  expect(JSON.parse(attempts[1]!.results[0]!.output)).toHaveProperty('error')
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved', text: expect.stringContaining(question.reply!.text) })
  expect(reply.text).not.toContain(draft.text)
  expect(await data.rows()).toHaveLength(1)
})

it('не теряет предложение перейти в раздел после другой разрешённой правки на Главной', async () => {
  const data = await setup()
  const attempts = start(
    { calls: [plan([data.record], draft)] },
    { calls: [plan([{ op: 'setSectionHome', sectionId: data.sectionId, hidden: true }], draft)] },
    { calls: [call('changeEntries', { commands: [{ op: 'create', area: 'notes', title: 'Отдельная заметка' }], reply: draft })] },
    question,
  )
  const { reply, request } = await send(null)
  expect(attempts).toHaveLength(4)
  expect(JSON.parse(attempts[1]!.results[0]!.output)).toMatchObject({ error: { code: 'SECTION_REQUIRED' } })
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved', transitions: [{ sectionId: data.sectionId, draft: request.text }] })
  expect(reply.text).not.toContain(draft.text)
  expect(await data.rows()).toHaveLength(0)
})

it('после остановки между COMMIT и ответом retry: распознаёт повтор с другой фразой', async () => {
  const data = await setup()
  const original = start({ calls: [plan([data.record], draft)] })
  chat.subscribe(event => {
    if (event.type === 'data_changed' && event.messageId) chat.stop()
  })
  const { receipt, request } = await send(data.sectionId)
  await chat.close()
  expect(original).toHaveLength(1)
  const attempts = start({ calls: [plan([data.record], { text: 'Новая фраза.' })] })
  await chat.start()
  const [interrupted] = await database.select().from(messages).where(eq(messages.replyTo, receipt.id))
  expect(interrupted).toMatchObject({ status: 'error', text: expect.stringContaining('Уже применено') })
  expect(interrupted!.text).not.toContain(draft.text)
  const { reply } = await send(data.sectionId, { chatId: receipt.chatId, text: request.text, clientId: 'retry:' + receipt.id })
  expect(attempts).toHaveLength(2)
  expect(JSON.parse(attempts[1]!.results[0]!.output)).toMatchObject({ alreadyApplied: true })
  expect(reply).toMatchObject({ status: 'done', resultKind: 'answer', text: expect.stringContaining('Уже применено') })
  expect(await data.rows()).toHaveLength(1)
})

it('ставит цель к дате по готовому остатку из рецепта. Запись меняет остаток цели в быстром ответе', async () => {
  const { sectionId, collectionId, refs } = await totals()
  const values = { [refs.link!]: refs.empty, [refs.cost!]: { amount: '7.25', currency: 'EUR' } }
  await applyPlan([{ op: 'createRecord', collectionId, values }], context())
  const command = {
    op: 'createGoal', name: 'Рубеж', sectionId, direction: 'atLeast', period: 'all', target: { amount: '30', currency: 'EUR' },
    query: { kind: 'current', due: '2032-03-26', binding: {
      kind: 'formula', inputs: { x: { kind: 'record', collectionId: refs.owner, recordId: refs.empty, fieldId: refs.total } },
      formula: { op: 'input', name: 'x' },
    } },
  }
  const attempts = start(
    { calls: [call('readRecipe', { mechanics: 'goals' })] },
    { calls: [plan([command], { text: 'Поставил цель к 26 марта.' })] },
    { calls: [plan([{ op: 'createRecord', collectionId, values }], { text: 'Добавил 7,25 €.' })] },
  )
  const created = await send(sectionId, { text: 'Накопить 30 евро к 26 марта по текущему остатку.' })
  expect(JSON.parse(attempts[1]!.results[0]!.output).guide).toContain('не предлагай таблицу')
  expect(created.reply).toMatchObject({ resultKind: 'saved', text: expect.stringMatching(/Рубеж: 7,25\s*€ из 30 .*осталось 22,75/) })
  const next = await send(sectionId, { text: 'Ещё 7,25 евро.' })
  expect(next.reply.text).toMatch(/Рубеж: 14,5\s*€ из 30 .*осталось 15,5/)
  expect(attempts).toHaveLength(3)
})
