<script setup lang="ts">
import type { NotePreview } from '#shared/notes'
import { noteDirty, noteValidation, type NoteDraft, type NoteFields, type NoteWrite } from '~/composables/useNoteDrafts'
import { RequestError } from '~/composables/useNoteApi'
import { notePreviewText } from '~/utils/noteMarkdown'

const props = defineProps<{
  sectionId: string | null
  sectionName?: string
  entry?: { key: string, id?: string }
  revision: number
  store: ReturnType<typeof useNoteDrafts>
  profile: boolean
  notifications: ReturnType<typeof useReminderNotifications>['settings']
}>()
const emit = defineEmits<{
  back: []
  journal: [opener: HTMLElement]
  opened: [entry: { key: string, id?: string }]
}>()
const screenName = computed(() => props.profile ? 'Профиль' : 'Память')
const session = useSession()
const mode = useColorMode()
const loggingOut = ref(false)
const exportUrl = useRuntimeConfig().public.apiBase.replace(/\/$/, '') + '/export/'
const preparing = ref(false)
const exportError = ref('')

async function downloadAll() {
  if (preparing.value) return
  preparing.value = true
  exportError.value = ''
  try {
    const archive = await api<{ id: string, name: string }>('/export', { method: 'POST', body: {} })
    const link = document.createElement('a')
    link.href = exportUrl + encodeURIComponent(archive.id)
    link.download = archive.name
    link.click()
  }
  catch (error) {
    exportError.value = error instanceof RequestError ? error.message : 'Не удалось скачать архив. Проверьте подключение.'
  }
  finally { preparing.value = false }
}

async function logout() {
  if (loggingOut.value) return
  loggingOut.value = true
  try {
    await api('/auth/logout', { method: 'POST' })
    forgetPending()
    session.value = null
  }
  catch {
    if (session.value) toast.add({ title: 'Не удалось выйти. Проверьте подключение.', color: 'error' })
  }
  finally { loggingOut.value = false }
}

const searchThreshold = 10
const hintId = useId()
const api = useNoteApi()
const toast = useToast()
const query = ref('')
const items = shallowRef<NotePreview[]>([])
const total = ref(0)
const areaTotal = ref(0)
const failed = ref(false)
const loading = ref(false)
const opening = ref(false)
const heading = useTemplateRef('heading')
const noteList = useTemplateRef('noteList')
const addButton = useTemplateRef('addButton')
const backButton = useTemplateRef('backButton')
const conflictPanel = useTemplateRef('conflictPanel')
const titleControl = useTemplateRef('titleControl')
const editTitle = useTemplateRef('editTitle')
const editBody = useTemplateRef('editBody')
const draft = shallowRef<NoteDraft>()
const editing = ref(false)
const removal = shallowRef<{ groupId: string, clientId: string }>()
const undoButton = useTemplateRef('undoButton')
const acting = ref(false)
let loadRequest: AbortController | undefined
let openRequest = 0
let listScroll = 0
let searchTimer: ReturnType<typeof setTimeout> | undefined
let editUndoId: string | undefined
let removeId: { key: string, value: string } | undefined

const rows = computed(() => {
  const local = props.store.drafts.value.filter(entry => entry.sectionId === props.sectionId)
  const merged = items.value.map((item) => {
    const pending = local.find(entry => entry.id === item.id)
    return { key: item.id, item, draft: pending }
  })
  const filter = query.value.trim().toLocaleLowerCase('ru')
  return [
    ...local.filter(entry => !items.value.some(item => item.id === entry.id))
      .filter(entry => !filter || (entry.values.title + '\n' + entry.values.text).toLocaleLowerCase('ru').includes(filter))
      .map(entry => ({ key: entry.id ?? entry.key, draft: entry, item: undefined })),
    ...merged,
  ].map((entry) => {
    const title = entry.draft?.values.title.trim() || entry.item?.title || 'Без названия'
    const preview = notePreviewText(entry.draft?.values.text.slice(0, 160) ?? entry.item?.preview ?? '', title)
    return { ...entry, title, preview, enabled: entry.draft?.values.enabled ?? entry.item?.enabled }
  })
})
const dirty = computed(() => !!draft.value && noteDirty(draft.value))
const validation = computed(() => draft.value && dirty.value ? noteValidation(draft.value.values) : '')
const canManage = computed(() => !!draft.value && !acting.value && !draft.value.busy && !noteDirty(draft.value))
const menu = computed(() => [
  ...(draft.value?.groupId ? [{ label: 'Вернуть изменения', disabled: !canManage.value, onSelect: undoEdit }] : []),
  { label: 'Удалить из памяти', color: 'error' as const, disabled: !canManage.value || !draft.value?.id, onSelect: remove },
])

