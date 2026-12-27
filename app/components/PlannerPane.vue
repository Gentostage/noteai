<script setup lang="ts">
import type { SectionMeta } from '#shared/model'
import type { EntryDraft } from '~/composables/useEntryDrafts'
import type { EntryTarget } from '~/composables/usePlannerPages'

defineProps<{
  planner: SectionMeta
  sections: SectionMeta[]
  desktop: boolean
  timeZone: string
  drafts: EntryDraft[]
  revision: number
}>()
const emit = defineEmits<{
  open: [target: EntryTarget]
  changed: []
  memory: []
  archive: []
}>()
const tab = defineModel<string>('tab', { required: true })
const day = defineModel<string>('day', { required: true })
const tabs = [{ label: 'Календарь', value: 'calendar' }, { label: 'Заметки', value: 'notes' }]
const controls = useTemplateRef('controls')
defineExpose({ focusMenu: () => controls.value?.focusMenu() })
</script>

<template>
  <main class="min-h-0 min-w-0 overflow-y-auto overscroll-contain px-4 sm:px-6 xl:px-8" aria-label="Ежедневник" data-testid="planner">
    <div class="mx-auto max-w-[1360px]" :class="[desktop ? 'pt-4' : 'pt-1', tab === 'calendar' ? 'flex h-full flex-col pb-3' : 'pb-8']">
      <header v-if="desktop" class="flex shrink-0 items-center justify-between">
        <h1 class="text-xl font-semibold tracking-tight text-highlighted lg:text-2xl">Ежедневник</h1>
        <SessionControls ref="controls" section-only :section="planner" @memory="emit('memory')" @quick-archive="emit('archive')" />
      </header>
      <div class="relative min-h-0 flex-1 @container">
        <UTabs
          v-model="tab" :items="tabs" variant="link" size="lg" :unmount-on-hide="false" :class="{ 'h-full': tab === 'calendar' }"
          :ui="{ list: 'shrink-0 self-start gap-5 border-0 p-0', trigger: 'min-h-11 flex-none px-0', indicator: 'bottom-0 h-0.5', content: 'min-h-0 flex-1' }"
        >
          <template #content="{ item }">
            <PlannerCalendar
              v-if="item.value === 'calendar' && tab === 'calendar'" v-model:day="day" :time-zone="timeZone" :desktop="desktop" :revision="revision"
              @open="emit('open', { id: $event })" @create="emit('open', $event)" @changed="emit('changed')"
            />
            <PlannerNotes
              v-if="item.value === 'notes' && tab === 'notes'" :sections="sections" :time-zone="timeZone"
              :drafts="drafts" :revision="revision" @open="emit('open', $event)" @changed="emit('changed')"
            />
          </template>
        </UTabs>
        <UButton
          class="absolute end-0 top-0 min-h-11 justify-center px-0" variant="link" aria-label="Добавить запись в ежедневник"
          :icon="desktop ? undefined : 'i-lucide-plus'" @click="emit('open', tab === 'calendar' ? { day } : {})"
        ><span v-if="desktop">Добавить</span></UButton>
      </div>
    </div>
  </main>
</template>
