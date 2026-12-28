import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { changeEntries, readEntry } from '../server/engine'
import { expect, test } from './server'

async function capture(page: Page, name: string) {
  const width = page.viewportSize()!.width
  for (const scheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(scheme === 'dark')
    await page.evaluate(async () => { await document.fonts.ready })
    const main = page.locator('main:visible').last()
    expect(await main.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: `.data/screenshots/notes/${width}/${scheme}/${name}.png`, animations: 'disabled', caret: 'hide' })
  }
}

test('Список, путь и обратные ссылки, кнопка Markdown и подсказка на узком экране', async ({ app, page }) => {
  const context = { pool: app.pool, source: 'Пример', clientId: randomUUID() }
  const { refs } = await changeEntries([
    { op: 'create', ref: 'folder', area: 'notes', title: 'Выставка весной', folder: true },
    { op: 'create', ref: 'stuff', parentId: '$folder', title: 'Что взять' },
    { op: 'create', area: 'notes', title: 'Пробный оттиск' },
    { op: 'create', ref: 'plan', parentId: '$folder', title: 'Развеска', body: [
      'Начнём с северной стены. Материалы в [[Что взять|списке]], первый эскиз в [[Пробный оттиск|альбоме]].', '',
      '## Первый день', '- [ ] Выставить свет', '- [ ] Подписать работы', '',
      '> До вечера проверить крепления.', '', 'Другой вариант — [[Запасной зал]].',
    ].join('\n') },
    { op: 'create', parentId: '$folder', title: 'Порядок работ', body: 'Порядок работ — [[Развеска]], размеры указаны на обороте.' },
    { op: 'create', ref: 'kit', area: 'notes', title: 'Инструменты', folder: true },
    { op: 'create', parentId: '$kit', title: 'Что проверить' },
    { op: 'create', area: 'notes', title: 'Эскизы' },
    { op: 'create', area: 'notes', title: 'Идеи', body: 'Повторить [[Развеска|развеску]] в начале лета.' },
    { op: 'create', area: 'planner', done: false, title: 'Что подготовить' },
    { op: 'create', area: 'planner', title: 'Выбрать рамки' },
  ], context)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(app.origin)
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  await button('Войти').click()
  await button('Ежедневник').click()
  await page.getByRole('tab', { name: 'Дела' }).click()
  await expect(page.getByRole('textbox', { name: 'Быстрая запись' })).toHaveAttribute('placeholder', 'Быстрая запись…')
  await expect(page.getByText('Выбрать рамки')).toBeVisible()
  await capture(page, 'tasks')
  await button('Заметки').click()
  await button('Развернуть Выставка весной').click()
  const plan = page.locator(`[data-open-entry="${refs.plan}"]`)
  await expect(plan).toBeVisible()
  await capture(page, 'list')
  await plan.press('Enter')
  const body = page.getByRole('textbox', { name: 'Текст заметки' })
  await expect(body.getByRole('link')).toHaveCount(3)
  const task = body.getByRole('checkbox').first()
  await expect(task).toBeVisible()
  expect((await task.boundingBox())!.width).toBeLessThan(25)
  await expect(page.getByRole('region', { name: 'Ссылаются сюда' }).getByRole('button')).toHaveCount(2)
  const breadcrumb = page.getByRole('navigation', { name: 'Путь к заметке', exact: true })
    .getByText('Выставка весной', { exact: true })
  await expect(breadcrumb).toBeVisible()
  await capture(page, 'note')
  await body.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.press('Enter')
  if (page.viewportSize()!.width < 760) await button('Ссылка на запись').click()
  else await page.keyboard.insertText('[[')
  await page.keyboard.insertText('Что')
  const menu = page.locator('.cm-tooltip-autocomplete')
  await expect(menu.getByRole('option').filter({ hasText: 'Что взять' })).toBeVisible()
  await expect(menu.getByRole('option').filter({ hasText: 'Что подготовить' })).toBeVisible()
  if (page.viewportSize()!.width >= 760) await expect(breadcrumb).toBeVisible()
  await capture(page, 'suggest')
  expect(await menu.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)')
  const rect = (await menu.boundingBox())!
  expect(rect.x).toBeGreaterThanOrEqual(0)
  expect(rect.x + rect.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1)
  await menu.getByRole('option').filter({ hasText: 'Что взять' }).click()
  await expect.poll(async () => (await readEntry(refs.plan!, context)).links.at(-1)?.targetId).toBe(refs.stuff)
})
