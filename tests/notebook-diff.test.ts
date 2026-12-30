import { describe, expect, it } from 'vitest'
import { diffNotebook } from '../app/utils/notebook-diff'
import { previewNotebookDiff, type NotebookDiffPart } from '../app/utils/notebook-diff-preview'

function reconstruct(parts: NotebookDiffPart[], skip: 'added' | 'removed') {
  return parts.filter(part => part.kind !== skip).map(part => part.text).join('')
}

describe('Отличия версий заметки', () => {
  it('показывает первую версию без подсветки и сохраняет исходный текст', () => {
    const input = { title: 'Пробный заголовок', body: 'Первая строка\n\n  строка с отступом\n', previous: null }
    expect(diffNotebook(input)).toEqual({
      title: [{ kind: 'same', text: input.title }],
      body: [{ kind: 'same', text: input.body }],
    })
  })

  it('уточняет замену русских слов рядом с добавленной строкой', () => {
    const previous = {
      title: 'Каталог весной',
      body: 'Вводная.\nНомер рисунка ставить автоматически.\nСводка.\n',
    }
    const title = 'Каталог осенью'
    const body = 'Вводная.\nНомер рисунка ставить вручную.\nСверить с оригиналом.\nСводка.\n'
    const result = diffNotebook({ title, body, previous })
    expect(result.title).toEqual(expect.arrayContaining([
      { kind: 'removed', text: 'весной' }, { kind: 'added', text: 'осенью' },
    ]))
    expect(result.body).toEqual(expect.arrayContaining([
      { kind: 'removed', text: 'автоматически' }, { kind: 'added', text: 'вручную' },
      { kind: 'added', text: 'Сверить с оригиналом.\n' },
    ]))
    expect(reconstruct(result.title, 'added')).toBe(previous.title)
    expect(reconstruct(result.title, 'removed')).toBe(title)
    expect(reconstruct(result.body, 'added')).toBe(previous.body)
    expect(reconstruct(result.body, 'removed')).toBe(body)
  })

  it('выводит общие заголовки Lezer, сохраняя исходные строки в отличиях', () => {
    const title = 'Черновик'
    const previous = {
      title, body: '# Введение\n\nНачало старое.\n\nИтоги\n-----\n\n```sh\n# Комментарий\n```\n',
    }
    const body = previous.body.replace('старое', 'новое')
    const parts = diffNotebook({ title, body, previous }).body
    expect(parts.flatMap(part => part.heading ? [part.heading] : [])).toEqual([
      { level: 1, label: 'Введение' }, { level: 2, label: 'Итоги' },
    ])
    expect(reconstruct(parts, 'added')).toBe(previous.body)
    expect(reconstruct(parts, 'removed')).toBe(body)
  })

  it('сохраняет разметку при изменении заголовка или его контекста', () => {
    const title = 'Черновик'
    const previous = { title, body: '# Старый заголовок\n\n```md\n# Закрытый заголовок\n```\n' }
    const body = '# Новый заголовок\n\n# Закрытый заголовок\n'
    const parts = diffNotebook({ title, body, previous }).body
    expect(parts.some(part => part.heading)).toBe(false)
    expect(reconstruct(parts, 'added')).toBe(previous.body)
    expect(reconstruct(parts, 'removed')).toBe(body)
  })

  it('сохраняет разные переносы, пробелы, эмодзи и исходную разметку', () => {
    const title = ''
    const previous = { title, body: 'a  b\r\n\r\nТест 🧪\n<i>Текст</i>\n' }
    const body = 'a b\r\nТест ⚙️\n<i>Текст</i>'
    const parts = diffNotebook({ title, body, previous }).body
    expect(reconstruct(parts, 'added')).toBe(previous.body)
    expect(reconstruct(parts, 'removed')).toBe(body)
  })

  it('сохраняет краткие отличия в почти одинаковых заметках предельной длины', () => {
    const title = 'Черновик'
    const same = 'строка\n'.repeat(7_140)
    const previous = { title, body: same + 'Задан старый источник.\n' + same }
    const body = same + 'Задан новый источник.\n' + same
    expect(Math.max(previous.body.length, body.length)).toBeLessThanOrEqual(100_000)
    const parts = diffNotebook({ title, body, previous }).body
    expect(parts).toEqual(expect.arrayContaining([
      { kind: 'removed', text: 'старый' }, { kind: 'added', text: 'новый' },
    ]))
    expect(reconstruct(parts, 'added')).toBe(previous.body)
    expect(reconstruct(parts, 'removed')).toBe(body)
  })

  it('возвращает несколько построчных фрагментов для сильно разных заметок', () => {
    const title = 'Черновик'
    const start = 'Начало\n'
    const end = 'Конец'
    const oldText = 'старое\n'.repeat(14_284)
    const newText = 'новое!\n'.repeat(14_284)
    const input = { title, previous: { title, body: start + oldText + end }, body: start + newText + end }
    expect(input.body).toHaveLength(100_000)
    const parts: NotebookDiffPart[] = [
      { kind: 'same', text: start }, { kind: 'removed', text: oldText },
      { kind: 'added', text: newText }, { kind: 'same', text: end },
    ]
    expect(diffNotebook(input).body).toEqual(parts)
    expect(previewNotebookDiff(input).body).toEqual(parts)
  })

  it('не создаёт тысячи фрагментов для одной длинной строки', () => {
    const title = 'Черновик'
    const previous = { title, body: 'пусто '.repeat(16_666) }
    const body = 'полно '.repeat(16_666)
    const parts = diffNotebook({ title, body, previous }).body
    expect(parts).toEqual([{ kind: 'removed', text: previous.body }, { kind: 'added', text: body }])
  })
})
