<script setup lang="ts">
import { entryLines, type EntryItem, type EntryPreview } from '#shared/planner'
import { entryDirty, entryValidation, type EntryDraft, type EntryFields } from '~/composables/useEntryDrafts'
import { RequestError } from '~/composables/useNoteApi'
import { notePreviewText } from '~/utils/noteMarkdown'
import { quickNoteDaysLeft } from '~/utils/quickNote'

const props = defineProps<{
  items: EntryPreview[]
  timeZone: string
  inTasks?: boolean
  searching?: boolean
  store: ReturnType<typeof useEntryDrafts>
}>()
const emit = defineEmits<{ changed: [] }>()
const inputLabel = computed(() => props.inTasks ? 'Быстрая запись' : 'Быстрая заметка')
const api = useNoteApi()
const { vChatRow } = useChatHighlights()
const toast = useToast()
const hintId = useId()
const root = useTemplateRef('root')
const list = useTemplateRef('list')
const addInput = useTemplateRef('addInput')
const quickTarget = useAccountState<string | undefined>('open-quick-note')
const composer = useAccountState('planner-quick-note', () => ({
  body: '',
  busy: false,
  error: '',
  attempt: null as { body: string, clientId: string } | null,
  revision: 0,
}))

type QuickEntry = Pick<EntryPreview, 'id' | 'title' | 'preview' | 'version' | 'expiresAt' | 'checkedLines' | 'lineCount'>
type Editor = {
  entry: QuickEntry
  index: number
  draft?: EntryDraft
  loading: boolean
  refresh: boolean
  error: string
  focusOnOpen: boolean
}
const editor = shallowRef<Editor>()
const moving = ref<string>()
const removed = reactive(new Map<string, number>())
const { send } = useEntryAction(() => emit('changed'))
const localDrafts = computed(() => new Map(props.store.drafts.value
  .flatMap(draft => draft.expiresAt && draft.id ? [[draft.id, draft] as const] : [])))
const clock = useQuickNoteClock(() => props.items.map(item => item.expiresAt), props.timeZone)
const rows = computed(() => {
  const entries: QuickEntry[] = props.items.filter(item => item.version > (removed.get(item.id) ?? 0))
  const ids = new Set(entries.map(entry => entry.id))
  for (const [id, draft] of localDrafts.value) {
    if (props.searching || ids.has(id) || removed.has(id) || draft.version === undefined) continue
    const { title, body, checkedLines } = draft.values
    entries.push({ id, title, preview: body, version: draft.version, expiresAt: draft.expiresAt, checkedLines })
  }

  const current = editor.value
  if (current) {
    const index = entries.findIndex(entry => entry.id === current.entry.id)
    const entry = index < 0 ? current.entry : entries.splice(index, 1)[0]!
    entries.splice(current.index, 0, entry)
  }

  return entries.map((entry) => {
    const draft = localDrafts.value.get(entry.id)
    const lines = entryLines(draft?.values.body ?? entry.preview)
    const title = draft?.values.title ?? entry.title
    const text = [title, ...lines.map(line => notePreviewText(line, title))].filter(Boolean).join(', ') || 'Без названия'
    const lineCount = draft ? lines.length : entry.lineCount ?? lines.length
    const checked = draft ? draft.values.checkedLines : entry.checkedLines
    const expiring = quickNoteDaysLeft(entry.expiresAt, props.timeZone, clock.value) === 1
    return {
      entry, draft, text,
      caption: draft ? 'Черновик' : [
        lineCount > 1 ? `${checked?.length ?? 0} из ${lineCount}` : '',
        expiring ? 'ещё 1 день' : '',
      ].filter(Boolean).join(' · '),
    }
  })
})

watch(() => composer.value.body, () => { composer.value.error = '' })
watch(() => composer.value.revision, () => emit('changed'))

async function save() {
  const { body, busy, attempt } = composer.value
  if (busy || !body.trim()) return
  const request = attempt?.body === body ? attempt : { body, clientId: newClientId() }
  composer.value.attempt = request
  composer.value.busy = true
  composer.value.error = ''
  try {
    await api('/planner/entries', {
      method: 'POST',
      body: { clientId: request.clientId, commands: [{ op: 'create', quick: true, body }] },
    })
    if (composer.value.body === body) composer.value.body = ''
    composer.value.attempt = null
    composer.value.revision++
  }
  catch (error) {
    composer.value.error = error instanceof RequestError ? error.message : 'Не удалось сохранить заметку. Проверьте подключение.'
  }
  finally { composer.value.busy = false }
}

