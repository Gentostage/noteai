<script setup lang="ts">
import type { SectionMeta } from '#shared/model'
import type { usePlannerSelection } from '~/composables/usePlannerSelection'
import type { TaskLocation, usePlannerTasks } from '~/composables/usePlannerTasks'

const props = defineProps<{
  sections: SectionMeta[]
  timeZone: string
  tasks: ReturnType<typeof usePlannerTasks>
  location: TaskLocation
  headingDay?: string
  filtering: boolean
  selection?: ReturnType<typeof usePlannerSelection>
  selectionLocked: boolean
}>()
const emit = defineEmits<{ open: [id: string], changed: [], tag: [name: string] }>()
const page = computed(() => props.tasks.page(props.location))
const nested = computed(() => 'branch' in props.location)
</script>

<template>
  <ul v-if="page.items.length" :class="nested ? 'ps-4 sm:ps-7' : ''">
    <li v-for="entry in page.items" :key="entry.id">
      <PlannerRow
        :entry="entry" :sections="sections" :time-zone="timeZone"
        :task="{ path: nested ? [] : entry.path, headingDay, colors: entry.tagColors }"
        :selection="selection?.selected.has(entry.id)" :selection-locked="selectionLocked"
        :tree="!filtering && entry.undatedCount > 0" :expanded="tasks.expanded.has(entry.id)"
        @toggle="tasks.toggleBranch(entry.id)" @open="emit('open', $event)" @changed="emit('changed')"
        @tag="emit('tag', $event)" @select="selection?.toggle(entry)"
        @marking="tasks.startMark(location, entry, $event)" @marked="(checked, result) => tasks.finishMark(entry.id, checked, result)"
      />
      <PlannerBranch
        v-if="!filtering && entry.undatedCount && tasks.expanded.has(entry.id)" :location="{ branch: entry.id }"
        :sections="sections" :time-zone="timeZone" :tasks="tasks" :filtering="filtering"
        :selection="selection" :selection-locked="selectionLocked"
        @open="emit('open', $event)" @changed="emit('changed')" @tag="emit('tag', $event)"
      />
    </li>
  </ul>
  <UButton
    v-if="page.next" type="button" variant="link" class="min-h-11 px-0"
    :disabled="tasks.loading.value" @click="tasks.more(location)"
  >Показать ещё</UButton>
</template>
