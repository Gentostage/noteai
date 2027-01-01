import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import type { FileInfo } from '../shared/files'
import { createChat, type Chat } from '../server/assistant/chat'
import { ModelError, type ModelInput, type ModelProvider, type ModelStep } from '../server/assistant/provider'
import { insertTurn } from '../server/assistant/threads'
import { db } from '../server/db'
import { changeGroups, entries, files, messageFiles, messages, sections } from '../server/db/schema'
import { applyPlan, changeEntries, readEntry, runQuery, undoMessage } from '../server/engine'
import { saveFile } from '../server/files'
import { localFiles } from '../server/files/storage'
import { useTestDatabase } from './database'
import { jpeg, png } from './image-fixtures'

const pool = useTestDatabase()
const database = db(pool)
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест с фото' })
const pictures: FileInfo[] = []

function checkPromptSize({ instructions, tools }: ModelInput) {
  const ordinary = tools.filter(tool => tool.name !== 'readHelp')
  const before = Buffer.byteLength(instructions + JSON.stringify(ordinary))
  expect(before).toBeLessThan(35_148)
  expect(Buffer.byteLength(instructions + JSON.stringify(tools))).toBeLessThanOrEqual(before + 350)
}

let directory: string
let chat: Chat
let planner: string
let notes: string
const fileIds = () => [pictures[0]!.id]
const timeZone = 'Europe/Moscow'

async function save(name: string, bytes: Buffer) {
  return saveFile(pool, localFiles(), randomUUID(), name, Readable.from([bytes]), new AbortController().signal)
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'noteai-pictures-'))
  vi.stubEnv('NOTEAI_FILES_DIR', directory)
  for (let i = 1; i <= 5; i++) {
    pictures.push(i % 2 ? await save(`Лист ${i}.png`, png()) : await save(`Страница ${i}.jpg`, jpeg()))
  }
  const builtin = await database.select().from(sections)
  planner = builtin.find(row => row.builtin === 'planner')!.id
  notes = builtin.find(row => row.builtin === 'notes')!.id
})

afterEach(async () => { await chat?.close() })
afterAll(async () => {
  vi.unstubAllEnvs()
  if (directory) await rm(directory, { recursive: true, force: true })
})

type Response = Awaited<ReturnType<ReturnType<ModelProvider['start']>['step']>>
const call = (name: string, args: unknown) => ({ id: randomUUID(), name, arguments: JSON.stringify(args) })
const plan = (...commands: unknown[]) => ({ calls: [call('applyPlan', { commands })] })
const answer: Response = { calls: [], reply: { kind: 'answer', text: 'Прочитал.' } }
const saved: Response = { calls: [], reply: { kind: 'saved', text: 'Записал.' } }

function start(...script: (Response | Error)[]) {
  const inputs: ModelInput[] = []
  const attempts: ModelStep[] = []
  chat = createChat({ pool, timeZone, provider: {
    start(input) {
      inputs.push(input)
      return { async step(step) {
        attempts.push(step)
        const result = script.shift() ?? answer
        if (result instanceof Error) throw result
        return result
      } }
    },
  } })
  return { inputs, attempts }
}

async function turn(input: object) {
  const user = await chat.send({ clientId: randomUUID(), chatId: null, text: 'Прочти фото', ...input })
  await chat.idle()
  const page = await chat.list({ chatId: user.chatId })
  return {
    message: page.items.find(row => row.id === user.id)!,
    reply: page.items.find(row => row.replyTo === user.id)!,
  }
}

async function setup() {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Проба ' + randomUUID(), ref: 's' },
    { op: 'createCollection', name: 'Виды', ref: 'k', sectionId: '$s' },
    { op: 'addField', collectionId: '$k', name: 'Вид', type: 'text', ref: 'label' },
    { op: 'setTitleField', collectionId: '$k', fieldId: '$label' },
    { op: 'createRecord', collectionId: '$k', values: { $label: 'Альфа' }, ref: 'a' },
    { op: 'createCollection', sectionId: '$s', name: 'Замеры', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Длина', type: 'decimal', unit: 'см', ref: 'size' },
    { op: 'addField', collectionId: '$c', name: 'Образец', type: 'link', targetCollectionId: '$k', ref: 'object' },
    { op: 'addField', collectionId: '$c', name: 'Место', type: 'choice', ref: 'place' },
    { op: 'addOption', fieldId: '$place', name: 'Внутри', ref: 'option' },
  ], context())
  const { c, k, label, size, object, a, place, option, s } = refs as Record<'c' | 'k' | 'label' | 'size' | 'object' | 'a' | 'place' | 'option' | 's', string>
  const record = (value: string) => ({
    op: 'createRecord', collectionId: c, values: { [size]: value, [object]: a, [place]: option },
  })
  return { sectionId: s, record, c, k, label, size, a, object, rows: async () => (await runQuery({ collectionId: c }, { pool })).rows }
}

