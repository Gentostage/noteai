<script setup lang="ts">
import { parseDate } from '@internationalized/date'
import type { SectionMeta } from '#shared/model'
import type { TaskGroup } from '#shared/planner-tasks'
import type { EntryTarget } from '~/composables/usePlannerPages'
import type { EntryDraft } from '~/composables/useEntryDrafts'
import { usePlannerBatch, usePlannerSelection } from '~/composables/usePlannerSelection'
import { usePlannerArrange, type PlannerDrop } from '~/composables/usePlannerArrange'
import { usePlannerTasks } from '~/composables/usePlannerTasks'

const props = defineProps<{
  sections: SectionMeta[]
  timeZone: string
  revision: number
  drafts: EntryDraft[]
  store: ReturnType<typeof useEntryDrafts>
  searchId: string
}>()
const emit = defineEmits<{ open: [target: EntryTarget], changed: [], closeSearch: [] }>()
const searchOpen = defineModel<boolean>('searchOpen', { required: true })
const selecting = defineModel<boolean>('selecting', { required: true })
const searchInput = useTemplateRef('searchInput')
const clearTag = useTemplateRef('clearTag')
const { text, query } = usePlannerSearch()
const tag = ref<string>()
const quickTarget = useAccountState<string | undefined>('open-quick-note')
const filtering = computed(() => !!(query.value || tag.value))
const tasks = usePlannerTasks(() => ({
  ...(query.value && { query: query.value }), ...(tag.value && { tag: tag.value }),
}), () => props.timeZone, () => props.revision, changed)
const { snapshot, localDay, historyOpen, loading, failed } = tasks
const list = useTemplateRef('list')
const selection = usePlannerSelection()
const { entries, hasEvents } = selection
const batch = usePlannerBatch(changed, () => { selecting.value = false })
const batchPending = batch.pending
const drafts = computed(() => props.drafts.filter(draft => !draft.expiresAt))

const saved = shallowRef<PlannerDrop>()
const arrange = usePlannerArrange(list, {
  entry: (id) => {
    const data = snapshot.value
    if (!data) return
    for (const page of [...Object.values(data.groups), ...Object.values(data.branches)]) {
      const row = page?.items.find(entry => entry.id === id)
      if (row) return row
    }
  },
  timeZone: () => props.timeZone,
  locked: () => selecting.value || batchPending.value || loading.value || failed.value || !!saved.value,
  changed,
  saved: (move) => { saved.value = move },
})
const { dragging } = arrange
watch(snapshot, () => { saved.value = undefined })
watchEffect(() => {
  tasks.paused.value = arrange.held.value || !!arrange.pending.value
  tasks.moving.value = arrange.pending.value ?? saved.value
})

const lanes = [
  { key: 'overdue', title: 'Просрочено' }, { key: 'today', title: 'Сегодня' },
  { key: 'tomorrow', title: 'Завтра' }, { key: 'later', title: 'Позже' },
  { key: 'undated', title: 'Без даты' },
] as const
const groups = computed(() => lanes.filter(({ key }) => key === 'today'
  || (dragging.value && (key === 'tomorrow' || key === 'undated')) || tasks.page({ group: key }).items.length))
const listsId = useId()
const historyId = useId()
const quick = computed(() => tasks.page({ group: 'quick' }))
const history = computed(() => tasks.page({ group: 'history' }))
const tomorrow = computed(() => parseDate(localDay.value).add({ days: 1 }).toString())
const canMoveOverdue = computed(() => !!snapshot.value?.overdueCount && snapshot.value.today === localDay.value && !loading.value && !batchPending.value)
watch(searchOpen, async (open) => {
  if (!open) {
    text.value = ''
    query.value = ''
    return
  }
  await nextTick()
  searchInput.value?.inputRef?.focus()
})

watch(quickTarget, (id) => {
  if (!id) return
  searchOpen.value = false
  tag.value = undefined
})

watch([query, tag], () => { selecting.value = false })
watch(selecting, (value) => { if (!value) selection.clear() })

function changed() {
  emit('changed')
}

function headingDay(group: TaskGroup) {
  if (group === 'today') return snapshot.value?.today
  if (group === 'tomorrow' && snapshot.value) return parseDate(snapshot.value.today).add({ days: 1 }).toString()
}

function openEntry(id: string) {
  emit('open', { id })
}

function filterTag(name: string) {
  tag.value = name
  void nextTick(() => clearTag.value?.$el.focus())
}

function moveOverdue() {
  if (canMoveOverdue.value && snapshot.value) void batch.moveOverdue(snapshot.value.overdue)
}
</script>

