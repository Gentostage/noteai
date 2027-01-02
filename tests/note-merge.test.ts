import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { Client, type Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import { db } from '../server/db'
import { chats, entries, entryLinks, journal, messages } from '../server/db/schema'
import { applyPlan, changeEntries, readEntry, undoGroup, undoMessage } from '../server/engine'
import { withTemporaryDatabase } from './temp-db'

const context = (pool: Pool) => ({ pool, clientId: randomUUID(), source: 'Тест переноса фрагментов заметок' })
const invalid = { code: 'VALIDATION' }
const conflict = { code: 'CONFLICT' }
const missing = { code: 'NOT_FOUND' }
const normalized = (text: string) => text.replace(/\r\n?/gu, '\n')

it('выносит заголовок и текст с прежними ссылками, сохраняет CRLF, метку и папку и отменяется одной группой', () => withTemporaryDatabase(async (pool) => {
  const { refs: labels } = await applyPlan([{ op: 'createSection', name: 'Эскизы', ref: 'label' }], context(pool))
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Папка материалов', folder: true, labelSectionId: labels.label, ref: 'folder' },
    { op: 'create', area: 'notes', title: 'Прежняя ведомость', ref: 'renamed' },
    { op: 'create', area: 'notes', title: 'Старая проба', ref: 'deleted' },
  ], context(pool))
  const leading = 'До фрагмента 🙂  \r\n\r\n'
  const movedBody = 'См. [[Прежняя ведомость#Свод|свод]], [[Старая проба]] и ![[схема.png]].\r\n'
  const selected = '## Вырез \\[А\\] | лист\r\n' + movedBody
  const tail = '\r\nПосле [[Прежняя ведомость]].  \r\n'
  const body = leading + selected + tail
  const old = [
    { at: normalized(body).indexOf('[['), targetId: refs.renamed!, headingAt: 'Прежняя ведомость'.length },
    { at: normalized(body).indexOf('[[Старая'), targetId: refs.deleted! },
    { at: normalized(body).lastIndexOf('[['), targetId: refs.renamed! },
  ]
  const { refs: source } = await changeEntries([
    { op: 'create', parentId: refs.folder, title: 'Черновик', body, links: old, ref: 'note' },
    { op: 'update', id: refs.renamed, title: 'Новая ведомость' },
    { op: 'delete', id: refs.deleted },
  ], context(pool))
  const id = source.note!
  const from = normalized(leading).length
  const to = from + normalized(selected).length
  const commands = [{ op: 'extractNote', id, expectedVersion: 1, from, to }]
  const request = { ...context(pool), onCommit: vi.fn() }
  const result = await changeEntries(commands, request)
  expect(await changeEntries(commands, request)).toEqual(result)
  expect(request.onCommit).toHaveBeenCalledTimes(1)
  await expect(changeEntries(commands, context(pool))).rejects.toMatchObject(conflict)

  const extracted = await readEntry(result.refs.extracted!, context(pool))
  expect(extracted.entry).toMatchObject({
    area: 'notes', title: 'Вырез [А] | лист', body: movedBody, parentId: refs.folder, labelSectionId: labels.label, version: 1,
  })
  expect(extracted.links).toMatchObject([
    { ...old[0], at: movedBody.indexOf('[['), title: 'Новая ведомость' },
    { ...old[1], at: movedBody.indexOf('[[Старая'), title: null },
  ])
  const rest = leading + '[[Вырез (А) ∣ лист]]' + tail
  expect(await readEntry(id, context(pool))).toMatchObject({
    entry: { body: rest, version: 2 },
    links: [{ at: from, targetId: extracted.entry.id }, { ...old[2], at: normalized(rest).lastIndexOf('[[') }],
  })
  await undoGroup(result.groupId, context(pool))
  expect(await readEntry(id, context(pool))).toMatchObject({ entry: { body, version: 3 }, links: old })
  await expect(readEntry(extracted.entry.id, context(pool))).rejects.toMatchObject(missing)
}))

