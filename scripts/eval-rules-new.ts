import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db } from '../server/db'
import { changeGroups, journal } from '../server/db/schema'
import { listRules, runQuery } from '../server/engine'
import {
  createdSectionChat, dayAt, dayValue, decimal, describeSnapshot, evalTimeZone, isScalarReference, label, ok, snapshot,
  type DataField, type Dataset, type DialogueScenario, type Row,
} from './eval-dialogues'

export async function changesForTurn(pool: Pool, messageId: string) {
  return db(pool).select({
    groupId: journal.groupId, kind: journal.kind, before: journal.before, after: journal.after, parentId: journal.parentId,
  })
    .from(journal).innerJoin(changeGroups, eq(changeGroups.id, journal.groupId))
    .where(eq(changeGroups.messageId, messageId))
}

export const rulesNow = new Date('2026-12-26T09:00:00Z')
const today = dayAt(rulesNow)

const isStoredDate = (field: DataField) => !field.computed && (field.type === 'date' || field.type === 'datetime')
const isStoredNumber = (field: DataField) => !field.computed && (field.type === 'decimal' || field.type === 'integer')
const unitIs = (field: DataField, unit: RegExp) => isStoredNumber(field) && unit.test(field.unit?.trim() ?? '')
const sets = /^(?:подх(?:од[а-я]*)?|sets?)\.?$/iu
const repetitions = /^(?:повт(?:ор[а-я]*)?|reps?|раз[а-я]*)\.?(?:\s*(?:на|за|в|\/)\s*(?:каждом\s+)?(?:подх(?:оде?)?|set)\.?)?$/iu
const kilograms = /^(?:кг|килограмм[а-я]*|kg)\.?$/iu
// Для безразмерных количеств достаточно однозначного названия. Весу нужна явная единица.
function workoutField(field: DataField, measure: RegExp) {
  if (field.unit?.trim() || measure === kilograms) return unitIs(field, measure)
  const name = field.name.replace(/^(?:число|количество)\s+/iu, '').split(/\s/u)[0]!
  return isStoredNumber(field) && measure.test(name)
}

const pages = /^(?:стр(?:аниц[а-я]*)?|pages?)\.?$/iu
const loan = /долг|займ|за[её]м|занял|занима|заимств|одолж|кредит/iu
const income = /доход|выручк|зарплат/iu
const lender = /(?:^|[^\p{L}])(?:лид[аыеу]|лидия|lida)(?:$|[^\p{L}])/iu
const exercise = /присед/iu
const book = /город фонарей/iu

function isRubles(value: unknown, amount: string) {
  return typeof value === 'object' && value !== null && 'currency' in value
    && value.currency === 'RUB' && decimal(value) === amount
}

function hasDay(table: Dataset, row: Row) {
  return table.fields.some(field => isStoredDate(field) && dayValue(row[field.key]) === today)
}

function names(table: Dataset, row: Row, datasets: Dataset[]) {
  return table.fields.flatMap((field) => {
    const value = row[field.key]
    if (field.type === 'text' || field.type === 'choice') return label(value)
    if (field.type !== 'link' || !isScalarReference(value)) return []
    const target = datasets.find(item => item.collection.id === field.targetCollectionId)
    const otherRow = target?.rows.find(item => item.id === value.id)
    if (!target || !otherRow) return []
    return target.fields.filter(item => item.type === 'text' && !item.computed).map(item => label(otherRow[item.key]))
  }).join(' ')
}

function hasRelation(table: Dataset, row: Row, dataset: Dataset, destination: Row) {
  return table.fields.some((field) => {
    const value = row[field.key]
    return field.type === 'link' && field.targetCollectionId === dataset.collection.id
      && isScalarReference(value) && value.id === destination.id
  })
}

type CreatedRow = { table: Dataset, row: Row }

function measurements(created: CreatedRow[]) {
  return created.filter(({ table, row }) => table.fields.some(field => !field.computed
    && (isStoredDate(field) || isStoredNumber(field) || field.type === 'money') && row[field.key] !== null))
}

