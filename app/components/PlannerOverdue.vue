<script setup lang="ts">
import { entryTitle, type EntryPreview } from '#shared/planner'
import type { PlannerCalendar } from '#shared/planner-calendar'
import { calendarPeriod, calendarTime } from '~/utils/plannerCalendar'

const props = defineProps<{
  snapshot: PlannerCalendar
  timeZone: string
  children: Map<string | null, EntryPreview[]>
  pending: Set<string>
  locked: boolean
}>()
const emit = defineEmits<{ open: [id: string], mark: [entry: EntryPreview], changed: [] }>()
const expanded = ref(false)
const batch = usePlannerBatch(() => emit('changed'))
const time = computed(() => calendarTime(props.timeZone))
const names = computed(() => props.snapshot.overdue.map(row => entryTitle(row.entry)).join(', '))
const rows = computed(() => props.snapshot.overdue.flatMap(({ entry, contextLabel }) => [
  { entry, context: contextLabel, nested: false },
  ...(props.children.get(entry.id) ?? []).map(entry => ({ entry, context: null, nested: true })),
]))
</script>

<template>
  <section class="min-w-0 shrink-0" data-testid="planner-calendar-overdue">
    <div class="flex min-w-0 items-center gap-2 text-sm">
      <button
        type="button" class="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg text-start focus-visible:outline-primary"
        :aria-expanded="expanded" @click="expanded = !expanded"
      >
        <span class="font-medium text-error">Просрочено</span>
        <span class="truncate text-muted">{{ names }}</span>
      </button>
      <UButton
        type="button" variant="link" class="min-h-11 shrink-0 px-0"
        :disabled="locked || pending.size > 0" :loading="batch.pending.value" @click="batch.moveOverdue(snapshot.overdueSelection)"
      >На сегодня</UButton>
    </div>
    <ul v-if="expanded" class="max-h-[min(28dvh,16rem)] divide-y divide-default overflow-auto overscroll-contain border-b border-default">
      <PlannerDayRow
        v-for="row in rows" :key="row.entry.id" :entry="row.entry" :context="row.context" :nested="row.nested"
        :when="calendarPeriod(row.entry, time)" :pending="pending.has(row.entry.id)" :locked="locked || batch.pending.value"
        @open="emit('open', $event)" @mark="emit('mark', $event)"
      />
    </ul>
    <PlannerBatchDialog :batch="batch" />
  </section>
</template>