function onEnter(event: KeyboardEvent) {
  if (event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  if (!event.repeat) void save()
}

function activeQuick(entry: EntryItem | null | undefined): entry is EntryItem {
  return entry?.area === 'planner' && entry.expiresAt !== null && Date.parse(entry.expiresAt) > Date.now()
}

async function load(current: Editor) {
  const draft = current.draft
  if (current.loading || draft?.busy || draft?.pending || moving.value === current.entry.id) return
  current.loading = true
  current.refresh = false
  current.error = ''
  const version = draft?.version
  const editId = draft?.editId
  try {
    const remote = await props.store.get(current.entry.id)
    if (editor.value !== current) return
    if (draft && (draft.busy || draft.pending || draft.version !== version || draft.editId !== editId)) {
      current.refresh = true
      return
    }
    if (activeQuick(remote)) {
      if (draft) props.store.reconcile(draft, remote)
      else current.draft = props.store.begin(remote.parentId, remote)
    }
    else if (draft && entryDirty(draft)) {
      props.store.reconcile(draft, null)
    }
    else if (draft) collapse(editorHasFocus())
    else current.error = 'Эта быстрая заметка больше недоступна.'
  }
  catch {
    if (editor.value === current) current.error = 'Не удалось загрузить заметку.'
  }
  finally { current.loading = false }
}

watch(() => props.items, (items) => {
  for (const id of removed.keys()) {
    if (!items.some(item => item.id === id)) removed.delete(id)
  }
  if (editor.value) editor.value.refresh = true
})

watch(() => {
  const current = editor.value
  return !!current?.refresh && !current.loading && !current.draft?.busy && !current.draft?.pending && moving.value !== current.entry.id
}, (ready) => {
  if (ready && editor.value) void load(editor.value)
})

function expand(entry: QuickEntry, index: number, focusOnOpen: boolean, remote?: EntryItem) {
  collapse()
  const draft = localDrafts.value.get(entry.id)
  const current = shallowReactive<Editor>({
    entry, index, draft, loading: false, refresh: false, error: '', focusOnOpen,
  })
  editor.value = current
  if (draft?.pending) void props.store.flush(draft)
  else if (remote) {
    if (draft) props.store.reconcile(draft, remote)
    else current.draft = props.store.begin(remote.parentId, remote)
  }
  else void load(current)
}

function expandFromRow(entry: QuickEntry, index: number, event: MouseEvent) {
  expand(entry, index, event.detail === 0 || !window.matchMedia('(max-width: 820px)').matches)
}

function editorElement() {
  return list.value?.querySelector<HTMLElement>('[data-testid="quick-note-editor"]')
}

function editorHasFocus() {
  return !!editorElement()?.contains(document.activeElement)
}

function collapse(restoreFocus = false) {
  const current = editor.value
  if (!current) return
  editor.value = undefined
  if (current.draft) props.store.release(current.draft)
  if (restoreFocus) {
    void nextTick(() => {
      const row = list.value?.querySelector<HTMLElement>(`[data-quick-note-id="${CSS.escape(current.entry.id)}"] [data-testid="quick-note-open"]`)
      const target = row ?? addInput.value?.textareaRef ?? root.value
      target?.focus({ preventScroll: true })
    })
  }
}

function outside(event: PointerEvent) {
  if (editor.value && event.target instanceof Node && !editorElement()?.contains(event.target)) collapse()
}

function escape(event: KeyboardEvent) {
  if (!editor.value || event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
  if (event.target !== document.body && !(event.target instanceof Node && editorElement()?.contains(event.target))) return
  event.preventDefault()
  collapse(true)
}

onMounted(() => {
  document.addEventListener('pointerdown', outside)
  document.addEventListener('keydown', escape)
  if (!props.inTasks) return
  watch(quickTarget, async (id, _, cleanup) => {
    if (!id) return
    let active = true
    cleanup(() => { active = false })
    try {
      const index = rows.value.findIndex(row => row.entry.id === id)
      const entry = rows.value[index]?.entry
      if (entry) expand(entry, index, true)
      else {
        const remote = await props.store.get(id)
        if (!active) return
        if (!activeQuick(remote)) {
          toast.add({ color: 'error', title: 'Эта быстрая заметка больше недоступна.' })
          return
        }
        expand(remote, 0, true, remote)
      }
      await nextTick()
      if (active) editorElement()?.scrollIntoView({ block: 'nearest' })
    }
    catch {
      if (active) toast.add({ color: 'error', title: 'Не удалось загрузить заметку.' })
    }
    finally {
      if (active) quickTarget.value = undefined
    }
  }, { immediate: true })
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', outside)
  document.removeEventListener('keydown', escape)
  collapse()
})

const remoteConflict = computed(() => {
  const conflict = editor.value?.draft?.conflict
  return activeQuick(conflict?.remote) ? conflict : undefined
})

function edit(patch: Partial<EntryFields>) {
  const draft = editor.value?.draft
  if (draft) props.store.update(draft, patch)
}

function retrySave() {
  const draft = editor.value?.draft
  if (draft) void props.store.flush(draft)
}

function retryLoad() {
  if (editor.value) void load(editor.value)
}

async function resolve(keepLocal: boolean) {
  const current = editor.value
  const draft = current?.draft
  if (!current || !draft?.conflict || draft.busy || moving.value) return
  if (activeQuick(draft.conflict.remote)) {
    await props.store.resolve(draft, keepLocal)
    return
  }
  if (keepLocal) {
    if (entryValidation(draft.values)) return
    moving.value = current.entry.id
    try {
      const { title, body, checkedLines } = draft.values
      if (!await send({ op: 'create', quick: true, title, body, checkedLines })) return
    }
    finally { moving.value = undefined }
  }
  props.store.discard(draft)
  if (editor.value === current) collapse(true)
}

function offerUndo(groupId: string, title: string) {
  const clientId = newClientId()
  async function undo() {
    try {
      await api('/undo', { method: 'POST', notifySelf: true, body: { groupId, clientId } })
      emit('changed')
    }
    catch (error) {
      toast.add({
        color: 'error',
        title: error instanceof RequestError ? error.message : 'Не удалось отменить изменение.',
        actions: [{ label: 'Повторить', onClick: undo }],
      })
    }
  }
  toast.add({ title, duration: 8000, actions: [{ label: 'Отменить', onClick: undo }] })
}

async function transfer(entry: QuickEntry, target: 'planner' | 'notes' | 'archive') {
  if (moving.value) return
  const current = editor.value?.entry.id === entry.id ? editor.value : undefined
  const draft = current?.draft ?? localDrafts.value.get(entry.id)
  if (draft?.busy || draft?.conflict) return
  moving.value = entry.id
  try {
    if (draft && entryDirty(draft)) {
      await props.store.flush(draft)
      if (entryDirty(draft)) return
    }
    const expectedVersion = draft?.version ?? entry.version
    const result = await send(target === 'archive' ? { op: 'archiveQuick', id: entry.id, expectedVersion }
      : { op: 'keep', area: target, id: entry.id, expectedVersion })
    if (!result) return
    const focused = document.activeElement
    const restoreFocus = focused?.closest('[data-quick-note-id]')?.getAttribute('data-quick-note-id') === entry.id
      || (current && focused === document.body)
    removed.set(entry.id, result.entries.find(item => item.id === entry.id)?.version ?? expectedVersion)
    if (current && editor.value === current) collapse(restoreFocus)
    else if (restoreFocus) {
      void nextTick(() => (addInput.value?.textareaRef ?? root.value)?.focus({ preventScroll: true }))
    }
    offerUndo(result.groupId, target === 'archive' ? 'Убрано в архив' : target === 'notes' ? 'Перенесено в «Заметки»' : 'Перенесено в «Дела»')
  }
  finally { moving.value = undefined }
}
</script>

<template>
  <section ref="root" aria-label="Быстрые заметки" data-testid="quick-notes" tabindex="-1" class="min-w-0 rounded-[14px] bg-elevated p-1">
    <form
      v-if="!searching" class="flex min-w-0 items-start gap-1 rounded-[10px] ps-3 pe-1 focus-within:ring-2 focus-within:ring-primary"
      :aria-busy="composer.busy" @submit.prevent="save"
    >
      <UTextarea
        ref="addInput" v-model="composer.body" :rows="1" :maxrows="5" autoresize variant="none" :readonly="composer.busy"
        :aria-label="inputLabel" :aria-describedby="hintId" :placeholder="inputLabel + '…'" enterkeyhint="send"
        data-testid="quick-note-input" class="min-w-0 flex-1"
        :ui="{ base: 'min-h-11 resize-none px-0 py-2.5 text-[15px] leading-6 max-[820px]:text-base' }"
        @keydown.enter="onEnter"
      />
      <UButton
        type="submit" icon="i-lucide-corner-down-left" variant="ghost" color="neutral" :loading="composer.busy"
        :disabled="!composer.body.trim()" aria-label="Сохранить быструю заметку" title="Сохранить (Enter)"
        data-testid="quick-note-save" class="size-10 shrink-0 justify-center self-center max-[820px]:size-11" @mousedown.prevent
      />
      <span :id="hintId" class="sr-only">Enter сохраняет заметку. Shift+Enter добавляет строку.</span>
    </form>

    <p v-if="!searching && composer.error" role="alert" class="px-3 py-1 text-sm text-error">{{ composer.error }}</p>

    <ul v-if="rows.length" ref="list">
      <li v-for="({ entry, draft, text, caption }, index) in rows" :key="entry.id" v-chat-row="entry" :data-quick-note-id="entry.id">
        <div
          v-if="editor?.entry.id === entry.id" data-testid="quick-note-editor"
          class="my-1 min-w-0 rounded-[10px] border border-default bg-default px-3 py-1" @keydown.esc.stop="escape"
        >
          <p v-if="editor.error" role="alert" class="text-sm text-error">
            {{ editor.error }}
            <UButton type="button" variant="link" @click="retryLoad">Повторить</UButton>
          </p>
          <QuickNoteInline
            v-if="editor.draft" :draft="editor.draft" :online="store.online.value" :moving="!!moving"
            :focus-on-open="editor.focusOnOpen" :conflict-remote="remoteConflict"
            @edit="edit" @retry="retrySave"
            @resolve="resolve" @transfer="transfer(entry, $event)"
          />
          <p v-else-if="editor.loading" class="py-2 text-sm text-muted" role="status">Загрузка…</p>
        </div>
        <div v-else class="quick-note-row relative isolate flex min-h-[34px] min-w-0 items-center gap-2.5 rounded-[10px] px-3 max-[820px]:min-h-11">
          <button
            type="button" class="absolute inset-0 w-full rounded-[10px] focus-visible:outline-2 focus-visible:outline-primary"
            :aria-label="`Открыть заметку «${text}»`" :aria-expanded="false" data-testid="quick-note-open"
            @click="expandFromRow(entry, index, $event)"
          />
          <PhoneText :text="text" class="min-w-0 flex-1 truncate text-[15px] max-[820px]:text-base" />
          <span class="quick-note-caption shrink-0 text-[13px] whitespace-nowrap text-muted tabular-nums">
            {{ caption }}
          </span>
          <UButton
            v-if="!draft?.conflict" type="button" icon="i-lucide-check" color="neutral" variant="ghost"
            class="quick-note-archive absolute end-1 z-20 size-7 justify-center p-0" aria-label="Убрать" title="Убрать"
            :disabled="!!moving || draft?.busy" @click="transfer(entry, 'archive')"
          />
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.quick-note-row:hover,
.quick-note-row:focus-within {
  background: var(--ui-border);
}

.quick-note-archive {
  display: none;
}

@media (min-width: 821px) and (pointer: fine) {
  .quick-note-row button {
    min-block-size: 0;
  }

  .quick-note-row:hover:has(.quick-note-archive) .quick-note-caption,
  .quick-note-row:focus-within:has(.quick-note-archive) .quick-note-caption {
    visibility: hidden;
  }

  .quick-note-archive {
    display: inline-flex;
    opacity: 0;
  }

  .quick-note-row:hover .quick-note-archive,
  .quick-note-row:focus-within .quick-note-archive {
    opacity: 1;
  }
}
</style>