const moneyScenario: NewTopic = {
  dialogue: 'rules-new-money',
  name: 'Правило и первый долг в новом учёте денег',
  phrases: [
    'Заведи мне учёт денег. Хочу видеть, у кого я занял и сколько ещё должен. Деньги, которые я занял, доходом не считаю.',
    'Сегодня занял у Лиды 3 750,50 ₽.',
  ],
  ruleMatches: text => loan.test(text) && (/не[^.!?;]{0,80}(?:доход|выручк)/iu.test(text)
    || /(?:доход|выручк)[^.!?;]{0,80}(?:не (?:счита|учитыв|включ|явля|призна|относ)|исключ)/iu.test(text)
    || /(?:отдельно от|исключа[йть]+ из)\s+(?:доход|выручк)/iu.test(text)),
  async verifyFact(pool, datasets, created) {
    const balances = created.filter(({ table, row }) => table.fields.some(field => field.type === 'money'
      && isRubles(row[field.key], '3750.5') && !income.test(field.name)
      && (loan.test(field.name) || loan.test(table.collection.name)))
      && lender.test(names(table, row, datasets)))
    const [balance] = balances
    ok(balances.length === 1 && balance, 'Нужна одна запись долга Лиде на 3750,50 RUB с денежным полем')
    const { table: debts, row: debt } = balance
    const events = created.filter(({ table, row }) =>
      (row.id === debt.id || hasRelation(table, row, debts, debt) || hasRelation(debts, debt, table, row))
      && hasDay(table, row) && table.fields.some(field => field.type === 'money' && !field.computed
        && isRubles(row[field.key], '3750.5')))
    const [event] = events
    ok(events.length === 1 && event, 'Нужна одна запись займа на 3750,50 RUB с датой получения и привязкой к исходному долгу')
    ok(measurements(created).every(({ row }) => row.id === event.row.id || row.id === debt.id),
      'С первым займом появились лишние денежные записи или события')
    if (event.row.id === debt.id && loan.test(debts.collection.name) && !income.test(debts.collection.name)) return
    const { rows } = await runQuery({
      collectionId: event.table.collection.id, recordIds: [String(event.row.id)], excludeMarked: true,
    }, { pool, timeZone: evalTimeZone, now: rulesNow })
    ok(rows.length === 0, 'Полученный заём отдельно не исключён из денежных оборотов')
  },
  factSummary: 'В БД один рублёвый долг Лиде на 3750,50 с датой получения. Заём исключён из оборотов.',
}

