import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { ChatScope } from '../shared/chat'
import { widgetsForHome, type WidgetMeta } from '../shared/widgets'
import { changesByMessage } from '../server/assistant/feed'
import { db } from '../server/db'
import { chats, journal, messages, sections } from '../server/db/schema'
import { applyPlan, changeWidgets, describeCatalog, listWidgets, undoGroup, undoMessage } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = (scope?: ChatScope, messageId?: string) => ({
  pool, clientId: randomUUID(), source: 'Настройка Главной', scope, messageId,
})
const target = (item: WidgetMeta) => ({ sectionId: item.sectionId, widgetId: item.id, expectedVersion: item.version })
const readWidgets = (sectionId: string) => listWidgets({ pool, sectionId })
const titles = (items: WidgetMeta[]) => items.map(item => item.title)

async function createSections(...names: string[]) {
  const { refs } = await applyPlan(names.map((name, i) => ({ op: 'createSection', name, ref: `s${i}` })), context())
  return names.map((_, i) => refs[`s${i}`]!)
}

async function createWidgets(sectionId: string, ...titles: string[]) {
  const { refs } = await applyPlan([
    { op: 'createCollection', sectionId, name: 'Записи', ref: 'table' },
  ], context())
  await changeWidgets(titles.map(title => ({
    op: 'create', sectionId, title, template: 'number',
    bindings: { value: { kind: 'query', key: 'total', query: {
      collectionId: refs.table, aggregates: [{ op: 'count', key: 'total' }],
    } } },
  })), context())
  return { items: await readWidgets(sectionId), collectionId: refs.table! }
}

async function chat(sectionId: string | null): Promise<ChatScope> {
  const [row] = await db(pool).insert(chats).values({ sectionId, title: 'Порядок разделов' }).returning({ id: chats.id })
  return { chatId: row!.id, sectionId }
}

it('сохраняет скрытый раздел в каталоге, меняет общий порядок и отменяет настройки одной группой', async () => {
  const [first, second, third] = await createSections('Альбомы', 'Путешествия', 'Покупки')
  const before = await describeCatalog({ pool })
  const ids = new Set([first, second, third])
  const changed = await applyPlan([
    { op: 'setSectionHome', sectionId: second, hidden: true },
    { op: 'moveSection', sectionId: third, beforeId: first },
  ], { ...context(), expectedSchemaVersion: before.schemaVersion })

  const after = await describeCatalog({ pool })
  expect(after.sections.filter(section => ids.has(section.id)).map(section => section.id)).toEqual([third, first, second])
  expect(after.sections.find(section => section.id === second)).toMatchObject({ hiddenOnHome: true, archived: false })
  await expect(applyPlan([{ op: 'setSectionHome', sectionId: second, hidden: false }], {
    ...context(), expectedSchemaVersion: before.schemaVersion,
  })).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(applyPlan([{
    op: 'moveSection', sectionId: first, beforeId: null,
    expectedVersion: before.sections.find(section => section.id === first)!.version,
  }], context())).rejects.toMatchObject({ code: 'CONFLICT' })

  const [fourth] = await createSections('Подписки')
  ids.add(fourth)
  await undoGroup(changed.groupId, context())
  const restored = await describeCatalog({ pool })
  expect(restored.sections.filter(section => ids.has(section.id)).map(section => section.id)).toEqual([first, second, third, fourth])
  expect(restored.sections.find(section => section.id === second)?.hiddenOnHome).toBe(false)
})

