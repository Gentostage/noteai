<script setup lang="ts">
import { boardColorNames, boardColors, boardPalette, maxCardTags, type BoardColor, type BoardTag } from '#shared/boards'
import { tagName, type EntryCommand } from '#shared/planner'

type EntryUpdate = Extract<EntryCommand, { op: 'update' }>
const props = defineProps<{
  tags: BoardTag[]
  selected: string[]
  locked: boolean
  inline?: boolean
  updateEntry: (patch: Pick<EntryUpdate, 'addTags' | 'removeTags'>) => Promise<boolean>
  updateTag: (command: Extract<EntryCommand, { op: 'updateTag' | 'deleteTag' }>) => Promise<boolean>
}>()

const open = ref(false)
const trigger = useTemplateRef<HTMLButtonElement>('trigger')
const search = useTemplateRef<HTMLInputElement>('search')
const renameInputs = useTemplateRef<HTMLInputElement[]>('rename-input')
const query = ref('')
const normalized = computed(() => query.value.trim().toLocaleLowerCase('ru'))
const validName = computed(() => tagName.safeParse(query.value))
const tagsById = computed(() => new Map(props.tags.map(tag => [tag.id, tag])))
const chosen = computed(() => props.selected.flatMap(id => tagsById.value.get(id) ?? []))
const selectedIds = computed(() => new Set(props.selected))
const full = computed(() => props.selected.length >= maxCardTags)
const matches = computed(() => props.tags.filter(tag => tag.name.toLocaleLowerCase('ru').includes(normalized.value)))
const exact = computed(() => matches.value.find(tag => tag.name.toLocaleLowerCase('ru') === normalized.value))
const managing = ref<string>()
const editing = shallowRef<BoardTag>()
const nextName = ref('')
const validRename = computed(() => tagName.safeParse(nextName.value))
const deletion = shallowRef<BoardTag>()
const deletionDescription = computed(() => deletion.value
  ? `Карточек ${deletion.value.cardCount} · Дел ${deletion.value.taskCount} · Заметок ${deletion.value.noteCount}`
  : '')

watch(tagsById, (tags) => {
  if (deletion.value && !tags.has(deletion.value.id)) deletion.value = undefined
  if (managing.value && !tags.has(managing.value)) {
    managing.value = undefined
    editing.value = undefined
  }
})

function show(value: boolean) {
  if (value && props.locked) return
  open.value = value
  if (value) return
  query.value = ''
  managing.value = undefined
  editing.value = undefined
}

function keepPickerOpen(event: Event) {
  if (deletion.value) event.preventDefault()
}

function restoreAfterDelete(event: Event) {
  event.preventDefault()
  const field = open.value ? search.value : trigger.value
  field?.focus({ preventScroll: true })
}

async function submit() {
  if (props.locked || !validName.value.success) return
  const currentQuery = query.value
  const id = exact.value?.id
  if (id && selectedIds.value.has(id)) {
    query.value = ''
    return
  }
  if (full.value) return
  const saved = await props.updateEntry({ addTags: [id ? { id } : validName.value.data] })
  if (saved && query.value === currentQuery) query.value = ''
}

async function toggle(tag: BoardTag) {
  if (props.locked) return
  const selected = selectedIds.value.has(tag.id)
  if (!selected && full.value) return
  const currentQuery = query.value
  const saved = await props.updateEntry(selected ? { removeTags: [{ id: tag.id }] } : { addTags: [{ id: tag.id }] })
  if (saved && query.value === currentQuery) query.value = ''
}

function manage(tag: BoardTag) {
  if (props.locked) return
  editing.value = undefined
  managing.value = managing.value === tag.id ? undefined : tag.id
}

function recolor(tag: BoardTag, color: BoardColor) {
  if (props.locked || tag.color === color) return
  void props.updateTag({ op: 'updateTag', id: tag.id, expectedVersion: tag.version, color })
}

function edit(tag: BoardTag) {
  if (props.locked) return
  editing.value = tag
  nextName.value = tag.name
  void nextTick(() => {
    const input = renameInputs.value?.[0]
    input?.focus({ preventScroll: true })
    input?.select()
  })
}

