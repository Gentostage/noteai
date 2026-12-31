<script setup lang="ts">
import type { Board, BoardRelation } from '#shared/boards'
import type { EntryArea, EntryCommand, EntryDetail } from '#shared/planner'
import { draftEntry, entryValidation, type EntryDraft, type EntryFields } from '~/composables/useEntryDrafts'
import { RequestError } from '~/composables/useNoteApi'
import type { EntryTarget } from '~/composables/usePlannerPages'
import { workspaceViewport } from '~/composables/useWorkspaceViewport'
import { calendarPeriod, calendarTime } from '~/utils/plannerCalendar'

const props = defineProps<{
  board?: Board
  boardId: string
  cardId: string
  timeZone: string
  store: ReturnType<typeof useEntryDrafts>
}>()
const emit = defineEmits<{
  close: []
  open: [target: EntryTarget, origin: string]
  changed: []
  entriesChanged: []
  deleted: []
  moved: [boardId: string, cardId: string]
}>()
const { wide, size } = inject(workspaceViewport)!
const api = useNoteApi()
const markdown = useTemplateRef('markdown')
const add = useTemplateRef('add')
const close = useTemplateRef('close')
const picking = ref(false)
const confirming = ref(false)
const failed = ref('')
const draft = shallowRef<EntryDraft>()
const detail = shallowRef<EntryDetail>()
const uploading = ref(false)
const action = useEntryAction(() => emit('changed'))
const { send, pending } = action
const { values, links, follow, choices, bindTarget, dirty, prepareNavigation } =
  useEntryLinks(props.store, draft, detail, uploading, failed, action, openRelated)
const clock = computed(() => calendarTime(props.timeZone))
const validation = computed(() => values.value &&
  (values.value.title.trim() ? entryValidation(values.value) : 'Укажите название карточки.'))
const column = computed(() => props.board?.columns.find(item => item.cards.some(card => card.id === props.cardId)))
const card = computed(() => column.value?.cards.find(item => item.id === props.cardId))
const related = computed(() => card.value?.related ?? [])
const recoveryColumn = ref('')
const lostColumn = computed(() => draft.value?.conflict?.remote === null
  && !props.board?.columns.some(item => item.id === draft.value?.parentId))
const canRecover = computed(() => !card.value
  && (!lostColumn.value || props.board?.columns.some(item => item.id === recoveryColumn.value) === true))
const content = computed(() => ({
  style: wide.value ? undefined : size.value ?? { top: '0px', height: '100dvh' },
  onOpenAutoFocus(event: Event) {
    event.preventDefault()
    close.value?.$el.focus({ preventScroll: true })
  },
  onCloseAutoFocus: (event: Event) => event.preventDefault(),
}))
let request: AbortController | undefined

function openRelated(id: string, area: EntryArea, created?: boolean) {
  if (created) emit('entriesChanged')
  emit('open', { id, area }, values.value?.title || props.board?.title || 'Доска')
}

async function load() {
  request?.abort()
  const controller = new AbortController()
  request = controller
  failed.value = ''
  try {
    const data = await api<EntryDetail>('/planner/entries?' + new URLSearchParams({ id: props.cardId }), { signal: controller.signal })
    if (controller.signal.aborted || data.entry.version < (draft.value?.version ?? 0)) return
    if (data.entry.area !== 'boards' || data.entry.folder) return emit('close')
    const entry = draftEntry(data)
    if (!draft.value) draft.value = props.store.begin(entry.parentId, entry)
    else props.store.reconcile(draft.value, entry)
    if (entry.board && entry.board.id !== props.boardId) emit('moved', entry.board.id, entry.id)
    if (draft.value.values.body === data.entry.body && !dirty.value) links.value = data.links
    detail.value = data
  }
  catch (error) {
    if (controller.signal.aborted) return
    if (error instanceof RequestError && error.status === 404) {
      if (draft.value && (dirty.value || uploading.value)) props.store.reconcile(draft.value, null)
      else emit('close')
    }
    else failed.value = 'Не удалось загрузить карточку.'
  }
}

onMounted(async () => {
  const local = props.store.drafts.value.find(item => (item.id ?? item.board?.cardId) === props.cardId)
  draft.value = local
  await load()
  if (local) void props.store.flush(local)
})
onBeforeUnmount(() => {
  request?.abort()
  if (draft.value) props.store.release(draft.value)
})

// Список и колонка следуют за доской сразу. Текст сверяем после квитанции своей правки.
watch(() => draft.value?.conflict?.remote === null, (deleted) => {
  // Отказ при сохранении может прийти до уведомления об удалении всей колонки.
  if (deleted && card.value) emit('changed')
})
watch([() => props.board, () => !!draft.value?.busy, () => !!draft.value?.pending, pending], () => {
  if (draft.value?.busy || draft.value?.pending || pending.value) return
  if (!card.value || card.value.version > (draft.value?.version ?? 0) || links.value.length) void load()
})

