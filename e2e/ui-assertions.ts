import { expect, type Locator, type Page } from '@playwright/test'

export async function openWidgetMenu(page: Page, widget: Locator, isMobile: boolean) {
  const menu = widget.getByTestId('widget-menu')
  if (!isMobile) {
    await widget.hover()
    await menu.click()
    return
  }

  const title = widget.getByRole('heading').first()
  await title.scrollIntoViewIfNeeded()
  const bounds = await title.boundingBox()
  if (!bounds) throw new Error('Виджет для долгого нажатия вне экрана')
  const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
  const session = await page.context().newCDPSession(page)
  try {
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [center] })
    try { await expect(menu).toHaveAttribute('aria-expanded', 'true') }
    finally { await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }) }
  }
  finally { await session.detach() }
}
