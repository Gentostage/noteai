<script setup lang="ts">
import type { GoalView } from '#shared/goals'
import type { Catalog } from '#shared/model'
import { beforeLeavingRecord } from '~/composables/usePlannerPages'
import { workspaceViewport } from '~/composables/useWorkspaceViewport'
import { goalDirections, goalKinds, goalPeriods } from '~/utils/goalDraft'

const props = defineProps<{
  sectionId: string
  initial?: GoalView
  catalog: Catalog
  currency: string
  revision: number
  refresh: () => Promise<void>
  reload: () => Promise<void>
}>()
const emit = defineEmits<{ closed: [refreshDetail: boolean] }>()
const { wide, size } = inject(workspaceViewport)!
const guard = inject(beforeLeavingRecord)!
const {
  draft, formulaDocument, normalize, ready, dirty, scope, response, loading, dateProblem, goalCurrency, previewError, initializationError,
  saving, locked, pending, submitError, conflict, command, refreshPreview, reloadVersion, submit,
} = useGoalEditor(props)
const formId = useId()
const open = ref(true)
const saved = ref(false)
const confirming = ref(false)
const decision = useTemplateRef('decision')
let previousFocus: HTMLElement | null = null
const content = computed(() => ({
  style: wide.value ? undefined : size.value ?? { top: '0px', height: '100dvh' },
  onCloseAutoFocus: (event: Event) => event.preventDefault(),
}))
const kinds = computed(() => !props.initial ? goalKinds : props.initial.kind === 'current' ? goalKinds.slice(0, 2) : goalKinds.slice(2))
const period = computed(() => draft.kind === 'period')
const targetLabel = computed(() => period.value ? 'Число' : draft.kind === 'down' ? 'Снизить до' : 'Нужно')
const preview = computed(() => ready.value && !dateProblem.value && !response.value?.goalError ? response.value?.goal : undefined)
const blocked = computed(() => locked.value || !ready.value)
const currencies = computed(() => {
  const names = new Intl.DisplayNames(['ru'], { type: 'currency' })
  return [...new Set([props.currency, ...(goalCurrency.value ? [goalCurrency.value] : []), ...Intl.supportedValuesOf('currency')])]
    .sort().map(value => ({ value, label: value, description: names.of(value) }))
})

async function save() {
  if (!open.value || !await submit()) return
  saved.value = true
  open.value = false
}

function continueEditing() {
  confirming.value = false
  void nextTick(() => previousFocus?.focus({ preventScroll: true }))
}

function close(shown = false) {
  if (shown || saving.value) return
  if (confirming.value) return continueEditing()
  if (!dirty.value && !pending.value) {
    open.value = false
    return
  }
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  confirming.value = true
  void nextTick(() => decision.value?.$el.focus())
}

function canLeave() {
  if (!open.value) return true
  if (!confirming.value) close()
  return false
}

function discard() {
  if (pending.value) void props.refresh()
  open.value = false
}

