import { randomUUID } from 'node:crypto'
import { applyPlan } from '../server/engine'
import { computedPhrase, computedReply, operationTitle, passBalancePhrase, passBalanceReply, passTitle } from './computed-scenario'
import { closeChat, expect, openApp, openChat, openSection, test } from './server'

test('вычисляемые поля видны в записях и обновляются после чата и ручной правки', async ({ app, page, isMobile }) => {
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

  await openApp(page, app)
  await openSection(page, 'Личный бюджет')
  await page.getByRole('tab', { name: 'Счета', exact: true }).click()
  await expectReserve('9 007 199 254 740 993,19', '2')
  await expect(empty.getByText('—', { exact: true })).toBeVisible()
  await expect(empty.getByText('0', { exact: true })).toBeVisible()

  if (isMobile) {
    await button('Действия с таблицей').tap()
    await page.getByRole('menuitem', { name: 'Порядок', exact: true }).tap()
    await expect(page.getByRole('menuitemcheckbox', { name: 'Группа ↑', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitemcheckbox', { name: /^(Итого|Операций) [↑↓]$/ })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
  } else {
    for (const name of ['Итого', 'Операций']) {
      const header = records.getByRole('columnheader', { name, exact: true })
      await expect(header).toBeVisible()
      await expect(header.getByRole('button', { name, exact: true })).toHaveCount(0)
      await expect(header.getByRole('button', { name: `Действия со столбцом «${name}»`, exact: true })).toHaveCount(1)
      expect(await header.getAttribute('aria-sort')).toBeNull()
    }
  }

  await section.getByRole('button', { name: 'Добавить запись', exact: true }).click()
  await expectEditableForm()
  await (isMobile ? reserve : reserve.getByTestId('record-actions')).click()
  await expectEditableForm(true)

  await openChat(page)
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill(computedPhrase)
  await button('Отправить').click()
  await expect(page.getByTestId('assistant-message').last()).toContainText(computedReply)
  if (isMobile) await closeChat(page)
  await expectReserve('9 007 199 254 741 093,19', '3')

  await page.getByRole('tab', { name: 'Операции', exact: true }).click()
  const operation = row(operationTitle)
  await (isMobile ? operation : operation.getByTestId('record-actions')).click()
  const amount = form.getByLabel('Сумма', { exact: true })
  await expect(amount).toHaveValue('100')
  await amount.fill('120,5')
  await form.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(form).toBeHidden()
  await page.getByRole('tab', { name: 'Счета', exact: true }).click()
  await expectReserve('9 007 199 254 741 113,69', '3')
})

test('остаток занятий в абонементе обновляется после тренировки и изменения лимита', async ({ app, page, isMobile }) => {
  const { pool } = app
  await applyPlan([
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
  const openPass = isMobile ? pass : pass.getByTestId('record-actions')
  const form = page.getByRole('dialog')

  await openApp(page, app)
  await openSection(page, 'Спорт')
  await openChat(page)
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill(passBalancePhrase)
  await button('Отправить').click()
  await expect(page.getByTestId('assistant-message').last()).toContainText(passBalanceReply)
  if (isMobile) await closeChat(page)
  await tab('Абонементы').click()

  async function expectBalance(count: string, balance: string) {
    await expect(pass.getByText(count, { exact: true })).toBeVisible()
    await expect(pass.getByText(`${balance} занятий`, { exact: true })).toBeVisible()
  }

  await expectBalance('1', '7')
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
  await expectBalance('2', '6')

  await openPass.click()
  const capacity = form.getByLabel('Лимит занятий', { exact: true })
  await expect(capacity).toHaveValue('8')
  for (const [name, value] of [['Посещено', '2'], ['Осталось', '6 занятий']] as const) {
    await expect(form.getByLabel(name, { exact: true })).toHaveCount(0)
    await expect(form.getByRole('button', { name: `${name}: ${value}`, exact: true })).toHaveAttribute('aria-expanded', 'false')
  }
  await capacity.fill('10')
  await form.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(form).toBeHidden()
  await expectBalance('2', '8')
  await openPass.click()
  await expect(capacity).toHaveValue('10')
})
