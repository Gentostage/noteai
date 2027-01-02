import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { Client, type QueryConfig } from 'pg'
import { expect, it, vi } from 'vitest'
import type { TaskPage } from '../shared/planner-tasks'
import { db, withTransaction } from '../server/db'
import { chats, entries, sections, tags } from '../server/db/schema'
import { overdueEntries, plannerTasks } from '../server/engine/planner-tasks'
import { queryCalendar } from '../server/engine/query/filters'
import { chatAccess } from '../server/engine/scope'
import { withTemporaryDatabase } from './temp-db'

const timeZone = 'Europe/Moscow'
const now = new Date('2030-07-14T21:15:00Z')
const ids = (page?: TaskPage) => page?.items.map(item => item.id)

it('группирует записи по местному дню, сохраняет вложенность, важность и быстрые списки', () =>
  withTemporaryDatabase(async (pool) => {
    const id = Object.fromEntries(['ongoing', 'before', 'late', 'midnight', 'timed', 'important', 'tomorrow', 'later', 'root', 'child',
      'doneChild', 'futureChild', 'checked', 'pastEvent', 'quick'].map(key => [key, randomUUID()]))
    await db(pool).insert(entries).values([
      { id: id.ongoing, title: 'Выставка', startDate: '2030-07-13', endDate: '2030-07-15', done: false },
      { id: id.before, title: 'До полуночи', startAt: '2030-07-14T20:45:00Z', endAt: '2030-07-14T21:00:00Z', done: false },
      { id: id.late, title: 'Купить билет', startDate: '2030-07-12', done: false },
      { id: id.midnight, title: 'Начало дня', startAt: '2030-07-14T21:00:00Z', done: false },
      { id: id.timed, title: 'Позвонить в мастерскую', startAt: '2030-07-14T21:05:00Z', done: false },
      { id: id.important, title: 'Поздний звонок', startAt: '2030-07-15T17:00:00Z', important: true, done: false },
      { id: id.tomorrow, title: 'Проверить карту', startDate: '2030-07-16' },
      { id: id.later, title: 'Ночная вахта', startDate: '2030-07-20', done: false },
      { id: id.root, title: 'Маршрут' },
      { id: id.child, parentId: id.root, title: 'Палатка', done: false },
      { id: id.doneChild, parentId: id.root, title: 'Проводник', done: true, doneAt: now.toISOString() },
      { id: id.futureChild, parentId: id.root, title: 'Билеты', startDate: '2030-07-16', done: false },
      { id: id.checked, title: 'Готовое дело', done: true, doneAt: now.toISOString(), startDate: '2030-07-20' },
      { id: id.pastEvent, title: 'Прошедшая встреча', startAt: '2030-07-14T20:30:00Z' },
      { id: id.quick, title: 'Покупки', body: 'Бумага\r\n\r\nСтекло', expiresAt: '2030-07-16T00:00:00Z', checkedLines: [0] },
      { title: 'Закрытая заметка', expiresAt: now.toISOString() },
      { title: 'Архивное дело', done: false, startDate: '2030-07-12', archived: true },
    ])
    const ctx = { pool, timeZone, now }
    const { groups, branches, today, overdueCount } = await plannerTasks({ expanded: { [id.root!]: {} } }, ctx)
    expect(today).toBe('2030-07-15')
    expect(overdueCount).toBe(2)
    expect(groups.history).toBeUndefined()
    expect(ids(groups.overdue)).toEqual([id.late, id.before])
    expect(ids(groups.today)).toEqual([id.important, id.ongoing, id.midnight, id.timed])
    expect(ids(groups.tomorrow)).toEqual([id.tomorrow, id.futureChild])
    expect(groups.tomorrow?.items[1]).toMatchObject({ path: ['Маршрут'] })
    expect(ids(groups.later)).toEqual([id.later])
    expect(groups.undated?.items).toMatchObject([{ id: id.root, childCount: 3, taskCount: 3, doneCount: 1, undatedCount: 2 }])
    expect(ids(branches[id.root!])).toEqual([id.child, id.doneChild])
    expect(groups.quick?.items).toMatchObject([{ id: id.quick, checkedLines: [0], lineCount: 2 }])
    const history = await plannerTasks({ groups: { history: {} } }, ctx)
    expect(Object.keys(history.groups)).toEqual(['history'])
    expect(ids(history.groups.history)).toEqual([id.checked, id.pastEvent])
  }))

