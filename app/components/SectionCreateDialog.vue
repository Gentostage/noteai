<script setup lang="ts">
import type { Catalog } from '#shared/model'
import { useSchemaCreate } from '~/composables/useTableCreate'

const props = defineProps<{ catalog: Catalog, refresh: () => Promise<void> }>()
const emit = defineEmits<{ closed: [sectionId?: string] }>()
const name = ref('')
const { open, busy, error, created, close, submit } = useSchemaCreate(
  props.refresh, () => props.catalog.schemaVersion, id => props.catalog.sections.some(section => section.id === id),
)

function save() {
  const title = name.value.trim()
  void submit(title ? [{ op: 'createSection', name: title, ref: 'section' }] : undefined, 'section')
}
</script>

<template>
  <UModal
    :open="open" title="Новый раздел" :dismissible="!busy" :close="{ disabled: busy }"
    :content="{ onCloseAutoFocus: (event: Event) => event.preventDefault() }"
    :ui="{ content: 'max-w-sm', header: 'min-h-0', title: 'text-[19px]' }"
    @update:open="!$event && close()" @after:leave="emit('closed', created)"
  >
    <template #body>
      <form class="space-y-4" @submit.prevent="save">
        <UInput
          v-model="name" aria-label="Название раздела" placeholder="Название раздела" class="w-full"
          :ui="{ base: 'min-h-11 text-base' }" required maxlength="200" autofocus :readonly="busy || !!created"
        />
        <p v-if="error" role="alert" class="text-sm text-error wrap-anywhere">{{ error }}</p>
        <div class="flex flex-wrap justify-end gap-2">
          <UButton
            type="button" :label="created ? 'Закрыть' : 'Отмена'" variant="ghost" color="neutral" class="min-h-11"
            :disabled="busy" @click="close"
          />
          <UButton
            type="submit" :label="created ? 'Повторить' : 'Создать'" class="min-h-11" :loading="busy"
            :disabled="!name.trim()"
          />
        </div>
      </form>
    </template>
  </UModal>
</template>
