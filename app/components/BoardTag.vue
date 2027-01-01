<script setup lang="ts">
import { boardPalette, type BoardTag } from '#shared/boards'

defineProps<{ tag: BoardTag }>()
</script>

<template>
  <span class="board-tag" :style="{ '--board-tag-color': boardPalette[tag.color] }">{{ tag.name }}</span>
</template>

<style scoped>
.board-tag {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 1px 8px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--board-tag-color) 16%, transparent);
  color: color-mix(in srgb, var(--board-tag-color) 50%, var(--ui-text-highlighted));
  font-size: 13px;
  line-height: 20px;
  overflow-wrap: anywhere;
}
</style>
