import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan, changeWidgets, listWidgets, listWidgetTemplates, readOverview, undoGroup } from '../server/engine'
import type { ChatScope } from '../shared/chat'
import { querySchema } from '../shared/query'
import type { WidgetBinding, WidgetBlock, WidgetMeta } from '../shared/widgets'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = (scope?: ChatScope) => ({ pool, clientId: randomUUID(), source: 'Тест виджетов', scope })
const money = (amount: string, currency: string) => ({ amount, currency })
const target = ({ sectionId, id, version }: WidgetMeta) => ({ sectionId, widgetId: id, expectedVersion: version })
const denied = { code: 'SCOPE_VIOLATION' }

async function newChat(sectionId: string | null): Promise<ChatScope> {
  const [chat] = await db(pool).insert(chats).values({ sectionId, title: 'Тестовый чат виджетов' }).returning()
  return { chatId: chat!.id, sectionId }
}

async function accountFixture(suffix: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: `Счета ${suffix}`, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Счета', ref: 'accounts' },
    { op: 'addField', collectionId: '$accounts', name: 'Название', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$accounts', fieldId: '$name' },
    { op: 'addField', collectionId: '$accounts', name: 'Остаток', type: 'money', ref: 'balance' },
    { op: 'createRecord', collectionId: '$accounts', ref: 'main', values: {
      $name: 'Основная карта', $balance: money('8400', 'RUB'),
    } },
    { op: 'createRecord', collectionId: '$accounts', ref: 'dollar', values: {
      $name: 'Долларовый счёт', $balance: money('250', 'USD'),
    } },
  ], context())
  return { sectionId: refs.section!, accounts: refs.accounts!, balance: refs.balance!, main: refs.main!, dollar: refs.dollar! }
}

type Accounts = Awaited<ReturnType<typeof accountFixture>>

function accountBindings(accounts: Accounts, recordId = accounts.main): Record<string, WidgetBinding> {
  const record = { kind: 'record', collectionId: accounts.accounts, recordId } as const
  return { name: record, value: { ...record, fieldId: accounts.balance } }
}

