<script setup lang="ts">
import { parseDate, today } from '@internationalized/date'
import type { EntryPeriod } from '#shared/planner'
import { plannerInstant, plannerLocalTime, type PlannerDateTime } from '~/utils/plannerDates'

const props = defineProps<{
  period: EntryPeriod
  timeZone: string
  chooseTime?: boolean
  busy?: boolean
  problem?: string
  extension?: string
}>()
const emit = defineEmits<{ save: [period: EntryPeriod], close: [], extend: [], clearProblem: [] }>()

const presets = [
  { minutes: 15, label: '15 мин' },
  { minutes: 30, label: '30 мин' },
  { minutes: 60, label: '1 ч' },
  { minutes: 90, label: '1 ч 30 мин' },
  { minutes: 120, label: '2 ч' },
  { minutes: null, label: 'Нет' },
]
const minute = 60_000
const id = useId()
const currentYear = today(props.timeZone).year
const shortDate = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long' })
function displayDate(day: string) {
  if (!day) return 'Нет'
  const date = new Date(day)
  const year = date.getUTCFullYear()
  return shortDate.format(date) + (year === currentYear ? '' : ' ' + year)
}

const allDay = ref(!!props.period.startDate && !props.chooseTime)
const start = ref<PlannerDateTime>(props.period.startAt
  ? plannerLocalTime(Date.parse(props.period.startAt), props.timeZone)
  : { day: props.period.startDate ?? today(props.timeZone).toString(), time: '09:00' })

function localEnd(instant: number) {
  const local = plannerLocalTime(instant, props.timeZone)
  return { ...local, day: local.day === start.value.day ? '' : local.day }
}

const end = ref<PlannerDateTime>(props.period.endAt
  ? localEnd(Date.parse(props.period.endAt))
  : { day: props.period.endDate ?? '', time: props.chooseTime && props.period.endDate ? start.value.time : '' })
let lastStartDay = start.value.day
const startAt = computed(() => plannerInstant(start.value, props.timeZone))
const endAt = computed(() => plannerInstant(end.value, props.timeZone, start.value.day))
const duration = ref(readDuration())
const error = ref('')
const choices = computed(() => presets.map(preset => ({
  ...preset,
  selected: preset.minutes === null ? !end.value.time && !end.value.day : duration.value === preset.minutes * minute,
})))

function readDuration() {
  const first = startAt.value
  const last = endAt.value
  return first !== null && last !== null && last >= first ? last - first : null
}

function clearProblem() {
  error.value = ''
  emit('clearProblem')
}

function toggleAllDay(value: boolean) {
  if (props.busy || allDay.value === value) return
  allDay.value = value
  if (!value) {
    // У многодневной записи сохраняется последний день при переходе ко времени.
    if (!end.value.time && end.value.day) end.value = { ...end.value, time: start.value.time }
    duration.value = readDuration()
  }
  clearProblem()
}

function setStart(field: 'day' | 'time', value: string) {
  if (props.busy || start.value[field] === value) return
  start.value = { ...start.value, [field]: value, instant: undefined }
  if (allDay.value && value) {
    // У периода в целых днях при переносе сохраняется число календарных дней.
    const days = (Date.parse(value) - Date.parse(lastStartDay)) / 86_400_000
    const day = end.value.day && parseDate(end.value.day).add({ days }).toString()
    end.value = { ...end.value, day, instant: undefined }
  }
  else if (!allDay.value && startAt.value !== null) {
    if (duration.value !== null) end.value = localEnd(startAt.value + duration.value)
    else duration.value = readDuration()
  }
  if (start.value.day) lastStartDay = start.value.day
  clearProblem()
}

function setEnd(field: 'day' | 'time', value: string) {
  if (props.busy || end.value[field] === value) return
  end.value = { ...end.value, [field]: value, instant: undefined }
  duration.value = readDuration()
  clearProblem()
}

function selectDuration(minutes: number | null) {
  if (props.busy) return
  if (minutes === null) end.value = { day: '', time: '' }
  else if (startAt.value !== null) end.value = localEnd(startAt.value + minutes * minute)
  else return
  duration.value = readDuration()
  clearProblem()
}

function save() {
  if (props.busy) return
  error.value = ''
  if (allDay.value) {
    if (end.value.day && end.value.day < start.value.day) {
      error.value = 'Конец периода раньше начала.'
      return
    }
    emit('save', { startDate: start.value.day, endDate: end.value.day || null, startAt: null, endAt: null })
    return
  }
  const first = startAt.value
  const last = endAt.value
  if (first === null || (end.value.time && last === null)) {
    error.value = 'Укажите однозначное местное время для выбранного часового пояса.'
    return
  }
  if (last !== null && last < first) {
    error.value = 'Конец периода раньше начала.'
    return
  }
  emit('save', {
    startDate: null, endDate: null, startAt: new Date(first).toISOString(),
    endAt: last === null ? null : new Date(last).toISOString(),
  })
}

