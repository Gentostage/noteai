<script setup lang="ts">
import { fromDate, parseDate, toCalendarDate } from '@internationalized/date'
import { formatCell } from '#shared/format'
import type { HomePage as HomeSnapshot } from '#shared/home'
import type { UpcomingItem } from '#shared/upcoming'
import type { WidgetSource, WidgetView } from '#shared/widgets'

const props = defineProps<{ snapshot?: HomeSnapshot, timeZone: string, desktop: boolean, error: boolean }>()
const emit = defineEmits<{
  openSection: [id: string]
  openRecord: [item: UpcomingItem]
  openSource: [source: WidgetSource, widget: WidgetView]
  retry: []
  suggest: [text: string]
}>()

const dateHeading = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' })
const fullDay = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long' })
const shortDay = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'short' })
const today = computed(() => props.snapshot && toCalendarDate(fromDate(new Date(props.snapshot.serverNow), props.timeZone)))
const heading = computed(() => today.value && dateHeading.format(today.value.toDate('UTC')).replace(/^\p{L}/u, letter => letter.toLocaleUpperCase('ru-RU')))
const localTime = computed(() => new Intl.DateTimeFormat('ru-RU', { timeZone: props.timeZone, hour: '2-digit', minute: '2-digit' }))
const expanded = ref(false)
const listId = useId()
const limit = 5
const extra = computed(() => Math.max(0, (props.snapshot?.upcoming.length ?? 0) - limit))
const entries = computed(() => (props.snapshot?.upcoming ?? []).slice(0, expanded.value ? undefined : limit).map((item) => {
  const date = item.dateType === 'date' ? parseDate(item.date) : toCalendarDate(fromDate(new Date(item.date), props.timeZone))
  const current = date.compare(today.value!) === 0
  const day = current ? 'Сегодня' : (props.desktop ? fullDay : shortDay).format(date.toDate('UTC')).replace(/\.$/, '')
  const value = item.remaining ?? item.value
  const time = item.dateType === 'datetime' ? localTime.value.format(new Date(item.date)) : ''
  const measure = value !== null ? formatCell(value, { type: typeof value === 'object' ? 'money' : 'decimal', unit: item.unit })
    : time
  return { item, day, current, measure, time: value !== null ? time : '' }
}))
const sections = computed(() => {
  const contents = new Map(props.snapshot?.sections.map(section => [section.id, section]))
  return props.snapshot?.catalog.sections.flatMap((section) => {
    const content = contents.get(section.id)
    if (!content) return []
    const latest = content.latest
    const date = latest && parseDate(latest.date)
    const lastDay = date && today.value && (date.compare(today.value) === 0 ? 'Сегодня'
      : date.compare(today.value.subtract({ days: 1 })) === 0 ? 'Вчера' : fullDay.format(date.toDate('UTC')))
    return [{ ...content, name: section.name, lastDay, latest: latest?.text }]
  }) ?? []
})
</script>

