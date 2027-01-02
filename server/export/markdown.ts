import { fromDate } from '@internationalized/date'
import { entryLines } from '../../shared/planner'
import type { entries } from '../db/schema'

type Entry = typeof entries.$inferSelect

const commentOrEmpty = /^[ \t]*(?:#.*)?$/u
const doubleQuoted = /^"(?:[^"\\]|\\[0abtnvfre "/\\N_LP]|\\x[\dA-Fa-f]{2}|\\u[\dA-Fa-f]{4}|\\U[\dA-Fa-f]{8})*"(?:[ \t]+#.*)?$/u

function simpleScalar(value: string) {
  if (commentOrEmpty.test(value)) return true
  if (value.startsWith('"')) return doubleQuoted.test(value)
  if (value.startsWith("'")) return /^'(?:[^']|'')*'(?:[ \t]+#.*)?$/u.test(value)
  const plain = value.split(/[ \t]+#/u, 1)[0]!
  return !/^(?:[[\]{},&*!|>@%#\x60]|[-?:](?:[ \t]|$))|:(?:[ \t]|$)/u.test(plain)
}

function simpleValue(value: string) {
  if (!value.startsWith('[')) return simpleScalar(value)
  const list = /^\[([^[\]{}#]*)\](?:[ \t]+#.*)?$/u.exec(value)
  if (!list) return false
  const inner = list[1]!.trim()
  return !inner || inner.split(',').every(item => !!item.trim() && simpleScalar(item.trim()))
}

// Сохраняем исходную шапку и проверяем только однозначную форму
// верхнего уровня: простые ключи, скаляры и списки скаляров.
function headerKeys(header: string) {
  const keys = new Set<string>()
  let listIndent: string | null | undefined
  for (const line of header.split(/\r\n|\n|\r/u)) {
    if (commentOrEmpty.test(line)) continue
    const key = /^([\p{L}\p{N}_][\p{L}\p{N}_. -]*):(?:[ \t]+(.*))?$/u.exec(line)
    if (key) {
      const name = key[1]!.trimEnd()
      const value = key[2]?.trimEnd() ?? ''
      if (keys.has(name) || !simpleValue(value)) return null
      keys.add(name)
      listIndent = commentOrEmpty.test(value) ? null : undefined
      continue
    }

    const item = /^( *)-(?:[ \t]+(.*))?$/u.exec(line)
    if (!item || listIndent === undefined || (listIndent !== null && listIndent !== item[1])
      || !simpleScalar(item[2]?.trimEnd() ?? '')) return null
    listIndent = item[1]!
  }
  return keys
}

function localTime(value: string | null, timeZone: string) {
  return value === null ? null : fromDate(new Date(value), timeZone).toString().split('[', 1)[0]!
}

export function plannerMarkdown(entry: Entry, timeZone: string, tagNames: string[] = []): string {
  return withMetadata(entry.body, {
    startDate: entry.startDate,
    endDate: entry.endDate,
    startAt: localTime(entry.startAt, timeZone),
    endAt: localTime(entry.endAt, timeZone),
    done: entry.done,
    doneAt: localTime(entry.doneAt, timeZone),
    reminder: entry.reminder,
    important: entry.important || null,
    tags: tagNames.length ? tagNames : null,
  })
}

export function noteMarkdown(body: string, tagNames: string[]): string {
  return tagNames.length ? withMetadata(body, { tags: tagNames }) : body
}

function withMetadata(raw: string, metadata: Record<string, string | boolean | string[] | null>): string {
  const fields = Object.entries(metadata).filter(([, value]) => value !== null)
  if (!fields.length) return raw

  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = raw.slice(bom.length)
  const opening = /^---[ \t]*(\r\n|\n|\r|$)/u.exec(body)
  const lines = fields.map(([key, value]) => [key, key + ': ' + JSON.stringify(value)] as const)
  if (!opening) {
    return bom + '---\n' + lines.map(([, line]) => line).join('\n') + '\n---\n' + (body ? '\n' + body : '')
  }

  const rest = body.slice(opening[0].length)
  const closing = /(?:^|\r\n|\n|\r)---[ \t]*(?=[\r\n]|$)/u.exec(rest)
  if (!closing) return raw
  const keys = headerKeys(rest.slice(0, closing.index))
  if (!keys) return raw
  const added = lines.filter(([key]) => !keys.has(key)).map(([, line]) => line)
  const newline = opening[1]!
  return added.length ? bom + opening[0] + added.join(newline) + newline + rest : raw
}

export function quickMarkdown(entry: Entry): string {
  const title = entry.title.replace(/[\r\n]+/gu, ' ').trim()
  const checked = new Set(entry.checkedLines)
  const body = entry.checkedLines
    ? entryLines(entry.body).map((line, index) => '- [' + (checked.has(index) ? 'x' : ' ') + '] ' + line).join('\n')
    : entry.body
  return title ? '## ' + title + (body ? '\n\n' + body : '') : body
}

function markdownLabel(title: string) {
  const line = title.replace(/[\r\n]+/gu, ' ').trim() || 'Без названия'
  return line.replace(/[\\`*_[\]<>#.!~&()+-]/gu, '\\$&')
}

export function boardCardMarkdown({ body, dueDate }: Pick<Entry, 'body' | 'dueDate'>, {
  tagNames, relatedTitles,
}: { tagNames: string[], relatedTitles: string[] }): string {
  return [
    body,
    tagNames.length && '**Теги** ' + tagNames.map(markdownLabel).join(', '),
    dueDate && '**Срок** ' + dueDate,
    relatedTitles.length && '## Связано\n\n' + relatedTitles.map(title => '- ' + markdownLabel(title)).join('\n') + '\n',
  ].filter(Boolean).join('\n\n')
}
