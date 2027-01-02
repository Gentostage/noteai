import { expect, it } from 'vitest'
import { entryPhrase } from '../shared/entry-phrase'

const now = new Date('2027-01-08T08:15:00Z')
const moscow = 'Europe/Moscow'

it.each([
  ['сегодня', '2027-01-08'],
  ['завтра', '2027-01-09'],
  ['послезавтра', '2027-01-10'],
  ['в пятницу', '2027-01-15'],
  ['во вторник', '2027-01-12'],
  ['в среду', '2027-01-13'],
  ['воскресенье', '2027-01-10'],
  ['15 февраля', '2027-02-15'],
  ['15.02', '2027-02-15'],
  ['01.01', '2028-01-01'],
  ['8 января', '2027-01-08'],
  ['через 3 дня', '2027-01-11'],
  ['через неделю', '2027-01-15'],
])('разбирает «%s» как календарную дату', (phrase, date) => {
  const result = entryPhrase(`Проверить ${phrase}`, now, moscow)
  expect(result).toMatchObject({
    title: 'Проверить', body: '', startDate: date, parts: [{ from: 10, to: 10 + phrase.length, kind: 'date' }],
  })
  expect(result).not.toHaveProperty('startAt')
})

it('отличает ближайшую пятницу от пятницы следующей недели', () => {
  const monday = new Date('2027-01-04T08:15:00Z')
  expect(entryPhrase('Звонок в пятницу', monday, moscow).startDate).toBe('2027-01-08')
  expect(entryPhrase('Звонок в следующую пятницу', monday, moscow).startDate).toBe('2027-01-15')
})

it('сохраняет регистр, ё, эмодзи, границы в UTF-16 и тело с переносами', () => {
  const title = '🐈 Поговорить'
  const words = ['в следующую ПЯТНИЦУ', 'в 6 ВЕЧЕРА', 'на полтора часа', '!', '#Ёлки', '#Дом']
  const line = [title, ...words].join(' ')
  const body = 'Завтра в 10 #Ёлки\r\n  !   '
  const result = entryPhrase(`${line}\r\n${body}`, now, moscow)
  expect(result).toEqual({
    title,
    body,
    startAt: '2027-01-15T15:00:00.000Z',
    durationMinutes: 90,
    important: true,
    addTags: ['Ёлки', 'Дом'],
    parts: [
      { kind: 'date', label: 'Пятница, 15 января' },
      { kind: 'time', label: '18:00' },
      { kind: 'duration', label: '1 ч 30 мин' },
      { kind: 'important', label: 'Важное' },
      { kind: 'tag', label: '#Ёлки' },
      { kind: 'tag', label: '#Дом' },
    ].map((part, index) => {
      const word = words[index]!
      const from = line.indexOf(word)
      return { ...part, from, to: from + word.length }
    }),
  })
})

it.each([
  ['в 10', '2027-01-09T07:00:00.000Z', 'Завтра, 10:00'],
  ['в 10:30', '2027-01-09T07:30:00.000Z', 'Завтра, 10:30'],
  ['12:10', '2027-01-08T09:10:00.000Z', 'Сегодня, 12:10'],
  ['в 11:15', '2027-01-08T08:15:00.000Z', 'Сегодня, 11:15'],
])('показывает фактический день у «%s» без явной даты', (phrase, startAt, label) => {
  const result = entryPhrase(`Звонок ${phrase}`, now, moscow)
  expect(result).toEqual({ title: 'Звонок', body: '', startAt, parts: [{ from: 7, to: 7 + phrase.length, kind: 'time', label }] })
})

it('берёт местный день из переданного пояса и переносит относительный час за полночь с точностью до минуты', () => {
  const beforeMidnight = new Date('2027-01-08T04:20:49.512Z')
  const zone = 'America/New_York'
  expect(entryPhrase('Позвонить сегодня', beforeMidnight, zone).startDate).toBe('2027-01-07')
  expect(entryPhrase('Позвонить через час', beforeMidnight, zone)).toEqual({
    title: 'Позвонить',
    body: '',
    startAt: '2027-01-08T05:20:00.000Z',
    parts: [{ from: 10, to: 19, kind: 'time', label: 'Завтра, 00:20' }],
  })
})

it.each([
  ['с 14 до 16', '2027-01-08T11:00:00.000Z', 120, 'Сегодня, 14:00–16:00'],
  ['с 23:30 до 1:15', '2027-01-08T20:30:00.000Z', 105, 'Сегодня, 23:30–01:15'],
  ['с 23 до 24', '2027-01-08T20:00:00.000Z', 60, 'Сегодня, 23:00–24:00'],
])('разбирает «%s» как один интервал с абсолютной длительностью', (phrase, startAt, durationMinutes, label) => {
  expect(entryPhrase(`Работа ${phrase}`, now, moscow)).toEqual({
    title: 'Работа', body: '', startAt, durationMinutes, parts: [{ from: 7, to: 7 + phrase.length, kind: 'time', label }],
  })
})