function warn(event: BeforeUnloadEvent) {
  if (!open.value || (!dirty.value && !pending.value)) return
  event.preventDefault()
  event.returnValue = true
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
    :open="open" :title="initial ? 'Изменить цель' : 'Новая цель'" :fullscreen="!wide" :dismissible="!saving"
    :content="content" :close="{ disabled: saving }"
    :ui="{
      content: ['overflow-hidden shadow-none ring-0 divide-none', wide ? 'max-w-[470px] rounded-[14px]' : 'rounded-none'],
      header: 'min-h-0 shrink-0 gap-0 pt-3 pe-2.5 pb-1 ps-[18px] sm:pe-3 sm:ps-6',
      wrapper: 'min-w-0 flex-1', title: 'text-[19px]',
      close: 'static size-11 shrink-0 justify-center',
      body: 'min-h-0 flex-1 overscroll-contain px-[18px] py-2 sm:px-6',
      footer: 'shrink-0 flex-wrap justify-end gap-2 px-[18px] pt-2.5 pb-[max(18px,env(safe-area-inset-bottom))]',
    }"
    @update:open="close" @after:leave="emit('closed', saved || !!pending)"
  >
    <template #body>
      <UAlert
        v-if="conflict" color="error" variant="soft" class="mb-3"
        description="Цель или таблица изменилась. Загрузите актуальную версию, чтобы проверить правки."
        :actions="[{ label: 'Загрузить актуальную версию', disabled: locked, onClick: reloadVersion }]"
      />
      <UAlert
        v-else-if="previewError || initializationError" color="error" variant="soft" class="mb-3"
        :description="previewError || initializationError"
        :actions="[{ label: 'Обновить просмотр', onClick: refreshPreview }]"
      />
      <UAlert v-if="submitError" color="error" variant="soft" class="mb-3" :description="submitError" />
      <form :id="formId" class="min-w-0 space-y-3" :inert="confirming" @submit.prevent="save">
        <div
          class="grid min-w-0 gap-1 rounded-[10px] bg-elevated p-1" :class="kinds.length > 2 ? 'grid-cols-3' : 'grid-flow-col'"
          role="group" aria-label="Вид цели"
        >
          <button
            v-for="kind in kinds" :key="kind.value" type="button" :aria-pressed="draft.kind === kind.value"
            class="min-h-11 rounded-lg px-1 text-sm text-muted outline-primary aria-pressed:bg-default aria-pressed:font-medium aria-pressed:text-highlighted"
            :disabled="blocked || kinds.length === 1" @click="draft.kind = kind.value"
          >{{ kind.label }}</button>
        </div>
        <UInput
          v-model="draft.name" aria-label="Название" placeholder="Название" class="w-full"
          :ui="{ base: 'min-h-11 text-base' }" maxlength="200" required :disabled="blocked"
        />
        <FormulaField
          v-model="formulaDocument" :scope="scope" :label="period ? 'Что считать' : 'Сколько сейчас'"
          :result="response?.result" :problem="response?.problem" :loading="loading" :disabled="blocked" @blur="normalize"
        />
        <template v-if="period">
          <label class="goal-field">
            <span>Период</span>
            <select v-model="draft.period" :disabled="blocked">
              <option v-for="item in goalPeriods" :key="item.value" :value="item.value">{{ item.label }}</option>
            </select>
          </label>
          <div v-if="draft.period === 'custom'" class="grid grid-cols-2 gap-2">
            <label class="min-w-0 space-y-0.5 text-sm text-muted">
              <span>Начало периода</span>
              <input v-model="draft.from" type="date" class="goal-date" :disabled="blocked">
            </label>
            <label class="min-w-0 space-y-0.5 text-sm text-muted">
              <span>Конец периода</span>
              <input v-model="draft.to" type="date" class="goal-date" :disabled="blocked">
            </label>
          </div>
          <label class="goal-field">
            <span>Условие</span>
            <select v-model="draft.direction" :disabled="blocked">
              <option v-for="item in goalDirections" :key="item.value" :value="item.value">{{ item.label }}</option>
            </select>
          </label>
        </template>
        <label class="goal-field">
          <span>{{ targetLabel }}</span>
          <input
            v-model="draft.target" type="text" inputmode="decimal" placeholder="0" maxlength="256" autocomplete="off"
            :aria-label="targetLabel" :disabled="blocked"
          >
          <span v-if="goalCurrency && (!period || initial)">{{ goalCurrency }}</span>
        </label>
        <div v-if="period && !initial && goalCurrency" class="goal-field goal-currency">
          <span aria-hidden="true">Валюта</span>
          <USelectMenu
            :model-value="draft.currency || goalCurrency" :items="currencies" value-key="value" aria-label="Валюта"
            :disabled="blocked" class="min-h-11 min-w-0"
            :search-input="{ placeholder: 'Код валюты', ui: { base: 'min-h-11' } }"
            :ui="{ content: 'min-w-52 shadow-none', item: 'min-h-11' }"
            @update:model-value="draft.currency = $event"
          />
        </div>
        <label v-if="!period" class="goal-field">
          <span>К дате</span>
          <input v-model="draft.due" type="date" :disabled="blocked">
        </label>
        <p v-if="dateProblem || response?.goalError" role="alert" class="text-sm wrap-anywhere text-error">
          {{ dateProblem || response?.goalError }}
        </p>
        <p v-if="response?.goalWarning" role="status" class="text-sm wrap-anywhere text-amber-800 dark:text-amber-300">{{ response.goalWarning }}</p>
        <div v-if="preview" data-testid="goal-preview" aria-live="polite">
          <GoalRows :goals="[preview]" progress-only />
        </div>
      </form>
    </template>
    <template #footer>
      <span v-if="confirming" role="alert" class="basis-full text-sm">
        {{ pending ? 'Ответ о сохранении не получен' : 'Изменения не сохранены' }}
      </span>
      <UButton
        v-if="confirming" ref="decision" label="Продолжить правку" variant="ghost" color="neutral" class="min-h-11 px-3"
        @click="continueEditing"
      />
      <UButton
        v-if="confirming" :label="pending ? 'Закрыть' : 'Не сохранять'" color="error" variant="ghost" class="min-h-11 px-3"
        @click="discard"
      />
      <UButton v-else label="Отмена" variant="ghost" color="neutral" class="min-h-11 px-3" :disabled="saving" @click="close()" />
      <UButton
        :type="confirming || pending ? 'button' : 'submit'" :form="formId"
        :label="pending && !saving ? 'Повторить' : initial ? 'Сохранить' : 'Добавить'" class="min-h-11 px-4"
        :loading="saving" :disabled="!pending && (!draft.name.trim() || !command)"
        @click="(confirming || pending) && save()"
      />
    </template>
  </UModal>
</template>

<style scoped>
.goal-field { display: flex; min-height: 44px; align-items: center; gap: .75rem; border-top: 1px solid var(--ui-border); }
.goal-field > span { flex: 0 0 auto; color: var(--ui-text-muted); font-size: .875rem; }
.goal-field > :is(input, select) { margin-inline-start: auto; min-width: 0; min-height: 44px; width: min(60%, 14rem); text-align: end; }
.goal-field > input[type="text"] { padding-inline: .75rem; }
.goal-field > :is(input, select), .goal-date { color: var(--ui-text-highlighted); font-size: 1rem; outline-color: var(--ui-primary); }
.goal-date { width: 100%; min-width: 0; min-height: 44px; border-radius: .5rem; border: 1px solid var(--ui-border); padding-inline: .5rem; }
.goal-currency { justify-content: space-between; }
</style>