async function load(more = false) {
  loadRequest?.abort()
  const request = new AbortController()
  loadRequest = request
  const search = query.value.trim()
  const params = new URLSearchParams()
  if (props.sectionId !== null) params.set('sectionId', props.sectionId)
  const areaParams = params.toString()
  if (search) params.set('q', search)
  if (more) params.set('offset', String(items.value.length))
  loading.value = true
  failed.value = false
  try {
    const read = (suffix: string) => api<{ items: NotePreview[], total: number }>('/notes?' + suffix, { signal: request.signal })
    const [result, unfiltered] = await Promise.all([
      read(params.toString()),
      search && !more ? read(areaParams) : undefined,
    ])
    if (request.signal.aborted) return
    items.value = more ? [...items.value, ...result.items] : result.items
    total.value = result.total
    if (!search) areaTotal.value = result.total
    else if (unfiltered) {
      areaTotal.value = unfiltered.total
      if (areaTotal.value <= searchThreshold) query.value = ''
    }
  }
  catch {
    if (!request.signal.aborted) failed.value = true
  }
  finally {
    if (loadRequest === request) {
      loadRequest = undefined
      loading.value = false
    }
  }
}

watch(query, () => {
  clearTimeout(searchTimer)
  loadRequest?.abort()
  searchTimer = setTimeout(() => { void load() }, 230)
})
const refreshPending = ref(false)
watch(() => props.revision, () => {
  refreshPending.value = true
})
watch([refreshPending, () => draft.value?.busy, () => draft.value?.pending, acting], () => {
  if (!refreshPending.value || acting.value || draft.value?.busy || draft.value?.pending) return
  refreshPending.value = false
  if (draft.value) void props.store.refresh(draft.value).catch(() => undefined)
})
watch([() => props.revision, () => props.store.revision.value], () => {
  clearTimeout(searchTimer)
  if (!draft.value) void load()
})
onMounted(() => { void load() })
onBeforeUnmount(() => {
  loadRequest?.abort()
  clearTimeout(searchTimer)
  openRequest++
  if (draft.value) props.store.release(draft.value)
})

function focusHeading() { heading.value?.focus({ preventScroll: true }) }
defineExpose({ focusHeading })

watch(() => props.entry?.key, (key) => {
  if (!key) {
    openRequest++
    opening.value = false
    void closeNote()
  }
  else if (!draft.value) {
    const local = props.store.drafts.value.find(item => item.sectionId === props.sectionId
      && (item.key === key || (props.entry?.id && props.entry.id === item.id)))
    void openNote(props.entry?.id, local, true)
  }
}, { immediate: true })

// При создании ID появляется после первого автосохранения. Обновляем текущий
// адрес, чтобы «Вперёд» открыло сохранённую запись вместо пустой формы.
watch(() => draft.value?.id, (id) => {
  if (id && props.entry && !props.entry.id) emit('opened', { key: props.entry.key, id })
})

watch(() => draft.value?.conflict, async (conflict) => {
  if (!conflict || (!editTitle.value?.contains(document.activeElement) && !editBody.value?.containsFocus())) return
  editing.value = false
  void editBody.value?.finish()
  await nextTick()
  conflictPanel.value?.$el.focus({ preventScroll: true })
})

async function openNote(id?: string, local?: NoteDraft, restoring = false) {
  if (opening.value) return
  const token = ++openRequest
  opening.value = true
  try {
    const note = id && !local ? await props.store.get(id) : undefined
    if (token !== openRequest) return
    if (id && !local && (!note || note.sectionId !== props.sectionId)) {
      toast.add({ title: 'Запись удалена из памяти', color: 'error' })
      if (restoring) emit('back')
      void load()
      return
    }
    editUndoId = undefined
    listScroll = noteList.value?.scrollTop ?? 0
    draft.value = local ?? props.store.begin(props.sectionId, note ?? undefined)
    if (!restoring) emit('opened', { key: draft.value.key, id: draft.value.id })
    if (!id && !local) void editName()
    else {
      await nextTick()
      backButton.value?.$el.focus({ preventScroll: true })
      if (local) {
        void props.store.refresh(local).then(() => props.store.flush(local)).catch(() => undefined)
      }
    }
  }
  catch {
    if (token !== openRequest) return
    toast.add({ title: 'Не удалось открыть запись в памяти', color: 'error' })
    if (restoring) emit('back')
  }
  finally { if (token === openRequest) opening.value = false }
}

