<script setup lang="ts">
import type { BoardRelation } from '#shared/boards'
import type { EntrySuggestion, EntrySuggestions } from '#shared/planner'

const props = defineProps<{ title: string, related: BoardRelation[], busy: boolean }>()
const emit = defineEmits<{
  link: [id: string]
  create: [area: 'planner' | 'notes', title: string]
  cancel: []
}>()
const api = useNoteApi()
const input = useTemplateRef<HTMLInputElement>('input')
const query = ref('')
const name = computed(() => query.value.trim() || props.title.trim())
const matches = shallowRef<EntrySuggestion[]>([])
const more = ref(false)
const failed = ref(false)
const loading = ref(false)
let request: AbortController | undefined

const choices = computed(() => {
  const chosen = new Set(props.related.map(row => row.id))
  return matches.value.filter(row => !chosen.has(row.id))
})

async function load(offset = 0) {
  request?.abort()
  const controller = new AbortController()
  request = controller
  loading.value = true
  failed.value = false
  if (!offset) {
    matches.value = []
    more.value = false
  }
  try {
    const params = new URLSearchParams({ query: query.value.trim(), offset: String(offset) })
    const page = await api<EntrySuggestions>('/planner/links?' + params, { signal: controller.signal })
    if (controller.signal.aborted) return
    matches.value = [...matches.value, ...page.items]
    more.value = page.more
  }
  catch {
    if (!controller.signal.aborted) failed.value = true
  }
  finally { if (!controller.signal.aborted) loading.value = false }
}

watch(query, () => { void load() })
onMounted(() => {
  input.value?.focus()
  void load()
})
onBeforeUnmount(() => request?.abort())
</script>

<template>
  <div class="mt-2" @keydown.esc.stop.prevent="emit('cancel')">
    <input
      ref="input" v-model="query" type="search" maxlength="300" aria-label="Найти заметку или дело"
      placeholder="Найти заметку или дело" class="h-11 w-full rounded-lg bg-muted px-3 text-base outline-primary"
      @keydown.enter.prevent="choices.length === 1 && !busy && emit('link', choices[0]!.id)"
    >
    <div v-if="failed" role="alert" class="text-sm text-error">
      Не удалось загрузить список.
      <UButton variant="link" @click="load(matches.length)">Повторить</UButton>
    </div>
    <button
      v-for="item in choices" :key="item.id" type="button" class="picker-choice" :disabled="busy"
      :aria-label="item.title" @click="emit('link', item.id)"
    >
      <UIcon :name="item.task ? 'i-lucide-square' : 'i-lucide-file-text'" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate">{{ item.title }}</span>
      <span v-if="item.path.length" class="max-w-[42%] truncate text-xs text-muted">{{ item.path.join(' / ') }}</span>
    </button>
    <UButton v-if="more && !failed" variant="link" :disabled="loading" @click="load(matches.length)">Показать ещё</UButton>
    <button type="button" class="picker-choice" :disabled="busy || !name" @click="emit('create', 'planner', name)">
      <UIcon name="i-lucide-square" aria-hidden="true" />
      <span>Новое дело «{{ name }}»</span>
    </button>
    <button type="button" class="picker-choice" :disabled="busy || !name" @click="emit('create', 'notes', name)">
      <UIcon name="i-lucide-file-text" aria-hidden="true" />
      <span>Новая заметка «{{ name }}»</span>
    </button>
    <UButton color="neutral" variant="link" class="min-h-11 px-0" @click="emit('cancel')">Отмена</UButton>
  </div>
</template>

<style scoped>
.picker-choice {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  width: 100%;
  border-bottom: 1px solid var(--ui-border);
  text-align: left;
  overflow-wrap: anywhere;
}
.picker-choice :first-child { color: var(--ui-text-muted); flex-shrink: 0; }
.picker-choice:hover { background: var(--ui-bg-muted); }
</style>
