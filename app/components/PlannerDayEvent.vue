<script setup lang="ts">
import { entryTitle, type EntryPreview } from '#shared/planner'
import { calendarPeriod } from '~/utils/plannerCalendar'
import { plannerHourHeight, plannerLineHeight, type PlannerDayEventLayout } from '~/utils/plannerDay'

const props = defineProps<{
  event: PlannerDayEventLayout
  day: string
  time: Intl.DateTimeFormat
  origin?: number
  locked: boolean
  pending: ReadonlySet<string>
}>()
const emit = defineEmits<{ open: [id: string], mark: [entry: EntryPreview] }>()
const { vChatRow, vChatNumber } = useChatHighlights()
const entry = computed(() => props.event.item.entry)
const title = computed(() => entryTitle(entry.value))
const context = computed(() => props.event.item.contextLabel)
const period = computed(() => calendarPeriod(entry.value, props.time, props.day))
const timeLabel = computed(() => {
  const { startAt, endAt } = entry.value
  if (!startAt || !endAt || props.event.point) return period.value
  const minutes = Math.round((Date.parse(endAt) - Date.parse(startAt)) / 60_000)
  // Для продолжения используется полная подпись периода, включая даты.
  if (!minutes || Math.abs(minutes - props.event.duration) > 0.5) return period.value
  const hours = Math.floor(minutes / 60)
  const duration = [hours ? `${hours} ч` : '', minutes % 60 ? `${minutes % 60} мин` : ''].filter(Boolean).join(' ')
  return `${props.time.format(new Date(startAt))}, ${duration}`
})
const progress = computed(() => entry.value.taskCount ? `${entry.value.doneCount} из ${entry.value.taskCount}` : '')
const details = computed(() => [title.value, context.value, period.value, progress.value && `выполнено подзаписей ${progress.value}`]
  .filter(Boolean).join(', '))
const checkboxUi = {
  ...plannerCheck,
  root: 'pointer-events-auto shrink-0 self-start',
  container: 'h-[22px] w-6 justify-center',
  base: `${plannerCheck.base} h-[22px] w-6 min-h-0 min-w-0`,
}
const compact = computed(() => props.event.duration * plannerHourHeight / 60 < 36)
const style = computed(() => {
  const { start, duration, column, columns, point } = props.event
  return {
    top: `${(start - (props.origin ?? 0)) * plannerHourHeight / 60}px`,
    height: `${point ? plannerLineHeight : duration * plannerHourHeight / 60}px`,
    insetInlineStart: `${100 * column / columns}%`,
    width: `calc(${100 / columns}% - min(3px, ${20 / columns}%))`,
  }
})

function open(click: MouseEvent) {
  (click.currentTarget as HTMLButtonElement).focus({ preventScroll: true })
  emit('open', entry.value.id)
}
</script>

<template>
  <div
    v-chat-row="entry"
    data-testid="planner-day-event" :data-entry-id="entry.id" :data-parent-id="entry.parentId ?? undefined"
    :data-kind="event.point ? 'point' : 'interval'" :data-level="event.level"
    class="day-event" :style="style"
  >
    <div
      class="day-event-card" :class="{ 'day-event-compact': compact, 'day-event-parent': event.children.length }"
      :style="{ minHeight: `${plannerLineHeight}px` }"
    >
      <div class="day-event-controls">
        <UCheckbox
          v-if="entry.done !== null" :aria-label="title" :model-value="entry.done"
          :aria-disabled="pending.has(entry.id) || locked" :aria-busy="pending.has(entry.id)" :ui="checkboxUi"
          data-testid="planner-calendar-mark" :data-entry-id="entry.id" @update:model-value="emit('mark', entry)"
        />
        <button
          type="button" data-testid="planner-calendar-entry" :data-entry-id="entry.id" :data-open-entry="entry.id"
          :aria-label="details" :title="details" class="day-event-open" @click="open"
        >
          <strong :class="{ 'text-muted line-through': entry.done }">{{ title }}</strong>
          <span class="day-event-meta" aria-hidden="true">
            <span v-if="timeLabel">{{ timeLabel }}</span>
            <span v-if="context && origin === undefined && !compact">{{ context }}</span>
            <span v-if="progress" v-chat-number="{ snapshot: entry, value: progress, target: 'planner' }">{{ progress }}</span>
          </span>
        </button>
      </div>
    </div>
    <div v-if="event.children.length" class="day-event-children">
      <PlannerDayEvent
        v-for="child in event.children" :key="child.item.entry.id" :event="child" :origin="event.start"
        :day="day" :time="time" :locked="locked" :pending="pending" @open="emit('open', $event)" @mark="emit('mark', $event)"
      />
    </div>
  </div>
</template>

<style scoped>
.day-event {
  position: absolute;
  border-inline-start: 3px solid var(--ui-primary);
  border-radius: 6px;
  background-color: color-mix(in srgb, var(--ui-primary) 16%, var(--ui-bg));
}

.day-event:focus-within {
  z-index: 2;
}

.day-event-card {
  display: flex;
  height: 100%;
}

.day-event-children {
  position: absolute;
  inset: 0 2px 0 40%;
}

.day-event-children :deep(.day-event) {
  border-block: 2px solid transparent;
  border-inline-start: none;
  background-color: var(--ui-bg);
  background-clip: padding-box;
}

.day-event-controls {
  display: flex;
  width: 100%;
  min-width: 0;
  height: 100%;
}

.day-event-open {
  display: flex;
  min-block-size: 0;
  min-inline-size: 0;
  flex: 1;
  flex-direction: column;
  justify-content: flex-start;
  align-items: flex-start;
  padding: 4px 7px;
  overflow: hidden;
  border-radius: 4px;
  color: var(--ui-text-highlighted);
  font-size: 13px;
  line-height: 16px;
  text-align: start;
  pointer-events: auto;
}

.day-event-parent .day-event-open {
  padding-inline-end: 60%;
}

.day-event-open:hover {
  background-color: color-mix(in srgb, var(--ui-primary) 8%, transparent);
}

.day-event-compact .day-event-open {
  flex-direction: row;
  align-items: center;
  gap: 4px;
  padding-block: 0;
}

.day-event-open strong {
  max-width: 100%;
  font-weight: 500;
}

.day-event-meta, .day-event-open .text-muted {
  color: color-mix(in srgb, var(--ui-text-muted) 70%, var(--ui-text));
}

.day-event-meta {
  display: flex;
  max-width: 100%;
  gap: 6px;
  overflow: hidden;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.day-event-compact .day-event-meta {
  flex-shrink: 0;
  max-width: 48%;
}

.day-event-open strong, .day-event-meta span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