function edit(patch: Partial<EntryFields>) {
  if (draft.value) props.store.update(draft.value, patch)
}

async function resolve(local: boolean) {
  const item = draft.value
  if (!item) return
  if (local && lostColumn.value) {
    if (!canRecover.value) return
    item.parentId = recoveryColumn.value
  }
  await props.store.resolve(item, local)
  if (!local && !item.id) emit('close')
  else if (item.id) await load()
}

watch(() => draft.value?.id, (id) => {
  if (id && id !== props.cardId) emit('moved', props.boardId, id)
})

async function change(command: (id: string, version: number) => EntryCommand[]) {
  const item = draft.value
  if (!item || pending.value || !await prepareNavigation(item) || !item.id || !item.version) return false
  const result = await send(command(item.id, item.version))
  if (!result) return false
  const receipt = result.entries.find(row => row.id === item.id)
  if (receipt && item.version < receipt.version) item.version = receipt.version
  return true
}

async function move(event: Event) {
  const field = event.target as HTMLSelectElement
  const parentId = field.value
  field.value = column.value?.id ?? ''
  if (parentId === column.value?.id) return
  if (await change((id, expectedVersion) => [{ op: 'move', id, parentId, expectedVersion }])) {
    if (draft.value) draft.value.parentId = parentId
  }
}

async function relate(targetId: string, create?: Extract<EntryCommand, { op: 'create' }>) {
  const saved = await change((id, expectedVersion) => [
    ...(create ? [create] : []),
    { op: 'update', id, expectedVersion, relate: [targetId] },
  ])
  if (!saved) return
  if (create) emit('entriesChanged')
  closePicker()
}

function createRelated(area: 'notes' | 'planner', name: string) {
  void relate('$new', { op: 'create', area, title: name, ref: 'new', ...(area === 'planner' && { done: false }) })
}

function closePicker() {
  picking.value = false
  void nextTick(() => add.value?.$el.focus({ preventScroll: true }))
}

async function mark(row: BoardRelation) {
  if (await send({ op: 'mark', id: row.id, expectedVersion: row.version, done: !row.done })) emit('entriesChanged')
}

async function remove() {
  if (await change((id, expectedVersion) => [{ op: 'delete', id, expectedVersion }])) {
    confirming.value = false
    emit('deleted')
    emit('close')
  }
}
</script>

