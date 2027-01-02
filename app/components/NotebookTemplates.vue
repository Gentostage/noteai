<script setup lang="ts">
import type { DataChange } from '#shared/live'
import type { NoteTemplates } from '#shared/planner'

const props = defineProps<{ initial: boolean, text: string, updates: DataChange[], locked: boolean }>()
const emit = defineEmits<{ apply: [item: NoteTemplates['items'][number], at?: number, to?: number] }>()
const api = useNoteApi()
const items = shallowRef<NoteTemplates['items']>([])
const more = ref(false)
const loading = ref(false)
const failed = ref(false)
const cursor = shallowRef<{ from: number, to: number, text: string }>()
const toast = useToast()
let request: AbortController | undefined

async function load(offset = 0) {
  request?.abort()
  const controller = new AbortController()
  request = controller
  loading.value = true
  failed.value = false
  try {
    const page = await api<NoteTemplates>(`/planner/notes?templates=1&offset=${offset}`, { signal: controller.signal })
    if (controller.signal.aborted) return
    items.value = offset ? [...items.value, ...page.items] : page.items
    more.value = page.more
  }
  catch {
    if (!controller.signal.aborted) failed.value = true
  }
  finally {
    if (!controller.signal.aborted) loading.value = false
  }
}

function choose(item: NoteTemplates['items'][number]) {
  const pos = cursor.value
  cursor.value = undefined
  if (pos && pos.text !== props.text) {
    toast.add({ title: 'Текст изменился. Выберите место для шаблона заново.' })
    return
  }
  emit('apply', item, pos?.from, pos?.to)
}

function open(from: number, to: number) {
  if (!props.locked) cursor.value = { from, to, text: props.text }
}

watch(() => props.updates, (updates, previous) => {
  if (!previous || !updates?.length || updates.some(change => change.targets.includes('notes'))) void load()
}, { immediate: true })
onBeforeUnmount(() => request?.abort())
defineExpose({ open, available: computed(() => items.value.length > 0) })
</script>

<template>
  <div v-if="initial && !text && (items.length || failed)" class="mt-4 flex flex-wrap items-center gap-1.5 text-sm text-muted">
    <span>Начать с шаблона</span>
    <button
      v-for="item in items" :key="item.id" class="notebook-template" type="button" :disabled="locked" @click="choose(item)"
    >{{ item.title || 'Без названия' }}</button>
    <UButton v-if="more || failed" variant="ghost" color="neutral" :loading="loading" @click="load(items.length)">
      {{ failed ? 'Повторить' : 'Ещё' }}
    </UButton>
  </div>
  <UModal :open="!!cursor" title="Вставить шаблон" :ui="{ body: 'p-2! overflow-y-auto' }" @update:open="!$event && (cursor = undefined)">
    <template #body>
      <button
        v-for="item in items" :key="item.id" type="button" class="block w-full rounded-lg px-3 py-2 text-start break-words hover:bg-elevated"
        :disabled="locked" @click="choose(item)"
      >{{ item.title || 'Без названия' }}</button>
      <UButton v-if="more || failed" variant="ghost" color="neutral" :loading="loading" @click="load(items.length)">
        {{ failed ? 'Повторить' : 'Ещё' }}
      </UButton>
      <p v-else-if="!items.length && !loading" class="p-3 text-muted">Шаблонов больше нет.</p>
    </template>
  </UModal>
</template>

<style scoped>
.notebook-template {
  min-height: 34px;
  max-width: 100%;
  padding: .3rem .7rem;
  overflow-wrap: anywhere;
  color: var(--ui-text-highlighted);
  background: var(--ui-bg-elevated);
  border-radius: .55rem;
}
.notebook-template:hover { background: var(--ui-bg-accented); }
@media (width <= 820px) {
  .notebook-template { min-height: 44px; }
}
</style>
