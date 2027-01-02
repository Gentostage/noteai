<script setup lang="ts">
import { entryTitle, type EntryPreview } from '#shared/planner'
import type { PlannerCalendarBoardCard, PlannerCalendarBoardTarget, PlannerCalendarEntry, PlannerCalendarItem } from '#shared/planner-calendar'
import { calendarPeriod } from '~/utils/plannerCalendar'
import type { layoutPlannerDay } from '~/utils/plannerDay'

const props = defineProps<{
  columns: { day: string, layout: ReturnType<typeof layoutPlannerDay>, boardCards: PlannerCalendarBoardCard[] }[]
  time: Intl.DateTimeFormat
  today: string
  children: Map<string | null, EntryPreview[]>
  pending: ReadonlySet<string>
  locked: boolean
  dragging: boolean
}>()
const emit = defineEmits<{
  open: [id: string]
  openBoardCard: [target: PlannerCalendarBoardTarget]
  mark: [entry: EntryPreview]
}>()
const { vChatRow } = useChatHighlights()
const single = computed(() => props.columns.length === 1 ? props.columns[0] : undefined)
const rows = computed(() => {
  const column = single.value
  if (!column) return []
  return column.layout.allDay.flatMap(item => [
    {
      entry: item.entry, context: item.contextLabel, nested: false,
      when: calendarPeriod(item.entry, props.time, column.day),
    },
    ...(column.layout.allDayChildren.get(item.entry.id) ?? []).map(({ entry }) => ({
      entry, context: null, nested: true, when: calendarPeriod(entry, props.time, column.day),
    })),
    ...(props.children.get(item.entry.id) ?? []).map(entry => ({ entry, context: null, nested: true, when: '' })),
  ])
})
const compact = computed(() => {
  if (single.value) return []
  const spans = new Map<string, { first: number, last: number, item: PlannerCalendarItem }>()
  for (const [index, column] of props.columns.entries()) {
    const entries = column.layout.allDay.flatMap(item => [item, ...column.layout.allDayChildren.get(item.entry.id) ?? []])
    for (const item of [...entries, ...column.boardCards]) {
      const id = item.kind === 'entry' ? item.entry.id : item.cardId
      const existing = spans.get(id)
      if (existing) existing.last = index
      else spans.set(id, { first: index, last: index, item })
    }
  }
  return [...spans].map(([id, span]) => ({
    ...span, id, column: `${span.first + 2} / ${span.last + 3}`,
  }))
})
const visible = computed(() => props.dragging || rows.value.length > 0 || compact.value.length > 0 || !!single.value?.boardCards.length)

function open(event: MouseEvent, item: PlannerCalendarEntry) {
  (event.currentTarget as HTMLButtonElement).focus({ preventScroll: true })
  emit('open', item.entry.id)
}
</script>

<template>
  <section
    aria-label="Весь день" data-testid="planner-day-all-day"
    class="all-day relative grid min-w-0 shrink-0 gap-y-0.5 border-b border-default pb-0.5"
    :class="{ 'all-day-visible': visible }"
  >
    <span v-if="visible" aria-hidden="true" class="absolute start-0 top-1 w-11 text-xs leading-3 text-muted">Весь день</span>
    <div
      v-for="({ day }, index) in columns" :key="day"
      class="all-day-cell absolute inset-0 border-s border-default" :class="{ 'bg-primary/4': day === today }"
      :style="{ gridColumn: `${index + 2} / span 1` }" data-planner-drop="allDay" :data-day="day"
    />
    <ul v-if="single && (rows.length || single.boardCards.length)" class="relative col-start-2 min-w-0 divide-y divide-default">
      <PlannerDayRow
        v-for="row in rows" :key="row.entry.id" :entry="row.entry" :context="row.context" :nested="row.nested"
        :when="row.when" :pending="pending.has(row.entry.id)" :locked="locked" class="all-day-row"
        @open="emit('open', $event)" @mark="emit('mark', $event)"
      />
      <li v-for="{ boardId, cardId, title, boardTitle } in single.boardCards" :key="cardId" class="min-w-0">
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
    <template v-for="{ id, column, item } in compact" :key="id">
      <button
        v-if="item.kind === 'entry'" v-chat-row="item.entry" type="button"
        data-testid="planner-calendar-entry" :data-entry-id="id" :data-open-entry="id" :data-planner-entry="id"
        :class="{ 'text-muted line-through': item.entry.done, 'all-day-important': item.entry.important }"
        :style="{ gridColumn: column }" :title="entryTitle(item.entry)"
        class="all-day-chip relative mx-0.5 min-w-0 cursor-grab truncate rounded-md bg-elevated px-1.5 py-0.5 text-start text-xs"
        @click="open($event, item)"
      >
        <UIcon v-if="item.entry.important" name="i-lucide-flag" role="img" aria-label="Важное" class="me-1 inline-block size-3 align-middle text-warning" />
        {{ entryTitle(item.entry) }}
      </button>
      <button
        v-else type="button" data-testid="planner-calendar-board-card" :data-entry-id="id" :style="{ gridColumn: column }"
        :title="`${item.title}, ${item.boardTitle}`" class="all-day-chip relative mx-0.5 min-w-0 truncate rounded-md bg-elevated px-1.5 py-0.5 text-start text-xs"
        @click="emit('openBoardCard', { boardId: item.boardId, cardId: item.cardId })"
      >
        <UIcon name="i-lucide-kanban" aria-hidden="true" class="me-1 inline-block size-3 align-middle text-muted" />
        {{ item.title }} <span class="sr-only">{{ item.boardTitle }}</span>
      </button>
    </template>
  </section>
</template>

<style scoped>
.all-day {
  min-height: 32px;
  grid-template-columns: var(--planner-columns);
  grid-auto-flow: row dense;
}

.all-day:not(.all-day-visible) .all-day-cell {
  visibility: hidden;
}

.all-day-row :deep([data-open-entry]) {
  font-size: 16px;
}

.all-day-chip {
  touch-action: pan-y;
}

@media (min-width: 821px) and (pointer: fine) {
  .all-day-chip {
    min-block-size: 26px;
  }
}

.all-day-important {
  border-inline-start: 2px solid var(--ui-warning);
}
</style>
