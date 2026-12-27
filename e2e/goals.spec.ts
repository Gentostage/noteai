import { randomUUID } from 'node:crypto'
import { startOfWeek, today } from '@internationalized/date'
import type { Locator, Page } from '@playwright/test'
import { applyPlan, changeEntries } from '../server/engine'
import type { Command, Plan } from '../shared/commands'
import { expect, test } from './server'

const sectionName = 'Мастерская моделей'
const tableName = 'Детали макетов'
const materialGoal = 'Материал для миниатюр'
const exceededGoal = 'Материал для декораций'
const completedGoal = 'Подготовленные детали'
const recordName = 'Набор кронштейнов'
const headers = { 'X-NoteAI': '1' }

async function seed(page: Page, app: { origin: string, password: string }) {
  const signedIn = await page.request.post(`${app.origin}/api/auth/login`, { headers, data: { password: app.password } })
  await expect(signedIn).toBeOK()
  const day = today('Europe/Moscow')
  const record = (name: string, date: string, mass: string, kind = 'Миниатюры', ref?: string): Command => ({
    op: 'createRecord', collectionId: '$details', ref, values: { $title: name, $date: date, $mass: mass, $kind: kind },
  })
  const sum = (kind: string) => ({
    collectionId: '$details', aggregate: 'sum' as const, fieldId: '$mass',
    filters: [{ field: { fieldId: '$kind' }, op: 'eq' as const, value: kind }],
  })
  const commands: Plan = [
    { op: 'createSection', name: sectionName, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: tableName, ref: 'details' },
    { op: 'addField', collectionId: '$details', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$details', fieldId: '$title' },
    { op: 'addField', collectionId: '$details', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$details', name: 'Масса', type: 'decimal', unit: 'г', ref: 'mass' },
    { op: 'addField', collectionId: '$details', name: 'Назначение', type: 'text', ref: 'kind' },
    { op: 'setEvent', collectionId: '$details', event: { dateFieldId: '$date' } },
    { op: 'createGoal', name: materialGoal, period: 'month', direction: 'atMost', target: '550', query: sum('Миниатюры'), ref: 'material' },
    { op: 'createGoal', name: exceededGoal, period: 'month', direction: 'atMost', target: '900', query: sum('Декорации') },
    { op: 'createGoal', name: completedGoal, period: 'month', direction: 'atLeast', target: '3',
      query: { collectionId: '$details', aggregate: 'count', filters: [] } },
    { op: 'setGoalTarget', goalId: '$material', target: '600' },
    ...['175', '250', '715', '365'].map((mass, index) => record('Пробный элемент', day.subtract({ months: 4 - index }).toString(), mass)),
    record(recordName, day.toString(), '125.25', 'Миниатюры', 'record'),
    record('Три корпуса', day.toString(), '200.5'),
    record('Опора стенда', day.toString(), '1175.5', 'Декорации'),
    record('Следующая партия', day.add({ days: 1 }).toString(), '800'),
  ]
  const saved = await page.request.post(`${app.origin}/api/plan`, { headers, data: { clientId: randomUUID(), commands } })
  await expect(saved).toBeOK()
  const { refs } = await saved.json() as { refs: Record<string, string> }
  return refs
}

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const goal = (root: Locator, name: string) => root.getByRole('button', { name: new RegExp(name) }).and(root.getByTestId('goal-row'))

async function expectGoals(root: Locator) {
  await expect(root.getByTestId('goal-row')).toHaveCount(3)
  for (const name of [materialGoal, exceededGoal, completedGoal]) {
    await expect(goal(root, name).getByText(name, { exact: true })).toBeVisible()
  }
  await expect(goal(root, materialGoal)).toContainText(/325,75\s*г\s+из\s+600/)
  await expect(goal(root, exceededGoal)).toContainText(/1\s+175,5\s*г\s+больше\s+900\s+на\s+275,5/)
  await expect(goal(root, completedGoal)).toContainText(/3\s+из\s+3\s*·?\s*Выполнено/)
  const [first, second] = await root.getByTestId('goal-row').locator('[aria-hidden="true"]')
    .evaluateAll(bars => bars.map(b => b.getBoundingClientRect().toJSON()))
  if (second.x > first.x) expect(Math.abs(second.y - first.y)).toBeLessThan(1)
}

async function screenshot(page: Page, root: Locator, screen: string, theme: 'light' | 'dark') {
  await page.evaluate(async () => { await document.fonts.ready })
  await expect.poll(() => root.evaluate((element) => {
    const { left, right } = element.getBoundingClientRect()
    const nodes = [element, ...element.querySelectorAll('[data-testid="goal-row"], [data-testid="goal-history"], [data-testid="goal-record"]')]
    return document.documentElement.scrollWidth <= window.innerWidth + 1 && left >= -1 && right <= window.innerWidth + 1
      && nodes.every(node => node.scrollWidth <= node.clientWidth + 1)
  }), `Горизонтальные границы экрана ${screen}`).toBe(true)
  await page.mouse.move(0, 0)
  const width = page.viewportSize()!.width
  await page.screenshot({ path: `.data/screenshots/goals/${screen}-${width}-${theme}.png`, animations: 'disabled', caret: 'hide' })
}

for (const theme of ['light', 'dark'] as const) {
  test(`Цели на Главной и в разделе, детали и действия (${theme === 'light' ? 'светлая тема' : 'тёмная тема'})`, async ({ app, page, isMobile }) => {
    const refs = await seed(page, app)
    await page.emulateMedia({ colorScheme: theme })
    await page.goto(app.origin)
    await expect.poll(() => page.locator('html').evaluate(html => html.classList.contains('dark'))).toBe(theme === 'dark')

    const nav = page.getByRole('navigation', { name: 'Разделы', exact: true })
    const home = page.getByTestId('home-page')
    const homeSection = home.locator(`[data-section-id="${refs.section}"]`)
    const overview = page.getByTestId('section-overview')
    const tab = (name: string) => page.getByRole('tab', { name, exact: true })
    const homeGoal = goal(homeSection, materialGoal)
    const overviewGoal = goal(overview, materialGoal)
    const detail = page.getByRole('dialog', { name: materialGoal, exact: true })
    const menu = button(detail, 'Меню цели')
    const activate = (control: Locator) => isMobile ? control.tap() : control.click()

    await test.step('Главная показывает цели внутри раздела', async () => {
      await expectGoals(homeSection)
      await expect(home.getByTestId('goal-row')).toHaveCount(3)
      await screenshot(page, home, 'home', theme)
    })

    await test.step('Детали показывают остаток, историю и отобранные записи', async () => {
      const request = page.waitForResponse(response => response.url() === `${app.origin}/api/goals/detail`)
      await homeGoal.press('Enter')
      const loaded = await request
      expect(loaded.ok()).toBe(true)
      expect(loaded.request().postDataJSON()).toMatchObject({ goalId: refs.material })
      await expect(detail.getByRole('heading', { name: materialGoal, exact: true })).toBeVisible()
      await expect(detail.getByText(/Осталось\s+274,25\s*г/)).toBeVisible()
      const history = detail.getByTestId('goal-history')
      await expect(history).toBeVisible()
      await expect(history.getByLabel(/(?=.*\b715\b)(?=.*\b550\b)/)).toBeVisible()
      await expect(history.getByLabel(/(?=.*\b325,75\b)(?=.*\b600\b)/)).toBeVisible()

      const records = detail.getByTestId('goal-record')
      await expect(records).toHaveCount(2)
      await expect(records.filter({ hasText: recordName })).toBeVisible()
      await expect(records.filter({ hasText: 'Три корпуса' })).toBeVisible()
      const viewport = page.viewportSize()!
      await expect.poll(async () => {
        const bounds = await detail.boundingBox()
        return !!bounds && (isMobile
          ? bounds.width >= viewport.width - 1 && bounds.height >= viewport.height - 1
          : bounds.width < viewport.width && bounds.height < viewport.height)
      }).toBe(true)
      await screenshot(page, detail, 'detail', theme)

      const focusInDetail = () => detail.evaluate(element => element.contains(document.activeElement))
      await expect.poll(focusInDetail).toBe(true)
      await page.keyboard.press('Tab')
      await expect.poll(focusInDetail).toBe(true)
      await button(detail, 'Назад').press('Enter')
      await expect(detail).toBeHidden()
      await expect(homeGoal).toBeFocused()
    })

    await test.step('Обзор раздела ведёт из цели в исходную запись', async () => {
      await activate(button(homeSection, `Открыть раздел «${sectionName}»`))
      await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
      await expectGoals(overview)
      await screenshot(page, page.getByTestId('section-data'), 'overview', theme)
      await activate(overviewGoal)
      await expect(detail).toBeVisible()
      if (isMobile) await page.goBack()
      else await page.keyboard.press('Escape')
      await expect(detail).toBeHidden()
      await expect(overviewGoal).toBeFocused()

      await overviewGoal.press('Enter')
      const record = detail.getByTestId('goal-record').filter({ hasText: recordName })
      const request = page.waitForRequest(request => request.url() === `${app.origin}/api/query`
        && request.postDataJSON()?.recordIds?.includes(refs.record))
      await activate(record)
      expect((await request).postDataJSON()).toMatchObject({ collectionId: refs.details, recordIds: [refs.record] })
      await expect(detail).toBeHidden()
      const form = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
      await expect(form.getByLabel('Название', { exact: true })).toHaveValue(recordName)
      await expect(form.getByLabel('Масса', { exact: true })).toHaveValue(/^125[.,]25$/)
      await page.keyboard.press('Escape')
      await expect(form).toBeHidden()
      await expect(tab(tableName)).toHaveAttribute('aria-selected', 'true')
    })

    await test.step('Меню предлагает правку в чате раздела и удаление цели', async () => {
      await activate(button(nav, 'Главная'))
      await homeGoal.press('Enter')
      await menu.press('Enter')
      const edit = page.getByRole('menuitem', { name: 'Изменить через чат', exact: true })
      const remove = page.getByRole('menuitem', { name: 'Убрать цель', exact: true })
      await expect(edit).toBeVisible()
      await expect(remove).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(edit).toBeHidden()
      await expect(menu).toBeFocused()
      await menu.press('Enter')
      await edit.press('Enter')
      await expect(detail).toBeHidden()
      const chat = page.getByTestId('chat-pane')
      await expect(chat.getByTestId('chat-title')).toContainText(sectionName)
      await expect(chat.getByRole('textbox', { name: 'Сообщение', exact: true })).toHaveValue(`Измени число цели «${materialGoal}» на `)

      if (isMobile) await activate(button(chat, 'К данным раздела'))
      await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
      await activate(overviewGoal)
      await activate(menu)
      const mutation = page.waitForResponse(response => response.url() === `${app.origin}/api/plan`)
      await activate(remove)
      const saved = await mutation
      expect(saved.ok()).toBe(true)
      expect(saved.request().postDataJSON()).toMatchObject({ commands: [{ op: 'removeGoal', goalId: refs.material }] })
      await expect(detail).toBeHidden()
      await expect(overviewGoal).toHaveCount(0)
      await expect(overview.getByTestId('goal-row')).toHaveCount(2)
      await activate(button(nav, 'Главная'))
      await expect(homeGoal).toHaveCount(0)
      await expect(homeSection.getByTestId('goal-row')).toHaveCount(2)
    })
  })
}

test('Чат показывает группы из последнего успешного расчёта итогов', async ({ app, page }) => {
  const day = today('Europe/Moscow')
  const last = startOfWeek(day, 'ru-RU', 'mon').subtract({ weeks: 1 })
  const future = day.add({ days: 2 })
  const context = { pool: app.pool, timeZone: 'Europe/Moscow', clientId: randomUUID(), source: 'Пример итогов' }
  await applyPlan([
    { op: 'createSection', name: 'Театральная студия', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Репетиции', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$c', name: 'Сцена', type: 'text', ref: 'scene' },
    { op: 'setTitleField', collectionId: '$c', fieldId: '$scene' },
    { op: 'setEvent', collectionId: '$c', event: { dateFieldId: '$day' } },
    { op: 'createGoal', name: 'План по репетициям', period: 'week', direction: 'atLeast', target: '3',
      query: { collectionId: '$c', aggregate: 'count' } },
    ...[-6, -4, 0, 2, 4].map((days, index) => ({
      op: 'createRecord', collectionId: '$c', values: { $day: last.add({ days }).toString(), $scene: 'Этюд ' + (index + 1) },
    })),
  ], context)
  await changeEntries([{ op: 'create', title: 'Читка новой пьесы', startAt: future + 'T18:30:00+03:00' }],
    { ...context, clientId: randomUUID() })
  const signedIn = await page.request.post(`${app.origin}/api/auth/login`, { headers, data: { password: app.password } })
  await expect(signedIn).toBeOK()
  await page.goto(app.origin)
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  await input.click()
  await input.fill('Как прошла неделя?')
  await input.press('Enter')
  const message = page.getByTestId('assistant-message')
  const report = message.getByTestId('chat-period-report')
  await expect(message.getByText('Недельная цель выполнена. Дальше — читка новой пьесы.', { exact: true })).toBeVisible()
  await expect(message.getByTestId('turn-outcome')).toHaveText('Ничего не изменено')
  await expect(report.getByRole('heading')).toHaveText(['Театральная студия', 'Ближайшее'])
  await expect(report.getByRole('region', { name: 'Театральная студия' }).locator('dt')).toHaveText(['Репетиции', 'План по репетициям'])
  const date = future.toDate('UTC').toLocaleDateString('ru-RU', { timeZone: 'UTC', month: 'long', day: 'numeric' })
  await expect(report.locator('dd')).toHaveText(['3, было 2', '3 из 3 · Выполнено', date + ' в 18:30'])
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme })
    await expect.poll(() => page.locator('html').evaluate(html => html.classList.contains('dark'))).toBe(theme === 'dark')
    await screenshot(page, report, 'report', theme)
  }
})
