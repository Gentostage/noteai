<script setup lang="ts">
import type { BoardTag } from '#shared/boards'
import type { DataChange } from '#shared/live'
import type { EntryCommand, EntryItem, EntryResult } from '#shared/planner'
import type { EntryDraft } from '~/composables/useEntryDrafts'

const props = defineProps<{
  draft: EntryDraft
  entry?: EntryItem
  updates: DataChange[]
  locked: boolean
  readOnly?: boolean
  prepare: (draft: EntryDraft) => Promise<boolean>
  send: ReturnType<typeof useEntryAction>['send']
  reload: () => Promise<void>
}>()
const emit = defineEmits<{ filter: [id: string] }>()

const api = useNoteApi()
const toast = useToast()
const busy = ref(false)
const notebook = computed(() => props.draft.area === 'notes')
const eligible = computed(() => !props.draft.expiresAt && !props.entry?.folder && (notebook.value || props.draft.area === 'planner'))
const needsTags = computed(() => eligible.value && (!props.readOnly || !!props.entry?.tags?.length))
const locked = computed(() => !eligible.value || props.locked || busy.value || !!props.draft.conflict
  || (!props.draft.id && !props.draft.values.title.trim() && !props.draft.values.body.trim()))
const tags = shallowRef<BoardTag[]>()
const tagsStale = ref(true)
const byName = computed(() => new Map(tags.value?.map(tag => [tag.name, tag])))
const chosen = computed(() => props.entry?.tags?.flatMap(name => byName.value.get(name) ?? []) ?? [])
const selected = computed(() => chosen.value.map(tag => tag.id))
let request: AbortController | undefined
let leaving = false

async function loadTags() {
  if (leaving || !needsTags.value) return
  tagsStale.value = false
  request?.abort()
  const controller = new AbortController()
  request = controller
  try {
    const data = await api<BoardTag[]>('/planner/tags', { signal: controller.signal })
    if (!controller.signal.aborted) tags.value = data
  }
  catch {
    if (!controller.signal.aborted) {
      toast.add({ color: 'error', title: 'Не удалось загрузить теги.', actions: [{ label: 'Повторить', onClick: loadTags }] })
    }
  }
}

watch(() => props.updates, (changes) => {
  if (!changes.length || changes.some(change => change.targets.includes('boards'))) tagsStale.value = true
})
watch([tagsStale, busy, needsTags], ([stale, writing, needed]) => {
  if (stale && !writing && needed) void loadTags()
}, { immediate: true })
onBeforeUnmount(() => {
  leaving = true
  request?.abort()
})

async function save(write: () => Promise<EntryResult | undefined>) {
  if (locked.value || props.readOnly) return false
  busy.value = true
  try {
    const result = await write()
    if (leaving) return false
    await Promise.all([props.reload(), loadTags()])
    return !!result
  }
  finally { busy.value = false }
}

type Update = Extract<EntryCommand, { op: 'update' }>
function updateEntry(patch: Pick<Update, 'addTags' | 'removeTags'>) {
  return save(async () => {
    const item = props.draft
    if (!await props.prepare(item) || leaving || !item.id || item.version === undefined) return
    const result = await props.send({ op: 'update', ...patch, id: item.id, expectedVersion: item.version })
    const receipt = result?.entries.find(row => row.id === item.id)
    if (receipt && (item.version ?? 0) < receipt.version) item.version = receipt.version
    return result
  })
}

function updateTag(command: Extract<EntryCommand, { op: 'updateTag' | 'deleteTag' }>) {
  return save(() => props.send(command))
}

defineExpose({ busy })
</script>

<template>
  <div v-if="eligible && notebook && readOnly && chosen.length" class="mb-2 flex min-w-0 flex-wrap items-center gap-x-2">
    <button
      v-for="tag in chosen" :key="tag.id" type="button"
      class="inline-flex min-h-7! min-w-7! max-w-full items-center rounded-sm px-1 text-start text-muted outline-primary hover:text-highlighted max-[820px]:min-h-11! max-[820px]:min-w-11! pointer-coarse:min-h-11! pointer-coarse:min-w-11!"
      :aria-label="`Отобрать по тегу «${tag.name}»`" @click="emit('filter', tag.id)"
    >
      <NotebookTagLabel :tag="tag" />
    </button>
  </div>
  <BoardTagPicker
    v-else-if="eligible && !readOnly && tags" :class="{ 'mb-2': notebook }" :inline="notebook"
    :tags="tags" :selected="selected" :locked="locked" :update-entry="updateEntry" :update-tag="updateTag"
  />
</template>
