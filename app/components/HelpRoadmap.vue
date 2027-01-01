<script setup lang="ts">
import type { HelpPageAddress } from '#shared/help'
import { roadmap } from '~/utils/helpContent'

const emit = defineEmits<{ navigate: [event: MouseEvent, page: HelpPageAddress] }>()

const sections = [
  { title: 'Сейчас', items: roadmap.features.filter(item => item.status === 'now') },
  { title: 'Дальше', items: roadmap.features.filter(item => item.status === 'next') },
  {
    title: 'Недавно готово',
    items: roadmap.features.filter(item => item.status === 'done')
      .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '')),
  },
].filter(section => section.items.length)
</script>

<template>
  <section v-for="section in sections" :key="section.title" class="roadmap-section">
    <h2>{{ section.title }}</h2>
    <HelpRoadmapItems :items="section.items" @navigate="(...args) => emit('navigate', ...args)" />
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
</style>
