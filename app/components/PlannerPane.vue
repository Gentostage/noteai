<script setup lang="ts">
import type { SectionMeta } from '#shared/model'
import type { PlannerCalendarBoardTarget } from '#shared/planner-calendar'
import type { EntryDraft } from '~/composables/useEntryDrafts'
import type { EntryTarget } from '~/composables/usePlannerPages'

defineProps<{
  sections: SectionMeta[]
  desktop: boolean
  timeZone: string
  drafts: EntryDraft[]
  revision: number
  store: ReturnType<typeof useEntryDrafts>
}>()
const emit = defineEmits<{
  open: [target: EntryTarget]
  openBoardCard: [target: PlannerCalendarBoardTarget]
  changed: []
}>()
const tab = defineModel<string>('tab', { required: true })
const day = defineModel<string>('day', { required: true })
const tabs = [{ label: 'Календарь', value: 'calendar' }, { label: 'Дела', value: 'tasks' }]
const viewKey = useAccountStorage().key('planner-view')
const week = ref(false)
try { week.value = localStorage.getItem(viewKey) === 'week' }
catch { /* В приватном окне остаётся выбор в этой вкладке. */ }
watch(week, (multiple) => {
  try { localStorage.setItem(viewKey, multiple ? 'week' : 'day') }
  catch { /* Хранилище браузера недоступно. */ }
})
const searchOpen = ref(false)
const selecting = ref(false)
const searchButton = useTemplateRef('searchButton')
const searchId = useId()

watch(tab, () => {
  searchOpen.value = false
  selecting.value = false
})

function closeSearch() {
  searchOpen.value = false
  searchButton.value?.$el.focus()
}
</script>

<template>
  <main class="min-h-0 min-w-0 overflow-y-auto overscroll-contain px-8 max-[820px]:px-[18px]" aria-label="Ежедневник" data-testid="planner">
    <div
      class="mx-auto max-w-[1160px] pt-3.5 max-[820px]:pt-2"
      :class="tab === 'calendar' ? 'flex h-full flex-col pb-3' : 'pb-8'"
    >
      <div class="planner-pane relative min-h-0 flex-1 @container">
        <UTabs
          v-model="tab" :items="tabs" variant="link" size="lg" :unmount-on-hide="false" :class="{ 'h-full': tab === 'calendar' }"
          :ui="{
            list: 'w-full shrink-0 justify-start gap-[22px] border-b border-default p-0 pe-[136px] max-[380px]:gap-3 max-[380px]:pe-[118px]',
            trigger: 'min-h-11 flex-none px-0 text-[15px] font-normal data-[state=active]:font-medium',
            indicator: 'bottom-0 h-0.5',
            content: 'min-h-0 flex-1 pt-4',
          }"
        >
          <template #content="{ item }">
            <PlannerCalendar
              v-if="item.value === 'calendar' && tab === 'calendar'" v-model:day="day" :time-zone="timeZone" :desktop="desktop" :week="week" :revision="revision"
              @open="emit('open', { id: $event })" @open-board-card="emit('openBoardCard', $event)"
              @create="emit('open', $event)" @changed="emit('changed')"
            />
            <PlannerNotes
              v-if="item.value === 'tasks' && tab === 'tasks'" v-model:search-open="searchOpen" v-model:selecting="selecting" :search-id="searchId"
              :sections="sections" :time-zone="timeZone" :store="store" :drafts="drafts" :revision="revision"
              @open="emit('open', $event)" @changed="emit('changed')" @close-search="closeSearch"
            />
          </template>
        </UTabs>
        <div class="absolute end-0 top-0 flex h-11 items-center gap-0.5">
          <div
            v-if="tab === 'calendar'" role="group" aria-label="Вид календаря"
            class="flex rounded-[10px] bg-elevated p-0.5 text-sm max-[380px]:text-[13px]"
          >
            <button
              v-for="(label, index) in ['День', desktop ? 'Неделя' : '3 дня']" :key="index"
              class="relative h-8 min-h-0! rounded-lg px-2.5 text-muted after:absolute after:-inset-y-1.5 after:inset-x-0 hover:text-highlighted focus-visible:outline-primary max-[380px]:px-1.5"
              :class="{ 'bg-default text-highlighted shadow-xs': week === !!index }" type="button"
              :aria-pressed="week === !!index" @click="week = !!index"
            >{{ label }}</button>
          </div>
          <UButton
            v-if="tab === 'tasks'" ref="searchButton" type="button" icon="i-lucide-search" color="neutral"
            aria-label="Поиск по ежедневнику" title="Поиск по ежедневнику" :aria-expanded="searchOpen"
            :aria-controls="searchOpen ? searchId : undefined" :variant="searchOpen ? 'soft' : 'ghost'"
            class="size-11 justify-center" @click="searchOpen = !searchOpen"
          />
          <UButton
            v-if="tab === 'tasks'" type="button" icon="i-lucide-list-checks" color="neutral"
            aria-label="Выбрать несколько" title="Выбрать несколько" :aria-pressed="selecting"
            :variant="selecting ? 'soft' : 'ghost'" class="size-11 justify-center" @click="selecting = !selecting"
          />
          <UButton
            type="button" icon="i-lucide-plus" color="neutral" variant="ghost"
            class="size-11 justify-center" aria-label="Добавить запись в ежедневник"
            title="Добавить запись в ежедневник" @click="emit('open', tab === 'calendar' ? { day } : {})"
          />
        </div>
      </div>
    </div>
  </main>
</template>

<style scoped>
.planner-pane :deep([data-planner-entry]) {
  -webkit-touch-callout: none;
  user-select: none;
  -webkit-user-select: none;
}

@media (pointer: fine) {
  .planner-pane :deep([data-planner-entry]) { cursor: grab; }
  .planner-pane :deep([data-planner-entry]:active) { cursor: grabbing; }
}
</style>
