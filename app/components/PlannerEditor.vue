<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { SectionMeta } from '#shared/model'
import type { DataChange } from '#shared/live'
import { entryTokens } from '#shared/entry-links'
import {
  entryLines, type EntryArea, type EntryCommand, type EntryDetail, type EntryExtension,
  type EntryLink, type EntryPeriod, type EntrySuggestion, type EntrySuggestions,
} from '#shared/planner'
import { effectiveReminder, reminderLabels, reminderOptions } from '#shared/reminders'
import type { FollowLink } from '~/utils/editor-links'
import { entryDirty, entryValidation, type EntryDraft, type EntryFields } from '~/composables/useEntryDrafts'
import type { EntryTarget } from '~/composables/usePlannerPages'
import { calendarPeriod, calendarTime } from '~/utils/plannerCalendar'

const props = defineProps<{
  target: EntryTarget
  back: string
  desktop: boolean
  versions: boolean
  sections: SectionMeta[]
  timeZone: string
  updates: DataChange[]
  store: ReturnType<typeof useEntryDrafts>
}>()
const emit = defineEmits<{
  identify: [id: string, key: string]
  open: [target: EntryTarget, name: string]
  list: [area: EntryArea]
  back: []
  changed: []
  quick: [id: string]
  memory: []
  archive: []
  versions: []
  closeVersions: []
}>()
const api = useNoteApi()
const toast = useToast()
const { vChatRow } = useChatHighlights()
const draft = shallowRef<EntryDraft>()
const detail = shallowRef<EntryDetail>()
// После создания известен путь из родительского редактора. Квитанции достаточно,
// чтобы сразу предложить добавить подзапись без повторного чтения всего текста.
const initialPath = props.target.path ?? []
const entryPath = computed(() => detail.value?.path ?? initialPath)
const notebook = computed(() => (draft.value?.area ?? props.target.area) === 'notes')
const viewingNote = ref(false)
const modeAction = computed(() => viewingNote.value ? 'Редактировать' : 'Просмотр')
// Сохранение и сверка с сервером меняют поля того же черновика.
watch([draft, notebook], ([item, isNote]) => {
  viewingNote.value = isNote && !!item?.id && !!item.values.body.trim()
})
const links = shallowRef<EntryLink[]>([])
const choices = shallowRef<{ token: FollowLink, items: EntrySuggestion[] }>()
const opening = ref(false)
const editor = useTemplateRef('editor')
const backButton = useTemplateRef('backButton')
const dateButton = useTemplateRef('dateButton')
const timeButton = useTemplateRef('timeButton')
const chooseTime = ref(false)
const titleBox = useTemplateRef('titleBox')
const textBox = useTemplateRef('textBox')
const markdown = useTemplateRef('markdown')
const menuButton = useTemplateRef('menuButton')
const conflict = useTemplateRef('conflict')
const failed = ref('')
const modal = ref<'date' | 'parent' | 'order' | 'label' | 'delete'>()
const problem = shallowRef<RequestError>()
const extension = computed(() => problem.value?.details?.extension)
const accepted: EntryExtension['command'][] = []
let proposedDate: EntryPeriod | undefined
let proposedMove: EntryCommand | undefined
const { send, pending } = useEntryAction(() => emit('changed'))
const dirty = computed(() => !!draft.value && entryDirty(draft.value))
const validation = computed(() => draft.value && (draft.value.id || dirty.value) ? entryValidation(draft.value.values) : '')
const uploading = ref(false)
const manageable = computed(() => !!draft.value?.id && !draft.value.busy && !pending.value && !dirty.value && !uploading.value)
const values = computed(() => draft.value?.values)
const richText = computed(() => !values.value?.checkedLines)
const attachable = computed(() => draft.value && !draft.value.expiresAt && !draft.value.conflict && richText.value && !pending.value)
const showStatus = computed(() => dirty.value || validation.value || draft.value?.error || draft.value?.busy)
const label = computed(() => props.sections.find(section => section.id === draft.value?.labelSectionId)?.name)
const clock = computed(() => calendarTime(props.timeZone))
const period = computed(() => values.value && calendarPeriod(values.value, clock.value))
const reminder = computed(() => values.value && (values.value.startAt || values.value.startDate)
  ? effectiveReminder(values.value.reminder, !!values.value.startAt)
  : undefined)
