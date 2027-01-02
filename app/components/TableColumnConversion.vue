<script setup lang="ts">
import type { FieldType } from '#shared/fields'
import type { FieldMeta } from '#shared/model'
import type { useTableColumns } from '~/composables/useTableColumns'
import { beforeLeavingRecord } from '~/composables/usePlannerPages'
import { workspaceViewport } from '~/composables/useWorkspaceViewport'
import { columnKindLabel } from '~/utils/columnKinds'

const props = defineProps<{
  columns: ReturnType<typeof useTableColumns>
  field: FieldMeta
  type: FieldType
}>()
const emit = defineEmits<{ closed: [saved: boolean] }>()
const { wide, size } = inject(workspaceViewport)!
const guard = inject(beforeLeavingRecord)!
const {
  busy, locked, loading, ready, preview, error, changed, pending, targets, currency, targetCollectionId, load, submit,
} = useColumnConversion(props)
const heading = useTemplateRef<HTMLElement>('heading')
const open = ref(true)
const saved = ref(false)
const title = computed(() => `${columnKindLabel(props.field.type)} → ${columnKindLabel(props.type)}`)
const fieldName = computed(() => props.columns.catalog.value.fields.find(field => field.id === props.field.id)?.name ?? props.field.name)
const listStep = 12
const failedLimit = ref(listStep)
const createdLimit = ref(listStep)
const currencies = computed(() => {
  const names = new Intl.DisplayNames(['ru'], { type: 'currency' })
  return [...new Set([currency.value, ...Intl.supportedValuesOf('currency')])].sort()
    .map(value => ({ value, label: value, description: names.of(value) }))
})
const content = computed(() => ({
  style: wide.value ? undefined : size.value ?? { top: '0px', height: '100dvh' },
  onOpenAutoFocus(event: Event) {
    event.preventDefault()
    heading.value?.focus({ preventScroll: true })
  },
  onCloseAutoFocus: (event: Event) => event.preventDefault(),
}))
const plural = new Intl.PluralRules('ru-RU')

function counted(count: number, one: string, few: string, many: string) {
  const form = plural.select(count)
  return `${count.toLocaleString('ru-RU')} ${form === 'one' ? one : form === 'few' ? few : many}`
}

function back() {
  if (!busy.value) open.value = false
}

function canLeave() {
  if (!open.value) return true
  back()
  return false
}

async function save() {
  if (!open.value || !await submit()) return
  saved.value = true
  open.value = false
}

watch(preview, () => {
  failedLimit.value = listStep
  createdLimit.value = listStep
})
onMounted(() => { guard.value = canLeave })
onBeforeUnmount(() => {
  if (guard.value === canLeave) guard.value = undefined
})
</script>

