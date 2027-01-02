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
const tag = defineModel<string>('tag')
const api = useNoteApi()
const { vChatRow } = useChatHighlights()
const root = useTemplateRef<HTMLElement>('root')
const listId = useId()
const loaded = shallowRef<{ data: NotebookPage, tag?: string, revision: number, limit: number }>()
const page = computed(() => loaded.value?.tag === tag.value ? loaded.value?.data : undefined)
const tags = computed(() => loaded.value?.data.tags ?? [])
const tagsById = computed(() => new Map(tags.value.map(item => [item.id, item])))
const loading = ref(false)
const failed = ref(false)
const pageSize = 30
const limit = ref(pageSize)
let request: AbortController | undefined

const groups = computed(() => [
  { heading: 'Закреплённые', recent: false, items: page.value?.pinned ?? [] },
  { heading: tag.value ? 'Остальные' : 'Недавние', recent: true, items: page.value?.recent ?? [] },
])

function itemTags(item: NotebookPageItem) {
  return item.tags?.flatMap(id => tagsById.value.get(id) ?? []) ?? []
}

async function filterFromRow(id: string) {
  tag.value = id
  await nextTick()
  root.value?.querySelector<HTMLElement>(`[data-note-tag="${CSS.escape(id)}"]`)?.focus({ preventScroll: true })
}

async function load() {
  if (!props.visible) return
  request?.abort()
  const controller = new AbortController()
  request = controller
  const revision = props.revision
  const count = limit.value
  const selected = tag.value
  const params = new URLSearchParams({ limit: String(count) })
  if (selected) params.set('tag', selected)
  loading.value = true
  failed.value = false
  try {
    const data = await api<NotebookPage>('/planner/notes?' + params, { signal: controller.signal })
    if (controller.signal.aborted || selected !== tag.value) return
    const active = document.activeElement?.closest<HTMLElement>('[data-note-row]')
      ?? root.value?.querySelector('.note-menu[aria-expanded="true"]')?.closest<HTMLElement>('[data-note-row]')
    const activeTag = document.activeElement?.closest<HTMLElement>('[data-note-tag]')
    loaded.value = { data, tag: selected, revision, limit: count }
    if (selected && !tagsById.value.has(selected)) tag.value = undefined
    await nextTick()
    // При закреплении строка переезжает в другой список.
    if (!props.visible || document.activeElement !== document.body) return
    if (active?.dataset.noteRow && !active.isConnected) {
      const target = root.value?.querySelector<HTMLElement>(`[data-open-entry="${CSS.escape(active.dataset.noteRow)}"]`) ?? root.value
      target?.focus({ preventScroll: true })
    }
    else if (activeTag && !activeTag.isConnected) {
      const target = root.value?.querySelector<HTMLElement>('[data-note-tag]') ?? root.value
      target?.focus({ preventScroll: true })
    }
  }
  catch { if (!controller.signal.aborted) failed.value = true }
  finally { if (!controller.signal.aborted) loading.value = false }
}

