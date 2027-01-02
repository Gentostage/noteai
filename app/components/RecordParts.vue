<script setup lang="ts">
import type { Command } from '#shared/commands'
import type { Catalog, RecordRow } from '#shared/model'
import { lineCommand, partChanged, partValues, type PartLine, type PartTable } from '~/utils/recordParts'

const props = defineProps<{
  collectionId: string
  catalog: Catalog
  row?: RecordRow
  copy?: { row: RecordRow, now: Date }
  timeZone: string
  currency: string
  locked: boolean
  disabled: boolean
  saveLine: (step: { command: Command, line: PartLine }) => Promise<boolean>
}>()
const emit = defineEmits<{ conflict: [] }>()
const {
  sections, lines, state, dirty, loading, error, adding, expected, more, load, add, remove, retry,
} = useRecordParts(props, () => emit('conflict'))
const activeKey = ref<string>()
const active = computed(() => lines.value.find(line => line.key === activeKey.value))
const allFields = ref(false)
const forms = useTemplateRef('forms')
const editor = useTemplateRef('editor')
const ready = computed(() => !props.row && !props.copy || !!state.value)
const busy = computed(() => props.disabled || adding.value)
const totals = computed(() => state.value?.total ?? 0)
const lineError = ref('')
const deleting = ref(false)
const savedKey = ref<string>()
let savedTimer: ReturnType<typeof setTimeout>

async function saved(key?: string) {
  if (!active.value || !await load({ line: active.value, key })) return false
  clearTimeout(savedTimer)
  savedKey.value = key
  if (key) savedTimer = setTimeout(() => { savedKey.value = undefined }, 1800)
  return true
}

onScopeDispose(() => clearTimeout(savedTimer))

async function open(key?: string) {
  activeKey.value = key
  deleting.value = false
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

async function accept() {
  if (busy.value) return false
  const line = active.value
  if (!line || !partChanged(line)) return true
  const steps = changes(props.row?.id ?? '$parent', [line])
  if (!steps) return false
  if (!props.row || !steps.length) return true
  return props.saveLine(steps[0]!)
}

async function select(key?: string) {
  if (await accept()) await open(key)
}

async function append(table: PartTable, groupId: string, label?: string) {
  if (!await accept()) return
  const key = await add(table, groupId, label ?? '')
  if (key) await open(key)
}

async function discard(line: PartLine) {
  if (busy.value) return
  if (!line.row) remove(line)
  else if (!deleting.value) {
    deleting.value = true
    return
  }
  else {
    const command: Command = {
      op: 'deleteRecord', collectionId: line.table.link.collectionId, recordId: line.row.id, expectedVersion: line.row.version,
    }
    if (!await props.saveLine({ command, line })) return
  }
  await open()
}

async function showError(line: PartLine, name: string | undefined, message: string) {
  activeKey.value = line.key
  deleting.value = false
  allFields.value = true
  const field = line.table.fields.find(field => field.id === name)
  lineError.value = field ? '' : message
  await nextTick()
  editor.value?.[0]?.scrollIntoView({ block: 'nearest' })
  if (field) await forms.value?.[0]?.showFieldError(field.id, message)
}

function changes(recordId: string, candidates = lines.value) {
  if (props.copy && !ready.value) return
  const result: { command: Command, line: PartLine }[] = []
  lineError.value = ''
  for (const line of candidates.filter(partChanged)) {
    const { error, command } = lineCommand(line, recordId, props.timeZone)
    if (error || (line.order !== null && line.order > 2147483647)) {
      void showError(line, error?.name, error?.message ?? 'Номер строки выходит за предел целого числа.')
      return
    }
    if (command) result.push({ command, line })
  }
  return result
}

defineExpose({ changes, saved, ready, dirty, expected, adding, total: totals, showError, refresh: () => load() })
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
          <div class="flex min-w-0 flex-wrap items-center gap-x-[5px]">
            <span v-for="line in group.members" :key="line.key" class="relative min-w-0 max-w-full">
              <button
                type="button" :disabled="busy" :aria-expanded="line.key === activeKey"
                class="group flex min-h-11 min-w-11 max-w-full items-center rounded-[8px] py-1 text-start text-[14.5px] tabular-nums focus-visible:outline-2 focus-visible:outline-primary"
                @click="select(line.key === activeKey ? undefined : line.key)"
              >
                <span
                  class="flex min-h-9 min-w-0 flex-1 items-center justify-center rounded-[8px] px-2 md:px-1.5"
                  :class="line.key === activeKey
                    ? 'bg-primary/10 text-primary dark:bg-primary/15'
                    : 'bg-muted text-highlighted group-hover:bg-elevated dark:bg-elevated dark:group-hover:bg-accented'"
                >
                  <span class="line-clamp-2 leading-[18px] wrap-anywhere">
                    <template v-for="({ text, unit }, index) in partValues(line, catalog, timeZone)" :key="index">
                      <span v-if="index" class="text-muted group-aria-expanded:text-inherit"> · </span>{{ text }}<span
                        v-if="unit" class="text-muted group-aria-expanded:text-inherit"
                      >&nbsp;{{ unit }}</span>
                    </template>
                  </span>
                </span>
              </button>
              <span
                v-if="savedKey === line.key" role="status" aria-label="Сохранено"
                class="pointer-events-none absolute -end-[5px] -top-0.5 z-1 grid size-[17px] place-items-center rounded-full bg-primary text-inverted"
              >
                <UIcon name="i-lucide-check" class="size-3" />
              </span>
            </span>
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
            <div v-if="deleting" class="flex flex-wrap items-center gap-1.5">
              <span class="flex-1 text-muted">Удалить?</span>
              <UButton
                label="Отмена" variant="ghost" color="neutral" class="min-h-11 px-3 text-[15px]"
                :disabled="busy" @click="deleting = false"
              />
              <UButton
                label="Удалить" variant="ghost" color="error" class="min-h-11 px-3 text-[15px]"
                :disabled="busy" @click="discard(active)"
              />
            </div>
            <div v-show="!deleting" class="flex min-w-0 items-end gap-2">
              <RecordForm
                :key="active.key" ref="forms" compact :edit="active.edit" :row="active.row"
                :catalog="catalog" :fields="allFields ? table.fields : group.visible"
                :time-zone="timeZone" :currency="currency" :disabled="busy" @submit="select()"
              />
              <div class="sticky bottom-0 flex shrink-0 gap-0.5">
                <UButton
                  icon="i-lucide-check" class="size-11 justify-center rounded-[8px]" aria-label="Сохранить строку"
                  title="Сохранить строку" :disabled="busy" @click="select()"
                />
                <UButton
                  icon="i-lucide-trash-2" variant="ghost" color="neutral" class="size-11 justify-center text-muted"
                  aria-label="Удалить строку" title="Удалить строку" :disabled="busy" @click="discard(active)"
                />
              </div>
            </div>
            <UButton
              v-if="!deleting && group.hidden" label="Все поля" variant="ghost" color="neutral" class="-ms-2.5 min-h-11 text-muted"
              :aria-expanded="allFields" :disabled="busy" @click="allFields = !allFields"
            />
            <p v-if="!deleting && lineError" role="alert" class="mt-1 text-sm text-error">{{ lineError }}</p>
            <RecordCalculations
              v-if="!deleting && active.row && table.calculations.length"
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
        :disabled="busy" @click="load('append')"
      />
    </template>
  </div>
</template>
