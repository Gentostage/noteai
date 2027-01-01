<script setup lang="ts">
import { parseDate, today } from '@internationalized/date'

const props = defineProps<{ label: string, prefix: string, timeZone: string, disabled?: boolean }>()
const model = defineModel<string>({ required: true })
const day = computed(() => model.value ? parseDate(model.value) : undefined)
const current = computed(() => today(props.timeZone))
</script>

<template>
  <UInputDate
    :range="false" :model-value="day ?? null" :default-placeholder="current" granularity="day" locale="ru-RU"
    :aria-label="label" :disabled="disabled" size="sm" class="min-h-11 min-w-0 flex-1 justify-center gap-0 py-0 ps-7 pe-11 tabular-nums sm:text-sm"
    :ui="{
      leading: 'ps-2 text-muted', trailing: 'pe-0',
      segment: 'inline-flex min-h-11 items-center justify-center data-[segment=day]:w-5 data-[segment=month]:w-5 data-[segment=year]:w-9',
    }"
    @update:model-value="model = $event?.toString() ?? ''"
  >
    <template #leading><span aria-hidden="true">{{ prefix }}</span></template>
    <template #trailing>
      <UPopover :content="{ align: 'end', sideOffset: 6 }" :ui="{ content: 'p-2 shadow-none' }">
        <UButton
          :aria-label="`Календарь: ${label}`" icon="i-lucide-calendar-days" color="neutral" variant="ghost" :disabled="disabled"
          class="size-11 justify-center text-muted"
        />
        <template #content="{ close }">
          <UCalendar
            :range="false" :multiple="false" locale="ru-RU" :week-starts-on="1" :model-value="day"
            :default-placeholder="day ?? current" prevent-deselect
            :prev-month="{ class: 'size-11 justify-center' }" :next-month="{ class: 'size-11 justify-center' }"
            :prev-year="{ class: 'size-11 justify-center' }" :next-year="{ class: 'size-11 justify-center' }"
            :view-control="{ class: 'min-h-11' }" :ui="{ cellTrigger: 'size-11 m-0', body: 'pt-2' }"
            @update:model-value="model = $event?.toString() ?? ''; close()"
          />
          <UButton
            v-if="day" label="Очистить дату" color="neutral" variant="ghost" block class="mt-1 min-h-11"
            @click="model = ''; close()"
          />
        </template>
      </UPopover>
    </template>
  </UInputDate>
</template>
