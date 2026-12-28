import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { createChat } from '../server/assistant/chat'
import { messagePage } from '../server/assistant/feed'
import type { ModelInput, ModelReply, ToolCall } from '../server/assistant/provider'
import { callTool } from '../server/assistant/tools'
import { applyPlan, changeEntries, describeCatalog, readEntry } from '../server/engine'
import type { EntryPage, EntryResult, EntrySuggestions } from '../shared/planner'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const timeZone = 'Europe/Moscow'
const now = new Date('2032-04-01T10:00:00Z')
const context = () => ({ pool, timeZone, now, source: 'Тест чата заметок', clientId: randomUUID() })
const areas = ['notes', 'planner'] as const
const call = (name: string, input: unknown): ToolCall => ({ id: randomUUID(), name, arguments: JSON.stringify(input) })
const change = (...commands: object[]) => call('changeEntries', { commands })
const denied = { error: { code: 'SCOPE_VIOLATION' } }
const clarification = (text: string): ModelReply => ({ kind: 'clarification', text })

type Batch = ToolCall[] | ((outputs: unknown[]) => ToolCall[])

async function send(sectionId: string | null, text: string, batches: Batch[],
  answer: ModelReply = { kind: 'saved', text: 'Готово.' }, chatId: string | null = null) {
  const outputs: unknown[] = []
  const inputs: ModelInput[] = []
  const chat = createChat({ pool, timeZone, now, provider: {
    start(input) {
      inputs.push(input)
      let next = 0
      return { async step({ results }) {
        outputs.push(...results.map(result => JSON.parse(result.output)))
        const batch = batches[next++]
        return batch ? { calls: typeof batch === 'function' ? batch(outputs) : batch } : { calls: [], reply: answer }
      } }
    },
  } })
  try {
    const request = await chat.send({ sectionId, chatId, text, clientId: randomUUID() })
    await chat.idle()
    const page = await messagePage(pool, { chatId: request.chatId, limit: 1 }, timeZone)
    return { request, outputs, inputs, reply: page.items.find(row => row.replyTo === request.id)! }
  }
  finally { await chat.close() }
}

it.each(areas)('в чате %s виден свой текст и доступны чужие заголовки для ссылок', async (area) => {
  const sectionId = (await describeCatalog({ pool }))[area]!.id
  const otherArea = area === 'notes' ? 'planner' : 'notes'
  const title = area === 'notes' ? 'Цветовая шкала' : 'Пробный короб'
  const ownBody = 'Выверить отступ у края'
  const foreignBody = 'Малиновая полоса под клапаном'
  const { refs } = await changeEntries([
    { op: 'create', ref: 'own', area, title, body: ownBody },
    { op: 'create', ref: 'foreign', area: otherArea, title, body: foreignBody },
  ], context())
  const response = clarification('Уточните, какую запись связать?')
  const { request, outputs, reply } = await send(sectionId, 'Найди записи с этим названием', [
    [
      call('findEntries', { area, query: title }),
      call('findEntries', { list: 'titles', query: title }),
      call('findEntries', { list: 'titles', query: foreignBody }),
    ],
    (results) => {
      const { items } = results[1] as EntrySuggestions
      return [
        call('readEntry', { id: refs.own }),
        call('readEntry', { id: items.find(item => item.area === otherArea)!.id }),
        call('findEntries', { area: otherArea, query: title }),
      ]
    },
  ], response)
  expect(reply).toMatchObject({ status: 'done', text: response.text })
  expect(reply.steps.map(step => step.ok)).toEqual([true, true, true, true, false, false])
  expect(outputs).toMatchObject([
    { items: [{ id: refs.own, preview: ownBody }] },
    { items: expect.any(Array) },
    { items: [] },
    { entry: { id: refs.own, body: ownBody } },
    denied, denied,
  ])
  const { items } = outputs[1] as EntrySuggestions
  expect(items).toHaveLength(2)
  expect(items).toEqual(expect.arrayContaining([
    { id: refs.own, area, title, path: [] },
    { id: refs.foreign, area: otherArea, title, path: [] },
  ]))
  expect(JSON.stringify(outputs)).not.toContain(foreignBody)

  const scope = { sectionId, chatId: request.chatId }
  for (const command of [
    { op: 'update', id: refs.foreign, expectedVersion: 1, append: 'Чужая правка' },
    { op: 'create', area: otherArea, title: 'Чужая запись' },
  ]) {
    await expect(callTool(change(command), { ...context(), scope })).rejects.toMatchObject(denied.error)
  }
  expect((await readEntry(refs.foreign!, context())).entry).toMatchObject({ body: foreignBody, version: 1 })
})

