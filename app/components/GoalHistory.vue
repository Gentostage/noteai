<script setup lang="ts">
import { parseDate } from '@internationalized/date'
import type { GoalPoint, PeriodGoalView } from '#shared/goals'

const props = defineProps<{ goal: PeriodGoalView, history: GoalPoint[] }>()
const shortMonth = new Intl.DateTimeFormat('ru-RU', { month: 'short', timeZone: 'UTC' })
const fullDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
const reference = computed(() => props.goal.direction === 'atMost' ? 'предел' : 'цель')
const chart = computed(() => {
  // Округление используется только для высоты и короткой подписи столбца.
  const values = props.history.flatMap(item => [Number(item.current), Number(item.target)])
  const bottom = Math.min(0, ...values)
  const top = Math.max(0, ...values)
  const position = (n: number) => 92 * (n - bottom) / ((top - bottom) || 1)
  const scale = Math.max(top, -bottom)
  const [divisor, suffix] = scale >= 1e9 ? [1e9, 'млрд'] : scale >= 1e6 ? [1e6, 'млн'] : scale >= 1e3 ? [1e3, 'тыс.'] : [1, '']
  const unit = [suffix, goalUnit(props.goal)].filter(Boolean).join(' ')
  const format = new Intl.NumberFormat('ru-RU', { maximumSignificantDigits: divisor === 1 ? 5 : 3 })
  const bars = props.history.map((point, index) => {
    const day = parseDate(point.range.from!).toDate('UTC')
    const period = props.goal.period
    const label = period === 'month' ? shortMonth.format(day).slice(0, 3)
      : period === 'year' ? String(day.getUTCFullYear())
        : point.range.from!.slice(5).split('-').reverse().join('.')
    const date = fullDate.formatRange(day, parseDate(point.range.to!).toDate('UTC')).replace(/\sг\.$/, '')
    const title = `${date} · ${goalValue(props.goal, point.current)} · ${reference.value} ${goalValue(props.goal, point.target)}`
    const start = position(0)
    const end = position(Number(point.current))
    const height = Math.abs(end - start)
    const value = Number(point.current) / divisor
    return {
      label, title, exceeded: props.goal.direction === 'atMost' && !point.met,
      current: index === props.history.length - 1, height, bottom: Math.min(start, end),
      line: position(Number(point.target)), negative: value < 0, number: format.format(value),
    }
  })
  return { unit, bars }
})
</script>

<template>
  <figure data-testid="goal-history" class="mt-6 min-w-0 text-xs tabular-nums">
    <div class="grid auto-cols-fr grid-flow-col">
      <UPopover v-for="bar in chart.bars" :key="bar.title" :content="{ side: 'top', sideOffset: 4 }">
        <button
          type="button" class="group min-w-0 rounded-sm focus-visible:outline-2 focus-visible:outline-primary"
          :aria-label="bar.title" :title="bar.title"
        >
          <span class="relative block h-32 border-b border-default" aria-hidden="true">
            <span
              class="absolute inset-x-1 group-hover:opacity-85"
              :class="[bar.negative ? 'rounded-b' : 'rounded-t', bar.exceeded ? 'bg-red-600' : bar.current ? 'bg-blue-600' : 'bg-blue-200 dark:bg-blue-900']"
              :style="{ bottom: bar.bottom + '%', height: bar.height + '%' }"
            />
            <span class="absolute inset-x-0 border-t border-dashed border-current text-muted" :style="{ bottom: bar.line + '%' }" />
            <span
              class="absolute inset-x-0 mx-auto block w-fit max-w-full rounded-sm px-0.5 text-[11px] leading-4"
              :style="{ bottom: 'calc(' + bar.bottom + '% + 3px)' }"
              :class="bar.height < 17 ? 'bg-default text-highlighted' : bar.exceeded ? 'bg-red-600 text-white'
                : bar.current ? 'bg-blue-600 text-white' : 'bg-blue-200 text-slate-950 dark:bg-blue-900 dark:text-white'"
            >{{ bar.number }}</span>
          </span>
          <span class="mt-1.5 block text-muted">{{ bar.label }}</span>
        </button>
        <template #content><p class="max-w-60 p-3 text-sm wrap-anywhere">{{ bar.title }}</p></template>
      </UPopover>
    </div>
    <figcaption class="mt-1.5 text-muted">{{ chart.unit && chart.unit + ', ' }}пунктир — {{ reference }}</figcaption>
  </figure>
</template>
