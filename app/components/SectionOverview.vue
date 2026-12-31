<script setup lang="ts">
import type { GoalView } from '#shared/goals'
import type { Catalog } from '#shared/model'
import type { WidgetCommand, WidgetSource, WidgetView } from '#shared/widgets'

defineProps<{
  items?: WidgetView[]
  goals?: GoalView[]
  error: boolean
  sectionName: string
  hasCollections: boolean
  catalog: Catalog
  timeZone: string
  editing: boolean
  save: (command: WidgetCommand, clientId?: string) => Promise<void>
}>()
const emit = defineEmits<{
  open: [source: WidgetSource, widget: WidgetView]
  openCalculation: [widget: WidgetView, opener: HTMLElement]
  openGoal: [goal: GoalView, opener: HTMLElement]
  startEditing: []
  retry: []
  suggest: [text: string]
}>()
</script>

<template>
  <section data-testid="section-overview" tabindex="-1" aria-label="Обзор раздела" class="min-w-0 pb-4">
    <UAlert
      v-if="error" title="Не удалось обновить обзор" color="error" variant="soft" class="mb-3"
      :actions="[{ label: 'Повторить', onClick: () => emit('retry') }]"
    />
    <GoalRows v-if="goals?.length" :goals="goals" class="mb-3" @open="(goal, opener) => emit('openGoal', goal, opener)" />
    <WidgetGrid
      v-if="items" :items="items" :catalog="catalog" :time-zone="timeZone" :editing="editing" :save="save"
      @start-editing="emit('startEditing')" @open="(source, widget) => emit('open', source, widget)"
      @open-calculation="(widget, opener) => emit('openCalculation', widget, opener)"
    />
    <div v-if="items && !items.length && !goals?.length" class="space-y-2 py-5 text-sm text-muted">
      <p>Здесь появятся виджеты раздела.</p>
      <UButton
        color="neutral" variant="ghost" class="-ms-2 min-h-11 px-2 text-start font-normal text-highlighted"
        icon="i-lucide-message-circle" @click="emit('suggest', hasCollections ? 'Добавь виджет на обзор раздела' : 'Создай таблицу записей')"
      >
        <span class="min-w-0 wrap-anywhere">{{ hasCollections ? 'Добавить виджет через чат' : `Создай таблицу записей в «${sectionName}»` }}</span>
      </UButton>
    </div>
    <p v-else-if="!error && !items" role="status" class="py-5 text-sm text-muted">Загружаем обзор…</p>
  </section>
</template>
