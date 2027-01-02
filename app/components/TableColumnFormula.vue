<script setup lang="ts">
import type { ColumnExpression } from '#shared/formula-text/types'
import { useColumnFormula, type ColumnFormulaContext } from '~/composables/useColumnFormula'

const props = defineProps<ColumnFormulaContext>()
const expression = defineModel<ColumnExpression>()
const changed = defineModel<boolean>('changed', { default: false })
const { document, scope, response, loading, error, refresh, normalize, initial } = useColumnFormula(props, expression, changed)
</script>

<template>
  <div class="formula-column min-w-0">
    <LazyFormulaField
      v-model="document" :scope="scope" :problem="response?.problem" :result="response?.result"
      :loading="loading" :disabled="disabled || !!field && !initial?.document" @blur="normalize"
    />
    <div v-if="error" class="flex flex-wrap items-center gap-2 text-sm text-muted">
      <p role="alert">{{ error }}</p>
      <UButton label="Повторить" type="button" variant="link" class="min-h-11" :disabled="disabled" @click="refresh" />
    </div>
  </div>
</template>
