<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { BoardCard, BoardColumn } from '#shared/boards'
import type { EntryCommand } from '#shared/planner'
import { calendarPeriod, calendarTime } from '~/utils/plannerCalendar'

const props = defineProps<{
  column: BoardColumn
  timeZone: string
  pending: boolean
  canMoveLeft: boolean
  canMoveRight: boolean
  change: (command: EntryCommand) => Promise<boolean>
}>()
const emit = defineEmits<{
  open: [id: string, opener: HTMLElement]
  move: [id: string, direction: -1 | 1]
  remove: [id: string, opener: HTMLElement]
  cardKeydown: [event: KeyboardEvent, card: BoardCard]
}>()

type Edit = { mode: 'card' } | { mode: 'rename', version: number, title: string }

const { vChatRow } = useChatHighlights()
const menuButton = useTemplateRef<HTMLButtonElement>('menuButton')
const addButton = useTemplateRef<HTMLButtonElement>('addButton')
const renameInput = useTemplateRef<HTMLInputElement>('renameInput')
const cardInput = useTemplateRef<HTMLInputElement>('cardInput')
const list = useTemplateRef<HTMLElement>('list')
const edit = shallowRef<Edit>()
const title = ref('')
const idPrefix = useId()
const time = computed(() => calendarTime(props.timeZone))
let moveFocusFromMenu = false

function rename() {
  moveFocusFromMenu = true
  const { title: original, version } = props.column
  edit.value = { mode: 'rename', version, title: original }
  title.value = original
  void nextTick(() => {
    renameInput.value?.focus({ preventScroll: true })
    renameInput.value?.select()
  })
}

function remove() {
  if (!menuButton.value) return
  moveFocusFromMenu = true
  emit('remove', props.column.id, menuButton.value)
}

function closeMenuFocus(event: Event) {
  if (moveFocusFromMenu) event.preventDefault()
  moveFocusFromMenu = false
}

const actions = computed<DropdownMenuItem[]>(() => [
  { label: 'Переименовать', disabled: props.pending, onSelect: rename },
  { label: 'Левее', disabled: props.pending || !props.canMoveLeft, onSelect: () => emit('move', props.column.id, -1) },
  { label: 'Правее', disabled: props.pending || !props.canMoveRight, onSelect: () => emit('move', props.column.id, 1) },
  { label: 'Удалить', color: 'error', disabled: props.pending, onSelect: remove },
])

function create() {
  if (props.pending) return
  edit.value = { mode: 'card' }
  title.value = ''
  void nextTick(() => cardInput.value?.focus({ preventScroll: true }))
}

function closeEdit() {
  const button = edit.value?.mode === 'rename' ? menuButton : addButton
  edit.value = undefined
  title.value = ''
  void nextTick(() => button.value?.focus({ preventScroll: true }))
}

async function submit() {
  const current = edit.value
  const name = title.value.trim()
  if (!current || !name || props.pending) return
  if (current.mode === 'rename' && name === current.title) {
    closeEdit()
    return
  }
  const changed = await props.change(current.mode === 'rename'
    ? { op: 'update', id: props.column.id, expectedVersion: current.version, title: name }
    : { op: 'create', area: 'boards', parentId: props.column.id, title: name })
  if (!changed || edit.value !== current) return
  if (current.mode === 'rename') {
    closeEdit()
    return
  }
  if (title.value.trim() === name) title.value = ''
  if (document.activeElement === cardInput.value && list.value) list.value.scrollTop = list.value.scrollHeight
}
</script>

