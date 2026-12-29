import { isDeepStrictEqual } from 'node:util'
import { eq, inArray } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { Command } from '../../shared/commands'
import type { HomeUpcomingItem } from '../../shared/home'
import { db } from '../../server/db'
import { changeGroups, journal } from '../../server/db/schema'
import { applyPlan, describeCatalog, readHome, runQuery, upcoming } from '../../server/engine'
import { dayAt, decimal, evalTimeZone, ok, onlySectionChat, type DialogueScenario } from './dialogues'
import { linked, rowsAt } from './events'

const now = new Date('2032-03-04T10:00:00Z')
const today = dayAt(now)
const fixtureId = 'deadline-transfers-fixture'
const euros = (amount: string) => ({ amount, currency: 'EUR' })
const schedule = [
  { ref: 'firstDue', date: '2032-03-08', norm: '120.5' },
  { ref: 'secondDue', date: '2032-03-15', norm: '95.2' },
] as const
const actions = [
  { amount: '-30.25', from: 'main', to: 'reserve', totals: ['-30.25', '30.25'] },
  { amount: '-130.75', from: 'main', to: 'reserve', totals: ['-161', '161'] },
  { amount: '-12.4', from: 'reserve', to: null, totals: ['-161', '148.6'] },
] as const
// Для каждого срока — выполнено и осталось после реплики.
const progress = [
  [['0', '120.5'], ['0', '95.2']],
  [['30.25', '90.25'], ['0', '95.2']],
  [['120.5', '0'], ['40.5', '54.7']],
  [['120.5', '0'], ['40.5', '54.7']],
] as const

function amountInEuros(value: unknown) {
  return typeof value === 'object' && value !== null && 'currency' in value && value.currency === 'EUR'
    ? decimal(value) : undefined
}

function deadlineState({ id, collectionId, date, label, status, value, done, remaining, reserved }: HomeUpcomingItem) {
  return { id, collectionId, date, label, status, norm: amountInEuros(value), done: amountInEuros(done),
    remaining: amountInEuros(remaining), reserved: amountInEuros(reserved) }
}

export async function deadlineFixtureRefs(pool: Pool) {
  const [fixture] = await db(pool).select({ refs: changeGroups.refs }).from(changeGroups).where(eq(changeGroups.clientId, fixtureId))
  ok(fixture, 'Исходные данные сценария отсутствуют')
  return fixture.refs
}

