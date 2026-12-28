<script setup lang="ts">
import type { SectionMeta } from '#shared/model'
import { entryTitle, type EntryArea, type EntryCommand } from '#shared/planner'

const props = defineProps<{
  mode: 'parent' | 'order' | 'label'
  area: EntryArea
  id: string
  parentId: string | null
  version: number
  sections: SectionMeta[]
  busy: boolean
  problem?: string
  extension?: string
}>()
const emit = defineEmits<{ save: [command: EntryCommand], close: [], extend: [] }>()
const { text, query } = usePlannerSearch()
const { items, loading, failed, more, fetchPage } = useEntryList(() => {
  if (props.mode === 'label') return
  const filter: Record<string, string> = { list: 'tree', area: props.area }
  if (props.mode === 'order') filter.parentId = props.parentId ?? 'root'
  if (props.mode === 'parent' && props.area === 'notes') filter.folder = 'true'
  if (query.value) filter.query = query.value
  return filter
})
const targets = computed(() => props.mode === 'label'
  ? props.sections.filter(section => section.name.toLocaleLowerCase().includes(query.value.toLocaleLowerCase()))
    .map(section => ({ id: section.id, title: section.name }))
  : items.value.filter(item => item.id !== props.id).map(item => ({ id: item.id, title: entryTitle(item) })))
const options = {
  parent: ['Переместить в', 'На верхний уровень'],
  order: ['Поставить перед', 'В конец списка'],
  label: ['Метка раздела', 'Без метки'],
} as const
function choose(id: string | null) {
  const target = { id: props.id, expectedVersion: props.version }
  if (props.mode === 'label') emit('save', { op: 'update', ...target, labelSectionId: id })
  else if (props.mode === 'parent') emit('save', { op: 'move', ...target, parentId: id })
  else emit('save', { op: 'move', ...target, parentId: props.parentId, beforeId: id })
}
</script>

<template>
  <UModal open :title="options[mode][0]" :ui="{ content: 'max-w-md' }" @update:open="!$event && emit('close')">
    <template #body>
      <p v-if="problem" role="alert" class="text-sm wrap-anywhere text-error">{{ problem }}</p>
      <UButton v-if="extension" variant="link" class="px-0 text-start wrap-anywhere" :disabled="busy" @click="emit('extend')">
        {{ extension }}
      </UButton>
      <UInput v-if="mode !== 'label' || sections.length > 10" v-model="text" class="mb-2 w-full" aria-label="Поиск" placeholder="Поиск…" :maxlength="300" />
      <UButton variant="link" class="w-full justify-start" :disabled="busy" @click="choose(null)">{{ options[mode][1] }}</UButton>
      <UButton
        v-for="target in targets" :key="target.id" class="w-full justify-start text-start wrap-anywhere"
        variant="ghost" color="neutral" :disabled="busy" @click="choose(target.id)"
      >{{ target.title }}</UButton>
      <UButton v-if="failed || more" variant="link" :loading="loading" @click="fetchPage(!failed)">
        {{ failed ? 'Не удалось загрузить. Повторить' : 'Показать ещё' }}
      </UButton>
    </template>
  </UModal>
</template>