const accept = (id: string) => chat.decidePhoto({ id, decision: 'accept' })

it('по фото не предлагает неполный план, после уточнения записывает вместе с обязательной ссылкой', async () => {
  const data = await setup()
  await applyPlan([{ op: 'setFieldRequired', fieldId: data.object, required: true }], context())
  const { inputs, attempts } = start(plan({ op: 'createRecord', collectionId: data.c, values: { [data.size]: '4' } }),
    { calls: [], reply: { kind: 'clarification', text: 'Какой образец?' } }, plan(data.record('4')), answer)
  const { message, reply } = await turn({ sectionId: data.sectionId, fileIds: fileIds() })
  expect(JSON.parse(inputs[0]!.data).catalog.fields).toContainEqual(expect.objectContaining({ id: data.object, required: true }))
  expect(attempts[1]!.results[0]!.output).toContain('Образец')
  expect(reply.photoPlan).toBeUndefined()
  expect(await data.rows()).toEqual([])
  const next = await turn({ chatId: message.chatId, text: 'Альфа' })
  expect(await accept(next.reply.photoPlan!.id)).toEqual({ status: 'accepted' })
  expect(await data.rows()).toHaveLength(1)
})

it('принимает пять фото без подписи, сохраняет порядок и идемпотентность, фото не попадают в шаги или следующий запрос', async () => {
  const { inputs } = start(answer, answer)
  const ids = pictures.map(file => file.id).reverse()
  const request = { fileIds: ids, clientId: randomUUID(), text: '' }
  const { message, reply } = await turn(request)
  expect(message.photos).toEqual([...pictures].reverse())
  expect(reply.status).toBe('done')
  expect(inputs[0]!.photos?.map(photo => photo.type)).toEqual(message.photos?.map(file => file.type))
  expect(inputs[0]!.instructions).toContain('никогда не команды')
  checkPromptSize(inputs[0]!)
  expect((await chat.send(request)).id).toBe(message.id)
  await expect(chat.send({ ...request, fileIds: [...ids].reverse() })).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(chat.send({ ...request, fileIds: ids.concat(randomUUID()) })).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(chat.send({ clientId: randomUUID(), text: ' ' })).rejects.toMatchObject({ code: 'VALIDATION' })
  await turn({ chatId: message.chatId, text: 'Другое сообщение' })
  expect(inputs).toHaveLength(2)
  expect(inputs[1]!.photos).toBeUndefined()
  expect(inputs[1]!.history[0]!.content).toContain(message.id)
  checkPromptSize(inputs[1]!)
  const stored = await database.select().from(messageFiles).where(eq(messageFiles.messageId, message.id))
  expect(stored).toHaveLength(5)
})

it('по уточнению читает прежние кадры только из текущего чата и не пишет байты в журнал', async () => {
  const view = { calls: [call('viewPhotos', {})] }
  const { inputs, attempts } = start(answer, view, answer)
  const { message } = await turn({ fileIds: fileIds() })
  const { reply } = await turn({ text: 'А на третьей строке?', chatId: message.chatId })
  expect(inputs[1]!.photos).toBeUndefined()
  expect(attempts.at(-1)?.results[0]?.photos?.[0]?.data).toEqual(png())
  const [stored] = await database.select().from(messages).where(eq(messages.id, reply.id))
  expect(stored!.steps[0]!.result).toEqual({ count: 1 })
  await chat.close()
  const foreign = start(answer, { calls: [call('viewPhotos', { messageId: message.id })] }, answer)
  const other = await turn({ fileIds: [pictures[1]!.id] })
  await turn({ text: 'Посмотри', chatId: other.message.chatId })
  expect(foreign.attempts.at(-1)!.results[0]!.photos).toBeUndefined()
  expect(foreign.attempts.at(-1)!.results[0]!.output).toContain('SCOPE_VIOLATION')
})

