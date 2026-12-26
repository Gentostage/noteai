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

export async function expectContrast(target: Locator) {
  const contrast = await target.evaluate((element) => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const context = canvas.getContext('2d', { willReadFrequently: true })!
    function color(css: string) {
      context.clearRect(0, 0, 1, 1)
      context.fillStyle = css
      context.fillRect(0, 0, 1, 1)
      return [...context.getImageData(0, 0, 1, 1).data].map(channel => channel / 255)
    }
    function blend(rgba: number[], background: number[]) {
      const alpha = rgba[3]!
      return background.map((channel, index) => rgba[index]! * alpha + channel * (1 - alpha))
    }
    function luminance(rgb: number[]) {
      const [red, green, blue] = rgb.map(channel => channel <= 0.04045
        ? channel / 12.92
        : ((channel + 0.055) / 1.055) ** 2.4)
      return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!
    }
    const layers = []
    for (let parent: Element | null = element; parent; parent = parent.parentElement) {
      layers.push(color(getComputedStyle(parent).backgroundColor))
    }
    const background = layers.reverse().reduce((under, over) => blend(over, under), [1, 1, 1])
    const colors = [luminance(background), luminance(blend(color(getComputedStyle(element).color), background))]
    return (Math.max(...colors) + 0.05) / (Math.min(...colors) + 0.05)
  })
  expect(contrast, 'Контраст обычного текста').toBeGreaterThanOrEqual(4.5)
}