<template>
  <main aria-label="Главная" data-testid="home-page" class="min-h-0 min-w-0 overflow-y-auto overscroll-contain">
    <div class="mx-auto max-w-[1360px] px-4 pt-5 pb-6 sm:px-6 sm:pt-6 xl:px-8">
      <UAlert
        v-if="error" title="Не удалось обновить Главную" color="error" variant="soft" class="mb-4"
        :actions="[{ label: 'Повторить', onClick: () => emit('retry') }]"
      />
      <p v-if="!snapshot && !error" role="status" class="text-sm text-muted">Загрузка…</p>
      <template v-if="snapshot">
        <h1 v-if="snapshot.catalog.sections.length" class="text-xl font-semibold tracking-tight text-highlighted sm:text-2xl">{{ heading }}</h1>

        <section v-if="entries.length" data-testid="home-upcoming" aria-label="Ближайшее" class="mt-3 sm:mt-4">
          <ul :id="listId" class="divide-y divide-default">
            <li v-for="{ item, day, current, measure, time } in entries" :key="item.id">
              <button
                type="button" data-testid="home-upcoming-item" :data-record-id="item.id"
                class="upcoming-row grid min-h-11 w-full min-w-0 items-baseline gap-x-3 rounded-sm py-2 text-start text-sm hover:bg-elevated focus-visible:outline-2 focus-visible:outline-primary"
                @click="emit('openRecord', item)"
              >
                <span class="min-w-0" :class="item.status === 'overdue' ? 'text-error' : current ? 'text-primary' : 'text-muted'">
                  <time :datetime="item.date">{{ day }}<span v-if="time" class="block text-xs tabular-nums">{{ time }}</span></time>
                  <span v-if="item.status === 'overdue'" class="block text-xs">Просрочено</span>
                </span>
                <span class="min-w-0 wrap-anywhere text-highlighted">{{ item.label }}</span>
                <FormattedValue :value="measure" class="min-w-0 max-w-36 text-end tabular-nums" />
              </button>
            </li>
          </ul>
          <UButton
            v-if="extra" type="button" variant="link" color="neutral" class="-ms-2 min-h-11 px-2 text-muted"
            :aria-expanded="expanded" :aria-controls="listId" @click="expanded = !expanded"
          >{{ expanded ? 'Свернуть' : `Ещё ${extra}` }}</UButton>
        </section>

        <div v-if="sections.length" class="mt-3 space-y-3 sm:mt-4 sm:space-y-4">
          <section v-for="section in sections" :key="section.id" data-testid="home-section" :data-section-id="section.id">
            <h2 class="min-w-0">
              <button
                type="button" data-testid="home-section-open" :aria-label="`Открыть раздел «${section.name}»`"
                :aria-describedby="section.latest ? `${section.id}-latest` : undefined"
                class="flex min-h-11 w-full min-w-0 items-center justify-between gap-3 rounded-sm text-start focus-visible:outline-2 focus-visible:outline-primary"
                @click="emit('openSection', section.id)"
              >
                <span class="min-w-0 text-base font-semibold wrap-anywhere text-highlighted hover:underline">{{ section.name }}</span>
                <span v-if="section.latest" :id="`${section.id}-latest`" data-testid="home-latest" class="min-w-0 max-w-[55%] truncate text-[13px] text-muted" :title="section.latest">
                  <template v-if="desktop && section.lastDay">{{ section.lastDay }}: </template>{{ section.latest }}
                </span>
              </button>
            </h2>
            <div v-if="section.items.length" class="grid min-w-0 grid-cols-1 gap-3" :class="{ 'home-widget-grid': desktop }">
              <WidgetCard
                v-for="widget in section.items" :key="widget.id" :widget="widget" :catalog="snapshot.catalog"
                :time-zone="timeZone" :has-previous="false" :has-next="false" :pending="false" :editing="false" read-only
                @open="source => emit('openSource', source, widget)"
              />
            </div>
          </section>
        </div>
        <p v-else-if="!snapshot.catalog.sections.length" class="mt-4 text-sm text-muted">
          Раздел можно создать в чате. Например,
          <UButton type="button" variant="link" class="min-h-11 px-0" @click="emit('suggest', 'Создай раздел „Проекты“')">
            Создай раздел „Проекты“
          </UButton>
        </p>
      </template>
    </div>
  </main>
</template>

<style scoped>
.upcoming-row {
  grid-template-columns: 4.5rem minmax(0, 1fr) minmax(3.2rem, auto);
}
.upcoming-row > :last-child { justify-self: end; }
.home-widget-grid { grid-template-columns: repeat(auto-fit, minmax(min(100%, max(242px, 42%)), 1fr)); }
@media (min-width: 760px) {
  .upcoming-row { grid-template-columns: 6rem minmax(0, 1fr) minmax(4rem, auto); }
}
</style>
