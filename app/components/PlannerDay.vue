<script setup lang="ts">
import { entryTitle, type EntryPreview } from '#shared/planner'
import type { PlannerCalendarBoardCard, PlannerCalendarBoardTarget } from '#shared/planner-calendar'
import { calendarPeriod } from '~/utils/plannerCalendar'
import { plannerDaySlots, plannerHourHeight, plannerLineHeight, plannerMinutes, type layoutPlannerDay, type plannerDayBounds, type PlannerHour } from '~/utils/plannerDay'

const props = defineProps<{
  day: string
  timeZone: string
  time: Intl.DateTimeFormat
  bounds: ReturnType<typeof plannerDayBounds>
  layout: ReturnType<typeof layoutPlannerDay>
  boardCards: PlannerCalendarBoardCard[]
  children: Map<string | null, EntryPreview[]>
  locked: boolean
  pending: ReadonlySet<string>
}>()
const emit = defineEmits<{
  open: [id: string]
  openBoardCard: [target: PlannerCalendarBoardTarget]
  mark: [entry: EntryPreview]
  create: [period: PlannerHour]
}>()
const scroll = useTemplateRef('scroll')
const slotIndex = ref(0)
const now = ref(Date.now())
let clockTimer: ReturnType<typeof setTimeout> | undefined
const slots = computed(() => plannerDaySlots(props.bounds, props.timeZone))
const nowMinute = computed(() => now.value >= props.bounds.start && now.value < props.bounds.end
  ? plannerMinutes(now.value - props.bounds.start) : null)
const allDay = computed(() => props.layout.allDay.flatMap(item => [
  {
    entry: item.entry, context: item.contextLabel, nested: false,
    when: calendarPeriod(item.entry, props.time, props.day) || (nowMinute.value === null ? '' : 'Сегодня'),
  },
  ...(props.layout.allDayChildren.get(item.entry.id) ?? []).map(({ entry }) => ({
    entry, context: null, nested: true, when: calendarPeriod(entry, props.time, props.day),
  })),
  ...(props.children.get(item.entry.id) ?? []).map(entry => ({ entry, context: null, nested: true, when: '' })),
]))
const undated = computed(() => props.layout.events.flatMap(({ item, level }) => level === 1
  ? (props.children.get(item.entry.id) ?? []).map(entry => ({ entry, context: entryTitle(item.entry) })) : []))

function tick() {
  clearTimeout(clockTimer)
  now.value = Date.now()
  clockTimer = setTimeout(tick, 60_000 - (now.value % 60_000))
}

function navigate(event: KeyboardEvent, index: number) {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  let next: number
  switch (event.key) {
    case 'ArrowUp': next = index - 1; break
    case 'ArrowDown': next = index + 1; break
    case 'Home': next = 0; break
    case 'End': next = slots.value.length - 1; break
    default: return
  }
  event.preventDefault()
  const bounded = Math.min(Math.max(0, next), slots.value.length - 1)
  scroll.value?.querySelector<HTMLElement>(`[data-slot-index="${bounded}"]`)?.focus()
}

function create(event: MouseEvent, { startAt, endAt }: PlannerHour) {
  (event.currentTarget as HTMLButtonElement).focus({ preventScroll: true })
  emit('create', { startAt, endAt })
}

onMounted(() => {
  tick()
  document.addEventListener('visibilitychange', tick)
  const first = props.layout.events[0]?.start
  const defaultMinute = slots.value.find(slot => slot.label === '09:00')?.start ?? 0
  const target = first === undefined ? (nowMinute.value ?? defaultMinute) : Math.max(0, first - 30)
  const index = slots.value.findLastIndex(slot => slot.start <= target)
  slotIndex.value = Math.max(0, index)
  if (scroll.value) scroll.value.scrollTop = (slots.value[slotIndex.value]?.start ?? 0) * plannerHourHeight / 60
})
onBeforeUnmount(() => {
  clearTimeout(clockTimer)
  document.removeEventListener('visibilitychange', tick)
})
</script>

