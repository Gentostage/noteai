<script setup lang="ts">
import { fromDate, parseDate, toCalendarDate } from '@internationalized/date'
import { formatCell } from '#shared/format'
import type { GoalView } from '#shared/goals'
import type { HomePage as HomeSnapshot } from '#shared/home'
import type { EntryResult } from '#shared/planner'
import type { PlannerUpcomingItem, UpcomingItem } from '#shared/upcoming'
import type { WidgetCommand, WidgetSource, WidgetView } from '#shared/widgets'
import type { useEntryDrafts } from '~/composables/useEntryDrafts'

const props = defineProps<{
  snapshot?: HomeSnapshot
  timeZone: string
  desktop: boolean
  error: boolean
  store: ReturnType<typeof useEntryDrafts>
  save: (command: WidgetCommand, clientId?: string) => Promise<void>
}>()
const emit = defineEmits<{
  openSection: [id: string]
  openGoal: [goal: GoalView, opener: HTMLElement]
  openRecord: [item: UpcomingItem]
  openEntry: [id: string]
  changed: []
  openSource: [source: WidgetSource, widget: WidgetView]
  openCalculation: [widget: WidgetView, opener: HTMLElement]
  retry: []
  suggest: [text: string]
}>()
const api = useNoteApi()
const { vChatRow, vChatNumber } = useChatHighlights()
const toast = useToast()
const editing = ref(false)
const headingEl = useTemplateRef('headingEl')
const list = useTemplateRef('list')

type HeldTask = {
  item: PlannerUpcomingItem
  index: number
  done: boolean
  saving: boolean
  groupId?: string
}
const held = reactive(new Map<string, HeldTask>())
const folding = reactive(new Set<string>())
const hidden = reactive(new Map<string, number>())
const retries = new Map<string, { version: number, done: boolean, clientId: string }>()
let lastMark = 0
let pauseTimer: ReturnType<typeof setTimeout> | undefined
let foldTimer: ReturnType<typeof setTimeout> | undefined
let alive = true

watch(() => props.snapshot, (snapshot) => {
  if (!snapshot) return
  for (const [id, row] of held) {
    if (!row.done && !row.saving) held.delete(id)
  }
  for (const [id, version] of hidden) {
    const item = snapshot.upcoming.find(item => item.collectionId === null && item.id === id)
    if (item?.collectionId !== null || item.entry.version > version) hidden.delete(id)
  }
})

onScopeDispose(() => {
  alive = false
  clearTimeout(pauseTimer)
  clearTimeout(foldTimer)
})

function scheduleFold() {
  clearTimeout(pauseTimer)
  if (!alive) return
  const rows = [...held.values()].filter(row => row.done && !folding.has(row.item.id))
  if (!rows.length || rows.some(row => row.saving)) return
  pauseTimer = setTimeout(fold, Math.max(0, lastMark + 2500 - performance.now()))
}

function fold() {
  const batch = [...held.values()].flatMap((row) => {
    const { groupId } = row
    return row.done && groupId && !folding.has(row.item.id) ? [{ ...row, groupId }] : []
  })
  if (!batch.length) return
  const focused = document.activeElement?.closest<HTMLElement>('[data-upcoming-row]')
  for (const { item } of batch) folding.add(item.id)
  if (focused && list.value?.contains(focused) && batch.some(({ item }) => item.id === focused.dataset.upcomingRow)) {
    const next = [...list.value.querySelectorAll<HTMLElement>('[data-upcoming-row]')]
      .find(row => !folding.has(row.dataset.upcomingRow ?? ''))
    const target = next?.querySelector<HTMLElement>('button[data-record-id]') ?? headingEl.value
    target?.focus({ preventScroll: true })
  }
  const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 260
  foldTimer = setTimeout(() => {
    for (const { item } of batch) {
      const current = props.snapshot?.upcoming.find(candidate => candidate.collectionId === null && candidate.id === item.id)
      if (current?.collectionId === null && current.entry.version <= item.entry.version) hidden.set(item.id, item.entry.version)
      folding.delete(item.id)
      held.delete(item.id)
    }
    for (const row of held.values()) row.index -= batch.filter(removed => removed.index < row.index).length
    toast.add({
      title: batch.length > 1 ? `Выполнено: ${batch.length}` : 'Выполнено',
      duration: 5000,
      close: false,
      progress: false,
      actions: [{ label: 'Отменить', closeOnClick: true, onClick: () => { void undoBatch(batch.map(row => row.groupId)) } }],
    })
  }, duration)
}