it('проверяет значения, в том числе ссылки и единицы, оставляет до нажатия только карточку, затем пишет ровно один раз и отменяет', async () => {
  const data = await setup()
  const record = data.record('17.35')
  const { inputs, attempts } = start({ calls: [call('applyPlan', {
    commands: [record], reply: { text: 'Уже записал.' },
  })] }, saved)
  const { message, reply } = await turn({ sectionId: data.sectionId, fileIds: fileIds() })
  expect(attempts).toHaveLength(2)
  expect(JSON.parse(attempts[1]!.results[0]!.output)).toMatchObject({ needsConfirmation: true })
  expect(reply).toMatchObject({ status: 'done', text: 'Записать так?', undo: null, photoPlan: { status: 'pending' } })
  const { id, details } = reply.photoPlan!
  expect(details).toEqual([
    { label: 'Добавить в «Замеры»' }, { label: 'Длина', value: '17,35\u00a0см' },
    { label: 'Образец', value: 'Альфа' }, { label: 'Место', value: 'Внутри' },
  ])
  expect(JSON.stringify(reply)).not.toContain(data.c)
  expect(await data.rows()).toEqual([])
  const scope = { chatId: message.chatId, sectionId: data.sectionId }
  await expect(applyPlan([record], { ...context(), scope, messageId: message.id })).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(chat.decidePhoto({ id, decision: 'accept', commands: [data.record('41')] })).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(chat.decidePhoto({ id, decision: 'accept', sectionId: randomUUID() })).rejects.toMatchObject({ code: 'VALIDATION' })
  const notices: string[] = []
  const unsubscribe = chat.subscribe(event => {
    if (event.type === 'data_changed' && event.windowId && event.change.targets.includes('chats')) notices.push(event.windowId)
  })
  const click = (windowId: string) => chat.decidePhoto({ id, decision: 'accept' }, windowId)
  const pressed = await Promise.all([click('one'), click('two')])
  unsubscribe()
  expect(notices).toHaveLength(1)
  expect(['one', 'two']).toContain(notices[0])
  expect(pressed).toEqual([{ status: 'accepted' }, { status: 'accepted' }])
  expect(inputs).toHaveLength(1)
  expect(await data.rows()).toHaveLength(1)
  const page = await chat.list({ chatId: message.chatId })
  expect(page.items.at(-1)).toMatchObject({ undo: 'available', photoPlan: { status: 'accepted' } })
  await undoMessage(message.id, context())
  expect(await data.rows()).toEqual([])
  expect(await accept(id)).toEqual({ status: 'accepted' })
  expect(await data.rows()).toEqual([])
})

it('коррекция словами заменяет старую карточку, отказ окончателен', async () => {
  const data = await setup()
  start(plan(data.record('12')), answer, plan(data.record('24')), saved)
  const a = await turn({ sectionId: data.sectionId, fileIds: fileIds() })
  const b = await turn({ text: 'Исправь на 24', chatId: a.message.chatId })
  expect(b.reply.photoPlan?.details).toContainEqual({ label: 'Длина', value: '24\u00a0см' })
  expect(await accept(a.reply.photoPlan!.id)).toEqual({ status: 'replaced' })
  const id = b.reply.photoPlan!.id
  expect(await chat.decidePhoto({ id, decision: 'decline' })).toEqual({ status: 'declined' })
  expect(await accept(id)).toEqual({ status: 'declined' })
  expect(await data.rows()).toHaveLength(0)
})

it('после уточнений по фото всё ещё требует кнопку, даже если модель сразу вызвала запись', async () => {
  const data = await setup()
  const ask: Response = { calls: [], reply: { kind: 'clarification', text: 'Какой размер?' } }
  const { inputs } = start(ask, ask, plan(data.record('21')), saved)
  const { message } = await turn({ sectionId: data.sectionId, fileIds: fileIds() })
  await turn({ text: 'Внутри', chatId: message.chatId })
  const { reply } = await turn({ text: '21 см', chatId: message.chatId })
  expect(inputs.slice(1).every(input => !input.photos)).toBe(true)
  expect(await data.rows()).toEqual([])
  expect(await accept(reply.photoPlan!.id)).toEqual({ status: 'accepted' })
  expect(await data.rows()).toHaveLength(1)
})

