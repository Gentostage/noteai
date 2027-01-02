import { entryCheckedLines, entryLines, type EntryArea, type EntryBinding, type EntryCommand, type EntryDetail, type EntryExtension, type EntryItem, type EntryResult } from '#shared/planner'
import { reminderOptions } from '#shared/reminders'
import { useDocumentDrafts, type DocumentDraft } from './useDocumentDrafts'

export type EntryFields = Pick<EntryItem, 'title' | 'body' | 'startDate' | 'endDate' | 'startAt' | 'endAt' | 'done' | 'checkedLines' | 'reminder'>
  & { links?: EntryBinding[] }
type BoardAddress = { board?: { id: string, cardId: string } }
type DraftEntry = EntryItem & BoardAddress & { links?: EntryBinding[] }
type EntryContext = Pick<EntryItem, 'area' | 'parentId' | 'labelSectionId' | 'expiresAt'> & BoardAddress
type EntryChange = EntryFields & Extract<EntryCommand, { op: 'create' | 'update' }>
type Pending = { clientId: string, commands: [EntryChange, ...EntryExtension['command'][]] }
export type EntryDraft = DocumentDraft<EntryFields, DraftEntry, Pending, EntryContext>

const empty: EntryFields = {
  title: '', body: '', startDate: null, endDate: null, startAt: null, endAt: null, done: null, checkedLines: null, reminder: null,
}

function fields({ title, body, startDate, endDate, startAt, endAt, done, checkedLines, links, reminder }: EntryFields): EntryFields {
  return { title: title.trim(), body, startDate, endDate, startAt, endAt, done, checkedLines: checkedLines && [...checkedLines],
    reminder: reminder ?? null, ...(links?.length && { links }) }
}

function context({ area, parentId, labelSectionId, expiresAt, board }: EntryContext) {
  return { area, parentId, labelSectionId, expiresAt, board }
}

// У двух одинаковых [[названий]] могут быть разные цели. Для безопасного
// переноса правки на новую версию карточки сохраняем и исходные привязки.
export function draftEntry({ entry, path, links }: EntryDetail): DraftEntry {
  const board = entry.area === 'boards' && path[0]
  if (!board && (entry.folder || entry.expiresAt)) return entry
  return {
    ...entry, ...(board && { board: { id: board.id, cardId: entry.id } }),
    links: links.flatMap(({ at, targetId, headingAt }) => targetId ? [{ at, targetId, ...(headingAt && { headingAt }) }] : []),
  }
}

function sameLinks(left: EntryBinding[] = [], right: EntryBinding[] = []) {
  return left.length === right.length && left.every(({ at, targetId, headingAt }, index) =>
    at === right[index]?.at && targetId === right[index]?.targetId && headingAt === right[index]?.headingAt)
}

function sameChecks(left: number[] | null, right: number[] | null) {
  if (left === null || right === null) return left === right
  return left.length === right.length && left.every((index, i) => index === right[i])
}

function sameFields(values: EntryFields, base: EntryFields) {
  return values.title.trim() === base.title && values.body === base.body
    && values.startDate === base.startDate && values.endDate === base.endDate
    && values.startAt === base.startAt && values.endAt === base.endAt && values.done === base.done
    && (values.reminder ?? null) === (base.reminder ?? null)
    && sameChecks(values.checkedLines, base.checkedLines) && sameLinks(values.links, base.links)
}

export function entryDirty({ values, base, pending, conflict }: EntryDraft) {
  return !!pending || !!conflict || !sameFields(values, base)
}

export function entryValidation({ title, body, startDate, endDate, startAt, endAt }: EntryFields) {
  if (!title.trim() && !body.trim()) return 'Укажите заголовок или текст записи.'
  if (title.trim().length > 300) return 'Заголовок должен содержать не более 300 знаков.'
  if (body.length > 100_000 && Array.from(body).length > 100_000) return 'Текст должен содержать не более 100 000 знаков.'
  if ((startDate && startAt) || (endDate && !startDate) || (endAt && !startAt)) {
    return 'Укажите начало и конец с одинаковым видом даты.'
  }
  if ((startDate && endDate && endDate < startDate) || (startAt && endAt && Date.parse(endAt) < Date.parse(startAt))) {
    return 'Конец периода не может быть раньше начала.'
  }
  return ''
}

