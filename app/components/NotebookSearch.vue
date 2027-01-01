<script setup lang="ts">
import type { BoardSummary } from '#shared/boards'
import type { HelpPageAddress } from '#shared/help'
import type { Catalog } from '#shared/model'
import type { NotebookTree } from '#shared/planner'
import type { SearchGroup, SearchNote } from '#shared/search'

type Row = {
  key: string, title: string, hint?: string, excerpt?: string, done?: boolean, action?: boolean
  select: () => void
}
type Group = { name?: string, rows: Row[] }

const props = defineProps<{
  catalog?: Catalog
  tree: NotebookTree['items']
  tablesTitle: string
  boards: BoardSummary[]
  boardsTitle: string
}>()
const emit = defineEmits<{
  select: [id: string | null]
  table: [sectionId: string, collectionId: string, recordId?: string]
  profile: []
  journal: []
  changed: []
  open: [id: string]
  task: [id: string]
  board: [boardId: string, cardId?: string]
  help: [page: HelpPageAddress]
}>()
const dialog = useTemplateRef('dialog')
const field = useTemplateRef('field')
const list = useTemplateRef('list')
const opened = ref(false)
const text = ref('')
const query = computed(() => text.value.trim())
const term = computed(() => fold(query.value))
const { results, loading, failed, noteLimit, load } = useWorkspaceSearch(query)
const { send, pending } = useEntryAction(() => emit('changed'))
const selected = ref<string>()
const goLimit = ref(4)
const byId = computed(() => new Map(props.tree.map(entry => [entry.id, entry])))
const shortDate = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'short' })
let opener: HTMLElement | undefined

function show(trigger?: HTMLElement) {
  if (opened.value || !dialog.value) return
  opener = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : undefined)
  opened.value = true
  // На iPhone поле должно быть в DOM и получить фокус в самом обработчике нажатия.
  dialog.value.showModal()
  field.value?.focus({ preventScroll: true })
}

function close() {
  if (!opened.value || pending.value) return
  dialog.value?.close()
  opened.value = false
  text.value = ''
  selected.value = undefined
  goLimit.value = 4
  noteLimit.value = 4
  if (opener?.isConnected) opener.focus({ preventScroll: true })
  opener = undefined
}

defineExpose({ show, close, opened })

function fold(value: string) {
  return value.replaceAll('İ', 'I').toLowerCase().replaceAll('ё', 'е')
}

function Highlight({ value }: { value: string }) {
  const at = term.value ? fold(value).indexOf(term.value) : -1
  if (at < 0) return value
  const end = at + term.value.length
  // В узкой строке сокращаем контекст по краям, оставляя само совпадение видимым.
  const line = value.replace(/[\r\n\t]/g, ' ')
  return h('span', { class: 'flex items-baseline whitespace-pre' }, [
    at ? h('span', { dir: 'rtl', class: 'overflow-hidden text-ellipsis' }, h('bdi', line.slice(0, at).replace(/ $/, '\u00a0'))) : null,
    h('mark', { class: 'max-w-full shrink-0 overflow-hidden rounded-[3px] bg-primary/15 text-ellipsis text-inherit' }, line.slice(at, end)),
    end < line.length ? h('span', { class: 'shrink-[4] overflow-hidden text-ellipsis' }, line.slice(end)) : null,
  ])
}

function path(id: string | null) {
  const names: string[] = []
  while (id) {
    const parent = byId.value.get(id)
    if (!parent) break
    names.unshift(parent.title)
    id = parent.parentId
  }
  return names.join(' / ')
}

async function create() {
  const result = await send({ op: 'create', title: query.value, area: 'notes' })
  if (result?.entries[0]) {
    close()
    emit('open', result.entries[0].id)
  }
}

function matches<T extends { title: string }>(items: T[]) {
  const q = term.value
  if (!q) return items
  const exact: T[] = []
  const partial: T[] = []
  for (const item of items) {
    const name = fold(item.title)
    if (name === q) exact.push(item)
    else if (name.includes(q)) partial.push(item)
  }
  return [...exact, ...partial]
}

