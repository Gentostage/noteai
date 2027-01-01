<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import { boardCardCount, boardColorNames, boardColors, boardPalette, type BoardCard, type BoardColor, type BoardColumn, type BoardTag } from '#shared/boards'
import type { EntryCommand } from '#shared/planner'
import { workspaceViewport } from '~/composables/useWorkspaceViewport'
import { boardDueLabel } from '~/utils/boardDates'
import { calendarPeriod, calendarTime } from '~/utils/plannerCalendar'

const props = defineProps<{
  column: BoardColumn
  timeZone: string
  day: string
  lastColumn: boolean
  tagsById: ReadonlyMap<string, BoardTag>
  pending: boolean
  totalCardCount: number
  collapsed: boolean
  canMoveLeft: boolean
  canMoveRight: boolean
  change: (command: EntryCommand) => Promise<boolean>
  createCard: (parentId: string, title: string) => Promise<boolean>
}>()
const emit = defineEmits<{
  open: [id: string, opener: HTMLElement]
  move: [id: string, direction: -1 | 1]
  remove: [id: string, opener: HTMLElement]
  toggle: [id: string]
  shelve: [id: string, version: number, cardCount: number]
  cardKeydown: [event: KeyboardEvent, card: BoardCard]
}>()

type Edit = { mode: 'card' } | { mode: 'rename', version: number, title: string }

const { vChatRow } = useChatHighlights()
const { wide } = inject(workspaceViewport)!
const attachmentUrl = useAttachmentUrl()
const menuButton = useTemplateRef<HTMLButtonElement>('menuButton')
const expandButton = useTemplateRef<HTMLButtonElement>('expandButton')
const addButton = useTemplateRef<HTMLButtonElement>('addButton')
const renameInput = useTemplateRef<HTMLInputElement>('renameInput')
const cardInput = useTemplateRef<HTMLInputElement>('cardInput')
const list = useTemplateRef<HTMLElement>('list')
const edit = shallowRef<Edit>()
const title = ref('')
const idPrefix = useId()
const time = computed(() => calendarTime(props.timeZone))
const compact = computed(() => props.collapsed && wide.value)
const swatches: (BoardColor | null)[] = [null, ...boardColors]
const menuOpen = ref(false)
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

function toggle(fromMenu = false) {
  // Вслед за выбором на pointerup может прийти click по тому же пункту.
  if (fromMenu && !menuOpen.value) return
  menuOpen.value = false
  moveFocusFromMenu = fromMenu
  emit('toggle', props.column.id)
  void nextTick(() => {
    const target = props.collapsed ? expandButton.value : menuButton.value
    target?.focus({ preventScroll: true })
  })
}

function setColor(color: BoardColor | null) {
  if (props.pending || color === props.column.color) return
  void props.change({ op: 'update', id: props.column.id, expectedVersion: props.column.version, color })
}

function sortColumn(by: 'dueDate' | 'title') {
  if (props.pending || props.totalCardCount < 2) return
  void props.change({ op: 'sortColumn', id: props.column.id, expectedVersion: props.column.version, by })
}

function shelveColumn() {
  if (props.pending || !props.totalCardCount) return
  emit('shelve', props.column.id, props.column.version, props.totalCardCount)
}

const actions = computed(() => [
  [
    { label: 'Переименовать', disabled: props.pending, onSelect: rename },
    { label: props.collapsed ? 'Развернуть' : 'Свернуть', onSelect: () => toggle(true) },
  ],
  swatches.map(color => ({
    type: 'checkbox' as const,
    slot: 'swatch' as const,
    label: color ? boardColorNames[color] : 'Без цвета',
    class: 'size-11 shrink-0 items-center justify-center p-0',
    checked: props.column.color === color,
    disabled: props.pending,
    background: color ? boardPalette[color] : 'var(--ui-border-accented)',
    onSelect: () => setColor(color),
  })),
  [
    { label: 'Сначала ближайший срок', disabled: props.pending || props.totalCardCount < 2, onSelect: () => sortColumn('dueDate') },
    { label: 'По названию', disabled: props.pending || props.totalCardCount < 2, onSelect: () => sortColumn('title') },
  ],
  [
    { label: 'Левее', disabled: props.pending || !props.canMoveLeft, onSelect: () => emit('move', props.column.id, -1) },
    { label: 'Правее', disabled: props.pending || !props.canMoveRight, onSelect: () => emit('move', props.column.id, 1) },
    { label: 'Всё в архив', disabled: props.pending || !props.totalCardCount, onSelect: shelveColumn },
    { label: 'Удалить', color: 'error', disabled: props.pending, onSelect: remove },
  ],
] satisfies DropdownMenuItem[][])

