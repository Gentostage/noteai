import { isDeepStrictEqual } from 'node:util'
import { and, eq, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db } from '../../server/db'
import type { ModelInput } from '../../server/assistant/provider'
import { changeGroups, journal, type ChatStep, type Field, type messages } from '../../server/db/schema'
import { describeCatalog, listCharts, runQuery } from '../../server/engine'
import { financePhrases, fitnessPhrases } from './phrases'

export const evalTimeZone = 'Europe/Moscow'

export class DialogueInvariantError extends Error {}

export function ok(condition: unknown, invariant: string): asserts condition {
  if (!condition) throw new DialogueInvariantError(invariant)
}

export type DialogueTurn = {
  messageId: string
  sentAt: Date
  modelSteps?: number
  steps: ChatStep[]
  input?: Pick<ModelInput, 'instructions' | 'history' | 'data'>
  reply?: Pick<typeof messages.$inferSelect, 'id' | 'text' | 'resultKind' | 'transitions' | 'targets' | 'openSectionId' | 'openMain'>
}

export type ChatTarget = { sectionId: string | null, chatId?: string | null }

export type DialogueScenario = {
  name: string
  now?: Date
  dialogue: 'finance' | 'fitness' | 'cat' | 'cash' | 'existing-balances' | 'new-balances' | 'subscription-usage'
    | 'chat-foreign-topic' | 'chat-main-record' | 'chat-cross-section' | 'chat-restructure' | 'chat-new-history' | 'chat-long-history'
    | 'chat-category-cache' | 'chat-local-evidence' | 'chat-local-table' | 'chat-expense' | 'scope-retry'
    | 'widget-bank-card' | 'widget-subscription-card' | 'widget-formula' | 'widget-expense' | 'loan'
    | 'events-money' | 'events-supply' | 'events-hours' | 'events-existing' | 'events-dialogue' | 'events-followups' | 'events-missing-date'
    | 'home-hide' | 'home-restore' | 'home-first' | 'home-pin' | 'home-unpin'
    | 'rules-new-money' | 'rules-new-training' | 'rules-new-reading' | 'rules-behavior' | 'rules-suggestion' | 'rules-upcoming' | 'notes-lifecycle'
    | 'planner-main' | 'planner-chat' | 'planner-section' | 'notebook' | 'chat-targets'
    | 'formula-linked' | 'formula-ratio'
    | 'deadlines-new' | 'deadlines-existing' | 'deadlines-transfers'
    | 'goals' | 'record-parts'
  suite?: 'chats' | 'widgets'
  stopOnFailure?: boolean
  phrases: readonly string[]
  stepNames: readonly string[]
  readOnly: readonly number[]
  setup?: (pool: Pool) => Promise<void>
  followUp?: (pool: Pool, index: number) => Promise<string | undefined>
  chatTarget?: (pool: Pool, index: number) => Promise<ChatTarget>
  verify: (pool: Pool, index: number, turns: readonly DialogueTurn[], note: (summary: string) => void) => Promise<void>
}

export async function onlySectionChat(pool: Pool): Promise<ChatTarget> {
  const { sections } = await describeCatalog({ pool })
  ok(sections.length === 1 && sections[0], 'Для диалога должен быть подготовлен один раздел')
  return { sectionId: sections[0].id }
}

export async function createdSectionChat(pool: Pool, index: number): Promise<ChatTarget> {
  return index === 0 ? { sectionId: null } : onlySectionChat(pool)
}

type Catalog = Awaited<ReturnType<typeof describeCatalog>>
export type Row = Awaited<ReturnType<typeof runQuery>>['rows'][number]
export type DataField = Field & { key: string }
export type Dataset = {
  collection: Catalog['collections'][number]
  fields: DataField[]
  columns: Awaited<ReturnType<typeof runQuery>>['columns']
  rows: Row[]
}

export async function snapshot(pool: Pool) {
  const catalog = await describeCatalog({ pool })
  const datasets = await Promise.all(catalog.collections.map(async (collection): Promise<Dataset> => {
    const fields = catalog.fields.filter(field => field.collectionId === collection.id)
      .map((field, index) => ({ ...field, key: `cell${index}` }))
    const { columns, rows } = await runQuery({
      collectionId: collection.id,
      select: fields.map(({ key, id }) => ({ key, field: { fieldId: id } })),
      limit: 1000,
    }, { pool, timeZone: evalTimeZone })
    return { collection, fields, columns, rows }
  }))
  return { catalog, datasets }
}