it('показывает совпавшие подзаписи с путём, соблюдает область, метку раздела и теги', () =>
  withTemporaryDatabase(async (pool) => {
    const database = db(pool)
    const [own, foreign] = await database.insert(sections).values([{ name: 'Походы' }, { name: 'Мастерская' }]).returning()
    const [chat] = await database.insert(chats).values({ sectionId: own!.id, title: 'Тестовый чат' }).returning()
    const [active, archived] = await database.insert(tags).values([{ name: 'Подготовка', color: 'blue' },
      { name: 'Старый тег', color: 'blue', archived: true }]).returning()
    const root = randomUUID()
    const ownChild = randomUUID()
    const ownLate = randomUUID()
    const foreignRoot = randomUUID()
    await database.insert(entries).values([
      { id: root, title: 'Маршрут', labelSectionId: own!.id },
      { id: ownChild, parentId: root, title: 'Проверить крепления', body: 'Найти стойку', labelSectionId: own!.id,
        done: false, tags: [active!.id, archived!.id] },
      { id: ownLate, parentId: root, title: 'Найти стойку', labelSectionId: own!.id, startDate: '2030-07-12',
        done: false, tags: [active!.id] },
      { title: 'Найти стойку', labelSectionId: own!.id, startDate: '2030-07-12', done: false },
      { id: foreignRoot, title: 'Чужой маршрут', labelSectionId: foreign!.id, done: false },
      { parentId: foreignRoot, title: 'Найти стойку', labelSectionId: foreign!.id, startDate: '2030-07-12', done: false, tags: [active!.id] },
      // Несогласованные данные не должны открывать чужую запись через ветку или счётчик.
      { parentId: root, title: 'Чужая подзапись', labelSectionId: foreign!.id, done: false },
      { parentId: root, area: 'notes', title: 'Закрытая заметка', labelSectionId: own!.id },
    ])
    const scope = { chatId: chat!.id, sectionId: own!.id }
    const ctx = { pool, timeZone, now, scope }
    const tree = await plannerTasks({ expanded: { [root]: {}, [foreignRoot]: {} } }, ctx)
    expect(Object.keys(tree.branches)).toEqual([root])
    expect(ids(tree.branches[root])).toEqual([ownChild])
    expect(tree.groups.undated?.items).toMatchObject([{ id: root, childCount: 2, undatedCount: 1, taskCount: 2 }])

    const filter = { tag: 'подготовка', query: 'стойку' }
    const found = await plannerTasks({ ...filter, expanded: { [root]: {} } }, ctx)
    expect(found.branches).toEqual({})
    expect(found.groups.undated?.items).toMatchObject([{ id: ownChild, path: ['Маршрут'], tags: ['Подготовка'] }])
    expect(ids(found.groups.overdue)).toEqual([ownLate])
    expect(found.overdueCount).toBe(1)
    const selection = () => withTransaction(pool, async tx =>
      overdueEntries(tx, queryCalendar(timeZone, now), filter, await chatAccess(tx, scope)), 'read')
    expect(await selection()).toEqual({ entries: [{ id: ownLate, expectedVersion: 1 }], overdue: found.overdue })
    expect((await plannerTasks(filter, { pool, timeZone, now })).overdueCount).toBe(2)
    expect((await plannerTasks({ tag: 'Старый тег' }, ctx)).groups.undated?.items).toEqual([])
    await database.update(entries).set({ version: 2 }).where(eq(entries.id, ownLate))
    expect((await selection()).overdue.revision).not.toBe(found.overdue.revision)

    const shelf = await plannerTasks({ shelf: true, groups: { today: {} }, expanded: { [root]: {} } }, ctx)
    expect(Object.keys(shelf.groups)).toEqual(['undated'])
    expect(shelf.branches).toEqual({})
    expect(shelf.groups.undated?.items).toMatchObject([{ id: ownChild, path: ['Маршрут'] }])
    const [notes] = await database.select().from(sections).where(eq(sections.builtin, 'notes'))
    const [notesChat] = await database.insert(chats).values({ sectionId: notes!.id, title: 'Заметки' }).returning()
    await expect(plannerTasks({}, { ...ctx, scope: { chatId: notesChat!.id, sectionId: notes!.id } })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  }))

it('продолжает каждую группу и ветку по её ключу при совпадении времени и позиции', () =>
  withTemporaryDatabase(async (pool) => {
    const roots = Array.from({ length: 3 }, () => randomUUID()).sort()
    const children = Array.from({ length: 3 }, () => randomUUID()).sort()
    const root = roots[0]!
    await db(pool).insert(entries).values([
      ...roots.map(id => ({ id, title: 'Дело', startAt: '2030-07-15T08:30:00.123456Z', position: 5 })),
      ...children.map(id => ({ id, parentId: root, title: 'Подзапись', position: 5 })),
    ])
    const ctx = { pool, timeZone, now }
    const first = await plannerTasks({ groups: { today: { limit: 1 } }, expanded: { [root]: { limit: 2 } } }, ctx)
    expect(ids(first.groups.today)).toEqual(roots.slice(0, 1))
    expect(ids(first.branches[root])).toEqual(children.slice(0, 2))
    const next = await plannerTasks({ groups: { today: { after: first.groups.today?.next } },
      expanded: { [root]: { after: first.branches[root]?.next } } }, ctx)
    expect(ids(next.groups.today)).toEqual(roots.slice(1))
    expect(next.groups.today?.next).toBeUndefined()
    expect(ids(next.branches[root])).toEqual(children.slice(2))
    expect(next.branches[root]?.next).toBeUndefined()
    await expect(plannerTasks({ groups: { tomorrow: { after: first.groups.today?.next } } }, ctx)).rejects.toMatchObject({ code: 'VALIDATION' })
    await expect(plannerTasks({ groups: { today: { after: 'ошибка' } } }, ctx)).rejects.toMatchObject({ code: 'VALIDATION' })
  }))

it('читает страницы и раскрытые ветки на 5000 строк одним запросом данных', () =>
  withTemporaryDatabase(async (pool) => {
    const database = db(pool)
    const root = randomUUID()
    await database.insert(entries).values({ id: root, title: 'Подготовка', startDate: '2030-07-15' })
    const ctx = { pool, timeZone, now }
    const driver = vi.spyOn(Client.prototype, 'query')
    try {
      await plannerTasks({}, ctx)
      const small = driver.mock.calls.length
      await database.execute(sql`insert into app.entries (title, done, parent_id, start_date)
        select 'Дело ' || i, false, case when i <= 1000 then ${root}::uuid end,
          case when i > 1000 then date '2030-07-15' - (i % 3) end
        from generate_series(1, 4999) i`)
      driver.mockClear()
      const start = performance.now()
      const result = await plannerTasks({ expanded: { [root]: {} } }, ctx)
      const elapsed = performance.now() - start
      expect(driver.mock.calls).toHaveLength(small)
      const statements = driver.mock.calls.map(([statement]: [string | QueryConfig, ...unknown[]]) =>
        typeof statement === 'string' ? statement : statement.text)
      expect(statements.filter(statement => statement.includes('app"."entries'))).toHaveLength(1)
      expect(result.groups.today?.items).toHaveLength(50)
      expect(result.groups.overdue?.items).toHaveLength(50)
      expect(result.overdueCount).toBe(2666)
      expect(result.branches[root]?.items).toHaveLength(50)
      expect(result.branches[root]?.next).toBeDefined()
      console.info(`Ежедневник, 5000 записей, ${small} SQL-вызовов с транзакцией, ${elapsed.toFixed(1)} мс`)
    }
    finally { driver.mockRestore() }
  }))