it.each(areas)('чат %s создаёт запись, дополняет её и заменяет фрагмент, сохраняя связь по ID', async (area) => {
  const sectionId = (await describeCatalog({ pool }))[area]!.id
  const otherArea = area === 'notes' ? 'planner' : 'notes'
  const title = area === 'notes' ? 'Сверка стенда' : 'Сверка стойки'
  const targetTitle = area === 'notes' ? 'Лист образцов' : 'Эскиз панели'
  const body = '# Подготовка\n\nВзять белую бумагу.\n\nСверить поля.'
  const addition = 'Добавить линейку.'
  const { refs } = await changeEntries([
    { op: 'create', area, title: targetTitle },
    { op: 'create', ref: 'target', area: otherArea, title: targetTitle },
  ], context())

  const { reply, outputs } = await send(sectionId, 'Запиши сверку, поправь цвет бумаги и свяжи с записью в соседнем разделе', [
    [change({ op: 'create', title, body })],
    [call('findEntries', { query: title }), call('findEntries', { list: 'titles', query: targetTitle })],
    (results) => {
      const { id, version } = (results[1] as EntryPage).items[0]!
      const target = (results[2] as EntrySuggestions).items.find(item => item.area === otherArea)!
      return [change(
        { op: 'update', id, expectedVersion: version, append: addition },
        { op: 'update', id, expectedVersion: version + 1, linkTo: target.id },
        { op: 'update', id, expectedVersion: version + 2, replace: { from: 'белую', to: 'плотную серую' } },
        { op: 'update', id, expectedVersion: version + 3, title: `${title} к показу` },
      )]
    },
  ])
  expect(reply).toMatchObject({ status: 'done', undo: 'available' })
  expect(reply.steps.map(step => step.ok)).toEqual([true, true, true, true])
  const { id } = (outputs[0] as EntryResult).entries[0]!
  const detail = await readEntry(id, context())
  expect(detail.entry).toMatchObject({
    area, title: `${title} к показу`, body: `# Подготовка\n\nВзять плотную серую бумагу.\n\nСверить поля.\n${addition}\n[[${targetTitle}]]`,
  })
  expect(detail.links).toMatchObject([{ title: targetTitle, targetId: refs.target, area: otherArea }])
})