function hideCover(event: Event) {
  if (event.currentTarget instanceof HTMLImageElement) event.currentTarget.hidden = true
}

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
  const changed = current.mode === 'rename'
    ? await props.change({ op: 'update', id: props.column.id, expectedVersion: current.version, title: name })
    : await props.createCard(props.column.id, name)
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
  <section
    class="board-column" :class="{ 'has-color': column.color, 'is-compact': compact }"
    :style="column.color ? { '--board-column-color': boardPalette[column.color] } : undefined"
    data-testid="board-column" :data-board-column="column.id" :data-collapsed="collapsed ? 'true' : undefined"
    :aria-label="column.title"
  >
    <div v-if="!compact" class="column-header">
      <form v-if="edit?.mode === 'rename'" class="min-w-0 flex-1" @submit.prevent="submit">
        <input
          ref="renameInput" v-model="title" class="board-input" :maxlength="300"
          aria-label="Название колонки" @keydown.esc.stop.prevent="closeEdit"
        >
      </form>
      <template v-else>
        <h2 class="column-title" :title="column.title" :aria-describedby="column.cards.length ? `${idPrefix}-count` : undefined">
          {{ column.title }}
        </h2>
        <span v-if="column.cards.length" :id="`${idPrefix}-count`" class="column-count">
          <span aria-hidden="true">{{ column.cards.length }}</span>
          <span class="sr-only">{{ boardCardCount(column.cards.length) }}</span>
        </span>
      </template>
      <UDropdownMenu
        v-model:open="menuOpen" :items="actions" :content="{ align: 'end', onCloseAutoFocus: closeMenuFocus }" :modal="false"
        :ui="{ item: 'min-h-11 items-center', content: 'board-column-actions w-[316px] max-w-(--reka-dropdown-menu-content-available-width)' }"
      >
        <button
          ref="menuButton" type="button" class="column-menu" data-testid="board-column-menu"
          :aria-label="`Меню колонки «${column.title}»`"
        >
          <UIcon name="i-lucide-ellipsis" class="size-4" aria-hidden="true" />
        </button>
        <template #swatch="{ item }">
          <span class="sr-only">{{ item.label }}</span>
          <span
            class="column-color-swatch size-3.5 rounded-full" :class="{ 'outline-2 outline-offset-2 outline-primary': item.checked }"
            :style="{ backgroundColor: item.background }" :title="item.label" aria-hidden="true"
          />
        </template>
      </UDropdownMenu>
    </div>

    <button
      v-if="collapsed" ref="expandButton" type="button" class="expand-column" data-testid="board-expand-column"
      :aria-label="compact ? `Развернуть ${column.title}` : undefined"
      :aria-describedby="compact && column.cards.length ? `${idPrefix}-count` : undefined"
      aria-expanded="false" @click="toggle()"
    >
      <template v-if="compact">
        <span class="compact-title" :title="column.title">{{ column.title }}</span>
        <span v-if="column.cards.length" :id="`${idPrefix}-count`" class="column-count">
          <span aria-hidden="true">{{ column.cards.length }}</span>
          <span class="sr-only">{{ boardCardCount(column.cards.length) }}</span>
        </span>
      </template>
      <template v-else>Показать карточки</template>
    </button>
    <div v-else ref="list" class="card-list" data-testid="board-card-list" data-board-card-list>
      <button
        v-for="card in column.cards" :key="card.id" v-chat-row="card" type="button"
        class="board-card" data-testid="board-card" :data-board-card="card.id"
        :aria-label="card.title || 'Без названия'"
        :aria-describedby="card.tags.length || card.dueDate || card.checklist || card.related.length ? `${idPrefix}-${card.id}` : undefined"
        aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
        @click="emit('open', card.id, $event.currentTarget as HTMLElement)" @keydown="emit('cardKeydown', $event, card)"
      >
        <img
          v-if="card.coverId" :key="card.coverId" :src="attachmentUrl(card.coverId)" class="card-cover"
          data-testid="board-card-cover" alt="" loading="lazy" decoding="async" draggable="false" @error="hideCover"
        >
        <span class="card-title">{{ card.title || 'Без названия' }}</span>
        <span v-if="card.tags.length || card.dueDate || card.checklist || card.related.length" :id="`${idPrefix}-${card.id}`">
          <span v-if="card.tags.length || card.dueDate || card.checklist" class="card-metadata">
            <template v-for="id in card.tags" :key="id">
              <BoardTag v-if="tagsById.has(id)" :tag="tagsById.get(id)!" />
            </template>
            <time v-if="card.dueDate" :datetime="card.dueDate" :class="{ 'is-overdue': !lastColumn && card.dueDate < day }">
              <span class="sr-only">{{ !lastColumn && card.dueDate < day ? 'Просрочено. ' : 'Срок. ' }}</span>
              {{ boardDueLabel(card.dueDate, day) }}
            </time>
            <span v-if="card.checklist">
              <span class="sr-only">Выполнено пунктов </span>{{ card.checklist.done }} из {{ card.checklist.total }}
            </span>
          </span>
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

    <template v-if="!collapsed">
      <form v-if="edit?.mode === 'card'" class="mt-2" @submit.prevent="submit">
        <input
          ref="cardInput" v-model="title" class="board-input" :maxlength="300" aria-label="Новая карточка"
          placeholder="Название" @keydown.esc.stop.prevent="closeEdit"
        >
      </form>
      <button v-else ref="addButton" type="button" class="add-card" data-testid="board-add-card" @click="create">+ Карточка</button>
    </template>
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

