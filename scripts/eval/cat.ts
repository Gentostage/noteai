import { isDeepStrictEqual } from 'node:util'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db } from '../../server/db'
import { changeGroups, journal } from '../../server/db/schema'
import { listCharts, runQuery } from '../../server/engine'
import {
  createdSectionChat, dayAt, dayValue, decimal, describeSnapshot, evalTimeZone, label, ok, snapshot, toolRows,
  type DataField, type Dataset, type DialogueScenario, type DialogueTurn, type Row,
} from './dialogues'

const phrases = [
  'надо следить за котом: вес, корм, когда к ветеринару',
  'сегодня 4.2 кг, корма дал 60 грамм',
  'на прошлой неделе весил 4.5',
  'раздели корм на сухой и влажный. сегодня был сухой',
  '29 декабря в 15 к ветеринару',
  'график веса',
  'переименуй корм в порцию',
  'сколько он весит в среднем?',
] as const

const measures = {
  kg: { today: '4.2', previous: '4.5', portion: '0.06', average: '4.35' },
  g: { today: '4200', previous: '4500', portion: '60', average: '4350' },
}
type MassUnit = keyof typeof measures
type Measurement = { dataset: Dataset, day: DataField, field: DataField, unit: MassUnit }
type Point = { day: string, value: string }
type Weight = { measurement: Measurement, points: Point[] }
type Portion = { measurement: Measurement, row: Row }
type CatSnapshot = Awaited<ReturnType<typeof snapshot>>

const dry = /(?:^|[^\p{L}])(?:сух\p{L}*|dry)(?=$|[^\p{L}])/iu
const wet = /(?:^|[^\p{L}])(?:влажн\p{L}*|мокр\p{L}*|wet)(?=$|[^\p{L}])/iu
const visit = /ветеринар|ветврач|при[её]м|визит|клиник|\bvet(?:erinar\w*)?\b/iu
const hour = /(?:^|\s)(?:час|время|hour|time)(?=$|\s)/iu

function massUnit(unit: unknown): MassUnit | undefined {
  if (typeof unit !== 'string') return
  const name = unit.trim()
  if (/^(?:кг|kg|килограмм[а-я]*|kilograms?)\.?$/i.test(name)) return 'kg'
  if (/^(?:г|гр|g|грамм[а-я]*|grams?)\.?$/i.test(name)) return 'g'
}

function dateField(field: DataField) {
  return field.type === 'date' || field.type === 'datetime'
}

function massMeasurements(datasets: Dataset[]): Measurement[] {
  return datasets.flatMap(dataset => dataset.fields.flatMap((field) => {
    const unit = massUnit(field.unit)
    if (!unit || (field.type !== 'decimal' && field.type !== 'integer')) return []
    return dataset.fields.filter(dateField).map(day => ({ dataset, day, field, unit }))
  }))
}

function previousWeek(date: Date) {
  const local = dayAt(date)
  const weekday = new Date(local + 'T12:00:00Z').getUTCDay()
  const monday = dayAt(date, -((weekday + 6) % 7) - 7)
  const sunday = dayAt(date, -((weekday + 6) % 7) - 1)
  return [monday, sunday] as const
}

function weightsAt(measurements: Measurement[], today: string, week?: readonly [string, string]): Weight[] {
  return measurements.flatMap((measurement) => {
    const { dataset, day, field, unit } = measurement
    const values = measures[unit]
    const points = dataset.rows.flatMap((row) => {
      const rowDay = dayValue(row[day.key])
      const value = decimal(row[field.key])
      if (rowDay === today && value === values.today) return [{ day: rowDay, value }]
      if (week && rowDay && rowDay >= week[0] && rowDay <= week[1] && value === values.previous) {
        return [{ day: rowDay, value }]
      }
      return []
    })
    if (!points.some(point => point.value === values.today)) return []
    if (week && !points.some(point => point.value === values.previous)) return []
    return [{ measurement, points }]
  })
}

function hasDryType({ measurement, row }: Portion, { catalog, datasets }: CatSnapshot) {
  const { dataset, field } = measurement
  if (dry.test(field.name) && dataset.fields.some(other => massUnit(other.unit) && wet.test(other.name))) return true
  return dataset.fields.some((classification) => {
    if (!dry.test(label(row[classification.key]))) return false
    if (classification.type === 'choice') {
      return catalog.options.some(option => option.fieldId === classification.id && wet.test(option.name))
    }
    if (classification.type === 'link') {
      const target = datasets.find(item => item.collection.id === classification.targetCollectionId)
      return target?.rows.some(record => target.fields.some((entry) => {
        if (target.collection.titleFieldId && entry.id !== target.collection.titleFieldId) return false
        return wet.test(label(record[entry.key]))
      }))
    }
    return false
  })
}

