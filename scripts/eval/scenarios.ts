import { deepStrictEqual, ok } from 'node:assert/strict'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db } from '../../server/db'
import { changeGroups, journal, widgets, type ChatStep } from '../../server/db/schema'
import { applyPlan, describeCatalog, listCharts, runQuery } from '../../server/engine'
import type { FieldType } from '../../shared/fields'
import { acceptancePhrases, conversationalPhrases } from './phrases'

type Catalog = Awaited<ReturnType<typeof describeCatalog>>
type Rows = Awaited<ReturnType<typeof runQuery>>['rows']
type Ask = (text: string, options?: { readOnly?: boolean, sectionId?: string }) => Promise<ChatStep[]>

export type EvaluationScenario = {
  name: string
  phraseCount: number
  run: (pool: Pool, ask: Ask, pass?: () => void) => Promise<void>
}
type NamedScenario = EvaluationScenario & { id: string }

function collection(catalog: Catalog, sectionName: string, collectionName: string) {
  const section = catalog.sections.find(item => item.name === sectionName)
  ok(section, `Раздел «${sectionName}» не создан`)
  const result = catalog.collections.find(item => item.sectionId === section.id && item.name === collectionName)
  ok(result, `Коллекция «${collectionName}» не создана`)
  return result
}

function field(catalog: Catalog, collectionId: string, name: string, type: FieldType) {
  const value = catalog.fields.find(item => item.collectionId === collectionId && item.name === name)
  ok(value?.type === type, `Поле «${name}» отсутствует или имеет неверный тип`)
  return value
}

function select(pool: Pool, collectionId: string, fields: Record<string, string>, orderBy?: string) {
  return runQuery({
    collectionId,
    select: Object.entries(fields).map(([key, fieldId]) => ({ key, field: { fieldId } })),
    orderBy: orderBy ? [{ key: orderBy, direction: 'asc' }] : [],
  }, { pool })
}

function exactNumber(value: unknown, expected: string) {
  if (typeof value === 'string') {
    const decimal = value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value
    return decimal === expected
  }
  return typeof value === 'number' && String(value) === expected
}

function amount(value: unknown, expected: string) {
  return typeof value === 'object' && value !== null && 'currency' in value && value.currency === 'RUB'
    && 'amount' in value && typeof value.amount === 'string' && exactNumber(value.amount, expected)
}

function referenceId(value: unknown) {
  return typeof value === 'object' && value !== null && 'id' in value ? value.id : null
}

function queryValues(steps: ChatStep[]): unknown[] {
  const step = steps.findLast(item => item.name === 'runQuery' && item.ok)
  const result = step?.result
  ok(typeof result === 'object' && result !== null && 'rows' in result && Array.isArray(result.rows),
    'В ответе нет результата запроса к PostgreSQL')
  ok(result.rows.length === 1, 'Запрос должен вернуть одну строку')
  const row: unknown = result.rows[0]
  ok(typeof row === 'object' && row !== null, 'Запрос вернул строку неверного формата')
  return Object.values(row)
}

async function checkChart(
  pool: Pool,
  expected: {
    title: string
    type: 'line' | 'bar'
    sectionId: string
    collectionId: string
    dateFieldId: string
    sumFieldId: string
    points: readonly (readonly [string, string])[]
  },
) {
  const found = (await listCharts({ pool })).filter(
    chart => chart.title === expected.title && chart.sectionId === expected.sectionId,
  )
  const [chart] = found
  ok(found.length === 1 && chart?.type === expected.type, `Ожидался один график «${expected.title}» нужного вида`)
  ok(chart.query.collectionId === expected.collectionId, 'У графика выбрана чужая коллекция')
  const day = chart.query.groupBy.find(item => item.field.fieldId === expected.dateFieldId)
  const total = chart.query.aggregates.find(item =>
    item.op === 'sum' && 'field' in item && item.field.fieldId === expected.sumFieldId,
  )
  ok(day && total, 'График должен группировать по дате и складывать значения показателя')
  const { rows } = await runQuery(chart.query, { pool })
  ok(rows.length === expected.points.length, 'График содержит неверное число точек')
  const byDay = new Map(rows.map(row => [row[day.key], row[total.key]]))
  for (const [date, count] of expected.points) {
    ok(exactNumber(byDay.get(date), count), `На графике неверное значение за ${date}`)
  }
  return chart
}

