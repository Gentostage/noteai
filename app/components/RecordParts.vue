<script setup lang="ts">
import type { Command } from '#shared/commands'
import type { Catalog, RecordRow } from '#shared/model'
import { lineCommand, partChanged, partValues, type PartLine, type PartTable } from '~/utils/recordParts'

const props = defineProps<{
  collectionId: string
  catalog: Catalog
  row?: RecordRow
  timeZone: string
  currency: string
  locked: boolean
  disabled: boolean
}>()
const emit = defineEmits<{ submit: [], conflict: [] }>()
const {
  sections, lines, state, dirty, loading, error, adding, expected, more, load, add, remove, retry,
} = useRecordParts(props, () => emit('conflict'))
const activeKey = ref<string>()
const active = computed(() => lines.value.find(line => line.key === activeKey.value))
const allFields = ref(false)
const forms = useTemplateRef('forms')
const editor = useTemplateRef('editor')
const ready = computed(() => !props.row || !!state.value)
const busy = computed(() => props.disabled || adding.value)
const totals = computed(() => state.value?.total ?? 0)
const lineError = ref('')

async function open(key?: string) {
  activeKey.value = key
  allFields.value = false
  lineError.value = ''
  if (!key) return
  await nextTick()
  const panel = editor.value?.[0]
  if (!panel) return
  const input = panel.querySelector<HTMLInputElement | HTMLTextAreaElement>('input:not([type=hidden]), textarea')
  input?.focus({ preventScroll: true })
  input?.select()
  panel.scrollIntoView({ block: 'nearest' })
}

async function append(table: PartTable, groupId: string, label?: string) {
  const key = await add(table, groupId, label ?? '')
  if (key) await open(key)
}

function discard(line: PartLine) {
  remove(line)
  void open()
}

async function showError(line: PartLine, name: string | undefined, message: string) {
  activeKey.value = line.key
  allFields.value = true
  const field = line.table.fields.find(field => field.id === name)
  lineError.value = field ? '' : message
  await nextTick()
  editor.value?.[0]?.scrollIntoView({ block: 'nearest' })
  if (field) await forms.value?.[0]?.showFieldError(field.id, message)
}

function changes(recordId: string) {
  const result: { command: Command, line: PartLine }[] = []
  lineError.value = ''
  for (const line of lines.value.filter(partChanged)) {
    const { error, command } = lineCommand(line, recordId, props.timeZone)
    if (error || (line.order !== null && line.order > 2147483647)) {
      void showError(line, error?.name, error?.message ?? 'Номер строки выходит за предел целого числа.')
      return
    }
    if (command) result.push({ command, line })
  }
  return result
}

defineExpose({ changes, ready, dirty, expected, adding, total: totals, showError, refresh: () => load() })
</script>

<template>
  <div v-if="sections.length" class="mb-2 border-b border-default pb-2">
    <UAlert
      v-if="error" color="error" variant="soft" :description="error" title="Не удалось загрузить строки"
      :actions="[{ label: 'Повторить', onClick: retry, variant: 'ghost', color: 'error', class: 'min-h-11' }]"
    />
    <div v-if="!ready && loading" role="status" aria-label="Загрузка строк" class="space-y-2 py-2">
      <USkeleton class="h-11" />
      <USkeleton class="h-11" />
    </div>
    <template v-if="ready">
      <section v-for="{ table, groups, used, options } in sections" :key="table.link.id" :aria-label="table.name">
        <h3 v-if="sections.length > 1 || !table.group" class="py-2 font-semibold wrap-anywhere">{{ table.name }}</h3>
        <div
          v-for="group in groups" :key="group.id" role="group" :aria-label="group.label ?? table.name"
          class="grid min-w-0 items-start gap-x-2.5 py-1.5" :class="table.group && 'md:grid-cols-[8rem_minmax(0,1fr)]'"
        >
          <span v-if="table.group" class="pt-1 font-medium wrap-anywhere text-highlighted md:pt-2.5">{{ group.label }}</span>
          <div class="-ms-2 flex min-w-0 flex-wrap items-center gap-0.5">
            <button
              v-for="line in group.members" :key="line.key"
              type="button" :disabled="busy" :aria-expanded="line.key === activeKey"
              class="min-h-11 min-w-11 max-w-full rounded-lg px-2 text-start break-words wrap-anywhere tabular-nums hover:bg-elevated focus-visible:outline-2 focus-visible:outline-primary aria-expanded:bg-elevated aria-expanded:text-highlighted"
              @click="open(line.key === activeKey ? undefined : line.key)"
            >
              <span class="line-clamp-2">
                <template v-for="({ text, unit }, index) in partValues(line, catalog, timeZone)" :key="index">
                  <span v-if="index" class="text-muted"> · </span>{{ text }}<span v-if="unit" class="text-muted">&nbsp;{{ unit }}</span>
                </template>
              </span>
            </button>
            <UButton
              icon="i-lucide-plus" variant="ghost" color="neutral" class="size-11 justify-center text-muted"
              :aria-label="`Добавить строку: ${group.label ?? table.name}`" title="Добавить строку" :disabled="busy"
              @click="append(table, group.id, group.label)"
            />
          </div>
          <div
            v-if="active && active.table.link.id === table.link.id && active.groupId === group.id"
            ref="editor" class="col-span-full min-w-0 scroll-my-2 pt-1.5 pb-2.5"
          >
            <div class="flex min-w-0 items-end gap-1">
              <RecordForm
                :key="active.key" ref="forms" compact :edit="active.edit" :row="active.row"
                :catalog="catalog" :fields="allFields ? table.fields : group.visible"
                :time-zone="timeZone" :currency="currency" :disabled="busy" @submit="emit('submit')"
              />
              <UButton
                v-if="group.hidden" icon="i-lucide-ellipsis" variant="ghost" color="neutral" class="size-11 shrink-0 justify-center text-muted"
                aria-label="Все поля" title="Все поля" :aria-expanded="allFields" :disabled="busy" @click="allFields = !allFields"
              />
              <UButton
                icon="i-lucide-x" variant="ghost" color="neutral" class="size-11 shrink-0 justify-center text-muted"
                aria-label="Убрать строку" title="Убрать строку" :disabled="busy" @click="discard(active)"
              />
            </div>
            <p v-if="lineError" role="alert" class="mt-1 text-sm text-error">{{ lineError }}</p>
            <RecordCalculations
              v-if="active.row && table.calculations.length"
              :catalog="catalog" :fields="table.calculations" :row="active.row" :time-zone="timeZone"
            />
          </div>
        </div>
        <RecordPicker
          v-if="table.group?.type === 'link'" model-value="" :field="table.group" :catalog="catalog"
          :aria-label="`Добавить группу: ${table.group.name}`" :exclude="used"
          :time-zone="timeZone" :disabled="busy" @selected="(id, label) => append(table, id, label)"
        />
        <USelect
          v-else-if="table.group && options.length" :items="options" model-value="" :disabled="busy" variant="none"
          :aria-label="`Добавить группу: ${table.group.name}`" :placeholder="' + ' + table.group.name"
          :ui="{ item: 'min-h-11', content: 'min-w-52 shadow-none' }"
          class="min-h-11 max-w-full ps-0 text-[15px] text-muted focus-visible:ring-2 focus-visible:ring-primary"
          @update:model-value="value => append(table, value, options.find(o => o.value === value)?.label)"
        />
      </section>
      <UButton
        v-if="more" label="Показать ещё" variant="ghost" color="neutral" class="min-h-11" :loading="loading"
        :disabled="busy" @click="load(true)"
      />
    </template>
  </div>
</template>