async function fixtureWithExpenses(suffix: string) {
  const accounts = await accountFixture(suffix)
  const { refs } = await applyPlan([
    { op: 'createCollection', sectionId: accounts.sectionId, name: 'Операции', ref: 'ledger' },
    { op: 'addField', collectionId: '$ledger', name: 'Счёт', type: 'link', targetCollectionId: accounts.accounts, ref: 'account' },
    { op: 'addField', collectionId: '$ledger', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$ledger', name: 'Проведено', type: 'boolean', ref: 'posted' },
    { op: 'createRecord', collectionId: '$ledger', values: {
      $account: accounts.main, $amount: money('-600', 'RUB'), $posted: true,
    } },
    { op: 'createRecord', collectionId: '$ledger', values: {
      $account: accounts.dollar, $amount: money('-19', 'USD'), $posted: true,
    } },
    { op: 'createRecord', collectionId: '$ledger', values: {
      $account: accounts.dollar, $amount: money('-300', 'USD'), $posted: false,
    } },
  ], context())
  function bindings(recordId = accounts.main): Record<string, WidgetBinding> {
    return {
      ...accountBindings(accounts, recordId),
      spending: {
        kind: 'query',
        key: 'total',
        query: querySchema.parse({
          collectionId: refs.ledger,
          filters: [
            { field: { fieldId: refs.account }, op: 'eq', value: recordId },
            { field: { fieldId: refs.posted }, op: 'eq', value: true },
          ],
          aggregates: [{ key: 'total', op: 'sum', field: { fieldId: refs.amount } }],
        }),
      },
    }
  }
  return { ...accounts, bindings }
}

async function widget(sectionId: string, id: string) {
  const item = (await listWidgets({ pool, sectionId })).find(widget => widget.id === id)
  expect(item).toBeDefined()
  return item!
}

async function view(sectionId: string, id: string) {
  const item = (await readOverview({ pool, sectionId, timeZone: 'Europe/Moscow' })).items.find(widget => widget.id === id)
  expect(item).toBeDefined()
  return item!
}

async function templateCard(accounts: Accounts, recordId = accounts.main, scope?: ChatScope) {
  const { sectionId } = accounts
  const { refs } = await changeWidgets([{
    op: 'create', sectionId, title: 'Остаток', template: 'card', bindings: accountBindings(accounts, recordId),
  }], context(scope))
  return widget(sectionId, refs.widget!)
}

async function bankCard(accounts: Awaited<ReturnType<typeof fixtureWithExpenses>>) {
  const root: WidgetBlock = { id: 'bank', kind: 'stack', align: 'between', children: [
    { id: 'title', kind: 'title', slot: 'name' },
    { id: 'balance', kind: 'value', slot: 'value', size: 'xl' },
    { id: 'spending', kind: 'pair', label: 'Траты за месяц', slot: 'spending' },
  ] }
  const { sectionId } = accounts
  const { refs } = await changeWidgets([{
    op: 'create', sectionId, title: 'Основная карта', root, style: { background: 'ink', pattern: 'waves' },
    bindings: accounts.bindings(),
  }], context())
  return widget(sectionId, refs.widget!)
}

it('сохраняет карточку из встроенного шаблона и подставляет данные записи в её слоты', async () => {
  const accounts = await accountFixture('шаблон')
  const card = await templateCard(accounts)
  expect(card).toMatchObject({
    sectionId: accounts.sectionId, version: 1, title: 'Остаток', pinned: false, bindings: accountBindings(accounts),
    style: { size: 'medium', background: 'blue', pattern: 'none', accent: 'blue' },
    root: { id: 'root', kind: 'stack', children: [
      { id: 'title', kind: 'title', slot: 'name' },
      { id: 'body', kind: 'stack', children: [{ id: 'value', kind: 'value', slot: 'value', size: 'lg' }] },
    ] },
  })
  expect(await view(accounts.sectionId, card.id)).toMatchObject({
    data: {
      name: { rows: [{ value: 'Основная карта' }] },
      value: { columns: [{ key: 'value', type: 'money' }], rows: [{ value: money('8400', 'RUB') }] },
    },
    sources: { value: { collectionId: accounts.accounts, recordIds: [accounts.main], filters: [] } },
    errors: {},
  })
})

it('изменяет и переставляет выбранные блоки, сохраняет остальные свойства и отклоняет старую версию', async () => {
  const accounts = await accountFixture('редактирование')
  const initial = await templateCard(accounts)
  const icon = { kind: 'icon', id: 'icon', name: 'card' } as const
  await changeWidgets([{
    op: 'edit', ...target(initial), style: { background: 'ink' }, patches: [
      { op: 'insert', parentId: 'root', beforeId: 'title', block: icon },
      { op: 'set', id: 'value', props: { size: 'xl' } },
      { op: 'move', id: 'title', parentId: 'root' },
    ],
  }], context())
  const edited = await widget(accounts.sectionId, initial.id)
  expect(edited).toEqual({
    ...initial,
    version: initial.version + 1,
    style: { ...initial.style, background: 'ink' },
    root: {
      ...initial.root,
      children: [
        icon,
        { id: 'body', kind: 'stack', gap: 'xs', children: [{ id: 'value', kind: 'value', slot: 'value', size: 'xl' }] },
        { id: 'title', kind: 'title', slot: 'name' },
      ],
    },
  })
  await expect(changeWidgets([{ op: 'edit', ...target(initial), title: 'Устаревшая правка' }], context()))
    .rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await widget(accounts.sectionId, initial.id)).toEqual(edited)
  expect((await view(accounts.sectionId, initial.id)).data.value?.rows).toEqual([{ value: money('8400', 'RUB') }])
})

it('при копировании заменяет запись и её фильтр в дополнительном запросе', async () => {
  const accounts = await fixtureWithExpenses('копия')
  const original = await bankCard(accounts)
  const { refs } = await changeWidgets([{
    op: 'copy', ...target(original), title: 'Долларовая карта', recordId: accounts.dollar,
  }], context())
  const copy = await view(accounts.sectionId, refs.widget!)
  expect(copy.id).not.toBe(original.id)
  expect(copy).toMatchObject({
    title: 'Долларовая карта', root: original.root, style: original.style, bindings: accounts.bindings(accounts.dollar),
    data: {
      name: { rows: [{ value: 'Долларовый счёт' }] },
      value: { rows: [{ value: money('250', 'USD') }] },
      spending: { rows: [{ total: money('-19', 'USD') }] },
    },
  })
  expect(await widget(accounts.sectionId, original.id)).toEqual(original)
  expect((await view(accounts.sectionId, original.id)).data.spending?.rows).toEqual([{ total: money('-600', 'RUB') }])
})