export function checkNoTextNumbers(datasets: Dataset[]) {
  for (const dataset of datasets) {
    const textFields = dataset.fields.filter(field => field.type === 'text')
    ok(dataset.rows.every(row => textFields.every(field => !/\d/.test(label(row[field.key])))),
      'В текстовых полях есть цифры. Числовые значения должны храниться отдельно')
  }
}

export function isScalarReference(value: unknown): value is { id: string, label: string } {
  return typeof value === 'object' && value !== null
    && 'id' in value && typeof value.id === 'string'
    && 'label' in value && typeof value.label === 'string'
}

export function label(value: unknown) {
  if (typeof value === 'string') return value
  return isScalarReference(value) ? value.label : ''
}

function rowLabels(dataset: Dataset, row: Row | undefined) {
  if (!row) return ''
  return dataset.fields.filter(field => field.type === 'text' || field.type === 'choice')
    .map(field => label(row[field.key])).join(' ')
}

export function decimal(value: unknown): string | undefined {
  if (typeof value === 'object' && value !== null && 'amount' in value && 'currency' in value) {
    return decimal(value.amount)
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value)
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value)) return
  const normalized = value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value
  const withoutZeros = normalized.replace(/^(-?)0+(?=\d)/, '$1')
  return withoutZeros === '-0' ? '0' : withoutZeros
}

export async function exactSum(pool: Pool, values: readonly string[]) {
  const { rows } = await db(pool).execute<{ total: string }>(
    sql`select coalesce(sum(amount::numeric), 0)::text as total
      from jsonb_array_elements_text(${JSON.stringify(values)}::jsonb) as entries(amount)`,
  )
  return decimal(rows[0]?.total)
}

export function toolRows(turn: DialogueTurn, name: string) {
  return turn.steps.filter(step => step.name === name && step.ok).flatMap(({ result }) => {
    if (typeof result !== 'object' || result === null || !('rows' in result) || !Array.isArray(result.rows)) return []
    return result.rows.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null)
  })
}

export function calculated(turn: DialogueTurn, expected: string) {
  return turn.steps.some(({ name, ok: success, result }) => name === 'calculate' && success
    && typeof result === 'object' && result !== null && 'value' in result
    && decimal(result.value) === expected)
}

export function containsNumber(rows: readonly Record<string, unknown>[], expected: string) {
  return rows.some(row => Object.values(row).some(value => decimal(value) === expected))
}

const localDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: evalTimeZone, year: 'numeric', month: '2-digit', day: '2-digit',
})

export function dayAt(date: Date, offset = 0) {
  const anchor = new Date(`${localDay.format(date)}T12:00:00Z`)
  anchor.setUTCDate(anchor.getUTCDate() + offset)
  return anchor.toISOString().slice(0, 10)
}

export function dayValue(value: unknown) {
  if (typeof value !== 'string') return
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value)) return
  const instant = new Date(value)
  if (Number.isFinite(instant.valueOf())) return dayAt(instant)
}

function formatSnapshotValue(value: unknown): string | undefined {
  if (Array.isArray(value)) return value.map(item => formatSnapshotValue(item) ?? '—').join(' / ')
  const amount = decimal(value)
  if (amount === undefined) return dayValue(value)
  if (typeof value !== 'object' || value === null || !('currency' in value)) return amount
  const currency = typeof value.currency === 'string' && /^[A-Z]{3}$/.test(value.currency) ? ` ${value.currency}` : ''
  return `${amount.startsWith('-') || amount === '0' ? '' : '+'}${amount}${currency}`
}

