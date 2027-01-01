<script setup lang="ts">
import type { AgentIssue } from '#shared/agent-calls'

const props = defineProps<{ timeZone: string, fullscreen: boolean }>()
const emit = defineEmits<{ back: [], undone: [] }>()
const heading = useTemplateRef('heading')
const content = useTemplateRef('content')
const tab = ref<string | number>('keys')
const issue = shallowRef<AgentIssue>()
const tabs = [
  { label: 'Ключи', value: 'keys', slot: 'keys' },
  { label: 'Обращения', value: 'calls', slot: 'calls' },
  { label: 'Узкие места', value: 'issues', slot: 'issues' },
]

function showIssue(item: AgentIssue) {
  issue.value = item
  tab.value = 'calls'
  void nextTick(() => content.value?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus())
}

watch(tab, value => {
  if (value !== 'calls') issue.value = undefined
})
onMounted(() => heading.value?.focus({ preventScroll: true }))
</script>

<template>
  <main class="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-[18px] pt-1 pb-8 lg:px-8">
    <Teleport to="#page-actions">
      <div class="mx-auto flex w-full max-w-[640px] items-center gap-1">
        <UButton
          type="button" color="neutral" variant="ghost" icon="i-lucide-chevron-left"
          aria-label="Назад" title="Назад" class="size-11! min-h-11! min-w-11! justify-center"
          @click="emit('back')"
        />
        <h1 ref="heading" tabindex="-1" class="page-title">Агенты</h1>
      </div>
    </Teleport>
    <div ref="content" class="mx-auto max-w-[640px]">
      <UTabs
        v-model="tab" :items="tabs" variant="link"
        :ui="{
          list: 'w-full justify-start gap-x-5 overflow-x-auto border-b border-default p-0',
          trigger: 'min-h-11 shrink-0 px-0 text-[15px] font-normal whitespace-nowrap',
          indicator: 'bottom-0 h-0.5', content: 'pt-2',
        }"
      >
        <template #keys>
          <AgentKeys v-bind="props" />
        </template>
        <template #calls>
          <AgentCalls v-bind="props" :issue="issue" @clear-issue="issue = undefined" @undone="emit('undone')" />
        </template>
        <template #issues>
          <AgentIssues @select="showIssue" />
        </template>
      </UTabs>
    </div>
  </main>
</template>

<style scoped>
:deep(.agent-row) {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  min-height: 58px;
  padding: 8px 0;
  border-bottom: 1px solid var(--ui-border);
  text-align: start;
}
:deep(button.agent-row:hover) { background: var(--ui-bg-muted); }
</style>
