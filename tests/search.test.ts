import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { options } from '../server/db/schema'
import { applyPlan, changeEntries } from '../server/engine'
import { table } from '../server/engine/names'
import { search } from '../server/engine/search'
import { withTemporaryDatabase } from './temp-db'

const now = new Date('2031-07-14T20:00:00Z')
const context = (pool: Pool) => ({ pool, now, timeZone: 'Europe/Moscow', clientId: randomUUID(), source: 'Тест поиска' })
const empty = { items: [], more: false }

it('проверяет запрос и возвращает пустые группы для пустой базы', () => withTemporaryDatabase(async (pool) => {
  const ctx = context(pool)
  expect(await search({ query: 'Картина' }, ctx)).toEqual({ notes: empty, planner: empty, cards: empty, records: empty, help: empty })
  expect(await search({ query: 'Картина', group: 'records' }, ctx)).toEqual({ records: empty })
  expect((await search({ query: 'канбан' }, ctx)).help).toEqual({ items: [{ slug: 'boards', title: 'Доски' }], more: false })
  const first = await search({ query: 'заметк', group: 'help', limit: 1 }, ctx)
  const second = await search({ query: 'заметк', group: 'help', limit: 1, offset: 1 }, ctx)
  expect(first.help?.more).toBe(true)
  expect(second.help?.items).toHaveLength(1)
  expect(second.help?.items).not.toEqual(first.help?.items)
  await expect(search({ query: '   ' }, ctx)).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(search({ query: 'ю'.repeat(301) }, ctx)).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(search({ query: 'картина', limit: 101 }, ctx)).rejects.toMatchObject({ code: 'VALIDATION' })
}))

it('находит карточку по названию и описанию с именем доски, пропускает колонки и удалённые карточки', () => withTemporaryDatabase(async (pool) => {
  const { refs } = await changeEntries([
    { op: 'create', area: 'boards', title: 'Чертёж', ref: 'board', folder: true },
    { op: 'create', parentId: '$board', title: 'Старый чертёж', ref: 'column', folder: true },
    { op: 'create', parentId: '$column', title: 'Чертёж', ref: 'card' },
    { op: 'create', parentId: '$column', title: 'Лист', body: 'Проверить чертёж в папке', ref: 'sheet' },
    { op: 'create', parentId: '$column', title: 'Другой чертёж', ref: 'removed' },
    { op: 'delete', id: '$removed' },
  ], context(pool))
  const options = { query: 'чертеж', group: 'cards', limit: 1 }
  const location = { boardTitle: 'Чертёж', boardId: refs.board }
  expect(await search(options, context(pool))).toEqual({
    cards: { items: [{ id: refs.card, title: 'Чертёж', ...location }], more: true },
  })
  expect(await search({ ...options, offset: 1 }, context(pool))).toEqual({
    cards: { items: [{ id: refs.sheet, title: 'Лист', excerpt: 'Проверить чертёж в папке', ...location }], more: false },
  })
}))