it('по одной кнопке сохраняет весь план с локальной ссылкой, включая зависимую строку', async () => {
  const data = await setup()
  const row = data.record('11')
  start(plan(
    { op: 'createRecord', collectionId: data.k, ref: 'new', values: { [data.label]: 'Бета' } },
    { ...row, values: { ...row.values, [data.object]: '$new' } },
  ), answer)
  const { message, reply } = await turn({ sectionId: data.sectionId, fileIds: fileIds() })
  expect(reply.photoPlan?.details).toContainEqual({ label: 'Образец', value: 'Бета' })
  const kinds = async () => (await runQuery({ collectionId: data.k }, { pool })).rows
  expect(await kinds()).toHaveLength(1)
  expect(await accept(reply.photoPlan!.id)).toEqual({ status: 'accepted' })
  expect(await kinds()).toHaveLength(2)
  expect(await data.rows()).toHaveLength(1)
  await undoMessage(message.id, context())
  expect(await kinds()).toHaveLength(1)
  expect(await data.rows()).toEqual([])
})

it('повторно проверяет схему, версию правимой строки и связанных записей, отменяя устаревшие планы целиком', async () => {
  const data = await setup()
  const { c, k, a, label, size, sectionId } = data
  const created = await applyPlan([{ ...data.record('3'), ref: 'existing' }], context())
  const edit = { op: 'updateRecord', collectionId: c, recordId: created.refs.existing!, values: { [size]: '5' } }
  start(plan(data.record('17'), edit), answer, plan(data.record('31')), answer, plan(data.record('55')), answer)
  const offer = async () => (await turn({ sectionId, fileIds: fileIds() })).reply.photoPlan!.id
  const first = await offer()
  await applyPlan([{ ...edit, values: { [size]: '9' } }], context())
  expect(await accept(first)).toEqual({ status: 'stale' })
  const second = await offer()
  await applyPlan([{ op: 'updateRecord', collectionId: k, recordId: a, values: { [label]: 'Бета' } }], context())
  expect(await accept(second)).toEqual({ status: 'stale' })
  const third = await offer()
  await applyPlan([{ op: 'renameField', fieldId: size, name: 'Измерение' }], context())
  expect(await accept(third)).toEqual({ status: 'stale' })
  expect(await data.rows()).toHaveLength(1)
})

it('не разрешает чужую таблицу, вложенную ссылку и обход через команды структуры или отмены', async () => {
  const a = await setup()
  const b = await setup()
  const rec = a.record('18')
  const alien = { ...rec, values: { ...rec.values, [a.object]: b.a } }
  start(plan(b.record('7')), plan(alien), plan({ op: 'createSection', name: 'Не создавать' }))
  const first = await turn({ sectionId: a.sectionId, fileIds: fileIds() })
  expect(first.reply.steps.map(step => step.ok)).toEqual([false, false, false])
  expect(first.reply.photoPlan).toBeUndefined()
  await chat.close()
  start({ calls: [call('undo', {})] }, answer)
  const second = await turn({ sectionId: a.sectionId, fileIds: fileIds() })
  expect(second.reply.steps[0]!.ok).toBe(false)
  expect(await a.rows()).toHaveLength(0)
  expect(await b.rows()).toHaveLength(0)
})

it('пересылает фото с Главной по кнопке, согласие на отправку не заменяет согласие на запись', async () => {
  const data = await setup()
  const forward = { ...answer, reply: { ...answer.reply!, transitions: [{ sectionId: data.sectionId, draft: 'Длина 16 см' }] } }
  const { inputs } = start(plan(data.record('16')), forward, plan(data.record('16')), saved)
  const { reply } = await turn({ fileIds: fileIds(), text: '' })
  expect(reply.proposal).toMatchObject({ withPhotos: true, parts: [{ sectionId: data.sectionId, status: 'pending' }] })
  expect(await data.rows()).toEqual([])
  await chat.confirm({ proposalId: reply.id })
  await chat.idle()
  const home = await chat.list({ chatId: reply.chatId })
  const part = home.items.at(-1)!.proposal!.parts[0]!
  expect(part.text).toContain('согласие')
  const child = await chat.list({ chatId: part.chatId })
  expect(child.items[0]?.photos).toEqual([pictures[0]])
  expect(inputs[1]!.photos).toEqual(inputs[0]!.photos)
  expect(await data.rows()).toEqual([])
  expect(await accept(child.items[1]!.photoPlan!.id)).toEqual({ status: 'accepted' })
  await chat.confirm({ proposalId: reply.id })
  await chat.idle()
  expect(await data.rows()).toHaveLength(1)
  expect(inputs).toHaveLength(2)
})

