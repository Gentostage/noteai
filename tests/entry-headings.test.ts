import { expect, it } from 'vitest'
import { entryLinkExcerpt, entryTokens } from '../shared/entry-links'
import { entryHeadingPreview, entryTitleFrom, findEntryHeading, readEntryHeadings } from '../shared/entry-headings'

it('читает заголовки Lezer, считает позиции в UTF-16 с переносами LF и пропускает код', () => {
  const body = [
    '🔸 Образец',
    '## **Макет** и ==цвет== [[Заметка|подпись]] ![[Лист.png]]',
    '~~~text\n# Только пример\n~~~',
    '> [!tip] Совет\n> ### [Детали](https://example.invalid "описание")',
    'Строка с `#` и ~~правкой~~\n==========================',
  ].join('\n\n')
  expect(readEntryHeadings(body.replaceAll('\n', '\r\n'))).toEqual([
    { from: body.indexOf('## **'), to: body.indexOf('\n\n~~~'), level: 2, label: 'Макет и цвет подпись Лист.png' },
    { from: body.indexOf('### ['), to: body.indexOf('\n\nСтрока'), level: 3, label: 'Детали' },
    { from: body.indexOf('Строка'), to: body.length, level: 1, label: 'Строка с # и правкой' },
  ])
})

it('находит первое совпадение заголовка без лишних пробелов и регистра', () => {
  const body = '# **Схема**  Сборки\nНачало\n\n## схема сборки\nПовтор'
  const headings = readEntryHeadings(body)
  expect(findEntryHeading(headings, '  сХеМа\u00a0  сБоРкИ  ')).toBe(headings[0])
  expect(findEntryHeading(headings, 'Схема разборки')).toBeUndefined()
})

it('берёт название для вынесения из первого заголовка или непустой строки без разметки', () => {
  const body = '## ==Лист== [[Образец|эскиза]]\nТекст'
  expect(entryTitleFrom('**Вступление**\n\n' + body)).toEqual({ title: 'Вступление' })
  expect(entryTitleFrom(body)).toEqual({ title: 'Лист эскиза', heading: readEntryHeadings(body)[0] })
  expect(entryTitleFrom('\n\n- [x] **Проверить** ![[схема.png]]\n- Дальше')).toEqual({ title: 'Проверить схема.png' })
})

it('даёт plain text выбранного раздела, включая вложенную выноску и имена вложений', () => {
  const body = [
    'Вступление',
    '# Макет',
    '> [!warning] **Сверить**',
    '> [[Лист|Разметка]] и ![[схема.png]]',
    '## Края',
    '- [ ] Сверить поля',
    '# Сборка',
    'Бумага',
  ].join('\n')
  expect(entryHeadingPreview(body, 'макет')).toEqual({
    heading: readEntryHeadings(body)[0],
    text: 'Макет\nСверить\nРазметка и схема.png\nКрая\nСверить поля',
  })
  expect(entryHeadingPreview(body, 'Нет раздела')).toMatchObject({ heading: undefined, text: expect.stringMatching(/^Вступление\n/u) })
})

it('ограничивает превью восемью строками и 600 знаками, сохраняя Unicode', () => {
  const rows = Array.from({ length: 10 }, (_, index) => `Строка ${index + 1}`)
  expect(entryHeadingPreview(rows.join('\r\n')).text).toBe(rows.slice(0, 8).join('\n'))
  expect(entryHeadingPreview('🌿'.repeat(601)).text).toBe('🌿'.repeat(600))
})

it('снимает экранирование разделителя подписи только в ячейке таблицы', () => {
  const links = '[[Лист\\|Край]] и [[Папка\\\\\\|Подпись\\|теста]]'
  const text = links + '\n\n| Имя |\n| --- |\n| ' + links + ' |'
  const tokens = entryTokens(text)
  expect(tokens.map(({ title, alias }) => [title, alias])).toEqual([
    ['Лист\\', 'Край'], ['Папка\\\\\\', 'Подпись\\|теста'],
    ['Лист', 'Край'], ['Папка\\', 'Подпись|теста'],
  ])
  expect(entryLinkExcerpt(text, [tokens[2]!.at])).toBe('Край и Подпись|теста')
  expect(entryHeadingPreview(text).text).toContain('Край и Подпись|теста')
  expect(entryTokens('| Имя | Дата |\n| --- | --- |\n| [[Лист\\\\|Край]] |')).toEqual([])
})