const destinations = computed<Row[]>(() => {
  const catalog = props.catalog
  const rows: Row[] = [{ key: 'home', title: 'Главная', select: () => emit('select', null) }]
  for (const section of [catalog?.planner, catalog?.notes]) {
    if (section) rows.push({ key: section.id, title: section.name, select: () => emit('select', section.id) })
  }
  rows.push({ key: 'profile', title: 'Профиль', select: () => emit('profile') },
    { key: 'journal', title: 'Журнал изменений', select: () => emit('journal') })
  for (const section of catalog?.sections ?? []) {
    rows.push({ key: section.id, title: section.name, hint: props.tablesTitle, select: () => emit('select', section.id) })
  }
  const names = new Map(catalog?.sections.map(section => [section.id, section.name]))
  for (const table of catalog?.collections ?? []) {
    rows.push({ key: table.id, title: table.name, hint: names.get(table.sectionId), select: () => emit('table', table.sectionId, table.id) })
  }
  for (const board of props.boards) {
    rows.push({ key: board.id, title: board.title, hint: props.boardsTitle, select: () => emit('board', board.id) })
  }
  rows.push({ key: 'help', title: 'Справка', select: () => emit('help', { kind: 'help' }) },
    { key: 'roadmap', title: 'Карта', select: () => emit('help', { kind: 'roadmap' }) })
  return matches(rows)
})

const localNotes = computed(() => matches(props.tree.filter(row => !row.folder).map(row => ({
  id: row.id, parentId: row.parentId, title: row.title || 'Без названия',
}))))

function more(group: SearchGroup | 'go', count: number): Row {
  return {
    key: `more-${group}-${count}`, title: 'Показать ещё', action: true,
    select() {
      if (group === 'go') goLimit.value += 4
      else if (group === 'notes') {
        noteLimit.value += 4
        if (results.value.notes?.more) void load(group)
      }
      else void load(group)
    },
  }
}

const groups = computed<Group[]>(() => {
  if (!opened.value) return []
  const go = destinations.value.slice(0, goLimit.value)
  if (destinations.value.length > go.length) go.push(more('go', go.length))

  const remote = results.value
  const notes: SearchNote[] = [...localNotes.value]
  const known = new Set(notes.map(note => note.id))
  for (const note of remote.notes?.items ?? []) {
    if (!known.has(note.id)) notes.push(note)
  }
  const noteRows: Row[] = notes.slice(0, noteLimit.value).map(note => ({
    key: note.id, title: note.title, hint: path(note.parentId), excerpt: note.excerpt, select: () => emit('open', note.id),
  }))
  if (notes.length > noteLimit.value || remote.notes?.more) noteRows.push(more('notes', noteRows.length))

  const tasks: Row[] = (remote.planner?.items ?? []).map(task => ({
    key: task.id, title: task.title, excerpt: task.excerpt, done: task.done, select: () => emit('task', task.id),
    hint: task.date ? shortDate.format(new Date(task.date)).replace(/\.$/, '') : undefined,
  }))
  if (remote.planner?.more) tasks.push(more('planner', tasks.length))

  const cards: Row[] = (remote.cards?.items ?? []).map(card => ({
    key: card.id, title: card.title, hint: card.boardTitle, excerpt: card.excerpt,
    select: () => emit('board', card.boardId, card.id),
  }))
  if (remote.cards?.more) cards.push(more('cards', cards.length))

  const records: Row[] = (remote.records?.items ?? []).map(record => ({
    key: record.collectionId + '-' + record.id, title: record.title, hint: record.collectionName, excerpt: record.excerpt,
    select: () => emit('table', record.sectionId, record.collectionId, record.id),
  }))
  if (remote.records?.more) records.push(more('records', records.length))

  const help: Row[] = (remote.help?.items ?? []).map(({ slug, title }) => ({
    key: 'help-' + slug, title, select: () => emit('help', { kind: 'help', slug }),
  }))
  if (remote.help?.more) help.push(more('help', help.length))

  const actions: Row[] = []
  const retry = failed.value
  if (retry) actions.push({ key: 'retry', title: 'Повторить', hint: 'Не удалось загрузить', action: true,
    select: () => load(retry) })
  if (term.value && !notes.some(note => fold(note.title) === term.value)) {
    actions.push({ key: 'create', title: `Создать заметку «${query.value}»`, action: true, select: create })
  }
  return [
    { name: 'Перейти', rows: go }, { name: 'Заметки', rows: noteRows },
    { name: 'Дела', rows: tasks }, { name: 'Карточки', rows: cards },
    { name: 'Записи', rows: records }, { name: 'Справка', rows: help }, { rows: actions },
  ].filter(group => group.rows.length)
})

const rows = computed(() => groups.value.flatMap(group => group.rows))

function automaticChoice(row?: Row) {
  // Даже пустая группа заметок приходит с первым ответом. До него есть ещё пауза перед запросом.
  if (row?.key === 'create' && !results.value.notes) return
  return row
}

