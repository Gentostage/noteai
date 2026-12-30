<script setup lang="ts">
import type { ChatTarget } from '#shared/chat'

const props = defineProps<{ text: string, targets?: ChatTarget[] }>()
const emit = defineEmits<{ open: [target: ChatTarget] }>()

type Part = { text: string, strong: boolean, link?: ChatTarget }

const answer = computed(() => {
  const parts: Part[] = []
  const remaining = new Set(props.targets)
  // После переименования в тексте ответа осталось исходное название.
  // Сопоставляем только названия от сервера, разметка и адреса от модели не нужны.
  const labels = new Map<string, ChatTarget[]>()
  for (const target of remaining) {
    const key = (target.originalLabel ?? target.label).toLowerCase()
    if (key) labels.set(key, [...(labels.get(key) ?? []), target])
  }
  const names = [...labels.keys()].sort((a, b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = names.length ? new RegExp('(?<![\\p{L}\\p{N}_])(' + names.join('|') + ')(?![\\p{L}\\p{N}_])', 'iu') : null
  for (const [index, raw] of props.text.split(/(\*\*[^*\n]+\*\*)/g).entries()) {
    const strong = index % 2 === 1
    const text = strong ? raw.slice(2, -2) : raw
    for (const [i, chunk] of (pattern ? text.split(pattern) : [text]).entries()) {
      if (!chunk) continue
      const target = i % 2 ? labels.get(chunk.toLowerCase())?.shift() : undefined
      if (target) remaining.delete(target)
      parts.push({ text: target?.label ?? chunk, strong, link: target?.unavailable ? undefined : target })
    }
  }
  return { parts, below: [...remaining] }
})
</script>

<template>
  <p v-if="text" class="wrap-anywhere whitespace-pre-wrap">
    <template v-for="(part, index) in answer.parts" :key="index">
      <button
        v-if="part.link" type="button" role="link" class="answer-link" :class="{ 'font-semibold': part.strong }"
        @click="emit('open', part.link)"
      ><InlineText :text="part.text" /></button>
      <strong v-else-if="part.strong" class="font-semibold"><InlineText :text="part.text" /></strong>
      <InlineText v-else :text="part.text" />
    </template>
  </p>
  <div v-if="answer.below.length" class="mt-1 flex flex-col items-start gap-1">
    <template v-for="target in answer.below" :key="target.kind + target.id">
      <InlineText v-if="target.unavailable" class="wrap-anywhere" :text="target.label" />
      <button v-else type="button" role="link" class="answer-link" @click="emit('open', target)">
        <InlineText :text="target.label" />
      </button>
    </template>
  </div>
</template>

<style scoped>
.answer-link {
  min-width: 0;
  min-height: 0;
  max-width: 100%;
  text-align: start;
  color: var(--ui-primary);
  overflow-wrap: anywhere;
  text-decoration: underline;
  text-underline-offset: 3px;
}
</style>
