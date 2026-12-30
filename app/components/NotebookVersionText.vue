<script setup lang="ts">
import type { NotebookDiffPart } from '~/utils/notebook-diff-preview'

defineProps<{ parts: NotebookDiffPart[], heading?: boolean }>()
const tags = { same: 'span', added: 'ins', removed: 'del' } as const
const headingTags = ['h3', 'h4', 'h5', 'h6', 'h6', 'h6'] as const
</script>

<template>
  <component :is="heading ? 'h2' : 'div'" class="version-text">
    <template v-for="(part, index) in parts" :key="index">
      <component :is="headingTags[part.heading.level - 1]" v-if="part.heading" class="version-heading">{{ part.heading.label }}</component>
      <component :is="tags[part.kind]" v-else>
        <span v-if="part.kind !== 'same'" class="sr-only">{{ part.kind === 'added' ? 'Добавлено: ' : 'Удалено: ' }}</span><span
          v-if="part.kind !== 'same' && /^(?:\r?\n)+$/.test(part.text)" aria-hidden="true"
        >↵</span>{{ part.text }}
      </component>
    </template>
  </component>
</template>

<style scoped>
.version-text {
  white-space: break-spaces;
  overflow-wrap: anywhere;
}

.version-text ins,
.version-text del {
  border-radius: 2px;
  color: var(--ui-text-highlighted);
}

.version-text ins {
  background-color: color-mix(in srgb, var(--ui-success) 20%, var(--ui-bg));
  text-decoration: underline;
}

.version-text del {
  background-color: color-mix(in srgb, var(--ui-error) 18%, var(--ui-bg));
  text-decoration: line-through;
}

.version-text del + ins {
  margin-inline-start: 0.15em;
}

.version-heading {
  margin-block: 0.65em 0.2em;
  color: var(--ui-text-highlighted);
  font-weight: 650;
  line-height: 1.4;
}

h3.version-heading {
  font-size: 1.2em;
}

h4.version-heading {
  font-size: 1.1em;
}
</style>