it('ищет по подстроке и формам слов в заметках и делах, возвращает нужный фрагмент и местную дату', () => withTemporaryDatabase(async (pool) => {
  const ctx = context(pool)
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Всё о ёлках', folder: true, ref: 'folder' },
    { op: 'create', area: 'notes', title: 'Ёлка', parentId: '$folder', body: 'Другая ёлка', ref: 'exact' },
    { op: 'create', area: 'notes', title: 'Маленькая ёлка', ref: 'title' },
    { op: 'create', area: 'notes', title: 'Лесной журнал', ref: 'body',
      body: 'Дорога к опушке. '.repeat(60) + 'Под снегом ёлка с биркой %_\\ на ветке. ' + 'Обратный путь. '.repeat(60) },
    { op: 'create', area: 'notes', title: 'Дневник', ref: 'word',
      body: 'Дорога к опушке. '.repeat(60) + 'На опушке увидели Ёлку под снегом. ' + 'Обратный путь. '.repeat(60) },
    { op: 'create', area: 'notes', title: 'Проверка', ref: 'split',
      body: 'перехода. ' + 'Дорога к опушке. '.repeat(60) + 'Перед поворотом указатель.' },
    { op: 'create', area: 'notes', title: 'Ёлка', ref: 'removed' },
    { op: 'delete', id: '$removed' },
    { op: 'create', title: 'Поставить ёлку', body: 'Уточнить время у организатора',
      startAt: '2031-07-14T22:00:00Z', done: false, ref: 'open' },
    { op: 'create', title: 'Вынести подставку', startDate: '2031-07-10', done: false, ref: 'overdue' },
    { op: 'create', title: 'Ёлка', done: true, ref: 'done' },
    { op: 'create', quick: true, body: 'Заказ из мастерской\nЁлка и подставка', ref: 'quick' },
    { op: 'create', title: 'Получить заказ из мастерской', ref: 'delivery' },
  ], ctx)
  await changeEntries([{ op: 'create', quick: true, title: 'Старая ёлка' }], { ...ctx,
    clientId: randomUUID(), now: new Date('2031-07-01T10:00:00Z') })

  const result = await search({ query: '  ЕЛКА  ' }, ctx)
  expect(result.notes?.items.map(item => item.id)).toEqual([refs.exact, refs.title, refs.body, refs.word])
  expect(result.notes?.items[0]).toEqual({ id: refs.exact, title: 'Ёлка', parentId: refs.folder })
  expect(result.notes?.items[2]?.excerpt).toMatch(/^….{0,80}ёлка с биркой.{0,80}…$/)
  const wordExcerpt = result.notes?.items[3]?.excerpt
  expect(wordExcerpt).toContain('Ёлку')
  expect(wordExcerpt).not.toContain('<b>')
  expect(wordExcerpt).not.toContain('\u0001')
  expect(wordExcerpt!.length).toBeLessThan(180)
  for (const offset of [0, 2]) {
    const { notes } = await search({ query: 'Ёлка', group: 'notes', limit: 2, offset }, ctx)
    expect(notes).toEqual({ items: result.notes?.items.slice(offset, offset + 2), more: offset === 0 })
  }
  expect(result.planner?.items.map(item => item.id)).toEqual([refs.quick, refs.open, refs.done])
  expect(result.planner?.items[0]).toEqual({ id: refs.quick, title: 'Заказ из мастерской', date: null, done: false, excerpt: 'Заказ из мастерской\nЁлка и подставка' })
  expect(result.planner?.items[1]).toEqual({ id: refs.open, title: 'Поставить ёлку', date: '2031-07-15', done: false })
  expect((await search({ query: 'заказ из мастерской', group: 'planner' }, ctx)).planner?.items.map(item => item.id))
    .toEqual([refs.quick, refs.delivery])
  expect(await search({ query: 'ёлк', group: 'planner', limit: 1 }, ctx)).toEqual({ planner: {
    items: [{ id: refs.open, title: 'Поставить ёлку', date: '2031-07-15', done: false }], more: true,
  } })
  expect((await search({ query: 'ёлк', group: 'planner', offset: 2, limit: 1 }, ctx)).planner).toEqual({
    items: [{ id: refs.done, title: 'Ёлка', date: null, done: true }], more: false,
  })
  const tasks = (await search({ query: 'подставку', group: 'planner' }, ctx)).planner?.items
  expect(tasks).toEqual([
    { id: refs.overdue, title: 'Вынести подставку', date: '2031-07-10', done: false },
    { id: refs.quick, title: 'Заказ из мастерской', date: null, done: false, excerpt: expect.stringContaining('подставка') },
  ])
  for (const literal of ['%', '_', '\\', '%_\\']) {
    expect((await search({ query: literal, group: 'notes' }, ctx)).notes?.items.map(item => item.id)).toEqual([refs.body])
  }
  for (const [query, word] of [['проверка перехода', 'перехода'], ['проверка указателя', 'указатель']] as const) {
    expect(await search({ query, group: 'notes' }, ctx)).toEqual({ notes: {
      items: [{ id: refs.split, title: 'Проверка', parentId: null, excerpt: expect.stringContaining(word) }], more: false,
    } })
  }
}))