const reminderMenu = computed<DropdownMenuItem[]>(() => {
  const timed = !!values.value?.startAt
  const usual = effectiveReminder(null, timed)
  return reminderOptions(timed).map(option => ({
    type: 'checkbox',
    label: reminderLabels[option],
    checked: option === reminder.value,
    onSelect: () => {
      if (option !== reminder.value) edit({ reminder: option === usual ? null : option })
    },
  }))
})
const name = computed(() => values.value?.title || values.value?.body.split(/\r?\n/)[0]?.slice(0, 60) || 'Запись')
defineExpose({ name, find, toggleNoteMode, editing: computed(() => dirty.value || !!draft.value?.busy || pending.value || uploading.value || !!modal.value) })
watch(() => values.value?.title, async (title) => {
  const field = titleBox.value?.textareaRef
  if (!field || field !== document.activeElement || title === undefined || field.value === title) return
  // Браузер сбрасывает выделение при замене value. Код редактора загружается по требованию.
  const { value, selectionStart: from, selectionEnd: to, selectionDirection } = field
  const { editorChanges } = await import('~/utils/editor-changes')
  if (field !== document.activeElement || field.value !== title) return
  const changes = editorChanges(value, title, from)
  const start = changes.mapPos(from, 1)
  field.setSelectionRange(start, Math.max(start, changes.mapPos(to, -1)), selectionDirection)
})
const lines = computed(() => values.value?.checkedLines ? entryLines(values.value.body) : [])
const checked = computed(() => new Set(values.value?.checkedLines))
let request: AbortController | undefined

function focusEditor() {
  if (backButton.value) backButton.value.$el.focus({ preventScroll: true })
  else editor.value?.focus({ preventScroll: true })
}

function toggleNoteMode() {
  if (!notebook.value || !draft.value || draft.value.conflict || props.versions || pending.value) return false
  if (!props.desktop) focusEditor()
  viewingNote.value = !viewingNote.value
  if (props.desktop) void nextTick(() => markdown.value?.startEditing())
  return true
}

function renameNote() {
  viewingNote.value = false
  requestAnimationFrame(() => titleBox.value?.textareaRef?.select())
}

function find(fromMenu = false) {
  if (!notebook.value || !markdown.value || draft.value?.conflict || props.versions) return false
  const active = document.activeElement
  const opener = fromMenu ? menuButton.value?.$el : active instanceof HTMLElement && active !== document.body ? active : editor.value
  markdown.value.find(opener ?? editor.value!)
  return true
}

function closeMenu(event: Event) {
  if (document.activeElement?.closest('#entry-find')) event.preventDefault()
}

async function prepareNavigation(source: EntryDraft) {
  if (source.busy) await new Promise<void>((resolve) => {
    const stop = watch(() => source.busy, busy => { if (!busy) { stop(); resolve() } })
  })
  if (source !== draft.value || uploading.value || pending.value) return false
  return !await props.store.flush(source) && source === draft.value && manageable.value
}

async function openVersions() {
  const source = draft.value
  if (!source?.id || opening.value) return
  opening.value = true
  try {
    const saved = await prepareNavigation(source)
    if (!editor.value?.isConnected) return
    if (saved) emit('versions')
    else toast.add({ color: 'error', title: uploading.value ? 'Дождитесь загрузки файла.' : 'Сначала сохраните правку заметки или разрешите конфликт.' })
  }
  finally { opening.value = false }
}

watch(() => props.versions, (open) => {
  if (open) markdown.value?.closeFind()
  else void nextTick(() => menuButton.value?.$el.focus({ preventScroll: true }))
})
// Вперёд в истории браузера тоже может открыть список после новой несохранённой правки.
watch([() => props.versions, dirty, uploading], ([open, unsaved, sending]) => {
  if (!open || (!unsaved && !sending)) return
  toast.add({ color: 'error', title: 'Сначала завершите правку заметки.' })
  emit('closeVersions')
})