function removeDate() {
  if (props.busy) return
  clearProblem()
  emit('save', { startDate: null, endDate: null, startAt: null, endAt: null })
}
</script>

<template>
  <UModal
    open title="Дата и время" :dismissible="!busy" :close="{ disabled: busy }"
    :ui="{ content: 'max-w-sm', header: 'px-4 sm:px-5', body: 'px-4 pt-2 pb-4 sm:px-5 sm:pt-2 sm:pb-5' }"
    @update:open="!$event && !busy && emit('close')"
  >
    <template #body>
      <form class="[color-scheme:light] dark:[color-scheme:dark]" :aria-busy="busy" @submit.prevent="save">
        <fieldset :disabled="busy" class="min-w-0">
          <USwitch
            :model-value="allDay" :disabled="busy" size="lg" label="Весь день"
            class="min-h-11 items-center justify-between border-b border-default"
            :ui="{
              container: 'order-2 h-11', wrapper: 'order-1 ms-0', label: 'text-muted',
              base: 'relative isolate size-11 border-4 bg-transparent! outline-primary before:absolute before:-inset-x-0.5 before:inset-y-1.5 before:-z-10 before:rounded-full before:bg-accented data-[state=checked]:before:bg-primary',
            }"
            @update:model-value="toggleAllDay"
          />
          <div class="period-field" :data-display="displayDate(start.day)">
            <label :for="`${id}-start-date`">{{ allDay ? 'Начало' : 'Дата' }}</label>
            <UInput
              :id="`${id}-start-date`" :model-value="start.day" type="date" class="w-full" required
              @update:model-value="setStart('day', $event)"
            />
          </div>
          <template v-if="!allDay">
            <div class="period-field" :data-display="start.time || 'Нет'">
              <label :for="`${id}-start-time`">Время начала</label>
              <UInput
                :id="`${id}-start-time`" :model-value="start.time" type="time" class="w-full" required
                @update:model-value="setStart('time', $event)"
              />
            </div>
            <div class="period-field" :data-display="end.time || 'Нет'">
              <label :for="`${id}-end-time`">Время окончания</label>
              <UInput
                :id="`${id}-end-time`" :model-value="end.time" type="time" class="w-full" :required="!!end.day"
                @update:model-value="setEnd('time', $event)"
              />
            </div>
          </template>
          <div class="period-field" :data-display="!allDay && !end.day && end.time ? 'В тот же день' : displayDate(end.day)">
            <label :for="`${id}-end-date`">{{ allDay ? 'Конец' : 'Дата окончания' }}</label>
            <UInput
              :id="`${id}-end-date`" :model-value="end.day" type="date" :min="allDay ? start.day : undefined" class="w-full"
              @update:model-value="setEnd('day', $event)"
            />
          </div>
          <div v-if="!allDay" class="mt-3 grid grid-cols-3 gap-2" role="group" aria-label="Продолжительность">
            <UButton
              v-for="choice in choices" :key="choice.label" type="button" class="justify-center rounded-full px-1"
              :aria-pressed="choice.selected" :variant="choice.selected ? 'solid' : 'outline'"
              :color="choice.selected ? 'primary' : 'neutral'"
              :disabled="busy || (choice.minutes !== null && startAt === null)" @click="selectDuration(choice.minutes)"
            >{{ choice.label }}</UButton>
          </div>
          <p v-if="error || problem" role="alert" class="period-error mt-3 text-sm wrap-anywhere">{{ error || problem }}</p>
          <UButton
            v-if="extension && !error" type="button" variant="link" class="justify-start px-0 text-start wrap-anywhere"
            :disabled="busy" @click="!busy && emit('extend')"
          >{{ extension }}</UButton>
          <div class="mt-4 flex justify-end gap-2">
            <UButton
              v-if="period.startDate || period.startAt" type="button" variant="link" color="neutral" class="me-auto px-0"
              :disabled="busy" @click="removeDate"
            >Убрать дату</UButton>
            <UButton type="submit" :disabled="busy">Готово</UButton>
          </div>
        </fieldset>
      </form>
    </template>
  </UModal>
</template>

<style scoped>
.period-error {
  color: color-mix(in srgb, var(--ui-error) 72%, var(--ui-text-highlighted));
}

.period-field {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 9.5rem);
  align-items: center;
  gap: 0.5rem;
  min-height: 3rem;
  border-bottom: 1px solid var(--ui-border);
  color: var(--ui-text-muted);
  font-size: 0.875rem;
}

/* Вне фокуса все платформы показывают русскую дату и 24 часа.
   Для ввода остаётся нативный контрол с его клавиатурой и выбором даты. */
.period-field:not(:focus-within) :deep(input) {
  opacity: 0;
}

.period-field:not(:focus-within)::after {
  position: absolute;
  inset-inline-end: 0;
  color: var(--ui-text-highlighted);
  font-variant-numeric: tabular-nums;
  pointer-events: none;
  content: attr(data-display);
}
</style>