it('ищет по хранимому тексту и названиям вариантов и ссылок, пропускает архив и удалённые цели', () => withTemporaryDatabase(async (pool) => {
  const ctx = context(pool)
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Каталог', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Площадки', ref: 'sites' },
    { op: 'addField', collectionId: '$sites', type: 'text', name: 'Название', ref: 'siteName' },
    { op: 'setTitleField', collectionId: '$sites', fieldId: '$siteName' },
    { op: 'createRecord', collectionId: '$sites', ref: 'site', values: { $siteName: 'Берёзовая аллея' } },
    { op: 'createRecord', collectionId: '$sites', ref: 'destination', values: { $siteName: 'Весенняя теплица' } },
    { op: 'createRecord', collectionId: '$sites', ref: 'gone', values: { $siteName: 'Старый склад' } },
    { op: 'createCollection', sectionId: '$s', name: 'Описи', ref: 'lists' },
    { op: 'addField', collectionId: '$lists', type: 'text', name: 'Заголовок', ref: 'title' },
    { op: 'setTitleField', collectionId: '$lists', fieldId: '$title' },
    { op: 'addField', collectionId: '$lists', type: 'link', name: 'Площадка', targetCollectionId: '$sites', ref: 'place' },
    { op: 'addField', collectionId: '$lists', type: 'choice', name: 'Цвет', ref: 'colour' },
    { op: 'addOption', fieldId: '$colour', name: 'Зелёный', ref: 'green' },
    { op: 'addOption', fieldId: '$colour', name: 'Серебристый', ref: 'silver' },
    { op: 'addField', collectionId: '$lists', type: 'text', name: 'Подробности', ref: 'details' },
    { op: 'addField', collectionId: '$lists', type: 'text', name: 'Служебное', ref: 'oldField' },
    { op: 'addField', collectionId: '$lists', type: 'integer', name: 'Номер', ref: 'number' },
    { op: 'addField', collectionId: '$lists', type: 'date', name: 'Дата', ref: 'date' },
    { op: 'createRecord', collectionId: '$lists', ref: 'live', values: {
      $title: 'Первая опись', $place: '$site', $colour: '$green', $number: 84923, $date: '2045-12-07',
      $details: 'Идентификатор %_\\ внутри текста', $oldField: 'След архивного столбца',
    } },
    { op: 'createRecord', collectionId: '$lists', ref: 'stale', values: { $title: 'Вторая опись', $place: '$gone', $colour: '$silver' } },
    { op: 'createRecord', collectionId: '$lists', ref: 'removed', values: { $title: 'След удалённой строки' } },
    { op: 'deleteRecord', collectionId: '$lists', recordId: '$removed' },
    { op: 'archiveField', fieldId: '$oldField' },
    { op: 'createCollection', sectionId: '$s', name: 'Перевозки', ref: 'moves' },
    { op: 'addField', collectionId: '$moves', type: 'date', name: 'Дата', ref: 'moveDate' },
    { op: 'addField', collectionId: '$moves', type: 'integer', name: 'Количество', ref: 'quantity' },
    { op: 'addField', collectionId: '$moves', type: 'link', name: 'Откуда', targetCollectionId: '$sites', ref: 'from' },
    { op: 'addField', collectionId: '$moves', type: 'link', name: 'Куда', targetCollectionId: '$sites', ref: 'to' },
    { op: 'setEvent', collectionId: '$moves', event: { dateFieldId: '$moveDate', valueFieldId: '$quantity',
      transfer: { fromFieldId: '$from', toFieldId: '$to' },
    } },
    { op: 'createRecord', collectionId: '$moves', ref: 'move', values: {
      $moveDate: '2000-09-10', $quantity: -5, $from: '$site', $to: '$destination',
    } },
    { op: 'createCollection', sectionId: '$s', name: 'Копии', ref: 'oldTable' },
    { op: 'addField', collectionId: '$oldTable', type: 'text', name: 'Текст', ref: 'copy' },
    { op: 'createRecord', collectionId: '$oldTable', values: { $copy: 'След архивной таблицы' } },
    { op: 'archiveCollection', collectionId: '$oldTable' },
    { op: 'createSection', name: 'Прежний каталог', ref: 'oldSection' },
    { op: 'createCollection', sectionId: '$oldSection', name: 'Образцы', ref: 'oldSamples' },
    { op: 'addField', collectionId: '$oldSamples', type: 'text', name: 'Текст', ref: 'sample' },
    { op: 'createRecord', collectionId: '$oldSamples', values: { $sample: 'След архивного раздела' } },
    { op: 'archiveSection', sectionId: '$oldSection' },
  ], ctx)
  // Имитируем сохранённые ссылки на недоступные цели. Ручная архивация их запрещает.
  await db(pool).update(options).set({ archived: true }).where(eq(options.id, refs.silver!))
  await db(pool).execute(sql`update ${table(refs.sites!)} set deleted = true where id = ${refs.gone}`)

  const records = async (query: string) => (await search({ query, group: 'records' }, ctx)).records!
  const hit = { id: refs.live, title: 'Первая опись', collectionId: refs.lists, collectionName: 'Описи', sectionId: refs.s }
  const transfer = { id: refs.move, title: 'Берёзовая аллея → Весенняя теплица', collectionId: refs.moves, collectionName: 'Перевозки', sectionId: refs.s }
  expect((await records('БЕРЕЗОВАЯ')).items).toEqual(expect.arrayContaining([
    { id: refs.site, title: 'Берёзовая аллея', collectionId: refs.sites, collectionName: 'Площадки', sectionId: refs.s },
    { ...hit, excerpt: 'Площадка: Берёзовая аллея' },
    transfer,
  ]))
  expect((await records('аллея → весенняя')).items).toEqual([transfer])
  expect((await records('зеленый')).items).toEqual([{ ...hit, excerpt: 'Цвет: Зелёный' }])
  expect((await records('%_\\')).items).toEqual([{ ...hit, excerpt: 'Подробности: Идентификатор %_\\ внутри текста' }])
  for (const text of ['Серебристый', 'Старый склад', 'След', '84923', '2045-12-07', refs.green!, refs.site!]) {
    expect(await records(text)).toEqual(empty)
  }
}))

