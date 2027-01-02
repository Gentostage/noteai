<script setup lang="ts">
import { entryTitle, type EntryDetail, type NotebookPage } from '#shared/planner'
import type { SearchInput, SearchResult } from '#shared/search'

type Choice = { id: string, title: string, hint?: string }
type Target = Choice & { version: number }
const props = defineProps<{
  sourceId: string
  locked: boolean
  merge: (target: Pick<Target, 'id' | 'version'>) => Promise<boolean>
}>()
const emit = defineEmits<{ close: [] }>()
const api = useNoteApi()
const input = useTemplateRef<HTMLInputElement>('input')
const back = useTemplateRef('back')
const results = useTemplateRef('results')
const text = ref('')
const query = computed(() => text.value.trim())
const pageSize = 8
const items = shallowRef<Choice[]>([])
const choices = computed(() => {
  const other = items.value.filter(item => item.id !== props.sourceId)
  return query.value ? other : other.slice(0, pageSize)
})
const more = ref(false)
const searching = ref(false)
const searchFailed = ref(false)
const target = shallowRef<Target>()
const choosing = ref(false)
const merging = ref(false)
const problem = ref('')
let searchRequest: AbortController | undefined
let targetRequest: AbortController | undefined

async function load(offset = 0) {
  searchRequest?.abort()
  const controller = new AbortController()
  searchRequest = controller
  const { signal } = controller
  const term = query.value
  searching.value = true
  searchFailed.value = false
  try {
    if (term) {
      const body: SearchInput = { query: term, group: 'notes', offset, limit: pageSize }
      const data = (await api<SearchResult>('/search', { method: 'POST', body, signal })).notes
      if (signal.aborted) return
      const rows = data?.items.map(({ id, title, excerpt }) => ({ id, title, hint: excerpt })) ?? []
      items.value = offset ? [...items.value, ...rows] : rows
      more.value = !!data?.more
    }
    else {
      const data = await api<NotebookPage>(`/planner/notes?limit=${pageSize + 1}`, { signal })
      if (signal.aborted) return
      items.value = [...data.pinned, ...data.recent].map(({ id, title, folderName }) => ({
        id, title: title || 'Без названия', hint: folderName ?? undefined,
      }))
      more.value = false
    }
  }
  catch { if (!signal.aborted) searchFailed.value = true }
  finally { if (!signal.aborted) searching.value = false }
}

watch(query, (term, _, cleanup) => {
  searchRequest?.abort()
  items.value = []
  more.value = false
  searchFailed.value = false
  problem.value = ''
  searching.value = true
  const timer = setTimeout(() => { void load() }, term ? 180 : 0)
  cleanup(() => clearTimeout(timer))
}, { immediate: true, flush: 'sync' })

async function choose(id: string) {
  if (choosing.value || props.locked || id === props.sourceId) return
  choosing.value = true
  problem.value = ''
  const controller = new AbortController()
  targetRequest = controller
  const { signal } = controller
  try {
    const { entry, path } = await api<EntryDetail>('/planner/entries?' + new URLSearchParams({ id }), { signal })
    if (signal.aborted) return
    if (entry.area !== 'notes' || entry.folder) {
      problem.value = 'Выбранная заметка недоступна.'
      return
    }
    target.value = { id: entry.id, version: entry.version, title: entryTitle(entry), hint: path.map(part => part.title).join(' / ') }
  }
  catch { if (!signal.aborted) problem.value = 'Не удалось открыть выбранную заметку.' }
  finally { if (!signal.aborted) choosing.value = false }
}

function findAnother() {
  target.value = undefined
  problem.value = ''
}

function navigate(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'ArrowDown') {
    results.value?.querySelector('button')?.focus()
  }
  else if (event.key === 'Enter' && choices.value.length === 1 && !event.repeat) void choose(choices.value[0]!.id)
  else return
  event.preventDefault()
}

async function confirm() {
  const selected = target.value
  if (!selected || props.locked || merging.value) return
  merging.value = true
  problem.value = ''
  try {
    if (!await props.merge(selected)) problem.value = 'Не удалось объединить заметки. Проверьте выбранную заметку или откройте окно заново.'
  }
  finally { merging.value = false }
}

function focusSearch(event?: Event) {
  if (!input.value) return
  event?.preventDefault()
  input.value.focus({ preventScroll: true })
}

watch(target, (note) => {
  if (note) back.value?.$el.focus({ preventScroll: true })
  else focusSearch()
}, { flush: 'post' })
onScopeDispose(() => {
  searchRequest?.abort()
  targetRequest?.abort()
})
</script>

<template>
  <UModal
    open title="Добавить текст в заметку" description="Текст и теги перейдут в выбранную заметку. Исходная заметка удалится."
    :close="false" :dismissible="!merging" :ui="{ content: 'max-w-sm', body: 'space-y-2' }"
    :content="{ onOpenAutoFocus: focusSearch, onCloseAutoFocus: event => event.preventDefault() }"
    @update:open="!$event && !merging && emit('close')"
  >
    <template #body>
      <template v-if="target">
        <p class="rounded-lg bg-elevated px-3 py-2.5 text-sm wrap-anywhere text-highlighted">
          {{ target.title }}
          <span v-if="target.hint" class="block text-xs text-muted">{{ target.hint }}</span>
        </p>
      </template>
      <template v-else>
        <input
          ref="input" v-model="text" type="search" aria-label="Найти заметку" placeholder="Найти заметку" maxlength="300"
          autocomplete="off" :readonly="choosing" class="h-11 w-full rounded-lg bg-elevated px-3 text-base outline-primary"
          @keydown="navigate"
        >
        <div ref="results" class="max-h-[40dvh] overflow-y-auto overscroll-contain" role="group" aria-label="Заметки">
          <button
            v-for="item in choices" :key="item.id" type="button" class="flex min-h-11 w-full flex-col justify-center rounded-lg px-3 py-1.5 text-start text-sm hover:bg-elevated"
            :disabled="choosing || locked" @mousedown.left.prevent @click="choose(item.id)"
          >
            <span class="max-w-full wrap-anywhere">{{ item.title }}</span>
            <span v-if="item.hint" class="line-clamp-2 text-xs text-muted">{{ item.hint }}</span>
          </button>
          <p v-if="searching || choosing" class="px-3 py-2 text-sm text-muted" role="status">Загрузка…</p>
          <div v-else-if="searchFailed" class="px-3 py-2 text-sm text-error" role="alert">
            Не удалось загрузить заметки.
            <UButton type="button" variant="link" @click="load(items.length)">Повторить</UButton>
          </div>
          <UButton v-else-if="more" type="button" variant="link" @click="load(items.length)">Показать ещё</UButton>
          <p v-else-if="!choices.length" class="px-3 py-2 text-sm text-muted">{{ query ? 'Ничего не найдено.' : 'Нет других заметок.' }}</p>
        </div>
      </template>
      <p v-if="problem" class="text-sm text-error" role="alert">{{ problem }}</p>
    </template>
    <template #footer>
      <div class="ms-auto flex gap-2">
        <UButton v-if="!target" type="button" color="neutral" variant="ghost" @click="emit('close')">Отмена</UButton>
        <template v-else>
          <UButton ref="back" type="button" color="neutral" variant="ghost" :disabled="merging" @click="findAnother">Выбрать другую</UButton>
          <UButton type="button" :disabled="locked" :loading="merging" @click="confirm">Объединить</UButton>
        </template>
      </div>
    </template>
  </UModal>
</template>
