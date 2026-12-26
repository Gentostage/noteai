<script setup lang="ts">
import { fromDate, parseDateTime, today, toCalendarDate } from '@internationalized/date'
import type { EntryPeriod } from '#shared/planner'

const props = defineProps<{ period: EntryPeriod, timeZone: string }>()
const emit = defineEmits<{ save: [period: EntryPeriod], close: [] }>()

function parts(at: string | null) {
  if (!at) return
  const local = fromDate(new Date(at), props.timeZone)
  return { day: toCalendarDate(local).toString(), time: [local.hour, local.minute].map(n => String(n).padStart(2, '0')).join(':') }
}

const start = parts(props.period.startAt)
const end = parts(props.period.endAt)
const allDay = ref(!start)
const startDate = ref(start?.day ?? props.period.startDate ?? today(props.timeZone).toString())
const startTime = ref(start?.time ?? '09:00')
const endDate = ref(end?.day ?? props.period.endDate ?? '')
const endTime = ref(end?.time ?? '')
const error = ref('')

function save() {
  error.value = ''
  if (endDate.value && endDate.value < startDate.value) {
    error.value = 'Конец периода раньше начала.'
    return
  }
  if (allDay.value) {
    emit('save', { startDate: startDate.value, endDate: endDate.value || null, startAt: null, endAt: null })
    return
  }
  try {
    const instant = (day: string, time: string) => parseDateTime(day + 'T' + time).toDate(props.timeZone, 'reject').toISOString()
    const startAt = instant(startDate.value, startTime.value)
    const endAt = endTime.value ? instant(endDate.value || startDate.value, endTime.value) : null
    if (endAt && endAt < startAt) {
      error.value = 'Конец периода раньше начала.'
      return
    }
    emit('save', { startDate: null, endDate: null, startAt, endAt })
  }
  catch { error.value = 'Проверьте время в своём часовом поясе.' }
}
</script>

<template>
  <UModal open title="Дата и время" :ui="{ content: 'max-w-sm' }" @update:open="!$event && emit('close')">
    <template #body>
      <form class="space-y-4" @submit.prevent="save">
        <USwitch v-model="allDay" size="lg" label="Весь день" />
        <div class="flex items-end gap-2">
          <UFormField label="Начало" class="min-w-0 flex-1">
            <UInput v-model="startDate" type="date" class="w-full" required />
          </UFormField>
          <UInput v-if="!allDay" v-model="startTime" type="time" aria-label="Время начала" class="w-28" required />
        </div>
        <div class="flex items-end gap-2">
          <UFormField label="Конец" class="min-w-0 flex-1">
            <UInput v-model="endDate" type="date" :min="startDate" class="w-full" />
          </UFormField>
          <UInput v-if="!allDay" v-model="endTime" type="time" aria-label="Время окончания" class="w-28" :required="!!endDate" />
        </div>
        <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
        <div class="flex justify-end gap-2">
          <UButton
            v-if="period.startDate || period.startAt" variant="link" color="neutral" class="me-auto"
            @click="emit('save', { startDate: null, endDate: null, startAt: null, endAt: null })"
          >Убрать дату</UButton>
          <UButton type="submit">Готово</UButton>
        </div>
      </form>
    </template>
  </UModal>
</template>