it.each([
  ['на полчаса', 30],
  ['на полтора часа', 90],
  ['на 2 часа', 120],
  ['на 45 минут', 45],
])('применяет «%s» только при наличии времени начала', (phrase, durationMinutes) => {
  expect(entryPhrase(`Работа ${phrase} завтра в 10`, now, moscow)).toMatchObject({
    title: 'Работа', startAt: '2027-01-09T07:00:00.000Z', durationMinutes,
  })
  expect(entryPhrase(`Работа ${phrase} завтра`, now, moscow)).toMatchObject({
    title: `Работа ${phrase}`, startDate: '2027-01-09',
  })
  expect(entryPhrase(`Работа ${phrase}`, now, moscow)).toEqual({
    title: `Работа ${phrase}`, body: '', parts: [],
  })
})

it('оставляет отсутствующий местный час в названии и измеряет реальное время между часами интервала', () => {
  const beforeShift = new Date('2027-03-13T23:15:00Z')
  const zone = 'America/New_York'
  expect(entryPhrase('Созвон завтра в 2:30', beforeShift, zone)).toMatchObject({
    title: 'Созвон в 2:30', startDate: '2027-03-14', parts: [{ kind: 'date', label: 'Завтра' }],
  })
  expect(entryPhrase('Созвон завтра с 1:30 до 3:30', beforeShift, zone)).toMatchObject({
    title: 'Созвон', startAt: '2027-03-14T06:30:00.000Z', durationMinutes: 60,
  })
})

it.each([
  ['2027-11-07T05:10:00Z', '2027-11-07T05:30:00.000Z', 'Сегодня, 01:30'],
  ['2027-11-07T05:45:00Z', '2027-11-07T06:30:00.000Z', 'Сегодня, 01:30'],
  ['2027-11-07T06:05:00Z', '2027-11-07T06:30:00.000Z', 'Сегодня, 01:30'],
  ['2027-11-07T06:45:00Z', '2027-11-08T06:30:00.000Z', 'Завтра, 01:30'],
])('ищет ближайший ещё доступный момент при повторе местного часа (%s)', (at, startAt, label) => {
  const result = entryPhrase('Звонок в 1:30', new Date(at), 'America/New_York')
  expect(result).toMatchObject({ title: 'Звонок', startAt, parts: [{ kind: 'time', label }] })
})

it('находит конец интервала после выбранного начала в повторившемся часу', () => {
  const at = new Date('2027-11-07T05:30:00Z')
  expect(entryPhrase('Звонок с 1:15 до 1:45', at, 'America/New_York')).toMatchObject({
    title: 'Звонок', startAt: '2027-11-07T06:15:00.000Z', durationMinutes: 30,
  })
})

it.each([
  '30.02', '31 апреля', '29 февраля', '0 марта', '32.01', '11.13', '15.02.2027', '01.01.29', '20 января 2029',
  'в 24:10', 'в 10:8', 'в 3:60', 'в 10:30:45', 'с 14:30 до 16:9', 'с 10 до 10',
  'через 999999999999999 дней', 'сегодняшний', 'вот! тут', 'слово#завтра',
])('сохраняет «%s» как обычный текст', (phrase) => {
  const title = `Проверить ${phrase}`
  expect(entryPhrase(title, now, moscow)).toEqual({ title, body: '', parts: [] })
})

it('проверяет високосный день в году, выбранном по местной дате', () => {
  const july = new Date('2027-07-14T08:00:00Z')
  expect(entryPhrase('Подготовить 29.02', july, moscow).startDate).toBe('2028-02-29')
})

it('оставляет повторяющиеся категории в названии и принимает теги как самостоятельные фрагменты', () => {
  const result = entryPhrase('Проверить завтра сегодня с 14 до 16 в 17 на 2 часа #Послезавтра #Ёлки #ёлки', now, moscow)
  expect(result).toMatchObject({
    title: 'Проверить сегодня в 17 на 2 часа',
    startAt: '2027-01-09T11:00:00.000Z',
    durationMinutes: 120,
    addTags: ['Послезавтра', 'Ёлки'],
  })
  expect(result.parts.map(part => part.kind)).toEqual(['date', 'time', 'tag', 'tag', 'tag'])
})

it('при снятии метки сохраняет её целиком и рассчитывает время по оставшимся меткам', () => {
  const line = '📞 Звонок в  пятницу в 10:30 на полчаса #Завтра'
  const original = entryPhrase(line, now, moscow)
  expect(original.startAt).toBe('2027-01-15T07:30:00.000Z')
  const ignored = original.parts.filter(part => part.kind === 'date' || part.kind === 'tag')
  const changed = entryPhrase(line, now, moscow, ignored)
  expect(changed).toMatchObject({
    title: '📞 Звонок в  пятницу #Завтра',
    startAt: '2027-01-09T07:30:00.000Z',
    durationMinutes: 30,
    parts: [{ kind: 'time', label: 'Завтра, 10:30' }, { kind: 'duration', label: '30 мин' }],
  })
  const restored = entryPhrase(line, now, moscow)
  expect(restored).toEqual(original)

  const long = 'Звонок в следующую пятницу'
  const from = long.indexOf('следующую')
  expect(entryPhrase(long, now, moscow, [{ from, to: from + 'следующую'.length }])).toEqual({
    title: long, body: '', parts: [],
  })
  expect(entryPhrase(line, now, moscow, original.parts)).toEqual({ title: line, body: '', parts: [] })
})

it('возвращает пустое название, если первая строка состояла только из меток', () => {
  expect(entryPhrase('завтра ! #Дом\nДетали', now, moscow)).toMatchObject({
    title: '', body: 'Детали', startDate: '2027-01-09', important: true, addTags: ['Дом'],
  })
})