<template>
  <section
    v-if="allDay.length || boardCards.length" aria-label="Весь день" data-testid="planner-day-all-day"
    class="day-all-day min-w-0 shrink-0"
  >
    <ul class="min-w-0 divide-y divide-default">
      <PlannerDayRow
        v-for="row in allDay" :key="row.entry.id" :entry="row.entry" :context="row.context" :nested="row.nested"
        :when="row.when" :pending="pending.has(row.entry.id)" :locked="locked" class="day-entry"
        @open="emit('open', $event)" @mark="emit('mark', $event)"
      />
      <li v-for="{ boardId, cardId, title, boardTitle } in boardCards" :key="cardId" class="min-w-0">
        <button
          type="button" class="flex min-h-11 w-full min-w-0 items-start gap-[13px] rounded-lg py-2.5 text-start hover:bg-elevated"
          data-testid="planner-calendar-board-card" :data-entry-id="cardId" @click="emit('openBoardCard', { boardId, cardId })"
        >
          <UIcon name="i-lucide-kanban" aria-hidden="true" class="mt-1 size-[18px] shrink-0 text-muted" />
          <span class="min-w-0 wrap-anywhere">
            <InlineText :text="title" class="text-highlighted" />
            <InlineText :text="boardTitle" class="block text-xs text-muted" />
          </span>
        </button>
      </li>
    </ul>
  </section>
  <div ref="scroll" role="region" aria-label="Расписание по часам" data-testid="planner-day-grid" class="min-h-48 flex-1 overflow-y-auto overscroll-contain">
    <div class="relative" :style="{ paddingBottom: `${plannerLineHeight}px` }">
      <button
        v-for="(slot, index) in slots" :key="slot.startAt" type="button" class="day-slot grid w-full text-start"
        data-testid="planner-day-slot" :data-slot-index="index" :data-start-at="slot.startAt" :data-end-at="slot.endAt"
        :tabindex="slotIndex === index ? 0 : -1" :style="{ height: `${slot.duration * plannerHourHeight / 60}px` }"
        :aria-label="`Добавить запись, ${slot.label}${slot.offsetLabel ? `, ${slot.offsetLabel}` : ''}`"
        @focus="slotIndex = index" @click="create($event, slot)" @keydown="navigate($event, index)"
      >
        <span class="day-slot-label" aria-hidden="true">
          {{ slot.label }}<small v-if="slot.offsetLabel" class="block">{{ slot.offsetLabel }}</small>
        </span>
        <span class="day-slot-fill" aria-hidden="true" />
      </button>
      <div class="day-events pointer-events-none absolute inset-y-0 end-0">
        <PlannerDayEvent
          v-for="event in layout.events" :key="event.item.entry.id" :event="event"
          :day="day" :time="time" :pending="pending" :locked="locked"
          @open="emit('open', $event)" @mark="emit('mark', $event)"
        />
      </div>
      <span
        v-if="nowMinute !== null" class="day-now pointer-events-none absolute end-0 z-3" role="img"
        data-testid="planner-day-now" :aria-label="`Текущее время, ${time.format(now)}`"
        :style="{ top: `${nowMinute * plannerHourHeight / 60}px` }"
      />
    </div>
  </div>
  <ul v-if="undated.length" class="day-undated shrink-0 divide-y divide-default">
    <PlannerDayRow
      v-for="row in undated" :key="row.entry.id" :entry="row.entry" :context="row.context"
      :pending="pending.has(row.entry.id)" :locked="locked"
      @open="emit('open', $event)" @mark="emit('mark', $event)"
    />
  </ul>
</template>

<style scoped>
.day-all-day :deep(.day-entry > :first-child) {
  margin-inline-start: -13px;
}

.day-all-day :deep([data-open-entry]) {
  padding-inline-end: 0;
  font-size: 16px;
}

.day-slot {
  grid-template-columns: 3.125rem minmax(0, 1fr);
  min-block-size: 0;
  border-top: 1px solid var(--ui-border);
}

.day-slot-label {
  overflow: hidden;
  padding-block-start: 2px;
  color: var(--ui-text-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  line-height: 14px;
}

.day-slot:hover .day-slot-fill {
  background-color: var(--ui-bg-elevated);
}

.day-events {
  inset-inline-start: 3.125rem;
}

.day-now {
  inset-inline-start: calc(3.125rem - 4px);
  border-top: 1.5px solid var(--ui-error);
}

.day-now::before {
  position: absolute;
  inset-block-start: -4px;
  inset-inline-start: -2px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background-color: var(--ui-error);
  content: '';
}

.day-undated {
  margin-inline-start: 3.125rem;
}
</style>
