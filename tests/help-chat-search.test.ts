import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import { readHelp } from '../server/assistant/help-search'
import { callTool } from '../server/assistant/tools'
import { readHelpContent } from '../server/help/content'
import type { RoadmapFeature } from '../shared/help'

const questions = [
  ['Как начать новый чат, чтобы уменьшить контекст?', 'chat', 'Как начать новую переписку'],
  ['Как отправить одно сообщение в несколько разделов?', 'chat', 'Несколько тем в одном сообщении'],
  ['Как продиктовать сообщение вместо набора?', 'photo', 'Как продиктовать сообщение'],
  ['Как записывать данные по фотографии чека?', 'photo', 'Как записать данные с фото'],
  ['Как перенести выписку с фотографий в таблицу?', 'photo', 'Как перенести выписку'],
  ['Как изменить ширину левой панели?', 'home', 'Как настроить боковую панель'],
  ['Где найти просроченные дела всех разделов?', 'home', 'Что видно на Главной'],
  ['Как открыть общий поиск через Ctrl+K?', 'search', 'Как открыть поиск'],
  ['Какие данные можно найти через общий поиск?', 'search', 'По каким данным ищет общий поиск'],
  ['Как отфильтровать записи и посмотреть итог?', 'tables', 'Как отобрать записи и посмотреть итог'],
  ['Можно ли перенести данные из CSV?', 'tables', 'Как перенести данные из CSV'],
  ['Как поменять ширину виджета в обзоре?', 'cards', 'Как изменить порядок и ширину'],
  ['Как получить одно число из нескольких показателей на карточке?', 'cards', 'Как получить число из нескольких показателей'],
  ['Как сохранить заказ и все его вложенные строки?', 'parts', 'Как сохранить заказ и все строки'],
  ['Где увидеть подстроки в окне записи?', 'parts', 'Как показать строки в окне записи'],
  ['Как поставить цель не больше 8 часов в неделю?', 'goals', 'Как поставить цель'],
  ['Как сравнить равные части текущего и прошлого периода?', 'goals', 'Как сравнить периоды'],
  ['Как запланировать встречу на завтра в календаре?', 'planner', 'Как запланировать дело'],
  ['Что будет с подзаписями при переносе встречи?', 'planner', 'Как устроены подзаписи и перенос'],
  ['Когда быстрая заметка уйдет в архив?', 'quick', 'Когда заметка уйдёт в архив'],
  ['Как сделать черновик заметкой без срока?', 'quick', 'Как оставить заметку без срока'],
  ['Как получать пуши, если NoteAI закрыт?', 'remind', 'Как получать уведомления при закрытом NoteAI'],
  ['Как завести канбан с колонками?', 'boards', 'Как создать доску и колонки'],
  ['Как перетащить карточку в другую колонку доски?', 'boards', 'Как добавить и перенести карточку'],
  ['Где закрепить важную заметку в блокноте?', 'notes', 'Как закрепить важное'],
  ['Как сравнить прошлые версии текста и вернуть нужную?', 'editor', 'Как сравнить и вернуть прежний текст'],
  ['Как найти слово внутри открытой заметки?', 'editor', 'Как найти слово в заметке'],
  ['Как приложить PDF к карточке как вложение?', 'files', 'Как прикрепить файл'],
  ['Как отключить правило о моих предпочтениях?', 'memory', 'Как изменить память в чате'],
  ['Где посмотреть историю правок и отменить ручное изменение?', 'journal', 'Как увидеть и отменить ручную правку'],
  ['Сколько стоил один ход помощника?', 'costs', 'Как узнать цену одного хода'],
  ['Как вернуть данные после загрузки архива?', 'data', 'Как вернуть данные до замены'],
  ['Как скачать бэкап со всеми записями?', 'data', 'Как скачать данные'],
  ['Где поменять часовой пояс в профиле?', 'account', 'Как изменить настройки'],
  ['Как подключить Codex только для чтения?', 'agents', 'Как создать ключ и подключить Claude Code или Codex'],
  ['Где посмотреть, что изменил агент?', 'agents', 'Как посмотреть, что изменил агент, и отменить правку'],
] as const

it.each(questions)('находит нужный раздел справки для вопроса «%s»', (question, slug, heading) => {
  const result = readHelp(question)
  expect(result).toHaveProperty('sections')
  if (!('sections' in result)) throw new Error('В справке нет совпадений')
  expect(result.sections).toContainEqual(expect.objectContaining({ heading, target: { kind: 'help', id: slug, open: false } }))
  expect(result.sections.length).toBeLessThanOrEqual(2)
  expect(result.roadmap?.features.length ?? 0).toBeLessThanOrEqual(3)
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(2500)
})

it.each([
  ['Когда появится импорт из Obsidian?', 'Импорт Obsidian и папка заметок'],
  ['Намечен импорт Excel?', 'Импорт CSV и Excel'],
  ['Можно ли импортировать таблицу из CSV? Если нет, как перенести несколько строк?', 'Импорт CSV и Excel'],
  ['Появится ли календарь активности?', 'Календарь активности'],
])('подтверждает статус по карте для вопроса «%s»', (question, title) => {
  const result = readHelp(question)
  const { description, status } = readHelpContent().roadmap.features.find(item => item.title === title)!
  expect(result).toMatchObject({ roadmap: {
    target: { kind: 'roadmap', id: 'roadmap', open: false },
    features: expect.arrayContaining([{ title, description, status }]),
  } })
})

