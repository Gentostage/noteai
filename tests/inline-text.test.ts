import { describe, expect, it } from 'vitest'
import { renderToString } from 'vue/server-renderer'
import { renderInlineText } from '../app/utils/inlineText'
import { renderNoteMarkdown } from '../app/utils/noteMarkdown'

describe('Числа с пробелами в тексте', () => {
  it('сохраняет пробелы, дробь, знак и валюту внутри одного фрагмента', () => {
    const text = 'Заказ 12 500 ₽, резерв € 1 234,50, разница −2  560 и сбор 80 ₽.'
    const parts = renderInlineText(text)
    expect(parts.map(part => typeof part === 'string' ? part : part.children).join('')).toBe(text)
    expect(parts.flatMap(part => typeof part === 'string' ? [] : [part.children]))
      .toEqual(['12 500 ₽', '€ 1 234,50', '−2  560', '80 ₽'])
  })

  it('не объединяет строки и не выделяет числа внутри слов', () => {
    const text = 'код12 500шт, 12\n500, 700\n₽'
    expect(renderInlineText(text)).toEqual([text])
  })

  it('сохраняет оформление и ссылки на телефон рядом с суммой', async () => {
    const text = '**1 234 567 890 ₽** и +1 202 555 0142'
    const html = await renderToString(renderNoteMarkdown(text, true))
    expect(html).toMatch(/<strong[^>]*><span[^>]*>1 234 567 890 ₽<\/span><\/strong>/)
    expect(html.match(/href="tel:/g)).toHaveLength(1)
    expect(html).toContain('href="tel:+12025550142"')
  })
})
