<script setup lang="ts">
import type { FormulaDocument, FormulaProblem, FormulaScope } from '#shared/formula-text/types'

defineProps<{
  scope: FormulaScope
  problem?: FormulaProblem
  result?: string
  loading?: boolean
  disabled?: boolean
}>()
const document = defineModel<FormulaDocument>('document', { required: true })
const limit = defineModel<string>('limit', { required: true })
const emit = defineEmits<{ blur: [] }>()
const field = useTemplateRef('field')
defineExpose({ focus: () => field.value?.focus() })
</script>

<template>
  <div class="my-2 min-w-0">
    <LazyFormulaField
      ref="field" v-model="document" :scope="scope" :problem="problem" :result="result"
      :loading="loading" :disabled="disabled" @blur="emit('blur')"
    />
  </div>
  <label class="setting">
    <span>Полоса до</span>
    <input
      v-model="limit" class="min-w-0 text-base" type="text" inputmode="decimal"
      maxlength="256" placeholder="Без полосы" :disabled="disabled"
    >
  </label>
</template>

<style src="./widget-settings.css" />
