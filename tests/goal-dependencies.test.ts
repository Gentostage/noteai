import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats, goals } from '../server/db/schema'
import { applyPlan, changeRecords, readRecordSelection } from '../server/engine'
import { querySchema, type Query } from '../shared/query'
import type { WidgetInput } from '../shared/widgets'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест зависимостей целей' })

async function fixture(name: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Шаблоны', ref: 'templates' },
    { op: 'addField', collectionId: '$templates', name: 'Размер', type: 'integer', ref: 'size' },
    { op: 'createRecord', collectionId: '$templates', ref: 'first', values: { $size: 3 } },
    { op: 'createRecord', collectionId: '$templates', ref: 'second', values: { $size: 7 } },
    { op: 'createCollection', sectionId: '$section', name: 'Замеры', ref: 'measurements' },
    { op: 'addField', collectionId: '$measurements', name: 'Шаблон', type: 'link', targetCollectionId: '$templates', ref: 'link' },
    { op: 'addField', collectionId: '$measurements', name: 'Дата замера', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$measurements', name: 'Дата проверки', type: 'date', ref: 'review' },
    { op: 'setEvent', collectionId: '$measurements', event: { dateFieldId: '$date' } },
    { op: 'addField', collectionId: '$measurements', name: 'Группа', type: 'choice', ref: 'group' },
    { op: 'addOption', fieldId: '$group', name: 'Контрольные', ref: 'option' },
  ], context())
  return refs as Record<'section' | 'templates' | 'size' | 'first' | 'second'
    | 'measurements' | 'link' | 'date' | 'review' | 'group' | 'option', string>
}

function count(collectionId: string, query: Partial<Query> = {}): WidgetInput {
  return { kind: 'query', query: querySchema.parse({ collectionId, aggregates: [{ op: 'count', key: 'total' }], ...query }) }
}

function createGoal(sectionId: string, input: WidgetInput, name = 'Контрольный результат') {
  return applyPlan([{
    op: 'createGoal', name, sectionId, ref: 'goal', direction: 'atLeast', period: 'all', target: '100',
    query: {
      kind: 'current',
      binding: { kind: 'formula', inputs: { input }, formula: { op: 'input', name: 'input' } },
    },
  }], context())
}

function dependency(goalId: string, name = 'Контрольный результат') {
  return { code: 'DEPENDENCY', message: expect.stringContaining(name), details: { goalId } }
}

it.each(['запись', 'выборка записей', 'условие со ссылкой', 'обычная цель'] as const)(
  'защищает запись от одиночного и группового удаления — %s',
  async (kind) => {
    const r = await fixture('Удаление: ' + kind)
    const filters = [{ field: { fieldId: r.link }, op: 'in', value: [r.first.toUpperCase()] }] satisfies Query['filters']
    const inputs: Record<Exclude<typeof kind, 'обычная цель'>, WidgetInput> = {
      'запись': { kind: 'record', collectionId: r.templates, recordId: r.first, fieldId: r.size },
      'выборка записей': count(r.templates, { recordIds: [r.first] }),
      'условие со ссылкой': count(r.measurements, { filters }),
    }
    const saved = kind === 'обычная цель'
      ? await applyPlan([{
        op: 'createGoal', name: 'Контрольный результат', ref: 'goal', direction: 'atLeast', period: 'all', target: '100',
        query: { collectionId: r.measurements, aggregate: 'count', filters },
      }], context())
      : await createGoal(r.section, inputs[kind])
    const goalId = saved.refs.goal!
    const collectionId = r.templates
    const recordIds = [r.first, r.second]
    const selection = () => readRecordSelection({ collectionId, recordIds }, { pool })
    const before = await selection()
    const batch = {
      op: 'delete', collectionId, revision: before.revision,
      records: before.records.map(({ id, version }) => ({ id, expectedVersion: version })),
    }
    await expect(applyPlan([{ op: 'deleteRecord', collectionId, recordId: r.first }], context()))
      .rejects.toMatchObject(dependency(goalId))
    await expect(changeRecords(batch, context())).rejects.toMatchObject(dependency(goalId))
    expect(await selection()).toEqual(before)

    await applyPlan([{ op: 'removeGoal', goalId }], context())
    await changeRecords(batch, context())
    expect((await selection()).records).toEqual([])
  },
)

it('защищает столбец записи, источник запроса и выбранный вариант', async () => {
  const r = await fixture('Архив источников')
  const direct = await createGoal(r.section, { kind: 'record', collectionId: r.templates, recordId: r.first, fieldId: r.size })
  await expect(applyPlan([{ op: 'archiveField', fieldId: r.size }], context()))
    .rejects.toMatchObject(dependency(direct.refs.goal!))

  const filtered = await createGoal(r.section, count(r.measurements, {
    filters: [{ field: { fieldId: r.group }, op: 'eq', value: r.option.toUpperCase() }],
  }), 'Контрольная группа')
  for (const command of [
    { op: 'archiveCollection', collectionId: r.measurements },
    { op: 'archiveField', fieldId: r.group },
    { op: 'archiveOption', optionId: r.option },
  ]) {
    await expect(applyPlan([command], context())).rejects.toMatchObject(dependency(filtered.refs.goal!, 'Контрольная группа'))
  }
})

it('защищает назначенную дату запроса с временной границей и сохраняет явный отбор дат', async () => {
  const r = await fixture('Роль даты')
  const saved = await createGoal(r.section, count(r.measurements), 'Текущие замеры')
  await createGoal(r.section, count(r.measurements, {
    timeline: 'all', filters: [{ field: { fieldId: r.date }, op: 'inDateRange', value: { kind: 'thisMonth' } }],
  }), 'Даты замеров')
  const changeDate = { op: 'setEvent', collectionId: r.measurements, event: { dateFieldId: r.review }, inferRoles: false }
  const removeDate = { ...changeDate, event: null }
  for (const command of [changeDate, removeDate]) {
    await expect(applyPlan([command], context())).rejects.toMatchObject({
      code: 'DEPENDENCY', message: expect.stringContaining('Текущие замеры'),
    })
  }
  await applyPlan([{ op: 'removeGoal', goalId: saved.refs.goal }], context())
  await applyPlan([changeDate, removeDate], context())
})

it('скрывает название чужой цели при проверке удаления и роли даты', async () => {
  const r = await fixture('Запросы из чата')
  const { refs: foreign } = await applyPlan([{ op: 'createSection', name: 'Другая область', ref: 'section' }], context())
  const saved = await createGoal(r.section, count(r.measurements, {
    filters: [{ field: { fieldId: r.link }, op: 'eq', value: r.first }],
  }))
  // Проверяем права даже при несовпадении разделов у сохранённой цели и её входа.
  await db(pool).update(goals).set({ sectionId: foreign.section }).where(eq(goals.id, saved.refs.goal!))
  const [chat] = await db(pool).insert(chats).values({ sectionId: r.section, title: 'Проверка прав' }).returning()
  for (const command of [
    { op: 'deleteRecord', collectionId: r.templates, recordId: r.first },
    { op: 'setEvent', collectionId: r.measurements, event: null },
  ]) {
    await expect(applyPlan([command], { ...context(), scope: { chatId: chat!.id, sectionId: r.section } }))
      .rejects.toMatchObject({ code: 'SCOPE_VIOLATION', message: 'Объект или действие недоступны в этом чате.' })
  }
})
