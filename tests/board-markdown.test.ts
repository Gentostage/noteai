import { expect, it } from 'vitest'
import { boardMarkdown } from '../shared/board-markdown'

it('считает галочки в списках и собирает вложения в порядке описания', () => {
  const body = [
    '1. [x] Сверить размеры ![[Размеры.pdf]]',
    '   - [ ] Подогнать раму',
    '   - [X] Собрать крепления',
    '',
    '> * [ ] Завернуть оттиск ![[Оттиск.png]]',
    '',
    '![[Рама.jpg]]',
  ].join('\r\n')

  expect(boardMarkdown(body)).toEqual({
    checklist: { done: 2, total: 4 }, attachments: ['Размеры.pdf', 'Оттиск.png', 'Рама.jpg'],
  })
})

it('пропускает примеры в коде, экранированные маркеры и внешние изображения', () => {
  const body = [
    '~~~md',
    '- [x] В примере ![[Демонстрация.png]]',
    '~~~',
    '',
    '    - [x] Блок с отступом ![[Отступ.jpg]]',
    '',
    'Подпись `- [x] ![[Схема.svg]]`.',
    '',
    '- \\[x] Экранированный маркер \\![[Эскиз.png]]',
    '',
    '![Снимок](https://example.test/photo.jpg)',
  ].join('\n')

  expect(boardMarkdown(body)).toEqual({ checklist: null, attachments: [] })
})
