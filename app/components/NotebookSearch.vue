<script setup lang="ts">
import { entryTitle } from '#shared/planner'
import { notePreviewText } from '~/utils/noteMarkdown'

const emit = defineEmits<{ close: [], open: [id: string] }>()
const { text, query } = usePlannerSearch()
const { items, loading, failed, more, fetchPage } = useEntryList(() => ({ area: 'notes', query: query.value }))
const index = ref(0)
const list = useTemplateRef('list')
const field = useTemplateRef('field')
const busy = computed(() => loading.value || text.value.trim() !== query.value)
const selectAfterSearch = ref(false)

function step(by: number) {
  if (!items.value.length || busy.value) return
  index.value = (index.value + by + items.value.length) % items.value.length
  list.value?.children[index.value]?.scrollIntoView({ block: 'nearest' })
}
function choose() {
  if (busy.value) {
    selectAfterSearch.value = true
    return
  }
  const row = items.value[index.value]
  if (row && !failed.value) emit('open', row.id)
}
function navigate(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Enter') choose()
  else if (event.key === 'ArrowUp') step(-1)
  else if (event.key === 'ArrowDown') step(1)
  else return
  event.preventDefault()
}
watch(text, () => {
  index.value = 0
  selectAfterSearch.value = false
  list.value?.scrollTo(0, 0)
})
watch(busy, (waiting) => {
  if (!waiting && selectAfterSearch.value) choose()
})
</script>

<template>
  <UModal open title="Найти заметку" :ui="{ content: 'max-w-xl', body: 'min-h-0 flex flex-col gap-2' }" @update:open="!$event && emit('close')" @after:enter="field?.inputRef?.focus()">
    <template #body>
      <UInput
        ref="field" v-model="text" autofocus aria-label="Поиск по заметкам" placeholder="Поиск по заметкам"
        :maxlength="300" role="combobox" aria-controls="jump-list" aria-expanded="true"
        :aria-activedescendant="items[index] && !busy ? 'jump-' + index : undefined"
        @keydown="navigate"
      />
      <div id="jump-list" ref="list" role="listbox" aria-label="Заметки" class="max-h-[45dvh] overflow-y-auto overscroll-contain">
        <UButton
          v-for="(row, i) of items" :id="'jump-' + i" :key="row.id" color="neutral" :variant="i === index ? 'soft' : 'ghost'"
          class="flex min-h-11 w-full flex-col items-start justify-center gap-0 text-start"
          role="option" :aria-selected="i === index" tabindex="-1" @click="emit('open', row.id)"
        >
          <span class="max-w-full truncate">{{ entryTitle(row) }}</span>
          <span v-if="row.title && row.preview" class="max-w-full truncate text-xs text-muted">{{ notePreviewText(row.preview, row.title) }}</span>
        </UButton>
      </div>
      <p v-if="!items.length && !busy && !failed" role="status" class="text-sm text-muted">Ничего не найдено</p>
      <UButton v-if="failed || more" variant="link" :loading="loading" @click="fetchPage(!failed)">
        {{ failed ? 'Не удалось загрузить. Повторить' : 'Показать ещё' }}
      </UButton>
    </template>
  </UModal>
</template>
