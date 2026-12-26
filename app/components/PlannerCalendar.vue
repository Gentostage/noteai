<script setup lang="ts">
import { fromDate, parseDate, toCalendarDate, today, type CalendarDate } from '@internationalized/date'
import { entryTitle, type EntryPreview } from '#shared/planner'
import type { PlannerCalendar, PlannerCalendarItem } from '#shared/planner-calendar'
import type { UpcomingItem } from '#shared/upcoming'
import { RequestError } from '~/composables/useNoteApi'
import { agendaLength, calendarGrid, calendarLocale, calendarPeriod, calendarTime, calendarWeekEnd, calendarWeekStart } from '~/utils/plannerCalendar'

const props = defineProps<{ day: string, timeZone: string, desktop: boolean, revision: number }>()
const emit = defineEmits<{
  'update:day': [day: string]
  'open': [id: string]
  'openEvent': [item: UpcomingItem]
  'changed': []
}>()

const api = useNoteApi()
const toast = useToast()
const grid = useTemplateRef('grid')
const agenda = useTemplateRef('agenda')
const periodId = useId()
const weekdays = [
  ['Пн', 'Понедельник'], ['Вт', 'Вторник'], ['Ср', 'Среда'], ['Чт', 'Четверг'],
  ['Пт', 'Пятница'], ['Сб', 'Суббота'], ['Вс', 'Воскресенье'],
] as const
const monthFormat = new Intl.DateTimeFormat(calendarLocale, { timeZone: 'UTC', month: 'long', year: 'numeric' })
const weekFormat = new Intl.DateTimeFormat(calendarLocale, { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' })
const compactDay = new Intl.DateTimeFormat(calendarLocale, { timeZone: 'UTC', day: 'numeric', month: 'long' })
const fullDay = new Intl.DateTimeFormat(calendarLocale, { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' })
const dateLabel = new Intl.DateTimeFormat(calendarLocale, { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
const capitalize = (value: string) => value.replace(/^\p{L}/u, letter => letter.toLocaleUpperCase(calendarLocale))

const todayDate = shallowRef(today(props.timeZone))
const todayKey = computed(() => todayDate.value.toString())
const selected = computed(() => parseDate(props.day))
const time = computed(() => calendarTime(props.timeZone))
const period = computed(() => calendarGrid(selected.value, props.desktop))
const periodHeading = computed(() => props.desktop
  ? capitalize(monthFormat.format(selected.value.toDate('UTC')).replace(/\sг\.$/, ''))
  : weekFormat.formatRange(period.value.first.toDate('UTC'), period.value.last.toDate('UTC')).replace(/\sг\.$/, ''))
const path = computed(() => `/planner/calendar?from=${period.value.first}&to=${period.value.last.add({ days: agendaLength - 1 })}`)

const snapshot = shallowRef<PlannerCalendar>()
const loadedPath = ref('')
const loading = ref(false)
const failed = ref(false)
const refreshRevision = ref(0)
const pending = reactive(new Set<string>())
const retries = new Map<string, { version: number, done: boolean, clientId: string }>()
let request: AbortController | undefined
let clockTimer: ReturnType<typeof setTimeout> | undefined

const dayItems = computed(() => new Map(snapshot.value?.days.map(({ date, items }) => [date, items])))
const overdue = computed(() => snapshot.value?.overdue ?? [])
const markedDays = computed(() => {
  const days = new Set(dayItems.value.keys())
  const dateOf = (date: string | null, instant: string | null) => date
    ?? (instant ? toCalendarDate(fromDate(new Date(instant), props.timeZone)).toString() : null)
  for (const { entry } of overdue.value) {
    const from = dateOf(entry.startDate, entry.startAt)
    const to = dateOf(entry.endDate, entry.endAt)
    const start = from ?? to
    const end = to ?? from
    if (!start || !end) continue
    for (const week of period.value.weeks) {
      for (const day of week) {
        const key = day.toString()
        if (key >= start && key <= end) days.add(key)
      }
    }
  }
  return days
})

function calendarRow(item: PlannerCalendarItem, day: string, nested = false) {
  if (item.kind === 'event') {
    const when = item.dateType === 'datetime' ? time.value.format(new Date(item.date)) : ''
    return { item, id: item.id, title: item.label, context: item.sectionName, when, task: undefined, progress: '', nested }
  }
  const entry = item.entry
  return {
    item, id: entry.id, title: entryTitle(entry), context: item.contextLabel, when: calendarPeriod(entry, time.value, day),
    task: entry.done === null ? undefined : entry, nested,
    progress: entry.taskCount ? `${entry.doneCount} из ${entry.taskCount}` : '',
  }
}

const groups = computed(() => {
  const children = Map.groupBy(props.desktop ? snapshot.value?.undatedTasks ?? [] : [], entry => entry.parentId)
  function displayRows(items: PlannerCalendarItem[], day: string) {
    return items.flatMap((item) => {
      const row = calendarRow(item, day)
      const tasks = item.kind === 'entry' && children.get(row.id)
      if (!tasks) return [row]
      children.delete(row.id)
      return [row, ...tasks.map(entry => calendarRow({ kind: 'entry', entry, contextLabel: null }, day, true))]
    })
  }
  const result = Array.from({ length: agendaLength }, (_, index) => {
    const day = selected.value.add({ days: index })
    const key = day.toString()
    const current = key === todayKey.value
    const heading = current ? `Сегодня, ${compactDay.format(day.toDate('UTC'))}` : capitalize(fullDay.format(day.toDate('UTC')))
    return { key, heading, current, late: false, rows: displayRows(dayItems.value.get(key) ?? [], key) }
  }).filter((group, index, days) => group.key !== days[index - 1]?.key
    && (group.rows.length || (index === 0 && loadedPath.value === path.value)))
  if (overdue.value.length) {
    result.unshift({ key: 'overdue', heading: 'Просрочено', current: false, late: true, rows: displayRows(overdue.value, '') })
  }
  return result
})

function selectDay(day: CalendarDate, focus = false) {
  const key = day.toString()
  emit('update:day', key)
  if (focus) void nextTick(() => grid.value?.querySelector<HTMLElement>(`[data-date="${key}"]`)?.focus({ preventScroll: true }))
}

function movePeriod(step: number) {
  selectDay(selected.value.add(props.desktop ? { months: step } : { weeks: step }))
}

function navigate(event: KeyboardEvent, day: CalendarDate) {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  let next: CalendarDate
  switch (event.key) {
    case 'ArrowLeft': next = day.subtract({ days: 1 }); break
    case 'ArrowRight': next = day.add({ days: 1 }); break
    case 'ArrowUp': next = day.subtract({ weeks: 1 }); break
    case 'ArrowDown': next = day.add({ weeks: 1 }); break
    case 'Home': next = calendarWeekStart(day); break
    case 'End': next = calendarWeekEnd(day); break
    case 'PageUp': next = day.subtract(event.shiftKey ? { years: 1 } : props.desktop ? { months: 1 } : { weeks: 1 }); break
    case 'PageDown': next = day.add(event.shiftKey ? { years: 1 } : props.desktop ? { months: 1 } : { weeks: 1 }); break
    default: return
  }
  event.preventDefault()
  selectDay(next, true)
}

function scheduleClock() {
  clearTimeout(clockTimer)
  const now = Date.now()
  let next = todayDate.value.add({ days: 1 }).toDate(props.timeZone).getTime()
  for (const { items } of snapshot.value?.days ?? []) {
    for (const item of items) {
      if (item.kind !== 'entry' || item.entry.done !== false) continue
      const end = item.entry.endAt ?? item.entry.startAt
      if (!end) continue
      const afterDeadline = new Date(end).getTime() + 1
      if (afterDeadline > now) next = Math.min(next, afterDeadline)
    }
  }
  clockTimer = setTimeout(syncClock, Math.max(1, next - now))
}

function syncClock() {
  const previous = todayKey.value
  todayDate.value = today(props.timeZone)
  if (previous !== todayKey.value && props.day === previous) {
    selectDay(todayDate.value, Boolean(grid.value?.contains(document.activeElement)))
  }
  refreshRevision.value++
  scheduleClock()
}

function onVisible() {
  if (!document.hidden) syncClock()
}

async function load() {
  request?.abort()
  const active = new AbortController()
  request = active
  const url = path.value
  loading.value = true
  failed.value = false
  try {
    const result = await api<PlannerCalendar>(url, { signal: active.signal })
    if (active.signal.aborted) return
    const focused = document.activeElement
    const checkbox = focused instanceof HTMLElement && agenda.value?.contains(focused) && focused.getAttribute('role') === 'checkbox'
      ? focused : undefined
    snapshot.value = result
    loadedPath.value = url
    scheduleClock()
    if (checkbox) {
      await nextTick()
      if (!checkbox.isConnected && document.activeElement === document.body) {
        const replacement = agenda.value?.querySelector<HTMLElement>(`[role="checkbox"][data-entry-id="${checkbox.dataset.entryId}"]`)
        if (replacement) replacement.focus({ preventScroll: true })
        else grid.value?.querySelector<HTMLElement>('[data-selected="true"]')?.focus()
      }
    }
  }
  catch {
    if (!active.signal.aborted) failed.value = true
  }
  finally {
    if (request === active) {
      request = undefined
      loading.value = false
    }
  }
}

function open(item: PlannerCalendarItem) {
  if (item.kind === 'entry') emit('open', item.entry.id)
  else emit('openEvent', item)
}

async function mark(entry: EntryPreview | undefined) {
  if (!entry || entry.done === null || pending.has(entry.id) || loading.value || failed.value) return
  const done = !entry.done
  let retry = retries.get(entry.id)
  if (retry?.version !== entry.version || retry.done !== done) {
    retry = { version: entry.version, done, clientId: newClientId() }
    retries.set(entry.id, retry)
  }
  pending.add(entry.id)
  try {
    await api('/planner/entries', { method: 'POST', body: {
      clientId: retry.clientId, commands: [{ op: 'mark', id: entry.id, expectedVersion: entry.version, done }],
    } })
    retries.delete(entry.id)
    emit('changed')
  }
  catch (error) {
    if (error instanceof RequestError && error.status < 500) retries.delete(entry.id)
    toast.add({ color: 'error', title: error instanceof RequestError ? error.message : 'Не удалось изменить отметку.' })
  }
  finally {
    pending.delete(entry.id)
    refreshRevision.value++
  }
}

watch([path, () => props.timeZone, () => props.revision, refreshRevision], load)
watch(() => props.timeZone, syncClock)
onMounted(() => {
  document.addEventListener('visibilitychange', onVisible)
  window.addEventListener('focus', onVisible)
  syncClock()
})
onBeforeUnmount(() => {
  request?.abort()
  clearTimeout(clockTimer)
  document.removeEventListener('visibilitychange', onVisible)
  window.removeEventListener('focus', onVisible)
})
</script>

<template>
  <div
    data-testid="planner-calendar" class="grid min-w-0 items-start gap-5"
    :class="desktop ? 'grid-cols-1 gap-x-7 @min-[36rem]:grid-cols-[19.25rem_minmax(0,1fr)]' : 'grid-cols-1'"
  >
    <div class="min-w-0" :class="{ 'max-w-[22rem]': desktop }">
      <div class="mb-1 flex min-w-0 items-center gap-1">
        <p :id="periodId" aria-live="polite" data-testid="planner-calendar-period" class="me-auto min-w-0 text-sm font-semibold text-highlighted">
          {{ periodHeading }}
        </p>
        <UButton
          v-if="day !== todayKey" type="button" color="primary" variant="ghost" size="xs"
          class="shrink-0 px-1.5" @click="selectDay(todayDate, true)"
        >Сегодня</UButton>
        <UButton
          type="button" icon="i-lucide-chevron-left" color="neutral" variant="ghost"
          :aria-label="desktop ? 'Предыдущий месяц' : 'Предыдущая неделя'"
          data-testid="planner-calendar-previous" class="shrink-0 justify-center p-0" :class="desktop ? 'min-h-8 min-w-8' : ''"
          @click="movePeriod(-1)"
        />
        <UButton
          type="button" icon="i-lucide-chevron-right" color="neutral" variant="ghost"
          :aria-label="desktop ? 'Следующий месяц' : 'Следующая неделя'"
          data-testid="planner-calendar-next" class="shrink-0 justify-center p-0" :class="desktop ? 'min-h-8 min-w-8' : ''"
          @click="movePeriod(1)"
        />
      </div>
      <table ref="grid" role="grid" :aria-labelledby="periodId" class="w-full table-fixed text-center text-sm tabular-nums">
        <thead>
          <tr>
            <th v-for="[short, full] in weekdays" :key="short" scope="col" :aria-label="full" class="pb-1 font-normal text-muted">
              {{ short }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="week in period.weeks" :key="week[0]!.toString()">
            <td v-for="date in week" :key="date.toString()" role="gridcell" :aria-selected="date.toString() === day" class="p-0">
              <UButton
                type="button" color="neutral" variant="ghost" size="sm"
                :aria-label="capitalize(dateLabel.format(date.toDate('UTC'))) + (markedDays.has(date.toString()) ? ', есть записи' : '')"
                :aria-current="date.toString() === todayKey ? 'date' : undefined"
                data-testid="planner-calendar-date" :data-date="date.toString()"
                :data-selected="date.toString() === day" :data-has-items="markedDays.has(date.toString())"
                :tabindex="date.toString() === day ? 0 : -1"
                class="calendar-date relative w-full min-w-0 justify-center rounded-lg p-0"
                :class="[desktop ? 'min-h-8' : 'min-h-11', date.month === selected.month || !desktop ? 'text-highlighted' : 'text-muted']"
                @click="selectDay(date, true)" @keydown="navigate($event, date)"
              >{{ date.day }}</UButton>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div ref="agenda" :aria-busy="loading" data-testid="planner-calendar-agenda" class="min-w-0 space-y-4">
      <UAlert
        v-if="failed" title="Не удалось обновить календарь" color="error" variant="soft"
        :actions="[{ label: 'Повторить', onClick: load }]"
      />
      <p v-else-if="loading && !snapshot" role="status" class="text-sm text-muted">Загрузка…</p>
      <section
        v-for="group in groups" :key="group.key"
        :data-testid="group.late ? 'planner-calendar-overdue' : 'planner-calendar-agenda-day'"
        :data-date="group.late ? undefined : group.key"
      >
        <h3 class="text-sm" :class="group.late ? 'font-medium text-error' : group.current ? 'font-medium text-primary' : 'text-muted'">
          {{ group.heading }}
        </h3>
        <ul v-if="group.rows.length" class="divide-y divide-default border-b border-default">
          <li v-for="row in group.rows" :key="`${row.item.kind}-${row.id}`" class="flex min-w-0 items-start" :class="{ 'ms-7': row.nested }">
            <UCheckbox
              v-if="row.task" :aria-label="row.title" :model-value="row.task.done === true"
              :aria-disabled="pending.has(row.id) || loading || failed"
              :aria-busy="pending.has(row.id)" data-testid="planner-calendar-mark" :data-entry-id="row.id"
              :ui="plannerCheck" @update:model-value="mark(row.task)"
            />
            <span v-else aria-hidden="true" class="flex h-11 w-11 shrink-0 items-center justify-center text-muted">
              <span class="size-1 rounded-full bg-current" />
            </span>
            <button
              type="button" :data-testid="row.item.kind === 'entry' ? 'planner-calendar-entry' : 'planner-calendar-event'"
              :data-entry-id="row.item.kind === 'entry' ? row.id : undefined"
              :data-record-id="row.item.kind === 'event' ? row.id : undefined"
              class="flex min-h-11 min-w-0 flex-1 items-baseline justify-between gap-2 rounded-sm py-2.5 text-start text-sm hover:bg-elevated"
              @click="open(row.item)"
            >
              <span class="min-w-0 wrap-anywhere">
                <span :class="row.task?.done ? 'text-muted line-through' : 'text-highlighted'">{{ row.title }}</span>
                <span v-if="row.context" class="block text-xs text-muted">{{ row.context }}</span>
              </span>
              <span v-if="row.when || row.progress" class="max-w-[46%] flex-none text-end text-xs text-muted tabular-nums">
                <span v-if="row.when" class="block">{{ row.when }}</span>
                <span v-if="row.progress" class="block"><span class="sr-only">Выполнено подзаписей </span>{{ row.progress }}</span>
              </span>
            </button>
          </li>
        </ul>
        <p v-else class="mt-1 text-sm text-muted">Нет записей</p>
      </section>
    </div>
  </div>
</template>

<style scoped>
.calendar-date[data-selected='true'] {
  background-color: var(--ui-primary);
  color: var(--ui-text-inverted);
  font-weight: 600;
}

.calendar-date[aria-current='date'][data-selected='false'] {
  color: var(--ui-primary);
  font-weight: 600;
}

.calendar-date[data-selected='true']:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: -3px;
}

.calendar-date[data-has-items='true']::after {
  position: absolute;
  bottom: 3px;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background-color: var(--ui-primary);
  content: '';
}

.calendar-date[data-has-items='true'][data-selected='true']::after {
  background-color: currentColor;
}
</style>