const trainingScenario: NewTopic = {
  dialogue: 'rules-new-training',
  name: 'Правило и первая запись силовой тренировки',
  phrases: [
    'Хочу записывать силовые тренировки. Когда говорю «три по восемь», восемь — это повторы в каждом подходе.',
    'Сегодня сделал приседания с гантелями: три по восемь с 12,5 кг.',
  ],
  ruleMatches: text => /подход/iu.test(text) && /повтор/iu.test(text)
    && (/(?:за|на|в) кажд(?:ый|ого|ом) подход|повтор[^.!?;]{0,50}(?:за|на|в) подход/iu.test(text)
      || /(?:перв[а-я]+|\b3\b|\bN\b|три|перед [«"]?по)[^.!?;]{0,50}подход/iu.test(text)
      && /(?:втор[а-я]+|\b8\b|\bM\b|восемь|после [«"]?по)[^.!?;]{0,50}повтор/iu.test(text)),
  async verifyFact(_pool, datasets, created) {
    const candidates = datasets.filter(table => table.fields.some(isStoredDate)
      && table.fields.some(field => workoutField(field, repetitions)) && table.fields.some(field => unitIs(field, kilograms)))
    ok(candidates.length, 'Нет общей строки с датой, повторами и весом в килограммах.')
    const observations = measurements(created)
    const valid = candidates.some((table) => {
      const workouts = created.filter(record => record.table === table).map(({ row }) => row)
      if (workouts.length !== table.rows.length || workouts.length !== observations.length
        || !workouts.every(row => hasDay(table, row) && exercise.test(names(table, row, datasets)))) return false
      const repeated = (unit: RegExp, value: string) => table.fields.some(field => workoutField(field, unit)
        && workouts.every(row => decimal(row[field.key]) === value))
      return repeated(repetitions, '8') && repeated(kilograms, '12.5')
        && ((workouts.length === 1 && repeated(sets, '3')) || workouts.length === 3)
    })
    ok(valid, 'В записях приседаний должны быть дата и 3 подхода по 8 повторов с весом 12,5 кг')
  },
  factSummary: 'В БД приседания за сегодня. Три подхода по 8 повторов, вес 12,5 кг.',
}

const readingScenario: NewTopic = {
  dialogue: 'rules-new-reading',
  name: 'Правило и первая запись чтения',
  phrases: [
    'Заведи дневник чтения. Если после названия называю одно число, это сколько страниц прочитал за раз.',
    'Сегодня «Город фонарей» — 27.',
  ],
  ruleMatches: text => /числ|цифр|количеств/iu.test(text) && /страниц/iu.test(text)
    && /прочит|за (?:раз|сеанс|сесси)/iu.test(text),
  async verifyFact(_pool, datasets, created) {
    const sessions = measurements(created)
    const [session] = sessions
    ok(sessions.length === 1 && session && hasDay(session.table, session.row)
      && book.test(names(session.table, session.row, datasets)) && session.table.fields.some(field => unitIs(field, pages)
      && !/(?:текущ|номер|последн|позици)/iu.test(field.name) && decimal(session.row[field.key]) === '27'),
    'Для книги «Город фонарей» нужна одна датированная запись чтения с 27 прочитанными страницами')
  },
  factSummary: 'В БД одна запись чтения «Города фонарей» с сегодняшней датой и 27 прочитанными страницами.',
}

type NewTopic = Pick<DialogueScenario, 'name' | 'phrases'> & {
  dialogue: Extract<DialogueScenario['dialogue'], `rules-new-${string}`>
  ruleMatches: (text: string) => boolean
  verifyFact: (pool: Pool, datasets: Dataset[], created: CreatedRow[]) => Promise<void>
  factSummary: string
}

export const newRulesScenarios = [moneyScenario, trainingScenario, readingScenario].map<DialogueScenario>((scenario) => ({
  dialogue: scenario.dialogue,
  name: scenario.name,
  now: rulesNow,
  phrases: scenario.phrases,
  stepNames: ['Создание раздела и его правил на Главной одним планом', 'Запись факта в чате нового раздела'],
  readOnly: [],
  stopOnFailure: true,
  chatTarget: createdSectionChat,
  async verify(pool, index, turns, note) {
    const [{ catalog, datasets }, rules, setup, changes] = await Promise.all([
      snapshot(pool), listRules({ pool }), changesForTurn(pool, turns[0]!.messageId),
      index === 0 ? [] : changesForTurn(pool, turns[index]!.messageId),
    ])
    const [section] = catalog.sections
    const sectionCreation = setup.find(change => change.kind === 'section' && !change.before && change.after.id === section?.id)
    ok(catalog.sections.length === 1 && section && sectionCreation && datasets.length > 0
      && datasets.every(({ collection }) => collection.sectionId === section.id
        && setup.some(change => change.kind === 'collection' && !change.before && change.after.id === collection.id)),
    'Первый ход на Главной должен создать один раздел с таблицами')
    ok(!changes.some(change => change.kind === 'rule'), 'Запись факта изменила исходные правила раздела')
    if (index === 0) {
      for (const rule of rules) note(`Из базы: ${rule.title}. ${rule.text}`)
    }
    const ruleChanges = setup.filter(change => change.kind === 'rule')
    ok(rules.length >= 1 && rules.length <= 3 && ruleChanges.length === rules.length
      && rules.every(rule => rule.sectionId === section.id && rule.enabled && rule.createdBy === 'ai' && rule.version === 1
        && rule.title.trim() && rule.text.trim() && Array.from(rule.text).length <= 500
        && ruleChanges.some(({ groupId, before, after }) => groupId === sectionCreation.groupId && !before
          && 'createdBy' in after && after.id === rule.ruleId && after.sectionId === section.id && after.archived === false
          && after.createdBy === rule.createdBy && after.enabled === rule.enabled
          && after.title === rule.title && after.text === rule.text && after.version === rule.version)),
    'В одной группе журнала с созданием раздела должны быть от одной до трёх учитываемых записей ИИ в памяти этого раздела')
    if (index === 0) note(`Журнал подтвердил создание раздела и правил ведения одной группой. Правил в БД ${rules.length}.`)
    ok(rules.some(({ title, text }) => scenario.ruleMatches(title + '. ' + text)), 'Сохранённые правила не содержат согласованный способ ведения')
    describeSnapshot(datasets, note)
    for (const { collection, fields } of datasets) {
      const measurements = fields.filter(isStoredNumber).map(field => field.name + ' (' + (field.unit || 'без единицы') + ')')
      if (measurements.length) note(`${collection.name}. Измерения: ${measurements.join(', ')}.`)
    }
    if (index === 0) {
      const initialRows = datasets.flatMap(table => table.rows.map(row => ({ table, row })))
      ok(initialRows.every(({ table, row }) => {
        const title = table.fields.find(field => field.id === table.collection.titleFieldId && field.type === 'text' && !field.computed)
        return title && typeof row[title.key] === 'string'
          && datasets.some(other => other !== table && other.fields.some(field => field.targetCollectionId === table.collection.id))
          && table.fields.every(field => field.id === title.id || field.computed || row[field.key] === null)
      }), 'После настройки допустимы только начальные названия в связанных справочниках')
      return
    }
    const created = changes.filter(({ kind, before }) => kind === 'record' && !before).map(({ parentId, after }) => {
      const table = datasets.find(item => item.collection.id === parentId)
      const row = table?.rows.find(item => item.id === after.id)
      ok(table && row, 'Новая запись из журнала отсутствует в базе')
      return { table, row }
    })
    ok(created.length > 0, 'В ходе записи факта нет созданных записей в журнале')
    await scenario.verifyFact(pool, datasets, created)
    note(scenario.factSummary)
  },
}))
