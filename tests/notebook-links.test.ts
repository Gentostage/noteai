import { randomUUID } from 'node:crypto'
import { beforeAll, expect, it } from 'vitest'
import type { ChatScope } from '../shared/chat'
import { journalPage } from '../server/assistant/feed'
import { db } from '../server/db'
import { chats, entries } from '../server/db/schema'
import { applyPlan, changeEntries, describeCatalog, findEntries, findEntryLinks, readEntry, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const database = db(pool)
const timeZone = 'Europe/Moscow'
const now = new Date('2032-04-01T10:00:00Z')
const context = (scope?: ChatScope) => ({ pool, scope, timeZone, now, clientId: randomUUID(), source: 'Тест ссылок в записях' })
const denied = { code: 'SCOPE_VIOLATION' }
let notes: ChatScope
let planner: ChatScope
let workshop: ChatScope
let foreignSectionId: string

async function createChat(sectionId: string): Promise<ChatScope> {
  const [chat] = await database.insert(chats).values({ sectionId, title: 'Пробный чат' }).returning({ id: chats.id })
  return { sectionId, chatId: chat!.id }
}

beforeAll(async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Пробная мастерская', ref: 'workshop' },
    { op: 'createSection', name: 'Пробная галерея', ref: 'gallery' },
  ], context())
  const catalog = await describeCatalog({ pool })
  notes = await createChat(catalog.notes!.id)
  planner = await createChat(catalog.planner!.id)
  workshop = await createChat(refs.workshop!)
  foreignSectionId = refs.gallery!
})

it('связывает ссылки с подписью и в кавычках, пропускает экранирование и Markdown-код', async () => {
  const title = 'Эскиз «Север» с пометкой "А"'
  const plain = `[[${title}]]`
  const withAlias = `[[${title}|схема стенда]]`
  const body = [
    `Кавычки: "${plain}".`,
    `Экран: \\${plain}.`,
    `Строка кода: \`${plain}\`.`,
    `Строка кода с обратной кавычкой: \`\`пометка \` ${plain}\`\`.`,
    '```md',
    plain,
    '```',
    '~~~text',
    withAlias,
    '~~~',
    `Подпись: ${withAlias}.`,
  ].join('\n')
  const { refs } = await changeEntries([
    { op: 'create', ref: 'target', area: 'planner', title },
    { op: 'create', ref: 'source', area: 'notes', title: 'Описание стенда', body },
  ], context())

  const detail = await readEntry(refs.source!, context())
  expect(detail.entry.body).toBe(body)
  expect(detail.links).toEqual([
    { at: body.indexOf(plain), targetId: refs.target, title, area: 'planner' },
    { at: body.lastIndexOf(withAlias), targetId: refs.target, title, area: 'planner' },
  ])
  expect((await readEntry(refs.target!, context())).backlinks).toEqual([
    { id: refs.source, title: 'Описание стенда', excerpt: `Кавычки: "${title}".`, area: 'notes' },
  ])
})

