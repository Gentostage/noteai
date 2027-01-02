<script setup lang="ts">
import type { Catalog, FieldMeta } from '#shared/model'
import type { FieldValue } from '#shared/fields'
import { isNumericField } from '~/composables/useRecordPreview'
import { parseValue } from '~/utils/recordForm'

const props = defineProps<{
  field: FieldMeta
  catalog: Catalog
  timeZone: string
  currency: string
  busy: boolean
}>()
const emit = defineEmits<{ apply: [value: { value: FieldValue } | { newOption: string }] }>()
const draft = reactive({ value: '', currency: props.currency })
const input = useTemplateRef('input')
const picker = useTemplateRef('picker')
const error = ref('')
const type = props.field.type
const inputType = type === 'date' ? 'date' : type === 'datetime' ? 'datetime-local' : 'text'
const currencies = computed(() => {
  const names = new Intl.DisplayNames(['ru'], { type: 'currency' })
  return [...new Set([props.currency, ...Intl.supportedValuesOf('currency')])]
    .sort().map(value => ({ value, label: value, description: names.of(value) }))
})

function submit() {
  error.value = ''
  try {
    const value = parseValue(props.field, draft, props.timeZone)
    if (value === null && props.field.required) throw new Error('Заполните обязательное поле.')
    emit('apply', { value })
  }
  catch (failure) {
    error.value = recordErrorText(failure)
    input.value?.focus({ preventScroll: true })
  }
}

onMounted(() => {
  if (picker.value) picker.value.focusSearch()
  else input.value?.focus({ preventScroll: true })
})
</script>

<template>
  <RecordValuePicker
    v-if="type === 'choice' || type === 'link'" ref="picker"
    :catalog="catalog" :field="field" :time-zone="timeZone" :selected="[]" :disabled="busy"
    :allow-create="type === 'choice'" :allow-empty="!field.required"
    @select="id => emit('apply', { value: id || null })" @create="name => emit('apply', { newOption: name })"
  />
  <template v-else-if="type === 'boolean'">
    <UButton
      v-for="value in field.required ? [true, false] : [true, false, null]" :key="String(value)"
      :label="value === null ? 'Пусто' : value ? 'Да' : 'Нет'" type="button" color="neutral" variant="ghost"
      block class="min-h-11 justify-start" :disabled="busy" @click="emit('apply', { value })"
    />
  </template>
  <form v-else class="space-y-2 p-1" @submit.prevent="submit">
    <label class="flex min-h-11 items-center gap-1.5 rounded-lg bg-elevated px-3 focus-within:ring-2 focus-within:ring-primary">
      <input
        ref="input" v-model="draft.value" :type="inputType" :inputmode="isNumericField(field) ? 'decimal' : undefined"
        :aria-label="field.name" :aria-required="field.required" :aria-invalid="!!error" :step="type === 'datetime' ? 1 : undefined"
        class="w-0 min-w-0! flex-1 text-base outline-none" :readonly="busy" autocomplete="off" @input="error = ''"
      >
      <span v-if="field.unit" class="max-w-1/3 truncate text-sm text-muted">{{ field.unit }}</span>
    </label>
    <USelectMenu
      v-if="type === 'money'" v-model="draft.currency" :items="currencies" value-key="value"
      aria-label="Валюта" :disabled="busy" class="min-h-11 w-full"
      :search-input="{ placeholder: 'Код валюты', ui: { base: 'min-h-11' } }"
      :ui="{ content: 'min-w-52 shadow-none', item: 'min-h-11' }"
    />
    <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
    <UButton type="submit" label="Изменить" class="min-h-11" block :loading="busy" />
  </form>
</template>
