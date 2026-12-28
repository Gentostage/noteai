<script setup lang="ts">
import type { SectionMeta } from '#shared/model'

const props = defineProps<{
  sections: SectionMeta[]
  timeZone: string
  revision: number
  parentId?: string
  query?: string
  hideEmpty?: boolean
}>()
const emit = defineEmits<{ open: [id: string], changed: [] }>()
const { items, failed, loading, more, fetchPage } = useEntryList(() => {
  const filter: Record<string, string> = { list: 'tree' }
  if (props.query) filter.query = props.query
  else filter.parentId = props.parentId ?? 'root'
  return filter
}, () => props.revision)
const expanded = reactive(new Set<string>())
function toggle(id: string) {
  if (expanded.has(id)) expanded.delete(id)
  else expanded.add(id)
}

</script>

<template>
  <ul v-if="items.length" :class="parentId ? 'ps-4 sm:ps-7' : ''">
    <li v-for="entry in items" :key="entry.id">
      <PlannerRow
        :entry="entry" :sections="sections" :time-zone="timeZone" :tree="!query" :expanded="expanded.has(entry.id)"
        @toggle="toggle(entry.id)" @open="emit('open', $event)" @changed="emit('changed')"
      />
      <PlannerBranch
        v-if="!query && entry.childCount && expanded.has(entry.id)" :parent-id="entry.id"
        :sections="sections" :time-zone="timeZone" :revision="revision"
        @open="emit('open', $event)" @changed="emit('changed')"
      />
    </li>
  </ul>
  <p v-else-if="query && !hideEmpty && !loading && !failed" role="status" class="py-4 text-sm text-muted">Ничего не найдено</p>
  <UButton v-if="failed || more" variant="link" class="px-0" :loading="loading" @click="fetchPage(!failed)">
    {{ failed ? 'Не удалось загрузить. Повторить' : 'Показать ещё' }}
  </UButton>
</template>
