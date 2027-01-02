import { describe, expect, it } from 'vitest'
import type { entries } from '../server/db/schema'
import { plannerMarkdown, quickMarkdown } from '../server/export/markdown'
import { ExportPaths } from '../server/export/paths'

type Entry = typeof entries.$inferSelect

function entry(patch: Partial<Entry> = {}): Entry {
  const at = '2026-03-28T20:00:00Z'
  return {
    id: '00000000-0000-4000-8000-000000000001',
    area: 'planner',
    folder: false,
    pinned: false,
    template: false,
    editedAt: null,
    parentId: null,
    position: 1,
    title: '',
    body: '',
    related: [],
    tags: [],
    important: false,
    dueDate: null,
    shelvedAt: null,
    color: null,
    labelSectionId: null,
    done: null,
    doneAt: null,
    startDate: null,
    endDate: null,
    startAt: null,
    endAt: null,
    reminder: null,
    reminderVersion: 1, reminderSetAt: null,
    expiresAt: null,
    checkedLines: null,
    clearedAt: null,
    version: 1,
    archived: false,
    createdBy: 'user',
    createdAt: at,
    updatedAt: at,
    ...patch,
  }
}

describe('Пути экспорта', () => {
  it('нумерует совпадения файлов и папок с учётом регистра и нормализации', () => {
    const paths = new ExportPaths()
    expect(paths.allocate('Заметки', 'Е\u0308лка.md')).toBe('Заметки/Ёлка.md')
    expect(paths.allocate('Заметки', 'ёлка', '.md')).toBe('Заметки/ёлка (2).md')
    expect(paths.allocate('заметки', 'ЁЛКА', '.md')).toBe('заметки/ЁЛКА (3).md')
    expect(paths.allocate('Заметки/Другое', 'ёлка', '.md')).toBe('Заметки/Другое/ёлка.md')
  })

  it('очищает заголовки и отклоняет пути с выходом из архива', () => {
    const paths = new ExportPaths()
    expect(paths.allocate('Заметки', 'aux.txt', '.md')).toBe('Заметки/_aux.txt.md')
    expect(paths.allocate('Заметки', 'COM¹...')).toBe('Заметки/_COM¹')
    expect(paths.allocate('Заметки', '...')).toBe('Заметки/Без названия')
    expect(paths.allocate('Заметки', '../План\\день:<>"|?* \t. ')).toBe('Заметки/.._План_день_______ _')
    for (const parent of ['../Заметки', '/Заметки', 'Заметки/..', 'Заметки\\..', 'Заметки//Другое']) {
      expect(() => paths.allocate(parent, 'Пример', '.md')).toThrow('Недопустимый путь экспорта.')
    }
  })

  it('сохраняет безопасные имена и расширения вложений', () => {
    const paths = new ExportPaths()
    expect(paths.file('Файлы', 'Схема .PNG')).toBe('Файлы/Схема .PNG')
    expect(paths.file('Файлы', 'Архив.tar.gz')).toBe('Файлы/Архив.tar.gz')
    expect(paths.file('Файлы', 'архив.tar.GZ')).toBe('Файлы/архив.tar (2).GZ')
    expect(paths.file('Файлы', '.профиль')).toBe('Файлы/.профиль')
    expect(paths.file('Файлы', 'cOn.Out')).toBe('Файлы/_cOn.Out')
  })

  it('оставляет место для файлов внутри пяти длинных папок и для суффиксов', () => {
    const paths = new ExportPaths()
    let parent = paths.allocate('', 'Заметки')
    for (let level = 0; level < 5; level++) {
      parent = paths.allocate(parent, 'длинное название 📝 '.repeat(15))
    }
    const title = 'З'.repeat(300)
    const first = paths.allocate(parent, title, '.md')
    const second = paths.allocate(parent, title.toLowerCase(), '.md')
    expect(first).toHaveLength(240)
    expect(second).toHaveLength(240)
    expect(second).toMatch(/ \(2\)\.md$/u)
    const attachment = paths.file('Файлы', '📝'.repeat(200) + '.png')
    const name = attachment.split('/').at(-1)!
    expect(name.length).toBeLessThanOrEqual(200)
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255)
    expect(Buffer.from(name).toString('utf8')).toBe(name)
    expect(name.endsWith('.png')).toBe(true)
  })
})