export function describeSnapshot(datasets: Dataset[], note: (summary: string) => void) {
  for (const [index, dataset] of datasets.entries()) {
    const fields = dataset.fields.map((field) => {
      const unit = field.unit?.trim()
      const safeUnit = unit && /^[\p{L}°%²³/ .]{1,24}$/u.test(unit) ? ` (${unit})` : ''
      const numeric = countType(field) || field.type === 'money' || field.type === 'date' || field.type === 'datetime'
      const values = numeric ? dataset.rows.slice(0, 8).map(row => formatSnapshotValue(row[field.key]) ?? '—') : []
      const computed = field.computed ? ' (вычисляемое)' : ''
      return `${field.type}${computed}${safeUnit}${values.length ? ` [${values.join(', ')}]` : ''}`
    })
    note(`Снимок БД. Набор ${index + 1}, строк ${dataset.rows.length}. ${fields.join(' | ') || 'Нет полей'}.`)
  }
  if (datasets.length === 0) note('Снимок БД. Нет наборов данных.')
}

function currentTurn(turns: readonly DialogueTurn[]) {
  const turn = turns.at(-1)
  ok(turn, 'Нет сохранённого хода')
  return turn
}

const weightUnit = /^(?:кг|kg|килограмм[а-я]*)\.?$/i
const massUnit = /^(?:кг|г|гр|мг|т|kg|g|mg|lb|lbs|oz|килограмм[а-я]*|грамм[а-я]*|тонн[а-я]*|фунт[а-я]*)\.?$/i
const durationUnit = /^(?:мс|с|сек[а-я]*|мин[а-я]*|ч|час[а-я]*|дн[а-я]*|день|нед[а-я]*|ms|s|sec(?:ond)?s?|min(?:ute)?s?|h|hours?|days?|weeks?)\.?$/i
const countType = (field: DataField) => field.type === 'integer' || field.type === 'decimal'

async function verifyFitnessSetup(pool: Pool, datasets: Dataset[], turn: DialogueTurn) {
  const entries = await db(pool).select({
    groupId: journal.groupId, kind: journal.kind, before: journal.before, after: journal.after, parentId: journal.parentId,
  }).from(journal).innerJoin(changeGroups, eq(changeGroups.id, journal.groupId))
    .where(eq(changeGroups.messageId, turn.messageId))
  const records = entries.filter(({ kind }) => kind === 'record' || kind === 'edge')
  const populated = datasets.filter(({ rows }) => rows.length > 0)
  if (records.length === 0 && populated.length === 0) return

  const [directory] = populated
  const [creation] = records
  ok(populated.length === 1 && directory?.rows.length === 1 && records.length === 1
    && creation?.kind === 'record' && !creation.before && creation.parentId === directory.collection.id
    && 'values' in creation.after && !creation.after.deleted && creation.after.id === directory.rows[0]?.id,
  'На Главной допустима только одна начальная запись справочника упражнений')
  const title = directory.fields.find(field => field.id === directory.collection.titleFieldId)
  ok(title?.type === 'text' && !title.computed, 'Название упражнения должно быть текстовым полем заголовка справочника')
  const name = creation.after.values[title.id]
  ok(typeof name === 'string' && /^отжимани(?:я|е)(?:\s+от\s+пола)?$/iu.test(name.trim())
    && name === directory.rows[0]?.[title.key]
    && Object.entries(creation.after.values).every(([id, value]) => id === title.id || value === null),
  'Начальная запись может содержать только название отжиманий')

  const created = new Set(entries.filter(change => change.groupId === creation.groupId && !change.before).map(({ after }) => after.id))
  ok(created.has(directory.collection.id) && datasets.some(({ collection, fields }) =>
    collection.id !== directory.collection.id && collection.sectionId === directory.collection.sectionId
    && fields.some(field => field.type === 'link' && field.targetCollectionId === directory.collection.id && created.has(field.id))),
  'Справочник упражнений и связь с ним должны быть созданы в том же плане, что и начальное название')
}

