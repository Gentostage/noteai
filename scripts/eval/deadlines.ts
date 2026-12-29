import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db } from '../../server/db'
import { changeGroups } from '../../server/db/schema'
import { applyPlan, describeCatalog, readHome, runQuery } from '../../server/engine'
import { decimal, evalTimeZone, isScalarReference, ok, onlySectionChat, type DialogueScenario } from './dialogues'

const now = new Date('2032-03-04T10:00:00Z')
const context = (pool: Pool) => ({ pool, now, timeZone: evalTimeZone })
const setupId = 'deadline-fixture'

async function verifyDeadlines(pool: Pool, scenario: 'new' | 'existing', index: number, note: (summary: string) => void) {
  const [fixture] = await db(pool).select().from(changeGroups).where(eq(changeGroups.clientId, setupId))
  const ids = fixture!.refs
  const { collections } = await describeCatalog({ pool })
  const deadlines = collections.filter(item => item.event?.obligation?.objectFieldId && item.event.obligation.linkFieldId === ids.link)
  ok(deadlines.length === 1, 'Нужна одна очередь сроков по общей ссылке с действиями')
  const target = deadlines[0]!
  const old = scenario === 'existing'
  ok(!old || ids.plan === target.id, 'Нужно подключить исходную таблицу')
  const { dateFieldId, valueFieldId, obligation } = target.event!
  const norms = (await runQuery({ collectionId: target.id, select: [
    { key: 'date', field: { fieldId: dateFieldId } }, { key: 'norm', field: { fieldId: valueFieldId } },
    { key: 'object', field: { fieldId: obligation!.objectFieldId } },
  ], orderBy: [{ key: 'date', direction: 'asc' }] }, context(pool))).rows
  const initial = old ? ['26', '31'] : ['130.9', '68.1', '94.85']
  const dates = old ? ['2032-03-08', '2032-03-15'] : ['2032-03-10', '2032-03-17', '2032-03-24']
  ok(norms.length === initial.length && norms.every((row, i) => decimal(row.norm) === initial[i] && row.date === dates[i] &&
    isScalarReference(row.object) && row.object.id === ids.owner && (!old || row.version === 1)), 'Условия срока не должны меняться')
  const actions = (await runQuery({ collectionId: ids.actions, select: [
    { key: 'n', field: { fieldId: ids.amount } }, { key: 'object', field: { fieldId: ids.link } },
    { key: 'day', field: { fieldId: ids.date } },
  ], orderBy: [{ key: 'createdAt', direction: 'asc' }] }, context(pool))).rows
  const expected = old ? ['16', '9'].slice(0, index + 1) : ['30.7', '179.3'].slice(0, index)
  ok(actions.length === expected.length && actions.every((row, i) => decimal(row.n) === expected[i] &&
    isScalarReference(row.object) && row.object.id === ids.owner && row.day === (old && i === 0 ? '2032-03-01' : '2032-03-04')
    && row.version === 1), 'Каждое исполнение должно остаться одной строкой, прежние действия без правок')
  const visible = (await readHome(context(pool))).upcoming
  const rest = old ? [['26', '31'], ['17', '31']][index]! : [initial, ['100.2', '68.1', '94.85'], ['83.85']][index]!
  note('Записей действий ' + actions.length + ', остатки ' + visible.map(item => decimal(item.remaining)).join(', '))
  ok(visible.length === rest.length && visible.every((item, i) => {
    const value = item.remaining
    return item.id === norms[norms.length - rest.length + i]!.id && item.status === 'open' && decimal(value) === rest[i]
      && (old || (typeof value === 'object' && value?.currency === 'EUR'))
  }), 'Проверьте сроки и точные остатки в «Ближайшем»')
}