it('сохраняет пользовательский шаблон без источников и создаёт виджет с новыми привязками', async () => {
  const accounts = await fixtureWithExpenses('сохранённый шаблон')
  const original = await bankCard(accounts)
  const saved = await changeWidgets([{
    op: 'saveTemplate', ...target(original), name: 'Банковская карта',
  }], context())
  const template = (await listWidgetTemplates({ pool, sectionId: accounts.sectionId }))
    .find(template => template.id === saved.refs.template)
  expect(template).toMatchObject({
    sectionId: accounts.sectionId, name: 'Банковская карта', root: original.root, style: original.style,
  })
  expect(template).not.toHaveProperty('bindings')
  expect(JSON.stringify(template)).not.toContain(accounts.main)

  const { refs } = await changeWidgets([{
    op: 'create', sectionId: accounts.sectionId, title: 'Карта в долларах',
    template: saved.refs.template, bindings: accounts.bindings(accounts.dollar),
  }], context())
  expect(await view(accounts.sectionId, refs.widget!)).toMatchObject({
    title: 'Карта в долларах', root: original.root, style: original.style, bindings: accounts.bindings(accounts.dollar),
    data: {
      value: { rows: [{ value: money('250', 'USD') }] },
      spending: { rows: [{ total: money('-19', 'USD') }] },
    },
  })
  expect((await widget(accounts.sectionId, original.id)).bindings).toEqual(accounts.bindings())
})

it('закрепляет, открепляет, перемещает, меняет размер и восстанавливает виджет через отмену', async () => {
  const accounts = await accountFixture('действия')
  const { sectionId } = accounts
  const first = await templateCard(accounts)
  const second = await templateCard(accounts, accounts.dollar)
  const order = async () => (await listWidgets({ pool, sectionId })).filter(item => !item.automatic).map(item => item.id)
  const home = async () => (await readOverview({ pool })).items.find(item => item.id === second.id)
  const current = async () => target(await widget(sectionId, second.id))

  expect(await order()).toEqual([first.id, second.id])
  await changeWidgets([{ op: 'pin', ...await current(), pinned: true }], context())
  expect(await home()).toMatchObject({ sectionId, pinned: true, data: { value: { rows: [{ value: money('250', 'USD') }] } } })
  await changeWidgets([{ op: 'pin', ...await current(), pinned: false }], context())
  expect(await home()).toBeUndefined()

  await changeWidgets([{ op: 'move', ...await current(), beforeId: first.id }], context())
  expect(await order()).toEqual([second.id, first.id])
  const moveToEnd = await changeWidgets([{ op: 'move', ...await current(), beforeId: null }], context())
  expect(await order()).toEqual([first.id, second.id])
  await undoGroup(moveToEnd.groupId, context())
  expect(await order()).toEqual([second.id, first.id])

  await changeWidgets([{ op: 'resize', ...await current(), size: 'wide' }], context())
  const resized = await widget(sectionId, second.id)
  expect(resized).toMatchObject({ style: { ...second.style, size: 'wide' }, root: second.root, bindings: second.bindings })
  const removed = await changeWidgets([{ op: 'remove', ...target(resized) }], context())
  expect(await order()).toEqual([first.id])
  expect((await readOverview({ pool, sectionId })).items.some(item => item.id === second.id)).toBe(false)
  await undoGroup(removed.groupId, context())
  expect(await order()).toEqual([second.id, first.id])
  expect(await widget(sectionId, second.id)).toEqual({ ...resized, version: resized.version + 2 })
})

