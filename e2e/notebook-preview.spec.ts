import type { Page } from '@playwright/test'
import { editor, noteText, openNote, seedEntries, title } from './entries'
import { expect, test } from './server'

const preview = (page: Page) => page.getByTestId('notebook-link-preview')

test('Наведение на ссылку в таблице показывает отрывок раздела и имя вложения @desktop', async ({ app, page }) => {
  const heading = 'Проверка формы'
  const target = 'Набор шаблонов'
  const file = 'мерки.pdf'
  const targetBody = ['Первый абзац памятки.', `## ${heading}`, 'Сверить поля выкройки.', `![[${file}]]`, '## Окраска', 'Остальной текст.'].join('\n\n')
  const wiki = `[[${target}#${heading}\\|как проверить]]`
  const sourceBody = [
    '| Размер | Памятка |', '| --- | --- |', `| Большой | ${wiki} |`,
    '', Array.from({ length: 60 }, (_, index) => `Замер ${index + 1}.`).join('\n\n'),
  ].join('\n')
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', ref: 'target', title: target, body: targetBody },
    { op: 'create', area: 'notes', ref: 'source', title: 'Сетка выкроек', body: sourceBody,
      links: [{ at: sourceBody.indexOf(wiki), targetId: '$target', headingAt: target.length }] },
  ])
  await openNote(page, refs.source!)
  const link = noteText(page).getByRole('cell').getByRole('link', { name: 'как проверить', exact: true })
  const request = page.waitForRequest((request) => {
    const url = new URL(request.url())
    return url.pathname === '/api/planner/links' && url.searchParams.get('id') === refs.target && url.searchParams.get('preview') === '1'
  })
  await link.hover()
  expect(new URL((await request).url()).searchParams.get('heading')).toBe(heading)
  const card = preview(page)
  await expect(card).toBeVisible()
  await expect(card.getByText(heading, { exact: true })).toBeVisible()
  await expect(card.getByText(target, { exact: true })).toBeVisible()
  await expect(card).toContainText('Сверить поля выкройки.')
  await expect(card).toContainText(file)
  await expect(card).not.toContainText('Первый абзац памятки.')
  await expect(card).not.toContainText('Остальной текст.')
  await expect(card.locator('a, img, audio, video')).toHaveCount(0)
  await expect(title(page)).toHaveValue('Сетка выкроек')

  const moved = await editor(page).locator('[data-entry-scroll]').evaluate((node) => {
    const before = node.scrollTop
    node.scrollTop += 120
    return node.scrollTop !== before
  })
  expect(moved).toBe(true)
  await expect(card).toBeHidden()
})

test('Просмотр не возвращается после ухода со ссылки и закрывается по Escape @desktop', async ({ app, page }) => {
  const first = 'Подготовка бумаги'
  const second = 'Рамка для оттиска'
  const later = 'Вырезать окантовку.'
  const body = `Сверить [[${first}]] и [[${second}]].`
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', ref: 'first', title: first, body: 'Сложить листы пополам.' },
    { op: 'create', area: 'notes', title: second, body: later },
    { op: 'create', area: 'notes', ref: 'source', title: 'Лист с примерами', body },
  ])
  await openNote(page, refs.source!)

  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const finished = Promise.withResolvers<undefined>()
  await page.route(url => url.pathname === '/api/planner/links' && url.searchParams.get('preview') === '1'
    && url.searchParams.get('id') === refs.first, async (route) => {
    try {
      const response = await route.fetch()
      expect(response.ok()).toBe(true)
      started.resolve(undefined)
      await release.promise
      try { await route.fulfill({ response }) }
      catch (error) {
        if (route.request().failure()?.errorText !== 'net::ERR_ABORTED') throw error
      }
    }
    catch (error) {
      started.reject(error)
      throw error
    }
    finally { finished.resolve(undefined) }
  }, { times: 1 })

  const card = preview(page)
  try {
    await noteText(page).getByRole('link', { name: first, exact: true }).hover()
    await started.promise
    await noteText(page).getByRole('link', { name: second, exact: true }).hover()
    await expect(card).toContainText(later)
    release.resolve(undefined)
    await finished.promise
    await expect(card).toContainText(later)
    await expect(card).not.toContainText('Сложить листы пополам.')
    await page.keyboard.press('Escape')
    await expect(card).toBeHidden()
    await expect(title(page)).toHaveValue('Лист с примерами')
  }
  finally { release.resolve(undefined) }
})
