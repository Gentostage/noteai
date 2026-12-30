<script setup lang="ts">
import { fromDate, toCalendarDate, today } from '@internationalized/date'
import type { DropdownMenuItem } from '@nuxt/ui'
import type { NotebookPage, NotebookPageItem } from '#shared/planner'
import type { useWorkspacePanel } from '~/composables/useWorkspacePanel'
import { calendarLocale, calendarTime } from '~/utils/plannerCalendar'

const props = defineProps<{
  visible: boolean
  revision: number
  timeZone: string
  desktop: boolean
  beforeChange: ReturnType<typeof useWorkspacePanel>['beforeChange']
}>()
const emit = defineEmits<{
  open: [id: string]
  changed: []
  create: []
}>()
const api = useNoteApi()
const { vChatRow } = useChatHighlights()
const root = useTemplateRef<HTMLElement>('root')
const listId = useId()
const page = shallowRef<NotebookPage>()
const loading = ref(false)
const failed = ref(false)
const pageSize = 30
const limit = ref(pageSize)
let request: AbortController | undefined
let loadedRevision: number | undefined
let loadedLimit = 0

const groups = computed(() => [
  { heading: 'Закреплённые', recent: false, items: page.value?.pinned ?? [] },
  { heading: 'Недавние', recent: true, items: page.value?.recent ?? [] },
])

async function load() {
  if (!props.visible) return
  request?.abort()
  const controller = new AbortController()
  request = controller
  const revision = props.revision
  const count = limit.value
  loading.value = true
  failed.value = false
  try {
    const data = await api<NotebookPage>('/planner/notes?limit=' + count, { signal: controller.signal })
    if (controller.signal.aborted) return
    const active = document.activeElement?.closest<HTMLElement>('[data-note-row]')
      ?? root.value?.querySelector('.note-menu[aria-expanded="true"]')?.closest<HTMLElement>('[data-note-row]')
    loadedRevision = revision
    loadedLimit = count
    page.value = data
    await nextTick()
    // При закреплении строка переезжает в другой список.
    if (active?.dataset.noteRow && !active.isConnected && props.visible && document.activeElement === document.body) {
      const target = root.value?.querySelector<HTMLElement>(`[data-open-entry="${CSS.escape(active.dataset.noteRow)}"]`) ?? root.value
      target?.focus({ preventScroll: true })
    }
  }
  catch { if (!controller.signal.aborted) failed.value = true }
  finally { if (!controller.signal.aborted) loading.value = false }
}

watch([() => props.visible, () => props.revision, limit], ([visible, revision, count]) => {
  if (visible && (revision !== loadedRevision || count !== loadedLimit)) void load()
}, { immediate: true })
onScopeDispose(() => request?.abort())

const day = shallowRef(today(props.timeZone))
const scheduleDay = useTimeBoundary(refreshDay)
function refreshDay() {
  if (!props.visible) return scheduleDay()
  day.value = today(props.timeZone)
  const midnight = day.value.add({ days: 1 }).toDate(props.timeZone).getTime()
  scheduleDay(performance.now() + midnight - Date.now())
}
watch([() => props.visible, () => props.timeZone], refreshDay, { immediate: true })
const yesterday = computed(() => day.value.subtract({ days: 1 }))
const time = computed(() => calendarTime(props.timeZone))
const date = computed(() => new Intl.DateTimeFormat(calendarLocale, { timeZone: props.timeZone, day: 'numeric', month: 'short' }))
const dateWithYear = computed(() => new Intl.DateTimeFormat(calendarLocale, {
  timeZone: props.timeZone, day: 'numeric', month: 'short', year: 'numeric',
}))
function editedAt(instant: string) {
  const value = new Date(instant)
  const editedDay = toCalendarDate(fromDate(value, props.timeZone))
  if (editedDay.compare(day.value) === 0) return time.value.format(value)
  if (editedDay.compare(yesterday.value) === 0) return 'вчера'
  const formatter = editedDay.year === day.value.year ? date.value : dateWithYear.value
  return formatter.format(value).replaceAll('.', '').replace(/ г$/, '')
}

const { send, pending } = useEntryAction(() => emit('changed'))
const preparing = ref(false)

async function togglePin(item: NotebookPageItem) {
  if (preparing.value || pending.value) return
  preparing.value = true
  try {
    const version = await props.beforeChange(item.id, item.version)
    if (version !== false) await send({ op: 'pin', id: item.id, expectedVersion: version, pinned: !item.pinned })
  }
  finally { preparing.value = false }
}

function actions(item: NotebookPageItem): DropdownMenuItem[] {
  return [{
    label: item.pinned ? 'Открепить' : 'Закрепить',
    disabled: preparing.value || pending.value,
    onSelect: () => { void togglePin(item) },
  }]
}
</script>

