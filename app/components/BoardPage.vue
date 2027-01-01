<script setup lang="ts">
import { today } from '@internationalized/date'
import type { DropdownMenuItem } from '@nuxt/ui'
import { boardCardCount, maxCardTags, type Board, type BoardCard } from '#shared/boards'
import type { EntryCommand, EntryResult } from '#shared/planner'
import { RequestError } from '~/composables/useNoteApi'

const props = withDefaults(defineProps<{
  board: Board
  timeZone: string
  save: (commands: EntryCommand[], clientId?: string) => Promise<EntryResult>
  visible?: boolean
}>(), { visible: true })
const emit = defineEmits<{
  open: [id: string, opener: HTMLElement]
  copied: [id: string]
  memory: []
  undoable: [groupId: string, title: string]
}>()

const columns = useTemplateRef<HTMLElement>('columns')
const columnInput = useTemplateRef<HTMLInputElement>('columnInput')
const addColumn = useTemplateRef<HTMLButtonElement>('addColumn')
const boardMenu = useTemplateRef<HTMLButtonElement>('boardMenu')
defineExpose({ focusMenu: () => boardMenu.value?.focus({ preventScroll: true }) })
const filterButton = useTemplateRef<HTMLButtonElement>('filterButton')
const filterInput = useTemplateRef<HTMLInputElement>('filterInput')
const filterId = useId()
const filterOpen = ref(false)
const search = ref('')
const searchText = computed(() => search.value.trim().toLocaleLowerCase('ru'))
const selectedTags = ref<string[]>([])
const filterTags = computed(() => {
  const assigned = new Set(props.board.columns.flatMap(column => column.cards.flatMap(card => card.tags)))
  return props.board.tags.filter(tag => assigned.has(tag.id))
})
const filtering = computed(() => !!searchText.value || !!selectedTags.value.length)
const matchesCard = computed(() => {
  const name = searchText.value
  const tags = selectedTags.value
  return (card: BoardCard) => (!name || (card.title || 'Без названия').toLocaleLowerCase('ru').includes(name))
    && (!tags.length || card.tags.some(tag => tags.includes(tag)))
})

const collapsedKey = useAccountStorage().key(`board:${props.board.id}:collapsed-columns`)
const collapsed = shallowRef(readCollapsedColumns())
const pending = ref(false)
const { shown, onCardKeydown } = useBoardArrange(columns, toRef(props, 'board'), toRef(props, 'visible'), matchesCard, collapsed, pending, change)
const cardCounts = computed(() => new Map(props.board.columns.map(column => [column.id, column.cards.length])))
const tagsById = computed(() => new Map(shown.value.tags.map(tag => [tag.id, tag])))
const matchCount = computed(() => shown.value.columns.reduce((sum, column) => sum + column.cards.length, 0))
const day = ref(today(props.timeZone).toString())
const scheduleDay = useTimeBoundary(updateDay)
const adding = ref(false)
const title = ref('')
const confirmation = shallowRef<{ id: string, title: string, version: number, count: number }>()
const archiveOpen = ref(false)
let openingMemory = false
const boardActions = computed<DropdownMenuItem[]>(() => [
  { label: 'Архив', disabled: pending.value, onSelect: () => { archiveOpen.value = true } },
  { label: 'Копия доски', disabled: pending.value, onSelect: copyBoard },
  { label: 'Память', onSelect: () => { openingMemory = true } },
])
const toast = useToast()
let retry: { key: string, clientId: string } | undefined
let dialogFocus: HTMLElement | null | undefined
let openAfterArchive: string | undefined

function readCollapsedColumns() {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(collapsedKey) ?? '[]')
    if (Array.isArray(stored)) return new Set(stored.filter((id): id is string => typeof id === 'string'))
  }
  catch { /* Сворачивание доступно и без хранилища браузера. */ }
  return new Set<string>()
}

