<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { Catalog } from '#shared/model'
import { widgetPalette } from '#shared/widget-palette'
import { canCompareNumber, widgetBackgrounds, type WidgetNumber, type WidgetView } from '#shared/widgets'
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
  original, target, title, background, number, fields, methods, selectField, command,
  currentView, selectView, menuRetry, preview, loading, saving, error, previewError, submit, refresh,
} = useWidgetSettings(props)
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
const labels = { last: 'последнее', max: 'наибольшее', min: 'наименьшее', avg: 'среднее', sum: 'сумма', count: 'количество' }
const views = { number: 'Число', line: 'Линия', bar: 'Столбики' }
const periods = computed(() => {
  const values: { value: WidgetNumber['period'], text: string, label?: string }[] = [
    { value: 'month', text: 'Месяц', label: 'Этот месяц' }, { value: '30', text: '30 дн.', label: '30 дней' },
    { value: '90', text: '90 дн.', label: '90 дней' }, { value: 'all', text: 'Всё', label: 'Всё время' },
  ]
  if (number.value?.customPeriod) values.push({ value: 'custom', text: number.value.customPeriod })
  return values
})

async function saveCard(action: ManualWidgetCommand | undefined = command.value) {
  confirming.value = false
  if (action?.op === 'configure' && !title.value.trim()) {
    await nextTick()
    titleField.value?.focus()
    return
  }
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
  else if (command.value) {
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
  if (!open.value || !command.value) return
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
          class="size-11 shrink-0 justify-center" :disabled="saving || confirming || !!command || !!menuRetry"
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
        <template v-if="number">
          <div class="setting">
            <span>Число</span>
            <div class="flex min-w-0 gap-2">
              <select
                :value="number.fieldId ?? ''" aria-label="Число" class="min-w-0 flex-1 truncate"
                @change="selectField(($event.target as HTMLSelectElement).value)"
              >
                <option v-for="field in fields" :key="field.id" :value="field.id">{{ field.name }}</option>
                <option value="">Количество записей</option>
              </select>
              <select v-if="number.fieldId" v-model="number.method" aria-label="Способ расчёта" class="min-w-0 flex-1 truncate">
                <option v-for="method in methods" :key="method" :value="method">{{ labels[method] }}</option>
              </select>
            </div>
          </div>
          <template v-if="number.dated">
            <div class="setting">
              <span>Период</span>
              <div role="group" aria-label="Период" class="segments">
                <button
                  v-for="period in periods" :key="period.value" type="button" :aria-label="period.label"
                  :aria-pressed="number.period === period.value" @click="number.period = period.value"
                >{{ period.text }}</button>
              </div>
            </div>
            <div class="setting">
              <span>Вид</span>
              <div role="group" aria-label="Вид" class="segments">
                <button
                  v-for="(label, view) in views" :key="view" type="button"
                  :aria-pressed="currentView === view" @click="selectView(view)"
                >{{ label }}</button>
              </div>
            </div>
            <label class="setting">
              <span>Сравнение</span>
              <USwitch
                aria-label="Сравнение с прошлым" :model-value="canCompareNumber(number) && number.comparison"
                :disabled="!canCompareNumber(number)" size="lg"
                :ui="{
                  container: 'h-11',
                  base: 'relative isolate size-11 border-4 bg-transparent! outline-primary before:absolute before:-inset-x-0.5 before:inset-y-1.5 before:-z-10 before:rounded-full before:bg-accented data-[state=checked]:before:bg-primary',
                }"
                @update:model-value="number.comparison = $event"
              />
            </label>
          </template>
        </template>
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
        <UButton ref="decision" label="Сохранить" class="min-h-11 px-4.5 text-[15px]" @click="saveCard()" />
      </div>
      <UButton
        v-else :label="menuRetry ? 'Повторить' : 'Сохранить'" :block="!wide" :loading="saving" :disabled="!title.trim()"
        class="min-h-11 px-4.5 text-[15px]" @click="saveCard(menuRetry)"
      />
    </template>
  </UModal>
</template>

<style scoped>
.widget-settings { font-size: 15px; }
.setting {
  display: grid;
  grid-template-columns: 102px minmax(0, 1fr);
  align-items: center;
  min-block-size: 46px;
  column-gap: 8px;
}
.setting > span { color: var(--ui-text-muted); }
.setting :is(input, select, button:not([role="switch"])) { min-block-size: 44px; border-radius: 8px; }
.setting :is(input, select, button):focus-visible { outline: 2px solid var(--ui-primary); }
.setting select { background-color: var(--ui-bg); }
.segments { display: flex; flex-wrap: wrap; gap: 2px; }
.segments button { padding: 0 9px; }
.segments button[aria-pressed="true"] { background: var(--ui-bg-elevated); font-weight: 500; }
.swatches { display: grid; grid-template-columns: repeat(4, 44px); }
.swatches span {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 1px solid var(--ui-border);
}
.swatches [aria-pressed="true"] span { outline: 2px solid var(--ui-primary); outline-offset: 3px; }
@media (max-width: 820px) {
  .setting { grid-template-columns: 88px minmax(0, 1fr); }
  .segments { font-size: 14.5px; }
  .segments button { min-width: 44px; padding: 0 7px; }
}
</style>
