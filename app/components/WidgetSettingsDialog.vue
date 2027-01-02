<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { Catalog } from '#shared/model'
import { widgetPalette } from '#shared/widget-palette'
import { widgetBackgrounds, type WidgetView } from '#shared/widgets'
import { beforeLeavingRecord } from '~/composables/usePlannerPages'
import { workspaceViewport } from '~/composables/useWorkspaceViewport'
import type { ManualWidgetCommand, WidgetSelection } from '~/utils/widget-render'

const props = defineProps<{
  selection: WidgetSelection
  home?: boolean
  items: WidgetView[]
  catalog: Catalog
  timeZone: string
  save: (command: ManualWidgetCommand, clientId: string) => Promise<void>
}>()
const emit = defineEmits<{ closed: [] }>()
const { wide, size } = inject(workspaceViewport)!
const guard = inject(beforeLeavingRecord)!
const {
  original, target, title, background, number, fields, selectField, command, updateNumber, restoreCustomPeriod, formula, dirty, ready,
  currentView, menuRetry, preview, loading, saving, error, previewError, submit, refresh,
} = useWidgetSettings(props)
const { document: formulaDocument, scope, limit, result, problem, normalize } = formula
const formulaBusy = computed(() => formula.loading.value || (!previewError.value && !formula.active.value && !formula.ready.value))
const open = ref(true)
const confirming = ref(false)
const decision = useTemplateRef('decision')
const titleField = useTemplateRef('titleField')
let previousFocus: HTMLElement | null = null

const colorMode = useColorMode()
const palette = computed(() => widgetPalette[colorMode.value === 'dark' ? 'dark' : 'light'])
const colors = {
  surface: 'Нейтральный', blue: 'Синий', ink: 'Чернильный', green: 'Зелёный',
  plum: 'Сливовый', ocean: 'Океан', forest: 'Лес', sunset: 'Закат',
}
async function saveCard(action: ManualWidgetCommand | undefined = command.value) {
  if ((!action || action.op === 'configure' || action.op === 'edit') && !title.value.trim()) {
    await nextTick()
    titleField.value?.focus()
    return
  }
  if (!ready.value) return
  confirming.value = false
  if (await submit(action)) open.value = false
}

const menu = computed<DropdownMenuItem[][]>(() => {
  const { chart } = props.selection
  const { pinned, id } = original.value
  const index = props.items.findIndex(item => item.id === id)
  const base = target.value
  return [
    ...(chart ? [[{ label: chart.label, onSelect: () => {
      chart.toggle()
      open.value = false
    } }]] : []),
    [
      ...(props.home ? [] : [{
        label: pinned ? 'Открепить с Главной' : 'Закрепить на Главной', icon: pinned ? 'i-lucide-pin-off' : 'i-lucide-pin',
        onSelect: () => saveCard({ ...base, op: 'pin', pinned: !pinned }),
      }]),
      {
        label: 'Переместить раньше', icon: 'i-lucide-arrow-up', disabled: index <= 0,
        onSelect: () => saveCard({ ...base, op: 'move', beforeId: props.items[index - 1]!.id }),
      },
      {
        label: 'Переместить позже', icon: 'i-lucide-arrow-down', disabled: index < 0 || index >= props.items.length - 1,
        onSelect: () => saveCard({ ...base, op: 'move', beforeId: props.items[index + 2]?.id ?? null }),
      },
    ],
    [{
      label: props.home ? 'Убрать с Главной' : 'Убрать', icon: props.home ? 'i-lucide-pin-off' : 'i-lucide-trash-2',
      color: 'error', disabled: props.home && (index < 0 || props.items.length < 2),
      onSelect: () => saveCard({ ...base, op: 'remove' }),
    }],
  ]
})

function close(show = false) {
  if (show || saving.value) return
  if (confirming.value) {
    confirming.value = false
    void nextTick(() => previousFocus?.focus({ preventScroll: true }))
  }
  else if (dirty.value) {
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    confirming.value = true
    void nextTick(() => decision.value?.$el.focus())
  }
  else open.value = false
}

function canLeave() {
  if (!open.value) return true
  if (!confirming.value) close()
  return false
}

function warn(event: BeforeUnloadEvent) {
  if (!open.value || !dirty.value) return
  event.preventDefault()
  event.returnValue = true
}

const content = computed(() => ({
  style: wide.value ? undefined : size.value ?? { top: '0px', height: '100dvh' },
  onCloseAutoFocus: (event: Event) => event.preventDefault(),
}))
function afterLeave() {
  props.selection.opener.focus({ preventScroll: true })
  emit('closed')
}
onMounted(() => {
  guard.value = canLeave
  window.addEventListener('beforeunload', warn)
})
onBeforeUnmount(() => {
  if (guard.value === canLeave) guard.value = undefined
  window.removeEventListener('beforeunload', warn)
})
</script>