it('Главная пишет в оба раздела сразу и отменяет их одной командой', async () => {
  const title = 'Раскладка рам'
  const body = 'Верхний край и нижний край'
  const { request, reply, outputs } = await send(null, 'Запиши раскладку и назначь осмотр', [[change(
    { op: 'create', ref: 'note', area: 'notes', title, body },
    { op: 'create', ref: 'task', area: 'planner', title: 'Осмотреть рамы', startDate: '2032-04-03', done: false },
  )]])
  expect(reply).toMatchObject({
    status: 'done', undo: 'available', outcome: { label: 'Добавлены 1 заметка, 1 запись в ежедневнике' },
  })
  expect(reply.proposal).toBeUndefined()
  const { refs } = outputs[0] as EntryResult
  const noteId = refs.note!
  const taskId = refs.task!
  expect((await readEntry(noteId, context())).entry).toMatchObject({ area: 'notes', title, body })
  expect((await readEntry(taskId, context())).entry).toMatchObject({ area: 'planner', startDate: '2032-04-03', done: false })

  const update = { op: 'update', id: noteId, expectedVersion: 1 }
  const scope = { sectionId: null, chatId: request.chatId }
  for (const fields of [
    { body: 'Переписанный текст' },
    { append: 'Проверить рамку', replace: { from: 'Верхний', to: 'Левый' } },
  ]) {
    await expect(callTool(change({ ...update, ...fields }), { ...context(), scope }))
      .rejects.toMatchObject({ code: 'VALIDATION' })
  }
  const question = clarification('Какой край нужно заменить?')
  const failed = await send(null, 'Замени край на кромку', [[change(
    { ...update, title: 'Незавершённая правка' },
    { ...update, expectedVersion: 2, replace: { from: 'край', to: 'кромку' } },
  )]], question, request.chatId)
  expect(failed.reply).toMatchObject({ status: 'done', text: question.text, steps: [{ ok: false }], changes: [] })
  expect(failed.outputs).toMatchObject([{ error: { code: 'VALIDATION' } }])
  expect((await readEntry(noteId, context())).entry).toMatchObject({ title, body, version: 1 })

  const undone = await send(null, 'Отмени создание заметки и дела', [
    [call('undo', { messageId: request.id })],
  ], undefined, request.chatId)
  expect(undone.reply).toMatchObject({ status: 'done', outcome: { label: 'Отменено' } })
  for (const id of [noteId, taskId]) await expect(readEntry(id, context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
})

it('через чат заметок отличает папку от одноимённой заметки, создаёт папку с переносом и отменяет их вместе', async () => {
  const sectionId = (await describeCatalog({ pool })).notes!.id
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', ref: 'folder', folder: true, title: 'Выкройки' },
    { op: 'create', area: 'notes', ref: 'note', title: 'Выкройки', body: 'Сверить размер.' },
  ], context())
  const { request, outputs, inputs, reply } = await send(sectionId, 'Создай в Выкройках папку Черновики и перенеси туда заметку Выкройки', [
    [
      call('findEntries', { query: 'Выкройки' }),
      call('findEntries', { query: 'Выкройки', folder: true }),
      call('findEntries', { query: 'Выкройки', folder: false }),
      call('findEntries', { query: 'Выкройки', list: 'titles' }),
    ],
    (results) => {
      const parent = (results[1] as EntryPage).items[0]!
      const { id, version } = (results[2] as EntryPage).items[0]!
      return [change(
        { op: 'create', area: 'notes', title: 'Черновики', folder: true, ref: 'newFolder', parentId: parent.id },
        { op: 'move', id, expectedVersion: version, parentId: '$newFolder' },
      )]
    },
  ])
  expect(inputs[0]?.tools.find(tool => tool.name === 'findEntries')?.parameters).toMatchObject({ properties: { folder: { type: 'boolean' } } })
  const { items } = outputs[0] as EntryPage
  expect(items.map(({ id, folder }) => ({ id, folder }))).toEqual(expect.arrayContaining([
    { id: refs.folder, folder: true }, { id: refs.note, folder: false },
  ]))
  expect(items).toHaveLength(2)
  expect(outputs.slice(1, 4)).toMatchObject([
    { items: [{ id: refs.folder, folder: true }] }, { items: [{ id: refs.note, folder: false }] }, { items: [{ id: refs.note }] },
  ])
  const created = (outputs[4] as EntryResult).refs.newFolder!
  expect(reply).toMatchObject({
    status: 'done', undo: 'available',
    steps: [
      { ok: true, label: 'Проверил заметки и папки' }, { ok: true, label: 'Проверил папки' },
      { ok: true, label: 'Проверил заметки' }, { ok: true },
      { ok: true, label: 'Добавлена 1 папка · Перемещена 1 заметка' },
    ],
    outcome: { label: 'Добавлена 1 папка · Перемещена 1 заметка' },
  })
  expect(await readEntry(created, context())).toMatchObject({
    entry: { title: 'Черновики', area: 'notes', folder: true, body: '', parentId: refs.folder },
    children: [{ id: refs.note, parentId: created, folder: false }],
  })
  const undone = await send(sectionId, 'Отмени создание с переносом', [[call('undo', { messageId: request.id })]], undefined, request.chatId)
  expect(undone.reply).toMatchObject({ status: 'done', outcome: { label: 'Отменено' } })
  await expect(readEntry(created, context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect((await readEntry(refs.note!, context())).entry).toMatchObject({ parentId: null, body: 'Сверить размер.' })
})

it('чат пользовательского раздела работает с папками своей метки и удаляет папку вместе с содержимым', async () => {
  const { refs: labels } = await applyPlan([
    { op: 'createSection', name: 'Раскладки', ref: 'own' },
    { op: 'createSection', name: 'Материалы', ref: 'foreign' },
  ], context())
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', ref: 'own', folder: true, title: 'Подборка', labelSectionId: labels.own },
    { op: 'create', area: 'notes', ref: 'note', title: 'Сетка', parentId: '$own' },
    { op: 'create', area: 'notes', ref: 'destination', folder: true, title: 'Рабочая', labelSectionId: labels.own },
    { op: 'create', area: 'notes', ref: 'foreign', folder: true, title: 'Подборка', labelSectionId: labels.foreign },
  ], context())
  const { request, reply, outputs } = await send(labels.own!, 'Найди папку Подборка и попробуй поместить её в папку другого раздела', [
    [call('findEntries', { area: 'notes', folder: true, query: 'Подборка' }), call('readEntry', { id: refs.own })],
    [call('readEntry', { id: refs.foreign }), change({ op: 'move', id: refs.own, expectedVersion: 1, parentId: refs.foreign })],
  ], clarification('В какую доступную папку перенести подборку?'))
  expect(reply).toMatchObject({ status: 'done', steps: [
    { ok: true, label: 'Проверил папки' }, { ok: true, label: 'Открыл папку' }, { ok: false }, { ok: false },
  ] })
  expect(outputs).toMatchObject([
    { items: [{ id: refs.own, labelSectionId: labels.own }] },
    { entry: { id: refs.own, folder: true }, children: [{ id: refs.note, labelSectionId: labels.own }] }, denied, denied,
  ])

  const moved = await send(labels.own!, 'Переименуй Подборку в Макеты и перенеси в Рабочую', [[change(
    { op: 'update', id: refs.own, expectedVersion: 1, title: 'Макеты' },
    { op: 'move', id: refs.own, expectedVersion: 2, parentId: refs.destination },
  )]], undefined, request.chatId)
  expect(moved.reply).toMatchObject({ status: 'done', outcome: { label: 'Изменена 1 папка · Перемещена 1 папка' } })
  expect(await readEntry(refs.own!, context())).toMatchObject({
    entry: { title: 'Макеты', parentId: refs.destination, version: 3 },
    children: [{ id: refs.note, labelSectionId: labels.own }],
  })

  const question = clarification('Подтвердите удаление папки «Макеты» вместе с содержимым.')
  const asked = await send(labels.own!, 'Удали папку Макеты', [], question, request.chatId)
  expect(asked.reply).toMatchObject({ status: 'done', text: question.text, steps: [] })
  const deleted = await send(labels.own!, 'Подтверждаю удаление папки Макеты', [[change(
    { op: 'delete', id: refs.own, expectedVersion: 3 },
  )]], undefined, request.chatId)
  expect(deleted.reply).toMatchObject({ status: 'done', undo: 'available', outcome: { label: 'Удалены 1 папка, 1 заметка' } })
  for (const id of [refs.own!, refs.note!]) await expect(readEntry(id, context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect((await readEntry(refs.foreign!, context())).entry).toMatchObject({ title: 'Подборка', folder: true, version: 1 })
})
