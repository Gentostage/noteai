<script setup lang="ts">
import type { SectionMeta } from '#shared/model'
import type { NotebookTree } from '#shared/planner'
import { entryTitle } from '#shared/planner'

const props = defineProps<{
  planner?: SectionMeta
  notes?: SectionMeta
  sections: SectionMeta[]
  tree: NotebookTree['items']
  tablesTitle: string
}>()
const emit = defineEmits<{
  close: []
  select: [id: string | null]
  profile: []
  journal: []
  changed: []
  open: [id: string]
}>()
const { text, query } = usePlannerSearch()
const { items, loading, failed, more, fetchPage } = useEntryList(() =>
  query.value ? { area: 'notes', folder: 'false', query: query.value } : undefined)
const { send, pending } = useEntryAction(() => emit('changed'))
const field = useTemplateRef('field')
const list = useTemplateRef('list')
const index = ref(0)
const term = computed(() => text.value.trim().toLocaleLowerCase('ru'))
const title = 'Найти или создать заметку'
const byId = computed(() => new Map(props.tree.map(entry => [entry.id, entry])))
function path(id: string | null) {
  const names: string[] = []
  while (id) {
    const parent = byId.value.get(id)
    if (!parent) break
    names.unshift(parent.title)
    id = parent.parentId
  }
  return names.join(' / ')
}

async function create() {
  const result = await send({ op: 'create', title: text.value.trim(), area: 'notes' })
  if (result?.entries[0]) emit('open', result.entries[0].id)
}

const results = computed(() => {
  const q = term.value
  const { planner, notes } = props
  const rows = [
    { key: 'home', title: 'Главная', hint: '', select: () => emit('select', null) },
    ...[planner, notes].flatMap(section => section
      ? [{ key: section.id, title: section.name, hint: '', select: () => emit('select', section.id) }]
      : []),
    { key: 'profile', title: 'Профиль', hint: '', select: () => emit('profile') },
    { key: 'journal', title: 'Журнал изменений', hint: '', select: () => emit('journal') },
    ...props.sections.map(s => ({ key: s.id, title: s.name, hint: props.tablesTitle, select: () => emit('select', s.id) })),
    ...props.tree.filter(row => !row.folder).map(row => ({
      key: row.id, title: row.title || 'Без названия', hint: path(row.parentId), select: () => emit('open', row.id),
    })),
  ].filter(row => row.title.toLocaleLowerCase('ru').includes(q))
  if (!q) return rows
  const exact = rows.findIndex(row => row.title.toLocaleLowerCase('ru') === q)
  if (exact >= 0) rows.unshift(...rows.splice(exact, 1))
  const found = new Set(rows.map(row => row.key))
  if (text.value.trim() === query.value) {
    for (const row of items.value) {
      if (!found.has(row.id)) rows.push({ key: row.id, title: entryTitle(row), hint: path(row.parentId), select: () => emit('open', row.id) })
    }
  }
  if (exact < 0) rows.push({ key: 'create', title: `Создать «${text.value.trim()}»`, hint: '', select: create })
  return rows
})

function navigate(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || !results.value.length || pending.value) return
  const count = results.value.length
  if (event.key === 'Enter' && !event.repeat) results.value[index.value]?.select()
  else if (event.key === 'ArrowUp') index.value = (index.value + count - 1) % count
  else if (event.key === 'ArrowDown') index.value = (index.value + 1) % count
  else return
  event.preventDefault()
  list.value?.children[index.value]?.scrollIntoView({ block: 'nearest' })
}
watch(text, () => {
  index.value = 0
  list.value?.scrollTo(0, 0)
})
</script>

<template>
  <UModal
    open :title="title" :dismissible="!pending" :close="false"
    :ui="{ content: 'top-[12dvh] max-w-[580px] translate-y-0', header: 'sr-only', body: 'min-h-0 p-0! flex flex-col' }"
    @update:open="!$event && emit('close')" @after:enter="field?.inputRef?.focus()"
  >
    <template #body>
      <UInput
        ref="field" v-model="text" autofocus type="search" :aria-label="title" :placeholder="title" variant="none"
        :maxlength="300" aria-controls="jump-list" :disabled="pending" :loading="pending || loading"
        :aria-activedescendant="results[index] && 'jump-' + index" class="shrink-0 border-b border-default"
        :ui="{ base: 'px-5 py-4 text-base' }" @keydown="navigate"
      />
      <div id="jump-list" ref="list" role="listbox" aria-label="Результаты" class="max-h-[50dvh] overflow-y-auto overscroll-contain p-2">
        <UButton
          v-for="(row, i) of results" :id="'jump-' + i" :key="row.key" color="neutral" :variant="i === index ? 'soft' : 'ghost'"
          class="flex min-h-9 w-full gap-3 px-3 py-2 text-start font-normal [@media(pointer:coarse)]:min-h-11"
          role="option" :aria-selected="i === index" tabindex="-1" :disabled="pending" @click="row.select"
        >
          <span class="min-w-0 flex-1 truncate">{{ row.title }}</span>
          <span v-if="row.hint" class="max-w-[48%] truncate text-[13px] text-muted">{{ row.hint }}</span>
        </UButton>
        <UButton v-if="query && (failed || more)" variant="link" :loading="loading" @click="fetchPage(!failed)">
          {{ failed ? 'Не удалось загрузить. Повторить' : 'Показать ещё' }}
        </UButton>
      </div>
    </template>
  </UModal>
</template>
