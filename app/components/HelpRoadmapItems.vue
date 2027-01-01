<script setup lang="ts">
import { helpPath } from '#shared/help'
import type { HelpPageAddress, RoadmapFeature } from '#shared/help'
import { helpArticles } from '~/utils/helpContent'

defineProps<{ items: RoadmapFeature[] }>()
const emit = defineEmits<{ navigate: [event: MouseEvent, page: HelpPageAddress] }>()

function topicPage(slug: string): HelpPageAddress {
  return { kind: 'help', slug }
}
</script>

<template>
  <ul class="roadmap-items" role="list">
    <li v-for="item in items" :key="item.id" class="roadmap-item">
      <span class="roadmap-mark" :data-status="item.status" aria-hidden="true">{{ item.status === 'done' ? '✓' : '' }}</span>
      <div>
        <p class="roadmap-item-title">{{ item.title }}</p>
        <p class="roadmap-description">{{ item.description }}</p>
        <div v-if="item.status === 'done' && item.topics.length" class="roadmap-links">
          <a
            v-for="(slug, index) in item.topics" :key="slug" class="help-link" :href="helpPath(topicPage(slug))"
            @click="emit('navigate', $event, topicPage(slug))"
          >{{ index === 0 ? 'Как работает' : helpArticles.find(article => article.slug === slug)?.title || slug }}</a>
        </div>
      </div>
    </li>
  </ul>
</template>

<style scoped>
.roadmap-item {
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr);
  gap: 10px;
  padding-block: 11px;
  border-block-start: 1px solid var(--ui-border);
}
.roadmap-item-title { color: var(--ui-text-highlighted); font-weight: 500; }
.roadmap-description { color: var(--ui-text-muted); font-size: 14px; }
.roadmap-links { display: flex; flex-wrap: wrap; column-gap: 16px; font-size: 14px; }
.roadmap-links a { display: inline-flex; align-items: center; min-height: 36px; }
.roadmap-mark {
  display: grid;
  width: 18px;
  height: 18px;
  margin-block-start: 2px;
  place-items: center;
  border: 2px solid color-mix(in srgb, var(--ui-text-muted) 50%, var(--ui-bg));
  border-radius: 50%;
  font-size: 11px;
  line-height: 1;
}
.roadmap-mark[data-status="done"] { border-color: #1f7a46; background: #1f7a46; color: white; }
.roadmap-mark[data-status="now"] {
  border-color: var(--ui-primary);
  background: radial-gradient(var(--ui-primary) 0 38%, transparent 42%);
}
@media (pointer: coarse) {
  .roadmap-links a { min-height: 44px; }
}
</style>