async function undoBatch(groupIds: string[]) {
  await Promise.all(groupIds.map(async (groupId) => {
    try {
      await api('/undo', { method: 'POST', notifySelf: true, body: { clientId: newClientId(), groupId } })
    }
    catch (error) {
      toast.add({ color: 'error', title: error instanceof RequestError ? error.message : 'Не удалось отменить отметку.' })
    }
  }))
  if (alive) emit('changed')
}

async function saveMark(row: HeldTask) {
  const { id, version } = row.item.entry
  const done = row.done
  let retry = retries.get(id)
  if (retry?.version !== version || retry.done !== done) {
    retry = { version, done, clientId: newClientId() }
    retries.set(id, retry)
  }
  row.saving = true
  try {
    const result = await api<EntryResult>('/planner/entries', { method: 'POST', body: {
      clientId: retry.clientId, commands: [{ op: 'mark', id, expectedVersion: version, done }],
    } })
    const receipt = result.entries.find(entry => entry.id === id)
    if (!receipt) throw new Error('В ответе нет квитанции записи.')
    retries.delete(id)
    row.item = { ...row.item, entry: { ...row.item.entry, version: receipt.version, done } }
    row.groupId = done ? result.groupId : undefined
  }
  catch (error) {
    if (error instanceof RequestError && error.status < 500) retries.delete(id)
    row.done = row.item.entry.done === true
    if (!row.done) held.delete(id)
    toast.add({ color: 'error', title: error instanceof RequestError ? error.message : 'Не удалось изменить отметку. Проверьте подключение.' })
  }
  finally {
    row.saving = false
    if (row.done !== row.item.entry.done) void saveMark(row)
    else {
      if (alive) emit('changed')
      scheduleFold()
    }
  }
}

function toggleTask(item: PlannerUpcomingItem, index: number, done: boolean) {
  if (folding.has(item.id)) return
  if (done) lastMark = performance.now()
  if (!held.has(item.id)) held.set(item.id, { item, index, done, saving: false })
  const row = held.get(item.id)!
  row.done = done
  if (!row.saving) void saveMark(row)
  scheduleFold()
}

const dateHeading = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' })
const fullDay = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long' })
const shortDay = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'short' })
const today = computed(() => props.snapshot && toCalendarDate(fromDate(new Date(props.snapshot.serverNow), props.timeZone)))
const heading = computed(() => today.value && dateHeading.format(today.value.toDate('UTC')).replace(/^\p{L}/u, letter => letter.toLocaleUpperCase('ru-RU')))
const localTime = computed(() => new Intl.DateTimeFormat('ru-RU', { timeZone: props.timeZone, hour: '2-digit', minute: '2-digit' }))
const expanded = ref(false)
const listId = useId()
const limit = 5
const upcoming = computed(() => {
  const items = (props.snapshot?.upcoming ?? []).filter((item) => {
    return item.collectionId !== null || (!held.has(item.id) && item.entry.version > (hidden.get(item.id) ?? 0))
  })
  // В новом снимке уже нет выполненных дел. Пока идёт пауза, возвращаем их в прежние места.
  for (const { item, index } of [...held.values()].sort((a, b) => a.index - b.index)) items.splice(index, 0, item)
  return items
})
const extra = computed(() => Math.max(0, upcoming.value.length - limit))
const datesOnly = computed(() => upcoming.value.every(item => (item.remaining ?? item.value) === null))
const entries = computed(() => upcoming.value.slice(0, expanded.value ? undefined : limit).map((item) => {
  const date = item.dateType === 'date' ? parseDate(item.date) : toCalendarDate(fromDate(new Date(item.date), props.timeZone))
  const current = today.value?.compare(date) === 0
  const day = current ? 'Сегодня' : (props.desktop ? fullDay : shortDay).format(date.toDate('UTC')).replace(/\.$/, '')
  const value = item.remaining ?? item.value
  let time = item.dateType === 'datetime' ? localTime.value.format(new Date(item.date)) : ''
  if (item.collectionId === null && item.entry.startAt && item.entry.endAt) {
    const start = fromDate(new Date(item.entry.startAt), props.timeZone)
    const end = fromDate(new Date(item.entry.endAt), props.timeZone)
    if (start.compare(end) < 0 && toCalendarDate(start).compare(toCalendarDate(end)) === 0) {
      time = `${localTime.value.format(start.toDate())}–${localTime.value.format(end.toDate())}`
    }
  }
  const measure = value !== null ? formatCell(value, { type: typeof value === 'object' ? 'money' : 'decimal', unit: item.unit }) : null
  const context = item.collectionId === null ? item.contextLabel
    : datesOnly.value && props.snapshot?.catalog.sections.find(section => section.id === item.sectionId)?.name
  const done = item.collectionId === null ? held.get(item.id)?.done ?? item.entry.done : null
  return { item, day, current, measure, context, time, done }
}))
const sections = computed(() => {
  const contents = new Map(props.snapshot?.sections.map(section => [section.id, section]))
  return props.snapshot?.catalog.sections.flatMap((section) => {
    const content = contents.get(section.id)
    if (!content) return []
    const latest = content.latest
    const date = latest && parseDate(latest.date)
    const lastDay = date && today.value && (date.compare(today.value) === 0 ? 'Сегодня'
      : date.compare(today.value.subtract({ days: 1 })) === 0 ? 'Вчера' : fullDay.format(date.toDate('UTC')))
    return [{ ...content, name: section.name, lastDay }]
  }) ?? []
})
</script>