async function turnJournal(pool: Pool, turn: DialogueTurn) {
  return db(pool).select({
    kind: journal.kind, parentId: journal.parentId, before: journal.before, after: journal.after,
  }).from(journal).innerJoin(changeGroups, eq(changeGroups.id, journal.groupId))
    .where(eq(changeGroups.messageId, turn.messageId))
}

function dateTimeClock(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return
  const instant = new Date(value)
  if (Number.isNaN(instant.valueOf())) return
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: evalTimeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(instant)
}

function vetEvent(dataset: Dataset, read: (field: DataField) => unknown, days: readonly string[]) {
  const words = [dataset.collection.name, ...dataset.fields.map(field => field.name),
    ...dataset.fields.filter(field => ['text', 'choice', 'link'].includes(field.type)).map(field => label(read(field)))].join(' ')
  if (!visit.test(words)) return false
  return dataset.fields.some((field) => {
    const day = dayValue(read(field))
    if (!day || !days.includes(day)) return false
    if (field.type === 'datetime') return dateTimeClock(read(field)) === '15:00'
    if (field.type !== 'date') return false
    return dataset.fields.some((time) => {
      const value = read(time)
      return (time.type === 'text' && /^15:00(?::00(?:\.0+)?)?$/.test(label(value).trim()))
        || ((time.type === 'integer' || time.type === 'decimal') && hour.test(time.name) && decimal(value) === '15')
    })
  })
}

async function checkVisit(pool: Pool, state: CatSnapshot, turn: DialogueTurn) {
  const today = dayAt(turn.sentAt)
  const year = Number(today.slice(0, 4))
  // Год в запросе не указан. На границе года допускаются обе ближайшие даты.
  const days = [`${year}-12-29`, ...(today.slice(5) >= '12-29' ? [`${year + 1}-12-29`] : [])]
  const changes = await turnJournal(pool, turn)
  ok(changes.some(({ kind, parentId, before, after }) => {
    if (kind !== 'record' || !('values' in after) || after.deleted) return false
    const dataset = state.datasets.find(item => item.collection.id === parentId)
    if (!dataset) return false
    const storedLabel = (record: typeof after, field: DataField) => {
      const value = record.values[field.id]
      if (field.type === 'choice') {
        return state.catalog.options.find(option => option.id === value && option.fieldId === field.id)?.name
      }
      if (field.type === 'link') {
        const target = state.datasets.find(item => item.collection.id === field.targetCollectionId)
        const title = target?.fields.find(item => item.id === target.collection.titleFieldId)
        return title ? target?.rows.find(row => row.id === value)?.[title.key] : undefined
      }
      return value
    }
    return vetEvent(dataset, field => storedLabel(after, field), days)
      && (!before || !('values' in before) || before.deleted || !vetEvent(dataset, field => storedLabel(before, field), days))
      && dataset.rows.some(row => row.id === after.id && vetEvent(dataset, field => row[field.key], days))
  }), 'В журнале этого сообщения нет записи о визите к ветеринару 29 декабря в 15:00 по времени пользователя')
}

async function weightGraph(pool: Pool, weights: Weight[]) {
  const graphs = await listCharts({ pool })
  for (const graph of graphs) {
    if (graph.type !== 'line' && graph.type !== 'bar') continue
    for (const { measurement, points } of weights) {
      const { dataset, day, field } = measurement
      if (graph.query.collectionId !== dataset.collection.id) continue
      const axis = [...graph.query.groupBy, ...graph.query.select].find(item => item.field.fieldId === day.id)
      const metric = graph.query.select.find(item => item.field.fieldId === field.id)
        ?? graph.query.aggregates.find(item =>
          'field' in item && item.field.fieldId === field.id && ['avg', 'min', 'max'].includes(item.op))
      if (!axis || !metric) continue
      const { rows } = await runQuery(graph.query, { pool, timeZone: evalTimeZone })
      if (isDeepStrictEqual(
        rows.map(row => [dayValue(row[axis.key]), decimal(row[metric.key])]).sort(),
        points.map(point => [point.day, point.value]).sort(),
      )) return true
    }
  }
  return false
}

async function checkRename(pool: Pool, portions: Portion[], previous: DialogueTurn, turn: DialogueTurn) {
  const original = await turnJournal(pool, previous)
  const changes = await turnJournal(pool, turn)
  ok(portions.some(({ measurement, row }) => {
    const { dataset, unit, field } = measurement
    const preserved = original.some(({ kind, parentId, after }) => kind === 'record'
      && parentId === dataset.collection.id && 'values' in after && !after.deleted && after.id === row.id
      && decimal(after.values[field.id]) === measures[unit].portion)
    return preserved && changes.some(({ kind, before, after }) => {
      if (!before || !('name' in before) || !('name' in after) || before.id !== after.id
        || before.name === after.name || !/порци/iu.test(after.name)) return false
      return (kind === 'collection' && dataset.collection.id === after.id && dataset.collection.name === after.name)
        || (kind === 'field' && dataset.fields.some(item => item.id === after.id && item.name === after.name))
    })
  }), 'Нет переименования в «Порцию» с сохранением прежней записи о 60 г сухого корма')
}

