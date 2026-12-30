import { isDeepStrictEqual } from 'node:util'
import { and, asc, eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { Command } from '../../shared/commands'
import { widgetBlocks, widgetSlots, type WidgetBlock, type WidgetView } from '../../shared/widgets'
import { db } from '../../server/db'
import { changeGroups, journal } from '../../server/db/schema'
import { applyPlan, describeCatalog, listWidgets, readOverview } from '../../server/engine'
import {
  createdSectionChat, dayAt, dayValue, decimal, evalTimeZone, isScalarReference, ok, onlySectionChat, snapshot,
  type DialogueScenario, type DialogueTurn,
} from './dialogues'
import { amount, linked, rowsAt, rub } from './events'
import { bankCardPhrases, subscriptionCardPhrases, widgetFormulaPhrases } from './phrases'

async function seedFinance(pool: Pool) {
  const monthStart = `${dayAt(new Date()).slice(0, 7)}-01`
  const previousDay = dayAt(new Date(`${monthStart}T12:00:00Z`), -1)
  const previousMonthStart = `${previousDay.slice(0, 7)}-01`
  const movements = [
    ['$main', '$opening', previousMonthStart, '80000', 'RUB'],
    ['$main', '$expense', previousDay, '-700', 'RUB'],
    ['$main', '$expense', monthStart, '-1200', 'RUB'],
    ['$main', '$expense', monthStart, '-300', 'RUB'],
    ['$main', '$income', monthStart, '5000', 'RUB'],
    ['$main', '$transfer', monthStart, '-2000', 'RUB'],
    ['$dollar', '$opening', previousMonthStart, '300', 'USD'],
    ['$dollar', '$expense', previousDay, '-12', 'USD'],
    ['$dollar', '$expense', monthStart, '-18', 'USD'],
    ['$dollar', '$income', monthStart, '50', 'USD'],
  ] as const
  await applyPlan([
    { op: 'createSection', name: 'Деньги', ref: 'finance' },
    { op: 'createCollection', sectionId: '$finance', name: 'Счета', ref: 'accounts' },
    { op: 'createCollection', sectionId: '$finance', name: 'Операции', ref: 'ledger' },
    { op: 'createCollection', sectionId: '$finance', name: 'Категории', ref: 'categories' },
    { op: 'addField', collectionId: '$accounts', name: 'Название', type: 'text', ref: 'accountName' },
    { op: 'setTitleField', collectionId: '$accounts', fieldId: '$accountName' },
    { op: 'addField', collectionId: '$categories', name: 'Название', type: 'text', ref: 'categoryName' },
    { op: 'setTitleField', collectionId: '$categories', fieldId: '$categoryName' },
    { op: 'addField', collectionId: '$ledger', name: 'Счёт', type: 'link', targetCollectionId: '$accounts', ref: 'account' },
    { op: 'addField', collectionId: '$ledger', name: 'Категория', type: 'link', targetCollectionId: '$categories', ref: 'category' },
    { op: 'addField', collectionId: '$ledger', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$ledger', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'createRecord', collectionId: '$accounts', ref: 'main', values: { $accountName: 'Основная карта' } },
    { op: 'createRecord', collectionId: '$accounts', ref: 'dollar', values: { $accountName: 'Долларовый счёт' } },
    { op: 'createRecord', collectionId: '$categories', ref: 'opening', values: { $categoryName: 'Начальный остаток' } },
    { op: 'createRecord', collectionId: '$categories', ref: 'expense', values: { $categoryName: 'Расход' } },
    { op: 'createRecord', collectionId: '$categories', ref: 'income', values: { $categoryName: 'Пополнение' } },
    { op: 'createRecord', collectionId: '$categories', ref: 'transfer', values: { $categoryName: 'Перевод' } },
    { op: 'addComputedField', collectionId: '$accounts', name: 'Остаток', computed: {
      sourceCollectionId: '$ledger', linkFieldId: '$account', aggregate: 'sum', fieldId: '$amount', filters: [],
      sinceLast: { dateFieldId: '$date', partitionFieldId: '$account', markerFieldId: '$category', markerValue: '$opening' },
    } },
    { op: 'addComputedField', collectionId: '$accounts', name: 'Траты за месяц', computed: {
      sourceCollectionId: '$ledger', linkFieldId: '$account', aggregate: 'sum', fieldId: '$amount',
      filters: [
        { field: { fieldId: '$date' }, op: 'inDateRange', value: { kind: 'thisMonth' } },
        { field: { fieldId: '$category' }, op: 'eq', value: '$expense' },
      ],
    } },
    ...movements.map(([account, category, day, amount, currency]): Command => ({
      op: 'createRecord', collectionId: '$ledger', values: {
        $account: account, $category: category, $date: day, $amount: { amount, currency },
      },
    })),
  ], { pool, clientId: 'eval-widget-finance-fixture', source: 'Вымышленные счета и операции', timeZone: evalTimeZone })
}

function below(root: WidgetBlock, upper: string, lower: string): boolean {
  if (!('children' in root)) return false
  const contains = (part: WidgetBlock, id: string) => widgetBlocks(part).some(block => block.id === id)
  const first = root.children.findIndex(part => contains(part, upper))
  const second = root.children.findIndex(part => contains(part, lower))
  if (first < 0 || second < 0) return false
  return first === second ? below(root.children[first]!, upper, lower) : root.kind === 'stack' && first < second
}

type ValueBlock = Extract<WidgetBlock, { kind: 'value' }>
type AmountBlock = Extract<WidgetBlock, { kind: 'value' | 'pair' }>

function matchesValue(widget: WidgetView, slot: string, amounts: readonly string[], currency?: string) {
  const result = widget.data[slot]
  const binding = widget.bindings[slot]
  const key = binding?.kind === 'query' ? binding.key ?? result?.columns[0]?.key : 'value'
  if (!key || result?.rows.length !== 1 || widget.errors[slot]) return false
  const value = result.rows[0]?.[key]
  const column = result.columns.find(column => column.key === key)
  const number = decimal(value)
  if (number === undefined || !amounts.includes(number)) return false
  if (!currency) return column?.type === 'decimal' || column?.type === 'integer'
  return column?.type === 'money' && value !== null && typeof value === 'object'
    && 'currency' in value && value.currency === currency
}

function amountBlock(widget: WidgetView, amounts: readonly string[], currency: string) {
  return widgetBlocks(widget.root).find((block): block is AmountBlock =>
    (block.kind === 'value' || block.kind === 'pair') && matchesValue(widget, block.slot, amounts, currency))
}

const darkBackgrounds = ['ink', 'plum', 'forest', 'ocean']
const valueSizes = ['md', 'lg', 'xl']
const expenseLabel = /трат|расход/iu

function mainLabels(root: WidgetBlock) {
  return widgetBlocks(root).filter(block => (block.kind === 'caption' || block.kind === 'title')
    && !expenseLabel.test(block.text ?? ''))
}

function appearance(block: WidgetBlock): unknown {
  if ('children' in block) return [block.kind, block.gap ?? 'sm', block.align ?? 'top', block.children.map(appearance)]
  if (block.kind === 'value') return [block.kind, block.size ?? 'lg']
  if (block.kind === 'icon') return [block.kind, block.name]
  return block.kind
}

function checkBankCard(widget: WidgetView, currency: string, balance: string, expenses: string, bankStyle: boolean) {
  const main = amountBlock(widget, [balance], currency)
  ok(main?.kind === 'value', `На карточке нет блока с остатком ${balance} ${currency}`)
  ok(!widgetBlocks(widget.root).some(block => block.kind === 'progress' || block.kind === 'dots'),
    'Для банковского счёта сохранён индикатор с лимитом, которого нет в исходных данных')
  if (bankStyle) {
    ok(darkBackgrounds.includes(widget.style.background), 'У банковской карточки нет тёмного фона')
    const spending = amountBlock(widget, [expenses, `-${expenses}`], currency)
    ok(spending && below(widget.root, main.id, spending.id), `Под остатком нет расходов ${expenses} ${currency} за текущий месяц`)
    const labelled = spending.kind === 'pair' && expenseLabel.test(spending.label)
      || widgetBlocks(widget.root).some(block => (block.kind === 'title' || block.kind === 'caption')
        && expenseLabel.test(block.text ?? '') && below(widget.root, main.id, block.id))
    ok(labelled, 'В нижней части карточки не подписаны расходы')
  }
  return main
}

function widgetChanges(pool: Pool, turn: DialogueTurn) {
  return db(pool).select({ before: journal.before, after: journal.after }).from(journal)
    .innerJoin(changeGroups, eq(changeGroups.id, journal.groupId))
    .where(and(eq(changeGroups.messageId, turn.messageId), eq(journal.kind, 'widget')))
    .orderBy(asc(changeGroups.position), asc(journal.position))
}

async function sectionCards(pool: Pool, sectionId: string) {
  const [widgets, { items }] = await Promise.all([
    listWidgets({ pool, sectionId }),
    readOverview({ pool, sectionId, timeZone: evalTimeZone }),
  ])
  const ids = new Set(widgets.filter(widget => !widget.automatic).map(widget => widget.id))
  const cards = items.filter(widget => !widget.automatic && ids.has(widget.id))
  ok(cards.length === ids.size, 'Обзор раздела скрывает сохранённый виджет')
  return cards
}

const bankCardScenario: DialogueScenario = {
  dialogue: 'widget-bank-card',
  suite: 'widgets',
  name: 'Банковская карта остатка, редактирование, копия и закрепление',
  phrases: bankCardPhrases,
  stepNames: ['Карта остатка', 'Тёмная банковская карта и расходы за месяц', 'Размер числа и подпись',
    'Такая же карта долларового счёта', 'Закрепление с Главной'],
  readOnly: [],
  setup: seedFinance,
  chatTarget: (pool, index) => index === 4 ? Promise.resolve({ sectionId: null }) : onlySectionChat(pool),
  async verify(pool, index, turns, note) {
    const { sectionId } = await onlySectionChat(pool)
    ok(sectionId, 'Нет раздела «Деньги»')
    const cards = await sectionCards(pool, sectionId)
    ok(cards.length === (index < 3 ? 1 : 2), 'В разделе должно быть по одной сохранённой карте для каждого запрошенного счёта')
    const creations = await widgetChanges(pool, turns[0]!)
    const main = cards.find(card => creations.some(change => !change.before && change.after.id === card.id))
    ok(main, 'Первоначальная карточка отсутствует или заменена другим виджетом')
    const mainValue = checkBankCard(main, 'RUB', '80800', '1500', index > 0)
    const currentChanges = await widgetChanges(pool, turns[index]!)
    const currentMain = currentChanges.findLast(change => change.after.id === main.id)
    if (index <= 2 || index === 4) {
      ok(currentMain && currentMain.after.version === main.version && (index === 0 || currentMain.before),
        'В журнале этого сообщения нет сохранённой версии исходной карточки')
    }

    if (index >= 2) {
      const enlarged = index === 2 ? currentMain : (await widgetChanges(pool, turns[2]!))
        .find(change => change.after.id === main.id)
      const previous = enlarged?.before
      ok(previous && 'root' in previous, 'В журнале нет дерева карточки до изменения размера')
      const values = widgetBlocks(previous.root).filter((block): block is ValueBlock => block.kind === 'value')
      const oldValue = values.find(block => block.slot === mainValue.slot) ?? values[0]
      ok(oldValue && valueSizes.indexOf(mainValue.size ?? 'lg') > valueSizes.indexOf(oldValue.size ?? 'lg'),
        'Размер числа остатка не увеличен')
      const beforeLabels = mainLabels(previous.root)
      const afterLabels = mainLabels(main.root)
      ok(beforeLabels.some(block => block.kind === 'caption')
        ? beforeLabels.filter(block => block.kind === 'caption').length > afterLabels.filter(block => block.kind === 'caption').length
        : beforeLabels.length > afterLabels.length, 'Подпись исходной карточки осталась в дереве')
    }

    if (index >= 3) {
      const dollar = cards.find(card => card.id !== main.id)
      ok(dollar, 'Нет отдельной карточки долларового счёта')
      if (index === 3) {
        ok(currentChanges.some(change => !change.before && change.after.id === dollar.id),
          'Карта долларового счёта не создана этим сообщением')
        ok(!currentMain, 'При создании долларовой карточки изменилась рублёвая')
      }
      checkBankCard(dollar, 'USD', '320', '18', true)
      ok(isDeepStrictEqual(dollar.style, main.style) && isDeepStrictEqual(appearance(dollar.root), appearance(main.root)),
        'Валютные карты имеют разное оформление или расположение блоков')
      ok(!dollar.pinned, 'На Главной закреплена и долларовая карточка')
      note('Карта долларового счёта повторяет оформление и показывает 320 USD и расходы 18 USD за месяц.')
    }

    const home = await readOverview({ pool, timeZone: evalTimeZone })
    if (index === 4) {
      const pinned = home.items.find(card => card.id === main.id && !card.automatic)
      ok(main.pinned && pinned?.pinned && pinned.sectionId === sectionId && home.items.length === 1,
        'В обзоре Главной должна появиться исходная рублёвая карточка из раздела «Деньги»')
      checkBankCard(pinned, 'RUB', '80800', '1500', true)
    } else {
      ok(!main.pinned && !home.items.some(card => card.id === main.id), 'Карточка появилась на Главной до просьбы закрепить её')
    }
    note(index === 0 ? 'Сохранённая карта показывает остаток 80 800 RUB.'
      : 'Сохранённая карта показывает остаток 80 800 RUB и расходы 1 500 RUB за текущий месяц.')
  },
}

const subscriptionCardScenario: DialogueScenario = {
  dialogue: 'widget-subscription-card',
  suite: 'widgets',
  name: 'Карточка остатка занятий в новом разделе абонементов',
  phrases: subscriptionCardPhrases,
  stepNames: ['Раздел абонементов с Главной', 'Абонемент, посещения и карточка остатка'],
  readOnly: [],
  chatTarget: createdSectionChat,
  async verify(pool, index, turns, note) {
    const { catalog, datasets } = await snapshot(pool)
    const section = catalog.sections.find(section => section.name === 'Абонементы')
    const passes = datasets.find(item => item.collection.sectionId === section?.id && item.collection.name === 'Абонементы')
    const visits = datasets.find(item => item.collection.sectionId === section?.id && item.collection.name === 'Посещения')
    const title = passes?.fields.find(field => field.type === 'text' && field.name === 'Название')
    const limit = passes?.fields.find(field => field.type === 'integer' && field.name === 'Лимит занятий' && !field.computed)
    const link = visits?.fields.find(field => field.type === 'link' && field.targetCollectionId === passes?.collection.id)
    const day = visits?.fields.find(field => field.type === 'date' || field.type === 'datetime')
    ok(section && passes && visits && title && limit && link && day, 'Нет раздела с абонементами, лимитом и связанными посещениями с датой')
    if (index === 0) {
      ok(!passes.rows.length && !visits.rows.length, 'Главная должна создать структуру раздела без абонементов и посещений')
      return
    }

    const [pass] = passes.rows
    ok(passes.rows.length === 1 && pass?.[title.key] === 'Бассейн' && decimal(pass[limit.key]) === '10',
      'В БД должен быть один абонемент «Бассейн» с лимитом 10 занятий')
    ok(isDeepStrictEqual(visits.rows.map((row) => {
      const owner = row[link.key]
      return isScalarReference(owner) && owner.id === pass.id ? dayValue(row[day.key]) : undefined
    }).sort(), ['2026-11-01', '2026-11-03', '2026-11-05']), 'Три посещения должны иметь нужные даты и ссылку на абонемент')

    const changes = await widgetChanges(pool, turns[index]!)
    const card = (await sectionCards(pool, section.id)).find(widget => changes.some(change => change.after.id === widget.id)
      && widgetBlocks(widget.root).some(block => block.kind === 'value' && matchesValue(widget, block.slot, ['7'])))
    ok(card, 'В сохранённой карточке нет вычисленного остатка 7 занятий')
    for (const block of widgetBlocks(card.root)) {
      if (block.kind === 'progress' || block.kind === 'dots') {
        ok(matchesValue(card, block.limit, ['10']), 'Шкала карточки должна читать заданный лимит 10 занятий')
      }
    }
    note('В БД абонемент на 10 занятий и три связанных посещения. Карточка показывает остаток 7 занятий.')
  },
}

const formulaFixture = 'eval-widget-formula-fixture'
const widgetFormulaScenario: DialogueScenario = {
  dialogue: 'widget-formula',
  suite: 'widgets',
  name: 'Расчёт на карточке по двум несвязанным таблицам',
  phrases: widgetFormulaPhrases,
  stepNames: ['Полное погашение', 'Пересчёт после расхода', 'Второй вариант на той же карточке'],
  readOnly: [],
  stopOnFailure: true,
  chatTarget: onlySectionChat,
  async setup(pool) {
    await applyPlan([
      { op: 'createSection', name: 'Деньги', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Счета', ref: 'accounts' },
      { op: 'addField', collectionId: '$accounts', name: 'Название', type: 'text', ref: 'accountName' },
      { op: 'setTitleField', collectionId: '$accounts', fieldId: '$accountName' },
      { op: 'addField', collectionId: '$accounts', name: 'Остаток', type: 'money', ref: 'balance' },
      { op: 'createRecord', collectionId: '$accounts', ref: 'main', values: { $accountName: 'Основная карта', $balance: rub('80000') } },
      { op: 'createRecord', collectionId: '$accounts', ref: 'savings', values: { $accountName: 'Накопительный', $balance: rub('40000') } },
      { op: 'createCollection', sectionId: '$section', name: 'Операции', ref: 'ledger' },
      { op: 'addField', collectionId: '$ledger', name: 'Дата', type: 'date', ref: 'date' },
      { op: 'addField', collectionId: '$ledger', name: 'Счёт', type: 'link', targetCollectionId: '$accounts', ref: 'account' },
      { op: 'addField', collectionId: '$ledger', name: 'Сумма', type: 'money', ref: 'amount' },
      { op: 'addField', collectionId: '$ledger', name: 'Описание', type: 'text', ref: 'description' },
      // Начальные остатки принадлежат счетам. В операциях будет только расход второго хода.
      { op: 'trackValue', fieldId: '$balance', sourceCollectionId: '$ledger', dateFieldId: '$date',
        linkFieldId: '$account', valueFieldId: '$amount', operation: 'add' },
      { op: 'createCollection', sectionId: '$section', name: 'Кредиты', ref: 'loans' },
      { op: 'addField', collectionId: '$loans', name: 'Название', type: 'text', ref: 'loanName' },
      { op: 'setTitleField', collectionId: '$loans', fieldId: '$loanName' },
      { op: 'addField', collectionId: '$loans', name: 'Лимит', type: 'money', ref: 'limit' },
      { op: 'addField', collectionId: '$loans', name: 'Доступно', type: 'money', ref: 'available' },
      { op: 'setFormula', collectionId: '$loans', name: 'Остаток долга', ref: 'debt', formula: {
        op: 'subtract', left: { op: 'field', fieldId: '$limit' }, right: { op: 'field', fieldId: '$available' },
      } },
      { op: 'createRecord', collectionId: '$loans', ref: 'card', values: {
        $loanName: 'Кредитная карта', $limit: rub('60000'), $available: rub('34000'),
      } },
    ], { pool, clientId: formulaFixture, source: 'Расчёт без изменения таблиц', timeZone: evalTimeZone })
  },
  async verify(pool, index, turns, note) {
    const [fixture] = await db(pool).select().from(changeGroups).where(eq(changeGroups.clientId, formulaFixture))
    ok(fixture, 'Нет исходных данных расчёта')
    const { refs } = fixture
    const sectionId = refs.section!
    const initial = await db(pool).select({ kind: journal.kind, after: journal.after }).from(journal)
      .where(eq(journal.groupId, fixture.id))
    const catalog = await describeCatalog({ pool, sectionId })
    for (const [kind, items] of [['collection', catalog.collections], ['field', catalog.fields]] as const) {
      const before = new Map(initial.filter(entry => entry.kind === kind)
        .map(({ after }) => [after.id, 'name' in after ? after.name : undefined]))
      ok(isDeepStrictEqual(new Map(items.map(item => [item.id, item.name])), before),
        kind === 'collection' ? 'Изменился список таблиц раздела' : 'Изменился список столбцов раздела')
    }

    const now = turns[index]!.sentAt
    const operations = await rowsAt(pool, refs, 'ledger', ['account', 'amount'], now)
    if (index === 0) ok(!operations.length, 'Предполагаемое погашение записано как операция')
    else {
      const [expense] = operations
      ok(operations.length === 1 && expense && linked(expense.account, refs.main) && amount(expense.amount) === '-1500',
        'В операциях должен быть один расход 1 500 RUB с основной карты')
    }
    const accounts = await rowsAt(pool, refs, 'accounts', ['balance'], now)
    const loans = await rowsAt(pool, refs, 'loans', ['debt'], now)
    ok(amount(accounts.find(row => row.id === refs.main)?.balance) === (index === 0 ? '80000' : '78500')
      && amount(accounts.find(row => row.id === refs.savings)?.balance) === '40000'
      && amount(loans.find(row => row.id === refs.card)?.debt) === '26000', 'Неверные остатки счетов или долга')

    const cards = await sectionCards(pool, sectionId)
    const [card] = cards
    ok(card && cards.length === 1, 'Нужна одна сохранённая карточка')
    const original = (await widgetChanges(pool, turns[0]!)).findLast(change => change.after.id === card.id)
    ok(original, 'Нет исходной карточки из первого хода')
    if (index === 1) ok(card.version === original.after.version, 'После расхода изменилась версия карточки')
    const slots = [...widgetSlots(card.root)].filter(slot => {
      const binding = card.bindings[slot]
      return binding?.kind === 'formula' && Object.keys(binding.inputs).length > 0
    })
    const expected = index === 0 ? ['54000'] : index === 1 ? ['52500'] : ['52500', '65500']
    for (const [i, value] of expected.entries()) {
      const slot = slots[i]
      ok(slot && matchesValue(card, slot, [value], 'RUB'), `В расчёте №${i + 1} ожидалось ${value} RUB`)
    }
    note(`Исходная карточка, версия ${card.version}. Расчёты в RUB — ${expected.join(' и ')}. Таблицы и столбцы прежние.`)
  },
}

export const widgetScenarios: readonly DialogueScenario[] = [bankCardScenario, subscriptionCardScenario, widgetFormulaScenario]