it('не разрезает символы, вложения и ссылки и при позднем заголовке переносит весь текст', () => withTemporaryDatabase(async (pool) => {
  const withLink = '## [Справка](https://example.invalid/path)\nТекст'
  const tooLong = '## ' + 'ы'.repeat(301) + '\nВажное замечание'
  const selected = '🙂 Первая *строка*\n## Подробности\n[[Цель]] и ![[схема.png]]'
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', ref: 'target', title: 'Цель' },
    { op: 'create', area: 'notes', ref: 'source', title: 'Перенести текст', body: selected },
    { op: 'create', area: 'notes', ref: 'long', title: 'Перенести заголовок', body: tooLong },
    { op: 'create', area: 'notes', ref: 'url', title: 'Внешняя ссылка', body: withLink },
  ], context(pool))
  await expect(changeEntries([{ op: 'extractNote', id: refs.url, expectedVersion: 1, from: 0, to: withLink.length }], context(pool)))
    .rejects.toMatchObject(invalid)
  expect((await readEntry(refs.url!, context(pool))).entry).toMatchObject({ body: withLink, version: 1 })
  await expect(changeEntries([{ op: 'extractNote', id: refs.long, expectedVersion: 1, from: 0, to: tooLong.length }], context(pool)))
    .rejects.toMatchObject(invalid)
  expect((await readEntry(refs.long!, context(pool))).entry).toMatchObject({ body: tooLong, version: 1 })
  const command = { op: 'extractNote', id: refs.source, expectedVersion: 1 }
  for (const range of [
    { from: 1, to: 5 }, { from: 0, to: selected.length + 1 },
    { from: selected.indexOf('Цель'), to: selected.length },
    { from: 0, to: selected.indexOf('схема') + 1 },
  ]) {
    await expect(changeEntries([{ ...command, ...range }], context(pool))).rejects.toMatchObject(invalid)
    expect((await readEntry(refs.source!, context(pool))).entry).toMatchObject({ body: selected, version: 1 })
  }
  const { refs: result } = await changeEntries([{ ...command, from: 0, to: selected.length }], context(pool))
  expect(await readEntry(result.extracted!, context(pool))).toMatchObject({
    entry: { title: '🙂 Первая строка', body: selected },
    links: [{ targetId: refs.target }],
  })
}))

it('проверяет обе версии, область цели и пределы текста и тегов до любых правок', () => withTemporaryDatabase(async (pool) => {
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Исходная', ref: 'source', body: 'Содержимое' },
    { op: 'create', area: 'notes', title: 'Целевая', ref: 'target', body: 'Изначальный текст' },
    { op: 'create', title: 'Чужая область', ref: 'task' },
    { op: 'create', area: 'notes', title: 'Длинная', ref: 'long', body: 'а'.repeat(100_000) },
    { op: 'create', area: 'notes', title: 'Полный набор', ref: 'tagged', addTags: Array.from({ length: 20 }, (_, i) => `Проба ${i + 1}`) },
    { op: 'update', id: '$source', addTags: ['Ещё'] },
    { op: 'create', area: 'notes', title: 'Незакрытый код', ref: 'code', body: '```\nтекст' },
  ], context(pool))
  const cmd = { op: 'mergeNotes', id: refs.source!, expectedVersion: 2, targetVersion: 1 }
  for (const [command, error] of [
    [{ ...cmd, targetId: refs.target, expectedVersion: 1 }, conflict],
    [{ ...cmd, targetId: refs.target, targetVersion: 2 }, conflict],
    [{ ...cmd, targetId: refs.source }, invalid],
    [{ ...cmd, targetId: refs.task }, missing],
    [{ ...cmd, targetId: refs.long }, invalid],
    [{ ...cmd, targetId: refs.tagged }, invalid],
    [{ ...cmd, targetId: refs.code }, invalid],
  ] as const) {
    await expect(changeEntries([command], context(pool))).rejects.toMatchObject(error)
  }
  expect((await readEntry(refs.source!, context(pool))).entry).toMatchObject({ body: 'Содержимое', version: 2 })
  expect((await readEntry(refs.target!, context(pool))).entry).toMatchObject({ body: 'Изначальный текст', version: 1 })
}))

async function measure<T>(operation: () => Promise<T>) {
  const driver = vi.spyOn(Client.prototype, 'query')
  const start = performance.now()
  try {
    const result = await operation()
    return { result, statements: driver.mock.calls.length, elapsed: performance.now() - start }
  }
  finally { driver.mockRestore() }
}

