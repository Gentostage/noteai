<script setup lang="ts">
import { attachmentUrl, type FileInfo } from '#shared/files'

defineProps<{ photos: FileInfo[] }>()
const base = useRuntimeConfig().public.apiBase
const opened = ref<number>()
</script>

<template>
  <div v-if="photos.length" class="flex flex-wrap justify-end gap-1.5">
    <button
      v-for="(photo, index) in photos" :key="photo.id" type="button"
      class="w-fit max-w-full cursor-zoom-in overflow-hidden rounded-2xl bg-elevated outline-primary"
      :aria-label="`Открыть фото «${photo.name}»`" @click="opened = index"
    >
      <img
        :src="attachmentUrl(base, photo.id)" :alt="photo.name" :width="photo.width ?? undefined" :height="photo.height ?? undefined"
        class="block h-auto max-h-[190px] w-auto max-w-[200px] object-contain" loading="lazy" decoding="async"
      >
    </button>
    <AttachmentViewer v-if="opened !== undefined" v-model:index="opened" :images="photos" @close="opened = undefined" />
  </div>
</template>
