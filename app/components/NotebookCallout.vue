<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'

const props = defineProps<{ kind: string, readOnly: boolean }>()
const emit = defineEmits<{ change: [kind: string] }>()
const types = [
  { id: 'note', label: 'Заметка', icon: 'i-lucide-notebook-pen', color: 'text-primary' },
  { id: 'tip', label: 'Совет', icon: 'i-lucide-lightbulb', color: 'text-success' },
  { id: 'warning', label: 'Внимание', icon: 'i-lucide-triangle-alert', color: 'text-warning' },
  { id: 'important', label: 'Важно', icon: 'i-lucide-circle-alert', color: 'text-error' },
]
const type = computed(() => types.find(item => item.id === props.kind) ?? types[0]!)
const options = computed<DropdownMenuItem[]>(() => types.map(({ id, label, icon, color }) => ({
  label, icon, ui: { itemLeadingIcon: color }, onSelect: () => emit('change', id),
})))
</script>

<template>
  <span v-if="readOnly" role="img" class="md-callout-icon" :aria-label="type.label" :title="type.label">
    <UIcon :name="type.icon" class="size-5" />
  </span>
  <UDropdownMenu v-else :items="options" :content="{ align: 'start' }" :modal="false">
    <button type="button" class="md-callout-icon" aria-label="Вид выноски" :title="type.label">
      <UIcon :name="type.icon" class="size-5" />
    </button>
  </UDropdownMenu>
</template>

<style>
.md-body .cm-editor .cm-line.md-callout {
  --callout: var(--ui-primary);
  background: color-mix(in srgb, var(--callout) 9%, transparent);
  padding-inline: 46px 12px;
}
.md-body .cm-editor .cm-line.md-callout-tip { --callout: var(--ui-success); }
.md-body .cm-editor .cm-line.md-callout-warning { --callout: var(--ui-warning); }
.md-body .cm-editor .cm-line.md-callout-important { --callout: var(--ui-error); }
.md-body .cm-editor .cm-line.md-callout-first { padding-top: 10px; border-start-start-radius: 10px; border-start-end-radius: 10px; }
.md-body .cm-editor .cm-line.md-callout-last { padding-bottom: 10px; border-end-start-radius: 10px; border-end-end-radius: 10px; }
.md-body .md-callout-icon {
  display: inline-grid;
  place-items: center;
  width: 44px;
  height: 44px;
  margin: -10px 2px -10px -46px;
  color: var(--callout);
  vertical-align: middle;
}
.md-body button.md-callout-icon { cursor: pointer; border-radius: 9px; }
.md-body button.md-callout-icon:focus-visible { outline: 2px solid currentColor; }
.md-body .md-highlight { color: inherit; background: color-mix(in srgb, #f8c332 36%, transparent); border-radius: 2px; }
</style>
