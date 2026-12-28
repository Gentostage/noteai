import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import { db } from '../server/db'
import { chats, collections, widgets } from '../server/db/schema'
import { applyPlan, changeWidgets, homeReader, listWidgets, readHome, readHomeWidgets, readOverview, runQuery, undoGroup, upcoming } from '../server/engine'
import { withTemporaryDatabase } from './temp-db'

const timeZone = 'Europe/Moscow'
const now = new Date('2030-07-14T20:59:59Z')
const midnight = new Date('2030-07-14T21:00:00Z')
const context = (pool: Pool) => ({ pool, timeZone, now, source: 'Главная', clientId: randomUUID() })
const money = (amount: string) => ({ amount, currency: 'RUB' })

it('даёт время обновления даже без разделов, сохраняет пустые и скрытые разделы в меню', () =>
  withTemporaryDatabase(async (pool) => {
    const page = await readHome(context(pool))
    expect(page).toMatchObject({ serverNow: now.toISOString(), nextChangeAt: midnight.toISOString(), sections: [], upcoming: [] })
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Чтение', ref: 'a' },
      { op: 'createSection', name: 'Походы', ref: 'b' },
      { op: 'setSectionHome', sectionId: '$b', hidden: true },
      { op: 'createSection', name: 'Сезон', ref: 'c' },
      { op: 'archiveSection', sectionId: '$c' },
    ], context(pool))
    const { sections, catalog } = await readHome(context(pool))
    expect(sections).toEqual([{ id: refs.a, items: [] }])
    expect(catalog.sections.map(s => s.name)).toEqual(['Чтение', 'Походы'])
    const [chat] = await db(pool).insert(chats).values({ sectionId: refs.b, title: 'Проверка прав' }).returning()
    const scope = { chatId: chat!.id, sectionId: refs.b! }
    for (const read of [readHome, readHomeWidgets]) {
      await expect(read({ ...context(pool), scope })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    }
  }))

it('не дублирует будущее исполнение и обновляет итоги при наступлении даты даже в скрытом разделе', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Проекты', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Цели', ref: 'goals' },
      { op: 'addField', collectionId: '$goals', name: 'Название', type: 'text', ref: 'name' },
      { op: 'addField', collectionId: '$goals', name: 'К сроку', type: 'date', ref: 'deadline' },
      { op: 'addField', collectionId: '$goals', name: 'Объём', type: 'integer', unit: 'ч', ref: 'hours' },
      { op: 'createCollection', sectionId: '$s', name: 'Занятия', ref: 'work' },
      { op: 'addField', collectionId: '$work', name: 'Когда', type: 'datetime', ref: 'at' },
      { op: 'addField', collectionId: '$work', name: 'Готово', type: 'integer', unit: 'ч', ref: 'value' },
      { op: 'addField', collectionId: '$work', name: 'Цель', type: 'link', targetCollectionId: '$goals', ref: 'goal' },
      { op: 'setEvent', collectionId: '$work', event: { dateFieldId: '$at', valueFieldId: '$value' } },
      { op: 'setEvent', collectionId: '$goals', event: {
        dateFieldId: '$deadline', valueFieldId: '$hours', obligation: { linkFieldId: '$goal' },
      } },
      { op: 'createRecord', collectionId: '$goals', ref: 'old', values: { $name: 'Макет', $deadline: '2030-07-12', $hours: 2 } },
      { op: 'createRecord', collectionId: '$work', ref: 'reserve', values: {
        $at: '2030-07-14T20:59:59.500Z', $value: 2, $goal: '$old',
      } },
      ...Array.from({ length: 6 }, (_, index) => ({
        op: 'createRecord', collectionId: '$work', values: { $at: `2030-07-15T0${index}:00:00Z`, $value: index + 1 },
      })),
      { op: 'setSectionHome', sectionId: '$s', hidden: true },
    ], context(pool))
    const result = await readHome(context(pool))
    expect(result.sections).toHaveLength(0)
    expect(result.nextChangeAt).toBe('2030-07-14T20:59:59.500Z')
    expect(result.upcoming).toHaveLength(7)
    expect(result.upcoming[0]).toMatchObject({ status: 'overdue', id: refs.old, label: 'Макет', remaining: '2', reserved: '2' })
    expect(result.upcoming.some(i => i.id === refs.reserve)).toBe(false)
    const after = await readHome({ ...context(pool), now: midnight })
    expect(after.upcoming).toHaveLength(6)
    expect(after.upcoming.every(item => item.status === 'upcoming' && item.collectionId === refs.work)).toBe(true)
  }))