function enterText(event: KeyboardEvent) {
  if (viewingNote.value || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  if (richText.value) markdown.value?.startEditing()
  else void textBox.value?.startEditing()
}

function openRelated(id: string, area: EntryArea) {
  if (id !== draft.value?.id) emit('open', { id, area }, name.value)
}

async function bindTarget(token: FollowLink, target?: EntrySuggestion) {
  const source = draft.value
  if (!source?.id || !source.version || !manageable.value) return
  choices.value = undefined
  const commands: EntryCommand[] = []
  if (!target) commands.push({ op: 'create', area: 'notes', title: token.title, ref: 'newNote' })
  commands.push({ op: 'update', id: source.id, expectedVersion: source.version,
    links: [{ at: token.at, targetId: target?.id ?? '$newNote' }] })
  const saved = await send(commands)
  if (saved && source === draft.value) openRelated(target?.id ?? saved.refs.newNote!, target?.area ?? 'notes')
}

async function follow(token: FollowLink) {
  if (token.targetId && token.area) return openRelated(token.targetId, token.area)
  const source = draft.value
  if (!source || pending.value || opening.value) return
  opening.value = true
  try {
    if (!await prepareNavigation(source)) return
    // Удалённая цель сохраняет свой ID для отмены. Тёзку без выбора не подставляем.
    if (token.targetId) return await bindTarget(token)
    const result = await api<EntrySuggestions>('/planner/links?' + new URLSearchParams({ query: token.title }))
    if (source !== draft.value) return
    const items = result.items.filter(item => item.title.toLowerCase() === token.title.toLowerCase())
    if (items.length > 1) choices.value = { token, items }
    else await bindTarget(token, items[0])
  }
  catch { failed.value = 'Не удалось открыть ссылку. Проверьте подключение.' }
  finally { opening.value = false }
}

function addChild() {
  if (!draft.value?.id || !values.value || notebook.value) return
  emit('open', {
    parentId: draft.value.id, area: draft.value.area,
    path: [...entryPath.value, { id: draft.value.id, title: values.value.title }],
    day: values.value.startDate ?? undefined, startAt: values.value.startAt ?? undefined,
  }, name.value)
}

function edit(patch: Partial<EntryFields>) {
  if (!draft.value || pending.value) return
  props.store.update(draft.value, patch)
}

function toggle(index: number) {
  const next = new Set(checked.value)
  if (next.has(index)) next.delete(index)
  else next.add(index)
  edit({ checkedLines: [...next].sort((a, b) => a - b) })
}

const extraLine = ref('')
const adding = ref(false)
const lineInput = useTemplateRef('lineInput')
async function addLine() {
  const value = extraLine.value.trim()
  if (values.value && value) {
    const body = values.value.body
    edit({ body: body + (body && !body.endsWith('\n') ? '\n' : '') + value })
    extraLine.value = ''
  }
  adding.value = true
  await nextTick()
  lineInput.value?.inputRef?.focus()
}

async function load(initial = false) {
  const id = draft.value?.id ?? props.target.id
  if (!id || pending.value || draft.value?.busy) return
  request?.abort()
  const controller = new AbortController()
  request = controller
  failed.value = ''
  try {
    const data = await api<EntryDetail>('/planner/entries?' + new URLSearchParams({ id }), { signal: controller.signal })
    if (controller.signal.aborted || (draft.value?.version ?? 0) > data.entry.version) return
    if (data.entry.folder) return emit('back')
    if (data.entry.expiresAt && !dirty.value) return emit('quick', id)
    if (!draft.value) draft.value = props.store.begin(data.entry.parentId, data.entry)
    else props.store.reconcile(draft.value, data.entry)
    if (draft.value.values.body === data.entry.body && !dirty.value) links.value = data.links
    detail.value = data
    if (initial) {
      await nextTick()
      const childId = props.target.focusChildId
      const child = childId && editor.value?.querySelector<HTMLElement>(`[data-open-entry="${CSS.escape(childId)}"]`)
      if (child) child.focus()
      else focusEditor()
    }
  }
  catch (error) {
    if (controller.signal.aborted) return
    if (draft.value && error instanceof RequestError && error.status === 404) {
      props.store.reconcile(draft.value, null)
      return
    }
    failed.value = error instanceof RequestError ? error.message : 'Не удалось загрузить запись.'
  }
}

onMounted(async () => {
  const { id, parentId, day, startAt, endAt, draftKey } = props.target
  const local = props.store.drafts.value.find(item => draftKey === item.key || (id && item.id === id))
  if (local) {
    if (local.expiresAt && local.id) return emit('quick', local.id)
    draft.value = local
    focusEditor()
    await load(!!props.target.focusChildId)
    void props.store.flush(local)
  }
  else if (id) await load(true)
  else {
    const initial = props.target.title ? { title: props.target.title } : undefined
    const fresh = props.store.begin(parentId ?? null, undefined, initial, props.target.area)
    // Выбор дня сам по себе ещё не создаёт запись или черновик.
    if (day) fresh.base.startDate = fresh.values.startDate = day
    if (startAt) fresh.base.startAt = fresh.values.startAt = startAt
    if (endAt) fresh.base.endAt = fresh.values.endAt = endAt
    draft.value = fresh
    await nextTick()
    if (!initial) titleBox.value?.textareaRef?.focus()
  }
})
onBeforeUnmount(() => {
  request?.abort()
  const item = draft.value
  if (!item) return
  if (!item.id && !item.pending && !item.busy && !item.values.title.trim() && !item.values.body.trim()) props.store.discard(item)
  else props.store.release(item)
})
watch(() => draft.value?.id, (id) => {
  if (id && draft.value && !props.target.id) emit('identify', id, draft.value.key)
})
watch(() => draft.value?.version, async (version, _, cleanup) => {
  const current = values.value
  const id = draft.value?.id
  if (!version || !id || !current || dirty.value || version === detail.value?.entry.version
    || !current.body.includes('[[') || current.body === detail.value?.entry.body) return
  // Новые ссылки, вставленные как текст без выбора в подсказке, разрешает сервер.
  const bound = new Set(current.links?.map(link => link.at))
  if (!entryTokens(current.body).some(token => !bound.has(token.at))) return
  const controller = new AbortController()
  cleanup(() => controller.abort())
  const query = new URLSearchParams({ sourceId: id, version: String(version) })
  try {
    const result = await api<{ links: EntryLink[] | null }>('/planner/links?' + query, { signal: controller.signal })
    if (result.links && !dirty.value && draft.value?.version === version) links.value = result.links
  }
  catch { /* При открытии ссылки доступен обычный поиск цели. */ }
}, { flush: 'post' })

const invalidated = ref(false)
watch(() => props.updates, (updates) => {
  const current = draft.value?.id ?? props.target.id
  if (!current && !draft.value?.busy) return
  const related = new Set([current, ...links.value.map(item => item.targetId)])
  for (const link of values.value?.links ?? []) related.add(link.targetId)
  for (const item of entryPath.value) related.add(item.id)
  for (const item of detail.value?.children ?? []) related.add(item.id)
  for (const item of detail.value?.backlinks ?? []) related.add(item.id)
  if (!updates.length || updates.some(change => !change.entryIds || change.entryIds.some(id => related.has(id)))) {
    invalidated.value = true
  }
})
// Не теряем уведомление, если другой клиент успел сохранить правку между
// фиксацией нашего запроса и его ответом. При выборе периода проверится исходная версия.
watch([invalidated, () => draft.value?.busy, () => draft.value?.pending, pending, modal], () => {
  if (!invalidated.value || draft.value?.busy || draft.value?.pending || pending.value || modal.value === 'date') return
  invalidated.value = false
  void load()
})

function childChanged() {
  emit('changed')
  invalidated.value = true
}
watch(() => draft.value?.conflict, async (value) => {
  if (!value) return
  void textBox.value?.finish()
  markdown.value?.finish()
  await nextTick()
  conflict.value?.$el.focus()
})
function snapshot(fields: EntryFields) {
  const state = fields.done === null ? '' : fields.done ? 'Выполнено' : 'Не выполнено'
  const ticks = fields.checkedLines?.length ? 'Отмечено пунктов ' + fields.checkedLines.length : ''
  const notice = fields.startAt || fields.startDate || fields.reminder === 'off'
    ? reminderLabels[effectiveReminder(fields.reminder, !!fields.startAt)] : ''
  return { title: fields.title, text: fields.body, details: [calendarPeriod(fields, clock.value), notice, state, ticks].filter(Boolean) }
}
async function resolve(local: boolean) {
  if (!draft.value) return
  await props.store.resolve(draft.value, local)
  if (!local && !draft.value.id) emit('back')
  else {
    await load()
    focusEditor()
  }
}

function clearProblem() {
  problem.value = undefined
  accepted.length = 0
  proposedDate = undefined
  proposedMove = undefined
}
function openDates(time = false) {
  request?.abort()
  chooseTime.value = time
  modal.value = 'date'
}
watch(modal, (value, previous) => {
  clearProblem()
  if (!value && previous === 'date') void nextTick(() => {
    const target = chooseTime.value && timeButton.value ? timeButton.value : dateButton.value
    target?.$el.focus({ preventScroll: true })
    void load()
  })
})

async function retry() {
  const current = draft.value
  if (!current) return
  const error = await props.store.flush(current)
  // При выборе времени до ввода заголовка границы впервые проверит автосохранение.
  if (error?.details?.extension && !modal.value && current === draft.value) {
    openDates()
    await nextTick()
    const { startAt, endAt, startDate, endDate } = current.values
    proposedDate = { startAt, endAt, startDate, endDate }
    problem.value = error
  }
}

async function saveDate(period: EntryPeriod, extending = false) {
  const current = draft.value
  if (!current || current.busy || pending.value) return
  if (!extending) clearProblem()
  const { startAt, endAt, startDate, endDate, reminder } = current.values
  edit(period)
  const error = extending ? await props.store.extend(current, accepted) : await props.store.flush(current)
  if (error && !current.conflict && !current.pending) {
    // Отклонённый период остаётся в диалоге. При его закрытии черновик не повторяет неверную правку.
    edit({ startAt, endAt, startDate, endDate, reminder })
    proposedDate = period
    problem.value = error
    return
  }
  modal.value = undefined
}

async function perform(command: EntryCommand, extending = false) {
  if (!manageable.value) return
  if (!extending) clearProblem()
  request?.abort()
  const result = await send([command, ...accepted], (error) => {
    proposedMove = command
    problem.value = error
  })
  if (!result && problem.value) return
  if (result && command.op === 'pin') {
    const current = draft.value
    const receipt = result.entries.find(entry => entry.id === command.id)
    if (receipt && current?.id === receipt.id && current.version === command.expectedVersion) {
      current.version = receipt.version
      if (detail.value) detail.value = { ...detail.value, entry: { ...detail.value.entry, pinned: command.pinned, version: receipt.version } }
    }
  }
  modal.value = undefined
  if (result && command.op === 'move' && command.area) emit('list', command.area)
  else if (result && command.op === 'delete') emit('back')
  else await load()
}
function extend() {
  if (!extension.value || pending.value || draft.value?.busy) return
  accepted.push(extension.value.command)
  problem.value = undefined
  if (proposedDate) void saveDate(proposedDate, true)
  else if (proposedMove) void perform(proposedMove, true)
}
function act(op: 'delete') {
  const current = draft.value
  if (current?.id) void perform({ op, id: current.id, expectedVersion: current.version })
}

const menu = computed<DropdownMenuItem[][]>(() => {
  const current = draft.value!
  const actions: DropdownMenuItem[] = notebook.value ? [
    { label: 'Найти в заметке', onSelect: () => { find(true) } },
    { label: 'Переименовать', onSelect: renameNote },
  ] : [
    { label: 'Дата и время', onSelect: () => openDates() },
    { label: current.values.done === null ? 'Сделать делом' : 'Убрать галочку дела',
      onSelect: () => edit({ done: current.values.done === null ? false : null }) },
  ]
  if (current.values.checkedLines) actions.push({ label: 'Изменить список', onSelect: () => { void textBox.value?.startEditing() } })
  if (!current.id) return [actions]
  if (notebook.value) {
    actions.push({ label: 'Прошлые версии', onSelect: () => { void openVersions() } })
    // У только что созданной заметки есть квитанция, но ещё нет снимка чтения.
    const pinned = detail.value?.entry.pinned ?? false
    actions.push({
      label: pinned ? 'Открепить' : 'Закрепить', disabled: !manageable.value,
      onSelect: () => {
        if (current.id && current.version !== undefined) {
          void perform({ op: 'pin', id: current.id, expectedVersion: current.version, pinned: !pinned })
        }
      },
    })
  }
  const placement: DropdownMenuItem[] = [
    { label: 'Переместить', disabled: !manageable.value, onSelect: () => { modal.value = 'parent' } },
    { label: notebook.value ? 'Перенести в ежедневник' : 'Перенести в заметки', disabled: !manageable.value, onSelect: () => {
      void perform({ op: 'move', id: current.id!, expectedVersion: current.version, parentId: null, area: notebook.value ? 'planner' : 'notes' })
    } },
  ]
  if (!notebook.value) placement.push({ label: 'Изменить порядок', disabled: !manageable.value, onSelect: () => { modal.value = 'order' } })
  if (!current.parentId && (props.sections.length || current.labelSectionId)) {
    placement.push({ label: 'Метка раздела', disabled: !manageable.value, onSelect: () => { modal.value = 'label' } })
  }
  const planner = notebook.value ? [] : [[
    { label: 'Память', onSelect: () => emit('memory') },
    { label: 'Архив быстрых заметок', onSelect: () => emit('archive') },
  ]]
  return [actions, placement, ...planner, [
    { label: 'Удалить', color: 'error', disabled: !manageable.value, onSelect: () => { modal.value = 'delete' } },
  ]]
})
</script>

<template>
  <main
    ref="editor" class="flex min-h-0 min-w-0 flex-col bg-default pb-[var(--workspace-bottom-inset)] outline-none"
    :aria-label="notebook ? 'Заметка' : 'Запись ежедневника'" tabindex="-1"
    @paste.capture="attachable && markdown?.paste($event)"
    @dragover.capture="attachable && markdown?.drag($event)" @dragleave.capture="attachable && markdown?.drag($event)"
    @drop.capture="attachable && markdown?.drag($event)"
  >
    <Teleport to="#page-actions">
      <div v-show="!versions" class="contents">
        <UButton
          v-if="!notebook" ref="backButton" icon="i-lucide-chevron-left" variant="link" class="min-h-11 min-w-0 gap-0.5 px-2"
          @click="emit('back')"
        >
          <span class="truncate">{{ back }}</span>
        </UButton>
        <nav
          v-else-if="entryPath.length" aria-label="Путь к заметке"
          class="min-w-0 truncate ps-2 text-[13.5px] text-muted" :class="{ 'max-w-[35%]': showStatus }"
        >
          {{ entryPath.map(parent => parent.title).join(' / ') }}
        </nav>
        <div class="ms-auto" />
        <DocumentStatus
          v-if="draft" :draft="draft" :dirty="dirty" :validation="validation" :online="store.online.value"
          :class="showStatus ? 'flex-1' : 'sr-only'" status-test-id="entry-save-status" @retry="retry"
        />
        <UButton
          v-if="attachable && !viewingNote" aria-label="Добавить картинку или файл" title="Добавить картинку или файл"
          icon="i-lucide-paperclip" variant="ghost" color="neutral" class="size-11 shrink-0 justify-center"
          @pointerdown.prevent @click="markdown?.pickFiles()"
        />
        <div v-if="notebook" id="entry-outline" class="contents" />
        <UButton
          v-if="notebook && draft && !draft.conflict" :icon="viewingNote ? 'i-lucide-pencil' : 'i-lucide-book-open'"
          :aria-label="modeAction" :title="modeAction" :aria-keyshortcuts="desktop ? 'Control+E Meta+E' : undefined"
          variant="ghost" color="neutral" class="size-11 shrink-0 justify-center text-highlighted!"
          :disabled="pending" @click="toggleNoteMode"
        />
        <UDropdownMenu v-if="draft && !draft.conflict" :items="menu" :modal="!notebook" :content="{ align: 'end', onCloseAutoFocus: closeMenu }">
          <UButton ref="menuButton" aria-label="Действия с записью" icon="i-lucide-ellipsis" variant="ghost" color="neutral" class="size-11 shrink-0 justify-center" />
        </UDropdownMenu>
      </div>
    </Teleport>
    <div v-if="notebook" id="entry-find" class="shrink-0" />
    <div data-entry-scroll class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-8 pt-3.5 pb-12 max-[820px]:px-[18px] max-[820px]:pt-2">
      <div class="mx-auto max-w-[780px]">
        <UAlert
          v-if="failed" :title="failed" color="error" variant="soft"
          :actions="[{ label: 'Повторить', onClick: () => load(true) }]"
        />
        <template v-if="draft && values">
          <DocumentConflict
            v-if="draft.conflict" ref="conflict" tabindex="-1" data-testid="entry-conflict"
            :local="snapshot(values)" :remote="draft.conflict.remote && snapshot(draft.conflict.remote)"
            :busy="draft.busy" :error="draft.error" @resolve="resolve"
          />
          <div :inert="!!draft.conflict || pending">
            <div v-chat-row="detail?.entry" class="flex items-start">
              <TaskCheck
                v-if="values.done !== null" :model-value="values.done" aria-label="Дело выполнено"
                class="-ms-3 -mt-1" @update:model-value="edit({ done: $event })"
              />
              <div class="relative min-w-0 flex-1">
                <UTextarea
                  ref="titleBox" :model-value="values.title" :readonly="viewingNote" placeholder="Заголовок" aria-label="Заголовок"
                  :rows="1" autoresize :maxlength="300" variant="none" class="w-full"
                  :ui="{ base: 'resize-none p-0 pb-3.5 text-[27px]! max-[820px]:text-[23px]! leading-tight font-semibold tracking-tight text-highlighted focus-visible:ring-2 focus-visible:ring-primary' }"
                  :class="{ 'line-through text-muted': values.done }"
                  @update:model-value="!viewingNote && edit({ title: String($event) })"
                  @keydown.enter="enterText"
                />
                <div
                  v-if="notebook" id="entry-title-matches" aria-hidden="true"
                  class="pointer-events-none absolute inset-0 text-[27px] leading-tight font-semibold tracking-tight whitespace-pre-wrap text-transparent max-[820px]:text-[23px] [overflow-wrap:break-word]"
                />
              </div>
            </div>
            <div v-if="!notebook" class="flex min-w-0 flex-wrap items-center gap-x-3 text-sm text-muted">
              <UButton
                ref="dateButton" variant="link" class="min-h-11 min-w-0 px-0 text-start wrap-anywhere" data-testid="planner-set-date"
                @click="openDates()"
              >{{ period || 'Дата и время' }}</UButton>
              <UDropdownMenu v-if="reminder && !draft.conflict" :items="reminderMenu" :content="{ align: 'start' }">
                <UButton
                  type="button" title="Напоминание" :aria-label="`Напоминание — ${reminderLabels[reminder]}`"
                  icon="i-lucide-bell" variant="ghost" :color="reminder === 'off' ? 'neutral' : 'primary'"
                  class="min-h-11 shrink-0 gap-1.5 px-2" :class="{ 'text-muted': reminder === 'off' }"
                >{{ reminderLabels[reminder] }}</UButton>
              </UDropdownMenu>
              <UButton
                v-if="values.startDate" ref="timeButton" variant="link" class="min-h-11 shrink-0 px-0"
                @click="openDates(true)"
              >Задать время</UButton>
              <span v-if="label" class="min-w-0 truncate">{{ label }}</span>
            </div>
            <LazyNotebookEditor
              v-if="richText" :key="draft.area" ref="markdown" :text="values.body" :autofocus="!!target.title"
              :note-title="notebook ? values.title : undefined" :desktop="desktop" :read-only="viewingNote"
              :label="notebook ? 'Текст заметки' : 'Текст записи'" :links="links" :chosen="values.links"
              :files="detail?.files" :quick="!!draft.expiresAt" @uploading="uploading = $event"
              @edit="edit" @follow="follow"
            />
            <DocumentText v-else ref="textBox" label="Текст записи" :text="values.body" phones @edit="edit({ body: $event })">
              <template v-if="values.checkedLines" #default>
                <div v-for="(line, index) in lines" :key="index" class="flex min-h-11 items-center gap-1 border-b border-default text-[15px]">
                  <UCheckbox
                    :aria-label="line" :model-value="checked.has(index)"
                    class="-ms-3" :ui="plannerCheck"
                    @update:model-value="toggle(index)"
                  />
                  <PhoneText :text="line" class="min-w-0 wrap-anywhere" :class="checked.has(index) && 'text-muted line-through'" />
                </div>
                <form v-if="adding" class="mt-1 flex gap-1" @submit.prevent="addLine">
                  <UInput ref="lineInput" v-model="extraLine" aria-label="Новый пункт" class="min-w-0 flex-1" @keydown.esc="adding = false" />
                  <UButton type="submit" variant="link" :disabled="!extraLine.trim()">Добавить</UButton>
                </form>
                <UButton v-else variant="link" class="px-0" @click="addLine">Добавить</UButton>
              </template>
            </DocumentText>
            <template v-if="!notebook && draft.id">
              <h2 v-if="detail?.children.length" class="mt-2 mb-1 text-[13px] text-muted">
                Подзаписи<span v-if="detail.entry.taskCount">, {{ detail.entry.doneCount }} из {{ detail.entry.taskCount }}</span>
              </h2>
              <PlannerRow
                v-for="child in detail?.children" :key="child.id" :entry="child" :sections="sections" :time-zone="timeZone"
                @open="emit('open', { id: $event, area: child.area, parentId: child.parentId ?? undefined }, name)" @changed="childChanged"
              />
              <UButton v-if="entryPath.length < 4" variant="link" class="px-0" @click="addChild">Добавить подзапись</UButton>
            </template>
            <section v-if="detail?.backlinks.length" aria-label="Ссылаются сюда" class="mt-11 border-t border-default pt-4">
              <h2 class="mb-1 text-[13px] font-medium text-muted">Ссылаются сюда</h2>
              <UButton
                v-for="source in detail.backlinks" :key="source.id" :data-open-entry="source.id"
                variant="link" class="flex min-h-11 w-full flex-col items-start gap-0.5 px-0 text-start"
                @click="openRelated(source.id, source.area)"
              >
                <span class="max-w-full truncate">{{ source.title || 'Без названия' }}</span>
                <span v-if="source.excerpt" class="w-full truncate text-[13px] font-normal text-muted">{{ source.excerpt }}</span>
              </UButton>
            </section>
          </div>
        </template>
      </div>
    </div>
    <div id="entry-toolbar" class="shrink-0" />
    <UModal v-if="choices" open title="Куда ведёт ссылка?" @update:open="!$event && (choices = undefined)">
      <template #body>
        <UButton
          v-for="choice in choices.items" :key="choice.id" variant="ghost" color="neutral" class="min-h-11 w-full text-start"
          @click="bindTarget(choices.token, choice)"
        >{{ [choice.area === 'notes' ? 'Заметки' : 'Ежедневник', ...choice.path, choice.title].join(' / ') }}</UButton>
      </template>
    </UModal>
    <PlannerDates
      v-if="modal === 'date' && values" :time-zone="timeZone" :period="values" :choose-time="chooseTime"
      :busy="draft?.busy" :problem="problem?.message" :extension="extension?.label"
      @close="modal = undefined" @save="saveDate" @clear-problem="clearProblem" @extend="extend"
    />
    <UModal v-else-if="modal === 'delete'" open title="Удалить запись?" :ui="{ content: 'max-w-sm' }" @update:open="!$event && (modal = undefined)">
      <template #body>
        <p v-if="detail?.children.length" class="mb-3 text-sm">Вместе с ней удалятся все подзаписи.</p>
        <div class="flex justify-end gap-2">
          <UButton variant="ghost" color="neutral" @click="modal = undefined">Отмена</UButton>
          <UButton color="error" :loading="pending" @click="act('delete')">Удалить</UButton>
        </div>
      </template>
    </UModal>
    <PlannerPlacement
      v-else-if="modal && modal !== 'date' && draft?.id && draft.version" :id="draft.id" :mode="modal" :parent-id="draft.parentId"
      :area="draft.area"
      :sections="sections" :version="draft.version" :busy="pending" :problem="problem?.message" :extension="extension?.label"
      @close="modal = undefined" @save="perform" @extend="extend"
    />
  </main>
</template>

<style scoped>
[data-entry-scroll]::after {
  display: block;
  height: var(--heading-space, 0);
  content: '';
}
</style>