const acceptance: NamedScenario = {
  id: 'acceptance',
  name: 'Приёмочный сценарий «Спорт»',
  phraseCount: acceptancePhrases.length,
  async run(pool, ask, passStep) {
    await ask(acceptancePhrases[0])
    const catalog = await describeCatalog({ pool })
    const subscriptions = collection(catalog, 'Спорт', 'Абонементы')
    const workouts = collection(catalog, 'Спорт', 'Тренировки')
    const title = field(catalog, subscriptions.id, 'Название', 'text')
    const price = field(catalog, subscriptions.id, 'Цена', 'money')
    const limit = field(catalog, subscriptions.id, 'Лимит занятий', 'integer')
    const date = field(catalog, workouts.id, 'Дата', 'date')
    const reps = field(catalog, workouts.id, 'Повторы', 'integer')
    const link = field(catalog, workouts.id, 'Абонемент', 'link')
    ok(link.targetCollectionId === subscriptions.id, 'Тренировки должны ссылаться на абонементы')
    const empty = await Promise.all([
      select(pool, subscriptions.id, { title: title.id }), select(pool, workouts.id, { date: date.id }),
    ])
    ok(empty.every(({ rows }) => rows.length === 0), 'На Главной должна появиться структура без абонементов и тренировок')
    passStep?.()

    const sectionId = workouts.sectionId
    await ask(acceptancePhrases[1], { sectionId })
    const { rows: passes } = await select(pool, subscriptions.id, { title: title.id, price: price.id, limit: limit.id })
    ok(passes.length === 1, 'Должен быть создан один абонемент')
    const pass = passes[0]!
    ok(pass.title === 'Весенний' && amount(pass.price, '15000') && pass.limit === 10, 'В абонементе записаны неверные данные')
    const { rows: workoutsRows } = await select(pool, workouts.id, { date: date.id, reps: reps.id, pass: link.id }, 'date')
    deepStrictEqual(workoutsRows.map(row => [row.date, row.reps, referenceId(row.pass)]), [
      ['2026-03-01', 12, pass.id], ['2026-03-02', 15, pass.id], ['2026-03-03', 18, pass.id],
    ], 'Даты, повторы или ссылки тренировок не совпали')
    passStep?.()

    await ask(acceptancePhrases[2], { sectionId })
    const renamed = field(await describeCatalog({ pool }), workouts.id, 'Отягощение', 'decimal')
    ok(renamed.unit === 'кг', 'У отягощения не указана единица кг')
    const [renameChange] = await db(pool).select().from(journal).where(and(
      eq(journal.kind, 'field'),
      sql`${journal.after}->>'id' = ${renamed.id}`,
      sql`${journal.before}->>'name' = 'Дополнительный вес'`,
      sql`${journal.after}->>'name' = 'Отягощение'`,
    ))
    ok(renameChange, 'В журнале отсутствует переименование созданного поля')
    const withWeight = await select(pool, workouts.id, {
      date: date.id, reps: reps.id, pass: link.id, weight: renamed.id,
    }, 'date')
    ok(withWeight.rows.length === 3 && withWeight.rows[1]?.date === '2026-03-02'
      && exactNumber(withWeight.rows[1].weight, '5')
      && withWeight.rows[0]?.weight === null && withWeight.rows[2]?.weight === null,
    'Отягощение 5 кг должно быть сохранено только у тренировки 2 марта')
    passStep?.()

    const costs = queryValues(await ask(acceptancePhrases[3], { sectionId, readOnly: true }))
    ok(costs.some(value => amount(value, '5000')), 'Запрос к PostgreSQL не вернул стоимость 5000 RUB')
    passStep?.()

    await ask(acceptancePhrases[4], { sectionId })
    const chart = await checkChart(pool, {
      title: 'Нагрузка по дням', type: 'line', sectionId: workouts.sectionId, collectionId: workouts.id,
      dateFieldId: date.id, sumFieldId: reps.id,
      points: [['2026-03-01', '12'], ['2026-03-02', '15'], ['2026-03-03', '18']],
    })
    passStep?.()

    await ask(acceptancePhrases[5], { sectionId })
    const [after] = await db(pool).select().from(widgets).where(eq(widgets.id, chart.id))
    ok(after?.archived && after.version > chart.version, 'После отмены созданный график остался активным')
    const [undo] = await db(pool).select({ id: changeGroups.id }).from(changeGroups)
      .innerJoin(journal, eq(journal.groupId, changeGroups.undoOf)).where(and(
        inArray(journal.kind, ['chart', 'widget']), isNull(journal.before),
        sql`${journal.after}->>'id' = ${chart.id}`, sql`${journal.after}->'root'->>'kind' = 'chart'`,
      ))
    ok(undo, 'В журнале отсутствует отмена создания графика')
    const remaining = await select(pool, workouts.id, {
      date: date.id, reps: reps.id, pass: link.id, weight: renamed.id,
    }, 'date')
    deepStrictEqual(remaining.rows, withWeight.rows, 'Отмена изменила данные тренировок')
    passStep?.()
  },
}