export function useEntryDrafts() {
  const api = useNoteApi()
  const lastSavedId = ref<string>()
  function prepare(draft: EntryDraft): Pending {
    const values = fields(draft.values)
    const command: EntryChange = draft.id && draft.version !== undefined
      ? { op: 'update', id: draft.id, expectedVersion: draft.version, ...values }
      : { op: 'create', area: draft.area, parentId: draft.parentId, ...(!draft.parentId && { labelSectionId: draft.labelSectionId }), ...values }
    return { clientId: newUuid(), commands: [command] }
  }
  const store = useDocumentDrafts<EntryFields, DraftEntry, Pending, EntryContext>({
    storagePrefix: 'noteai:entry-draft:',
    empty,
    fields,
    context,
    dirty: entryDirty,
    validate: (values, draft) => draft.area === 'boards' && !values.title.trim() ? 'Укажите название карточки.' : entryValidation(values),
    canRebase(draft, remote) {
      if (draft.area !== remote.area) return false
      if (draft.area === 'boards' || draft.area === 'notes') {
        return draft.base.title === remote.title && draft.base.body === remote.body && sameLinks(draft.base.links, remote.links)
      }
      // Теги и важность могут измениться в другом окне во время правки текста.
      return draft.area === 'planner' && !draft.expiresAt && !remote.expiresAt && sameFields(remote, draft.base)
    },
    read: async id => draftEntry(await api<EntryDetail>('/planner/entries?' + new URLSearchParams({ id }))),
    prepare,
    async write(pending, editId) {
      const body = pending.commands.length === 1 ? { ...pending, editId } : pending
      const saved = await api<EntryResult>('/planner/entries', { method: 'POST', body })
      const entry = saved.entries[0]
      if (!entry) throw new Error('В ответе нет квитанции записи.')
      lastSavedId.value = entry.id
      return { ...entry, groupId: saved.groupId }
    },
    writtenFields: pending => fields(pending.commands[0]),
  })

  function begin(parentId: string | null, entry?: DraftEntry, initial?: Partial<EntryFields>, area: EntryArea = 'planner') {
    return store.begin(entry ? context(entry) : { area, parentId, labelSectionId: null, expiresAt: null }, entry, initial)
  }

  function update(draft: EntryDraft, patch: Partial<EntryFields>) {
    if (patch.body !== undefined && patch.body !== draft.values.body && patch.checkedLines === undefined
      && (draft.values.checkedLines || draft.expiresAt)) {
      const lines = entryLines(patch.body)
      if (draft.values.checkedLines) {
        patch = { ...patch, checkedLines: entryCheckedLines(draft.values.body, lines, draft.values.checkedLines) }
      }
      else if (draft.expiresAt && lines.length > 1) patch = { ...patch, checkedLines: [] }
    }
    const { reminder, startDate, startAt } = { ...draft.values, ...patch }
    if (reminder) {
      const suitable = reminder === 'off' || ((startDate || startAt) && reminderOptions(!!startAt).includes(reminder))
      if (draft.area !== 'planner' || !suitable) patch = { ...patch, reminder: null }
    }
    store.update(draft, patch)
  }

  function extend(draft: EntryDraft, commands: EntryExtension['command'][]) {
    if (draft.busy || draft.pending || draft.conflict) return
    // У подтверждённого продления своя группа. Повтор сети должен отправить тот же список целиком.
    const pending = prepare(draft)
    pending.commands.push(...commands)
    draft.editId = newUuid()
    return store.flush(draft, pending)
  }

  // Пока клавиатура подбирает слово, оно существует только в поле ячейки.
  // После compositionend обычная сверка видит уже законченный местный ввод.
  const composing = new WeakMap<EntryDraft, { remote?: DraftEntry | null }>()
  function composition(draft: EntryDraft | undefined, active: boolean) {
    if (!draft) return
    if (active) composing.set(draft, {})
    else {
      const queued = composing.get(draft)
      composing.delete(draft)
      if (queued?.remote !== undefined) store.reconcile(draft, queued.remote)
    }
  }
  function reconcile(draft: EntryDraft, remote: DraftEntry | null) {
    const queued = composing.get(draft)
    if (queued) queued.remote = remote
    else store.reconcile(draft, remote)
  }

  return { ...store, begin, update, extend, lastSavedId, composition, reconcile }
}
