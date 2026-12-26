import { describe, expect, it } from 'vitest'
import { h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { renderNoteMarkdown, renderPhoneText } from '../app/utils/noteMarkdown'
import { quickNoteDaysLeft } from '../app/utils/quickNote'

describe('Отображение телефонов в заметках', () => {
  it('сохраняет вид номера в тексте и оставляет в tel только цифры и ведущий плюс', async () => {
    const text = 'Проверка +1 (202) 555‑0142, резерв (202) 555-0188.'
    const html = await renderToString(h('span', renderPhoneText(text)))

    expect(html).toMatch(/href="tel:\+12025550142"[^>]*>\+1 \(202\) 555‑0142<\/a>/)
    expect(html).toMatch(/href="tel:2025550188"[^>]*>\(202\) 555-0188<\/a>/)
  })

  it('оставляет короткие числа, даты и номера внутри слов и адресов обычным текстом', async () => {
    const text = 'Проверка 42, 2026-03-28, код12025550142, https://example.invalid/12025550142.'
    const html = await renderToString(h('span', renderPhoneText(text)))

    expect(html).toBe('<span>' + text + '</span>')
  })

  it('добавляет телефоны в Markdown только по запросу и сохраняет обычные ссылки', async () => {
    const text = [
      '- [ ] Позвонить **+1 202 555 0142**',
      '[+1 202 555 0188](https://example.invalid/)',
      '[Проверка](tel:+12025550142)',
    ].join('\n')
    const defaultHtml = await renderToString(renderNoteMarkdown(text))
    const html = await renderToString(renderNoteMarkdown(text, true))

    expect(defaultHtml).not.toContain('href="tel:')
    expect(html).toMatch(/<strong[^>]*><a href="tel:\+12025550142"/)
    expect(html).toMatch(/href="https:\/\/example\.invalid\/"[^>]*>\+1 202 555 0188<\/a>/)
    expect(html).toContain('[Проверка](tel:+12025550142)')
    expect(html.match(/href="tel:/g)).toHaveLength(1)
  })

  it('останавливает всплытие клика по номеру и сохраняет действие ссылки', () => {
    const [link] = renderPhoneText('+12025550142')
    const click = new Event('click', { bubbles: true, cancelable: true })

    expect(typeof link).toBe('object')
    if (link && typeof link !== 'string') link.props?.onClick(click)

    expect(click.cancelBubble).toBe(true)
    expect(click.defaultPrevented).toBe(false)
  })
})

describe('Остаток срока быстрой заметки', () => {
  it('возвращает 0 для бессрочной и для истёкшей заметки', () => {
    const now = new Date('2026-12-26T20:30:00Z')
    expect(quickNoteDaysLeft(null, 'Europe/Moscow', now)).toBe(0)
    expect(quickNoteDaysLeft('2026-12-26T20:30:00Z', 'Europe/Moscow', now)).toBe(0)
    expect(quickNoteDaysLeft('2026-12-26T20:29:00Z', 'Europe/Moscow', now)).toBe(0)
  })

  it('округляет остаток вверх через полночь пользователя', () => {
    const now = new Date('2026-12-26T20:30:00Z')
    expect(quickNoteDaysLeft('2026-12-26T21:00:00Z', 'Europe/Moscow', now)).toBe(1)
    expect(quickNoteDaysLeft('2026-12-27T20:30:00Z', 'Europe/Moscow', now)).toBe(1)
    expect(quickNoteDaysLeft('2026-12-27T20:30:01Z', 'Europe/Moscow', now)).toBe(2)
  })

  it('считает сутки по местным часам при переводе времени', () => {
    const spring = new Date('2026-03-28T11:00:00Z')
    const autumn = new Date('2026-10-24T10:00:00Z')

    expect(quickNoteDaysLeft('2026-03-29T10:00:00Z', 'Europe/Berlin', spring)).toBe(1)
    expect(quickNoteDaysLeft('2026-03-29T10:01:00Z', 'Europe/Berlin', spring)).toBe(2)
    expect(quickNoteDaysLeft('2026-10-25T11:00:00Z', 'Europe/Berlin', autumn)).toBe(1)
  })
})
