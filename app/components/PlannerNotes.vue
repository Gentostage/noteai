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
  store: ReturnType<typeof useEntryDrafts>
  searchId: string
}>()
const emit = defineEmits<{ open: [target: EntryTarget], changed: [], closeSearch: [] }>()
const searchOpen = defineModel<boolean>('searchOpen', { required: true })
const searchInput = useTemplateRef('searchInput')
const { text, query } = usePlannerSearch()
const quickTarget = useAccountState<string | undefined>('open-quick-note')
const clock = ref(0)
const { items, failed, more, loading, fetchPage } = useEntryList(() => ({
  list: 'quick', ...(query.value && { query: query.value }),
}), () => props.revision + clock.value)
const schedule = useTimeBoundary(() => { clock.value++ })

watch([items, clock], () => {
  const midnight = today(props.timeZone).add({ days: 1 }).toDate(props.timeZone).getTime()
  const at = items.value.reduce((next, entry) => entry.expiresAt ? Math.min(next, Date.parse(entry.expiresAt)) : next, midnight)
  schedule(at > Date.now() ? performance.now() + at - Date.now() : Infinity)
}, { immediate: true })

watch(searchOpen, async (open) => {
  if (!open) {
    text.value = ''
    query.value = ''
    return
  }
  await nextTick()
  searchInput.value?.inputRef?.focus()
})

watch(quickTarget, (id) => {
  if (id) searchOpen.value = false
})
const drafts = computed(() => props.drafts.filter(draft => !draft.expiresAt))
</script>

<template>
  <div>
    <div
      v-if="searchOpen" :id="searchId" class="mb-3" @keydown.esc.stop.prevent="emit('closeSearch')"
    >
      <UInput
        ref="searchInput" v-model="text" type="search" icon="i-lucide-search" aria-label="Поиск по ежедневнику"
        placeholder="Поиск" variant="soft" class="w-full" :maxlength="300"
        :ui="{ base: 'min-h-11 rounded-[10px] max-[820px]:text-base' }"
      />
    </div>
    <QuickNotes
      v-show="!query || items.length" :items="items" :time-zone="timeZone" :store="store" in-tasks :searching="!!query"
      @changed="emit('changed')"
    />
    <UButton v-if="failed || more" variant="link" :loading="loading" @click="fetchPage(!failed)">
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
    <PlannerBranch
      :sections="sections" :time-zone="timeZone" :revision="revision" :query="query" :hide-empty="!!(items.length || loading || failed)"
      @open="emit('open', { id: $event })" @changed="emit('changed')"
    />
  </div>
</template>