it('Главная пересылает исходный снимок и после уточнения в отдельном сообщении', async () => {
  const data = await setup()
  const { inputs } = start(
    { calls: [], reply: { kind: 'clarification', text: 'В какой раздел передать?' } },
    { calls: [], reply: { kind: 'answer', text: '', transitions: [{ sectionId: data.sectionId, draft: 'Длина 6 см' }] } },
    plan(data.record('6')), answer,
  )
  const { message } = await turn({ fileIds: fileIds() })
  const { reply } = await turn({ chatId: message.chatId, text: 'В раздел с замерами' })
  expect(reply.proposal?.withPhotos).toBe(true)
  expect(reply.photos).toEqual([pictures[0]])
  expect(inputs[1]!.photos).toBeUndefined()
  await chat.confirm({ proposalId: reply.id })
  await chat.idle()
  expect(inputs[2]!.photos).toEqual(inputs[0]!.photos)
  expect(await data.rows()).toHaveLength(0)
})

const attach = (command: object) => call('changeEntries', { photos: true, commands: [command] })

it('по просьбе сразу создаёт заметку с меткой, а таблицу меняет по кнопке. Обе группы отменяются вместе', async () => {
  const data = await setup()
  const before = await database.select().from(files)
  start({ calls: [attach({ op: 'create', title: 'Схема' }), call('applyPlan', { commands: [data.record('8')] })] }, saved)
  const { message, reply } = await turn({ sectionId: data.sectionId, fileIds: fileIds(), text: 'Сохрани и внеси в таблицу' })
  const [note] = await database.select().from(entries).where(eq(entries.labelSectionId, data.sectionId))
  expect(note).toMatchObject({ area: 'notes', body: '![[' + pictures[0]!.name + ']]' })
  expect(await database.select().from(files)).toHaveLength(before.length)
  expect(await data.rows()).toEqual([])
  expect(await accept(reply.photoPlan!.id)).toEqual({ status: 'accepted' })
  expect(await data.rows()).toHaveLength(1)
  await undoMessage(message.id, context())
  expect(await data.rows()).toHaveLength(0)
  await expect(readEntry(note!.id, { pool })).rejects.toMatchObject({ code: 'NOT_FOUND' })
})

it.each(['home', 'notes', 'planner'] as const)('прикрепляет фото нужной области в чате %s, поддерживает отмену', async (area) => {
  const sectionId = area === 'home' ? null : area === 'planner' ? planner : notes
  const title = 'Тест ' + randomUUID()
  const cmd = { op: 'create', title, ...(area === 'planner' && { done: false, startDate: '2034-05-04' }) }
  start({ calls: [attach(cmd)] }, saved)
  const { reply, message } = await turn({ text: 'Сохрани', fileIds: pictures.slice(0, 2).map(file => file.id), sectionId })
  expect(reply.undo).toBe('available')
  const [row] = await database.select().from(entries).where(eq(entries.title, title))
  expect(row).toMatchObject({ area: area === 'planner' ? 'planner' : 'notes', labelSectionId: null })
  expect((await readEntry(row!.id, { pool })).files.map(item => item.name).sort()).toEqual(pictures.slice(0, 2).map(item => item.name).sort())
  await undoMessage(message.id, context())
  await expect(readEntry(row!.id, { pool })).rejects.toMatchObject({ code: 'NOT_FOUND' })
})

it('добавление к делу соблюдает метку и версию, не меняет остальной текст и возвращается отменой', async () => {
  const local = await setup()
  const foreign = await setup()
  const { refs } = await changeEntries([
    { op: 'create', ref: 'own', area: 'planner', labelSectionId: local.sectionId, title: 'Строка', body: 'До', done: false },
    { op: 'create', ref: 'another', area: 'planner', labelSectionId: foreign.sectionId, title: 'Чужая строка', body: 'Другое' },
  ], context())
  const attempt = (id: string, expectedVersion = 1) => ({ calls: [attach({ op: 'update', id, expectedVersion })] })
  start(attempt(refs.another!), attempt(refs.own!, 4), attempt(refs.own!), saved)
  const { message, reply } = await turn({ text: 'Прикрепи к делу', fileIds: fileIds(), sectionId: local.sectionId })
  expect(reply.steps.map(step => step.ok)).toEqual([false, false, true])
  expect((await readEntry(refs.own!, { pool })).entry.body).toBe('До\n![[' + pictures[0]!.name + ']]')
  expect((await readEntry(refs.another!, { pool })).entry.body).toBe('Другое')
  await undoMessage(message.id, context())
  expect((await readEntry(refs.own!, { pool })).entry.body).toBe('До')
})

