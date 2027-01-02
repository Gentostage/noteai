import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { eq } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import type { ChatEvent } from '../shared/chat'
import type { EntryCommand } from '../shared/planner'
import { createChat } from '../server/assistant/chat'
import { messagePage } from '../server/assistant/feed'
import { instructions } from '../server/assistant/prompt'
import type { ModelInput, ModelProvider, ModelReply, ModelStep, ToolCall } from '../server/assistant/provider'
import { areaSpecs } from '../server/assistant/tools'
import { db } from '../server/db'
import { messages } from '../server/db/schema'
import { applyPlan, changeEntries, describeCatalog, readEntry } from '../server/engine'
import { saveFile } from '../server/files'
import { localFiles } from '../server/files/storage'
import { useTestDatabase } from './database'
import { png } from './image-fixtures'

const pool = useTestDatabase()
const timeZone = 'UTC'
const context = () => ({ pool, timeZone, source: 'Тест чата досок', clientId: randomUUID() })
const call = (name: string, args: unknown): ToolCall => ({ id: randomUUID(), name, arguments: JSON.stringify(args) })
const change = (commands: EntryCommand[], text?: string) => call('changeEntries', { commands, ...(text && { reply: { text } }) })

type Send = { sectionId: string | null, chatId?: string, text: string, fileIds?: string[] }
async function send(input: Send, batches: ToolCall[][], answer: ModelReply = { kind: 'answer', text: 'Понятно.' }) {
  const inputs: ModelInput[] = []
  const steps: ModelStep[] = []
  const events: ChatEvent[] = []
  const provider: ModelProvider = { start(modelInput) {
    inputs.push(modelInput)
    let next = 0
    return { async step(step) {
      steps.push(step)
      const calls = batches[next++]
      return calls ? { calls } : { calls: [], reply: answer }
    } }
  } }
  const chat = createChat({ pool, provider, timeZone })
  const windowId = randomUUID()
  chat.subscribe(event => events.push(event))
  try {
    const request = await chat.send({ ...input, clientId: randomUUID() }, windowId)
    await chat.idle()
    const page = await chat.list({ chatId: request.chatId })
    const reply = page.items.find(row => row.replyTo === request.id)!
    expect(reply.status).toBe('done')
    return {
      request, reply, windowId, inputs, steps,
      outputs: steps.flatMap(step => step.results.map(result => JSON.parse(result.output) as unknown)),
      done: events.find(event => event.type === 'done'),
    }
  }
  finally { await chat.close() }
}

const newBoard = (title: string): EntryCommand[] => [
  { op: 'create', area: 'boards', ref: 'board', title, folder: true },
  { op: 'create', area: 'boards', ref: 'column', title: 'Идеи', folder: true, parentId: '$board' },
  { op: 'create', area: 'boards', ref: 'active', title: 'В работе', folder: true, parentId: '$board' },
  { op: 'create', area: 'boards', ref: 'ready', title: 'Готово', folder: true, parentId: '$board' },
]
const newCard = (title: string, body = ''): EntryCommand => ({
  op: 'create', area: 'boards', ref: 'card', title, body, parentId: '$column',
})

it('добавляет доску, колонки и карточку одним ходом с быстрым ответом и ссылками', async () => {
  const { boards } = await describeCatalog({ pool })
  const text = 'Создал «Пробная выставка» и карточку «Эскиз стенда».'
  const { reply, inputs, steps, done } = await send({ sectionId: boards!.id, text: 'Создай доску с карточкой «Эскиз стенда»' }, [[
    change([...newBoard('Пробная выставка'), newCard('Эскиз стенда', 'Сверить пропорции.')], text),
  ]])
  expect(inputs[0]).toMatchObject({ tools: areaSpecs.boards, instructions: instructions.boards })
  expect(JSON.parse(inputs[0]!.data)).toMatchObject({ area: 'boards' })
  expect(JSON.parse(inputs[0]!.data)).not.toHaveProperty('labels')
  expect(steps).toHaveLength(1)
  expect(reply).toMatchObject({
    text, undo: 'available',
    outcome: { label: 'Добавлены 1 доска, 3 колонки, 1 карточка' },
    targets: [
      { kind: 'entry', area: 'boards', sectionId: boards!.id, label: 'Пробная выставка' },
      { kind: 'entry', area: 'boards', sectionId: boards!.id, label: 'Эскиз стенда' },
    ],
  })
  expect(done).not.toHaveProperty('target')
  const [board, card] = reply.targets!
  expect(await readEntry(board!.id, context())).toMatchObject({
    children: ['Идеи', 'В работе', 'Готово'].map(title => ({ title, folder: true })),
  })
  expect(await readEntry(card!.id, context())).toMatchObject({
    entry: { body: 'Сверить пропорции.' }, path: [{ id: board!.id }, { title: 'Идеи' }],
  })
})