it('выбирает одноимённую запись по ID и различает пути в подсказке', async () => {
  const lines = [
    '🧭 Схема',
    'Явный выбор: [[Медный образец|зарисовка]]',
    'Два совпадения: [[Медный образец]]',
    'Цели пока нет: [[Заготовка для образца]]',
    'Цель пуста: [[|подпись]]',
  ]
  const body = lines.join('\r\n')
  const normalized = lines.join('\n')
  const at = normalized.indexOf('[[Медный образец|')
  const { refs } = await changeEntries([
    { op: 'create', ref: 'album', area: 'notes', title: 'Альбом материалов', folder: true },
    { op: 'create', ref: 'metal', parentId: '$album', title: 'Металлы', folder: true },
    { op: 'create', ref: 'other', parentId: '$metal', title: 'Медный образец' },
    { op: 'create', ref: 'bench', area: 'planner', title: 'Проверка фактуры' },
    { op: 'create', ref: 'selected', parentId: '$bench', title: 'Медный образец' },
    { op: 'create', ref: 'source', area: 'notes', title: 'Список материалов', body, links: [{ at, targetId: '$selected' }] },
  ], context())

  const { links } = await readEntry(refs.source!, context())
  expect(links.filter(link => link.targetId !== null)).toEqual([
    { at, targetId: refs.selected, title: 'Медный образец', area: 'planner' },
  ])
  for (const token of ['[[Медный образец]]', '[[Заготовка для образца]]']) {
    expect(links.find(link => link.at === normalized.indexOf(token))).toMatchObject({ targetId: null, title: null, area: null })
  }
  expect((await readEntry(refs.other!, context())).backlinks).toEqual([])

  const suggestions = await findEntryLinks({ query: 'меДный образец' }, context())
  expect(suggestions.more).toBe(false)
  expect(suggestions.items).toHaveLength(2)
  expect(suggestions.items).toEqual(expect.arrayContaining([
    { id: refs.other, title: 'Медный образец', path: ['Альбом материалов', 'Металлы'], area: 'notes' },
    { id: refs.selected, title: 'Медный образец', path: ['Проверка фактуры'], area: 'planner' },
  ]))

  const sourceId = refs.source!
  await changeEntries([{ op: 'update', id: sourceId, body, links: [{ at, targetId: refs.other }] }], context())
  expect((await readEntry(sourceId, context())).links.find(link => link.at === at)).toEqual({
    at, targetId: refs.other, title: 'Медный образец', area: 'notes',
  })
  expect((await readEntry(refs.selected!, context())).backlinks).toEqual([])
})

