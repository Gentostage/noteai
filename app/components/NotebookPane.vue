<script setup lang="ts">
import { fromDate, toCalendarDate, today } from '@internationalized/date'
import type { SectionMeta } from '#shared/model'
import { entryTitle } from '#shared/planner'
import type { EntryDraft } from '~/composables/useEntryDrafts'
import type { EntryTarget } from '~/composables/usePlannerPages'

const props = defineProps<{
  section: SectionMeta
  sections: SectionMeta[]
  desktop: boolean
  timeZone: string
  drafts: EntryDraft[]
  revision: number
}>()
const emit = defineEmits<{ open: [target: EntryTarget], memory: [], changed: [] }>()
const controls = useTemplateRef('controls')
const search = useTemplateRef('search')
const results = useTemplateRef('results')
const { text, query } = usePlannerSearch()
const title = computed(() => text.value.trim())
const requestedTitle = ref('')

defineExpose({
  focusMenu: () => controls.value?.focusMenu(),
  focusSearch: () => search.value?.inputRef?.focus(),
})

function normalized(value: string) {
  return value.toLocaleLowerCase('ru-RU')
}

const draftsShown = computed(() => {
  const term = normalized(title.value)
  return props.drafts.filter(({ values }) => !term || normalized(`${values.title} ${values.body}`).includes(term))
})

const day = shallowRef(today(props.timeZone))
const dateFormat = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long' })
const scheduleDay = useTimeBoundary(refreshDay)
function refreshDay() {
  day.value = today(props.timeZone)
  const midnight = day.value.add({ days: 1 }).toDate(props.timeZone).getTime()
  scheduleDay(performance.now() + midnight - Date.now())
}
watch(() => props.timeZone, refreshDay, { immediate: true })

function updatedLabel(updatedAt: string) {
  const date = toCalendarDate(fromDate(new Date(updatedAt), props.timeZone))
  if (date.compare(day.value) === 0) return 'сегодня'
  if (date.compare(day.value.subtract({ days: 1 })) === 0) return 'вчера'
  return dateFormat.format(date.toDate('UTC'))
}

function draftTitle(draft: EntryDraft) {
  return entryTitle({ title: draft.values.title.trim(), preview: draft.values.body })
}

function open(target: EntryTarget) {
  requestedTitle.value = ''
  emit('open', target)
}

function onEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || !title.value) return
  event.preventDefault()
  if (event.repeat) return
  query.value = title.value
  requestedTitle.value = title.value
}

watch(title, () => { requestedTitle.value = '' }, { flush: 'sync' })
watchPostEffect(() => {
  if (!requestedTitle.value || requestedTitle.value !== title.value) return
  const id = results.value?.exactMatch(requestedTitle.value)
  if (id === undefined) return
  if (id) return open({ id })
  const draft = draftsShown.value.find(draft => normalized(draftTitle(draft)) === normalized(title.value))
  open(draft ? { id: draft.id, draftKey: draft.key } : { title: title.value })
})
</script>

<template>
  <main class="min-h-0 min-w-0 overflow-y-auto overscroll-contain px-4 sm:px-6 xl:px-8" aria-label="Заметки" data-testid="notebook">
    <div class="mx-auto max-w-[1360px] pb-8" :class="desktop ? 'pt-4' : 'pt-1'">
      <header class="flex items-center justify-between gap-2">
        <h1 class="min-w-0 font-semibold tracking-tight text-highlighted" :class="desktop ? 'text-xl lg:text-2xl' : 'text-base'">{{ section.name }}</h1>
        <div class="flex shrink-0 items-center gap-2">
          <UButton
            type="button" class="min-h-11 min-w-11 justify-center px-0" variant="link" aria-label="Добавить заметку"
            :icon="desktop ? undefined : 'i-lucide-plus'" @click="open({})"
          ><span v-if="desktop">Добавить</span></UButton>
          <SessionControls v-if="desktop" ref="controls" section-only :section="section" @memory="emit('memory')" />
        </div>
      </header>
      <UInput
        ref="search" v-model="text" type="search" aria-label="Найти или создать" placeholder="Найти или создать" enterkeyhint="go"
        class="mt-2 w-full" :maxlength="300" :ui="{ base: 'min-h-11' }"
        @keydown.enter="onEnter" @blur="requestedTitle = ''"
      />
      <UButton v-if="title" type="button" variant="link" class="mt-1 min-h-11 max-w-full px-0 text-start" @click="open({ title })">
        <span class="min-w-0 wrap-anywhere">Создать «{{ title }}»</span>
      </UButton>
      <div v-if="draftsShown.length" class="mt-2">
        <UButton
          v-for="draft in draftsShown" :key="draft.key" type="button" color="neutral" variant="ghost"
          class="flex min-h-11 w-full justify-between px-0" @click="open({ id: draft.id, draftKey: draft.key })"
        >
          <span class="min-w-0 truncate">{{ draftTitle(draft) }}</span>
          <span class="text-xs text-muted">Черновик</span>
        </UButton>
      </div>
      <div class="mt-1">
        <KeepAlive>
          <PlannerBranch
            v-if="!title" area="notes" :sections="sections" :time-zone="timeZone" :revision="revision"
            :updated-label="desktop ? updatedLabel : undefined" @open="open({ id: $event })" @changed="emit('changed')"
          />
        </KeepAlive>
      </div>
      <div v-if="title && query === title" class="mt-1">
        <PlannerBranch
          ref="results" area="notes" :sections="sections" :time-zone="timeZone" :revision="revision"
          :query="query" :updated-label="desktop ? updatedLabel : undefined" :hide-empty="draftsShown.length > 0"
          @open="open({ id: $event })" @changed="emit('changed')"
        />
      </div>
    </div>
  </main>
</template>