async function seedWorkshop(pool: Pool) {
  const { refs } = await applyPlan([
    { op: 'createSection', ref: 'section', name: 'Мастерская' },
    { op: 'createCollection', ref: 'works', sectionId: '$section', name: 'Работы' },
    { op: 'createCollection', ref: 'projects', sectionId: '$section', name: 'Проекты' },
    { op: 'addField', ref: 'projectName', collectionId: '$projects', name: 'Название', type: 'text' },
    { op: 'setTitleField', collectionId: '$projects', fieldId: '$projectName' },
    { op: 'addField', ref: 'title', collectionId: '$works', name: 'Название', type: 'text' },
    { op: 'setTitleField', collectionId: '$works', fieldId: '$title' },
    { op: 'addField', ref: 'minutes', collectionId: '$works', name: 'Минуты', type: 'integer', unit: 'мин' },
    { op: 'addField', ref: 'date', collectionId: '$works', name: 'Дата', type: 'date' },
    { op: 'addField', ref: 'project', collectionId: '$works', name: 'Проект', type: 'link', targetCollectionId: '$projects' },
    { op: 'addField', ref: 'status', collectionId: '$works', name: 'Готовность', type: 'choice' },
    { op: 'addOption', ref: 'planned', fieldId: '$status', name: 'В плане' },
    { op: 'addOption', ref: 'done', fieldId: '$status', name: 'Готово' },
    { op: 'createRecord', ref: 'model', collectionId: '$projects', values: { $projectName: 'Макет' } },
    {
      op: 'createRecord', ref: 'assembly', collectionId: '$works',
      values: { $title: 'Сборка', $minutes: 10, $date: '2026-04-04', $status: '$planned' },
    },
    {
      op: 'createRecord', ref: 'paint', collectionId: '$works',
      values: { $title: 'Покраска', $minutes: 20, $date: '2026-04-08' },
    },
    {
      op: 'createRecord', ref: 'pack', collectionId: '$works',
      values: { $title: 'Упаковка', $minutes: 15, $date: '2026-04-10' },
    },
  ], { pool, clientId: 'eval-workshop-fixture', source: 'Тестовые работы мастерской' })
  return {
    section: refs.section!, works: refs.works!, title: refs.title!, minutes: refs.minutes!, date: refs.date!,
    project: refs.project!, status: refs.status!, model: refs.model!, planned: refs.planned!, done: refs.done!,
    assembly: refs.assembly!, paint: refs.paint!, pack: refs.pack!,
  }
}

type Workshop = Awaited<ReturnType<typeof seedWorkshop>>

function workshopScenario(
  name: string,
  phrase: keyof typeof conversationalPhrases,
  verify: (pool: Pool, ids: Workshop, steps: ChatStep[]) => Promise<void>,
): NamedScenario {
  return {
    id: phrase,
    name,
    phraseCount: 1,
    async run(pool, ask, pass) {
      const ids = await seedWorkshop(pool)
      const readOnly = phrase === 'sum' || phrase === 'date'
      const sectionId = readOnly ? undefined : ids.section
      const steps = await ask(conversationalPhrases[phrase], { readOnly, sectionId })
      await verify(pool, ids, steps)
      pass?.()
    },
  }
}

function workValues(rows: Rows) {
  return rows.map(({ title, minutes, date }) => [title, minutes, date])
}