async function closeNote() {
  if (!draft.value) return
  const current = draft.value
  props.store.release(current)
  draft.value = undefined
  editing.value = false
  void load()
  await nextTick()
  if (noteList.value) noteList.value.scrollTop = listScroll
  const row = noteList.value?.querySelector<HTMLElement>(
    `[data-note-key="${CSS.escape(current.key)}"], [data-note-key="${CSS.escape(current.id ?? '')}"]`,
  )
  const target = row ?? addButton.value?.$el ?? heading.value
  target?.focus({ preventScroll: true })
  row?.scrollIntoView({ block: 'nearest' })
}

function edit(patch: Partial<NoteFields>) {
  if (draft.value && !acting.value) props.store.update(draft.value, patch)
}

async function editName() {
  if (acting.value) return
  editing.value = true
  await nextTick()
  editTitle.value?.querySelector('input')?.focus()
}

async function finishEditing(restore = false) {
  editing.value = false
  if (restore) {
    await nextTick()
    titleControl.value?.focus()
  }
}

async function resolveConflict(keepLocal: boolean) {
  const current = draft.value
  if (!current) return
  await props.store.resolve(current, keepLocal)
  if (current !== draft.value || current.conflict) return
  if (!keepLocal && !current.id) emit('back')
  else backButton.value?.$el.focus({ preventScroll: true })
}

async function remove() {
  const current = draft.value
  if (!current?.id || !canManage.value) return
  const key = current.id + ':' + current.version
  if (removeId?.key !== key) removeId = { key, value: newUuid() }
  acting.value = true
  try {
    const result = await api<NoteWrite>('/notes', {
      method: 'POST', body: { clientId: removeId.value, note: { id: current.id, expectedVersion: current.version, remove: true } },
    })
    removal.value = { groupId: result.groupId, clientId: newUuid() }
    props.store.discard(current)
    if (current !== draft.value) return
    draft.value = undefined
    editing.value = false
    emit('back')
    items.value = items.value.filter(item => item.id !== result.id)
    void load()
    await nextTick()
    undoButton.value?.$el.focus()
  }
  catch (error) {
    toast.add({ title: error instanceof RequestError ? error.message : 'Не удалось удалить запись из памяти', color: 'error' })
    void props.store.refresh(current).catch(() => undefined)
  }
  finally { acting.value = false }
}

async function undoRemoval() {
  if (!removal.value || acting.value) return
  acting.value = true
  try {
    await api('/undo', { method: 'POST', body: removal.value })
    removal.value = undefined
    await load()
    focusHeading()
  }
  catch { toast.add({ title: 'Не удалось отменить удаление', color: 'error' }) }
  finally { acting.value = false }
}

async function undoEdit() {
  const current = draft.value
  if (!current?.groupId || !current.id || !canManage.value) return
  acting.value = true
  editUndoId ??= newUuid()
  try {
    await api('/undo', { method: 'POST', body: { clientId: editUndoId, groupId: current.groupId } })
    const latest = await props.store.get(current.id)
    if (latest) props.store.adopt(current, latest)
    else {
      props.store.discard(current)
      if (current !== draft.value) return
      draft.value = undefined
      editing.value = false
      emit('back')
      await nextTick()
      focusHeading()
    }
    editUndoId = undefined
    void load()
  }
  catch (error) {
    toast.add({ title: error instanceof RequestError ? error.message : 'Не удалось вернуть изменения', color: 'error' })
  }
  finally { acting.value = false }
}
</script>