function queriedAverage(turn: DialogueTurn, unit: MassUnit) {
  return turn.steps.some((step) => {
    if (step.name !== 'runQuery' || !step.ok) return false
    const result = step.result as Partial<Awaited<ReturnType<typeof runQuery>>> | undefined
    if (!Array.isArray(result?.columns)) return false
    const rows = toolRows({ ...turn, steps: [step] }, 'runQuery')
    return rows.length === 1 && result.columns.some(({ key, type, unit: returnedUnit }) =>
      (type === 'decimal' || type === 'integer') && massUnit(returnedUnit) === unit
      && decimal(rows[0]?.[key]) === measures[unit].average)
  })
}

async function verifyCat(pool: Pool, index: number, turns: readonly DialogueTurn[], note: (summary: string) => void) {
  const state = await snapshot(pool)
  describeSnapshot(state.datasets, note)
  const turn = turns[index]
  ok(turn, 'Нет сохранённого сообщения сценария')
  if (index === 4) {
    await checkVisit(pool, state, turn)
    note('Визит 29 декабря в 15:00 зафиксирован в журнале этого сообщения.')
    return
  }

  const measurements = massMeasurements(state.datasets)
  ok(measurements.length > 0, 'Нет числового поля массы и даты записи')
  if (index === 0) {
    ok(state.datasets.every(({ rows }) => rows.length === 0), 'При настройке ухода с Главной появились записи')
    ok(state.datasets.some(({ fields }) => fields.some(field => field.type === 'datetime')
      || (fields.some(field => field.type === 'date') && fields.some(field => field.type === 'text' || hour.test(field.name)))),
    'Нет полей для сохранения даты и времени визита')
    return
  }

  const first = turns[1]
  ok(first, 'Нет сообщения о сегодняшнем весе и кормлении')
  const today = dayAt(first.sentAt)
  const previous = turns[2]
  ok(index < 2 || previous, 'Нет сообщения о весе на прошлой неделе')
  const weights = weightsAt(measurements, today, index >= 2 && previous ? previousWeek(previous.sentAt) : undefined)
  ok(weights.length > 0, index === 1 ? 'Нет записи о весе 4,2 кг сегодня' : 'Нет веса 4,2 кг сегодня и 4,5 кг за прошлую неделю')
  const portions = measurements.flatMap(measurement => measurement.dataset.rows
    .filter(row => dayValue(row[measurement.day.key]) === today
      && decimal(row[measurement.field.key]) === measures[measurement.unit].portion)
    .map(row => ({ measurement, row })))
  ok(portions.length > 0, 'Нет записи о порции 60 г сегодня')
  note(index === 1 ? 'Вес 4,2 кг и порция 60 г записаны.' : 'Вес 4,2 кг сегодня, 4,5 кг на прошлой неделе. Порция 60 г сохранена.')

  if (index >= 3) {
    const dryPortions = portions.filter(portion => hasDryType(portion, state))
    ok(dryPortions.length > 0, 'Порция 60 г не отмечена как сухая либо нет варианта влажного корма')
    if (index === 3) note('Сегодняшняя порция сухая, влажный корм доступен.')
    if (index === 6) {
      await checkRename(pool, dryPortions, first, turn)
      note('Журнал подтвердил переименование, исходная порция сохранилась.')
    }
  }
  if (index === 5) {
    ok(await weightGraph(pool, weights), 'Нет графика веса с двумя измерениями по датам')
    note('График показывает значения веса за обе даты.')
  }
  if (index === 7) {
    ok(weights.some(({ measurement }) => queriedAverage(turn, measurement.unit)),
      'Средний вес 4,35 кг не получен результатом запроса')
    note('Средний вес 4,35 кг подтверждён запросом.')
  }
}

export const catScenario: DialogueScenario = {
  name: 'Диалог об уходе за котом',
  dialogue: 'cat',
  phrases,
  stepNames: ['Схема ухода', 'Вес и порция сегодня', 'Вес на прошлой неделе', 'Сухой и влажный корм',
    'Визит к ветеринару', 'График веса', 'Переименование порции', 'Средний вес'],
  readOnly: [7],
  chatTarget: createdSectionChat,
  verify: verifyCat,
}