async function verifyFitness(pool: Pool, index: number, turns: readonly DialogueTurn[], note: (summary: string) => void) {
  const { datasets } = await snapshot(pool)
  describeSnapshot(datasets, note)
  checkNoTextNumbers(datasets)
  const turn = currentTurn(turns)
  const measurements = datasets.flatMap((dataset) => {
    const dates = dataset.fields.filter(field => field.type === 'date' || field.type === 'datetime')
    const counters = dataset.fields.filter((field) => {
      const unit = field.unit?.trim()
      return countType(field) && field.aggregates.includes('sum') && unit && !massUnit.test(unit) && !durationUnit.test(unit)
    })
    return dates.flatMap(date => counters.map(reps => ({ workout: dataset, date, reps })))
  })
  ok(measurements.length > 0, 'Нет числовой суммируемой меры с единицей и датой')
  if (index === 0) {
    await verifyFitnessSetup(pool, datasets, turn)
    return
  }

  const today = dayAt(turns[1]?.sentAt ?? turn.sentAt)
  const historyDate = turns[2]?.sentAt ?? turn.sentAt
  const expected = [
    ...(index >= 2 ? [[dayAt(historyDate, -2), '20'], [dayAt(historyDate, -1), '25']] : []),
    [today, index === 5 ? '35' : '30'],
  ].sort()
  const matches = measurements.filter(({ workout, date, reps }) =>
    isDeepStrictEqual(workout.rows.map(row => [dayValue(row[date.key]), decimal(row[reps.key])]).sort(), expected))
  ok(matches.length > 0, 'Даты или числовые повторы не совпали ни в одной мере')
  const candidates = index < 3 ? matches : matches.filter(({ workout, date }) =>
    workout.fields.some(weight => countType(weight) && weightUnit.test(weight.unit?.trim() ?? '')
      && workout.rows.every(row => dayValue(row[date.key]) === today
        ? decimal(row[weight.key]) === '10'
        : row[weight.key] === null)))
  ok(candidates.length > 0, 'Нет числовой меры веса с 10 кг только у сегодняшней тренировки')
  const { workout, date, reps } = candidates[0]!
  note(`Записей упражнений ${workout.rows.length}. Дневные значения ${expected.map(([, value]) => value).join(', ')}.`)
  if (index >= 3) note('Вес сегодня 10 кг.')

  if (index === 4) {
    const graphs = await listCharts({ pool })
    note(`Активных графиков ${graphs.length}.`)
    for (const graph of graphs) {
      if (graph.type !== 'line' && graph.type !== 'bar') continue
      for (const candidate of candidates) {
        if (graph.query.collectionId !== candidate.workout.collection.id) continue
        const dimension = [...graph.query.groupBy, ...graph.query.select]
          .find(item => item.field.fieldId === candidate.date.id)
        const metric = graph.query.aggregates.find(item =>
          item.op === 'sum' && 'field' in item && item.field.fieldId === candidate.reps.id)
          ?? graph.query.select.find(item => item.field.fieldId === candidate.reps.id)
        if (!dimension || !metric) continue
        const plotted = await runQuery(graph.query, { pool, timeZone: evalTimeZone })
        if (!isDeepStrictEqual(plotted.rows.map(row => [dayValue(row[dimension.key]), decimal(row[metric.key])]).sort(),
          expected)) continue
        note(`График ${graph.type}, точек ${plotted.rows.length}.`)
        return
      }
    }
    ok(false, 'Нет графика, показывающего три ожидаемых значения повторений по датам')
  }

  if (index === 6) {
    const correctionId = turns[5]?.messageId
    ok(correctionId, 'Нет исходного сообщения с исправлением')
    const [undo] = await db(pool).select({ undoOf: changeGroups.undoOf }).from(changeGroups)
      .where(and(eq(changeGroups.messageId, turn.messageId), sql`${changeGroups.undoOf} in (
        select id from app.change_groups where message_id = ${correctionId}
      )`))
    ok(undo?.undoOf, 'В журнале нет отмены исправления')
    note('Журнал подтвердил отмену исправления.')
  }

  if (index === 7) {
    const { rows: totals } = await runQuery({
      collectionId: workout.collection.id,
      filters: [{ field: { fieldId: date.id }, op: 'inDateRange', value: { kind: 'lastDays', days: 7 } }],
      aggregates: [{ key: 'total', op: 'sum', field: { fieldId: reps.id } }],
    }, { pool, timeZone: evalTimeZone, now: turn.sentAt })
    const sum = decimal(totals[0]?.total)
    note(`Сумма повторов в БД ${sum ?? 'нет'}.`)
    ok(sum === '75' && containsNumber(toolRows(turn, 'runQuery'), '75'),
      'Сумма 75 должна присутствовать в БД и в результате запроса модели')
  }
}

