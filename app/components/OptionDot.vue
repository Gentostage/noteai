<script setup lang="ts">
import { boardPalette, type BoardColor } from '#shared/boards'

defineProps<{ color?: BoardColor }>()
</script>

<template>
  <span
    v-if="color" aria-hidden="true" class="inline-block size-2 shrink-0 rounded-full"
    :style="{ backgroundColor: boardPalette[color] }"
  />
</template>