it('даёт чату досок заголовки и пути, а чужой текст и запись исключает', async () => {
  const { boards } = await describeCatalog({ pool })
  const { refs } = await changeEntries([
    ...newBoard('Стеллажи'), newCard('Стойка', 'Нужен светлый фон.'),
    { op: 'create', area: 'notes', ref: 'folder', folder: true, title: 'Материалы' },
    { op: 'create', area: 'notes', ref: 'note', title: 'Спецификация стойки', parentId: '$folder', body: 'Текст за пределами досок.' },
    { op: 'create', area: 'planner', ref: 'task', title: 'Сверка стойки', done: false, body: 'Отдельное описание дела.' },
  ], context())
  const { reply, outputs } = await send({ sectionId: boards!.id, text: 'Найди записи для стойки и свяжи дело' }, [
    [
      call('findEntries', { area: 'boards', parentId: null, folder: true, query: 'Стеллажи' }),
      call('findEntries', { list: 'titles', query: 'стойк' }),
    ],
    [change([{ op: 'update', id: refs.card!, expectedVersion: 1, relate: [refs.task!] }])],
    [call('readEntry', { id: refs.card })],
  ], { kind: 'saved', text: 'Связал карточку с делом.' })
  expect(outputs).toMatchObject([
    { items: [{ id: refs.board, folder: true }] },
    { items: expect.arrayContaining([
      { id: refs.note, area: 'notes', title: 'Спецификация стойки', path: ['Материалы'] },
      { id: refs.task, area: 'planner', title: 'Сверка стойки', path: [] },
    ]) },
    { groupId: expect.any(String) },
    { entry: { body: 'Нужен светлый фон.' }, related: [{ id: refs.task, title: 'Сверка стойки', area: 'planner' }] },
  ])
  expect(JSON.stringify(outputs[1])).not.toContain(refs.card!)
  expect(JSON.stringify(outputs)).not.toMatch(/Текст за пределами досок|Отдельное описание дела/)
  expect(reply.outcome?.details).toContainEqual({ label: 'Связал карточку «Стойка»', value: '«Сверка стойки»' })
  expect(reply.steps[0]?.label).toBe('Проверил доски')
  expect(reply.steps.at(-1)?.label).toBe('Прочитал карточку')

  const forbidden = await send({ sectionId: boards!.id, text: 'Попробуй открыть заметку и поменять дело' }, [[
    call('readEntry', { id: refs.note }),
    change([
      { op: 'update', id: refs.card!, expectedVersion: 2, title: 'Правка карточки' },
      { op: 'update', id: refs.task!, expectedVersion: 1, title: 'Чужая правка' },
    ]),
  ]], { kind: 'clarification', text: 'Открыть Главную?' })
  expect(forbidden.outputs).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({
    error: expect.objectContaining({ code: 'SCOPE_VIOLATION' }),
  })))
  expect((await readEntry(refs.card!, context())).entry).toMatchObject({ title: 'Стойка', version: 2 })
  expect((await readEntry(refs.task!, context())).entry).toMatchObject({ title: 'Сверка стойки', done: false, version: 1 })
})

