<script setup lang="ts">
import { boardPalette } from '#shared/boards'
import type { NotebookTag } from '#shared/planner'

defineProps<{ tag: NotebookTag, dotOnly?: boolean }>()
</script>

<template>
  <span class="inline-flex min-w-0 items-center gap-1.5 text-[13px]">
    <span aria-hidden="true" class="size-[7px] shrink-0 rounded-full" :style="{ backgroundColor: boardPalette[tag.color] }" />
    <span :class="dotOnly ? 'sr-only' : 'min-w-0 wrap-anywhere'">{{ tag.name }}</span>
  </span>
</template>
