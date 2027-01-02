<script setup lang="ts">
import type { Catalog } from '#shared/model'
import { useTableCreate } from '~/composables/useTableCreate'
import { workspaceViewport } from '~/composables/useWorkspaceViewport'

const props = defineProps<{ catalog: Catalog, sectionId: string, refresh: () => Promise<void> }>()
const emit = defineEmits<{ closed: [tableId?: string] }>()
const { wide, size } = inject(workspaceViewport)!
const {
  name, columns, draft, targets, plan, newTableId, addColumn, canRemove, removeColumn,
  open, busy, error, created, close, submit,
} = useTableCreate(() => props.catalog, props.sectionId, props.refresh)
const formId = useId()
const columnList = useTemplateRef<HTMLElement>('columnList')
const locked = computed(() => busy.value || !!created.value)
const content = computed(() => ({
  style: wide.value ? undefined : size.value ?? { top: '0px', height: '100dvh' },
  onCloseAutoFocus: (event: Event) => event.preventDefault(),
}))

function focusColumn(ref: string) {
  void nextTick(() => columnList.value?.querySelector<HTMLInputElement>(`[data-column="${ref}"] input`)?.focus())
}

function remove(index: number) {
  const neighbor = columns.value[index + 1] ?? columns.value[index - 1]
  removeColumn(index)
  if (neighbor) focusColumn(neighbor.ref)
}

function save() {
  void submit(plan.value, 'table')
}
</script>

<template>
  <UModal
    :open="open" title="Новая таблица" :fullscreen="!wide" :dismissible="!busy"
    :content="content" :close="{ disabled: busy }"
    :ui="{
      content: ['overflow-hidden shadow-none ring-0 divide-none', wide ? 'max-w-[470px] rounded-[14px]' : 'rounded-none'],
      header: 'min-h-0 shrink-0 gap-0 pt-3 pe-2.5 pb-1 ps-[18px] sm:pe-3 sm:ps-6',
      wrapper: 'min-w-0 flex-1', title: 'text-[19px]', close: 'static size-11 shrink-0 justify-center',
      body: 'min-h-0 flex-1 overscroll-contain px-[18px] py-2 sm:px-6',
      footer: 'shrink-0 justify-end gap-2 px-[18px] pt-2.5 pb-[max(18px,env(safe-area-inset-bottom))]',
    }"
    @update:open="!$event && close()" @after:leave="emit('closed', created)"
  >
    <template #body>
      <form :id="formId" class="space-y-3" @submit.prevent="save">
        <UInput
          v-model="name" aria-label="Название таблицы" placeholder="Название таблицы" class="w-full"
          :ui="{ base: 'min-h-11 text-base' }" maxlength="200" required autofocus :readonly="locked"
        />
        <h3 class="text-sm font-medium">Столбцы</h3>
        <div ref="columnList" class="space-y-2">
          <div v-for="(column, index) in columns" :key="column.ref" :data-column="column.ref" class="space-y-2">
            <div class="grid grid-cols-[minmax(0,1fr)_auto_auto] items-start gap-1">
              <UInput
                v-model="column.name" aria-label="Название столбца" placeholder="Название столбца" class="min-w-0"
                :ui="{ base: 'min-h-11 text-base' }" maxlength="200" required :readonly="locked"
              />
              <TableColumnType
                v-model="column.kind" :primary="index === 0" :disabled="locked" inline
                @update:model-value="column.expression = undefined"
              />
              <UButton
                type="button" aria-label="Убрать столбец" icon="i-lucide-x" color="neutral" variant="ghost"
                class="size-11 justify-center" :class="{ invisible: columns.length === 1 }"
                :title="canRemove(index) ? 'Убрать столбец' : 'Для названия записи нужен обычный столбец'"
                :disabled="locked || !canRemove(index)" @click="remove(index)"
              />
            </div>
            <LazyTableColumnFormula
              v-if="column.kind === 'formula'" v-model="column.expression" :catalog="catalog" :section-id="sectionId"
              :collection-id="newTableId" :draft="draft" :disabled="locked"
            />
            <label v-else-if="column.kind === 'link'" class="grid gap-1 text-sm text-muted">
              <span>Связанная таблица</span>
              <select
                v-model="column.targetCollectionId" required :disabled="locked || !targets.length"
                class="min-h-11 min-w-0 rounded-md bg-elevated px-3 text-base text-highlighted outline-primary"
              >
                <option :value="undefined" disabled>{{ targets.length ? 'Выберите таблицу' : 'В разделе пока нет таблиц' }}</option>
                <option v-for="table in targets" :key="table.id" :value="table.id">{{ table.name }}</option>
              </select>
            </label>
          </div>
        </div>
        <UButton
          type="button" label="Столбец" icon="i-lucide-plus" variant="link" class="min-h-11 px-0" :disabled="locked"
          @click="focusColumn(addColumn())"
        />
        <p v-if="error" role="alert" class="text-sm text-error wrap-anywhere">{{ error }}</p>
      </form>
    </template>
    <template #footer>
      <UButton
        type="button" :label="created ? 'Закрыть' : 'Отмена'" variant="ghost" color="neutral" class="min-h-11"
        :disabled="busy" @click="close"
      />
      <UButton
        type="submit" :form="formId" :label="created ? 'Повторить' : 'Создать'" class="min-h-11"
        :loading="busy" :disabled="!created && !plan"
      />
    </template>
  </UModal>
</template>