it('Главная создаёт связанное дело и меняет карточку одной группой журнала', async () => {
  const { boards, planner } = await describeCatalog({ pool })
  const { refs } = await changeEntries([...newBoard('Монтаж'), newCard('Лампы')], context())
  const { request, reply, inputs } = await send({ sectionId: null, text: 'Создай дело «Замерить проём» и привяжи к Лампам' }, [[
    change([
      { op: 'create', area: 'planner', title: 'Замерить проём', done: false, ref: 'task' },
      { op: 'update', id: refs.card!, expectedVersion: 1, relate: ['$task'] },
    ], 'Создал дело «Замерить проём» и связал его с карточкой «Лампы».'),
  ]])
  expect(JSON.parse(inputs[0]!.data).catalog.boards).toEqual({ id: boards!.id, name: boards!.name })
  expect(reply.targets).toMatchObject([
    { kind: 'entry', area: 'planner', sectionId: planner!.id, label: 'Замерить проём' },
    { kind: 'entry', area: 'boards', sectionId: boards!.id, label: 'Лампы' },
  ])
  const taskId = reply.targets![0]!.id
  expect((await readEntry(refs.card!, context())).related).toEqual([{ id: taskId, title: 'Замерить проём', area: 'planner' }])

  const undone = await send({ sectionId: null, chatId: request.chatId, text: 'Отмени изменение' }, [[call('undo', { messageId: request.id })]])
  expect(undone.reply.outcome?.label).toBe('Отменено')
  expect((await readEntry(refs.card!, context())).related ?? []).toEqual([])
  await expect(readEntry(taskId, context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
})

it('чат досок и Главная видят теги и срок, отличают архив карточек от быстрых заметок и копируют карточку', async () => {
  const { boards } = await describeCatalog({ pool })
  const { refs } = await changeEntries([...newBoard('Пробный тираж'), newCard('Выбрать бумагу')], context())
  const id = refs.card!
  const day = '2031-02-20'
  const card = { id, tags: ['Проба', 'Бумага'], dueDate: day, shelved: false }
  const tagged = await send({ sectionId: boards!.id, text: 'Поставь теги «Проба» и «Бумага» и срок на 20 февраля' }, [[
    change([{ op: 'update', id, expectedVersion: 1, addTags: card.tags, dueDate: day }], 'Добавил теги и срок.'),
  ]])
  expect(tagged.reply.undo).toBe('available')
  expect(tagged.reply.targets).toMatchObject([{ kind: 'entry', id }])
  const results = await send({ sectionId: null, text: 'Найди карточки по тегу и сроку, убери эту в архив' }, [
    [call('findEntries', { area: 'boards', tag: 'бумага', from: day, to: day }),
      call('findEntries', { area: 'boards', tag: 'Проба', to: '2031-02-19' })],
    [call('readEntry', { id }), call('readEntry', { id: refs.column })],
    [change([{ op: 'shelve', id, expectedVersion: 2, shelved: true }], 'Убрал в архив.')],
  ])
  expect(results.outputs).toMatchObject([
    { items: [card] }, { items: [] }, { entry: card }, { children: [card] },
  ])
  const restored = await send({ sectionId: boards!.id, text: 'Верни из архива, сними срок и один тег. Сделай копию' }, [
    [call('findEntries', { tag: 'проба' }), call('findEntries', { tag: 'ПРОБА', list: 'archive', from: day })],
    [change([
      { op: 'shelve', id, expectedVersion: 3, shelved: false },
      { op: 'update', id, expectedVersion: 4, removeTags: ['Проба'], dueDate: null },
      { op: 'copy', id, expectedVersion: 5, ref: 'duplicate' },
    ], 'Вернул и скопировал.')],
  ])
  expect(restored.outputs).toMatchObject([{ items: [] }, { items: [{ ...card, shelved: true }] }])
  expect(restored.reply.targets).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'Выбрать бумагу, копия' })]))
  expect((await readEntry(refs.column!, context())).children).toMatchObject([
    { id, tags: ['Бумага'], dueDate: null }, { title: 'Выбрать бумагу, копия', tags: ['Бумага'], dueDate: null },
  ])
})