<template>
  <section class="board-column" data-testid="board-column" :data-board-column="column.id" :aria-label="column.title">
    <div class="column-header">
      <form v-if="edit?.mode === 'rename'" class="min-w-0 flex-1" @submit.prevent="submit">
        <input
          ref="renameInput" v-model="title" class="board-input" :maxlength="300"
          aria-label="Название колонки" @keydown.esc.stop.prevent="closeEdit"
        >
      </form>
      <h2 v-else class="column-title" :title="column.title">{{ column.title }}</h2>
      <UDropdownMenu
        :items="actions" :content="{ align: 'end', onCloseAutoFocus: closeMenuFocus }" :modal="false"
      >
        <button
          ref="menuButton" type="button" class="column-menu" data-testid="board-column-menu"
          :aria-label="`Меню колонки «${column.title}»`"
        >
          <UIcon name="i-lucide-ellipsis" class="size-4" aria-hidden="true" />
        </button>
      </UDropdownMenu>
    </div>

    <div ref="list" class="card-list" data-testid="board-card-list" data-board-card-list>
      <button
        v-for="card in column.cards" :key="card.id" v-chat-row="card" type="button"
        class="board-card" data-testid="board-card" :data-board-card="card.id"
        :aria-label="card.title || 'Без названия'" :aria-describedby="card.related.length ? `${idPrefix}-${card.id}` : undefined"
        aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
        @click="emit('open', card.id, $event.currentTarget as HTMLElement)" @keydown="emit('cardKeydown', $event, card)"
      >
        <span class="card-title">{{ card.title || 'Без названия' }}</span>
        <span v-if="card.related.length" :id="`${idPrefix}-${card.id}`">
          <span v-for="relation in card.related" :key="relation.id" class="card-relation">
            <UIcon
              :name="relation.done === null ? 'i-lucide-file-text' : relation.done ? 'i-lucide-square-check' : 'i-lucide-square'"
              class="size-4 shrink-0" aria-hidden="true"
            />
            <span v-if="relation.done" class="sr-only">Выполнено.</span>
            <span class="relation-title" :class="{ 'line-through': relation.done }" :title="relation.title">
              {{ relation.title || 'Без названия' }}
            </span>
            <span v-if="relation.area === 'planner' && !relation.done" class="relation-date">{{ calendarPeriod(relation, time) }}</span>
          </span>
        </span>
      </button>
    </div>

    <form v-if="edit?.mode === 'card'" class="mt-2" @submit.prevent="submit">
      <input
        ref="cardInput" v-model="title" class="board-input" :maxlength="300" aria-label="Новая карточка"
        placeholder="Название" @keydown.esc.stop.prevent="closeEdit"
      >
    </form>
    <button v-else ref="addButton" type="button" class="add-card" data-testid="board-add-card" @click="create">+ Карточка</button>
  </section>
</template>

<style scoped>
.board-column {
  display: flex;
  flex: 1 1 0;
  flex-direction: column;
  min-width: 164px;
  max-width: 300px;
  max-height: 100%;
  padding: 6px 8px 8px;
  border-radius: 14px;
  background: var(--ui-bg-elevated);
}

.column-header {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
}

.column-title {
  flex: 1;
  min-width: 0;
  padding: 7px 6px;
  color: var(--ui-text-muted);
  font-size: 14px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.column-menu {
  display: grid;
  flex: none;
  place-items: center;
  min-width: 32px;
  min-height: 32px;
  border-radius: 8px;
  color: var(--ui-text-muted);
}

.card-list {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 12px;
  padding: 1px;
  overflow-y: auto;
  overscroll-behavior-y: contain;
}

.board-card {
  display: block;
  flex: none;
  width: 100%;
  min-width: 0;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--ui-bg);
  box-shadow: 0 0 0 1px var(--ui-border);
  text-align: start;
  user-select: none;
  -webkit-touch-callout: none;
}

.board-card.is-drag-source {
  position: absolute;
  inset: 0 auto auto 0;
  width: 0;
  min-height: 0;
  height: 0;
  overflow: hidden;
  padding: 0;
  opacity: 0;
  pointer-events: none;
}

.dark .board-card { background: #2c2d31; }

.card-title {
  display: block;
  color: var(--ui-text-highlighted);
  font-weight: 500;
  overflow-wrap: anywhere;
}

.card-relation {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 5px;
  color: var(--ui-text-muted);
  font-size: 13px;
}

.relation-title,
.relation-date {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.relation-date { max-width: 48%; margin-inline-start: auto; }
.relation-date:empty { display: none; }

.add-card {
  flex: none;
  min-height: 44px;
  padding-inline: 8px;
  border-radius: 8px;
  color: var(--ui-text-muted);
  font-size: 14px;
  text-align: start;
}

.add-card:hover,
.column-menu:hover { color: var(--ui-text-highlighted); }

.board-input {
  width: 100%;
  min-width: 0;
  min-height: 44px;
  padding-inline: 12px;
  border-radius: 8px;
  background: var(--ui-bg);
  outline: 2px solid var(--ui-primary);
  outline-offset: -2px;
}

@media (max-width: 820px) {
  .board-column {
    flex: 0 0 calc(100% - 42px);
    min-width: 0;
    max-width: none;
    scroll-snap-align: start;
  }
}

@media (max-width: 820px), (pointer: coarse) {
  .column-menu { min-width: 44px; min-height: 44px; }
}

@media (pointer: fine) {
  .board-card:enabled { cursor: grab; }
}
</style>
