<script setup lang="ts">
import { boardColorNames, boardColors, type BoardColor } from '#shared/boards'
import type { ColumnOptionDraft } from '~/utils/columnOptions'

defineProps<{ disabled?: boolean }>()
const options = defineModel<ColumnOptionDraft[]>({ required: true })
const optionList = useTemplateRef<HTMLElement>('options')
let nextOption = 0

function addOption() {
  const taken = new Set(options.value.map(option => option.color))
  const color = boardColors.find(color => !taken.has(color)) ?? boardColors[0]
  options.value.push({ key: `new-${++nextOption}`, name: '', color })
  void nextTick(() => Array.from(optionList.value?.querySelectorAll<HTMLInputElement>('[data-new-option] input') ?? []).at(-1)?.focus())
}

function pickColor(option: ColumnOptionDraft, color: BoardColor, close: () => void) {
  option.color = color
  close()
}
</script>

<template>
  <div ref="options">
    <h3 class="py-2 text-sm text-muted">Варианты</h3>
    <div v-for="(option, index) in options" :key="option.key" :data-new-option="!option.original || undefined" class="flex items-center border-b border-default">
      <UPopover :content="{ align: 'start' }" :ui="{ content: 'p-1' }">
        <button
          type="button" class="grid size-11 shrink-0 place-items-center rounded-md outline-primary hover:bg-elevated"
          :aria-label="`Цвет варианта «${option.name || index + 1}»`" :disabled="disabled"
        >
          <OptionDot v-if="option.color" :color="option.color" class="size-3.5" />
          <UIcon v-else name="i-lucide-circle" class="size-3.5 text-muted" />
        </button>
        <template #content="{ close }">
          <div role="group" aria-label="Цвет варианта" class="grid grid-cols-6">
            <button
              v-for="color in boardColors" :key="color" type="button" :aria-label="boardColorNames[color]"
              :aria-pressed="option.color === color" :disabled="disabled" class="grid size-11 place-items-center rounded-md outline-primary hover:bg-elevated"
              @click="pickColor(option, color, close)"
            >
              <OptionDot :color="color" class="size-3.5" :class="{ 'outline-2 outline-offset-2 outline-primary': option.color === color }" />
            </button>
          </div>
        </template>
      </UPopover>
      <input
        v-model="option.name" :aria-label="`Название варианта ${index + 1}`" maxlength="200" required
        :readonly="disabled" class="min-h-11 min-w-0 flex-1 rounded-md bg-default px-2 text-base outline-primary"
      >
      <UButton
        v-if="!option.original" type="button" icon="i-lucide-x" aria-label="Убрать новый вариант"
        variant="ghost" color="neutral" class="size-11 justify-center" :disabled="disabled"
        @click="options.splice(index, 1)"
      />
    </div>
    <UButton
      type="button" label="Вариант" icon="i-lucide-plus" variant="link" class="min-h-11 px-0"
      :disabled="disabled" @click="addOption"
    />
  </div>
</template>
