<script setup lang="ts">
import { parseDate, type CalendarDate } from '@internationalized/date'
import { calendarGrid, calendarLocale, calendarWeekEnd, calendarWeekStart } from '~/utils/plannerCalendar'

const props = defineProps<{
  day: string
  today: string
  month: boolean
  desktop: boolean
  days: string[]
  markedDays: Set<string>
}>()
const emit = defineEmits<{ select: [day: string] }>()
const grid = useTemplateRef('grid')
const periodId = useId()
const weekdays = [
  ['Пн', 'Понедельник'], ['Вт', 'Вторник'], ['Ср', 'Среда'], ['Чт', 'Четверг'],
  ['Пт', 'Пятница'], ['Сб', 'Суббота'], ['Вс', 'Воскресенье'],
] as const
const monthFormat = new Intl.DateTimeFormat(calendarLocale, { timeZone: 'UTC', month: 'long', year: 'numeric' })
const weekFormat = new Intl.DateTimeFormat(calendarLocale, { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' })
const dateLabel = new Intl.DateTimeFormat(calendarLocale, { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
const capitalize = (value: string) => value.replace(/^\p{L}/u, letter => letter.toLocaleUpperCase(calendarLocale))

const selected = computed(() => parseDate(props.day))
const period = computed(() => calendarGrid(selected.value, props.month))
const heading = computed(() => props.month
  ? capitalize(monthFormat.format(selected.value.toDate('UTC')).replace(/\sг\.$/, ''))
  : weekFormat.formatRange(period.value.first.toDate('UTC'), period.value.last.toDate('UTC')).replace(/\sг\.$/, ''))

function selectDay(day: CalendarDate) {
  const key = day.toString()
  emit('select', key)
  void nextTick(() => grid.value?.querySelector<HTMLElement>(`[data-date="${key}"]`)?.focus({ preventScroll: true }))
}

function movePeriod(step: number) {
  selectDay(selected.value.add(props.month ? { months: step } : { weeks: step }))
}

function navigate(event: KeyboardEvent, day: CalendarDate) {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  let next: CalendarDate
  switch (event.key) {
    case 'ArrowLeft': next = day.subtract({ days: 1 }); break
    case 'ArrowRight': next = day.add({ days: 1 }); break
    case 'ArrowUp': next = day.subtract({ weeks: 1 }); break
    case 'ArrowDown': next = day.add({ weeks: 1 }); break
    case 'Home': next = calendarWeekStart(day); break
    case 'End': next = calendarWeekEnd(day); break
    case 'PageUp': next = day.subtract(event.shiftKey ? { years: 1 } : props.month ? { months: 1 } : { weeks: 1 }); break
    case 'PageDown': next = day.add(event.shiftKey ? { years: 1 } : props.month ? { months: 1 } : { weeks: 1 }); break
    default: return
  }
  event.preventDefault()
  selectDay(next)
}
</script>

<template>
  <div class="min-w-0" data-testid="planner-date-strip">
    <div class="flex min-w-0 items-center gap-1">
      <p :id="periodId" aria-live="polite" data-testid="planner-calendar-period" class="me-auto min-w-0 text-sm font-semibold text-highlighted">
        {{ heading }}
      </p>
      <UButton
        v-if="day !== today" type="button" color="primary" variant="ghost" size="xs"
        class="shrink-0 px-1.5 max-[820px]:min-h-11" @click="selectDay(parseDate(today))"
      >Сегодня</UButton>
      <UButton
        type="button" icon="i-lucide-chevron-left" color="neutral" variant="ghost"
        :aria-label="month ? 'Предыдущий месяц' : 'Предыдущая неделя'"
        data-testid="planner-calendar-previous" class="shrink-0 justify-center p-0" :class="desktop ? 'size-8' : 'size-11'"
        @click="movePeriod(-1)"
      />
      <UButton
        type="button" icon="i-lucide-chevron-right" color="neutral" variant="ghost"
        :aria-label="month ? 'Следующий месяц' : 'Следующая неделя'"
        data-testid="planner-calendar-next" class="shrink-0 justify-center p-0" :class="desktop ? 'size-8' : 'size-11'"
        @click="movePeriod(1)"
      />
    </div>
    <table v-if="month || !desktop || days.length === 1" ref="grid" role="grid" :aria-labelledby="periodId" class="w-full table-fixed text-center text-sm tabular-nums">
      <thead>
        <tr>
          <th v-for="[short, full] in weekdays" :key="short" scope="col" :aria-label="full" class="text-xs font-normal text-muted">
            {{ short }}
          </th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="week in period.weeks" :key="week[0]!.toString()">
          <td v-for="date in week" :key="date.toString()" role="gridcell" :aria-selected="date.toString() === day" class="p-0">
            <UButton
              type="button" color="neutral" variant="ghost" size="sm"
              :aria-label="capitalize(dateLabel.format(date.toDate('UTC'))) + (markedDays.has(date.toString()) ? ', есть записи' : '')"
              :aria-current="date.toString() === today ? 'date' : undefined"
              data-testid="planner-calendar-date" data-planner-drop="date" :data-day="date.toString()" :data-date="date.toString()"
              :data-selected="date.toString() === day" :data-has-items="markedDays.has(date.toString())"
              :tabindex="date.toString() === day ? 0 : -1"
              class="calendar-date relative w-full min-w-0 justify-center rounded-lg p-0"
              :class="[
                month ? 'min-h-8' : 'min-h-11', date.month === selected.month || !desktop ? 'text-highlighted' : 'text-muted',
                { 'bg-elevated': days.length > 1 && days.includes(date.toString()) },
              ]"
              @click="selectDay(date)" @keydown="navigate($event, date)"
            >{{ date.day }}</UButton>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.calendar-date {
  min-inline-size: 0;
}

@media (min-width: 821px) and (pointer: fine) {
  .calendar-date {
    min-block-size: 32px;
  }
}

.calendar-date[data-selected='true'] {
  background-color: var(--ui-primary);
  color: var(--ui-text-inverted);
  font-weight: 600;
}

.calendar-date[aria-current='date'][data-selected='false'] {
  color: var(--ui-primary);
  font-weight: 600;
}

.calendar-date[data-selected='true']:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: -3px;
}

.calendar-date[data-has-items='true']::after {
  position: absolute;
  bottom: 2px;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background-color: var(--ui-primary);
  content: '';
}

.calendar-date[data-has-items='true'][data-selected='true']::after {
  background-color: currentColor;
}
</style>
