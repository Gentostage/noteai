import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { openWidgetSettings } from './ui-assertions'
import { applyPlan } from '../server/engine'
import { closeChat, expect, openApp, openChat, openSection, test } from './server'
import {
  exhibitGroup, exhibitKind, exhibitsTable, exhibitSpace, exhibitionSection, formulaCard, formulaWidgetPhrase,
  formulaWidgetReply, occupiedInput, standCapacity, standName, standsTable,
} from './widget-scenario'

const excludedStand = 'Западный стенд'
const originalExhibit = 'Серия «Камыш»'
const excludedExhibit = 'Серия «Рельеф»'
const addedExhibit = 'Серия «Блики»'

async function seed(pool: Pool) {
  await applyPlan([
    { op: 'createSection', name: exhibitionSection, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: standsTable, ref: 'stands' },
    { op: 'addField', collectionId: '$stands', name: 'Название', type: 'text', ref: 'standTitle' },
    { op: 'setTitleField', collectionId: '$stands', fieldId: '$standTitle' },
    { op: 'addField', collectionId: '$stands', name: standCapacity, type: 'integer', unit: 'мест', ref: 'capacity' },
    { op: 'createRecord', collectionId: '$stands', values: { $standTitle: standName, $capacity: 74 } },
    { op: 'createRecord', collectionId: '$stands', values: { $standTitle: excludedStand, $capacity: 36 } },
    { op: 'createCollection', sectionId: '$section', name: exhibitsTable, ref: 'exhibits' },
    { op: 'addField', collectionId: '$exhibits', name: 'Название', type: 'text', ref: 'exhibitTitle' },
    { op: 'setTitleField', collectionId: '$exhibits', fieldId: '$exhibitTitle' },
    { op: 'addField', collectionId: '$exhibits', name: exhibitKind, type: 'text', ref: 'kind' },
    { op: 'addField', collectionId: '$exhibits', name: exhibitSpace, type: 'integer', unit: 'мест', ref: 'space' },
    { op: 'createRecord', collectionId: '$exhibits', values: { $exhibitTitle: originalExhibit, $kind: exhibitGroup, $space: 26 } },
    { op: 'createRecord', collectionId: '$exhibits', values: { $exhibitTitle: excludedExhibit, $kind: 'Керамика', $space: 12 } },
  ], { pool, clientId: randomUUID(), source: 'Пример расчёта на выставке' })
}

test('Расчёт виджета открывает источники и обновляется после новой записи', async ({ app, page, isMobile }) => {
  await seed(app.pool)
  await openApp(page, app)
  await openSection(page, exhibitionSection)
  await openChat(page)
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill(formulaWidgetPhrase)
  await page.getByRole('button', { name: 'Отправить', exact: true }).click()
  await expect(page.getByTestId('assistant-message').last()).toContainText(formulaWidgetReply)
  await closeChat(page)

  const overview = page.getByTestId('section-overview')
  const card = overview.getByRole('article', { name: formulaCard, exact: true })
  const opener = card.getByRole('button', { name: `${formulaCard} · Открыть расчёт`, exact: true })
  const dialog = page.getByRole('dialog', { name: formulaCard, exact: true })
  const capacity = dialog.getByRole('button', { name: new RegExp(standName) })
  const occupied = dialog.getByRole('button', { name: new RegExp(occupiedInput) })
  const tab = (name: string) => page.getByRole('tab', { name, exact: true })
  const records = page.getByTestId('records')

  await expect(card.getByText('48 мест', { exact: true })).toBeVisible()
  const settings = await openWidgetSettings(page, card, isMobile)
  await expect(settings.getByLabel('Название', { exact: true })).toHaveValue(formulaCard)
  await expect(settings.getByRole('group', { name: 'Цвет' })).toBeVisible()
  await expect(settings.getByRole('combobox')).toHaveCount(0)
  await expect(settings.getByRole('switch')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
  await opener.press('Enter')
  await expect(dialog).toBeVisible()
  await expect(capacity.getByText(standCapacity, { exact: true })).toBeVisible()
  await expect(capacity.getByText('74 мест', { exact: true })).toBeVisible()
  await expect(occupied.getByText('−', { exact: true })).toBeVisible()
  await expect(occupied.getByText('26 мест', { exact: true })).toBeVisible()
  await expect(dialog.getByText('Итого', { exact: true })).toBeVisible()
  await expect(dialog.getByText('48 мест', { exact: true })).toBeVisible()
  await expect.poll(() => dialog.evaluate(element => element.contains(document.activeElement))).toBe(true)
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(colorScheme === 'dark')
    await page.screenshot({ path: test.info().outputPath(`widget-formula-${colorScheme}.png`), animations: 'disabled' })
  }
  if (isMobile) await page.goBack()
  else await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(opener).toBeFocused()

  await opener.press('Enter')
  await capacity.press('Enter')
  await expect(dialog).toBeHidden()
  await expect(tab(standsTable)).toHaveAttribute('aria-selected', 'true')
  await expect(records.getByText(standName, { exact: true })).toBeVisible()
  await expect(records.getByText(excludedStand, { exact: true })).toHaveCount(0)
  await tab('Обзор').click()
  await opener.click()
  await occupied.click()
  await expect(tab(exhibitsTable)).toHaveAttribute('aria-selected', 'true')
  await expect(records.getByText(originalExhibit, { exact: true })).toBeVisible()
  await expect(records.getByText(excludedExhibit, { exact: true })).toHaveCount(0)

  await openSection(page, 'Главная')
  const homeCard = page.getByTestId('home-page').getByRole('article', { name: formulaCard, exact: true })
  await homeCard.getByTestId('widget-open').click()
  await expect(dialog.getByText('48 мест', { exact: true })).toBeVisible()

  const other = await app.otherPage()
  await openApp(other, app)
  await openSection(other, exhibitionSection)
  await other.getByRole('tab', { name: exhibitsTable, exact: true }).click()
  await other.getByRole('button', { name: 'Добавить запись', exact: true }).click()
  const form = other.getByRole('dialog', { name: 'Добавить запись', exact: true })
  await form.getByLabel('Название', { exact: true }).fill(addedExhibit)
  await form.getByLabel(exhibitKind, { exact: true }).fill(exhibitGroup)
  await form.getByLabel(exhibitSpace, { exact: true }).fill('9')
  await form.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(form).toBeHidden()
  await expect(other.getByTestId('records').getByText(addedExhibit, { exact: true })).toBeVisible()

  await page.bringToFront()
  await expect(occupied).toContainText(/35\s+мест/)
  await expect(dialog.getByText('39 мест', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Закрыть расчёт', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(homeCard.getByText('39 мест', { exact: true })).toBeVisible()
})
