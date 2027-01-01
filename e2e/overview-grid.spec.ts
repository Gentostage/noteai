import { randomUUID } from 'node:crypto'
import { applyPlan, changeWidgets } from '../server/engine'
import { expect, openApp, openSection, test } from './server'

const sectionName = 'Типография'
const cards = [
  { title: 'Пробный тираж', size: 'small', amount: '3200' },
  { title: 'Доставка', size: 'small', amount: '740' },
  { title: 'Стоимость работ', size: 'full', amount: '53000' },
  { title: 'Запас материалов', size: 'wide', amount: '1234567890123456.78' },
] as const

test('Клавиатура обходит карточки разного размера в порядке обзора', async ({ app, page, isMobile }) => {
  const context = () => ({ pool: app.pool, clientId: randomUUID(), source: 'Тест клавиатурного обхода обзора' })
  const { refs } = await applyPlan([
    { op: 'createSection', name: sectionName, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Расчёты', ref: 'estimates' },
    { op: 'addField', collectionId: '$estimates', name: 'Сумма', type: 'money', ref: 'amount' },
    ...cards.map(({ amount }, index) => ({
      op: 'createRecord', collectionId: '$estimates', ref: `estimate${index}`,
      values: { $amount: { amount, currency: 'RUB' } },
    })),
  ], context())
  await changeWidgets(cards.map(({ title, size }, index) => ({
    op: 'create', sectionId: refs.section, template: 'card', title, style: { size },
    bindings: { value: { kind: 'record', collectionId: refs.estimates, recordId: refs[`estimate${index}`], fieldId: refs.amount } },
  })), context())

  await openApp(page, app)
  await openSection(page, sectionName)
  const grid = page.getByTestId('widget-grid')
  const target = (title: string) => grid.getByRole('article', { name: title, exact: true })
  const open = (title: string) => target(title).getByRole('button', { name: title + ' · Открыть записи', exact: true })
  await open(cards[0].title).focus()
  for (const [index, card] of cards.slice(1).entries()) {
    await page.keyboard.press('Tab')
    await expect(target(cards[index]!.title).getByRole('button', { name: 'Меню виджета', exact: true })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(target(cards[index]!.title).getByRole('button', { name: 'Изменить ширину карточки' })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(open(card.title)).toBeFocused()
  }

  await expect(target(cards[3].title).getByText('1 234 567 890 123 456,78 ₽', { exact: true })).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('tab', { name: 'Расчёты', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('table-source-chip')).toHaveText(`Из карточки «${cards[3].title}»`)
  const records = page.getByTestId('records')
  const rows = isMobile
    ? records.getByTestId('record')
    : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  await expect(rows).toHaveCount(1)
  await expect(rows.getByText('1 234 567 890 123 456,78 ₽', { exact: true })).toBeVisible()
})
