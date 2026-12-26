<script setup lang="ts">
import { today } from '@internationalized/date'
import type { SectionMeta } from '#shared/model'
import type { EntryTarget } from '~/composables/usePlannerPages'
import type { EntryDraft } from '~/composables/useEntryDrafts'

const props = defineProps<{
  sections: SectionMeta[]
  timeZone: string
  revision: number
  drafts: EntryDraft[]
}>()
const emit = defineEmits<{ open: [target: EntryTarget], changed: [] }>()
const { text, query } = usePlannerSearch()
const clock = ref(0)
const { items, failed, more, loading, fetchPage } = useEntryList(() => ({ list: 'quick' }), () => props.revision + clock.value)
const schedule = useTimeBoundary(() => { clock.value++ })
watch([items, clock], () => {
  const midnight = today(props.timeZone).add({ days: 1 }).toDate(props.timeZone).getTime()
  const at = items.value.reduce((next, entry) => entry.expiresAt ? Math.min(next, Date.parse(entry.expiresAt)) : next, midnight)
  schedule(at > Date.now() ? performance.now() + at - Date.now() : Infinity)
}, { immediate: true })
</script>

<template>
  <div class="mx-auto max-w-[880px] pt-3">
    <QuickNotes
      v-show="!text" :items="items" :time-zone="timeZone"
      @open="emit('open', { id: $event })" @changed="emit('changed')"
    />
    <UButton v-if="!text && (failed || more)" variant="link" :loading="loading" @click="fetchPage(!failed)">
      {{ failed ? 'Не удалось загрузить. Повторить' : 'Показать ещё' }}
    </UButton>
    <div v-if="drafts.length" class="mt-2">
      <UButton
        v-for="draft in drafts" :key="draft.key" color="neutral" variant="ghost" class="flex w-full justify-between px-0"
        @click="emit('open', { id: draft.id, draftKey: draft.key })"
      >
        <span class="truncate">{{ draft.values.title || draft.values.body || 'Без названия' }}</span>
        <span class="text-xs text-muted">Черновик</span>
      </UButton>
    </div>
    <UInput
      v-model="text" type="search" aria-label="Поиск по ежедневнику" placeholder="Поиск" variant="none"
      class="mt-2 w-full" :ui="{ base: 'px-0 focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-primary' }"
      :maxlength="300"
    />
    <PlannerBranch
      :sections="sections" :time-zone="timeZone" :revision="revision" :query="query" @open="emit('open', { id: $event })"
      @changed="emit('changed')"
    />
  </div>
</template>
