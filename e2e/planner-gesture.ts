import type { Locator, Page, Request } from '@playwright/test'
import type { EntryCommand } from '../shared/planner'
import { entriesPath } from './entries'
import { expect, test as base } from './server'

export const preview = (page: Page) => page.locator('[data-planner-drag-preview]')
export const dropFrame = (page: Page) => page.locator('[data-planner-drop-preview]')

type Point = { x: number, y: number }
type Gesture = {
  press: (point: Point) => Promise<void>
  move: (point: Point) => Promise<void>
  release: () => Promise<void>
}

export const test = base.extend<{ drag: Gesture }>({
  async drag({ page, isMobile }, use) {
    if (!isMobile) {
      await use({
        async press({ x, y }) {
          await page.mouse.move(x, y)
          await page.mouse.down()
        },
        move: ({ x, y }) => page.mouse.move(x, y, { steps: 4 }),
        release: () => page.mouse.up(),
      })
      return
    }
    const session = await page.context().newCDPSession(page)
    async function touch(type: 'touchStart' | 'touchMove' | 'touchEnd', point?: Point) {
      await session.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] })
    }
    try {
      await use({
        press: point => touch('touchStart', point),
        move: point => touch('touchMove', point),
        release: () => touch('touchEnd'),
      })
    }
    finally { await session.detach() }
  },
})

export async function point(locator: Locator, fraction = 0.5): Promise<Point> {
  const bounds = await locator.boundingBox()
  if (!bounds) throw new Error('В календаре не виден источник или место переноса')
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height * fraction }
}

export async function expectDropFrame(slot: Locator, hoursFromSlot: number, hoursLong: number) {
  const day = await slot.getAttribute('data-day')
  const frame = dropFrame(slot.page()).and(slot.page().locator(`[data-day="${day}"]`))
  await expect(frame).toBeVisible()
  const [area, rect] = await Promise.all([slot.boundingBox(), frame.boundingBox()])
  if (!area || !rect) throw new Error('В колонке не видны час или рамка переноса')
  expect(rect.x).toBeCloseTo(area.x, 0)
  expect(rect.width).toBeCloseTo(area.width, 0)
  expect(rect.y).toBeCloseTo(area.y + hoursFromSlot * area.height, 0)
  expect(rect.height).toBeCloseTo(hoursLong * area.height, 0)
}

export async function lift(page: Page, drag: Gesture, source: Locator, isMobile: boolean, fraction?: number) {
  await source.scrollIntoViewIfNeeded()
  const from = await point(source, fraction)
  await drag.press(from)
  if (!isMobile) await drag.move({ x: from.x + 10, y: from.y })
  await expect(preview(page)).toBeVisible()
}

export function isEntryWrite(request: Request) {
  return request.method() === 'POST' && new URL(request.url()).pathname === entriesPath
}

export function watchWrites(page: Page) {
  const writes: EntryCommand[][] = []
  page.on('request', request => {
    if (isEntryWrite(request)) writes.push((request.postDataJSON() as { commands: EntryCommand[] }).commands)
  })
  return writes
}

export async function drop(page: Page, drag: Gesture) {
  const [response] = await Promise.all([
    page.waitForResponse(response => isEntryWrite(response.request())),
    drag.release(),
  ])
  expect(response.ok()).toBe(true)
  await response.finished()
  await expect(preview(page)).toBeHidden()
}
