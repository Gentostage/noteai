import { randomUUID } from 'node:crypto'
import type { Locator } from '@playwright/test'
import type { Pool } from 'pg'
import { applyPlan, changeWidgets } from '../server/engine'
import { expect, test } from './server'

const sectionName = 'Типография'
const cards = [
  { title: 'Пробный тираж', size: 'small', amount: '3200', background: 'blue' },
  { title: 'Доставка', size: 'small', amount: '740', background: 'forest' },
  { title: 'Стоимость работ', size: 'full', amount: '53000', background: 'surface' },
  { title: 'Бумага', size: 'wide', amount: '15800', background: 'surface' },
  { title: 'Обложки', size: 'medium', amount: '4700', background: 'surface' },
  { title: 'Запас материалов', size: 'small', amount: '1234567890123456.78', background: 'ink' },
  { title: 'Упаковка', size: 'small', amount: '820', background: 'surface' },
] as const

async function seedOverview(pool: Pool) {
  const context = () => ({ pool, clientId: randomUUID(), source: 'Тест раскладки обзора' })
  const { refs } = await applyPlan([
    { op: 'createSection', name: sectionName, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Расчёты', ref: 'estimates' },
    { op: 'addField', collectionId: '$estimates', name: 'Сумма', type: 'money', ref: 'amount' },
    ...cards.map(({ amount }, index) => ({
      op: 'createRecord', collectionId: '$estimates', ref: `estimate${index}`,
      values: { $amount: { amount, currency: 'RUB' } },
    })),
  ], context())
  const commands = cards.map(({ title, size, background }, index) => ({
    op: 'create', sectionId: refs.section, template: 'card', title,
    style: { background, size, pattern: background === 'surface' ? 'none' : 'dots' },
    bindings: { value: { kind: 'record', collectionId: refs.estimates, recordId: refs[`estimate${index}`], fieldId: refs.amount } },
  }))
  await changeWidgets(commands.slice(0, -1), context())
  return () => changeWidgets(commands.slice(-1), context())
}

async function expectRows(grid: Locator, expectedRows: string[][]) {
  await expect.poll(() => grid.evaluate((element) => {
    const rows: { top: number, left: number, right: number, gapError: number, titles: string[] }[] = []
    const bounds = element.getBoundingClientRect()
    const gap = Number.parseFloat(getComputedStyle(element).columnGap)
    for (const card of element.children) {
      const { top, left, right } = card.getBoundingClientRect()
      const title = card.getAttribute('aria-label')!
      const row = rows.at(-1)
      if (row && Math.abs(row.top - top) <= 1) {
        row.gapError = Math.max(row.gapError, Math.abs(left - row.right - gap))
        row.titles.push(title)
        row.right = right
      } else {
        rows.push({ top, left, right, gapError: 0, titles: [title] })
      }
    }
    return {
      titles: rows.map(row => row.titles),
      filled: rows.every(row => Math.abs(row.left - bounds.left) <= 1 && Math.abs(row.right - bounds.right) <= 1 && row.gapError <= 1),
      fits: document.documentElement.scrollWidth <= window.innerWidth && bounds.left >= 0 && bounds.right <= window.innerWidth,
    }
  })).toEqual({ titles: expectedRows, filled: true, fits: true })
}

test('обзор заполняет ряды карточками в заданном порядке', async ({ app, page, isMobile }, testInfo) => {
  const appendCard = await seedOverview(app.pool)
  const nav = page.getByRole('navigation', { name: 'Разделы' })
  const grid = page.getByTestId('widget-grid')
  const widths = isMobile ? [360, 390] : [760, 1440]
  const [first, second, full, wide, medium, last, added] = cards
  const rows = (width: number) => [
    [first.title, second.title], [full.title],
    ...(width < 600 ? [[wide.title], [medium.title]] : [[wide.title, medium.title]]),
  ]

  await page.goto(app.origin)
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await nav.getByRole('button', { name: sectionName }).click()
  await expectRows(grid, [...rows(page.viewportSize()!.width), [last.title]])

  await appendCard()
  await page.reload()
  await nav.getByRole('button', { name: sectionName }).click()
  const longAmount = grid.getByRole('article', { name: last.title }).getByText('1 234 567 890 123 456,78 ₽', { exact: true })
  await expect(longAmount).toBeVisible()

  for (const width of widths) {
    await page.setViewportSize({ width, height: width < 600 ? 860 : 960 })
    await expectRows(grid, [...rows(width), [last.title, added.title]])
    await page.evaluate(async () => { await document.fonts.ready })
    expect(await longAmount.evaluate((element) => {
      const bounds = element.getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(element)
      const fragments = Array.from(range.getClientRects())
      return fragments.length > 0 && fragments.every(rect => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1)
    }), `Сумма целиком помещается в карточку при ${width} px`).toBe(true)

    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await expect.poll(() => page.locator('html').evaluate(html => html.classList.contains('dark'))).toBe(colorScheme === 'dark')
      await page.mouse.move(0, 0)
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      })
      if (isMobile) await grid.getByRole('article').first().scrollIntoViewIfNeeded()
      await page.screenshot({ path: testInfo.outputPath(`overview-${width}-${colorScheme}.png`), animations: 'disabled', caret: 'hide' })
      if (isMobile) {
        await longAmount.scrollIntoViewIfNeeded()
        await expect(longAmount).toBeInViewport({ ratio: 1 })
        await page.screenshot({ path: testInfo.outputPath(`overview-${width}-${colorScheme}-end.png`), animations: 'disabled', caret: 'hide' })
      }
    }
  }
})