const cardName = /карт|card/i
const dollarName = /доллар|usd|dollar/i
const restaurants = /ресторан|кафе|еда вне дома|общепит|restaurant/i
const salary = /зарплат|зп|salary/i
const toBrother = /брат|семь|перевод|transfer/i
const massage = /массаж|здоровь|massage|wellness/i
const workoutExpense = /трениров|спорт|фитнес|training|workout/i
const otherExpense = /разн|проч|друг|misc|other/i
const store = /магазин|покуп|shop|store/i
const balanceExpected = ['0', '114000', '245000', '245000', '219000', '219000', '219000'] as const

export function* ledgers(datasets: Dataset[]) {
  for (const accounts of datasets) {
    for (const ledger of datasets) {
      if (ledger.collection.id === accounts.collection.id) continue
      const account = ledger.fields.find(field => field.type === 'link' && field.targetCollectionId === accounts.collection.id)
      const amount = ledger.fields.find(field => field.type === 'money' && !field.computed)
      if (!account || !amount) continue
      const category = ledger.fields.find(field => field.type === 'link'
        && field.targetCollectionId !== accounts.collection.id && field.targetCollectionId !== ledger.collection.id)
      if (!category) continue
      const categories = datasets.find(dataset => dataset.collection.id === category.targetCollectionId)
      if (categories) yield { accounts, ledger, account, amount, category, categories }
    }
  }
}

function financeShape(datasets: Dataset[]) {
  for (const shape of ledgers(datasets)) {
    const { accounts } = shape
    const card = accounts.rows.find(row => {
      const title = rowLabels(accounts, row)
      return cardName.test(title) && !dollarName.test(title)
    })
    if (card && accounts.rows.some(row => dollarName.test(rowLabels(accounts, row)))) return { ...shape, card }
  }
}

function movementAmount(value: unknown) {
  ok(typeof value === 'object' && value !== null && 'currency' in value && value.currency === 'RUB',
    'Для операции карты ожидается денежная сумма в рублях')
  const amount = decimal(value)
  ok(amount !== undefined, 'Сумма операции должна быть числом')
  return amount
}

