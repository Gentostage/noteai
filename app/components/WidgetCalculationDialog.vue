<script setup lang="ts">
import { widgetBlocks, type WidgetSource, type WidgetView } from '#shared/widgets'
import { primaryWidgetSlot, widgetValueParts } from '~/utils/widget-render'

const props = defineProps<{ widget: WidgetView, open: boolean, timeZone: string }>()
const emit = defineEmits<{
  close: []
  closed: []
  source: [source: WidgetSource, slot: string, input?: string]
}>()
const primary = computed(() => primaryWidgetSlot(props.widget))
const primarySource = computed(() => {
  const slot = primary.value
  const source = slot && !props.widget.calculations?.[slot] ? props.widget.sources[slot] : undefined
  return slot && source ? { slot, source } : undefined
})
const calculations = computed(() => {
  const blocks = widgetBlocks(props.widget.root)
  return Object.entries(props.widget.calculations ?? {})
    .sort(([a], [b]) => Number(b === primary.value) - Number(a === primary.value))
    .map(([slot, result]) => {
      const block = blocks.find(block => (block.kind === 'pair' || block.kind === 'caption' || block.kind === 'title') && block.slot === slot)
      const label = block?.kind === 'pair' ? block.label : block && 'text' in block ? block.text : undefined
      const limit = blocks.some(block => 'limit' in block && block.limit === slot)
      const showTotal = result.rows.length !== 1 || !!result.expression
      return { slot, label: label || (limit && showTotal ? 'Лимит' : undefined), showTotal, ...result }
    })
})
</script>

<template>
  <UModal
    :open="open" :title="widget.title"
    :content="{ onCloseAutoFocus: (event: Event) => event.preventDefault() }"
    :ui="{
      content: 'max-w-sm divide-none rounded-[18px]',
      header: 'min-h-0 items-start p-4 pb-2 pe-16 sm:px-5 sm:pe-16',
      title: 'pt-0.5 wrap-anywhere',
      body: 'min-h-0 overscroll-contain px-4 pt-0 pb-4 sm:px-5 sm:pt-0 sm:pb-5',
    }"
    @update:open="!$event && emit('close')" @after:leave="emit('closed')"
  >
    <template #close="{ ui }">
      <UButton
        type="button" aria-label="Закрыть расчёт" icon="i-lucide-x" color="neutral" variant="ghost"
        :class="ui.close({ class: 'end-2.5 top-2 size-11 justify-center' })"
      />
    </template>
    <template #body>
      <section
        v-for="calculation in calculations" :key="calculation.slot"
        class="border-default [&+section]:mt-3 [&+section]:border-t [&+section]:pt-3"
      >
        <h3 v-if="calculations.length > 1 && calculation.label" class="mb-1 text-sm font-medium text-highlighted">
          {{ calculation.label }}
        </h3>
        <ul class="divide-y divide-default">
          <li v-for="(row, index) in calculation.rows" :key="index">
            <UButton
              v-if="row.source" type="button" color="neutral" variant="ghost"
              class="calculation-row w-full rounded-md text-start font-normal"
              @click="emit('source', row.source, calculation.slot, row.input)"
            >
              <span class="text-center text-muted">{{ row.sign }}</span>
              <span class="min-w-0 wrap-anywhere">
                {{ row.label }}
                <span v-if="row.field" class="block text-xs text-muted">{{ row.field }}</span>
              </span>
              <span class="min-w-0 text-end wrap-anywhere">{{ widgetValueParts(row.cell, timeZone).join(' · ') }}</span>
              <UIcon name="i-lucide-chevron-right" class="size-4 text-muted" aria-hidden="true" />
            </UButton>
            <div v-else class="calculation-row text-sm">
              <span class="text-center text-muted">{{ row.sign }}</span>
              <span class="wrap-anywhere">{{ row.label }}</span>
              <span class="min-w-0 text-end wrap-anywhere">{{ widgetValueParts(row.cell, timeZone).join(' · ') }}</span>
            </div>
          </li>
        </ul>
        <p v-if="calculation.expression" class="border-t border-default py-2 text-sm wrap-anywhere text-muted">
          {{ calculation.expression }}
        </p>
        <div v-if="calculation.showTotal" class="calculation-row border-t border-default font-semibold text-highlighted" aria-live="polite">
          <span class="text-center">=</span>
          <span>Итого</span>
          <span class="min-w-0 text-end wrap-anywhere">
            {{ widget.errors[calculation.slot] || widgetValueParts(calculation.total, timeZone).join(' · ') }}
          </span>
        </div>
      </section>
      <UButton
        v-if="primarySource" type="button" color="neutral" variant="ghost"
        trailing-icon="i-lucide-chevron-right" class="min-h-11 w-full justify-between border-t border-default"
        @click="emit('source', primarySource.source, primarySource.slot)"
      >
        Открыть записи
      </UButton>
    </template>
  </UModal>
</template>

<style scoped>
.calculation-row {
  display: grid;
  grid-template-columns: 1rem minmax(0, 1fr) fit-content(45%) 1rem;
  align-items: center;
  gap: 0.5rem;
  min-height: 3.25rem;
  padding: 0.5rem 0;
  font-variant-numeric: tabular-nums;
}
</style>
