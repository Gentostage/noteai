<script setup lang="ts">
import type { HelpPageAddress } from '#shared/help'
import { roadmap } from '~/utils/helpContent'

const props = defineProps<{ month?: string }>()
const emit = defineEmits<{ navigate: [event: MouseEvent, page: HelpPageAddress] }>()

const current = roadmap.features.filter(item => item.status === 'now')
const recent = roadmap.features.filter(item => item.status === 'done')
  .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''))
const upcoming = roadmap.features.filter(item => item.status === 'next')
const monthFormat = new Intl.DateTimeFormat('ru-RU', { month: 'long', timeZone: 'UTC' })
const months = computed(() => roadmap.months.map(({ month, title }) => ({
  month,
  title,
  label: monthFormat.format(new Date(`${month}-01T00:00:00Z`)),
  main: upcoming.filter(item => item.month === month && !item.reserve),
  reserve: upcoming.filter(item => item.month === month && item.reserve),
})).filter(({ month, main, reserve }) => month === props.month || main.length || reserve.length))
const openMonth = computed(() => months.value.find(item => item.month === props.month)?.month ?? months.value[0]?.month)
</script>

<template>
  <section v-if="current.length" class="roadmap-section">
    <h2>Сейчас</h2>
    <HelpRoadmapItems :items="current" @navigate="(...args) => emit('navigate', ...args)" />
  </section>
  <section v-if="recent.length" class="roadmap-section">
    <h2>Недавно готово</h2>
    <HelpRoadmapItems :items="recent" @navigate="(...args) => emit('navigate', ...args)" />
  </section>
  <section v-if="months.length" class="roadmap-section">
    <h2>Дальше</h2>
    <details v-for="item in months" :key="item.month" class="roadmap-month" :data-roadmap-month="item.month" :open="item.month === openMonth">
      <summary>
        <span>{{ item.title }}</span>
        <span class="roadmap-month-caption">{{ item.label }} <span class="roadmap-month-arrow" aria-hidden="true" /></span>
      </summary>
      <HelpRoadmapItems v-if="item.main.length" class="roadmap-month-items" :items="item.main" @navigate="(...args) => emit('navigate', ...args)" />
      <template v-if="item.reserve.length">
        <h3>Если успеем</h3>
        <HelpRoadmapItems class="roadmap-month-items" :items="item.reserve" @navigate="(...args) => emit('navigate', ...args)" />
      </template>
      <p v-if="!item.main.length && !item.reserve.length" class="roadmap-empty">На этот месяц нет других планов.</p>
    </details>
  </section>
</template>

<style scoped>
.roadmap-section + .roadmap-section { margin-block-start: 28px; }
.roadmap-section h2 {
  margin-block-end: 6px;
  color: var(--ui-text-highlighted);
  font-size: 18px;
  font-weight: 600;
}
.roadmap-month {
  border-block-start: 1px solid var(--ui-border);
  scroll-margin-block-start: calc(var(--help-header-height, 0px) + 10px);
}
.roadmap-month summary {
  display: flex;
  min-height: 44px;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px 12px;
  padding-block: 12px;
  color: var(--ui-text-highlighted);
  font-weight: 500;
  cursor: pointer;
  list-style: none;
}
.roadmap-month summary::-webkit-details-marker { display: none; }
.roadmap-month-caption {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 9px;
  padding-inline-end: 4px;
  color: var(--ui-text-muted);
  font-weight: 400;
  text-transform: capitalize;
}
.roadmap-month-arrow {
  width: 7px;
  height: 7px;
  transform: rotate(45deg);
  border-block-start: 1.5px solid currentColor;
  border-inline-end: 1.5px solid currentColor;
}
.roadmap-month[open] .roadmap-month-arrow { transform: translateY(-2px) rotate(135deg); }
.roadmap-month :is(h3, .roadmap-empty) { color: var(--ui-text-muted); font-size: 14px; }
.roadmap-month h3 { margin-block-start: 12px; font-weight: 500; }
.roadmap-empty { padding-block-end: 11px; }
.roadmap-month-items :deep(.roadmap-item:first-child) { border-block-start: 0; }
</style>