it('сортирует точные совпадения поперёк таблиц и возвращает устойчивые страницы без дублей', () => withTemporaryDatabase(async (pool) => {
  const ctx = context(pool)
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Подборка', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Картины', ref: 'one' },
    { op: 'addField', collectionId: '$one', name: 'Название', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$one', fieldId: '$name' },
    ...Array.from({ length: 5 }, (_, i) => ({ op: 'createRecord', collectionId: '$one', ref: 'work' + i, values: { $name: 'Эскиз' } })),
    { op: 'createRecord', collectionId: '$one', ref: 'long', values: { $name: '🎨 '.repeat(280) + 'Дальний край' } },
    { op: 'createCollection', sectionId: '$section', name: 'Зарисовки', ref: 'two' },
    { op: 'addField', collectionId: '$two', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$two', name: 'Подпись', type: 'text', ref: 'label' },
    { op: 'createRecord', collectionId: '$two', ref: 'other', values: { $label: 'Эскиз' } },
    { op: 'createRecord', collectionId: '$two', ref: 'dated', values: { $label: 'Эскиз', $date: '2000-01-04' } },
  ], ctx)
  const get = async (offset?: number) => (await search({ group: 'records', query: 'Эскиз', offset }, ctx)).records!
  const first = await get()
  const second = await get(4)
  expect(first).toHaveProperty('more', true)
  expect(first.items).toHaveLength(4)
  expect(second).toHaveProperty('more', false)
  const all = [...first.items, ...second.items]
  expect(all.map(item => item.id).sort()).toEqual([refs.work0, refs.work1, refs.work2, refs.work3, refs.work4, refs.other, refs.dated].sort())
  expect(all.slice(0, -1).map(item => item.title)).toEqual(Array(6).fill('Эскиз'))
  expect(all.at(-1)).toMatchObject({ id: refs.dated, title: '4 января 2000', excerpt: 'Подпись: Эскиз' })
  expect(await get()).toEqual(first)
  expect(await get(7)).toEqual(empty)
  const long = (await search({ group: 'records', query: 'дальний край' }, ctx)).records!.items[0]
  expect(long).toMatchObject({ id: refs.long, title: expect.stringMatching(/^….*Дальний край$/) })
  expect(Array.from(long!.title).length).toBeLessThanOrEqual(400)
  expect(long).not.toHaveProperty('excerpt')
}))