it('показывает прошедший срок с точным временем выше открытого на сегодня и обновляет его без записи', () =>
  withTemporaryDatabase(async (pool) => {
    const home = homeReader(pool, timeZone)
    const today = '2030-07-14'
    for (const [type, due] of [['date', today], ['datetime', now.toISOString()]]) {
      await applyPlan([
        { op: 'createSection', name: type, ref: 's' },
        { op: 'createCollection', sectionId: '$s', name: 'Проекты', ref: 'goals' },
        { op: 'addField', collectionId: '$goals', name: 'Срок', type, ref: 'due' },
        { op: 'addField', collectionId: '$goals', name: 'Норма', type: 'integer', ref: 'total' },
        { op: 'createCollection', sectionId: '$s', name: 'Работы', ref: 'work' },
        { op: 'addField', collectionId: '$work', name: 'Когда', type: 'datetime', ref: 'at' },
        { op: 'addField', collectionId: '$work', name: 'Готово', type: 'integer', ref: 'done' },
        { op: 'addField', collectionId: '$work', name: 'Проект', type: 'link', targetCollectionId: '$goals', ref: 'goal' },
        { op: 'setEvent', collectionId: '$work', event: { dateFieldId: '$at', valueFieldId: '$done' } },
        { op: 'setEvent', collectionId: '$goals', event: {
          dateFieldId: '$due', valueFieldId: '$total', obligation: { linkFieldId: '$goal' },
        } },
        { op: 'createRecord', collectionId: '$goals', values: { $due: due, $total: 1 } },
      ], context(pool))
    }
    const atDeadline = await home(now)
    const late = new Date(now.getTime() + 1)
    expect(atDeadline.nextChangeAt).toBe(late.toISOString())
    expect(atDeadline.upcoming.map(x => x.status)).toEqual(['open', 'open'])
    expect((await home(late)).upcoming).toMatchObject([
      { status: 'overdue', dateType: 'datetime' }, { status: 'open', date: today },
    ])
  }))

it('показывает последнюю наступившую запись, отличающуюся ссылку, точную сумму и направление без вызова модели', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Экспедиции', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Группы', ref: 'groups' },
      { op: 'addField', collectionId: '$groups', name: 'Название', type: 'text', ref: 'name' },
      { op: 'setTitleField', collectionId: '$groups', fieldId: '$name' },
      ...['Север', 'Запад', 'Юг'].map((name, i) => ({
        op: 'createRecord', collectionId: '$groups', ref: 'g' + i, values: { $name: name },
      })),
      { op: 'createCollection', sectionId: '$s', name: 'События', ref: 'work' },
      { op: 'addField', collectionId: '$work', name: 'Текст', type: 'text', ref: 'desc' },
      { op: 'addField', collectionId: '$work', name: 'Дата', type: 'date', ref: 'day' },
      { op: 'addField', collectionId: '$work', name: 'Сумма', type: 'money', ref: 'value' },
      ...['from', 'to', 'who'].map(ref => ({
        op: 'addField', collectionId: '$work', name: ref, ref, type: 'link', targetCollectionId: '$groups',
      })),
      { op: 'setEvent', collectionId: '$work', event: {
        dateFieldId: '$day', valueFieldId: '$value', transfer: { fromFieldId: '$from', toFieldId: '$to' },
      } },
      { op: 'createRecord', collectionId: '$work', values: { $day: '2030-07-12', $from: '$g0', $who: '$g1', $value: money('2') } },
      { op: 'createRecord', collectionId: '$work', ref: 'today', values: {
        $day: '2030-07-14', $from: '$g0', $who: '$g2', $value: money('-9007199254740993.05'),
      } },
      { op: 'createRecord', collectionId: '$work', ref: 'future', values: {
        $day: '2030-07-15', $from: '$g1', $to: '$g2', $desc: 'Временная подпись', $value: money('-71.21'),
      } },
    ], context(pool))
    const current = await readHome(context(pool))
    expect(current.sections[0]!.latest).toEqual({ id: refs.today, version: 1, date: '2030-07-14', text: 'Юг −9 007 199 254 740 993,05 ₽' })
    expect(current.upcoming).toMatchObject([{ id: refs.future, label: 'Запад → Юг', value: money('-71.21') }])
    const overview = await readOverview({ ...context(pool), sectionId: refs.s })
    expect(current.sections[0]!.items).toEqual(overview.items.slice(0, 2))
    const updated = await applyPlan([{
      op: 'updateRecord', collectionId: refs.work, recordId: refs.today, values: { [refs.desc!]: 'Расходники' },
    }], context(pool))
    expect((await readHome(context(pool))).sections[0]?.latest?.text).toMatch(/^Расходники /)
    await undoGroup(updated.groupId, context(pool))
    expect((await readHome(context(pool))).sections[0]?.latest).toEqual({ ...current.sections[0]!.latest, version: 3 })
    const after = await readHome({ ...context(pool), now: midnight })
    expect(after.upcoming).toHaveLength(0)
    expect(after.sections[0]?.latest).toEqual({ id: refs.future, version: 1, date: '2030-07-15', text: 'Запад → Юг −71,21 ₽' })
  }))