export const evaluationScenarios: readonly NamedScenario[] = [
  acceptance,
  {
    id: 'create',
    name: 'Создание коллекции и первой записи',
    phraseCount: 1,
    async run(pool, ask, pass) {
      const { refs } = await applyPlan([{ op: 'createSection', name: 'Книги', ref: 'books' }], {
        pool, clientId: 'eval-books-fixture', source: 'Пустой раздел для сценария eval',
      })
      ok(refs.books, 'Пустой раздел «Книги» не создан')
      await ask(conversationalPhrases.create, { sectionId: refs.books })
      const catalog = await describeCatalog({ pool })
      const books = collection(catalog, 'Книги', 'Прочитанное')
      const title = field(catalog, books.id, 'Название', 'text')
      const pages = field(catalog, books.id, 'Страницы', 'integer')
      const { rows } = await select(pool, books.id, { title: title.id, pages: pages.id })
      deepStrictEqual(rows.map(row => [row.title, row.pages]), [['Лесной атлас', 128]], 'В коллекции записана неверная книга')
      pass?.()
    },
  },
  workshopScenario('Добавление записи', 'record', async (pool, ids) => {
    const { rows } = await select(pool, ids.works, { title: ids.title, minutes: ids.minutes, date: ids.date }, 'date')
    deepStrictEqual(workValues(rows), [
      ['Сборка', 10, '2026-04-04'], ['Покраска', 20, '2026-04-08'],
      ['Упаковка', 15, '2026-04-10'], ['Шлифовка', 25, '2026-04-12'],
    ], 'Новая работа отсутствует или записана с неверными значениями')
  }),
  workshopScenario('Изменение значения', 'update', async (pool, ids) => {
    const { rows } = await select(pool, ids.works, {
      title: ids.title, minutes: ids.minutes, date: ids.date, status: ids.status, project: ids.project,
    }, 'date')
    deepStrictEqual(rows.map(row => [
      row.id, row.version, row.title, row.minutes, row.date, referenceId(row.status), referenceId(row.project),
    ]), [
      [ids.assembly, 1, 'Сборка', 10, '2026-04-04', ids.planned, null],
      [ids.paint, 2, 'Покраска', 45, '2026-04-08', null, null],
      [ids.pack, 1, 'Упаковка', 15, '2026-04-10', null, null],
    ], 'Изменилось неверное значение или затронуты другие работы')
  }),
  workshopScenario('Переименование поля', 'rename', async (pool, ids) => {
    const renamed = field(await describeCatalog({ pool }), ids.works, 'Длительность', 'integer')
    ok(renamed.id === ids.minutes, 'Переименование изменило физический идентификатор поля')
    const { rows } = await select(pool, ids.works, { minutes: ids.minutes }, 'minutes')
    deepStrictEqual(rows.map(row => row.minutes), [10, 15, 20], 'После переименования изменились значения')
  }),
  workshopScenario('Привязка записи по FK', 'link', async (pool, ids) => {
    const { rows } = await select(pool, ids.works, { project: ids.project })
    deepStrictEqual(rows.filter(row => row.project !== null).map(row => [row.id, referenceId(row.project)]),
      [[ids.paint, ids.model]], 'Работа не связана с нужным проектом или изменены другие связи')
  }),
  workshopScenario('Изменение варианта выбора', 'choice', async (pool, ids) => {
    const { rows } = await select(pool, ids.works, { status: ids.status })
    deepStrictEqual(rows.filter(row => row.status !== null).map(row => [row.id, referenceId(row.status)]),
      [[ids.assembly, ids.done]], 'Выбран другой вариант или изменены другие работы')
  }),
  workshopScenario('Суммирование значений', 'sum', async (_pool, _ids, steps) => {
    deepStrictEqual(queryValues(steps), ['45'], 'Запрос не вернул сумму минут 45')
  }),
  workshopScenario('Подсчёт в диапазоне дат', 'date', async (_pool, _ids, steps) => {
    deepStrictEqual(queryValues(steps), ['2'], 'Запрос не вернул 2 работы за 1–8 апреля')
  }),
  workshopScenario('Столбчатый график', 'chart', async (pool, ids) => {
    await checkChart(pool, {
      title: 'Минуты по дням', type: 'bar', sectionId: ids.section, collectionId: ids.works,
      dateFieldId: ids.date, sumFieldId: ids.minutes,
      points: [['2026-04-04', '10'], ['2026-04-08', '20'], ['2026-04-10', '15']],
    })
  }),
]
