<script setup lang="ts">
import { parseDate } from '@internationalized/date'
import { entryTitle, type EntryPreview } from '#shared/planner'
import type { PlannerCalendarBoardTarget, PlannerCalendarItem } from '#shared/planner-calendar'
import { calendarLocale, calendarTime } from '~/utils/plannerCalendar'
import { layoutPlannerDay, plannerLineHeight, plannerMinutes, type PlannerHour } from '~/utils/plannerDay'
import { plannerPixels, plannerScale } from '~/utils/plannerScale'

const props = defineProps<{
  days: string[]
  timeZone: string
  today: string
  items: Map<string, PlannerCalendarItem[]>
  children: Map<string | null, EntryPreview[]>
  pending: ReadonlySet<string>
  locked: boolean
  dragging: boolean
}>()
const emit = defineEmits<{
  open: [id: string]
  openBoardCard: [target: PlannerCalendarBoardTarget]
  mark: [entry: EntryPreview]
  create: [period: PlannerHour]
}>()
const scroll = useTemplateRef('scroll')
const now = ref(Date.now())
let clockTimer: ReturnType<typeof setTimeout> | undefined
const time = computed(() => calendarTime(props.timeZone))
const scale = computed(() => plannerScale(props.days, props.timeZone))
const compact = computed(() => props.days.length > 1)
const dateLabel = new Intl.DateTimeFormat(calendarLocale, { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' })
const shortLabel = new Intl.DateTimeFormat(calendarLocale, { timeZone: 'UTC', weekday: 'short' })
const columns = computed(() => props.days.map((day) => {
  const date = parseDate(day)
  const dayScale = scale.value.days.get(day)!
  const items = props.items.get(day) ?? []
  const layout = layoutPlannerDay(items.filter(item => item.kind === 'entry'), day, props.timeZone, dayScale.bounds)
  const longLabel = dateLabel.format(date.toDate('UTC'))
  return {
    day, scale: dayScale, layout, boardCards: items.filter(item => item.kind === 'boardCard'),
    longLabel: longLabel.charAt(0).toUpperCase() + longLabel.slice(1),
    shortLabel: shortLabel.format(date.toDate('UTC')), dayNumber: date.day,
  }
}))
const undated = computed(() => (compact.value ? [] : columns.value[0]?.layout.events ?? []).flatMap(({ item, level }) => level === 1
  ? (props.children.get(item.entry.id) ?? []).map(entry => ({ entry, context: entryTitle(item.entry) })) : []))

function initialMinute() {
  const starts = columns.value.flatMap(({ layout, scale }) => layout.events.length ? [scale.topAt(layout.events[0]!.start)] : [])
  const first = Math.min(...starts)
  const current = scale.value.days.get(props.today)
  const currentMinute = current && now.value >= current.bounds.start && now.value < current.bounds.end
    ? current.topAt(plannerMinutes(now.value - current.bounds.start)) : undefined
  const morning = scale.value.labels.find(label => label.label === '09:00')?.top ?? 0
  const target = Number.isFinite(first) ? Math.max(0, first - 30) : currentMinute ?? morning
  return scale.value.labels.findLast(label => label.top <= target)?.top ?? 0
}

const focusMinute = ref(0)
function resetScroll() {
  focusMinute.value = initialMinute()
  if (scroll.value) scroll.value.scrollTop = plannerPixels(focusMinute.value)
}

function tick() {
  clearTimeout(clockTimer)
  now.value = Date.now()
  clockTimer = setTimeout(tick, 60_000 - (now.value % 60_000))
}

watch(() => `${props.days.join(',')}/${props.timeZone}`, resetScroll, { flush: 'post' })
onMounted(() => {
  tick()
  resetScroll()
  document.addEventListener('visibilitychange', tick)
})
onBeforeUnmount(() => {
  clearTimeout(clockTimer)
  document.removeEventListener('visibilitychange', tick)
})
</script>

<template>
  <div
    class="planner-grid flex min-h-0 min-w-0 flex-1 flex-col"
    :style="{ '--planner-columns': `3.125rem repeat(${Math.max(days.length, 1)}, minmax(0, 1fr))` }"
  >
    <div class="grid-header min-w-0 shrink-0" data-planner-header>
      <div class="grid-columns sticky top-0 z-10 grid border-b border-default bg-default">
        <h3
          v-for="(column, index) in columns" :key="column.day" :style="{ gridColumn: index + 2 }"
          :class="column.day === today ? 'bg-primary/4 text-primary' : 'text-highlighted'"
          :aria-label="column.longLabel" :aria-current="column.day === today ? 'date' : undefined"
          class="flex min-w-0 items-baseline gap-1 px-1 py-1 text-sm font-semibold"
        >
          <template v-if="compact">
            <span class="text-xs font-normal">{{ column.shortLabel }}</span> {{ column.dayNumber }}
          </template>
          <template v-else>{{ column.longLabel }}</template>
        </h3>
      </div>
      <PlannerAllDay
        :columns="columns" :time="time" :today="today" :children="children" :pending="pending"
        :locked="locked" :dragging="dragging" @open="emit('open', $event)"
        @mark="emit('mark', $event)" @open-board-card="emit('openBoardCard', $event)"
      />
    </div>
    <div
      ref="scroll" role="region" aria-label="Расписание по часам" data-testid="planner-day-grid" data-planner-scroll
      class="grid-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain"
    >
      <div class="grid-columns relative grid" :style="{ height: `${plannerPixels(scale.minutes) + plannerLineHeight}px` }">
        <div class="pointer-events-none absolute inset-x-0 inset-y-0" aria-hidden="true">
          <div
            v-for="{ label, top } in scale.labels" :key="top" class="grid-hour absolute inset-x-0 border-t border-default text-xs text-muted tabular-nums"
            :style="{ top: `${plannerPixels(top)}px` }"
          >{{ label }}</div>
        </div>
        <PlannerDay
          v-for="(column, index) in columns" :key="`${column.day}/${timeZone}`" :day="column.day"
          :style="{ gridColumn: index + 2 }"
          :scale="column.scale" :time="time" :events="column.layout.events"
          :compact="compact" :today="column.day === today" :now="now" :initial-minute="focusMinute"
          :locked="locked" :pending="pending" @open="emit('open', $event)" @mark="emit('mark', $event)"
          @create="emit('create', $event)"
        />
      </div>
    </div>
    <ul v-if="undated.length" class="ms-[3.125rem] shrink-0 divide-y divide-default">
      <PlannerDayRow
        v-for="row in undated" :key="row.entry.id" :entry="row.entry" :context="row.context"
        :pending="pending.has(row.entry.id)" :locked="locked"
        @open="emit('open', $event)" @mark="emit('mark', $event)"
      />
    </ul>
  </div>
</template>

<style scoped>
.grid-header, .grid-scroll {
  scrollbar-gutter: stable;
}

.grid-header {
  max-height: min(42%, 18rem);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.grid-columns {
  grid-template-columns: var(--planner-columns);
}

.grid-hour {
  padding-block-start: 1px;
}
</style>