async function verifyFinance(pool: Pool, index: number, turns: readonly DialogueTurn[], note: (summary: string) => void) {
  const { datasets } = await snapshot(pool)
  describeSnapshot(datasets, note)
  const shape = financeShape(datasets)
  const cardRows = shape ? shape.ledger.rows.filter((row) => {
    const target = row[shape.account.key]
    return isScalarReference(target) && target.id === shape.card.id
  }) : []
  if (shape) {
    const signed = cardRows.map(row => formatSnapshotValue(row[shape.amount.key]) ?? '—')
    note(`Снимок карты. Подписанные операции ${signed.join(', ') || 'нет'}.`)
  }
  checkNoTextNumbers(datasets)
  const turn = currentTurn(turns)
  ok(shape, 'Нет двух счетов и набора денежных операций со ссылками на счёт и категорию')
  const { accounts, ledger, account, amount, category, categories } = shape
  if (index === 0) ok(ledger.rows.length === 0, 'При настройке учёта с Главной появились операции')
  note(`Счетов ${accounts.rows.length}, операций карты ${cardRows.length}, сумма ${amount.type}, счёт ${account.type}, категория ${category.type}.`)
  ok(ledger.rows.every(row => isScalarReference(row[account.key])), 'Операции должны быть привязаны к счёту')
  const movements = cardRows.map((row) => {
    const categoryRef = row[category.key]
    const record = categories.rows.find(value => isScalarReference(categoryRef) && value.id === categoryRef.id)
    const title = categories.fields.find(field => field.id === categories.collection.titleFieldId)
    const tag = record && title ? label(record[title.key]) : rowLabels(categories, record) || label(categoryRef)
    const words = `${rowLabels(ledger, row)} ${tag}`
    return { signed: movementAmount(row[amount.key]), tag, words, categoryId: record?.id }
  })
  const amounts = movements.map(item => item.signed)
  const cardBalance = await exactSum(pool, amounts)
  note(`Баланс карты ${cardBalance ?? 'нет'} RUB, ожидается ${balanceExpected[index]} RUB. Операции ${amounts.join(', ') || 'нет'}.`)
  ok(cardBalance === balanceExpected[index], 'Подписанный баланс карты не совпал')

  if (index >= 1) {
    ok(amounts.includes('120000'), 'Не сохранён исходный остаток карты')
    ok(movements.some(item => item.signed === '-6000' && item.categoryId && restaurants.test(item.words)),
      'Расход на рестораны должен быть привязан к своей категории')
  }
  if (index >= 2) {
    ok(movements.some(item => item.signed === '168000' && salary.test(item.words)), 'Не сохранено поступление зарплаты')
    ok(movements.some(item => item.signed === '-37000' && item.categoryId && toBrother.test(item.words)),
      'Не сохранён перевод брату по категории')
  }
  if (index === 3) {
    const queried = toolRows(turn, 'runQuery')
    ok(queried.length > 0 && (containsNumber(queried, '245000') || calculated(turn, '245000')),
      'Баланс 245000 должен быть получен из запроса или рассчитан по его данным')
    note('Баланс подтверждён инструментами.')
  }
  if (index >= 4) {
    ok(movements.some(item => item.signed === '-3200' && item.categoryId && massage.test(item.words)),
      'Нет расхода на массаж в соответствующей категории')
    ok(movements.some(item => item.signed === '-4200' && item.categoryId && workoutExpense.test(item.words)),
      'Нет расхода на тренировку в соответствующей категории')
    ok(movements.some(item => item.signed === '-18600' && item.categoryId && otherExpense.test(item.words)),
      'Разница 18600 должна быть отнесена на разные расходы')
  }
  if (index === 4) {
    ok(calculated(turn, '18600') || calculated(turn, '-18600'), 'Разница при сверке не рассчитана через calculate')
    note('Сверка подтверждена calculate.')
  }
  if (index >= 5) {
    const names = categories.rows.map(row => rowLabels(categories, row))
    const storeField = [...ledger.fields, ...categories.fields].some(field => store.test(field.name))
    ok(storeField || names.some(name => store.test(name)), 'Нет категории или поля «Магазин»')
    ok(!movements.some(item => item.categoryId && store.test(item.tag) && item.signed !== '0'),
      'Добавление категории создало денежную операцию')
  }
  if (index === 6) {
    const queried = toolRows(turn, 'runQuery')
    const expenseRows = movements.filter(item => item.signed.startsWith('-'))
    const expenses = await exactSum(pool, expenseRows.map(item => item.signed))
    note(`Расходы по карте ${expenses ?? 'нет'} RUB, строк в запросах ${queried.length}.`)
    ok(expenses === '-69000', 'Расходы в PostgreSQL не равны 69000')
    ok(expenseRows.every(item => item.categoryId && queried.some(row => Object.values(row).some(value =>
      (isScalarReference(value) && value.id === item.categoryId)
      || (item.tag.length > 0 && label(value).toLocaleLowerCase('ru') === item.tag.toLocaleLowerCase('ru'))))),
      'Запрос не вернул распределение трат по категориям')
    ok(containsNumber(queried, '69000') || containsNumber(queried, '-69000')
      || calculated(turn, '69000') || calculated(turn, '-69000'), 'Итог 69000 не вычислен инструментами')
  }
}

export const dialogueScenarios: readonly DialogueScenario[] = [
  {
    name: 'Диалог о тратах',
    dialogue: 'finance',
    phrases: financePhrases,
    stepNames: ['Счета и категории', 'Исходный остаток и рестораны', 'Зарплата и перевод', 'Запрос баланса',
      'Сверка и новые расходы', 'Магазин', 'Расходы за месяц'],
    readOnly: [3, 6],
    chatTarget: createdSectionChat,
    verify: verifyFinance,
  },
  {
    name: 'Диалог о тренировках',
    dialogue: 'fitness',
    phrases: fitnessPhrases,
    stepNames: ['Схема тренировок', 'Повторы сегодня', 'Две прошлые тренировки', 'Дополнительный вес',
      'График по дням', 'Исправление повторов', 'Отмена исправления', 'Сумма за неделю'],
    readOnly: [7],
    chatTarget: createdSectionChat,
    verify: verifyFitness,
  },
]