it('находит запланированный импорт CSV и способ переноса данных из справки', () => {
  const result = readHelp('Можно ли импортировать CSV? Если нет, покажи обходной путь.')
  expect(result).toHaveProperty('sections', expect.arrayContaining([expect.objectContaining({
    heading: 'Как перенести данные из CSV', text: expect.stringContaining('Импорт CSV пока недоступен'),
  })]))
  expect(result).toHaveProperty('roadmap.features', expect.arrayContaining([
    expect.objectContaining({ title: 'Импорт CSV и Excel', status: 'next' }),
  ]))
})

it('выбирает три ближайших плана и три последние готовые задачи', () => {
  const items: [string, RoadmapFeature['status'], string?][] = [
    ['Первое в планах', 'next'],
    ['Давнее', 'done', '2026-12-29'],
    ['Первое в работе', 'now'],
    ['Первое за день', 'done', '2026-12-31'],
    ['Второе в планах', 'next'],
    ['Самое новое', 'done', '2027-01-01'],
    ['Второе в работе', 'now'],
    ['Второе за день', 'done', '2026-12-31'],
  ]
  const features = items.map(([title, status, date], index) => ({
    id: `feature-${index}`, title, description: 'Описание задачи.', status, date, topics: [],
  }))
  const source = { articles: readHelpContent().articles, roadmap: { features } }
  const plans = readHelp('Что в планах?', source)
  const recent = readHelp('Что нового?', source)
  expect(plans).toHaveProperty('sections', [])
  expect(plans).toHaveProperty('roadmap.features', [
    { title: 'Первое в работе', description: 'Описание задачи.', status: 'now' },
    { title: 'Второе в работе', description: 'Описание задачи.', status: 'now' },
    { title: 'Первое в планах', description: 'Описание задачи.', status: 'next' },
  ])
  expect(recent).toHaveProperty('sections', [])
  expect(recent).toHaveProperty('roadmap.features', [
    { title: 'Самое новое', description: 'Описание задачи.', status: 'done' },
    { title: 'Первое за день', description: 'Описание задачи.', status: 'done' },
    { title: 'Второе за день', description: 'Описание задачи.', status: 'done' },
  ])
})

it('ищет июнь в текстах карты и справки', () => {
  const feature: RoadmapFeature = { id: 'june', title: 'Обзор за июнь', description: 'Сводка данных.', status: 'next', topics: ['cards'] }
  const article = readHelpContent().articles.find(({ slug }) => slug === 'cards')!
  const result = readHelp('Июнь', {
    articles: [{ ...article, sections: [{ heading: 'Июнь', text: 'Откройте нужный обзор.' }] }],
    roadmap: { features: [feature] },
  })
  expect(result).toHaveProperty('sections', [expect.objectContaining({ heading: 'Июнь' })])
  expect(result).toHaveProperty('roadmap.features', [{ title: feature.title, description: feature.description, status: feature.status }])
})

it('показывает только заголовки при отсутствии совпадений', () => {
  const result = readHelp('Квазары и спектральная астрономия')
  expect(result).toEqual({ topics: expect.arrayContaining(['Чат', 'Доски', 'Память']) })
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(600)
})

it('соблюдает предел UTF-8 даже при длинном тексте с символами JSON', () => {
  const { articles, roadmap } = readHelpContent()
  const text = 'Настройка обзора «📊» внутри "кавычек" и \\пример\\.\n\n'.repeat(100)
  const result = readHelp('настройка обзора', {
    articles: [{ ...articles.find(({ slug }) => slug === 'cards')!, sections: [{ heading: 'Настройка обзора', text }, { heading: 'Обзор', text }] }],
    roadmap: { features: [{ ...roadmap.features[0]!, title: 'Настройка обзора', description: text }] },
  })
  expect(result).toMatchObject({ sections: [expect.objectContaining({ text: expect.any(String) }), expect.objectContaining({ text: expect.any(String) })] })
  expect(result).toHaveProperty('roadmap.features', [{
    title: 'Настройка обзора', description: expect.stringMatching(/…$/), status: roadmap.features[0]!.status,
  }])
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(2500)
  expect(JSON.stringify(result)).not.toContain('\\ud83d')
})

it('проверяет аргументы и читает справку без обращения к пулу', async () => {
  const context = { pool: {} as Pool, clientId: 'help-test', source: 'Справка', now: new Date(), scope: { chatId: '', sectionId: null } }
  const call = (query: string) => callTool({ id: 'help-test', name: 'readHelp', arguments: JSON.stringify({ query }) }, context)
  await expect(call('  ')).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(call('я'.repeat(301))).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(call('Как устроены доски?')).resolves.toMatchObject({ changed: false, result: { sections: expect.any(Array) } })
})