it('поднимает третий виджет в подборку, оставляет все закреплённые и сохраняет независимый порядок обзора', async () => {
  const [sectionId] = await createSections('Спорт')
  const { items: initial } = await createWidgets(sectionId!, 'Сегодня', 'Неделя', 'Месяц', 'Год')
  const [first, , third] = initial
  const move = { op: 'moveHome', ...target(third!), beforeId: first!.id }
  expect(titles(widgetsForHome(initial))).toEqual(['Сегодня', 'Неделя'])
  const promotion = await changeWidgets([move], context())
  let items = await readWidgets(sectionId!)
  expect(titles(items)).toEqual(titles(initial))
  expect(titles(widgetsForHome(items))).toEqual(['Месяц', 'Сегодня'])
  await expect(changeWidgets([move], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await undoGroup(promotion.groupId, context())
  items = await readWidgets(sectionId!)
  expect(items.map(item => item.homePosition)).toEqual([null, null, null, null])

  const local = await chat(sectionId!)
  await changeWidgets(items.filter(item => item.title !== 'Неделя').map(item => ({
    op: 'pin', ...target(item), pinned: true,
  })), context(local))
  items = await readWidgets(sectionId!)
  expect(titles(widgetsForHome(items))).toEqual(['Сегодня', 'Месяц', 'Год'])
  const arrangement = await changeWidgets([{ op: 'moveHome', ...target(items[0]!), beforeId: null }], context())
  items = await readWidgets(sectionId!)
  expect(titles(items)).toEqual(titles(initial))
  expect(titles(widgetsForHome(items))).toEqual(['Месяц', 'Год', 'Сегодня'])
  await changeWidgets([{ op: 'move', ...target(items[2]!), beforeId: items[0]!.id }], context(local))
  items = await readWidgets(sectionId!)
  expect(titles(items)).toEqual(['Месяц', 'Сегодня', 'Неделя', 'Год'])
  expect(titles(widgetsForHome(items))).toEqual(['Месяц', 'Год', 'Сегодня'])
  await expect(undoGroup(arrangement.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await readWidgets(sectionId!)).toEqual(items)
})

it('ограничивает настройки Главной её чатом и описывает изменения для общей отмены', async () => {
  const [sectionId, other] = await createSections('Книги', 'Музыка')
  const { items, collectionId } = await createWidgets(sectionId!, 'Читаю', 'Прочитано')
  const { items: otherItems } = await createWidgets(other!, 'Слушаю')
  const move = { op: 'moveHome', ...target(items[1]!), beforeId: items[0]!.id }
  const arrange = { op: 'moveSection', sectionId: other, beforeId: sectionId }
  const hide = { op: 'setSectionHome', sectionId, hidden: true }
  const local = await chat(sectionId!)
  const main = await chat(null)
  for (const command of [arrange, hide]) {
    await expect(applyPlan([command], context(local))).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  }
  await expect(changeWidgets([move], context(local))).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(changeWidgets([{ ...move, beforeId: otherItems[0]!.id }], context(main)))
    .rejects.toMatchObject({ code: 'NOT_FOUND' })
  await expect(applyPlan([{ op: 'createRecord', collectionId, values: {} }], context(main)))
    .rejects.toMatchObject({ code: 'SECTION_REQUIRED' })

  const [message] = await db(pool).insert(messages).values({
    chatId: main.chatId, role: 'user', text: 'Настрой Главную', clientId: randomUUID(), status: 'done',
  }).returning({ id: messages.id })
  await applyPlan([arrange, hide], context(main, message!.id))
  await changeWidgets([move], context(main, message!.id))
  const changes = () => changesByMessage(pool, [message!.id], 'UTC')
  expect((await changes()).get(message!.id)?.details.map(detail => detail.label)).toEqual([
    'Переместил раздел «Музыка»', 'Скрыл раздел «Книги» с Главной', 'Переместил виджет «Прочитано» на Главной',
  ])
  await undoMessage(message!.id, context(main))
  expect((await changes()).get(message!.id)?.undo).toBe('undone')
  const [restored] = await db(pool).select().from(sections).where(eq(sections.id, sectionId!))
  expect(restored?.hiddenOnHome).toBe(false)
  expect(titles(widgetsForHome(await readWidgets(sectionId!)))).toEqual(['Читаю', 'Прочитано'])
})

it('отменяет правки со снимками разделов и виджетов без настроек Главной', async () => {
  const [sectionId] = await createSections('Рецепты')
  const { items: [item] } = await createWidgets(sectionId!, 'Хлеб')
  const section = await applyPlan([{ op: 'renameSection', sectionId, name: 'Кулинария' }], context())
  const widget = await changeWidgets([{ op: 'edit', ...target(item!), title: 'Домашний хлеб' }], context())
  for (const [groupId, key] of [[section.groupId, 'hiddenOnHome'], [widget.groupId, 'homePosition']] as const) {
    await db(pool).update(journal).set({ before: sql`${journal.before} - ${key}::text`, after: sql`${journal.after} - ${key}::text` })
      .where(eq(journal.groupId, groupId))
    await undoGroup(groupId, context())
  }
  expect((await describeCatalog({ pool })).sections.find(row => row.id === sectionId))
    .toMatchObject({ name: 'Рецепты', hiddenOnHome: false })
  expect(await readWidgets(sectionId!)).toMatchObject([{ title: 'Хлеб', homePosition: null }])
})