<template>
  <main aria-label="Главная" data-testid="home-page" class="min-h-0 min-w-0 overflow-y-auto overscroll-contain">
    <div class="mx-auto max-w-[1224px] px-[18px] pt-2 pb-6 sm:px-8 sm:pt-3">
      <UAlert
        v-if="error" title="Не удалось обновить Главную" color="error" variant="soft" class="mb-4"
        :actions="[{ label: 'Повторить', onClick: () => emit('retry') }]"
      />
      <p v-if="!snapshot && !error" role="status" class="text-sm text-muted">Загрузка…</p>
      <template v-if="snapshot">
        <Teleport to="#page-actions">
          <h1 ref="headingEl" tabindex="-1" class="page-title">{{ heading }}</h1>
          <UButton
            v-if="editing" data-testid="overview-edit-done" type="button" color="neutral" variant="soft"
            class="shrink-0" @click="editing = false"
          >Готово</UButton>
        </Teleport>
        <QuickNotes
          v-if="snapshot.catalog.planner" :items="snapshot.quickEntries ?? []" :time-zone="timeZone" :store="store"
          @changed="emit('changed')"
        />

        <section v-if="entries.length" data-testid="home-upcoming" aria-label="Ближайшее" class="mt-7">
          <h2 class="mb-2.5 text-[17px] font-semibold text-highlighted">Ближайшее</h2>
          <ul :id="listId" ref="list">
            <li
              v-for="({ item, day, current, measure, time, context, done }, index) in entries" :key="item.id"
              v-chat-row="item"
              class="upcoming-fold" :class="{ 'upcoming-folding': folding.has(item.id) }"
              :data-upcoming-row="item.id" :inert="folding.has(item.id)"
            >
              <div class="relative min-h-0">
                <TaskCheck
                  v-if="item.collectionId === null && done !== null" :model-value="done"
                  :aria-label="'Выполнено, ' + item.label" class="upcoming-check"
                  @update:model-value="toggleTask(item, index, $event)"
                />
                <button
                  type="button" data-testid="home-upcoming-item" :data-record-id="item.id"
                  :data-open-entry="item.collectionId === null ? item.id : undefined"
                  class="upcoming-row min-h-11 w-full rounded-lg py-2 text-start hover:bg-elevated focus-visible:outline-2 focus-visible:outline-primary"
                  @click="item.collectionId === null ? emit('openEntry', item.id) : emit('openRecord', item)"
                >
                  <span class="text-sm tabular-nums" :class="item.status === 'overdue' ? 'text-error' : current ? 'text-primary' : 'text-muted'">
                    <time :datetime="item.date">{{ day }}</time>
                    <span v-if="item.status === 'overdue'" class="block text-xs">Просрочено</span>
                  </span>
                  <span class="col-start-3 min-w-0 wrap-anywhere">
                    <span v-if="item.collectionId === null && item.entry.important" role="img" aria-label="Важное">
                      <UIcon name="i-lucide-flag" class="me-1 size-4 align-text-bottom text-warning" aria-hidden="true" />
                    </span>
                    <InlineText :text="item.label" class="task-title" :data-done="done" />
                    <InlineText v-if="context && context !== item.label" :text="context" class="block text-[13px] text-muted" />
                  </span>
                  <span v-if="measure !== null || time" class="col-start-4 min-w-0 max-w-36 text-end text-sm text-muted tabular-nums">
                    <FormattedValue v-if="measure !== null" v-chat-number="{ snapshot: item, value: measure }" :value="measure" />
                    <span v-if="time" :class="{ 'block text-xs': measure !== null }">{{ time }}</span>
                  </span>
                </button>
              </div>
            </li>
          </ul>
          <UButton
            v-if="extra" type="button" variant="link" color="neutral" class="-ms-2 min-h-11 px-2 text-muted"
            :aria-expanded="expanded" :aria-controls="listId" @click="expanded = !expanded"
          >{{ expanded ? 'Свернуть' : `Ещё ${extra}` }}</UButton>
        </section>

        <div v-if="sections.length" class="mt-7 space-y-7">
          <section v-for="section in sections" :key="section.id" data-testid="home-section" :data-section-id="section.id">
            <h2 class="min-w-0">
              <button
                type="button" data-testid="home-section-open" :aria-label="`Открыть раздел «${section.name}»`"
                :aria-describedby="section.latest ? `${section.id}-latest` : undefined"
                class="flex min-h-11 w-full min-w-0 items-baseline justify-between gap-3 rounded-sm text-start focus-visible:outline-2 focus-visible:outline-primary"
                @click="emit('openSection', section.id)"
              >
                <InlineText :text="section.name" class="min-w-0 text-[17px] font-semibold wrap-anywhere text-highlighted hover:underline" />
                <span
                  v-if="section.latest" :id="`${section.id}-latest`" v-chat-row="section.latest" data-testid="home-latest"
                  class="min-w-0 max-w-[72%] truncate text-[13px] text-muted" :title="section.latest.text"
                >
                  <template v-if="section.lastDay">{{ section.lastDay }}: </template>{{ section.latest.text }}
                </span>
              </button>
            </h2>
            <WidgetGrid
              home :desktop="desktop" :items="section.items" :goals="section.goals" :catalog="snapshot.catalog"
              :time-zone="timeZone" :editing="editing" :save="save" @start-editing="editing = true"
              @open="(source, widget) => emit('openSource', source, widget)"
              @open-calculation="(widget, opener) => emit('openCalculation', widget, opener)"
              @open-goal="(goal, opener) => emit('openGoal', goal, opener)"
            />
          </section>
        </div>
        <p v-else-if="!snapshot.catalog.sections.length && !snapshot.quickEntries?.length && !entries.length" class="mt-4 text-sm text-muted">
          Раздел можно создать в чате. Например,
          <UButton type="button" variant="link" class="min-h-11 px-0" @click="emit('suggest', 'Создай раздел „Проекты“')">
            Создай раздел „Проекты“
          </UButton>
        </p>
      </template>
    </div>
  </main>
</template>

<style scoped>
.upcoming-fold {
  --upcoming-date-width: 72px;
  display: grid;
  grid-template-rows: 1fr;
}

.upcoming-folding {
  grid-template-rows: 0fr;
  overflow: hidden;
  opacity: 0;
  transition: grid-template-rows 240ms ease, opacity 180ms ease;
}

.upcoming-row {
  display: grid;
  grid-template-columns: var(--upcoming-date-width) 18px minmax(0, 1fr) auto;
  align-items: center;
  column-gap: 12px;
}

.upcoming-check {
  position: absolute;
  z-index: 1;
  inset-block-start: 50%;
  inset-inline-start: calc(var(--upcoming-date-width) - 1px);
  transform: translateY(-50%);
}


@media (min-width: 821px) {
  .upcoming-fold { --upcoming-date-width: 92px; }
}

@media (prefers-reduced-motion: reduce) {
  .upcoming-folding { transition: none; }
}
</style>