function toggleColumn(id: string) {
  const next = new Set(collapsed.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  collapsed.value = next
  try { localStorage.setItem(collapsedKey, JSON.stringify([...next])) }
  catch { /* Состояние остаётся в текущем окне. */ }
}

function updateDay() {
  const current = today(props.timeZone)
  day.value = current.toString()
  const midnight = current.add({ days: 1 }).toDate(props.timeZone).getTime()
  scheduleDay(props.visible ? performance.now() + midnight - Date.now() : Infinity)
}

onMounted(updateDay)
watch([() => props.timeZone, () => props.visible], updateDay)

watch(filterTags, (tags) => {
  const kept = selectedTags.value.filter(id => tags.some(tag => tag.id === id))
  if (kept.length !== selectedTags.value.length) selectedTags.value = kept
})

function resetFilter() {
  filterOpen.value = false
  search.value = ''
  if (selectedTags.value.length) selectedTags.value = []
}

function closeFilter() {
  resetFilter()
  filterButton.value?.focus({ preventScroll: true })
}

function toggleFilter() {
  if (filterOpen.value) closeFilter()
  else {
    filterOpen.value = true
    void nextTick(() => filterInput.value?.focus({ preventScroll: true }))
  }
}

function toggleTag(id: string) {
  const tags = selectedTags.value
  selectedTags.value = tags.includes(id) ? tags.filter(tag => tag !== id) : [...tags, id]
}

async function send(command: EntryCommand): Promise<EntryResult | undefined> {
  if (pending.value) return
  pending.value = true
  const key = JSON.stringify(command)
  if (retry?.key !== key) retry = { key, clientId: newClientId() }
  try {
    const result = await props.save([command], retry.clientId)
    await nextTick()
    retry = undefined
    return result
  }
  catch (error) {
    toast.add({
      color: 'error',
      title: error instanceof RequestError ? error.message : 'Не удалось сохранить. Проверьте подключение.',
    })
  }
  finally { pending.value = false }
}

async function change(command: EntryCommand) {
  return !!await send(command)
}

async function copyBoard() {
  const { id, version } = props.board
  const result = await send({ op: 'copy', id, expectedVersion: version, ref: 'copy' })
  const copy = result?.refs.copy
  if (copy && props.visible) emit('copied', copy)
}

function closeBoardMenu(event: Event) {
  if (archiveOpen.value || openingMemory) event.preventDefault()
  if (openingMemory) {
    openingMemory = false
    emit('memory')
  }
}

function openArchivedCard(id: string) {
  openAfterArchive = id
  archiveOpen.value = false
}

function afterArchiveClosed() {
  const id = openAfterArchive
  openAfterArchive = undefined
  const opener = boardMenu.value
  if (!props.visible || !opener) return
  if (id) emit('open', id, opener)
  else opener.focus({ preventScroll: true })
}

function restoreCard(card: BoardCard) {
  return change({ op: 'shelve', id: card.id, expectedVersion: card.version, shelved: false })
}

async function shelveColumn(id: string, expectedVersion: number, expectedCardCount: number) {
  const result = await send({ op: 'shelveColumn', id, expectedVersion, expectedCardCount })
  if (result) emit('undoable', result.groupId, 'Карточки в архиве')
}

async function createCard(parentId: string, title: string) {
  const tags = selectedTags.value
  if (tags.length > maxCardTags) {
    toast.add({ color: 'error', title: `Карточка может содержать до ${maxCardTags} тегов. Снимите часть тегов в отборе.` })
    return false
  }
  return change({
    op: 'create', area: 'boards', parentId, title,
    ...(tags.length && { addTags: tags.map(id => ({ id })) }),
  })
}

function startColumn() {
  if (pending.value) return
  adding.value = true
  void nextTick(() => columnInput.value?.focus())
}

function stopColumn() {
  adding.value = false
  title.value = ''
  void nextTick(() => addColumn.value?.focus())
}

async function submitColumn() {
  const name = title.value.trim()
  if (!name || !await change({ op: 'create', area: 'boards', parentId: props.board.id, folder: true, title: name })) return
  if (adding.value && title.value.trim() === name) stopColumn()
}

function columnMenu(id: string) {
  return columns.value?.querySelector<HTMLElement>(`[data-board-column="${CSS.escape(id)}"] [data-testid="board-column-menu"]`)
}

async function moveColumn(id: string, direction: -1 | 1) {
  const siblings = props.board.columns
  const index = siblings.findIndex(column => column.id === id)
  const column = siblings[index]
  if (!column || !siblings[index + direction]) return
  const beforeId = siblings[index + (direction === -1 ? -1 : 2)]?.id ?? null
  if (await change({ op: 'move', area: 'boards', id, expectedVersion: column.version, parentId: props.board.id, beforeId })) {
    columnMenu(id)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}

function confirmRemoval(id: string, opener: HTMLElement) {
  if (pending.value) return
  const column = props.board.columns.find(item => item.id === id)
  if (!column) return
  const count = column.cards.length + props.board.archive.filter(card => card.parentId === id).length
  dialogFocus = opener
  confirmation.value = { id, title: column.title, version: column.version, count }
}

function closeRemoval() {
  confirmation.value = undefined
}

watch(() => props.visible, (visible) => {
  if (!visible) {
    resetFilter()
    closeRemoval()
    openAfterArchive = undefined
    archiveOpen.value = false
  }
})

function restoreDialogFocus(event: Event) {
  event.preventDefault()
  const target = dialogFocus?.isConnected ? dialogFocus : addColumn.value ?? columns.value
  if (props.visible) target?.focus({ preventScroll: true })
  dialogFocus = undefined
}

async function removeColumn() {
  const column = confirmation.value
  if (!column) return
  const siblings = props.board.columns
  const index = siblings.findIndex(item => item.id === column.id)
  const next = siblings[index + 1] ?? siblings[index - 1]
  if (!await change({ op: 'delete', id: column.id, expectedVersion: column.version, expectedCardCount: column.count })) return
  dialogFocus = (next && columnMenu(next.id)) || addColumn.value
  closeRemoval()
}
</script>

<template>
  <main
    v-show="visible" class="board-page flex min-h-0 min-w-0 flex-1 flex-col" data-testid="board-page"
    :aria-label="board.title || 'Доска'"
  >
    <Teleport v-if="visible" to="#page-actions">
      <h1 class="page-title flex-1">{{ board.title || 'Без названия' }}</h1>
      <button
        ref="filterButton" type="button" class="board-action" :class="{ 'is-filtering': filtering }"
        aria-label="Отбор карточек" title="Отбор карточек"
        :aria-expanded="filterOpen" :aria-controls="filterOpen ? filterId : undefined" @click="toggleFilter"
      >
        <UIcon name="i-lucide-search" class="size-[19px]" aria-hidden="true" />
      </button>
      <UDropdownMenu
        :items="boardActions" :modal="false" :ui="{ item: 'min-h-11' }"
        :content="{ align: 'end', onCloseAutoFocus: closeBoardMenu }"
      >
        <button ref="boardMenu" type="button" class="board-action" data-testid="board-menu" aria-label="Меню доски" title="Меню доски">
          <UIcon name="i-lucide-ellipsis" class="size-[19px]" aria-hidden="true" />
        </button>
      </UDropdownMenu>
    </Teleport>

    <div v-if="filterOpen" :id="filterId" class="board-filter" @keydown.esc.stop.prevent="closeFilter">
      <input
        ref="filterInput" v-model="search" type="search" class="board-filter-input" :maxlength="300"
        aria-label="Найти по названию карточки" placeholder="Найти"
      >
      <div v-if="filterTags.length" class="board-filter-tags" role="group" aria-label="Отбор по тегам">
        <button
          v-for="tag in filterTags" :key="tag.id" type="button" class="board-filter-tag"
          :aria-pressed="selectedTags.includes(tag.id)" @click="toggleTag(tag.id)"
        >
          <BoardTag :tag="tag" />
        </button>
      </div>
      <p class="sr-only" role="status">{{ filtering ? boardCardCount(matchCount) : '' }}</p>
    </div>

    <div ref="columns" class="board-columns" data-testid="board-columns" tabindex="0" role="region" aria-label="Колонки">
      <BoardColumn
        v-for="(column, index) in shown.columns" :key="column.id"
        :column="column" :time-zone="timeZone" :pending="pending" :change="change"
        :day="day" :last-column="index === shown.columns.length - 1" :tags-by-id="tagsById" :create-card="createCard"
        :total-card-count="cardCounts.get(column.id) ?? 0" :collapsed="collapsed.has(column.id)"
        :can-move-left="index > 0" :can-move-right="index < shown.columns.length - 1"
        @open="(id, opener) => emit('open', id, opener)" @card-keydown="onCardKeydown"
        @move="moveColumn" @remove="confirmRemoval" @toggle="toggleColumn" @shelve="shelveColumn"
      />
      <form v-if="adding" class="new-column" @submit.prevent="submitColumn">
        <input
          ref="columnInput" v-model="title" class="column-input" :maxlength="300"
          aria-label="Новая колонка" placeholder="Название" @keydown.esc.stop.prevent="stopColumn"
        >
      </form>
      <button v-else ref="addColumn" type="button" class="add-column" data-testid="board-add-column" @click="startColumn">
        + Колонка
      </button>
    </div>

    <BoardArchive
      :open="archiveOpen" :cards="board.archive" :pending="pending" :restore="restoreCard"
      @close="archiveOpen = false" @open-card="openArchivedCard" @closed="afterArchiveClosed"
    />

    <UModal
      :open="!!confirmation" :title="confirmation ? `Удалить колонку «${confirmation.title}»?` : 'Удалить колонку?'"
      :description="confirmation ? `В колонке ${boardCardCount(confirmation.count)}.` : undefined" :close="false" :dismissible="!pending"
      :ui="{ title: 'wrap-anywhere', content: 'max-w-sm' }" :content="{ onCloseAutoFocus: restoreDialogFocus }"
      @update:open="!$event && !pending && closeRemoval()"
    >
      <template #body>
        <div class="flex justify-end gap-2">
          <UButton type="button" color="neutral" variant="ghost" autofocus :disabled="pending" @click="closeRemoval">Отмена</UButton>
          <UButton type="button" color="error" :loading="pending" :disabled="!confirmation" @click="removeColumn">Удалить</UButton>
        </div>
      </template>
    </UModal>
  </main>
</template>

<style scoped>
.board-action {
  display: grid;
  flex: none;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: 10px;
  color: var(--ui-text-muted);
}

.board-action:hover { color: var(--ui-text-highlighted); }
.board-action.is-filtering { color: var(--ui-primary); }

.board-filter {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 6px;
  max-height: 40%;
  overflow: auto;
  padding: 2px 18px 8px;
}

.board-filter-input {
  min-width: 0;
  width: 220px;
  max-width: 100%;
  min-height: 44px;
  padding-inline: 12px;
  border-radius: 10px;
  background: var(--ui-bg-elevated);
}

.board-filter-tags {
  display: flex;
  flex: 1 1 140px;
  flex-wrap: wrap;
  gap: 0 6px;
  min-width: 0;
}

.board-filter-tag {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  max-width: 100%;
  padding: 2px;
  border-radius: 9px;
  text-align: start;
}

.board-filter-tag :deep(.board-tag) {
  min-height: 34px;
  padding-inline: 11px;
  font-size: 14px;
}

.board-filter-tag[aria-pressed="true"] :deep(.board-tag) {
  box-shadow: 0 0 0 2px var(--board-tag-color);
}

.board-columns {
  position: relative;
  display: flex;
  flex: 1;
  align-items: flex-start;
  gap: 12px;
  min-height: 0;
  overflow-x: auto;
  overflow-y: hidden;
  overscroll-behavior-x: contain;
  padding: 8px 18px 18px;
}

.board-columns:focus-visible {
  outline: 2px solid var(--ui-primary);
  outline-offset: -2px;
  border-radius: 8px;
}

.add-column {
  flex: none;
  min-height: 44px;
  padding-inline: 8px;
  border-radius: 8px;
  color: var(--ui-text-muted);
  font-size: 14px;
  white-space: nowrap;
}

.add-column:hover { color: var(--ui-text-highlighted); }
.new-column { flex: 0 0 164px; }

.column-input {
  width: 100%;
  min-height: 44px;
  padding-inline: 12px;
  border-radius: 8px;
  background: var(--ui-bg);
  outline: 2px solid var(--ui-primary);
  outline-offset: -2px;
}

.board-columns :deep(.board-card-placeholder) {
  flex: none;
  border-radius: 10px;
  background: var(--ui-bg);
  box-shadow: 0 0 0 1px var(--ui-border);
  opacity: 0.45;
}

.board-columns.is-arranging {
  cursor: grabbing;
  overflow-anchor: none;
}

.board-columns.is-arranging :deep(.board-card:enabled) { cursor: grabbing; }

@media (max-width: 820px) {
  .board-filter-input { width: 100%; font-size: 16px; }

  .board-columns:not(.is-arranging) {
    scroll-snap-type: x mandatory;
    scroll-padding-inline: 18px;
  }

  .add-column,
  .new-column { scroll-snap-align: start; }
}
</style>