it('использует папки в пути к заметке и пропускает их при поиске и привязке ссылок', async () => {
  const title = 'Подборка рисунков'
  const folderOnly = 'Папка для эскизов'
  const body = `[[${title}]]\n[[${folderOnly}]]`
  const { refs } = await changeEntries([
    { op: 'create', ref: 'root', area: 'notes', title: folderOnly, folder: true, labelSectionId: workshop.sectionId },
    { op: 'create', ref: 'folder', parentId: '$root', title, folder: true },
    { op: 'create', ref: 'target', parentId: '$folder', title },
    { op: 'create', ref: 'source', parentId: '$root', title: 'Сверка рисунков', body },
  ], context())
  const sourceId = refs.source!
  const before = await readEntry(sourceId, context())
  expect(before.links).toEqual([
    { at: 0, targetId: refs.target, title, area: 'notes' },
    { at: body.lastIndexOf('[['), targetId: null, title: null, area: null },
  ])
  for (const scope of [undefined, notes, planner, workshop]) {
    expect(await findEntryLinks({ query: title }, context(scope))).toEqual({
      items: [{ id: refs.target, title, area: 'notes', path: [folderOnly, title] }], more: false,
    })
    expect(await findEntryLinks({ query: folderOnly }, context(scope))).toEqual({ items: [], more: false })
  }
  const rebind = { op: 'update', id: sourceId, links: [{ at: 0, targetId: refs.folder }] }
  await expect(changeEntries([rebind], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(changeEntries([rebind], context(workshop))).rejects.toMatchObject(denied)
  await expect(changeEntries([{ op: 'update', id: sourceId, linkTo: refs.folder }], context()))
    .rejects.toMatchObject({ code: 'NOT_FOUND' })
  await expect(changeEntries([{ op: 'update', id: refs.folder, linkTo: refs.target }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  expect(await readEntry(sourceId, context())).toEqual(before)
  expect(await readEntry(refs.folder!, context())).toMatchObject({ entry: { body: '' }, links: [], backlinks: [] })
})

it('показывает в обратной ссылке строку с контекстом без Markdown и пропускает строки из одних ссылок', async () => {
  const title = 'Оттиск для стенда'
  const link = `[[${title}]]`
  const body = [
    '🧭 Вводный текст', '```md', `Внутри кода ${link}`, '```',
    `> - [x] **${link}** [[Образцы]]`,
    `> - [x] **Проверить** [[${title}|оттиск]] и \`[[литерал]]\`, [свериться](https://example.test) <em>утром</em>.`,
    'Последняя строка',
  ].join('\r\n')
  const { refs } = await changeEntries([
    { op: 'create', ref: 'target', area: 'notes', title },
    { op: 'create', ref: 'mixed', area: 'notes', title: 'Сверка оттисков', body },
    { op: 'create', ref: 'only', area: 'notes', title: 'Указатель', body: `# *${link}* [[Образцы]]` },
  ], context())
  const { backlinks } = await readEntry(refs.target!, context())
  expect(backlinks).toHaveLength(2)
  expect(backlinks).toEqual(expect.arrayContaining([
    { id: refs.mixed, title: 'Сверка оттисков', excerpt: 'Проверить оттиск и [[литерал]], свериться утром.', area: 'notes' },
    { id: refs.only, title: 'Указатель', excerpt: '', area: 'notes' },
  ]))
})

it('сохраняет ID при переименовании и восстанавливает прежние ссылки при отмене правки текста', async () => {
  const body = 'К следующему показу: [[Старинная палитра|взять с собой]]'
  const { refs } = await changeEntries([
    { op: 'create', ref: 'old', area: 'notes', title: 'Старинная палитра' },
    { op: 'create', ref: 'next', area: 'notes', title: 'Пробная палитра' },
    { op: 'create', ref: 'source', area: 'planner', title: 'Подготовка показа', body },
  ], context())
  const sourceId = refs.source!
  const before = await readEntry(sourceId, context())
  await changeEntries([{ op: 'update', id: refs.old, title: 'Палитра из мастерской' }], context())
  const renamed = await readEntry(sourceId, context())
  expect(renamed.entry).toEqual(before.entry)
  expect(renamed.links).toEqual([
    { at: body.indexOf('[['), targetId: refs.old, title: 'Палитра из мастерской', area: 'notes' },
  ])

  const shifted = 'Вещи для стенда\n' + body
  await changeEntries([{ op: 'update', id: sourceId, expectedVersion: renamed.entry.version, body: shifted }], context())
  const shiftedDetail = await readEntry(sourceId, context())
  expect(shiftedDetail.links).toEqual([
    { at: shifted.indexOf('[['), targetId: refs.old, title: 'Палитра из мастерской', area: 'notes' },
  ])

  const replacement = 'Новая [[Пробная палитра]] для показа'
  const update = await changeEntries([
    { op: 'update', id: sourceId, expectedVersion: shiftedDetail.entry.version, body: replacement },
  ], context())
  const revised = await readEntry(sourceId, context())
  expect(revised.entry).toMatchObject({ body: replacement, version: shiftedDetail.entry.version + 1 })
  expect(revised.links).toEqual([
    { at: replacement.indexOf('[['), targetId: refs.next, title: 'Пробная палитра', area: 'notes' },
  ])
  expect((await readEntry(refs.old!, context())).backlinks).toEqual([])
  expect((await readEntry(refs.next!, context())).backlinks).toMatchObject([{ id: sourceId }])
  const page = await journalPage(pool, {}, timeZone, now)
  expect(page.items.find(row => row.messageId === update.groupId)).toMatchObject({
    manualGroupId: update.groupId, text: 'Подготовка показа', sectionName: 'Ежедневник',
  })

  await undoGroup(update.groupId, context())
  const restored = await readEntry(sourceId, context())
  expect(restored.entry.body).toBe(shifted)
  expect(restored.links).toEqual(shiftedDetail.links)
  expect((await readEntry(refs.old!, context())).backlinks).toMatchObject([{ id: sourceId }])
  expect((await readEntry(refs.next!, context())).backlinks).toEqual([])
})

it('скрывает удалённые записи в подсказках и обратных ссылках и возвращает связи после отмены удаления', async () => {
  const title = 'Размеры афиши'
  const body = `Сверить [[${title}]] перед печатью.`
  const { refs } = await changeEntries([
    { op: 'create', ref: 'target', area: 'notes', title },
    { op: 'create', ref: 'source', area: 'planner', title: 'Печать афиши', body },
  ], context())
  const targetId = refs.target!
  const sourceId = refs.source!
  const before = await readEntry(sourceId, context())
  const deletion = await changeEntries([{ op: 'delete', id: targetId }], context())
  await expect(readEntry(targetId, context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect(await findEntryLinks({ query: title }, context())).toEqual({ items: [], more: false })
  const replacement = await changeEntries([{ op: 'create', area: 'notes', title }], context())
  const broken = await readEntry(sourceId, context())
  expect(broken.entry).toEqual(before.entry)
  expect(broken.links).toMatchObject([{ at: body.indexOf('[['), targetId, title: null }])
  expect((await readEntry(replacement.entries[0]!.id, context())).backlinks).toEqual([])

  await undoGroup(deletion.groupId, context())
  expect((await readEntry(sourceId, context())).links).toEqual(before.links)
  expect((await readEntry(targetId, context())).backlinks).toMatchObject([{ id: sourceId }])

  const removedSource = await changeEntries([{ op: 'delete', id: sourceId }], context())
  expect((await readEntry(targetId, context())).backlinks).toEqual([])
  await undoGroup(removedSource.groupId, context())
  expect((await readEntry(targetId, context())).backlinks).toMatchObject([{ id: sourceId }])
})

it('встроенные чаты получают названия из обеих областей, читают записи своей области без обратных ссылок', async () => {
  const { refs } = await changeEntries([
    { op: 'create', ref: 'note', area: 'notes', title: 'Плакат на выставку', body: 'Скрытый текст заметки' },
    { op: 'create', ref: 'task', area: 'planner', title: 'Плакат на просушку', body: 'Проверить [[Плакат на выставку]]' },
  ], context())

  for (const scope of [notes, planner]) {
    const result = await findEntryLinks({ query: 'плакат на' }, context(scope))
    expect(result.items.map(item => item.id).sort()).toEqual([refs.note, refs.task].sort())
    expect(JSON.stringify(result)).not.toContain('Скрытый текст заметки')
  }
  expect((await readEntry(refs.note!, context())).backlinks).toMatchObject([{ id: refs.task }])
  expect((await readEntry(refs.note!, context(notes))).backlinks ?? []).toEqual([])
  await expect(readEntry(refs.task!, context(notes))).rejects.toMatchObject(denied)
  await expect(readEntry(refs.note!, context(planner))).rejects.toMatchObject(denied)
})

it('изолирует поиск и явные цели в чате пользовательского раздела по метке', async () => {
  const title = 'Пробная рамка'
  const { refs } = await changeEntries([
    { op: 'create', ref: 'local', area: 'notes', title, labelSectionId: workshop.sectionId },
    { op: 'create', ref: 'foreign', area: 'notes', title, labelSectionId: foreignSectionId },
    { op: 'create', ref: 'unlabelled', area: 'planner', title: 'Пробная рамка без метки' },
  ], context())
  const body = `См. [[${title}]] и [[Пробная рамка без метки]].`
  const { entries: [source] } = await changeEntries([
    { op: 'create', area: 'planner', title: 'Сборка рамы', body },
  ], context(workshop))
  const sourceId = source!.id
  const before = await readEntry(sourceId, context())
  expect(before.links.map(link => link.targetId)).toEqual([refs.local, null])
  expect(await findEntryLinks({ query: 'пробная рамка' }, context(workshop))).toEqual({
    items: [{ id: refs.local, title, path: [], area: 'notes' }], more: false,
  })

  for (const id of [refs.foreign!, refs.unlabelled!]) {
    await expect(readEntry(id, context(workshop))).rejects.toMatchObject(denied)
  }
  await expect(changeEntries([
    { op: 'create', title: 'Откатываемый черновик рамы' },
    { op: 'update', id: sourceId, body, links: [{ at: body.indexOf('[['), targetId: refs.foreign }] },
  ], context(workshop))).rejects.toMatchObject(denied)
  expect((await findEntries({ query: 'Откатываемый черновик рамы' }, context(workshop))).items).toEqual([])
  expect(await readEntry(sourceId, context())).toEqual(before)
})

it.each(['notes', 'planner'] as const)('правка из чата %s сохраняет вложения и соседние ссылки', async (area) => {
  const scope = area === 'notes' ? notes : planner
  const target = area === 'notes' ? 'Пробный исходник' : 'Пробный оригинал'
  const body = `Вид слева\r\n![[Разворот.png]] [[${target}]]\r\n![[Разворот.png]]`
  const { refs } = await changeEntries([
    { op: 'create', area, ref: 'target', title: target },
    { op: 'create', area, ref: 'source', title: 'Обложка', body },
  ], context())
  const id = refs.source!
  const title = 'Вид справа'
  await changeEntries([{ op: 'update', id, expectedVersion: 1, append: 'Детали' }], context(scope))
  await changeEntries([{ op: 'update', id, expectedVersion: 2, replace: { from: 'Вид слева', to: title } }], context(scope))
  const result = await readEntry(id, context())
  const expected = body.replace('Вид слева', title) + '\r\nДетали'
  expect(result.entry.body).toBe(expected)
  expect(result.links).toMatchObject([{ targetId: refs.target, at: expected.replaceAll('\r\n', '\n').indexOf(`[[${target}]]`) }])
  expect(result.entry.preview).toContain(`Разворот.png [[${target}]]`)
  expect(result.entry.preview).not.toContain('![[')
  expect(result.files).toEqual([])
  expect((await readEntry(refs.target!, context())).backlinks).toMatchObject([{ id, excerpt: `Разворот.png ${target}` }])

  const update = { op: 'update', id, expectedVersion: 3 } as const
  await expect(changeEntries([{ ...update, replace: { from: 'Разворот.png]] [[', to: 'Другой.png]] [[' } }], context(scope)))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(changeEntries([{ ...update, body: '![[Разворот.png]]' }], context(scope)))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  expect(await readEntry(id, context())).toEqual(result)
  if (area === 'planner') {
    await changeEntries([{ ...update, body: expected + '!' }], context(scope))
    expect((await readEntry(id, context())).entry.body).toBe(expected + '!')
  }
})

it('подсказывает до 20 заголовков в списке из 2 000 записей и не ищет по их тексту', async () => {
  const title = 'Архивный трафарет'
  const body = 'Исключительно в тексте: след пастели'
  const fixtures = await database.insert(entries).values(Array.from({ length: 1999 }, (_, index) => ({
    area: 'notes' as const, title: `${title} ${index + 1}`, body,
  }))).returning({ id: entries.id, title: entries.title })
  const { entries: [exact] } = await changeEntries([{ op: 'create', area: 'notes', title, body }], context())
  const page = await findEntryLinks({ query: title }, context())
  expect(page.items).toHaveLength(20)
  expect(page.more).toBe(true)
  expect(page.items[0]?.id).toBe(exact!.id)
  expect(new Set(page.items.map(item => item.id)).size).toBe(20)
  expect(page.items.every(item => item.title.startsWith(title))).toBe(true)

  const last = fixtures.find(item => item.title === `${title} 1999`)
  expect(await findEntryLinks({ query: `${title} 1999` }, context())).toEqual({
    items: [{ ...last, path: [], area: 'notes' }], more: false,
  })
  expect(await findEntryLinks({ query: 'след пастели' }, context())).toEqual({ items: [], more: false })
})
