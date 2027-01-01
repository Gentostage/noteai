import { entryFileTokens } from '../../shared/entry-links'
import { entryCheckedLines, entryLines, type EntryArea, type EntryCommand } from '../../shared/planner'
import type { PlannerEntry as Row } from '../db/schema'
import { EngineError } from './errors'

type Content = Extract<EntryCommand, { op: 'create' | 'update' }>

export function invalidEntry(message: string): never {
  throw new EngineError('VALIDATION', message)
}

export function checkAttachments(before: string, after: string, photoNames: string[] = []) {
  if (!before.includes('![[') && !after.includes('![[') && !photoNames.length) return
  const available = new Map<string, number>()
  for (const { name } of entryFileTokens(after)) available.set(name, (available.get(name) ?? 0) + 1)
  for (const { name } of entryFileTokens(before)) {
    const count = available.get(name)
    if (!count) invalidEntry('Сохраните вложения ![[…]] без изменений. Убрать файл можно в самой записи.')
    available.set(name, count - 1)
  }
  for (const name of photoNames) {
    if (available.get(name) !== 1) invalidEntry('Не удалось вставить фото. Проверьте разметку в конце записи.')
    available.delete(name)
  }
  if ([...available.values()].some(count => count > 0)) invalidEntry('Добавляйте только фото сообщения через photos:true, без имён файлов.')
}

export function entryValues(cmd: Content, before: Row | null) {
  const title = cmd.title ?? before?.title ?? ''
  let body = cmd.body ?? before?.body ?? ''
  if (cmd.op === 'update' && (cmd.append !== undefined || cmd.replace)) {
    if (cmd.replace) {
      const { from, to } = cmd.replace
      const start = body.indexOf(from)
      if (start < 0 || body.indexOf(from, start + 1) !== -1) {
        invalidEntry('Нужен один точный фрагмент. Перечитайте запись и укажите текст вместе с соседними словами.')
      }
      body = body.slice(0, start) + to + body.slice(start + from.length)
    }
    else {
      const lineBreak = body.match(/\r\n?|\n/)?.[0] ?? '\n'
      body += (body && !/[\r\n]$/.test(body) && !/^[\r\n]/.test(cmd.append!) ? lineBreak : '') + cmd.append
    }
    if (Array.from(body).length > 100000) invalidEntry('Текст записи должен содержать не более 100 000 символов.')
  }
  if (!title && !body.trim()) invalidEntry('Укажите заголовок или текст записи.')
  const done = cmd.done === undefined ? before?.done ?? null : cmd.done
  const lines = entryLines(body)
  const quick = cmd.op === 'create' ? cmd.quick : !!before?.expiresAt
  let checkedLines = cmd.checkedLines === undefined ? before?.checkedLines ?? null : cmd.checkedLines
  if (cmd.checkedLines === undefined && before?.checkedLines && body !== before.body) {
    checkedLines = entryCheckedLines(before.body, lines, before.checkedLines)
  }
  if (quick && lines.length > 1 && checkedLines === null) checkedLines = []
  if (checkedLines && (checkedLines.some(index => index >= lines.length) || new Set(checkedLines).size !== checkedLines.length)) {
    invalidEntry('В списке нет такого пункта или галочка указана дважды.')
  }
  return { title, body, done, checkedLines }
}

export function checkArea(area: EntryArea, row: Partial<Row>) {
  if (row.folder && area === 'planner') invalidEntry('Папка доступна в «Заметках» и «Досках». В ежедневник можно перенести отдельную заметку.')
  if (row.folder && (!row.title?.trim() || row.body)) invalidEntry('Для папки нужно название без текста и ссылок.')
  if (area === 'notes' && (row.startDate || row.startAt || row.endDate || row.endAt
    || row.done != null || row.checkedLines || row.expiresAt)) {
    invalidEntry('В заметках нет дат, дел и сроков хранения. Сначала уберите их у записи и её подзаписей или оставьте ветку в ежедневнике.')
  }
  if (area === 'boards') {
    if (!row.title?.trim()) invalidEntry('Укажите название карточки.')
    if (row.labelSectionId || row.startDate || row.startAt || row.endDate || row.endAt || row.done != null || row.doneAt
      || row.reminder || row.reminderSetAt || row.checkedLines || row.expiresAt || row.pinned) {
      invalidEntry('На доске нельзя указать метку раздела, период ежедневника, статус дела, напоминание, срок хранения и закрепление. Для срока карточки используйте dueDate.')
    }
  }
}

export const boardParentMessage = 'Колонку можно поместить только на доску, а карточку только в колонку.'

export function validBoardParent(folder: boolean, parent: Pick<Row, 'folder' | 'parentId'> | null) {
  if (!parent) return folder
  if (!parent.folder) return false
  return folder ? parent.parentId === null : parent.parentId !== null
}

export function keptNote(before: Row): Partial<Row> {
  const patch: Partial<Row> = { area: 'notes' }
  if (!before.title) patch.title = Array.from(entryLines(before.body)[0] ?? '').slice(0, 300).join('')
  if (before.checkedLines) {
    const checked = new Set(before.checkedLines)
    let line = 0
    patch.body = before.body.replace(/[^\r\n]+/g, text =>
      text.trim() ? `- [${checked.has(line++) ? 'x' : ' '}] ${text}` : text)
    if (Array.from(patch.body).length > 100000) invalidEntry('После добавления галочек текст длиннее 100 000 знаков. Разделите список.')
    patch.checkedLines = null
  }
  return patch
}
