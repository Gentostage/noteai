import { and, eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { maxCardTags } from '../../shared/boards'
import { entryFileTokens, entryMarkdown } from '../../shared/entry-links'
import { entrySourceSlice } from '../../shared/entry-source'
import type { NotebookCommand, NoteTemplates } from '../../shared/planner'
import { db, type Tx } from '../db'
import { entries, type Change, type PlannerEntry } from '../db/schema'
import { checkVersion } from './catalog'
import { entryValues, invalidEntry } from './entry-content'
import { syncEntryLinks } from './entry-links'
import { journalRow } from './entry-order'
import { EngineError } from './errors'
import { noteBindings } from './note-merge-sources'

const pageSize = 5
const newlines = /\r\n?|\n/u
const normalize = (text: string) => text.replace(/\r\n?/gu, '\n')

function activeNotebookItem(folder: boolean) {
  return and(eq(entries.area, 'notes'), eq(entries.archived, false), eq(entries.folder, folder))
}

export async function readNoteTemplates(pool: Pool, offset: number): Promise<NoteTemplates> {
  const rows = await db(pool).select({ id: entries.id, title: entries.title, version: entries.version }).from(entries)
    .where(and(activeNotebookItem(false), eq(entries.template, true)))
    .orderBy(entries.title, entries.id).limit(pageSize + 1).offset(offset)
  return { items: rows.slice(0, pageSize), more: rows.length > pageSize }
}

async function notebookItem(tx: Tx, id: string, folder: boolean) {
  const [row] = await tx.select().from(entries).where(and(eq(entries.id, id), activeNotebookItem(folder)))
  if (!row) throw new EngineError('NOT_FOUND', folder ? 'Папка не найдена или удалена.' : 'Заметка не найдена или удалена.')
  return row
}

const protectedNodes = new Set(['EntryLink', 'EntryFile', 'Link', 'Image', 'Autolink', 'InlineCode', 'CodeBlock', 'FencedCode', 'HTMLTag'])

function checkTemplateRange(text: string, from: number, to: number) {
  const valid = (at: number) => at >= 0 && at <= text.length && !(at > 0 && (text.codePointAt(at - 1) ?? 0) > 0xffff)
  if (from > to || !valid(from) || !valid(to)) throw new EngineError('VALIDATION', 'Укажите позицию вставки в тексте заметки.')
  if (from === to) return
  const command = text.slice(from, to)
  if (command[0] !== '/' || !'шаблон'.startsWith(command.slice(1).toLowerCase()) || (from && !/[\n\t ]/u.test(text[from - 1]!))) {
    throw new EngineError('VALIDATION', 'Можно заменить только команду вставки шаблона.')
  }
  entryMarkdown.parse(text).iterate({
    from, to,
    enter(node) {
      if (protectedNodes.has(node.name) && node.from < to && node.to > from) {
        throw new EngineError('VALIDATION', 'Выберите команду вставки шаблона вне разметки ссылки или кода.')
      }
    },
  })
}

function insertTemplate(text: string, template: string, at: number, to: number) {
  const normalized = normalize(text)
  checkTemplateRange(normalized, at, to)
  const raw = entrySourceSlice(text)
  const left = raw(0, at)
  const right = raw(to)
  const newline = text.match(newlines)?.[0] ?? template.match(newlines)?.[0] ?? '\n'
  const before = template && /[^\r\n]$/u.test(left) && !/^[\r\n]/u.test(template) ? newline : ''
  const after = template && /^[^\r\n]/u.test(right) && !/[\r\n]$/u.test(template) ? newline : ''
  const start = left + before
  const end = start + template + after
  // Одиночный CR может встретиться с LF на границе двух исходных текстов.
  const offset = (prefix: string, tail: string) => normalize(prefix).length - Number(prefix.endsWith('\r') && tail.startsWith('\n'))
  const templateAt = offset(start, template)
  const shift = offset(end, right) - to
  return { body: end + right, templateAt, shift }
}

async function carriedLinks(tx: Tx, source: PlannerEntry, target: PlannerEntry | null,
  to: number, templateAt: number, shift: number): Promise<NonNullable<PlannerEntry['links']>> {
  const ids = [source, target].flatMap(note => note?.body.includes('[[') ? [note.id] : [])
  if (!ids.length) return []
  const bindings = await noteBindings(tx, ids)
  const existing = target ? bindings.get(target.id) ?? [] : []
  return [
    ...(bindings.get(source.id) ?? []).map(link => ({ ...link, at: link.at + templateAt })),
    ...existing.map(link => ({ ...link, at: link.at + (link.at >= to ? shift : 0) })),
  ]
}

function validateFiles(text: string, template: string, body: string, to: number, templateAt: number, shift: number) {
  if (!text.includes('![[') && !template.includes('![[')) return
  const files = new Map(entryFileTokens(body).map(token => [token.from, token.name]))
  const current = entryFileTokens(text)
  const inserted = entryFileTokens(template)
  if (files.size !== current.length + inserted.length
    || current.some(token => files.get(token.from + (token.from >= to ? shift : 0)) !== token.name)
    || inserted.some(token => files.get(token.from + templateAt) !== token.name)) {
    invalidEntry('Вставьте шаблон вне ссылки на вложение, сохранив существующие файлы.', 'body', 'изменены вложения')
  }
}

export async function writeNoteTemplate(tx: Tx, section: string, before: PlannerEntry,
  cmd: Extract<NotebookCommand, { op: 'applyTemplate' }>, now: Date): Promise<{ changes: Change[], refs: Record<string, string> }> {
  if (!before.template) invalidEntry('Выберите заметку, отмеченную как шаблон.', 'id', 'нужен шаблон')
  const target = cmd.noteId ? await notebookItem(tx, cmd.noteId, false) : null
  const parent = !target && cmd.parentId ? await notebookItem(tx, cmd.parentId, true) : null
  if (target) {
    if (cmd.noteVersion === undefined) throw new EngineError('VALIDATION', 'Передайте версию заметки для вставки.')
    checkVersion(target, cmd.noteVersion)
    if (cmd.at === undefined && target.body !== '') {
      throw new EngineError('CONFLICT', 'Текст заметки уже заполнен. Выберите место для вставки шаблона.')
    }
  }

  const at = cmd.at ?? 0
  const to = cmd.to ?? at
  const text = target?.body ?? ''
  const { body, templateAt, shift } = insertTemplate(text, before.body, at, to)
  const title = target?.title ?? cmd.title ?? ''
  if (Array.from(body).length > 100_000) invalidEntry('Текст записи должен содержать не более 100 000 символов.', 'body', 'слишком длинный текст')
  const values = entryValues({ op: 'create', title, body }, null)
  const tags = cmd.at === undefined ? [...new Set([...(target?.tags ?? []), ...(before.tags ?? [])])] : target?.tags ?? []
  if (tags.length > maxCardTags) invalidEntry(`У заметки может быть до ${maxCardTags} тегов.`, 'addTags', 'превышен предел тегов')
  validateFiles(text, before.body, body, to, templateAt, shift)

  const updatedAt = now.toISOString()
  const [after] = target
    ? await tx.update(entries).set({ body, tags, updatedAt, version: target.version + 1 }).where(eq(entries.id, target.id)).returning()
    : await tx.insert(entries).values({ ...values, area: 'notes', parentId: parent?.id, labelSectionId: parent?.labelSectionId,
        tags, createdAt: updatedAt, updatedAt, editedAt: updatedAt }).returning()
  const links = await carriedLinks(tx, before, target, to, templateAt, shift)
  await syncEntryLinks(tx, target, after!, updatedAt, links, undefined, true)
  return { changes: [journalRow(section, target, after!)], refs: { note: after!.id } }
}