<template>
  <div ref="list" class="max-w-[720px]" @keydown.esc="!batchPending && (selecting = false)">
    <EntryPhrase v-if="!searchOpen && !selecting && !tag" class="mb-5" :time-zone="timeZone" @changed="changed" />
    <div v-if="searchOpen" :id="searchId" class="mb-3" @keydown.esc.stop.prevent="emit('closeSearch')">
      <UInput
        ref="searchInput" v-model="text" type="search" icon="i-lucide-search" aria-label="Поиск по ежедневнику"
        placeholder="Поиск" variant="soft" class="w-full" :maxlength="300"
        :ui="{ base: 'min-h-11 rounded-[10px] max-[820px]:text-base' }"
      />
    </div>
    <UButton
      v-if="tag" ref="clearTag" type="button" trailing-icon="i-lucide-x" color="neutral" variant="soft"
      class="mb-2 min-h-11 max-w-full" :aria-label="`Снять отбор по тегу «${tag}»`" @click="tag = undefined"
    ><span class="truncate">{{ tag }}</span></UButton>
    <p v-if="!snapshot && loading" role="status" class="py-2 text-sm text-muted">Загрузка…</p>
    <UButton v-if="failed" type="button" variant="link" class="min-h-11 px-0" @click="tasks.retry()">
      Не удалось загрузить. Повторить
    </UButton>
    <div v-if="drafts.length" class="mb-3">
      <UButton
        v-for="draft in drafts" :key="draft.key" color="neutral" variant="ghost" class="flex min-h-11 w-full justify-between px-0"
        @click="emit('open', { id: draft.id, draftKey: draft.key })"
      >
        <span class="truncate">{{ draft.values.title || draft.values.body || 'Без названия' }}</span>
        <span class="text-xs text-muted">Черновик</span>
      </UButton>
    </div>
    <section
      v-for="{ key, title } in groups" :key="key" class="mb-5 min-h-11 rounded-lg" :aria-labelledby="`${listsId}-${key}`" :data-task-group="key"
      :data-planner-drop="key === 'undated' ? 'undated' : headingDay(key) ? 'date' : undefined"
      :data-day="headingDay(key)" :class="{ 'bg-elevated': dragging && !tasks.page({ group: key }).items.length }"
    >
      <div class="flex min-h-9 items-center justify-between gap-2">
        <h2 :id="`${listsId}-${key}`" class="text-sm font-semibold" :class="key === 'overdue' ? 'text-error' : 'text-highlighted'">
          {{ title }}
        </h2>
        <UButton
          v-if="key === 'overdue' && !selecting" type="button" variant="link" class="min-h-11 shrink-0 px-0"
          :disabled="!canMoveOverdue" @click="moveOverdue"
        >Все на сегодня</UButton>
      </div>
      <p v-if="key === 'today' && snapshot && !tasks.page({ group: key }).items.length" class="py-2 text-sm text-muted">Свободно</p>
      <PlannerBranch
        :sections="sections" :time-zone="timeZone" :tasks="tasks" :location="{ group: key }" :heading-day="headingDay(key)"
        :filtering="filtering" :selection="selecting ? selection : undefined" :selection-locked="batchPending"
        @open="openEntry" @changed="changed" @tag="filterTag"
      />
    </section>
    <section data-task-group="quick" class="has-[ul]:mb-5">
      <h2 v-if="quick.items.length" class="mb-2 text-sm font-semibold text-highlighted">Быстрые заметки</h2>
      <QuickNotes :items="quick.items" :time-zone="timeZone" :store="store" in-tasks :searching="filtering" @changed="changed" />
      <UButton
        v-if="quick.next" type="button" variant="link" class="min-h-11 px-0"
        :disabled="loading" @click="tasks.more({ group: 'quick' })"
      >Показать ещё</UButton>
    </section>
    <section v-if="!selecting && snapshot && (!filtering || history.items.length)" data-task-group="history">
      <UButton
        type="button" variant="link" class="min-h-11 px-0"
        :aria-expanded="historyOpen" :aria-controls="historyId" :trailing-icon="historyOpen ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
        @click="tasks.toggleHistory()"
      >Прошедшие и выполненные</UButton>
      <div v-show="historyOpen" :id="historyId">
        <p v-if="loading && !history.items.length" class="py-2 text-sm text-muted" role="status">Загрузка…</p>
        <p v-else-if="!history.items.length && !failed" class="py-2 text-sm text-muted">Здесь пока пусто</p>
        <PlannerBranch
          v-if="historyOpen" :sections="sections" :time-zone="timeZone" :tasks="tasks" :location="{ group: 'history' }"
          :filtering="filtering" :selection-locked="batchPending"
          @open="openEntry" @changed="changed" @tag="filterTag"
        />
      </div>
    </section>
    <div v-if="selecting" class="sticky bottom-0 z-10 -mx-1 border-t border-default bg-default px-1 pb-[env(safe-area-inset-bottom)]">
      <p class="sr-only" aria-live="polite">Выбрано {{ entries.length }}</p>
      <p v-if="hasEvents" class="pt-2 text-center text-xs text-muted">События можно перенести или удалить.</p>
      <div class="flex flex-wrap justify-center gap-0.5 py-1" role="group" aria-label="Действия с выбранными делами">
        <UButton
          type="button" variant="ghost" color="neutral" class="min-h-11 px-2.5"
          :disabled="!entries.length || batchPending" @click="batch.move(entries, localDay)"
        >Сегодня</UButton>
        <UButton
          type="button" variant="ghost" color="neutral" class="min-h-11 px-2.5"
          :disabled="!entries.length || batchPending" @click="batch.move(entries, tomorrow)"
        >Завтра</UButton>
        <UButton
          type="button" variant="ghost" color="neutral" class="min-h-11 px-2.5"
          :disabled="!entries.length || batchPending" @click="batch.askDate(entries)"
        >Дата</UButton>
        <UButton
          type="button" variant="ghost" color="neutral" class="min-h-11 px-2.5"
          :disabled="!entries.length || hasEvents || batchPending" @click="batch.complete(entries)"
        >Готово</UButton>
        <UButton
          type="button" variant="ghost" color="error" class="min-h-11 px-2.5"
          :disabled="!entries.length || batchPending" @click="batch.askDelete(entries)"
        >Удалить</UButton>
      </div>
    </div>
    <PlannerBatchDialog :batch="batch" :today="localDay" />
  </div>
</template>