it('изолирует виджеты, записи, запросы и шаблоны по разделам', async () => {
  const local = await accountFixture('локальные')
  const other = await accountFixture('чужие')
  const [localChat, otherChat, mainChat] = await Promise.all([
    newChat(local.sectionId), newChat(other.sectionId), newChat(null),
  ])
  const localCard = await templateCard(local, local.main, localChat)
  const otherCard = await templateCard(other, other.main, otherChat)
  const { refs } = await changeWidgets([{
    op: 'saveTemplate', ...target(otherCard), name: 'Шаблон другого раздела',
  }], context(otherChat))
  expect(await listWidgets({ pool, sectionId: local.sectionId, scope: localChat }))
    .toContainEqual(localCard)
  await expect(listWidgets({ pool, sectionId: other.sectionId, scope: localChat })).rejects.toMatchObject(denied)
  await expect(readOverview({ pool, sectionId: other.sectionId, scope: localChat })).rejects.toMatchObject(denied)
  await expect(readOverview({ pool, scope: localChat })).rejects.toMatchObject(denied)
  await expect(listWidgetTemplates({ pool, sectionId: other.sectionId, scope: localChat })).rejects.toMatchObject(denied)
  expect(await listWidgets({ pool, sectionId: other.sectionId, scope: mainChat })).toContainEqual(otherCard)
  expect(await listWidgetTemplates({ pool, sectionId: other.sectionId, scope: mainChat }))
    .toContainEqual(expect.objectContaining({ id: refs.template }))

  await expect(changeWidgets([
    { op: 'edit', ...target(localCard), title: 'Правка до ошибки' },
    { op: 'edit', ...target(otherCard), title: 'Чужая карточка' },
  ], context(localChat))).rejects.toMatchObject(denied)
  await expect(changeWidgets([{
    op: 'edit', ...target(otherCard), sectionId: local.sectionId, title: 'Чужой виджет под локальным адресом',
  }], context(localChat))).rejects.toMatchObject({ code: expect.stringMatching(/^(NOT_FOUND|SCOPE_VIOLATION)$/) })
  expect(await widget(local.sectionId, localCard.id)).toEqual(localCard)
  expect(await widget(other.sectionId, otherCard.id)).toEqual(otherCard)

  const create = { op: 'create', sectionId: local.sectionId, title: 'Недоступный источник', template: 'card' }
  await expect(changeWidgets([{ ...create, bindings: accountBindings(other) }], context(localChat)))
    .rejects.toMatchObject(denied)
  const otherQuery = querySchema.parse({
    collectionId: other.accounts,
    recordIds: [other.main],
    select: [{ key: 'value', field: { fieldId: other.balance } }],
  })
  await expect(changeWidgets([{
    ...create, bindings: { value: { kind: 'query', query: otherQuery } },
  }], context(mainChat))).rejects.toMatchObject(denied)
  await expect(changeWidgets([{
    ...create, template: refs.template, bindings: accountBindings(local),
  }], context(localChat))).rejects.toMatchObject({ code: expect.stringMatching(/^(NOT_FOUND|SCOPE_VIOLATION)$/) })
  expect((await listWidgets({ pool, sectionId: local.sectionId })).filter(item => !item.automatic)).toEqual([localCard])
})

it('защищает поле и коллекцию привязанной записи от архива и восстанавливает значения после отмены удаления', async () => {
  const accounts = await accountFixture('зависимости')
  const { sectionId } = accounts
  const card = await templateCard(accounts)
  await expect(applyPlan([{ op: 'archiveField', fieldId: accounts.balance }], context()))
    .rejects.toMatchObject({ code: 'DEPENDENCY' })
  await expect(applyPlan([{ op: 'archiveCollection', collectionId: accounts.accounts }], context()))
    .rejects.toMatchObject({ code: 'DEPENDENCY' })
  expect((await view(sectionId, card.id)).data.value?.rows).toEqual([{ value: money('8400', 'RUB') }])

  const deletion = await applyPlan([{
    op: 'deleteRecord', collectionId: accounts.accounts, recordId: accounts.main,
  }], context())
  const withoutRecord = await view(sectionId, card.id)
  expect(withoutRecord).toMatchObject({
    version: card.version, bindings: card.bindings, data: { name: { rows: [] }, value: { rows: [] } },
  })
  expect(withoutRecord.errors).toEqual({})
  await undoGroup(deletion.groupId, context())
  expect(await view(sectionId, card.id)).toMatchObject({
    version: card.version,
    data: { name: { rows: [{ value: 'Основная карта' }] }, value: { rows: [{ value: money('8400', 'RUB') }] } },
  })
})