.board-column.has-color {
  background: color-mix(in srgb, var(--board-column-color) 11%, var(--ui-bg-elevated));
}

.board-column.is-drop-target {
  background: color-mix(in srgb, var(--ui-primary) 14%, var(--ui-bg-elevated));
  box-shadow: inset 0 0 0 2px var(--ui-primary);
}

.board-column.is-compact {
  flex: 0 0 46px;
  min-width: 46px;
  padding: 0;
  overflow: hidden;
}

.is-compact .expand-column {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 162px;
  padding: 16px 0;
  writing-mode: vertical-rl;
}

.compact-title {
  min-height: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

:global(.board-column-actions [data-slot="group"]:has(.column-color-swatch)) {
  display: flex;
  flex-wrap: wrap;
}

.column-header {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
}

.column-title {
  min-width: 0;
  padding: 7px 0 7px 6px;
  color: var(--ui-text-muted);
  font-size: 14px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.column-count {
  flex: none;
  color: var(--ui-text-muted);
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}

.column-menu {
  display: grid;
  flex: none;
  place-items: center;
  min-width: 32px;
  min-height: 32px;
  margin-inline-start: auto;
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
  min-height: 44px;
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

.card-cover {
  display: block;
  width: calc(100% + 24px);
  max-width: none;
  height: 84px;
  margin: -10px -12px 9px;
  border-radius: 10px 10px 0 0;
  object-fit: cover;
  background: var(--ui-bg-elevated);
}

.card-cover[hidden] { display: none; }

.card-title {
  display: block;
  color: var(--ui-text-highlighted);
  font-weight: 500;
  overflow-wrap: anywhere;
}

.card-metadata {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px 8px;
  margin-top: 6px;
  color: var(--ui-text-muted);
  font-size: 13px;
}

.card-metadata .is-overdue { color: color-mix(in srgb, var(--ui-error) 72%, var(--ui-text-highlighted)); }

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

.add-card,
.expand-column {
  flex: none;
  min-height: 44px;
  padding-inline: 8px;
  border-radius: 8px;
  color: var(--ui-text-muted);
  font-size: 14px;
  text-align: start;
}

.add-card:hover,
.expand-column:hover,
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
