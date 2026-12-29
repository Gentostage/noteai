<script setup lang="ts">
import type { useSidebarEditing } from '~/composables/useSidebarEditing'
import type { SidebarEntry, useSidebarTree } from '~/composables/useSidebarTree'

const props = defineProps<{
  tree: ReturnType<typeof useSidebarTree>
  editing: ReturnType<typeof useSidebarEditing>
  idPrefix: string
}>()
const emit = defineEmits<{
  moved: [id: string]
  closeAutoFocus: [event: Event]
}>()
const { tree, editing } = props
const { busy, moveEntry } = editing
const { titleOf } = tree
const moving = shallowRef<SidebarEntry>()
const destinationQuery = ref('')
const destinationIndex = ref(0)

function open(entry: SidebarEntry) {
  destinationQuery.value = ''
  destinationIndex.value = 0
  moving.value = entry
}

const moveHeight = computed(() => {
  const entry = moving.value
  return entry?.folder ? tree.folderHeight(entry.id) : 0
})
const destinations = computed(() => {
  const entry = moving.value
  if (!entry) return []
  const folders = tree.folders.value.filter(folder => tree.canMove(entry, folder.id, moveHeight.value))
  const options = [
    ...(tree.canMove(entry, null, moveHeight.value) ? [{ id: null, title: 'Без папки', path: '' }] : []),
    ...folders.map(folder => ({ id: folder.id, title: titleOf(folder), path: tree.path(folder.parentId).map(titleOf).join(' / ') })),
  ]
  const term = destinationQuery.value.trim().toLocaleLowerCase('ru')
  return options.filter(option => `${option.title} ${option.path}`.toLocaleLowerCase('ru').includes(term))
})

async function chooseDestination(parentId: string | null) {
  const entry = moving.value
  if (!entry || !await moveEntry(entry, parentId, moveHeight.value)) return
  emit('moved', entry.id)
  moving.value = undefined
}

function onDestinationKey(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  const options = destinations.value
  if (!options.length) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const offset = event.key === 'ArrowDown' ? 1 : -1
    destinationIndex.value = Math.max(0, Math.min(options.length - 1, destinationIndex.value + offset))
    void nextTick(() => document.getElementById(`${props.idPrefix}-destination-${destinationIndex.value}`)?.scrollIntoView({ block: 'nearest' }))
  }
  else if (event.key === 'Enter' && !event.repeat) {
    event.preventDefault()
    const option = options[destinationIndex.value]
    if (option) void chooseDestination(option.id)
  }
}

watch(destinations, () => { destinationIndex.value = 0 })

function closeDialogFocus(event: Event) {
  emit('closeAutoFocus', event)
}

defineExpose({ open })
</script>

<template>
  <UModal
    :open="!!moving" title="Куда переместить" :close="false" :dismissible="!busy"
    :content="{ onCloseAutoFocus: closeDialogFocus }" :ui="{ content: 'max-w-lg', body: 'p-0 sm:p-0' }"
    @update:open="!$event && !busy && (moving = undefined)"
  >
    <template #body>
      <input
        v-model="destinationQuery" class="sidebar-picker-input" type="search" autofocus
        aria-label="Найти папку" placeholder="Найти папку" :disabled="busy" @keydown="onDestinationKey"
      >
      <div class="sidebar-picker-results">
        <button
          v-for="(option, index) in destinations" :id="idPrefix + '-destination-' + index" :key="option.id ?? 'root'"
          class="sidebar-destination" type="button" :class="{ 'is-highlighted': index === destinationIndex }"
          :disabled="busy" @click="chooseDestination(option.id)"
        >
          <span>{{ option.title }}</span>
          <small v-if="option.path">{{ option.path }}</small>
        </button>
        <p v-if="!destinations.length" class="px-3 py-2 text-sm text-muted">Подходящих папок нет</p>
      </div>
      <div class="flex justify-end px-3 pb-3">
        <UButton type="button" color="neutral" variant="ghost" :disabled="busy" @click="moving = undefined">Отмена</UButton>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.sidebar-picker-input {
  width: 100%;
  padding: 12px 16px;
  border-bottom: 1px solid var(--ui-border);
  font-size: 16px;
}

.sidebar-picker-results {
  max-height: 50dvh;
  overflow: auto;
  padding: 8px;
}

.sidebar-destination {
  display: flex;
  width: 100%;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  border-radius: 8px;
  padding: 8px 12px;
  text-align: start;
  overflow-wrap: anywhere;
}

.sidebar-destination:hover,
.sidebar-destination.is-highlighted {
  background: var(--ui-bg-elevated);
}

.sidebar-destination small {
  color: var(--ui-text-muted);
}
</style>
