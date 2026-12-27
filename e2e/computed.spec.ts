import { randomUUID } from 'node:crypto'
import { applyPlan, describeCatalog, runQuery } from '../server/engine'
import { computedPhrase, computedReply, operationTitle, passBalancePhrase, passBalanceReply, passTitle } from './computed-scenario'
import { expect, test } from './server'

test('вычисляемые поля видны в записях и обновляются после чата и ручной правки', async ({ app, page, isMobile }, testInfo) => {
  await applyPlan([
    { op: 'createSection', name: 'Личный бюджет', ref: 'budget' },
    { op: 'createCollection', sectionId: '$budget', name: 'Счета', ref: 'accounts' },
    { op: 'createCollection', sectionId: '$budget', name: 'Операции', ref: 'operations' },
    { op: 'addField', collectionId: '$accounts', name: 'Название', type: 'text', ref: 'accountTitle' },
    { op: 'setTitleField', collectionId: '$accounts', fieldId: '$accountTitle' },
    { op: 'addField', collectionId: '$accounts', name: 'Группа', type: 'text', ref: 'group' },
    { op: 'addField', collectionId: '$accounts', name: 'Код', type: 'text', ref: 'code' },
    { op: 'addField', collectionId: '$accounts', name: 'Цвет', type: 'text', ref: 'color' },
    { op: 'addField', collectionId: '$accounts', name: 'Заметка', type: 'text', ref: 'note' },
    { op: 'addField', collectionId: '$operations', name: 'Название', type: 'text', ref: 'operationTitle' },
    { op: 'setTitleField', collectionId: '$operations', fieldId: '$operationTitle' },
    { op: 'addField', collectionId: '$operations', name: 'Счёт', type: 'link', targetCollectionId: '$accounts', ref: 'account' },
    { op: 'addField', collectionId: '$operations', name: 'Сумма', type: 'money', ref: 'amount' },
    {
      op: 'addComputedField', collectionId: '$accounts', name: 'Итого',
      computed: { sourceCollectionId: '$operations', linkFieldId: '$account', aggregate: 'sum', fieldId: '$amount' },
    },
    {
      op: 'addComputedField', collectionId: '$accounts', name: 'Операций',
      computed: { sourceCollectionId: '$operations', linkFieldId: '$account', aggregate: 'count' },
    },
    { op: 'createRecord', collectionId: '$accounts', ref: 'withoutOperations', values: { $accountTitle: 'Без операций' } },
    {
      op: 'createRecord', collectionId: '$accounts', ref: 'reserve',
      values: { $accountTitle: 'Резерв', $group: 'Накопления', $code: 'R', $color: 'Синий', $note: 'На будущее' },
    },
    {
      op: 'createRecord', collectionId: '$operations',
      values: { $operationTitle: 'Начальный остаток в рублях', $account: '$reserve', $amount: { amount: '9007199254740993.19', currency: 'RUB' } },
    },
    {
      op: 'createRecord', collectionId: '$operations',
      values: { $operationTitle: 'Начальный остаток в долларах', $account: '$reserve', $amount: { amount: '25.125', currency: 'USD' } },
    },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест вычисляемых полей' })

  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const section = page.getByTestId('section-data')
  const records = section.getByTestId('records')
  const form = page.getByRole('dialog')
  const rows = isMobile
    ? records.getByTestId('record')
    : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  const row = (title: string) => rows.filter({ has: page.getByText(title, { exact: true }) })
  const reserve = row('Резерв')
  const empty = row('Без операций')

  async function expectReserve(rubles: string, count: string) {
    await expect(reserve).toBeVisible()
    await expect(reserve).toContainText(rubles + ' ₽')
    await expect(reserve).toContainText('25,125 $')
    await expect(reserve.getByText(count, { exact: true })).toBeVisible()
  }

  async function expectEditableForm(editing = false) {
    await expect(form.getByLabel('Название', { exact: true })).toBeVisible()
    for (const computed of ['Итого', 'Операций']) {
      await expect(form.getByRole('button', { name: new RegExp(`^${computed}: `) })).toHaveCount(editing ? 1 : 0)
      await expect(form.getByLabel(computed, { exact: true })).toHaveCount(0)
    }
    await form.getByRole('button', { name: 'Закрыть', exact: true }).click()
    await expect(form).toBeHidden()
  }

  await page.goto(app.origin)
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  await button('Войти').click()
  await button('Личный бюджет').click()
  await page.getByRole('tab', { name: 'Счета', exact: true }).click()
  await expectReserve('9 007 199 254 740 993,19', '2')
  await expect(empty.getByText('—', { exact: true })).toBeVisible()
  await expect(empty.getByText('0', { exact: true })).toBeVisible()

  if (isMobile) {
    await button('Настройки').tap()
    await page.getByRole('menuitem', { name: 'Сортировка', exact: true }).tap()
    await expect(page.getByRole('menuitem', { name: 'Группа ↑', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: /^(Итого|Операций) [↑↓]$/ })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
  } else {
    await expect(records.getByRole('columnheader')).toHaveCount(5)
    for (const name of ['Итого', 'Операций']) {
      const header = records.getByRole('columnheader', { name, exact: true })
      await expect(header).toBeVisible()
      await expect(header.getByRole('button')).toHaveCount(0)
      expect(await header.getAttribute('aria-sort')).toBeNull()
    }
  }

  await section.getByRole('button', { name: 'Добавить запись', exact: true }).click()
  await expectEditableForm()
  await reserve.click()
  await expectEditableForm(true)

  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill(computedPhrase)
  await button('Отправить').click()
  await expect(page.getByTestId('assistant-message').last()).toContainText(computedReply)
  if (isMobile) await button('К данным раздела').click()
  await expectReserve('9 007 199 254 741 093,19', '3')

  await page.getByRole('tab', { name: 'Операции', exact: true }).click()
  await row(operationTitle).click()
  const amount = form.getByLabel('Сумма', { exact: true })
  await expect(amount).toHaveValue('100')
  await amount.fill('120,5')
  await form.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(form).toBeHidden()
  await page.getByRole('tab', { name: 'Счета', exact: true }).click()
  await expectReserve('9 007 199 254 741 113,69', '3')

  await page.evaluate(async () => { await document.fonts.ready })
  await page.screenshot({ path: `.data/screenshots/${testInfo.project.name}/computed.png`, animations: 'disabled', caret: 'hide' })
})

test('остаток занятий в абонементе обновляется после тренировки и изменения лимита', async ({ app, page, isMobile }) => {
  const { pool } = app
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Спорт', ref: 'sport' },
    { op: 'createCollection', sectionId: '$sport', name: 'Абонементы', ref: 'passes' },
    { op: 'createCollection', sectionId: '$sport', name: 'Тренировки', ref: 'workouts' },
    { op: 'addField', collectionId: '$passes', name: 'Название', type: 'text', ref: 'passTitle' },
    { op: 'setTitleField', collectionId: '$passes', fieldId: '$passTitle' },
    { op: 'addField', collectionId: '$workouts', name: 'Название', type: 'text', ref: 'workoutTitle' },
    { op: 'setTitleField', collectionId: '$workouts', fieldId: '$workoutTitle' },
    { op: 'addField', collectionId: '$workouts', name: 'Абонемент', type: 'link', targetCollectionId: '$passes', ref: 'passLink' },
    { op: 'createRecord', collectionId: '$passes', ref: 'pass', values: { $passTitle: passTitle } },
    { op: 'createRecord', collectionId: '$workouts', values: { $workoutTitle: 'Первая тренировка', $passLink: '$pass' } },
  ], { pool, clientId: randomUUID(), source: 'Тест остатка занятий' })

  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const tab = (name: string) => page.getByRole('tab', { name, exact: true })
  const section = page.getByTestId('section-data')
  const records = section.getByTestId('records')
  const rows = isMobile
    ? records.getByTestId('record')
    : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  const pass = rows.filter({ has: page.getByText(passTitle, { exact: true }) })
  const form = page.getByRole('dialog')

  await page.goto(app.origin)
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  await button('Войти').click()
  await button('Спорт').click()
  if (isMobile) await button('Открыть чат').click()
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill(passBalancePhrase)
  await button('Отправить').click()
  await expect(page.getByTestId('assistant-message').last()).toContainText(passBalanceReply)
  if (isMobile) await button('К данным раздела').click()
  await tab('Абонементы').click()

  const catalog = await describeCatalog({ pool })
  const fields = catalog.fields.filter(field => field.collectionId === refs.passes)
  const limit = fields.find(field => field.name === 'Лимит занятий')
  const visited = fields.find(field => field.name === 'Посещено')
  const remaining = fields.find(field => field.name === 'Осталось')
  if (!limit || !visited || !remaining) throw new Error('В таблице абонементов отсутствуют поля лимита или расчёта')
  expect(limit).toMatchObject({ type: 'integer', unit: 'занятий', computed: null })
  expect(visited).toMatchObject({
    type: 'decimal', unit: null,
    computed: { sourceCollectionId: refs.workouts, linkFieldId: refs.passLink, aggregate: 'count' },
  })
  expect(remaining).toMatchObject({
    type: 'decimal', unit: 'занятий',
    computed: { op: 'subtract', left: { op: 'field', fieldId: limit.id }, right: { op: 'field', fieldId: visited.id } },
  })

  const query = {
    collectionId: refs.passes,
    select: [
      { key: 'limit', field: { fieldId: limit.id } },
      { key: 'visited', field: { fieldId: visited.id } },
      { key: 'remaining', field: { fieldId: remaining.id } },
    ],
  }
  async function expectBalance(capacity: number, count: string, balance: string) {
    const { rows } = await runQuery(query, { pool })
    expect(rows).toMatchObject([{ id: refs.pass, limit: capacity, visited: count, remaining: balance }])
    await expect(pass.getByText(count, { exact: true })).toBeVisible()
    await expect(pass.getByText(`${balance} занятий`, { exact: true })).toBeVisible()
  }

  await expectBalance(8, '1', '7')
  for (const name of ['Посещено', 'Осталось']) {
    const label = isMobile ? pass.getByText(name, { exact: true }) : records.getByRole('columnheader', { name, exact: true })
    await expect(label).toBeVisible()
  }

  await tab('Тренировки').click()
  await section.getByRole('button', { name: 'Добавить запись', exact: true }).click()
  await form.getByLabel('Название', { exact: true }).fill('Вторая тренировка')
  await form.getByText('Выберите запись', { exact: true }).click()
  await page.getByRole('option').filter({ hasText: passTitle }).click()
  await form.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(form).toBeHidden()
  await expect(rows.getByText('Вторая тренировка', { exact: true })).toBeVisible()
  await tab('Абонементы').click()
  await expectBalance(8, '2', '6')

  await pass.click()
  const capacity = form.getByLabel('Лимит занятий', { exact: true })
  await expect(capacity).toHaveValue('8')
  for (const name of ['Посещено', 'Осталось']) {
    await expect(form.getByLabel(name, { exact: true })).toHaveCount(0)
    await expect(form.getByRole('button', { name: new RegExp(`^${name}: `) })).toHaveAttribute('aria-expanded', 'false')
  }
  await capacity.fill('10')
  await form.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(form).toBeHidden()
  await expectBalance(10, '2', '8')
})