it('пропускает отметки всех действующих сводов до отбора последних и ближайших строк, сохраняя их в таблице', () =>
  withTemporaryDatabase(async (pool) => {
    const row = (day: number, title: string, values = {}, ref?: string) => ({
      op: 'createRecord', collectionId: '$events', ref,
      values: { $date: '2030-07-' + day, $title: title, $owner: '$item', ...values },
    })
    const rollup = (name: string, markerFieldId: string, markerValue: string | boolean) => ({
      op: 'addComputedField', collectionId: '$owners', ref: name, name,
      computed: { sourceCollectionId: '$events', linkFieldId: '$owner', aggregate: 'count',
        sinceLast: { dateFieldId: '$date', partitionFieldId: '$owner', markerFieldId, markerValue } },
    })
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Наблюдения', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Станции', ref: 'owners' },
      { op: 'createRecord', collectionId: '$owners', ref: 'item', values: {} },
      { op: 'createCollection', sectionId: '$s', name: 'Замеры', ref: 'events' },
      { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'date' },
      { op: 'addField', collectionId: '$events', name: 'Описание', type: 'text', ref: 'title' },
      { op: 'addField', collectionId: '$events', name: 'Источник', type: 'link', targetCollectionId: '$owners', ref: 'owner' },
      { op: 'addField', collectionId: '$events', name: 'Назначение', type: 'link', targetCollectionId: '$owners', ref: 'tag' },
      { op: 'addField', collectionId: '$events', name: 'Промежуточный', type: 'boolean', ref: 'flag' },
      { op: 'setEvent', collectionId: '$events', event: { dateFieldId: '$date', labelFieldId: '$title' } },
      rollup('Серия', '$tag', '$item'), rollup('Цикл', '$flag', false),
      row(10, 'Первая отметка', {}, 'first'),
      ...Array.from({ length: 5 }, () => row(12, 'Граница', { $tag: '$item' })),
      row(13, 'Проверка', { $flag: false }),
      row(15, 'Обход', { $tag: '$item' }), row(16, 'Пуск', { $flag: false }),
      row(17, 'Выезд', { $flag: true }, 'next'),
    ], context(pool))
    const home = homeReader(pool, timeZone)
    const page = await home(now)
    expect(page.sections[0]?.latest).toEqual({ id: refs.first, version: 1, date: '2030-07-10', text: 'Первая отметка' })
    expect(page.upcoming.map(item => item.id)).toEqual([refs.next])
    expect((await upcoming({ limit: 1 }, context(pool))).items).toMatchObject([{ id: refs.next }])
    expect((await runQuery({ collectionId: refs.events }, context(pool))).rows).toHaveLength(10)

    const { groupId } = await applyPlan([{ op: 'archiveField', fieldId: refs.Цикл }], context(pool))
    expect((await home(now)).sections[0]?.latest?.text).toBe('Проверка')
    expect((await home(now)).upcoming.map(item => item.label)).toEqual(['Пуск', 'Выезд'])
    await undoGroup(groupId, context(pool))
    expect((await home(now)).sections[0]?.latest).toEqual(page.sections[0]?.latest)
  }))

it('изолирует испорченный виджет и ошибку чтения одного раздела в PostgreSQL', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Уроки', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Практика', ref: 't' },
      { op: 'createRecord', collectionId: '$t', values: {} },
      { op: 'createSection', name: 'Старый импорт', ref: 'invalid' },
    ], context(pool))
    await changeWidgets(['Всего', 'Объём'].map(title => ({
      op: 'create', sectionId: refs.s, title, template: 'number',
      bindings: { value: { kind: 'query', key: 'total', query: {
        collectionId: refs.t, aggregates: [{ op: 'count', key: 'total' }],
      } } },
    })), context(pool))
    const [first, second] = await listWidgets({ ...context(pool), sectionId: refs.s! })
    await db(pool).update(widgets).set({ bindings: {} }).where(eq(widgets.id, first!.id))
    // Имитируем старый повреждённый каталог, таблицы data для него нет.
    await db(pool).insert(collections).values({ sectionId: refs.invalid!, name: 'Недоступна' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = await readHome(context(pool))
      expect(result.sections.map(s => s.id)).toEqual([refs.s, refs.invalid])
      expect(result.sections[0]?.items).toMatchObject([{ id: second!.id, data: { value: { rows: [{ total: '1' }] } } }])
      expect(result.sections[1]?.items).toEqual([])
      expect(warn).toHaveBeenCalledOnce()
    }
    finally { warn.mockRestore() }
  }))

