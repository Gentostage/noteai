<script setup lang="ts">
import type { EntryPreview } from '#shared/planner'
import { plannerSlotPreview } from '~/composables/usePlannerArrange'
import { plannerMinutes, type PlannerDayEventLayout, type PlannerHour } from '~/utils/plannerDay'
import { plannerPeriodRect, plannerPixels, type PlannerDayScale } from '~/utils/plannerScale'

const props = defineProps<{
  day: string
  scale: PlannerDayScale
  time: Intl.DateTimeFormat
  events: PlannerDayEventLayout[]
  compact: boolean
  today: boolean
  now: number
  initialMinute: number
  locked: boolean
  pending: ReadonlySet<string>
}>()
const emit = defineEmits<{
  open: [id: string]
  mark: [entry: EntryPreview]
  create: [period: PlannerHour]
}>()
const column = useTemplateRef('column')
const slotIndex = ref<number | null>(null)
const initialIndex = computed(() => Math.max(0, props.scale.slots.findLastIndex(slot => slot.top <= props.initialMinute)))
const nowMinute = computed(() => props.today && props.now >= props.scale.bounds.start && props.now < props.scale.bounds.end
  ? props.scale.topAt(plannerMinutes(props.now - props.scale.bounds.start)) : null)
const slotPreview = inject(plannerSlotPreview)
const dropRect = computed(() => slotPreview?.value && plannerPeriodRect(props.scale, slotPreview.value))

function navigate(event: KeyboardEvent, index: number) {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  let next: number
  switch (event.key) {
    case 'ArrowUp': next = index - 1; break
    case 'ArrowDown': next = index + 1; break
    case 'Home': next = 0; break
    case 'End': next = props.scale.slots.length - 1; break
    default: return
  }
  event.preventDefault()
  const bounded = Math.min(Math.max(0, next), props.scale.slots.length - 1)
  column.value?.querySelector<HTMLElement>(`[data-slot-index="${bounded}"]`)?.focus()
}

function create(event: MouseEvent, { startAt, endAt }: PlannerHour) {
  (event.currentTarget as HTMLButtonElement).focus({ preventScroll: true })
  emit('create', { startAt, endAt })
}

function trackStyle({ top, duration }: { top: number, duration: number }) {
  return { top: `${plannerPixels(top)}px`, height: `${plannerPixels(duration)}px` }
}
</script>

<template>
  <div ref="column" class="day-column relative min-w-0 border-s border-default" :class="{ 'bg-primary/4': today }">
    <div
      v-for="gap in scale.gaps" :key="gap.top" aria-hidden="true"
      class="day-gap absolute inset-x-0" :style="trackStyle(gap)"
    />
    <button
      v-for="(slot, index) in scale.slots" :key="slot.startAt" type="button" class="day-slot absolute inset-x-0 text-start"
      data-testid="planner-day-slot" :data-slot-index="index" :data-start-at="slot.startAt" :data-end-at="slot.endAt"
      :data-planner-slot="slot.startAt" :data-minutes="slot.duration" :data-day="day"
      :tabindex="(slotIndex ?? initialIndex) === index ? 0 : -1" :style="trackStyle(slot)"
      :aria-label="`Добавить запись, ${slot.label}${slot.offsetLabel ? `, ${slot.offsetLabel}` : ''}`"
      @focus="slotIndex = index" @click="create($event, slot)" @keydown="navigate($event, index)"
    >
      <small v-if="slot.offsetLabel" class="absolute end-1 top-0 text-xs text-muted" aria-hidden="true">{{ slot.offsetLabel }}</small>
    </button>
    <div class="pointer-events-none absolute inset-0">
      <PlannerDayEvent
        v-for="event in events" :key="event.item.entry.id" :event="event"
        :day="day" :time="time" :scale="scale" :compact-column="compact" :pending="pending" :locked="locked"
        @open="emit('open', $event)" @mark="emit('mark', $event)"
      />
    </div>
    <span
      v-if="nowMinute !== null" class="day-now pointer-events-none absolute inset-x-0 z-3" role="img"
      data-testid="planner-day-now" :aria-label="`Текущее время, ${time.format(now)}`"
      :style="{ top: `${plannerPixels(nowMinute)}px` }"
    />
    <div
      v-if="dropRect" aria-hidden="true" data-planner-drop-preview :data-day="day"
      class="day-drop-preview pointer-events-none absolute inset-x-0 z-4"
      :style="{ top: `${dropRect.top}px`, height: `${dropRect.height}px` }"
    />
  </div>
</template>

<style scoped>
.day-slot:hover {
  background-color: var(--ui-bg-elevated);
}

.day-slot:focus-visible {
  z-index: 1;
  outline-offset: -2px;
}

.day-gap {
  background: repeating-linear-gradient(
    -45deg,
    transparent 0 4px,
    color-mix(in srgb, var(--ui-border) 45%, transparent) 4px 5px
  );
}

.day-now {
  border-top: 1.5px solid var(--ui-error);
}

.day-drop-preview {
  border-radius: 6px;
  box-shadow: inset 0 0 0 2px var(--ui-primary);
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
</style>
