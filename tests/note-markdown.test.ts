import { describe, expect, it } from 'vitest'
import type { VNode } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { notePreviewText, renderNoteMarkdown } from '../app/utils/noteMarkdown'

describe('Отображение Markdown в памяти', () => {
  it('скрывает только превью, целиком совпавшее с названием после разбора разметки', () => {
    expect(notePreviewText('# **План встречи**', 'План   встречи')).toBe('')
    expect(notePreviewText('План встречи', 'План встречи')).toBe('')
    expect(notePreviewText('План встречи\nОбсуждение', 'План встречи')).toBe('План встречи · Обсуждение')
  })

  it('в списке показывает подписи без маркеров и адресов', () => {
    expect(notePreviewText('# Список\r\n\n- [x] **Дело**\n- [Адрес](https://example.invalid)')).toBe('Список · Дело · Адрес')
  })

  it('показывает заголовки, абзацы, жирный текст, списки и состояния галочек', async () => {
    const html = await renderToString(renderNoteMarkdown([
      '# Заголовок',
      'Первый абзац с **жирным текстом**.',
      'Вторая строка.',
      '',
      '## Подзаголовок ##',
      '- Пункт',
      '- [ ] Нужно сделать',
      '- [x] Готово',
      '3. Третий',
      '4. Четвёртый',
    ].join('\r\n')))

    expect(html).toMatch(/<h1[^>]*>Заголовок<\/h1>/)
    expect(html).toMatch(/<h2[^>]*>Подзаголовок<\/h2>/)
    expect(html).toMatch(/<p[^>]*>Первый абзац с <strong[^>]*>жирным текстом<\/strong>\.\nВторая строка\.<\/p>/)
    expect(html).toMatch(/<ul[^>]*><li[^>]*>Пункт<\/li>/)
    expect(html).toMatch(/<input type="checkbox" disabled aria-label="[^"]+"[^>]*>Нужно сделать/)
    expect(html).toMatch(/<input type="checkbox" disabled checked[^>]*>Готово/)
    expect(html).toMatch(/<ol start="3"[^>]*><li[^>]*>Третий<\/li><li[^>]*>Четвёртый<\/li><\/ol>/)
  })

  it('открывает безопасную ссылку отдельно и сохраняет обработку клика на самой ссылке', async () => {
    const view = renderNoteMarkdown('[Ссылка](https://example.org/?a=1&b=2)')
    expect(await renderToString(view)).toContain('href="https://example.org/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer"')

    const [paragraph] = view.children as VNode[]
    const [link] = paragraph!.children as VNode[]
    const click = new Event('click', { bubbles: true, cancelable: true })
    link!.props!.onClick(click)
    expect(click.cancelBubble).toBe(true)
    expect(click.defaultPrevented).toBe(false)
  })

  it('экранирует HTML и сохраняет синтаксис изображений и опасных ссылок как текст', async () => {
    const html = await renderToString(renderNoteMarkdown([
      '<script>alert(1)</script><img src="https://example.org/pixel" onerror="alert(1)">',
      '<a href="javascript:alert(1)" onclick="alert(1)">Сырой HTML</a>',
      '![пиксель](https://example.org/pixel)',
      '[скрипт](JaVaScRiPt:alert%281%29)',
      '[обфускация](java&#x09;script:alert%281%29)',
      '[data](data:text/html;base64,PHNjcmlwdD4=)',
      '[file](file:///etc/hosts)',
      '[без протокола](//example.org/pixel)',
    ].join('\n')))

    expect(html).not.toMatch(/<(?:script|img|a)\b/)
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('&lt;img src=&quot;https://example.org/pixel&quot;')
    expect(html).toContain('![пиксель](https://example.org/pixel)')
    expect(html).toContain('[скрипт](JaVaScRiPt:alert%281%29)')
    expect(html).toContain('[обфускация](java&amp;#x09;script:alert%281%29)')
  })

  it('сохраняет длинную строку с незакрытыми ссылками и маркерами', async () => {
    const text = ('['.repeat(50_000) + '[x](https://example.org/'.repeat(2_100)).slice(0, 100_000)
    const html = await renderToString(renderNoteMarkdown(text))

    expect(html).toContain(text)
    expect(html).not.toContain('<a ')
  })
})