async function mergeSample(pool: Pool, count: number) {
  const fromTitle = `Материалы ${count}`
  const toTitle = `Каталог ${count}`
  const headingAt = fromTitle.length
  const oldTarget = `Перечень\r\n[[${fromTitle}#Цвет]]`
  const oldSource = `См. [[${toTitle}]] и ![[образец.png]].\r\n`
  const reference = `[[${fromTitle}#Цвет|палитра]]`
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', ref: 'source', title: fromTitle, addTags: ['Общий', 'Материалы'] },
    { op: 'create', area: 'notes', ref: 'target', title: toTitle, addTags: ['Общий', 'Каталог'], body: oldTarget,
      links: [{ at: normalized(oldTarget).indexOf('[['), targetId: '$source', headingAt }] },
    { op: 'update', id: '$source', body: oldSource, links: [{ at: 4, targetId: '$target' }] },
    { op: 'create', area: 'boards', ref: 'board', title: `Доска ${count}`, folder: true },
    { op: 'create', parentId: '$board', ref: 'column', title: 'Сборка', folder: true },
    { op: 'create', parentId: '$column', ref: 'card', title: 'Сверка', body: reference,
      relate: ['$source', '$target'], links: [{ at: 0, targetId: '$source', headingAt }] },
    { op: 'shelve', id: '$card', shelved: true },
  ], context(pool))
  const source = refs.source!
  const target = refs.target!
  const card = refs.card!
  const external = await changeEntries(Array.from({ length: count - 1 }, (_, index) => ({
    op: 'create', title: `Копия ссылки ${index}`, area: index % 2 ? 'notes' : 'planner',
    body: reference, links: [{ at: 0, targetId: source, headingAt }],
  })), context(pool))
  const ids = [...external.entries.map(entry => entry.id), card]
  const bindings = () => db(pool).select().from(entryLinks).where(inArray(entryLinks.sourceId, ids))
  const revisions = () => db(pool).select({ id: entries.id, body: entries.body, version: entries.version, editedAt: entries.editedAt })
    .from(entries).where(inArray(entries.id, ids))
  const edited = new Map((await revisions()).map(row => [row.id, row.editedAt]))
  const request = context(pool)
  const commands = [{ op: 'mergeNotes', id: source, expectedVersion: 2, targetId: target, targetVersion: 1 }]
  const merged = await measure(() => changeEntries(commands, request))
  expect(merged.result.refs.merged).toBe(target)
  expect(await changeEntries(commands, request)).toEqual(merged.result)
  const snapshots = await db(pool).select().from(journal).where(eq(journal.groupId, merged.result.groupId))
  expect(snapshots).toHaveLength(count + 2)
  const sources = snapshots.filter(row => ids.includes(row.after.id))
  expect(new Set(sources.map(row => row.after.id)).size).toBe(count)
  for (const row of sources) expect(row).toMatchObject({
    before: { links: [{ at: 0, targetId: source, headingAt }] },
    after: { links: [{ at: 0, targetId: target, headingAt }] },
  })
  expect((await bindings()).filter(link => link.targetId === target && link.headingAt === headingAt)).toHaveLength(count)
  expect((await revisions()).every(row =>
    row.body === reference && row.editedAt === edited.get(row.id) && row.version === (row.id === card ? 3 : 2),
  )).toBe(true)
  expect(await readEntry(card, context(pool))).toMatchObject({ related: [{ id: target }] })
  expect(await readEntry(target, context(pool))).toMatchObject({
    entry: { body: oldTarget + '\r\n\r\n' + `## ${fromTitle}\r\n\r\n` + oldSource, tags: ['Общий', 'Каталог', 'Материалы'], version: 2 },
    links: [{ targetId: target, headingAt }, { targetId: target }],
  })
  expect((await readEntry(target, context(pool))).backlinks.map(link => link.id)).not.toContain(target)
  await expect(readEntry(source, context(pool))).rejects.toMatchObject(missing)
  const undo = await measure(() => undoGroup(merged.result.groupId, context(pool)))
  expect((await bindings()).filter(link => link.targetId === source && link.headingAt === headingAt)).toHaveLength(count)
  expect((await revisions()).every(row =>
    row.body === reference && row.editedAt === edited.get(row.id) && row.version === (row.id === card ? 4 : 3),
  )).toBe(true)
  expect(await readEntry(card, context(pool))).toMatchObject({ related: [{ id: source }, { id: target }] })
  expect(await readEntry(source, context(pool))).toMatchObject({ entry: { body: oldSource, version: 4 }, links: [{ targetId: target }] })
  expect(await readEntry(target, context(pool))).toMatchObject({ entry: { body: oldTarget, version: 3 }, links: [{ targetId: source, headingAt }] })
  console.info(`${count} источников, объединение ${merged.elapsed.toFixed(1)} мс (${merged.statements} SQL), отмена ${undo.elapsed.toFixed(1)} мс (${undo.statements} SQL)`)
  return { merge: merged.statements, undo: undo.statements }
}

