<script setup lang="ts">
import { boardCardCount, type Board } from '#shared/boards'
import type { EntryCommand } from '#shared/planner'
import { RequestError } from '~/composables/useNoteApi'

const props = withDefaults(defineProps<{
  board: Board
  timeZone: string
  save: (commands: EntryCommand[], clientId?: string) => Promise<void>
  visible?: boolean
}>(), { visible: true })
const emit = defineEmits<{ open: [id: string, opener: HTMLElement] }>()

const columns = useTemplateRef<HTMLElement>('columns')
const columnInput = useTemplateRef<HTMLInputElement>('columnInput')
const addColumn = useTemplateRef<HTMLButtonElement>('addColumn')
const pending = ref(false)
const { shown, onCardKeydown } = useBoardArrange(columns, toRef(props, 'board'), toRef(props, 'visible'), pending, change)
const adding = ref(false)
const title = ref('')
const confirmation = ref<string>()
const deleting = computed(() => props.board.columns.find(column => column.id === confirmation.value))
const toast = useToast()
let retry: { key: string, clientId: string } | undefined
let dialogFocus: HTMLElement | null | undefined

const confirmationDescription = computed(() => {
  const count = deleting.value?.cards.length
  return count ? `В колонке ${boardCardCount(count)}.` : undefined
})

async function change(command: EntryCommand) {
  if (pending.value) return false
  pending.value = true
  const key = JSON.stringify(command)
  if (retry?.key !== key) retry = { key, clientId: newClientId() }
  try {
    await props.save([command], retry.clientId)
    await nextTick()
    retry = undefined
    return true
  }
  catch (error) {
    toast.add({
      color: 'error',
      title: error instanceof RequestError ? error.message : 'Не удалось сохранить. Проверьте подключение.',
    })
    return false
  }
  finally { pending.value = false }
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
  dialogFocus = opener
  confirmation.value = id
}

function closeRemoval() {
  confirmation.value = undefined
}

watch(() => props.visible, (visible) => { if (!visible) closeRemoval() })

function restoreDialogFocus(event: Event) {
  event.preventDefault()
  const target = dialogFocus?.isConnected ? dialogFocus : addColumn.value ?? columns.value
  if (props.visible) target?.focus({ preventScroll: true })
  dialogFocus = undefined
}

async function removeColumn() {
  const column = deleting.value
  if (!column) return
  const siblings = props.board.columns
  const index = siblings.indexOf(column)
  const next = siblings[index + 1] ?? siblings[index - 1]
  if (!await change({ op: 'delete', id: column.id, expectedVersion: column.version, expectedCardCount: column.cards.length })) return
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
      <h1 class="page-title">{{ board.title || 'Без названия' }}</h1>
    </Teleport>

    <div ref="columns" class="board-columns" data-testid="board-columns" tabindex="0" role="region" aria-label="Колонки">
      <BoardColumn
        v-for="(column, index) in shown.columns" :key="column.id"
        :column="column" :time-zone="timeZone" :pending="pending" :change="change"
        :can-move-left="index > 0" :can-move-right="index < shown.columns.length - 1"
        @open="(id, opener) => emit('open', id, opener)" @card-keydown="onCardKeydown"
        @move="moveColumn" @remove="confirmRemoval"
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

    <UModal
      :open="!!confirmation" :title="deleting ? `Удалить колонку «${deleting.title}»?` : 'Удалить колонку?'"
      :description="confirmationDescription" :close="false" :dismissible="!pending"
      :ui="{ title: 'wrap-anywhere', content: 'max-w-sm' }" :content="{ onCloseAutoFocus: restoreDialogFocus }"
      @update:open="!$event && !pending && closeRemoval()"
    >
      <template #body>
        <div class="flex justify-end gap-2">
          <UButton type="button" color="neutral" variant="ghost" autofocus :disabled="pending" @click="closeRemoval">Отмена</UButton>
          <UButton type="button" color="error" :loading="pending" :disabled="!deleting" @click="removeColumn">Удалить</UButton>
        </div>
      </template>
    </UModal>
  </main>
</template>

<style scoped>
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
  .board-columns:not(.is-arranging) {
    scroll-snap-type: x mandatory;
    scroll-padding-inline: 18px;
  }

  .add-column,
  .new-column { scroll-snap-align: start; }
}
</style>
