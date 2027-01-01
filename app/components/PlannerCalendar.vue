<script setup lang="ts">
import { parseDate, today, type CalendarDate } from '@internationalized/date'
import type { EntryPreview } from '#shared/planner'
import type { PlannerCalendar, PlannerCalendarBoardTarget, PlannerCalendarItem } from '#shared/planner-calendar'
import { RequestError } from '~/composables/useNoteApi'
import { calendarGrid, calendarLocale, calendarPeriod, calendarTime, calendarWeekEnd, calendarWeekStart } from '~/utils/plannerCalendar'
import { layoutPlannerDay, plannerDayBounds, plannerEntryInDay, type PlannerHour } from '~/utils/plannerDay'

const props = defineProps<{ day: string, timeZone: string, desktop: boolean, revision: number }>()
const emit = defineEmits<{
  'update:day': [day: string]
  'open': [id: string]
  'openBoardCard': [target: PlannerCalendarBoardTarget]
  'changed': []
  'create': [period: PlannerHour]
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
const dayHeading = computed(() => props.day === todayKey.value
  ? `Сегодня, ${compactDay.format(selected.value.toDate('UTC'))}`
  : capitalize(fullDay.format(selected.value.toDate('UTC'))))
const periodHeading = computed(() => props.desktop
  ? capitalize(monthFormat.format(selected.value.toDate('UTC')).replace(/\sг\.$/, ''))
  : weekFormat.formatRange(period.value.first.toDate('UTC'), period.value.last.toDate('UTC')).replace(/\sг\.$/, ''))
const path = computed(() => `/planner/calendar?from=${period.value.first}&to=${period.value.last}`)

const snapshot = shallowRef<PlannerCalendar>()
const loadedFor = shallowRef<{ path: string, timeZone: string }>()
const ready = computed(() => loadedFor.value?.path === path.value && loadedFor.value.timeZone === props.timeZone)
const loading = ref(false)
const failed = ref(false)
const refreshRevision = ref(0)
const pending = reactive(new Set<string>())
const retries = new Map<string, { version: number, done: boolean, clientId: string }>()
let request: AbortController | undefined
let clockTimer: ReturnType<typeof setTimeout> | undefined

const dayItems = computed(() => new Map(snapshot.value?.days.map(({ date, items }) => [date, items])))
const overdue = computed(() => snapshot.value?.overdue ?? [])
const undated = computed(() => Map.groupBy(props.desktop ? snapshot.value?.undatedTasks ?? [] : [], entry => entry.parentId))
const bounds = computed(() => plannerDayBounds(selected.value, props.timeZone))
const selectedItems = computed(() => dayItems.value.get(props.day) ?? [])
const boardCards = computed(() => selectedItems.value.filter(item => item.kind === 'boardCard'))
const dayLayout = computed(() => layoutPlannerDay(selectedItems.value.filter(item => item.kind === 'entry'),
  props.day, props.timeZone, bounds.value))
const markedDays = computed(() => {
  const days = new Set<string>()
  for (const day of period.value.weeks.flat()) {
    const key = day.toString()
    const bounds = plannerDayBounds(day, props.timeZone)
    const includesDay = (item: PlannerCalendarItem) => item.kind === 'boardCard' || plannerEntryInDay(item.entry, key, bounds)
    if (dayItems.value.get(key)?.some(includesDay) || overdue.value.some(includesDay)) {
      days.add(key)
    }
  }
  return days
})

const overdueRows = computed(() => overdue.value.flatMap(({ entry, contextLabel }) => [
  { entry, context: contextLabel, nested: false },
  ...(undated.value.get(entry.id) ?? []).map(entry => ({ entry, context: null, nested: true })),
]))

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
      const { entry } = item
      const end = entry.endAt ?? entry.startAt
      if (!end) continue
      const afterDeadline = new Date(end).getTime() + 1
      if (afterDeadline > now) next = Math.min(next, afterDeadline)
    }
  }
  clockTimer = setTimeout(syncClock, Math.max(1, next - now))
}