function cancelEdit() {
  editing.value = undefined
  search.value?.focus({ preventScroll: true })
}

async function rename() {
  const source = editing.value
  if (!source || props.locked || !validRename.value.success) return
  const name = validRename.value.data
  if (source.name === name) return cancelEdit()
  const saved = await props.updateTag({ op: 'updateTag', id: source.id, expectedVersion: source.version, name })
  if (source !== editing.value) return
  if (saved) cancelEdit()
  else editing.value = tagsById.value.get(source.id)
}

async function remove() {
  const tag = deletion.value
  if (!tag || props.locked) return
  const saved = await props.updateTag({
    op: 'deleteTag', id: tag.id, expectedVersion: tag.version,
    expectedCardCount: tag.cardCount, expectedTaskCount: tag.taskCount, expectedNoteCount: tag.noteCount,
  })
  if (deletion.value === tag) deletion.value = saved ? undefined : tagsById.value.get(tag.id)
}
</script>

<template>
  <div class="flex items-center text-sm" :class="inline ? 'min-w-0 flex-wrap gap-x-2' : 'min-h-11 gap-4'">
    <template v-if="inline">
      <NotebookTagLabel v-for="tag in chosen" :key="tag.id" class="max-w-full px-1 text-muted" :tag="tag" />
    </template>
    <span v-else class="w-16 shrink-0 text-muted">Теги</span>
    <UPopover
      :open="open" :content="{ align: 'start', sideOffset: 2, onInteractOutside: keepPickerOpen }"
      :ui="{ content: 'w-60 max-w-(--reka-popover-content-available-width) max-h-(--reka-popover-content-available-height) overflow-auto rounded-xl p-1.5 overscroll-contain' }"
      @update:open="show"
    >
      <button
        ref="trigger" type="button" class="flex items-center rounded-sm outline-primary"
        :class="inline
          ? 'min-h-7! min-w-7! justify-center gap-1 px-1 text-muted hover:text-highlighted max-[820px]:min-h-11! max-[820px]:min-w-11! pointer-coarse:min-h-11! pointer-coarse:min-w-11!'
          : 'min-h-11 min-w-11 flex-wrap gap-1.5 text-start'"
        :aria-label="inline ? 'Добавить тег' : chosen.length ? `Теги ${chosen.map(tag => tag.name).join(', ')}` : 'Теги'"
        :aria-disabled="locked" @mousedown.left.prevent
      >
        <template v-if="inline">
          <UIcon name="i-lucide-plus" class="size-4" aria-hidden="true" />
          <span v-if="!chosen.length">Тег</span>
        </template>
        <template v-else>
          <BoardTag v-for="tag in chosen" :key="tag.id" :tag="tag" />
          <span v-if="!chosen.length" class="text-muted">Добавить</span>
        </template>
      </button>
      <template #content>
        <form @submit.prevent="submit">
          <input
            ref="search" v-model="query" type="text" enterkeyhint="go" maxlength="80"
            aria-label="Найти или создать тег" placeholder="Найти или создать" autocomplete="off"
            class="h-11 w-full rounded-lg bg-elevated px-2.5 text-base outline-primary"
          >
          <p v-if="normalized && !validName.success" class="px-2.5 py-1 text-sm text-error">{{ validName.error.issues[0]?.message }}</p>
          <p v-if="full" class="px-2.5 py-1 text-sm text-muted">Можно добавить до {{ maxCardTags }} тегов.</p>
          <button
            v-if="validName.success && !exact && !full" type="submit" :aria-disabled="locked"
            class="min-h-11 w-full rounded-lg px-2.5 text-start text-sm wrap-anywhere hover:bg-elevated"
            @mousedown.left.prevent
          >Создать тег «{{ validName.data }}»</button>
        </form>
        <div v-for="tag in matches" :key="tag.id">
          <div class="flex items-center">
            <button
              type="button" class="grid size-11 shrink-0 place-items-center rounded-lg hover:bg-elevated"
              :aria-label="`Настройки тега «${tag.name}»`" :aria-expanded="managing === tag.id" :aria-disabled="locked"
              @mousedown.left.prevent @click="manage(tag)"
            ><span class="block size-3.5 rounded-full" :style="{ backgroundColor: boardPalette[tag.color] }" /></button>
            <button
              type="button" class="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-2 rounded-lg py-1.5 pe-2.5 text-start text-sm hover:bg-elevated"
              :aria-pressed="selectedIds.has(tag.id)" :aria-disabled="locked || (full && !selectedIds.has(tag.id))"
              @mousedown.left.prevent @click="toggle(tag)"
            >
              <span class="min-w-0 wrap-anywhere">{{ tag.name }}</span>
              <UIcon v-if="selectedIds.has(tag.id)" name="i-lucide-check" class="size-4 shrink-0" aria-hidden="true" />
            </button>
          </div>
          <div v-if="managing === tag.id" class="rounded-lg border border-default p-1">
            <form v-if="editing?.id === tag.id" class="min-w-0" @submit.prevent="rename" @keydown.esc.stop.prevent="!locked && cancelEdit()">
              <div class="flex gap-0.5">
                <input
                  ref="rename-input" v-model="nextName" type="text" enterkeyhint="done" maxlength="80" autocomplete="off"
                  aria-label="Название тега" :readonly="locked" class="h-11 min-w-0 flex-1 rounded-lg bg-elevated px-2.5 text-base outline-primary"
                >
                <UButton
                  type="submit" icon="i-lucide-check" aria-label="Сохранить название тега" color="neutral" variant="ghost"
                  class="size-11 shrink-0 justify-center" :aria-disabled="locked || !validRename.success"
                  @mousedown.left.prevent
                />
                <UButton
                  type="button" icon="i-lucide-x" aria-label="Отменить переименование" color="neutral" variant="ghost"
                  class="size-11 shrink-0 justify-center" :aria-disabled="locked" @mousedown.left.prevent @click="!locked && cancelEdit()"
                />
              </div>
              <p v-if="nextName.trim() && !validRename.success" class="px-2.5 py-1 text-sm text-error">{{ validRename.error.issues[0]?.message }}</p>
            </form>
            <template v-else>
              <div role="group" :aria-label="`Цвет тега «${tag.name}»`" class="grid grid-cols-3">
                <button
                  v-for="color in boardColors" :key="color" type="button"
                  class="grid min-h-11 place-items-center rounded-lg hover:bg-elevated"
                  :aria-label="boardColorNames[color]" :aria-pressed="tag.color === color" :aria-disabled="locked"
                  @mousedown.left.prevent @click="recolor(tag, color)"
                >
                  <span
                    class="block size-3.5 rounded-full" :class="{ 'outline-2 outline-offset-2 outline-primary': tag.color === color }"
                    :style="{ backgroundColor: boardPalette[color] }"
                  />
                </button>
              </div>
              <UButton
                label="Переименовать" color="neutral" variant="ghost" block class="min-h-11 justify-start"
                :aria-disabled="locked" @mousedown.left.prevent @click="edit(tag)"
              />
              <UButton
                label="Удалить" color="error" variant="ghost" block class="min-h-11 justify-start"
                :aria-disabled="locked" @mousedown.left.prevent @click="!locked && (deletion = tag)"
              />
            </template>
          </div>
        </div>
      </template>
    </UPopover>
    <UModal
      :open="!!deletion" :title="`Удалить тег «${deletion?.name ?? ''}»?`" :description="deletionDescription"
      :close="false" :dismissible="!locked" :ui="{ content: 'max-w-sm', title: 'wrap-anywhere' }"
      :content="{ onCloseAutoFocus: restoreAfterDelete }" @update:open="!$event && (deletion = undefined)"
    >
      <template #footer>
        <div class="ms-auto flex gap-2">
          <UButton color="neutral" variant="ghost" class="min-h-11" :disabled="locked" @click="deletion = undefined">Отмена</UButton>
          <UButton color="error" class="min-h-11" :loading="locked" @click="remove">Удалить</UButton>
        </div>
      </template>
    </UModal>
  </div>
</template>