<template>
  <div class="notes-pane flex h-full min-w-0 flex-col bg-default" data-testid="notes-pane">
    <template v-if="!draft">
      <div ref="noteList" class="memory-list min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div class="mx-auto max-w-[780px]">
          <UButton
            v-if="!profile" type="button" class="-ms-2 min-w-0 gap-1 px-2" icon="i-lucide-chevron-left" variant="link"
            @click="emit('back')"
          ><span class="truncate">{{ sectionName }}</span></UButton>
          <div class="flex flex-wrap items-center justify-between gap-3">
            <h1 ref="heading" tabindex="-1" class="memory-heading">{{ screenName }}</h1>
          </div>
          <div class="flex items-center justify-between gap-3" :class="profile ? 'mt-7' : 'mt-1'">
            <h2 v-if="profile" class="font-semibold text-highlighted">Память обо мне</h2>
            <UButton
              ref="addButton" type="button" variant="link" class="-me-2 ms-auto shrink-0 px-2"
              aria-label="Добавить запись в память" label="Добавить" @click="openNote()"
            />
          </div>
          <div v-if="areaTotal > searchThreshold" class="mb-2">
            <UInput
              v-model="query" type="search" icon="i-lucide-search"
              placeholder="Поиск в памяти" aria-label="Поиск в памяти" class="w-full sm:w-64" :maxlength="200"
            />
          </div>
          <div v-if="removal" class="mt-1 flex items-center gap-3 text-sm text-muted">
            <span role="status">Запись удалена из памяти</span>
            <UButton ref="undoButton" type="button" variant="link" :aria-disabled="acting || undefined" @click="undoRemoval">Отменить</UButton>
          </div>
          <p v-if="!rows.length && loading" role="status" class="py-3 text-sm text-muted">Загрузка…</p>
          <div v-if="failed" class="flex items-center gap-3">
            <p role="status" class="text-sm text-muted">Не удалось загрузить память</p>
            <UButton type="button" variant="link" @click="load()">Повторить</UButton>
          </div>
          <p v-else-if="!rows.length && !loading" class="py-3 text-sm text-muted">
            {{ query.trim() ? 'Ничего не найдено.' : 'Например, «Что подготовить к встрече».' }}
          </p>
          <ul v-if="rows.length" class="mt-2">
            <li v-for="row in rows" :key="row.key" data-testid="note-row">
              <button
                type="button" class="block min-h-11 w-full min-w-0 rounded-sm py-2 text-start hover:bg-elevated"
                :aria-label="row.title" :aria-description="row.enabled ? undefined : 'Правило выключено'"
                :data-note-key="row.key" @click="openNote(row.item?.id, row.draft)"
              >
                <span class="block text-[15px] wrap-anywhere" :class="row.enabled ? 'text-default' : 'text-muted'">{{ row.title }}</span>
                <span v-if="row.preview" class="mt-0.5 line-clamp-1 text-[13px] leading-relaxed wrap-anywhere text-muted">{{ row.preview }}</span>
                <span v-if="row.draft" class="text-[13px] text-muted">Черновик</span>
              </button>
            </li>
          </ul>
          <UButton v-if="items.length < total" type="button" variant="link" :loading="loading" @click="load(true)">Показать ещё</UButton>
          <section v-if="profile" class="mt-7">
            <h2 class="mb-3 font-semibold text-highlighted">Приложение</h2>
            <USwitch
              label="Уведомления на компьютере" size="lg" :description="notifications.description"
              :model-value="notifications.enabled" :disabled="!notifications.available || notifications.requesting"
              :ui="{
                root: 'min-h-11 items-center justify-between gap-3 py-1',
                container: 'order-2 h-11',
                wrapper: 'order-1 ms-0',
                label: 'text-[15px] font-normal text-default',
                description: 'text-[13px] leading-5 text-muted',
                base: 'relative isolate size-11 border-4 bg-transparent! outline-primary before:absolute before:-inset-x-0.5 before:inset-y-1.5 before:-z-10 before:rounded-full before:bg-[var(--ui-text-dimmed)] data-[state=checked]:before:bg-primary',
              }"
              @update:model-value="notifications.toggle($event === true)"
            />
            <UButton
              variant="ghost" color="neutral" aria-label="Журнал" class="setting"
              @click="emit('journal', $event.currentTarget as HTMLElement)"
            >Журнал изменений</UButton>
            <UButton
              variant="ghost" color="neutral" class="setting justify-between"
              :aria-pressed="mode.value === 'dark'" @click="mode.preference = mode.value === 'dark' ? 'light' : 'dark'"
            >
              Тёмная тема
              <UIcon :name="mode.value === 'dark' ? 'i-lucide-square-check' : 'i-lucide-square'" class="size-5 text-muted" />
            </UButton>
            <div class="setting items-center justify-between gap-3">
              <span>Мои данные</span>
              <UButton
                type="button" variant="link" class="-me-2 shrink-0 px-2"
                :loading="preparing" :disabled="preparing" @click="downloadAll"
              >Скачать всё</UButton>
            </div>
            <p v-if="exportError" role="alert" class="text-sm text-error">{{ exportError }}</p>
            <UButton v-if="!session?.localAccess" variant="ghost" color="neutral" class="setting" :loading="loggingOut" @click="logout">
              Выйти
            </UButton>
          </section>
        </div>
      </div>
    </template>
    <template v-else>
      <header class="shrink-0 border-b border-default px-4 lg:px-6 xl:px-8">
        <div class="mx-auto flex min-h-13 max-w-[780px] items-center gap-x-1 sm:gap-x-2 lg:min-h-16">
          <UButton
            ref="backButton" type="button" icon="i-lucide-chevron-left" variant="link" class="-ms-2 shrink-0 gap-1 px-2"
            :disabled="acting" @click="emit('back')"
          >{{ screenName }}</UButton>
          <DocumentStatus
            :draft="draft" :dirty="dirty" :validation="validation" :online="store.online.value" class="ms-auto flex-1"
            status-test-id="note-save-status" conflict-label="Запись в памяти изменилась" @retry="store.flush(draft)"
          />
          <UDropdownMenu v-if="draft.id" :items="menu" :content="{ align: 'end' }">
            <UButton type="button" icon="i-lucide-ellipsis" aria-label="Действия с записью в памяти" variant="ghost" color="neutral" class="-me-2 size-11 shrink-0 justify-center" />
          </UDropdownMenu>
        </div>
      </header>
      <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 lg:px-6 xl:px-8">
        <div class="mx-auto max-w-[780px]">
          <DocumentConflict
            v-if="draft.conflict" ref="conflictPanel" tabindex="-1" data-testid="note-conflict"
            :local="draft.values" :remote="draft.conflict.remote" :busy="draft.busy" :error="draft.error"
            changed-message="Есть новая версия записи в памяти. Выберите, какую сохранить."
            deleted-message="Запись удалена из памяти. Черновик можно сохранить отдельно."
            @resolve="resolveConflict"
          />
          <div class="flex min-w-0 flex-col pt-2 lg:pt-4" :inert="!!draft.conflict || acting">
            <div v-if="editing" ref="editTitle">
              <UInput
                :model-value="draft.values.title" aria-label="Название записи в памяти" variant="outline" class="w-full"
                @update:model-value="edit({ title: String($event) })" @blur="finishEditing()"
                @keydown.enter.prevent="finishEditing(true)" @keydown.esc.stop.prevent="finishEditing(true)"
              />
            </div>
            <h1 v-else>
              <button ref="titleControl" type="button" class="min-h-11 max-w-full rounded-sm text-start text-xl font-semibold tracking-tight wrap-anywhere text-highlighted lg:text-2xl" title="Изменить название" @click="editName()">
                {{ draft.values.title || 'Без названия' }}
              </button>
            </h1>
            <DocumentText ref="editBody" :text="draft.values.text" label="Текст записи в памяти" @edit="edit({ text: $event })" />
          </div>
        </div>
      </div>
      <footer class="shrink-0 border-t border-default px-4 py-3 lg:px-6 xl:px-8" :inert="!!draft.conflict || acting">
        <USwitch
          :model-value="draft.values.enabled" label="Всегда учитывать" size="lg" :aria-describedby="hintId"
          :ui="{
            root: 'mx-auto min-h-11 max-w-[780px] items-center justify-between gap-3',
            container: 'order-2 h-11',
            wrapper: 'order-1 ms-0',
            label: 'font-medium text-highlighted',
            description: 'text-[13px] leading-5 text-muted',
            base: 'relative isolate size-11 border-4 bg-transparent! outline-primary before:absolute before:-inset-x-0.5 before:inset-y-1.5 before:-z-10 before:rounded-full before:bg-[var(--ui-text-dimmed)] data-[state=checked]:before:bg-primary',
          }"
          @update:model-value="edit({ enabled: $event === true })"
        >
          <template #description><span :id="hintId">Выключенное правило остаётся в памяти</span></template>
        </USwitch>
      </footer>
    </template>
  </div>
</template>

<style scoped>
.memory-list { padding: 8px 18px max(24px, env(safe-area-inset-bottom)); }
.setting { display: flex; padding-inline: 0; width: 100%; font-size: 15px; font-weight: 400; }

.memory-heading {
  max-width: 100%;
  color: var(--ui-text-highlighted);
  font-size: 23px;
  font-weight: 600;
  line-height: 1.3;
  letter-spacing: -0.02em;
}
.memory-heading:focus-visible, .notes-pane li > button:focus-visible {
  outline: 2px solid var(--ui-primary);
  outline-offset: 3px;
  border-radius: 3px;
}
@media (min-width: 821px) {
  .memory-list { padding: 14px 32px 32px; }
  .memory-heading { font-size: 27px; }
}
.notes-pane footer {
  padding-bottom: max(0.75rem, env(safe-area-inset-bottom));
}
</style>
