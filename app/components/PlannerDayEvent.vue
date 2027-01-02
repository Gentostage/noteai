<script setup lang="ts">
import { entryTitle, type EntryPreview } from '#shared/planner'
import { calendarPeriod } from '~/utils/plannerCalendar'
import { plannerLineHeight, type PlannerDayEventLayout } from '~/utils/plannerDay'
import { plannerPixels, type PlannerDayScale } from '~/utils/plannerScale'

const props = defineProps<{
  event: PlannerDayEventLayout
  day: string
  time: Intl.DateTimeFormat
  scale: PlannerDayScale
  compactColumn: boolean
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
const offset = computed(() => props.scale.slots.findLast(slot => slot.start <= props.event.start)?.offsetLabel)
const timeLabel = computed(() => {
  const { startAt, endAt } = entry.value
  if (props.compactColumn || !startAt || !endAt || props.event.point) return period.value
  const minutes = Math.round((Date.parse(endAt) - Date.parse(startAt)) / 60_000)
  // Для продолжения используется полная подпись периода, включая даты.
  if (!minutes || Math.abs(minutes - props.event.duration) > 0.5) return period.value
  const hours = Math.floor(minutes / 60)
  const duration = [hours ? `${hours} ч` : '', minutes % 60 ? `${minutes % 60} мин` : ''].filter(Boolean).join(' ')
  return `${props.time.format(new Date(startAt))}, ${duration}`
})
const progress = computed(() => entry.value.taskCount ? `${entry.value.doneCount} из ${entry.value.taskCount}` : '')
const details = computed(() => [title.value, context.value, period.value, offset.value, progress.value && `выполнено подзаписей ${progress.value}`]
  .filter(Boolean).join(', '))
const checkboxUi = {
  ...plannerCheck,
  root: 'pointer-events-auto shrink-0 self-start',
  container: 'h-[22px] w-6 justify-center',
  base: `${plannerCheck.base} h-[22px] w-6 min-h-0 min-w-0`,
}
const top = computed(() => props.scale.topAt(props.event.start))
const height = computed(() => props.event.point ? plannerLineHeight
  : plannerPixels(props.scale.topAt(props.event.start + props.event.duration, 'end') - top.value))
const short = computed(() => height.value < 36)
const visibleStart = computed(() => new Date(Math.round(props.scale.bounds.start + props.event.start * 60_000)).toISOString())
const resizable = computed(() => !props.event.point && !!entry.value.endAt && Date.parse(entry.value.endAt) <= props.scale.bounds.end)
const style = computed(() => {
  const { column, columns } = props.event
  return {
    top: `${plannerPixels(top.value - (props.origin ?? 0))}px`,
    height: `${height.value}px`,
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
    :data-planner-entry="entry.id" :data-planner-visible-start="visibleStart" :data-planner-visible-minutes="event.duration"
    :data-kind="event.point ? 'point' : 'interval'" :data-level="event.level"
    class="day-event" :class="{ 'day-event-important': entry.important }" :style="style"
  >
    <div
      class="day-event-card"
      :class="{ 'day-event-short': short, 'day-event-narrow': compactColumn, 'day-event-parent': event.children.length }"
      :style="{ minHeight: `${plannerLineHeight}px` }"
    >
      <div class="day-event-controls">
        <UCheckbox
          v-if="entry.done !== null && !compactColumn" :aria-label="title" :model-value="entry.done"
          :aria-disabled="pending.has(entry.id) || locked" :aria-busy="pending.has(entry.id)" :ui="checkboxUi"
          data-testid="planner-calendar-mark" :data-entry-id="entry.id" @update:model-value="emit('mark', entry)"
        />
        <button
          type="button" data-testid="planner-calendar-entry" :data-entry-id="entry.id" :data-open-entry="entry.id"
          :aria-label="details" :title="details" class="day-event-open" @click="open"
        >
          <strong :class="{ 'text-muted line-through': entry.done, 'day-event-wrap': height >= 60 }">
            <UIcon v-if="entry.important" name="i-lucide-flag" role="img" aria-label="Важное" class="me-1 inline-block size-3 align-middle text-warning" />
            {{ title }}
          </strong>
          <span class="day-event-meta" aria-hidden="true">
            <span v-if="timeLabel">{{ timeLabel }}{{ offset ? ` ${offset}` : '' }}</span>
            <span v-if="context && origin === undefined && !short && !compactColumn">{{ context }}</span>
            <span v-if="progress && !compactColumn" v-chat-number="{ snapshot: entry, value: progress, target: 'planner' }">{{ progress }}</span>
          </span>
          <span v-if="resizable" data-resize class="day-event-resize" aria-hidden="true" />
        </button>
      </div>
    </div>
    <div v-if="event.children.length" class="day-event-children">
      <PlannerDayEvent
        v-for="child in event.children" :key="child.item.entry.id" :event="child" :origin="top"
        :day="day" :time="time" :scale="scale" :compact-column="compactColumn" :locked="locked" :pending="pending"
        @open="emit('open', $event)" @mark="emit('mark', $event)"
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

.day-event-important {
  border-inline-start-color: var(--ui-warning);
}

.day-event-resize {
  position: absolute;
  inset: auto 0 0;
  height: min(8px, 30%);
  cursor: ns-resize;
  pointer-events: auto;
  touch-action: pan-y;
}

.day-event-resize::after {
  position: absolute;
  inset: auto 30% 2px;
  height: 2px;
  border-radius: 100px;
  background-color: var(--ui-primary);
  opacity: 0;
  content: '';
}

.day-event-open:hover .day-event-resize::after {
  opacity: 0.6;
}

@media (hover: none) {
  .day-event-resize::after {
    opacity: 0.6;
  }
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
  cursor: grab;
  pointer-events: auto;
  touch-action: pan-y;
}

.day-event-parent .day-event-open {
  padding-inline-end: 60%;
}

.day-event-open:hover {
  background-color: color-mix(in srgb, var(--ui-primary) 8%, transparent);
}

.day-event-short:not(.day-event-narrow) .day-event-open {
  flex-direction: row;
  align-items: center;
  gap: 4px;
  padding-block: 0;
}

.day-event-narrow .day-event-open {
  padding-inline: 4px;
}

.day-event-narrow.day-event-short .day-event-meta {
  display: none;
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

.day-event-short .day-event-meta {
  flex-shrink: 0;
  max-width: 48%;
}

.day-event-open strong, .day-event-meta span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.day-event-open .day-event-wrap {
  display: -webkit-box;
  overflow-wrap: anywhere;
  white-space: normal;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.day-event-meta span + span::before {
  content: '· ';
}
</style>
