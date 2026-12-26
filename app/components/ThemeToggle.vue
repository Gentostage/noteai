<script setup lang="ts">
const mode = useColorMode()
const dark = computed(() => mode.value === 'dark')
const label = computed(() => dark.value ? 'Светлая тема' : 'Тёмная тема')
</script>

<template>
  <UButton
    color="neutral" variant="ghost" size="xl" class="size-11 justify-center rounded-full"
    :aria-label="label" :title="label"
    :icon="dark ? 'i-lucide-sun' : 'i-lucide-moon'"
    @click="mode.preference = dark ? 'light' : 'dark'"
  />
</template>