<template>
  <UModal
    :open="open" :title="title" :fullscreen="!wide" :dismissible="!busy" :content="content"
    :ui="{
      content: [
        'overflow-hidden shadow-none ring-0 divide-none',
        wide ? 'top-9 max-w-[470px] sm:max-h-[calc(100dvh-4.5rem)] translate-y-0 rounded-2xl' : 'rounded-none',
      ],
    }"
    @update:open="!$event && back()" @after:leave="emit('closed', saved)"
  >
    <template #content>
      <header class="flex min-h-14 shrink-0 items-center gap-1 px-4 pt-1.5 sm:px-5">
        <UButton
          icon="i-lucide-arrow-left" aria-label="К столбцу" variant="ghost" color="neutral"
          class="-ms-2 size-11 shrink-0 justify-center" :disabled="busy" @click="back"
        />
        <h2 ref="heading" tabindex="-1" class="min-w-0 flex-1 text-lg font-semibold wrap-anywhere outline-none">{{ title }}</h2>
        <UButton
          icon="i-lucide-x" aria-label="Закрыть просмотр" variant="ghost" color="neutral"
          class="-me-2 size-11 shrink-0 justify-center" :disabled="busy" @click="back"
        />
      </header>
      <div class="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-2 sm:px-5" data-testid="column-conversion">
        <div v-if="type === 'money'" class="flex min-h-11 items-center gap-3">
          <span class="text-sm text-muted" aria-hidden="true">Валюта</span>
          <USelectMenu
            v-model="currency" :items="currencies" value-key="value" aria-label="Валюта" :disabled="locked"
            class="ms-auto min-h-11 min-w-0"
            :search-input="{ placeholder: 'Код валюты', ui: { base: 'min-h-11' } }"
            :ui="{ content: 'min-w-52 shadow-none', item: 'min-h-11' }"
          />
        </div>
        <label v-else-if="type === 'link'" class="grid gap-1 text-sm text-muted">
          Таблица
          <select
            v-model="targetCollectionId" :disabled="locked"
            class="h-11 w-full rounded-lg border border-default bg-default px-2 text-base text-default outline-primary"
          >
            <option :value="null">Новая таблица «{{ fieldName }}»</option>
            <option v-for="table in targets" :key="table.id" :value="table.id">{{ table.name }}</option>
          </select>
        </label>
        <p v-if="changed" role="status" class="text-sm text-amber-800 dark:text-amber-300">Данные изменились. Проверьте обновлённый просмотр.</p>
        <p v-if="loading" role="status" class="text-sm text-muted">Готовим просмотр…</p>
        <div v-if="error" role="alert" class="text-sm wrap-anywhere text-red-700 dark:text-red-400">
          <p>{{ error }}</p>
          <UButton v-if="!pending" label="Повторить просмотр" variant="link" class="min-h-11 px-0" @click="load" />
        </div>
        <template v-if="preview">
          <p v-if="preview.reason" role="alert" class="text-sm wrap-anywhere text-red-700 dark:text-red-400">{{ preview.reason }}</p>
          <div class="space-y-1">
            <p v-if="type === 'link'">
              {{ counted(preview.converted, 'запись получит ссылку', 'записи получат ссылку', 'записей получат ссылку') }}.
            </p>
            <p v-else>{{ counted(preview.converted, 'значение переведётся', 'значения переведутся', 'значений переведутся') }}.</p>
            <p v-if="preview.failed.length">
              <template v-if="preview.reason">
                {{ counted(preview.failed.length, 'значение не переводится', 'значения не переводятся', 'значений не переводятся') }}.
              </template>
              <template v-else>{{ counted(preview.failed.length, 'значение станет пустым', 'значения станут пустыми', 'значений станут пустыми') }}.</template>
            </p>
            <p v-if="preview.removed" class="text-sm text-muted">Заполненных значений в удалённых записях: {{ preview.removed }}.</p>
          </div>
          <ul v-if="preview.warnings.length" class="list-disc space-y-1 ps-4 text-sm wrap-anywhere text-amber-800 dark:text-amber-300">
            <li v-for="(warning, index) in preview.warnings" :key="index">{{ warning }}</li>
          </ul>
          <section v-if="preview.failed.length" aria-label="Непереведённые значения">
            <ul class="divide-y divide-default rounded-lg bg-elevated">
              <li v-for="row in preview.failed.slice(0, failedLimit)" :key="row.id" class="min-w-0 space-y-0.5 px-3 py-2 wrap-anywhere">
                <p class="whitespace-pre-wrap">{{ row.value }}</p>
                <p class="text-sm text-muted">{{ row.title }}<template v-if="row.deleted"> · Удалена</template></p>
              </li>
            </ul>
            <UButton
              v-if="preview.failed.length > failedLimit" label="Показать ещё" aria-label="Показать ещё непереведённые значения"
              variant="link" class="min-h-11 px-0" @click="failedLimit += listStep"
            />
          </section>
          <section v-if="preview.created.length" class="space-y-1" :aria-label="type === 'link' ? 'Новые записи' : 'Новые варианты'">
            <h3 class="font-medium">{{ type === 'link' ? 'Новые записи' : 'Новые варианты' }}</h3>
            <ul class="divide-y divide-default rounded-lg bg-elevated">
              <li v-for="(name, index) in preview.created.slice(0, createdLimit)" :key="index" class="px-3 py-2 wrap-anywhere">{{ name }}</li>
            </ul>
            <UButton
              v-if="preview.created.length > createdLimit" label="Показать ещё"
              :aria-label="type === 'link' ? 'Показать ещё новые записи' : 'Показать ещё новые варианты'"
              variant="link" class="min-h-11 px-0" @click="createdLimit += listStep"
            />
          </section>
        </template>
      </div>
      <footer class="flex shrink-0 flex-wrap justify-end gap-2 px-4 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-5">
        <UButton label="Назад" color="neutral" variant="ghost" class="min-h-11" :disabled="busy" @click="back" />
        <UButton
          :label="pending && !busy ? 'Повторить смену вида' : 'Сменить вид'" class="min-h-11"
          :loading="busy" :disabled="!ready" @click="save"
        />
      </footer>
    </template>
  </UModal>
</template>