function syncClock(reload = true) {
  if (document.visibilityState !== 'visible') return
  const previous = todayKey.value
  todayDate.value = today(props.timeZone)
  if (previous !== todayKey.value && props.day === previous) {
    selectDay(todayDate.value, Boolean(grid.value?.contains(document.activeElement)))
  }
  if (reload) refreshRevision.value++
  scheduleClock()
}

function onVisible() {
  syncClock(false)
}

async function load() {
  request?.abort()
  const active = new AbortController()
  request = active
  const url = path.value
  const timeZone = props.timeZone
  loading.value = true
  failed.value = false
  try {
    const result = await api<PlannerCalendar>(url, { signal: active.signal })
    if (active.signal.aborted) return
    const focused = document.activeElement
    const trigger = focused instanceof HTMLElement && agenda.value?.contains(focused) && focused.dataset.entryId
      ? focused : undefined
    snapshot.value = result
    loadedFor.value = { path: url, timeZone }
    scheduleClock()
    if (trigger) {
      await nextTick()
      if (!trigger.isConnected && document.activeElement === document.body) {
        const replacement = agenda.value?.querySelector<HTMLElement>(
          `[data-testid="${trigger.dataset.testid}"][data-entry-id="${trigger.dataset.entryId}"]`,
        )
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

async function mark(entry: EntryPreview) {
  if (entry.done === null || pending.has(entry.id) || loading.value || failed.value) return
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
    refreshRevision.value++
  }
  finally {
    pending.delete(entry.id)
  }
}

watch([path, () => props.timeZone, () => props.revision, refreshRevision], load)
watch(() => props.timeZone, () => syncClock(false))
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
    data-testid="planner-calendar" class="grid h-full min-w-0 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] items-start gap-5"
    :class="{ 'gap-x-7 @min-[36rem]:grid-cols-[19.25rem_minmax(0,1fr)] @min-[36rem]:grid-rows-1': desktop }"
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
                class="calendar-date relative min-h-11 w-full min-w-0 justify-center rounded-lg p-0"
                :class="date.month === selected.month || !desktop ? 'text-highlighted' : 'text-muted'"
                @click="selectDay(date, true)" @keydown="navigate($event, date)"
              >{{ date.day }}</UButton>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div ref="agenda" :aria-busy="loading" data-testid="planner-calendar-agenda" class="flex h-full min-w-0 flex-col gap-4">
      <UAlert
        v-if="failed" title="Не удалось обновить календарь" color="error" variant="soft"
        :actions="[{ label: 'Повторить', onClick: load }]"
      />
      <p v-else-if="loading && !ready" role="status" class="text-sm text-muted">Загрузка…</p>
      <section v-if="overdueRows.length" class="shrink-0" data-testid="planner-calendar-overdue">
        <h3 class="text-sm font-medium text-error">Просрочено</h3>
        <ul class="divide-y divide-default border-b border-default">
          <PlannerDayRow
            v-for="row in overdueRows" :key="row.entry.id" :entry="row.entry" :context="row.context" :nested="row.nested"
            :when="calendarPeriod(row.entry, time)" :pending="pending.has(row.entry.id)" :locked="loading || failed"
            @open="emit('open', $event)" @mark="mark"
          />
        </ul>
      </section>
      <section v-if="ready" class="flex min-h-0 flex-1 flex-col" data-testid="planner-calendar-agenda-day" :data-date="day">
        <h3 class="mb-1 flex items-center text-sm font-semibold lg:min-h-11" :class="day === todayKey ? 'text-primary' : 'text-highlighted'">
          {{ dayHeading }}
        </h3>
        <PlannerDay
          :key="`${day}:${timeZone}`" :day="day" :time-zone="timeZone" :time="time" :bounds="bounds" :layout="dayLayout"
          :board-cards="boardCards" :children="undated" :pending="pending" :locked="loading || failed"
          @open="emit('open', $event)" @open-board-card="emit('openBoardCard', $event)"
          @mark="mark" @create="emit('create', $event)"
        />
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
