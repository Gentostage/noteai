import { describe, expect, it } from 'vitest'
import { widgetPalette } from '../shared/widget-palette'
import { widgetAccents, widgetBackgrounds } from '../shared/widgets'

type RGB = [number, number, number]

function rgb(hex: string): RGB {
  return [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16) / 255) as RGB
}

function luminance(color: RGB) {
  const [red, green, blue] = color.map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
  return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!
}

function contrast(first: RGB, second: RGB) {
  const a = luminance(first) + 0.05
  const b = luminance(second) + 0.05
  return Math.max(a, b) / Math.min(a, b)
}

for (const theme of ['light', 'dark'] as const) {
  describe(`Контраст виджетов · ${theme}`, () => {
    it.each(widgetBackgrounds)('%s', (background) => {
      const colors = widgetPalette[theme][background]
      const from = rgb(colors.from)
      const to = rgb(colors.to)
      const surfaces = [rgb(colors.pattern)]
      for (let percent = 0; percent <= 100; percent++) {
        const fraction = percent / 100
        surfaces.push(from.map((channel, index) => channel * (1 - fraction) + to[index]! * fraction) as RGB)
      }
      for (const color of [colors.text, colors.muted, ...widgetAccents.map(accent => colors.accents[accent])]) {
        expect(Math.min(...surfaces.map(surface => contrast(rgb(color), surface))), color).toBeGreaterThanOrEqual(4.5)
      }
    })
  })
}
