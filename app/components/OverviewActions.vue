<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { Catalog, Session } from '#shared/model'
import type { WidgetCommand } from '#shared/widgets'

defineProps<{
  sectionId: string
  session: Session
  catalog: Catalog
  save: (command: WidgetCommand, clientId?: string) => Promise<void>
}>()
const emit = defineEmits<{ createTable: [opener: HTMLElement], createGoal: [opener: HTMLElement] }>()
const opening = ref<'card'>()
const button = useTemplateRef('button')
let selected: 'table' | 'goal' | undefined
const actions: DropdownMenuItem[] = [
  { label: 'Карточка', icon: 'i-lucide-panels-top-left', onSelect: () => { opening.value = 'card' } },
  { label: 'Цель', icon: 'i-lucide-target', onSelect: () => { selected = 'goal' } },
  { label: 'Таблица', icon: 'i-lucide-table', onSelect: () => { selected = 'table' } },
]

function afterMenuClose(event: Event) {
  const action = selected
  selected = undefined
  if (!action) return
  if (!button.value?.$el) return
  event.preventDefault()
  if (action === 'goal') emit('createGoal', button.value.$el)
  else emit('createTable', button.value.$el)
}

function close() {
  opening.value = undefined
  button.value?.$el.focus({ preventScroll: true })
}
</script>

<template>
  <div class="absolute end-0 top-0">
    <UDropdownMenu :items="actions" :content="{ align: 'end', onCloseAutoFocus: afterMenuClose }" :ui="{ item: 'min-h-11' }">
      <UButton
        ref="button" aria-label="Добавить в раздел" title="Добавить в раздел" icon="i-lucide-plus"
        color="neutral" variant="ghost" class="size-11 justify-center"
      />
    </UDropdownMenu>
    <LazyWidgetFormulaDialog
      v-if="opening === 'card'" :section-id="sectionId" :catalog="catalog" :time-zone="session.timeZone"
      :currency="session.currency" :save="save" @closed="close"
    />
  </div>
</template>