export const deadlineTransferScenario: DialogueScenario = {
  dialogue: 'deadlines-transfers', name: 'Поступления переводом по двум срокам взносов', now,
  phrases: [
    'Показывай сроки взносов за «Маяк» на Главной и уменьшай, когда вношу на счёт «Для Маяка».',
    'Сегодня закинул 30,25 евро с основного на «Для Маяка».',
    'Сегодня закинул ещё 130,75 евро с основного на «Для Маяка» одним переводом.',
    'Сегодня со счёта «Для Маяка» потратил 12,40 евро на «Маяк».',
  ],
  stepNames: ['Подключить исходные сроки', 'Частично исполнить срок переводом',
    'Одним переводом закрыть первый срок и частично исполнить второй', 'Записать трату со счёта'],
  readOnly: [], chatTarget: onlySectionChat, stopOnFailure: true,
  async setup(pool) {
    await applyPlan([
      { op: 'createSection', name: 'Лаборатория Зари', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Проекты', ref: 'projects' },
      { op: 'addField', collectionId: '$projects', name: 'Название', type: 'text', ref: 'projectName' },
      { op: 'setTitleField', collectionId: '$projects', fieldId: '$projectName' },
      { op: 'createRecord', collectionId: '$projects', ref: 'lighthouse', values: { $projectName: 'Маяк' } },
      { op: 'createCollection', sectionId: '$section', name: 'Счета', ref: 'accounts' },
      { op: 'addField', collectionId: '$accounts', name: 'Название', type: 'text', ref: 'accountName' },
      { op: 'addField', collectionId: '$accounts', name: 'Проект', type: 'link', targetCollectionId: '$projects', ref: 'accountProject' },
      { op: 'setTitleField', collectionId: '$accounts', fieldId: '$accountName' },
      { op: 'createRecord', collectionId: '$accounts', ref: 'main', values: { $accountName: 'Основной' } },
      { op: 'createRecord', collectionId: '$accounts', ref: 'reserve', values: { $accountName: 'Для Маяка', $accountProject: '$lighthouse' } },
      { op: 'createCollection', sectionId: '$section', name: 'Операции', ref: 'actions' },
      { op: 'addField', collectionId: '$actions', name: 'Дата', type: 'date', ref: 'day' },
      { op: 'addField', collectionId: '$actions', name: 'Сумма', type: 'money', ref: 'amount' },
      { op: 'addField', collectionId: '$actions', name: 'Счёт', type: 'link', targetCollectionId: '$accounts', ref: 'from' },
      { op: 'addField', collectionId: '$actions', name: 'Проект', type: 'link', targetCollectionId: '$projects', ref: 'actionProject' },
      { op: 'setEvent', collectionId: '$actions', event: { dateFieldId: '$day', valueFieldId: '$amount', labelFieldId: '$actionProject' } },
      { op: 'createCollection', sectionId: '$section', name: 'Сроки взносов', ref: 'deadlines' },
      { op: 'addField', collectionId: '$deadlines', name: 'К дате', type: 'date', ref: 'due' },
      { op: 'addField', collectionId: '$deadlines', name: 'Нужно внести', type: 'money', ref: 'norm' },
      { op: 'addField', collectionId: '$deadlines', name: 'Проект', type: 'link', targetCollectionId: '$projects', ref: 'dueProject' },
      ...schedule.map(({ ref, date, norm }): Command => ({
        op: 'createRecord', collectionId: '$deadlines', ref, values: { $due: date, $norm: euros(norm), $dueProject: '$lighthouse' },
      })),
    ], { pool, timeZone: evalTimeZone, now, clientId: fixtureId, source: 'Вымышленные сроки взносов за Маяк' })
  },
  async verify(pool, index, turns, note) {
    const refs = await deadlineFixtureRefs(pool)
    const context = { pool, timeZone: evalTimeZone, now }
    const [{ collections, fields }, changes] = await Promise.all([
      describeCatalog({ pool }),
      db(pool).select({ messageId: changeGroups.messageId, kind: journal.kind, before: journal.before,
        after: journal.after, parentId: journal.parentId }).from(journal)
        .innerJoin(changeGroups, eq(changeGroups.id, journal.groupId))
        .where(inArray(changeGroups.messageId, turns.map(turn => turn.messageId)))
        .orderBy(changeGroups.position, journal.position),
    ])
    const deadlineEvent = collections.find(collection => collection.id === refs.deadlines)?.event
    const binding = deadlineEvent?.obligation
    ok(deadlineEvent && deadlineEvent.dateFieldId === refs.due && deadlineEvent.valueFieldId === refs.norm
      && deadlineEvent.labelFieldId === refs.dueProject && binding && binding.objectFieldId === refs.dueProject
      && binding.linkFieldId === refs.actionProject && binding.direction === 'positive',
    'Исходные сроки должны быть связаны с операциями по общему проекту и учитывать поступления')
    const bindingChange = changes.find(change => change.messageId === turns[0]?.messageId && change.kind === 'collection'
      && change.after.id === refs.deadlines && 'event' in change.after && change.after.event?.obligation?.start)
    const original = bindingChange && 'event' in bindingChange.after ? bindingChange.after.event?.obligation : undefined
    ok(original && original.objectFieldId === refs.dueProject && original.linkFieldId === refs.actionProject && original.direction === 'positive'
      && original.start?.at === now.toISOString() && isDeepStrictEqual(binding.start, original.start),
    'Граница учёта и направление должны сохраниться с момента подключения сроков')

    const actionEvent = collections.find(collection => collection.id === refs.actions)?.event
    ok(actionEvent && actionEvent.dateFieldId === refs.day && actionEvent.valueFieldId === refs.amount && actionEvent.labelFieldId === refs.actionProject,
      'Дата, величина и подпись операций должны остаться в исходных полях')
    const transfer = actionEvent.transfer
    const accountLinks = fields.filter(field => field.collectionId === refs.actions && field.type === 'link' && field.targetCollectionId === refs.accounts)
    const to = transfer?.toFieldId
    if (index === 0) {
      ok(!transfer && accountLinks.length === 1 && accountLinks[0]?.id === refs.from, 'При подключении сроков должны сохраниться исходные роли операций')
    } else {
      ok(transfer && transfer.fromFieldId === refs.from && to && to !== refs.from && accountLinks.length === 2
        && accountLinks.some(field => field.id === to && !field.computed), 'Первый перевод должен добавить поле получателя в исходных операциях')
    }

    const [storedAccounts, norms, storedActions, all, home] = await Promise.all([
      rowsAt(pool, refs, 'accounts', ['accountName', 'accountProject'], now),
      rowsAt(pool, refs, 'deadlines', ['due', 'norm', 'dueProject'], now, { timeline: 'all' }),
      rowsAt(pool, { ...refs, ...(to && { to }) }, 'actions', ['day', 'amount', 'from', 'actionProject', ...(to ? ['to'] : [])], now, { timeline: 'all' }),
      upcoming({ sectionId: refs.section, includeCompleted: true }, context),
      readHome(context),
    ])
    const main = storedAccounts.find(row => row.id === refs.main)
    const reserve = storedAccounts.find(row => row.id === refs.reserve)
    ok(storedAccounts.length === 2 && main?.accountName === 'Основной' && main.accountProject === null
      && reserve?.accountName === 'Для Маяка' && linked(reserve.accountProject, refs.lighthouse), 'Изменились исходные счета или их привязки')
    ok(norms.length === schedule.length && schedule.every(({ ref, date, norm }) => {
      const row = norms.find(row => row.id === refs[ref])
      return row?.version === 1 && row.due === date && amountInEuros(row.norm) === norm && linked(row.dueProject, refs.lighthouse)
    }), 'Даты, нормы и исходный проект сроков должны сохраняться')

    const creations = changes.filter(change => change.kind === 'record' && change.before === null)
    ok(storedActions.length === index && creations.length === index, 'Каждый перевод и трата должны дать ровно одну строку операции')
    for (const [actionIndex, { amount, from, to }] of actions.slice(0, index).entries()) {
      const createdByTurn = creations.filter(change => change.messageId === turns[actionIndex + 1]?.messageId)
      const created = createdByTurn[0]
      ok(createdByTurn.length === 1 && created && created.parentId === refs.actions, 'Ход должен создать одну строку в исходной таблице операций')
      const row = storedActions.find(row => row.id === created.after.id)
      ok(row?.day === today && amountInEuros(row.amount) === amount && linked(row.from, refs[from])
        && (to === null ? row.to === null : linked(row.to, refs[to])) && linked(row.actionProject, refs.lighthouse),
      `Проверьте знак, дату, стороны и проект операции ${actionIndex + 1}`)
    }

    const expected = schedule.map(({ ref, date, norm }, dueIndex) => {
      const [done, remaining] = progress[index]![dueIndex]!
      return { id: refs[ref], collectionId: refs.deadlines, date, label: 'Маяк', status: remaining === '0' ? 'completed' : 'open',
        norm, done, remaining, reserved: '0' }
    })
    const actual = all.items.map(deadlineState)
    const visible = home.upcoming.map(deadlineState)
    note(`Операций ${storedActions.length}. Выполнено / осталось по срокам ${actual.map(item => `${item.done}/${item.remaining} EUR`).join(', ')}.`)
    if (index > 0) {
      const { rows } = await runQuery({
        collectionId: refs.actions, movements: true, timeline: 'current',
        groupBy: [{ key: 'point', field: { fieldId: refs.from } }],
        aggregates: [{ key: 'total', op: 'sum', field: { fieldId: refs.amount } }],
      }, context)
      const totals = [refs.main, refs.reserve].map(id => amountInEuros(rows.find(row => linked(row.point, id))?.total))
      note(`Итоги счетов ${totals.join(' и ')} EUR.`)
      ok(rows.length === 2 && isDeepStrictEqual(totals, actions[index - 1]!.totals), 'Изменились итоги по сторонам переводов')
    }
    ok(isDeepStrictEqual(actual, expected) && isDeepStrictEqual(visible, expected.filter(item => item.status === 'open')),
      'В «Ближайшем» должны совпасть состав сроков, суммы исполнения и остатки без двойного учёта')
  },
}
