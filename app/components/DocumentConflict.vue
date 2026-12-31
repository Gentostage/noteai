<script setup lang="ts">
type Snapshot = { title: string, text: string, details?: string[] }

defineProps<{
  local: Snapshot
  remote: Snapshot | null
  busy: boolean
  error?: string
  changedMessage?: string
  deletedMessage?: string
  hideCreate?: boolean
}>()
const emit = defineEmits<{ resolve: [keepLocal: boolean] }>()
</script>

<template>
  <div class="my-3 space-y-3 rounded-lg border border-default p-3 text-sm">
    <p>
      {{ remote
        ? changedMessage ?? 'Есть новая версия записи. Выберите, какую сохранить.'
        : deletedMessage ?? 'Запись удалена. Черновик можно сохранить отдельно.' }}
    </p>
    <div class="grid gap-3 sm:grid-cols-2">
      <template v-for="snapshot in [{ label: 'Ваш черновик', value: local }, { label: 'Текущая версия', value: remote }]" :key="snapshot.label">
        <section v-if="snapshot.value" :aria-label="snapshot.label" class="min-w-0">
          <h3 class="font-semibold">{{ snapshot.label }}</h3>
          <p v-if="snapshot.value.title" class="wrap-anywhere">{{ snapshot.value.title }}</p>
          <ul v-if="snapshot.value.details?.length" class="wrap-anywhere text-muted">
            <li v-for="detail in snapshot.value.details" :key="detail">{{ detail }}</li>
          </ul>
          <p v-if="snapshot.value.text" class="max-h-40 overflow-auto wrap-anywhere whitespace-pre-wrap text-muted">{{ snapshot.value.text }}</p>
        </section>
      </template>
    </div>
    <slot />
    <p v-if="error" class="text-error">{{ error }}</p>
    <div class="flex flex-wrap gap-2">
      <UButton v-if="remote || !hideCreate" type="button" variant="soft" :aria-disabled="busy || undefined" @click="!busy && emit('resolve', true)">
        {{ remote ? 'Сохранить мой вариант' : 'Создать из черновика' }}
      </UButton>
      <UButton type="button" variant="ghost" color="neutral" :aria-disabled="busy || undefined" @click="!busy && emit('resolve', false)">
        {{ remote ? 'Оставить текущую версию' : 'Удалить черновик' }}
      </UButton>
    </div>
  </div>
</template>