it('обновляет повторно открываемую Главную после ручной правки, отмены и полуночи без новой записи', () =>
  withTemporaryDatabase(async (pool) => {
    const home = homeReader(pool, timeZone)
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Чтение', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Книги', ref: 't' },
      { op: 'addField', collectionId: '$t', name: 'Дата', type: 'date', ref: 'day' },
      { op: 'addField', collectionId: '$t', name: 'Глава', type: 'text', ref: 'title' },
      { op: 'setEvent', collectionId: '$t', event: { dateFieldId: '$day' } },
      { op: 'createRecord', collectionId: '$t', ref: 'today', values: { $day: '2030-07-14', $title: 'Глава 1' } },
      { op: 'createRecord', collectionId: '$t', values: { $day: '2030-07-15', $title: 'Глава 2' } },
    ], context(pool))
    const initial = await home(now)
    expect(initial.sections[0]?.items[0]?.data.value?.rows).toEqual([{ count: '1' }])
    const reopened = await home(new Date(now.getTime() + 200))
    expect(reopened.serverNow).not.toBe(initial.serverNow)
    expect(reopened.sections).toEqual(initial.sections)
    const update = await applyPlan([{
      op: 'updateRecord', collectionId: refs.t, recordId: refs.today, values: { [refs.title!]: 'Введение' },
    }], context(pool))
    expect((await home(now)).sections[0]?.latest?.text).toBe('Введение')
    await undoGroup(update.groupId, context(pool))
    expect((await home(now)).sections[0]?.latest?.text).toBe('Глава 1')
    const after = await home(midnight)
    expect(after.upcoming).toHaveLength(0)
    expect(after.sections[0]?.latest?.text).toBe('Глава 2')
    expect(after.sections[0]?.items[0]?.data.value?.rows).toEqual([{ count: '2' }])
    expect((await home(now)).upcoming).toHaveLength(1)
    await applyPlan([{ op: 'setSectionHome', sectionId: refs.s, hidden: true }], context(pool))
    expect((await home(now)).sections).toHaveLength(0)
  }))

it('использует один и тот же расчёт для разнотипных карточек и обзора, включая несколько валют', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Выставки', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Материалы', ref: 't' },
      { op: 'addField', collectionId: '$t', name: 'Название', type: 'text', ref: 'name' },
      { op: 'addField', collectionId: '$t', name: 'Цена', type: 'money', ref: 'value' },
      { op: 'createRecord', collectionId: '$t', ref: 'one', values: { $name: 'Бумага', $value: money('9750000000000001.99') } },
      { op: 'createRecord', collectionId: '$t', values: { $name: 'Лак', $value: { amount: '45.91', currency: 'EUR' } } },
    ], context(pool))
    const sectionId = refs.s!
    const collectionId = refs.t!
    const field = { fieldId: refs.value! }
    const card = (title: string, op: string) => ({
      op: 'create', sectionId, title, template: 'number', bindings: {
        value: { kind: 'query', query: { collectionId, aggregates: [{ op, key: 'total', field }] }, key: 'total' },
      },
    })
    await changeWidgets([card('Всего', 'sum'), card('Среднее', 'avg'), card('Суммарно', 'sum'), {
      op: 'create', sectionId, title: 'Порядок', template: 'list',
      bindings: { data: { kind: 'query', query: { collectionId, select: [
        { key: 'title', field: { fieldId: refs.name } }, { key: 'amount', field },
      ], orderBy: [{ key: 'title', direction: 'asc' }] } } },
    }], context(pool))
    const home = homeReader(pool, timeZone)
    const before = await home(now)
    expect(before.sections[0]!.items.map(item => item.title)).toEqual(['Всего', 'Среднее'])
    const widgets = await listWidgets({ pool, sectionId })
    const pinned = await changeWidgets(widgets.map(({ id, version }) => ({
      op: 'pin', sectionId, widgetId: id, expectedVersion: version, pinned: true,
    })), context(pool))
    // Между чтениями была и настройка, и более свежая запись.
    await applyPlan([{ op: 'createRecord', collectionId, values: { [refs.name!]: 'Кисть' } }], context(pool))
    const shown = (await home(now)).sections[0]!.items
    const ordinary = await readOverview({ ...context(pool), sectionId })
    expect(shown).toEqual(ordinary.items)
    expect(shown).toHaveLength(4)
    expect(shown[0]!.data.value!.rows[0]!.total).toEqual([{ currency: 'EUR', amount: '45.91' }, money('9750000000000001.99')])
    expect(shown[0]!.data.value).toBe(shown[2]!.data.value)
    await undoGroup(pinned.groupId, context(pool))
    expect((await home(now)).sections[0]!.items.map(item => item.title)).toEqual(['Всего', 'Среднее'])
  }))
