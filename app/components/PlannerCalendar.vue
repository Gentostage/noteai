<script setup lang="ts">
import type { PlannerCalendarBoardTarget } from '#shared/planner-calendar'
import type { PlannerHour } from '~/utils/plannerDay'

const props = defineProps<{ day: string, week: boolean, timeZone: string, desktop: boolean, revision: number }>()
const emit = defineEmits<{
  'update:day': [day: string]
  'open': [id: string]
  'openBoardCard': [target: PlannerCalendarBoardTarget]
  'changed': []
  'create': [period: PlannerHour]
}>()
const root = useTemplateRef('root')
const width = ref(0)
const month = computed(() => props.desktop && (!width.value || width.value >= (props.week ? 216 + 24 + 50 + 7 * 88 : 580)))
const {
  days, todayKey, shown, markedDays, children, pending, ready, loading, failed,
  locked, undated, dragging, load, mark,
} = usePlannerCalendar(props, root, () => emit('changed'), day => emit('update:day', day))

let observer: ResizeObserver | undefined
onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    if (entry?.contentRect.width) width.value = entry.contentRect.width
  })
  observer.observe(root.value!)
})
onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <div
    ref="root" data-testid="planner-calendar" class="calendar h-full min-w-0" :class="{ 'calendar-month': month }"
    :data-dragging="dragging || undefined"
  >
    <PlannerDateStrip
      :day="day" :month="month" :desktop="desktop" :today="todayKey" :marked-days="markedDays" :days="days"
      @select="emit('update:day', $event)"
    />
    <div :aria-busy="loading" data-testid="planner-calendar-agenda" class="agenda flex min-h-0 min-w-0 flex-col">
      <UAlert
        v-if="failed" title="Не удалось обновить календарь" color="error" variant="soft"
        :actions="[{ label: 'Повторить', onClick: () => load() }]"
      />
      <p v-else-if="loading && !ready" role="status" class="text-sm text-muted">Загрузка…</p>
      <PlannerOverdue
        v-if="shown?.snapshot.overdue.length" :snapshot="shown.snapshot" :children="children" :time-zone="timeZone"
        :pending="pending" :locked="locked" @mark="mark" @open="emit('open', $event)" @changed="emit('changed')"
      />
      <section v-if="ready && shown" class="flex min-h-0 flex-1 flex-col" data-testid="planner-calendar-agenda-day" :data-date="day">
        <PlannerGrid
          :days="days" :time-zone="timeZone" :today="todayKey" :items="shown.items"
          :children="children" :pending="pending" :locked="locked" :dragging="dragging"
          @open="emit('open', $event)" @open-board-card="emit('openBoardCard', $event)"
          @mark="mark" @create="emit('create', $event)"
        />
      </section>
    </div>
    <PlannerUndated
      v-if="ready" :docked="!month" :page="undated" :locked="locked" @open="emit('open', $event)" @more="load(true)"
    />
  </div>
</template>

<style scoped>
.calendar {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  row-gap: 4px;
}

.calendar-month {
  grid-template-rows: auto minmax(0, 1fr);
  grid-template-columns: 216px minmax(0, 1fr);
  column-gap: 24px;
}

.calendar-month .agenda {
  grid-row: 1 / -1;
  grid-column: 2;
}
</style>