<template>
  <UModal
    :open="open" title="Карточка" :fullscreen="!wide" :content="content"
    :dismissible="!saving" :close="{ disabled: saving }"
    :ui="{
      content: ['overflow-hidden shadow-none ring-0 divide-none', wide ? 'max-w-[470px] rounded-[14px]' : 'rounded-none'],
      header: 'min-h-0 shrink-0 gap-0 pt-3 pe-2.5 pb-1 ps-[18px] sm:pe-3 sm:ps-6',
      wrapper: 'min-w-0 flex-1', title: 'text-[19px]',
      body: 'min-h-0 flex-1 overscroll-contain px-[18px] pt-0 pb-2.5 sm:px-6 sm:pt-0 sm:pb-2.5',
      footer: 'shrink-0 justify-end px-[18px] pt-2.5 pb-[max(18px,env(safe-area-inset-bottom))]',
      close: 'static size-11 shrink-0 justify-center',
    }"
    @update:open="close" @after:leave="afterLeave"
  >
    <template #actions>
      <UDropdownMenu :items="menu" :content="{ align: 'end' }" :ui="{ item: 'min-h-11' }">
        <UButton
          aria-label="Действия с карточкой" icon="i-lucide-ellipsis" color="neutral" variant="ghost"
          class="size-11 shrink-0 justify-center" :disabled="saving || confirming || dirty || !!menuRetry"
        />
      </UDropdownMenu>
    </template>
    <template #body>
      <UAlert v-if="error" color="error" variant="soft" class="sticky top-0 z-10 mb-3" :description="error" />
      <div
        inert data-testid="widget-preview" :aria-busy="loading"
        class="my-2 mb-3 min-w-0" :class="{
          'w-[calc((100%_-_12px)/2)]': (home ? preview.homeSize : preview.style.size) === 'small',
          'opacity-55': loading || previewError,
        }"
      >
        <WidgetCard :widget="preview" :catalog="catalog" :time-zone="timeZone" read-only />
      </div>
      <UAlert
        v-if="previewError && !error" color="error" variant="soft" class="mb-2" :description="previewError"
        :actions="[{ label: 'Повторить', onClick: refresh }]"
      />
      <form class="widget-settings" :inert="confirming || saving || !!menuRetry" @submit.prevent="saveCard()">
        <label class="setting">
          <span>Название</span>
          <input ref="titleField" v-model="title" type="text" maxlength="200" required class="min-w-0 text-base">
        </label>
        <WidgetFormulaFields
          v-if="formula.supported.value" v-model:document="formulaDocument" v-model:limit="limit"
          :scope="scope" :problem="problem" :result="result"
          :loading="formulaBusy" :disabled="!formula.ready.value" @blur="normalize"
        />
        <fieldset v-if="number" class="min-w-0" :disabled="formula.active.value && !ready">
          <WidgetNumberFields
            :number="number" :fields="fields" :current-view="currentView"
            @field="selectField" @change="updateNumber" @custom-period="restoreCustomPeriod"
          />
        </fieldset>
        <div v-if="original.settings?.color" class="setting">
          <span>Цвет</span>
          <div class="swatches" role="group" aria-label="Цвет">
            <button
              v-for="key in widgetBackgrounds" :key="key" type="button" :aria-label="colors[key]" :title="colors[key]"
              :aria-pressed="background === key" class="grid place-items-center" @click="background = key"
            >
              <span :style="{ background: `linear-gradient(130deg, ${palette[key].from}, ${palette[key].to})` }" />
            </button>
          </div>
        </div>
      </form>
    </template>
    <template #footer>
      <div v-if="confirming" class="flex w-full flex-wrap items-center justify-end gap-1.5 text-[15px]">
        <span role="alert" class="basis-full">Изменения не сохранены</span>
        <UButton label="Не сохранять" color="error" variant="ghost" class="min-h-11 px-3 text-[15px]" @click="open = false" />
        <UButton ref="decision" label="Сохранить" :disabled="!ready || !title.trim()" class="min-h-11 px-4.5 text-[15px]" @click="saveCard()" />
      </div>
      <UButton
        v-else :label="menuRetry ? 'Повторить' : 'Сохранить'" :block="!wide" :loading="saving" :disabled="!title.trim() || !ready"
        class="min-h-11 px-4.5 text-[15px]" @click="saveCard(menuRetry)"
      />
    </template>
  </UModal>
</template>

<style scoped>
.swatches { display: grid; grid-template-columns: repeat(4, 44px); }
.swatches span {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 1px solid var(--ui-border);
}
.swatches [aria-pressed="true"] span { outline: 2px solid var(--ui-primary); outline-offset: 3px; }
</style>