it('проверяет цели доски и карточки при ответе и перечитывании истории', async () => {
  const { boards, notes, planner } = await describeCatalog({ pool })
  const { refs } = await changeEntries([...newBoard('Макеты'), newCard('Плоскость')], context())
  const { refs: sections } = await applyPlan([{ op: 'createSection', name: 'Эскизы', ref: 'custom' }], context())
  const opened = await send({ sectionId: boards!.id, text: 'Открой Плоскость' }, [], {
    kind: 'answer', text: 'Открываю «Плоскость».', targets: [{ kind: 'entry', id: refs.card!, open: true }],
  })
  const target = { kind: 'entry', id: refs.card, label: 'Плоскость', area: 'boards', sectionId: boards!.id }
  expect(opened.done).toMatchObject({ windowId: opened.windowId, target: { ...target, open: true } })
  expect(opened.reply.targets).toEqual([target])
  await changeEntries([{ op: 'update', id: refs.card!, expectedVersion: 1, title: 'Контур', addTags: ['Калька'], dueDate: '2031-01-02' }], context())
  const later = await send({ sectionId: boards!.id, chatId: opened.request.chatId, text: 'Как она называется?' }, [])
  expect(JSON.parse(later.inputs[0]!.data).lastTargets).toEqual([{ kind: 'entry', id: refs.card, label: 'Контур' }])
  expect(later.done).not.toHaveProperty('target')

  const fromHome = await send({ sectionId: null, text: 'Найди доску «Макеты»' }, [], {
    kind: 'answer', text: 'Нашёл «Макеты».', targets: [
      { kind: 'entry', id: refs.board!, open: false }, { kind: 'entry', id: refs.column!, open: false },
    ],
  })
  expect(fromHome.reply.targets).toEqual([{ kind: 'entry', id: refs.board, label: 'Макеты', area: 'boards', sectionId: boards!.id }])

  for (const sectionId of [notes!.id, planner!.id, sections.custom!]) {
    const hidden = await send({ sectionId, text: 'Открой доску' }, [[
      call('findEntries', { list: 'titles', query: 'Контур' }), call('readEntry', { id: refs.card }),
      call('findEntries', { tag: 'Калька' }), call('findEntries', { area: 'boards', tag: 'Калька' }),
    ]], {
      kind: 'clarification', text: 'Какую запись здесь открыть?', targets: [
        { kind: 'entry', id: refs.board!, open: true }, { kind: 'entry', id: refs.card!, open: false },
      ],
    })
    expect(JSON.stringify(hidden.inputs[0]!.tools)).not.toContain('"boards"')
    expect(JSON.parse(hidden.inputs[0]!.data).catalog?.boards).toBeUndefined()
    const denied = { error: { code: 'SCOPE_VIOLATION' } }
    const empty = { items: [], more: false }
    expect(hidden.outputs).toMatchObject([empty, denied, empty, denied])
    expect(JSON.stringify(hidden.outputs)).not.toMatch(/Калька|2031-01-02|Контур/)
    expect(hidden.reply.targets).toBeUndefined()
    expect(hidden.done).not.toHaveProperty('target')
    // Восстановленная история проходит ту же проверку области, даже если в архиве есть лишняя цель.
    await db(pool).update(messages).set({
      targets: [{ kind: 'entry', id: refs.board!, label: 'Макеты', open: true }],
    }).where(eq(messages.id, hidden.reply.id))
    const page = await messagePage(pool, { chatId: hidden.request.chatId }, timeZone)
    expect(page.items.find(row => row.id === hidden.reply.id)?.targets).toBeUndefined()
  }
})

it('прикрепляет фото к карточке в чате досок', async () => {
  const { boards } = await describeCatalog({ pool })
  const { refs } = await changeEntries([...newBoard('Выкраски'), newCard('Пробная панель')], context())
  const directory = await mkdtemp(join(tmpdir(), 'noteai-board-photo-'))
  vi.stubEnv('NOTEAI_FILES_DIR', directory)
  try {
    const photo = await saveFile(pool, localFiles(), randomUUID(), 'Панель.png', Readable.from([png()]), new AbortController().signal)
    const { reply, inputs } = await send({ sectionId: boards!.id, text: 'Прикрепи фото к пробной панели', fileIds: [photo.id] }, [[
      call('changeEntries', { photos: true, commands: [{ op: 'update', id: refs.card, expectedVersion: 1 }] }),
    ]], { kind: 'saved', text: 'Прикрепил фото к карточке.' })
    expect(inputs[0]?.photos).toHaveLength(1)
    expect(reply.targets).toMatchObject([{ kind: 'entry', id: refs.card, area: 'boards' }])
    expect(await readEntry(refs.card!, context())).toMatchObject({ entry: { body: '![[Панель.png]]' }, files: [photo] })
  }
  finally {
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
})