const active = computed(() => rows.value.find(row => row.key === selected.value) ?? automaticChoice(rows.value[0]))

function choose(row: Row) {
  if (pending.value) return
  if (!row.action) close()
  row.select()
}

function navigate(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || pending.value) return
  const items = rows.value
  if (event.key === 'Escape') close()
  else if (!items.length) return
  else if (event.key === 'Enter' && !event.repeat) {
    if (active.value) choose(active.value)
  }
  else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    const index = items.findIndex(row => row === active.value)
    const step = event.key === 'ArrowUp' ? -1 : 1
    selected.value = items[(index + step + items.length) % items.length]!.key
  }
  else return
  event.preventDefault()
  event.stopPropagation()
}

watch(text, () => {
  selected.value = undefined
  goLimit.value = 4
  list.value?.scrollTo(0, 0)
})
watch(rows, (current, previous) => {
  if (!selected.value || current.some(row => row.key === selected.value)) return
  const index = previous.findIndex(row => row.key === selected.value)
  selected.value = automaticChoice(current[Math.min(index, current.length - 1)])?.key
})
watch(active, (row) => {
  if (row && selected.value) document.getElementById('jump-' + row.key)?.scrollIntoView({ block: 'nearest' })
}, { flush: 'post' })
</script>

<template>
  <dialog ref="dialog" class="search-dialog bg-default text-default" aria-label="Поиск" @click.self="close" @cancel.prevent="close" @keydown="navigate">
    <div class="flex shrink-0 items-center border-b border-default">
      <input
        ref="field" v-model="text" type="search" aria-label="Поиск" placeholder="Поиск" autocomplete="off"
        maxlength="300" aria-controls="jump-list" :readonly="pending" :aria-activedescendant="active && 'jump-' + active.key"
        class="min-w-0 flex-1 px-5 py-[15px] text-base leading-[1.4] text-highlighted outline-none placeholder:text-muted"
      >
      <UIcon v-if="pending || loading" name="i-lucide-loader-circle" class="me-4 size-4 animate-spin text-muted" aria-label="Загрузка" />
    </div>
    <div id="jump-list" ref="list" role="listbox" aria-label="Результаты" class="min-h-0 scroll-py-2 overflow-y-auto overscroll-contain p-2 text-sm">
      <div v-for="group in groups" :key="group.name ?? 'actions'" :role="group.name ? 'group' : undefined" :aria-label="group.name" class="pt-2.5 first:pt-1">
        <div v-if="group.name" class="px-3 pb-[3px] text-[13px] text-muted">{{ group.name }}</div>
        <button
          v-for="row in group.rows" :id="'jump-' + row.key" :key="row.key" type="button" role="option"
          :aria-label="[row.title, row.excerpt, row.hint].filter(Boolean).join(' ')"
          :aria-selected="row.key === active?.key" tabindex="-1" :disabled="pending"
          class="search-row flex w-full items-baseline gap-3 rounded-[8px] px-3 py-[7px] text-start hover:bg-elevated aria-selected:bg-elevated [@media(pointer:coarse)]:py-2.5"
          @mousedown.prevent @click="choose(row)"
        >
          <span class="min-w-0 flex-1">
            <span class="block truncate text-highlighted" :class="{ 'text-muted line-through': row.done, 'text-primary': row.action && row.key !== 'create' }">
              <template v-if="row.action">{{ row.title }}</template>
              <Highlight v-else :value="row.title" />
            </span>
            <span v-if="row.excerpt" class="block truncate text-[13px] text-muted"><Highlight :value="row.excerpt" /></span>
          </span>
          <span v-if="row.hint" class="max-w-[44%] truncate text-[13px] text-muted">{{ row.hint }}</span>
        </button>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.search-dialog {
  position: fixed;
  inset: calc(var(--search-top, 0px) + max(44px, env(safe-area-inset-top))) 0 auto;
  width: min(580px, 100% - 28px);
  max-width: none;
  max-height: min(512px, var(--search-height, 100dvh) - max(60px, env(safe-area-inset-top) + 16px));
  margin: 0 auto;
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--ui-border);
  border-radius: 16px;
}
.search-dialog[open] { display: flex; flex-direction: column; }
.search-dialog::backdrop { background: rgb(0 0 0 / 30%); }
@media (min-width: 821px) and (pointer: fine) {
  .search-row { min-block-size: 35px; }
}
</style>
