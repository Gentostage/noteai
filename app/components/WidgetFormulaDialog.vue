<script setup lang="ts">
import type { Catalog } from '#shared/model'
import type { WidgetCommand, WidgetView } from '#shared/widgets'
import { beforeLeavingRecord } from '~/composables/usePlannerPages'
import { useWidgetSave } from '~/composables/useWidgetSettings'
import { workspaceViewport } from '~/composables/useWorkspaceViewport'

const props = defineProps<{
  sectionId: string
  catalog: Catalog
  timeZone: string
  currency: string
  save: (command: WidgetCommand, clientId: string) => Promise<void>
}>()
const emit = defineEmits<{ closed: [] }>()
const { wide, size } = inject(workspaceViewport)!
const guard = inject(beforeLeavingRecord)!
const open = ref(true)
const content = computed(() => ({
  style: wide.value ? undefined : size.value ?? { top: '0px', height: '100dvh' },
  onCloseAutoFocus: (event: Event) => event.preventDefault(),
}))
const title = ref('')
const { saving, paused, error, submit } = useWidgetSave(props.save)
const {
  document: formulaDocument, scope, limit, result, problem, normalize, card, command,
  loading, error: previewError, refresh,
} = useWidgetFormula({
  sectionId: () => props.sectionId, catalog: () => props.catalog,
  currency: () => props.currency, timeZone: () => props.timeZone, title, paused,
})
const preview = computed<WidgetView>(() => ({
  ...card.value ?? {
    id: 'preview', sectionId: props.sectionId, version: 0, position: 0, pinned: false,
    style: { background: 'surface', accent: 'blue', pattern: 'none', size: 'medium' },
    root: { kind: 'stack', id: 'stack', children: [{ kind: 'title', id: 'title' }, { kind: 'value', id: 'value', slot: 'value' }] },
    bindings: {}, sources: {}, data: {}, errors: {},
  },
  title: title.value.trim() || 'Без названия',
}))

async function saveCard() {
  const action = command.value
  if (title.value.trim() && action && await submit(action)) open.value = false
}

function close(show = false) {
  if (!show && !saving.value) open.value = false
}

function canLeave() {
  if (!open.value) return true
  close()
  return false
}

onMounted(() => { guard.value = canLeave })
onBeforeUnmount(() => {
  if (guard.value === canLeave) guard.value = undefined
})
</script>

<template>
  <UModal
    :open="open" title="Новая карточка" :fullscreen="!wide" :dismissible="!saving"
    :content="content"
    :close="{ disabled: saving }"
    :ui="{
      content: ['overflow-hidden shadow-none ring-0 divide-none', wide ? 'max-w-[470px] rounded-[14px]' : 'rounded-none'],
      header: 'min-h-0 shrink-0 gap-0 pt-3 pe-2.5 pb-1 ps-[18px] sm:pe-3 sm:ps-6',
      wrapper: 'min-w-0 flex-1', title: 'text-[19px]',
      close: 'static size-11 shrink-0 justify-center',
      body: 'min-h-0 flex-1 overscroll-contain px-[18px] pt-0 pb-2.5 sm:px-6 sm:pt-0 sm:pb-2.5',
      footer: 'shrink-0 justify-end gap-2 px-[18px] pt-2.5 pb-[max(18px,env(safe-area-inset-bottom))]',
    }"
    @update:open="close" @after:leave="emit('closed')"
  >
    <template #body>
      <UAlert v-if="error" color="error" variant="soft" class="mb-2" :description="error" />
      <div
        inert data-testid="widget-preview" :aria-busy="loading"
        class="my-2 mb-3 min-w-0" :class="{ 'opacity-55': loading || problem || previewError }"
      >
        <WidgetCard :widget="preview" :catalog="catalog" :time-zone="timeZone" read-only />
      </div>
      <UAlert
        v-if="previewError" color="error" variant="soft" class="mb-2" :description="previewError"
        :actions="[{ label: 'Повторить', onClick: refresh }]"
      />
      <form class="widget-settings" :inert="saving" @submit.prevent="saveCard">
        <label class="setting">
          <span>Название</span>
          <input v-model="title" type="text" maxlength="200" required class="min-w-0 text-base">
        </label>
        <WidgetFormulaFields
          v-model:document="formulaDocument" v-model:limit="limit"
          :scope="scope" :problem="problem" :result="result" :loading="loading" @blur="normalize"
        />
      </form>
    </template>
    <template #footer>
      <UButton label="Отмена" variant="ghost" color="neutral" class="min-h-11 px-4" :disabled="saving" @click="close()" />
      <UButton label="Добавить" class="min-h-11 px-4" :loading="saving" :disabled="!title.trim() || !command" @click="saveCard" />
    </template>
  </UModal>
</template>
