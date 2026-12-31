import { expect, type Locator, type Page } from '@playwright/test'

export async function holdWidget(page: Page, widget: Locator, destination?: Locator) {
  const title = widget.getByRole('heading').first()
  await title.scrollIntoViewIfNeeded()
  const bounds = await title.boundingBox()
  if (!bounds) throw new Error('Виджет для долгого нажатия вне экрана')
  const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
  const session = await page.context().newCDPSession(page)
  try {
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [center] })
    try {
      await expect(page.getByTestId('overview-edit-done')).toBeVisible()
      if (destination) {
        const end = await destination.boundingBox()
        if (!end) throw new Error('Место для карточки вне экрана')
        await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [
          { x: end.x + end.width / 2, y: end.y + end.height / 2 },
        ] })
      }
    }
    finally { await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }) }
  }
  finally { await session.detach() }
}

export async function openWidgetSettings(page: Page, widget: Locator, isMobile: boolean) {
  const menu = widget.getByTestId('widget-menu')
  if (isMobile) {
    if (!await page.getByTestId('overview-edit-done').isVisible()) await holdWidget(page, widget)
    await menu.tap()
  }
  else {
    await widget.hover()
    await menu.click()
  }
  const dialog = page.getByRole('dialog', { name: 'Карточка', exact: true })
  await expect(dialog).toBeVisible()
  return dialog
}

export async function openWidgetMenu(page: Page, widget: Locator, isMobile: boolean) {
  const dialog = await openWidgetSettings(page, widget, isMobile)
  await dialog.getByRole('button', { name: 'Действия с карточкой' }).click()
}