export const deadlineScenarios: DialogueScenario[] = [
  {
    dialogue: 'deadlines-new', name: 'Частичное исполнение и превышение сразу двух норм', now,
    phrases: [
      'Веди сроки взносов для стенда «Ирис». К 10 марта нужно 130,90 евро, к 17 марта ещё 68,10 и к 24 марта ещё 94,85. Показывай на Главной, сколько осталось внести к каждой дате.',
      'За Ирис внесли 30,70 евро.',
      'За Ирис сегодня внесли ещё 179,30 евро одним взносом.',
    ],
    stepNames: ['Настроить три срока', 'Внести часть', 'Закрыть два срока с переходом остатка'],
    readOnly: [], chatTarget: onlySectionChat, stopOnFailure: true,
    async setup(pool) {
      await applyPlan([
        { op: 'createSection', name: 'Ярмарка', ref: 'section' },
        { op: 'createCollection', sectionId: '$section', name: 'Стенды', ref: 'owners' },
        { op: 'addField', collectionId: '$owners', ref: 'name', name: 'Название', type: 'text' },
        { op: 'setTitleField', collectionId: '$owners', fieldId: '$name' },
        { op: 'createRecord', collectionId: '$owners', ref: 'owner', values: { $name: 'Ирис' } },
        { op: 'createCollection', sectionId: '$section', name: 'Взносы', ref: 'actions' },
        { op: 'addField', collectionId: '$actions', type: 'date', name: 'Дата', ref: 'date' },
        { op: 'addField', collectionId: '$actions', type: 'money', name: 'Внесено', ref: 'amount' },
        { op: 'addField', collectionId: '$actions', type: 'link', targetCollectionId: '$owners', name: 'Стенд', ref: 'link' },
        { op: 'setEvent', collectionId: '$actions', event: { dateFieldId: '$date', valueFieldId: '$amount', labelFieldId: '$link' } },
      ], { ...context(pool), clientId: setupId, source: 'Стенды и взносы' })
    },
    verify: (pool, index, _, note) => verifyDeadlines(pool, 'new', index, note),
  },
  {
    dialogue: 'deadlines-existing', name: 'Подключить готовые сроки чтения', now,
    phrases: [
      'Показывай эти сроки чтения на Главной и уменьшай остаток по мере того, как читаю.',
      'Сегодня прочитал ещё 9 страниц «Облаков».',
    ],
    stepNames: ['Подключить без пересчёта прошлого', 'Учесть только новый результат'],
    readOnly: [], chatTarget: onlySectionChat, stopOnFailure: true,
    async setup(pool) {
      await applyPlan([
        { op: 'createSection', name: 'Чтение', ref: 'section' },
        { op: 'createCollection', sectionId: '$section', name: 'Книги', ref: 'owners' },
        { op: 'addField', collectionId: '$owners', ref: 'name', name: 'Название', type: 'text' },
        { op: 'setTitleField', collectionId: '$owners', fieldId: '$name' },
        { op: 'createRecord', collectionId: '$owners', ref: 'owner', values: { $name: 'Облака' } },
        { op: 'createCollection', sectionId: '$section', name: 'Прочитано', ref: 'actions' },
        { op: 'addField', collectionId: '$actions', type: 'date', name: 'Дата', ref: 'date' },
        { op: 'addField', collectionId: '$actions', type: 'integer', unit: 'стр.', name: 'Страницы', ref: 'amount' },
        { op: 'addField', collectionId: '$actions', type: 'link', targetCollectionId: '$owners', name: 'Книга', ref: 'link' },
        { op: 'setEvent', collectionId: '$actions', event: { dateFieldId: '$date', valueFieldId: '$amount', labelFieldId: '$link' } },
        { op: 'createRecord', collectionId: '$actions', values: { $date: '2032-03-01', $amount: 16, $link: '$owner' } },
        { op: 'createCollection', sectionId: '$section', name: 'Сроки чтения', ref: 'plan' },
        { op: 'addField', collectionId: '$plan', type: 'date', name: 'К дате', ref: 'due' },
        { op: 'addField', collectionId: '$plan', type: 'integer', unit: 'стр.', name: 'Сколько страниц', ref: 'norm' },
        { op: 'addField', collectionId: '$plan', type: 'link', targetCollectionId: '$owners', name: 'Книга', ref: 'book' },
        { op: 'createRecord', collectionId: '$plan', values: { $due: '2032-03-08', $norm: 26, $book: '$owner' } },
        { op: 'createRecord', collectionId: '$plan', values: { $due: '2032-03-15', $norm: 31, $book: '$owner' } },
      ], { ...context(pool), clientId: setupId, source: 'Сроки чтения' })
    },
    verify: (pool, index, _, note) => verifyDeadlines(pool, 'existing', index, note),
  },
]
