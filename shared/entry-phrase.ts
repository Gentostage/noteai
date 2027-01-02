import { CalendarDate, Time, fromDate, getDayOfWeek, toCalendarDate, toCalendarDateTime } from '@internationalized/date'
import { maxCardTags } from './boards'

export type PhraseSpan = { from: number, to: number }
type PhrasePart = PhraseSpan & { kind: 'date' | 'time' | 'duration' | 'important' | 'tag', label: string }
type Phrase = {
  title: string
  body: string
  parts: PhrasePart[]
  startDate?: string
  startAt?: string
  durationMinutes?: number
  important?: boolean
  addTags?: string[]
}

const months = 'января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ')
const weekdays = ['понедельник', 'вторник', 'среда|среду', 'четверг', 'пятница|пятницу', 'суббота|субботу', 'воскресенье']
const minute = 60_000
const dayMinutes = 24 * 60
const lastDate = new CalendarDate(9999, 12, 31)
const dateLabel = new Intl.DateTimeFormat('ru-RU', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' })
const clockNumber = String.raw`\d+(?::\d+)?`
const word = String.raw`[\p{L}\p{M}\p{N}_#-]`

const calendarWords = [
  '(?<dayWord>послезавтра|сегодня|завтра)',
  String.raw`через\s+(?:(?<dayCount>\d+)\s+д(?:ень|ня|ней)|(?<week>неделю))`,
  String.raw`(?<dayNumber>\d{1,2})(?:\.(?<monthNumber>\d{1,2})|\s+(?<monthName>${months.join('|')}))(?!\s+\d{4}(?!\d))`,
  String.raw`(?:во?\s+)?(?<nextWeek>следующ(?:ий|ую|ее)\s+)?(?<weekday>${weekdays.join('|')})`,
].join('|')
const clockWords = [
  String.raw`(?<inHour>через\s+час)`,
  String.raw`с\s+(?<rangeStart>${clockNumber})\s+до\s+(?<rangeEnd>${clockNumber})`,
  String.raw`в\s+(?<clock>${clockNumber})(?:\s+(?<dayPart>утра|дня|вечера))?`,
  String.raw`(?<bareClock>\d+:\d+)`,
].join('|')
const durationWords = String.raw`на\s+(?:(?<fixedDuration>полчаса|полтора\s+часа|час)|(?<amount>\d+)\s+(?<unit>час(?:а|ов)?|мин(?:ут[уы]?)?))`
const tokenPattern = new RegExp([
  String.raw`(?<=^|\s)(?:(?<important>!)(?=\s|$)|#(?<tag>[\p{L}\p{M}\p{N}_-]+))`,
  String.raw`(?<!${word})(?<!\d[.:/-])(?:(?<date>${calendarWords})|(?<time>${clockWords})|(?<duration>${durationWords}))(?!${word}|[.:/-]\d)`,
].join('|'), 'giu')

type Groups = Record<string, string | undefined>

function laterDay(date: CalendarDate, days: number) {
  if (Number.isSafeInteger(days) && days > 0 && days <= lastDate.compare(date)) return date.add({ days })
}

function readDate(groups: Groups, today: CalendarDate) {
  const dayWord = groups.dayWord?.toLowerCase()
  if (dayWord === 'сегодня') return today
  if (dayWord) return laterDay(today, dayWord === 'завтра' ? 1 : 2)
  if (groups.dayCount || groups.week) return laterDay(today, groups.week ? 7 : Number(groups.dayCount))
  if (groups.weekday) {
    const weekday = groups.weekday.toLowerCase()
    const difference = weekdays.findIndex(forms => forms.split('|').includes(weekday)) - getDayOfWeek(today, 'ru-RU', 'mon')
    return laterDay(today, groups.nextWeek || difference <= 0 ? difference + 7 : difference)
  }
  const month = groups.monthNumber ? Number(groups.monthNumber) : months.indexOf(groups.monthName!.toLowerCase()) + 1
  const day = Number(groups.dayNumber)
  const year = month < today.month || (month === today.month && day < today.day) ? today.year + 1 : today.year
  if (year > lastDate.year) return
  const value = new CalendarDate(year, month, day)
  if (value.month === month && value.day === day) return value
}

function labelDay(date: CalendarDate, today: CalendarDate) {
  const difference = date.compare(today)
  if (difference === 0) return 'Сегодня'
  if (difference === 1) return 'Завтра'
  const label = dateLabel.format(date.toDate('UTC'))
  return label[0]!.toUpperCase() + label.slice(1) + (date.year === today.year ? '' : ` ${date.year}`)
}

function clockMinutes(text: string, dayPart = '') {
  const [hours, minutes = '00'] = text.split(':')
  let hour = Number(hours)
  const min = Number(minutes)
  if (hours!.length > 2 || minutes.length !== 2 || hour > 24 || min > 59) return
  if (dayPart && (hour === 0 || hour > 12)) return
  if (dayPart === 'утра' && hour === 12) hour = 0
  if ((dayPart === 'дня' || dayPart === 'вечера') && hour < 12) hour += 12
  return hour * 60 + min
}

function labelClock(minutes: number) {
  return [Math.floor(minutes / 60), minutes % 60].map(value => String(value).padStart(2, '0')).join(':')
}

function readDuration(groups: Groups) {
  const fixed = groups.fixedDuration?.toLowerCase()
  if (fixed) return fixed === 'полчаса' ? 30 : fixed === 'час' ? 60 : 90
  const duration = Number(groups.amount) * (groups.unit?.toLowerCase().startsWith('мин') ? 1 : 60)
  if (Number.isSafeInteger(duration) && duration > 0) return duration
}

function labelDuration(minutes: number) {
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return [hours && `${hours} ч`, rest && `${rest} мин`].filter(Boolean).join(' ')
}

function localInstant(date: CalendarDate, minutes: number, timeZone: string, occurrence?: 'later') {
  const local = toCalendarDateTime(date, new Time(Math.floor(minutes / 60), minutes % 60))
  const instant = local.toDate(timeZone, occurrence)
  // При переводе часов библиотека может сдвинуть отсутствующее время вперёд.
  if (local.compare(toCalendarDateTime(fromDate(instant, timeZone))) === 0) return instant
}

function isoInstant(date: Date) {
  const year = date.getUTCFullYear()
  if (year >= 1 && year <= lastDate.year) return date.toISOString()
}

function readTime(groups: Groups, date: CalendarDate | undefined, now: Date, timeZone: string) {
  const localNow = fromDate(now, timeZone)
  const today = toCalendarDate(localNow)
  if (groups.inHour) {
    if (date) return
    const start = new Date((Math.floor(now.getTime() / minute) + 60) * minute)
    const startAt = isoInstant(start)
    if (!startAt) return
    const local = fromDate(start, timeZone)
    return { startAt, label: `${labelDay(toCalendarDate(local), today)}, ${labelClock(local.hour * 60 + local.minute)}` }
  }

  const start = clockMinutes((groups.rangeStart ?? groups.clock ?? groups.bareClock)!, groups.dayPart?.toLowerCase())
  if (start === undefined || start >= dayMinutes) return
  const end = groups.rangeEnd === undefined ? undefined : clockMinutes(groups.rangeEnd)
  if (groups.rangeEnd !== undefined && (end === undefined || end > dayMinutes || end === start)) return

  let day = date ?? today
  let initial = localInstant(day, start, timeZone)
  const localMinutes = localNow.hour * 60 + localNow.minute + (localNow.second * 1000 + localNow.millisecond) / minute
  if (!date && (initial ? initial < now : start < localMinutes)) {
    const repeated = initial && localInstant(today, start, timeZone, 'later')
    if (repeated && repeated >= now) initial = repeated
    else {
      const tomorrow = laterDay(today, 1)
      if (!tomorrow) return
      day = tomorrow
      initial = localInstant(day, start, timeZone)
    }
  }
  if (!initial) return
  const startAt = isoInstant(initial)
  if (!startAt) return
  const label = (date ? '' : `${labelDay(day, today)}, `) + labelClock(start)
  if (end === undefined) return { startAt, label }

  const endDay = end < start || end === dayMinutes ? laterDay(day, 1) : day
  if (!endDay) return
  const endClock = end % dayMinutes
  let finish = localInstant(endDay, endClock, timeZone)
  if (finish && finish <= initial) finish = localInstant(endDay, endClock, timeZone, 'later')
  if (!finish || !isoInstant(finish)) return
  const durationMinutes = (finish.getTime() - initial.getTime()) / minute
  if (Number.isSafeInteger(durationMinutes) && durationMinutes > 0) {
    return { startAt, durationMinutes, label: `${label}–${labelClock(end)}` }
  }
}

function remainingTitle(line: string, parts: readonly PhrasePart[]) {
  let title = ''
  let at = 0
  for (const part of parts) {
    title += line.slice(at, part.from)
    at = part.to
    // Убираем двойной пробел на стыке, сохраняя написание обычного текста.
    if (/\s$/.test(title)) while (/\s/.test(line.charAt(at))) at++
  }
  return (title + line.slice(at)).trim()
}

export function entryPhrase(text: string, now: Date, timeZone: string, ignored: readonly PhraseSpan[] = []): Phrase {
  const newline = /\r\n?|\n/.exec(text)
  const line = newline ? text.slice(0, newline.index) : text
  const body = newline ? text.slice(newline.index + newline[0].length) : ''
  const parts: PhrasePart[] = []
  const addTags = new Map<string, string>()
  const candidates = Array.from(line.matchAll(tokenPattern), (match) => ({
    from: match.index,
    to: match.index + match[0].length,
    groups: match.groups as Groups,
  })).filter(({ from, to }) => !ignored.some(span => from < span.to && span.from < to))
  const today = toCalendarDate(fromDate(now, timeZone))
  let date: CalendarDate | undefined
  let important: boolean | undefined
  let startAt: string | undefined
  let durationMinutes: number | undefined

  // Час в тексте может стоять перед днём. Сначала определяем календарную дату.
  for (const { from, to, groups } of candidates) {
    if (!date && groups.date) {
      date = readDate(groups, today)
      if (date) parts.push({ from, to, kind: 'date', label: labelDay(date, today) })
    }
    if (!important && groups.important) {
      important = true
      parts.push({ from, to, kind: 'important', label: 'Важное' })
    }
    const tag = groups.tag
    if (!tag || Array.from(tag).length > 40) continue
    const key = tag.toLowerCase()
    if (!addTags.has(key) && addTags.size >= maxCardTags) continue
    if (!addTags.has(key)) addTags.set(key, tag)
    parts.push({ from, to, kind: 'tag', label: `#${tag}` })
  }

  for (const { from, to, groups } of candidates) {
    if (!groups.time) continue
    const time = readTime(groups, date, now, timeZone)
    if (!time) continue
    startAt = time.startAt
    durationMinutes = time.durationMinutes
    parts.push({ from, to, kind: 'time', label: time.label })
    break
  }

  if (startAt && durationMinutes === undefined) {
    for (const { from, to, groups } of candidates) {
      if (!groups.duration) continue
      const duration = readDuration(groups)
      if (!duration || !isoInstant(new Date(Date.parse(startAt) + duration * minute))) continue
      durationMinutes = duration
      parts.push({ from, to, kind: 'duration', label: labelDuration(duration) })
      break
    }
  }

  parts.sort((left, right) => left.from - right.from)
  return {
    title: remainingTitle(line, parts),
    body,
    parts,
    ...(startAt ? { startAt } : date ? { startDate: date.toString() } : {}),
    ...(durationMinutes !== undefined ? { durationMinutes } : {}),
    ...(important ? { important } : {}),
    ...(addTags.size ? { addTags: [...addTags.values()] } : {}),
  }
}