<template>
  <UModal
    open title="Карточка" :fullscreen="!wide" :close="false" :content="content"
    :ui="{
      content: ['overflow-hidden divide-none shadow-none ring-0', wide ? 'max-w-[470px] rounded-[14px]' : 'rounded-none'],
      header: 'sr-only', body: 'min-h-0 overflow-y-auto overscroll-contain p-0! flex-1',
      footer: 'block min-h-0 shrink-0 p-0!',
    }"
    @update:open="!$event && emit('close')"
  >
    <template #body>
      <div
        data-testid="board-card-dialog" data-entry-scroll class="board-dialog"
        @paste.capture="!draft?.conflict && markdown?.paste($event)"
        @dragover.capture="!draft?.conflict && markdown?.drag($event)"
        @dragleave.capture="markdown?.drag($event)" @drop.capture="!draft?.conflict && markdown?.drag($event)"
      >
        <div class="-me-3 flex items-start">
          <div class="min-w-0 flex-1 pt-2">
            <UTextarea
              v-if="values" :model-value="values.title" aria-label="Название карточки"
              :maxlength="300" :rows="1" autoresize variant="none" class="w-full" :readonly="!!draft?.conflict || pending"
              :ui="{ base: 'resize-none p-0 text-[19px]! leading-snug font-semibold tracking-tight text-highlighted focus-visible:ring-2 focus-visible:ring-primary' }"
              @update:model-value="edit({ title: String($event) })"
              @keydown.enter="!$event.isComposing && ($event.preventDefault(), markdown?.startEditing())"
            />
          </div>
          <template v-if="draft && !draft.conflict">
            <UButton
              icon="i-lucide-paperclip" color="neutral" variant="ghost" aria-label="Добавить картинку или файл"
              class="size-11 shrink-0 justify-center" @pointerdown.prevent @click="markdown?.pickFiles()"
            />
            <UDropdownMenu
              :items="[{ label: 'Удалить', color: 'error', disabled: pending || uploading, onSelect: () => { confirming = true } }]"
            >
              <UButton icon="i-lucide-ellipsis" variant="ghost" color="neutral" aria-label="Действия с карточкой" class="size-11 shrink-0 justify-center" />
            </UDropdownMenu>
          </template>
          <UButton ref="close" icon="i-lucide-x" variant="ghost" color="neutral" aria-label="Закрыть" class="size-11 shrink-0 justify-center" @click="emit('close')" />
        </div>
        <UAlert
          v-if="failed" color="error" :title="failed" variant="soft"
          :actions="[{ label: 'Повторить', onClick: load }]"
        />
        <template v-if="draft && values">
          <DocumentStatus
            :draft="draft" :dirty="dirty" :validation="validation" :online="store.online.value"
            :class="{ 'sr-only': !validation && !draft.error && !(dirty && !store.online.value) && !draft.localError }"
            @retry="store.flush(draft)"
          />
          <DocumentConflict
            v-if="draft.conflict" :local="{ title: values.title, text: values.body }"
            :remote="draft.conflict.remote && { title: draft.conflict.remote.title, text: draft.conflict.remote.body }"
            :busy="draft.busy" :error="draft.error" :hide-create="!canRecover" @resolve="resolve"
          >
            <label v-if="lostColumn && board?.columns.length" class="flex items-center gap-2">
              Колонка
              <select v-model="recoveryColumn" aria-label="Колонка для черновика" class="min-h-11 min-w-0 bg-transparent text-base">
                <option disabled value="">Выберите колонку</option>
                <option v-for="item in board.columns" :key="item.id" :value="item.id">{{ item.title }}</option>
              </select>
            </label>
            <p v-else-if="lostColumn">Чтобы сохранить черновик, верните удалённую доску или колонку через журнал.</p>
          </DocumentConflict>
          <div :inert="!!draft.conflict || pending">
            <label v-if="!draft.conflict" class="flex min-h-11 items-center gap-4 text-sm">
              <span class="text-muted">Колонка</span>
              <span class="relative flex min-h-11 min-w-0 items-center gap-1 rounded-sm focus-within:ring-2 focus-within:ring-primary">
                <span class="truncate font-medium">{{ column?.title }}</span>
                <UIcon name="i-lucide-chevron-down" class="size-3.5 shrink-0 text-muted" aria-hidden="true" />
                <select
                  aria-label="Колонка" :value="column?.id" class="absolute inset-0 w-full cursor-pointer text-base opacity-0"
                  :disabled="uploading" @change="move"
                >
                  <option v-for="item in board?.columns" :key="item.id" :value="item.id">{{ item.title }}</option>
                </select>
              </span>
            </label>
            <LazyNotebookEditor
              ref="markdown" label="Описание карточки" :desktop="wide" :text="values.body" :links="links"
              :chosen="values.links" :files="detail?.files" @uploading="uploading = $event" @edit="edit" @follow="follow"
            />
            <section aria-label="Связано" class="mt-5 text-[14px]">
              <h2 class="text-[13px] font-semibold text-muted">Связано</h2>
              <div v-for="row in related" :key="row.id" class="flex min-h-11 items-center gap-2.5 border-b border-default">
                <TaskCheck
                  v-if="row.done !== null" :model-value="row.done" :aria-label="'Отметить дело ' + row.title"
                  class="-mx-3 shrink-0" :locked="pending" @update:model-value="mark(row)"
                />
                <UIcon v-else name="i-lucide-file-text" class="size-4 shrink-0 text-muted" aria-hidden="true" />
                <button
                  type="button" class="min-h-11 min-w-0 flex-1 truncate text-start" :class="{ 'line-through text-muted': row.done }"
                  @click="openRelated(row.id, row.area)"
                >{{ row.title || 'Без названия' }}</button>
                <span v-if="row.area === 'planner' && !row.done" class="shrink-0 text-xs text-muted">{{ calendarPeriod(row, clock) }}</span>
                <UButton
                  icon="i-lucide-x" variant="ghost" color="neutral" class="size-11 shrink-0 justify-center"
                  :aria-label="'Отвязать ' + row.title" :disabled="uploading"
                  @click="change((id, expectedVersion) => [{ op: 'update', id, expectedVersion, unrelate: [row.id] }])"
                />
              </div>
              <BoardRelationPicker
                v-if="picking" :title="values.title" :related="related" :busy="pending || uploading"
                @link="relate" @create="createRelated" @cancel="closePicker"
              />
              <UButton
                v-else ref="add" variant="link" aria-label="Заметка или дело" class="min-h-11 px-0"
                @click="picking = true"
              >+ Заметка или дело</UButton>
            </section>
          </div>
        </template>
      </div>
    </template>
    <template #footer><div id="entry-toolbar" /></template>
  </UModal>
  <EntryLinkChoices v-model="choices" @select="bindTarget" />
  <UModal
    v-model:open="confirming" :title="`Удалить карточку «${values?.title}»?`" :close="false"
    :ui="{ content: 'max-w-sm', title: 'wrap-anywhere' }"
  >
    <template #footer>
      <div class="ms-auto flex gap-2">
        <UButton color="neutral" variant="ghost" @click="confirming = false">Отмена</UButton>
        <UButton color="error" :loading="pending" @click="remove">Удалить</UButton>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.board-dialog {
  padding: max(8px, env(safe-area-inset-top)) 22px max(18px, env(safe-area-inset-bottom));
}
@media (max-width: 820px) {
  .board-dialog { padding-inline: 18px; }
}
</style>