watch(tag, () => { limit.value = pageSize }, { flush: 'sync' })
watch([() => props.visible, () => props.revision, limit, tag], ([visible, revision, count, selected]) => {
  if (!visible) {
    request?.abort()
    loading.value = false
    return
  }
  if (revision !== loaded.value?.revision || count !== loaded.value?.limit || selected !== loaded.value?.tag) void load()
  else {
    request?.abort()
    loading.value = false
    failed.value = false
  }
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
    <div v-if="tags.length" role="group" aria-label="Отбор по тегам" class="note-filters">
      <button
        v-for="item in tags" :key="item.id" type="button" class="note-filter" :data-note-tag="item.id"
        :aria-pressed="tag === item.id" :aria-label="tag === item.id ? `Снять отбор по тегу «${item.name}»` : item.name"
        @click="tag = tag === item.id ? undefined : item.id"
      >
        <NotebookTagLabel :tag="item" />
        <UIcon v-if="tag === item.id" name="i-lucide-x" class="size-3.5 shrink-0" aria-hidden="true" />
      </button>
    </div>
    <UAlert
      v-if="failed" title="Не удалось загрузить заметки" color="error" variant="soft" class="mb-4"
      :actions="[{ label: 'Повторить', onClick: load }]"
    />
    <p v-else-if="!page && loading" class="text-sm text-muted" role="status">Загрузка…</p>
    <div v-if="page && !groups.some(group => group.items.length)" class="grid justify-items-start gap-2 pt-3">
      <p class="text-sm text-muted">{{ tag ? 'Нет заметок с этим тегом.' : 'Пока нет заметок.' }}</p>
      <UButton v-if="!tag" label="Создать заметку" variant="soft" @click="emit('create')" />
    </div>
    <template v-for="group in groups" :key="group.heading">
      <section v-if="group.items.length" class="note-group" :aria-label="group.heading">
        <h2 v-if="!tag || !group.recent || page?.pinned.length">{{ group.heading }}</h2>
        <ul>
          <li v-for="item in group.items" :key="item.id" v-chat-row="item" class="note-row" :data-note-row="item.id">
            <button
              type="button" class="note-open" :data-open-entry="item.id"
              :aria-label="item.title || 'Без названия'"
              :aria-describedby="[
                item.folderName && `${listId}-folder-${item.id}`,
                !desktop && item.tags?.length && `${listId}-tags-${item.id}`,
                group.recent && `${listId}-date-${item.id}`,
              ].filter(Boolean).join(' ') || undefined"
              @click="emit('open', item.id)"
            >
              <span class="note-labels">
                <span class="note-title" :title="item.title">{{ item.title || 'Без названия' }}</span>
                <span v-if="item.folderName" :id="`${listId}-folder-${item.id}`" class="note-folder" :title="item.folderName">{{ item.folderName }}</span>
              </span>
              <time v-if="group.recent" :id="`${listId}-date-${item.id}`" class="note-time" :datetime="item.editedAt">{{ editedAt(item.editedAt) }}</time>
            </button>
            <div v-if="item.tags?.length" :id="`${listId}-tags-${item.id}`" class="note-row-tags">
              <template v-for="label in itemTags(item)" :key="label.id">
                <button
                  v-if="desktop" type="button" class="note-row-tag"
                  :aria-label="`Отобрать по тегу «${label.name}»`" @click="filterFromRow(label.id)"
                >
                  <NotebookTagLabel :tag="label" />
                </button>
                <NotebookTagLabel v-else :tag="label" dot-only />
              </template>
            </div>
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

.note-filters {
  display: flex;
  gap: 6px;
  overflow: auto;
  padding: 2px;
}

.note-filter {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 6px;
  min-height: 34px;
  padding-inline: 11px;
  border-radius: 9px;
  background: var(--ui-bg-elevated);
  color: var(--ui-text);
}

.note-filter[aria-pressed='true'] {
  background: color-mix(in srgb, var(--ui-primary) 12%, var(--ui-bg));
  color: var(--ui-primary);
}

.note-group h2 {
  padding-block-end: 4px;
  color: var(--ui-text-highlighted);
  font-size: 14px;
  font-weight: 650;
}

.note-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) fit-content(32%) 6.25rem auto;
  align-items: center;
  gap: 0 8px;
  min-width: 0;
  border-radius: 8px;
}

.note-row:hover,
.note-row:focus-within {
  background: var(--ui-bg-elevated);
}

.note-open {
  display: grid;
  grid-area: 1 / 1 / 2 / 4;
  grid-template-columns: subgrid;
  align-items: center;
  min-width: 0;
  min-height: 0;
  padding-block: 9px;
  border-radius: 8px;
  text-align: start;
  font-size: 14px;
  line-height: 1.4;
}

.note-open:focus-visible,
.note-filter:focus-visible,
.note-row-tag:focus-visible {
  outline: 2px solid var(--ui-primary);
  outline-offset: -2px;
}

.note-title,
.note-folder {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.note-labels {
  display: grid;
  grid-template-columns: minmax(0, 1fr) fit-content(30%);
  align-items: center;
  gap: 0 10px;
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

.note-row-tags {
  display: flex;
  grid-area: 1 / 2;
  z-index: 1;
  min-width: 0;
  flex-wrap: wrap;
  gap: 0 8px;
  color: var(--ui-text-muted);
}

.note-row-tag {
  display: flex;
  align-items: center;
  min-width: 0;
  min-height: 28px;
  max-width: 100%;
  border-radius: 6px;
  text-align: start;
}

.note-row-tag:hover {
  color: var(--ui-text-highlighted);
}

.note-menu {
  display: grid;
  grid-area: 1 / 4;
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
  min-height: 44px;
}

.notebook-page-mobile .note-row {
  grid-template-columns: minmax(0, 1fr) fit-content(32%) auto auto;
}

.notebook-page-mobile .note-labels {
  grid-template-columns: minmax(0, 1fr);
}

.notebook-page-mobile .note-filter {
  min-height: 44px;
  min-width: 44px;
}

.notebook-page-mobile .note-row-tags {
  gap: 4px;
  pointer-events: none;
}

.notebook-page-mobile .note-menu {
  width: 44px;
  height: 44px;
  opacity: 1;
}

@media (pointer: coarse) {
  .note-open,
  .note-filter,
  .note-row-tag {
    min-height: 44px;
  }

  .note-filter,
  .note-row-tag {
    min-width: 44px;
  }

  .note-menu {
    width: 44px;
    height: 44px;
    opacity: 1;
  }
}
</style>
