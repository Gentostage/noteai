import { randomUUID } from 'node:crypto'
import { applyPlan, describeCatalog } from '../server/engine'
import { expect, test } from './server'
import { expectContrast } from './ui-assertions'

test('формула раскрывается у значения в карточке записи, служебные поля скрыты', async ({ app, page, isMobile }) => {
  const context = () => ({ pool: app.pool, clientId: randomUUID(), source: 'Тест пояснения формулы' })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Склад', ref: 'warehouse' },
    { op: 'createCollection', sectionId: '$warehouse', name: 'Партии', ref: 'batches' },
    { op: 'createCollection', sectionId: '$warehouse', name: 'Выдачи', ref: 'issues' },
    { op: 'createCollection', sectionId: '$warehouse', name: 'Нормативы', ref: 'rules' },
    { op: 'addField', collectionId: '$batches', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$batches', fieldId: '$title' },
    { op: 'addField', collectionId: '$batches', name: 'Запас', type: 'decimal', ref: 'stock' },
    { op: 'addField', collectionId: '$batches', name: 'Норматив', type: 'link', targetCollectionId: '$rules', ref: 'rule' },
    { op: 'addField', collectionId: '$rules', name: 'Минимальный объём', type: 'decimal', ref: 'minimum' },
    { op: 'addField', collectionId: '$issues', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$issues', name: 'Объём', type: 'decimal', ref: 'amount' },
    { op: 'addField', collectionId: '$issues', name: 'Партия', type: 'link', targetCollectionId: '$batches', ref: 'batch' },
    { op: 'createRecord', collectionId: '$rules', ref: 'ruleRow', values: { $minimum: '6.5' } },
    { op: 'createRecord', collectionId: '$batches', values: { $title: 'Бумага', $stock: '8', $rule: '$ruleRow' } },
  ], context())
  await applyPlan([{
    op: 'trackValue', fieldId: refs.stock, sourceCollectionId: refs.issues, linkFieldId: refs.batch,
    dateFieldId: refs.date, valueFieldId: refs.amount, operation: 'subtract',
  }], context())
  await applyPlan([{
    op: 'setFormula', fieldId: refs.stock, formula: { op: 'firstOf', items: [
      { op: 'multiply', left: { op: 'previous' }, right: { op: 'value', value: 2 } },
      { op: 'field', fieldId: refs.minimum, via: refs.rule },
    ] },
  }], context())

  const { fields } = await describeCatalog({ pool: app.pool })
  const previous = fields.find(field => field.computed && 'aggregate' in field.computed && field.computed.technicalFor === refs.stock)
  const calculation = previous?.computed
  if (!previous || !calculation || !('aggregate' in calculation) || !calculation.baseline) throw new Error('В примере нет прежнего свода с отметкой')
  const hidden = new Set([previous.id, calculation.baseline.valueFieldId, calculation.baseline.atFieldId])
  const hiddenNames = fields.filter(field => hidden.has(field.id)).map(field => field.name)
  expect(hiddenNames).toHaveLength(3)

  await page.goto(app.origin)
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByRole('button', { name: 'Склад', exact: true }).click()
  await page.getByRole('tab', { name: 'Партии', exact: true }).click()

  const records = page.getByTestId('records')
  const open = isMobile ? records.getByTestId('record') : records.getByTestId('record-actions')
  await expect(records.getByText('16', { exact: true })).toBeVisible()
  await expect(records.getByRole('button', { name: /^Запас: / })).toHaveCount(0)
  for (const name of hiddenNames) await expect(records.getByText(name, { exact: true })).toHaveCount(0)
  if (isMobile) await open.tap()
  else await open.click()

  const dialog = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
  const disclosure = dialog.getByRole('button', { name: 'Запас: 16', exact: true })
  const explanation = dialog.getByText('(Значение отметки − Сумма значений «Объём» из таблицы «Выдачи» по связи «Партия» (после отметки, по текущий момент)) × 2, если пусто — «Минимальный объём» из таблицы «Нормативы» по связи «Норматив»', { exact: true })
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false')
  await expect(explanation).toBeHidden()
  await expect(dialog.getByLabel('Запас', { exact: true })).toHaveCount(0)
  for (const name of hiddenNames) await expect(dialog.getByText(name, { exact: true })).toHaveCount(0)

  if (isMobile) await disclosure.tap()
  else {
    await disclosure.focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await expect(disclosure).toBeFocused()
    await page.keyboard.press('Enter')
  }
  await expect(disclosure).toHaveAttribute('aria-expanded', 'true')
  await expect(explanation).toBeVisible()

  for (const width of isMobile ? [390, 360] : [1440]) {
    await page.setViewportSize({ width, height: width === 360 ? 800 : page.viewportSize()!.height })
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme })
      await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(scheme === 'dark')
      await page.evaluate(async () => { await document.fonts.ready })
      await expectContrast(explanation)
      expect(await dialog.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
      await page.screenshot({ path: `.data/screenshots/formulas/${width}/${scheme}/description.png`, animations: 'disabled', caret: 'hide' })
    }
  }

  if (isMobile) await disclosure.tap()
  else {
    await expect(disclosure).toBeFocused()
    await page.keyboard.press('Space')
    await expect(disclosure).toBeFocused()
  }
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false')
  await expect(explanation).toBeHidden()
  await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(open).toBeFocused()
})