it('пакетно обновляет и отменяет сто источников, сохраняя снимки ссылок и время правки', () => withTemporaryDatabase(async (pool) => {
  const small = await mergeSample(pool, 3)
  const large = await mergeSample(pool, 100)
  expect(small.merge).toBeGreaterThan(0)
  expect(small.undo).toBeGreaterThan(0)
  expect(large.merge).toBeLessThanOrEqual(small.merge + 2)
  expect(large.undo).toBeLessThanOrEqual(small.undo + 2)
  expect(large.undo).toBeLessThanOrEqual(35)
}))

it('отказывает в отмене всего объединения, если один из внешних источников уже изменён', () => withTemporaryDatabase(async (pool) => {
  const body = 'См. [[Рабочая опись]].'
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Рабочая опись', ref: 'source', body: 'Материалы' },
    { op: 'create', area: 'notes', title: 'Готовая опись', ref: 'target', body: 'Сверка' },
    { op: 'create', area: 'notes', title: 'Подборка', ref: 'one', body },
    { op: 'create', title: 'Сверить список', ref: 'two', body },
  ], context(pool))
  const result = await changeEntries([
    { op: 'mergeNotes', id: refs.source, expectedVersion: 1, targetId: refs.target, targetVersion: 1 },
  ], context(pool))
  await changeEntries([{ op: 'update', id: refs.one, expectedVersion: 2, append: 'Проверили состав.' }], context(pool))
  const active = () => Promise.all([refs.target!, refs.one!, refs.two!].map(id => readEntry(id, context(pool))))
  const afterEdit = await active()
  await expect(undoGroup(result.groupId, context(pool))).rejects.toMatchObject(conflict)
  expect(await active()).toEqual(afterEdit)
  await expect(readEntry(refs.source!, context(pool))).rejects.toMatchObject(missing)
  expect(afterEdit[1]!.links).toMatchObject([{ targetId: refs.target }])
  expect(afterEdit[2]).toMatchObject({ entry: { body, version: 2 }, links: [{ targetId: refs.target }] })
}))

it('после объединения прежний чат и старое окно не восстанавливают цель ссылки поверх новой версии', () => withTemporaryDatabase(async (pool) => {
  const { refs: labels } = await applyPlan([
    { op: 'createSection', name: 'Цвета', ref: 'own' }, { op: 'createSection', name: 'Тираж', ref: 'other' },
  ], context(pool))
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Местная ведомость', labelSectionId: labels.own, ref: 'local' },
    { op: 'create', area: 'notes', title: 'Общая ведомость', labelSectionId: labels.other, ref: 'destination' },
  ], context(pool))
  const [chat] = await db(pool).insert(chats).values({ sectionId: labels.own, title: 'Чат цветов' }).returning()
  const scope = { chatId: chat!.id, sectionId: labels.own! }
  const [message] = await db(pool).insert(messages).values({
    chatId: chat!.id, role: 'user', status: 'done', clientId: randomUUID(), text: 'Запиши ссылку на местную ведомость.',
  }).returning()
  const { refs: source } = await changeEntries([
    { op: 'create', area: 'notes', ref: 'note', title: 'Проверка', body: 'См. [[Местная ведомость]].' },
  ], { ...context(pool), scope, messageId: message!.id })
  const merge = [{ op: 'mergeNotes', id: refs.local, expectedVersion: 1, targetId: refs.destination, targetVersion: 1 }]
  await expect(changeEntries(merge, { ...context(pool), scope })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await changeEntries(merge, context(pool))
  await expect(undoMessage(message!.id, { ...context(pool), scope })).rejects.toMatchObject(conflict)
  await expect(changeEntries([
    { op: 'update', id: source.note, expectedVersion: 1, body: 'См. [[Местная ведомость]].', links: [{ at: 4, targetId: refs.local }] },
  ], context(pool))).rejects.toMatchObject(conflict)
  expect(await readEntry(source.note!, context(pool))).toMatchObject({
    entry: { version: 2, body: 'См. [[Местная ведомость]].' }, links: [{ targetId: refs.destination }],
  })
}))