describe('Markdown экспорта', () => {
  it('пишет даты целиком и сохраняет исходное тело записи', () => {
    const item = entry({
      startDate: '2026-03-28',
      endDate: '2026-03-29',
      done: false,
      body: '# Запись\r\n\r\n![[схема.png]] и [[Планы]]  \r\n',
    })
    expect(plannerMarkdown(item, 'Europe/Berlin')).toBe(
      '---\nstartDate: "2026-03-28"\nendDate: "2026-03-29"\ndone: false\n---\n\n' + item.body,
    )
  })

  it('выводит время с локальными смещениями по обе стороны перехода на летнее время', () => {
    const item = entry({
      startAt: '2026-03-28 22:30:25.123+00',
      endAt: '2026-03-29 04:30:00+00',
      done: true,
      doneAt: '2026-03-29 04:35:00+00',
    })
    expect(plannerMarkdown(item, 'Europe/Berlin')).toBe(
      '---\nstartAt: "2026-03-28T23:30:25.123+01:00"\nendAt: "2026-03-29T06:30:00+02:00"\n'
      + 'done: true\ndoneAt: "2026-03-29T06:35:00+02:00"\n---\n',
    )
  })

  it('дополняет шапку, сохраняя её ключи, комментарии, BOM и CRLF', () => {
    const original = '# Комментарий\r\ntitle: "Моя запись"\r\ntags:\r\n  - планы\r\ndone: true\r\n---\r\n\nТекст'
    const item = entry({ body: '\uFEFF---\r\n' + original, done: false, startDate: '2026-03-29' })
    expect(plannerMarkdown(item, 'Europe/Moscow')).toBe('\uFEFF---\r\nstartDate: "2026-03-29"\r\n' + original)
    expect(plannerMarkdown(entry({ body: '---\ntags: [планы, тест]\n---', done: true }), 'UTC'))
      .toBe('---\ndone: true\ntags: [планы, тест]\n---')
  })

  it('добавляет важность и названия тегов с безопасным представлением в YAML', () => {
    const item = entry({ body: 'Текст события', important: true })
    expect(plannerMarkdown(item, 'UTC', ['Рисунок: "контур"', 'Лист #1']))
      .toBe('---\nimportant: true\ntags: ["Рисунок: \\"контур\\"","Лист #1"]\n---\n\nТекст события')
    const header = '---\ntags: [планы]\nimportant: false\n---\n'
    expect(plannerMarkdown({ ...item, body: header + item.body }, 'UTC', ['Разметка'])).toBe(header + item.body)
  })

  it.each([
    '---\ntitle: Пример\n\nТекст',
    '---\ntags: [планы\n---\nТекст',
    '---\n- верхнеуровневый список\n---\nТекст',
    '---\n"done": true\n---\nТекст',
    '---\nмета:\n  done: true\n---\nТекст',
    '---\ntitle: Первый\ntitle: Второй\n---\nТекст',
  ])('оставляет без изменений шапку, которую нельзя надёжно дополнить (%j)', (body) => {
    expect(plannerMarkdown(entry({ body, done: false }), 'Europe/Moscow')).toBe(body)
  })

  it('сохраняет тело записи, если данных для шапки нет', () => {
    const body = 'Вариант\r\n\r\n---\n\n'
    expect(plannerMarkdown(entry({ body }), 'UTC')).toBe(body)
  })

  it('формирует блок быстрой заметки с заголовком и отмеченными строками', () => {
    expect(quickMarkdown(entry({
      title: 'План',
      body: '  Проверить\r\n\r\n  [[Запись]]\r\n',
      checkedLines: [1],
    }))).toBe('## План\n\n- [ ] Проверить\n- [x] [[Запись]]')
    expect(quickMarkdown(entry({ body: 'Одна **строка**  \n' }))).toBe('Одна **строка**  \n')
  })
})
