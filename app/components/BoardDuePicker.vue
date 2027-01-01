<script setup lang="ts">
import { getDayOfWeek, parseDate, today } from '@internationalized/date'
import { boardDueLabel } from '~/utils/boardDates'

const props = defineProps<{
  date: string | null
  timeZone: string
  inLastColumn: boolean
  locked: boolean
  save: (date: string | null) => Promise<boolean>
}>()

const open = ref(false)
const calendar = ref(false)
const day = shallowRef(today(props.timeZone))
const scheduleDay = useTimeBoundary(refreshDay)
const minDate = parseDate('0001-01-01')
const maxDate = parseDate('9999-12-31')
const selected = computed(() => props.date ? parseDate(props.date) : undefined)
const label = computed(() => props.date ? boardDueLabel(props.date, day.value.toString()) : '')
const late = computed(() => !!props.date && props.date < day.value.toString() && !props.inLastColumn)
const shortcuts = computed(() => {
  const untilSaturday = (5 - getDayOfWeek(day.value, 'ru-RU', 'mon') + 7) % 7 || 7
  return [
    { label: 'Сегодня', date: day.value.toString() },
    { label: 'Завтра', date: day.value.add({ days: 1 }).toString() },
    { label: 'В субботу', date: day.value.add({ days: untilSaturday }).toString() },
  ]
})

function refreshDay() {
  day.value = today(props.timeZone)
  const midnight = day.value.add({ days: 1 }).toDate(props.timeZone).getTime()
  scheduleDay(performance.now() + midnight - Date.now())
}
watch(() => props.timeZone, refreshDay, { immediate: true })

function show(value: boolean) {
  if (value && props.locked) return
  if (!value) calendar.value = false
  else refreshDay()
  open.value = value
}

async function select(date: string | null) {
  if (props.locked) return
  if (date === props.date || await props.save(date)) show(false)
}
</script>

<template>
  <div class="flex min-h-11 items-center gap-4 text-sm">
    <span class="w-16 shrink-0 text-muted">Срок</span>
    <UPopover
      :open="open" :content="{ align: 'start', sideOffset: 2 }"
      :ui="{ content: 'max-w-(--reka-popover-content-available-width) max-h-(--reka-popover-content-available-height) overflow-auto rounded-xl p-1.5 overscroll-contain' }"
      @update:open="show"
    >
      <button
        type="button" class="min-h-11 min-w-11 rounded-sm text-start outline-primary"
        :aria-label="label ? `Срок ${label}` : 'Срок'" :aria-disabled="locked"
        :class="late ? 'text-error' : label ? 'font-medium' : 'text-muted'"
        @mousedown.left.prevent
      >{{ label || 'Добавить' }}</button>
      <template #content>
        <div v-if="!calendar" class="w-52 max-w-full" :aria-busy="locked">
          <UButton
            v-for="shortcut in shortcuts" :key="shortcut.label" :label="shortcut.label"
            color="neutral" variant="ghost" block class="min-h-11 justify-start" :aria-disabled="locked"
            @click="select(shortcut.date)"
          />
          <UButton
            label="Выбрать дату" color="neutral" variant="ghost" block class="min-h-11 justify-start"
            :aria-disabled="locked" @click="!locked && (calendar = true)"
          />
          <UButton
            v-if="date" label="Убрать срок" color="neutral" variant="ghost" block class="min-h-11 justify-start"
            :aria-disabled="locked" @click="select(null)"
          />
        </div>
        <UCalendar
          v-else :range="false" :multiple="false" locale="ru-RU" :week-starts-on="1" :model-value="selected"
          :default-placeholder="selected ?? day" :min-value="minDate" :max-value="maxDate" initial-focus prevent-deselect
          calendar-label="Срок карточки" :aria-busy="locked"
          :prev-month="{ class: 'size-11 justify-center' }" :next-month="{ class: 'size-11 justify-center' }"
          :prev-year="{ class: 'size-11 justify-center' }" :next-year="{ class: 'size-11 justify-center' }"
          :view-control="{ class: 'min-h-11' }" :ui="{ cellTrigger: 'size-11 m-0', body: 'pt-2' }"
          @update:model-value="$event && select($event.toString())"
        />
      </template>
    </UPopover>
  </div>
</template>