<template>
  <main
    ref="root" class="notebook-page" :class="{ 'notebook-page-mobile': !desktop }"
    aria-label="Список заметок" tabindex="-1"
  >
    <UAlert
      v-if="failed" title="Не удалось загрузить заметки" color="error" variant="soft" class="mb-4"
      :actions="[{ label: 'Повторить', onClick: load }]"
    />
    <p v-else-if="!page && loading" class="text-sm text-muted" role="status">Загрузка…</p>
    <div v-if="page && !groups.some(group => group.items.length)" class="grid justify-items-start gap-2 pt-3">
      <p class="text-sm text-muted">Пока нет заметок.</p>
      <UButton label="Создать заметку" variant="soft" @click="emit('create')" />
    </div>
    <template v-for="group in groups" :key="group.heading">
      <section v-if="group.items.length" class="note-group" :aria-label="group.heading">
        <h2>{{ group.heading }}</h2>
        <ul>
          <li v-for="item in group.items" :key="item.id" v-chat-row="item" class="note-row" :data-note-row="item.id">
            <button
              type="button" class="note-open" :data-open-entry="item.id"
              :aria-label="item.title || 'Без названия'"
              :aria-describedby="[
                item.folderName && `${listId}-folder-${item.id}`,
                group.recent && `${listId}-date-${item.id}`,
              ].filter(Boolean).join(' ') || undefined"
              @click="emit('open', item.id)"
            >
              <span class="note-title" :title="item.title">{{ item.title || 'Без названия' }}</span>
              <span v-if="item.folderName" :id="`${listId}-folder-${item.id}`" class="note-folder" :title="item.folderName">{{ item.folderName }}</span>
              <time v-if="group.recent" :id="`${listId}-date-${item.id}`" class="note-time" :datetime="item.editedAt">{{ editedAt(item.editedAt) }}</time>
            </button>
            <UDropdownMenu :items="actions(item)" :content="{ align: 'end' }" :modal="false">
              <UButton
                type="button" class="note-menu"
                :aria-label="'Меню: ' + (item.title || 'Без названия')" title="Меню"
                icon="i-lucide-ellipsis" variant="ghost" color="neutral"
              />
            </UDropdownMenu>
          </li>
        </ul>
      </section>
    </template>
    <UButton v-if="page?.more" variant="ghost" :loading="loading" :disabled="failed" @click="limit += pageSize">Ещё</UButton>
  </main>
</template>

<style scoped>
.notebook-page {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 5px 20px 24px 32px;
  outline: none;
}

.note-group {
  margin-block: 12px 16px;
}

.note-group h2 {
  padding-block-end: 4px;
  color: var(--ui-text-highlighted);
  font-size: 14px;
  font-weight: 650;
}

.note-row {
  display: flex;
  align-items: center;
  min-width: 0;
  border-radius: 8px;
}

.note-row:hover,
.note-row:focus-within {
  background: var(--ui-bg-elevated);
}

.note-open {
  display: grid;
  flex: 1;
  grid-template-columns: minmax(0, 1fr) fit-content(26%) 6.25rem;
  align-items: baseline;
  gap: 0 10px;
  min-width: 0;
  min-height: 0;
  padding-block: 9px;
  border-radius: 8px;
  text-align: start;
  font-size: 14px;
  line-height: 1.4;
}

.note-open:focus-visible {
  outline: 2px solid var(--ui-primary);
  outline-offset: -2px;
}

.note-title,
.note-folder {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.note-folder,
.note-time {
  color: var(--ui-text-muted);
  font-size: 12.5px;
}

.note-time {
  grid-column: 3;
  text-align: end;
}

.note-menu {
  display: grid;
  flex: none;
  place-items: center;
  min-height: 0;
  min-width: 0;
  width: 32px;
  height: 32px;
  opacity: 0;
}

.note-row:is(:hover, :focus-within) .note-menu,
.note-menu[aria-expanded='true'] {
  opacity: 1;
}

.notebook-page-mobile {
  padding-inline: 16px;
}

.notebook-page-mobile .note-open {
  grid-template-columns: minmax(0, 1fr) auto;
  min-height: 44px;
  align-content: center;
}

.notebook-page-mobile .note-folder {
  grid-column: 1;
  grid-row: 2;
}

.notebook-page-mobile .note-time {
  grid-column: 2;
  grid-row: 1;
}

.notebook-page-mobile .note-menu {
  width: 44px;
  height: 44px;
  opacity: 1;
}

@media (pointer: coarse) {
  .note-menu {
    width: 44px;
    height: 44px;
    opacity: 1;
  }
}
</style>