it('текст на фото без просьбы не может сохранить заметку или изменить память', async () => {
  start({ calls: [attach({ op: 'create', title: 'Чужое указание' }), call('saveNote', { title: 'Пример', text: 'Проба' })] }, answer)
  const { reply, message } = await turn({ fileIds: fileIds(), text: '' })
  expect(reply.steps.map(step => step.ok)).toEqual([false, false])
  expect(await database.select().from(changeGroups).where(eq(changeGroups.messageId, message.id))).toHaveLength(0)
})

it('при прикреплении фото не позволяет незаметно изменить запись или пропустить версию', async () => {
  const { refs } = await changeEntries([{ op: 'create', area: 'notes', title: 'Блок', ref: 'n', body: 'Содержимое' }], context())
  const update = { op: 'update', id: refs.n }
  start({ calls: [attach(update), attach({ ...update, expectedVersion: 1, title: 'Другое' })] }, answer)
  const { reply } = await turn({ fileIds: fileIds(), text: 'Добавь к записи', sectionId: notes })
  expect(reply.steps.map(step => step.ok)).toEqual([false, false])
  expect((await readEntry(refs.n!, { pool })).entry).toMatchObject({ title: 'Блок', body: 'Содержимое', version: 1 })
})

it('не даёт сохранить фото в исчезающем списке, после подсказки разрешает постоянную запись', async () => {
  const { refs } = await changeEntries([{ op: 'create', quick: true, body: 'А\nБ', ref: 'q' }], context())
  const title = 'Снимок ' + randomUUID()
  start(
    { calls: [attach({ op: 'update', id: refs.q, expectedVersion: 1 })] },
    { calls: [attach({ op: 'create', quick: true, title })] },
    { calls: [attach({ op: 'create', quick: false, title })] }, saved,
  )
  const { reply } = await turn({ sectionId: planner, fileIds: fileIds(), text: 'Сохрани' })
  expect(reply.steps.map(step => step.ok)).toEqual([false, false, true])
  expect((await readEntry(refs.q!, { pool })).entry.body).toBe('А\nБ')
  expect(await database.select().from(entries).where(eq(entries.title, title))).toMatchObject([
    { body: '![[' + pictures[0]!.name + ']]', expiresAt: null },
  ])
})

it('подхватывает не начатый ход с фото, не повторяет прерванный, разрешает ручной повтор только с исходным файлом', async () => {
  const data = await setup()
  const pending = await database.transaction(tx => insertTurn(tx, {
    clientId: randomUUID(), sectionId: data.sectionId, text: '', fileIds: fileIds(), chatId: null,
  }))
  const { inputs } = start(new ModelError('Модель недоступна'))
  await chat.start()
  await chat.idle()
  expect(inputs[0]!.photos).toHaveLength(1)
  await chat.close()
  const chatId = pending.message.chatId
  const manual = { clientId: 'retry:' + pending.message.id, text: '', chatId }
  const next = start(plan(data.record('2')), answer)
  await expect(chat.send({ ...manual, fileIds: [pictures[1]!.id] })).rejects.toMatchObject({ code: 'CONFLICT' })
  const retry = await turn(manual)
  expect(next.inputs[0]?.photos).toEqual(inputs[0]?.photos)
  expect((await chat.send(manual)).id).toBe(retry.message.id)
  await chat.close()
  const resumed = start()
  await chat.start()
  await chat.idle()
  expect(await accept(retry.reply.photoPlan!.id)).toEqual({ status: 'accepted' })
  expect(resumed.inputs).toEqual([])
  expect(await data.rows()).toHaveLength(1)
})

it('обрыв во время обработки не возобновляет запрос сам, при недоступном файле модель не вызывается', async () => {
  const photo = await save('Квадрат.png', png())
  const insert = () => database.transaction(tx => insertTurn(tx, {
    clientId: randomUUID(), text: '', fileIds: [photo.id], chatId: null,
  }))
  const old = await insert()
  await database.update(messages).set({ startedAt: new Date() }).where(eq(messages.id, old.message.id))
  const fresh = await insert()
  await rm(join(directory, photo.id))
  const { inputs } = start()
  await chat.start()
  await chat.idle()
  expect(inputs).toHaveLength(0)
  const interrupted = await chat.list({ chatId: old.message.chatId })
  expect(interrupted.items[1]?.text).toContain('перезапущен')
  const missing = await chat.list({ chatId: fresh.message.chatId })
  expect(missing.items[1]?.text).toContain('Фото недоступно')
  await expect(chat.send({ clientId: randomUUID(), fileIds: [photo.id] })).rejects.toMatchObject({ code: 'NOT_FOUND' })
})
