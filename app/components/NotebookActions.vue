<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { EntryItem } from '#shared/planner'
import type { EntryDraft } from '~/composables/useEntryDrafts'

const props = defineProps<{
  draft: EntryDraft
  entry?: EntryItem
  menu: DropdownMenuItem[][]
  locked: boolean
  readOnly: boolean
  prepare: (draft: EntryDraft) => Promise<boolean>
  send: ReturnType<typeof useEntryAction>['send']
  reload: () => Promise<void>
}>()
const emit = defineEmits<{
  find: [opener: HTMLElement]
  rename: []
  versions: []
  copied: [id: string]
  merged: [id: string, groupId: string]
}>()
const toast = useToast()
const button = useTemplateRef('button')
const working = ref(false)
const mergeSource = shallowRef<{ id: string, expectedVersion: number }>()
const busy = computed(() => working.value || !!mergeSource.value)
const locked = computed(() => props.locked || busy.value || !!props.draft.conflict)
const menu = computed<DropdownMenuItem[][]>(() => {
  const commands: DropdownMenuItem[] = [
    { label: props.readOnly ? 'Найти в заметке' : 'Найти и заменить', onSelect: () => emit('find', button.value?.$el) },
    { label: 'Переименовать', onSelect: () => emit('rename') },
  ]
  if (props.draft.id) {
    commands.push(
      { label: 'Прошлые версии', disabled: locked.value, onSelect: () => void run('versions') },
      { label: props.entry?.pinned ? 'Открепить' : 'Закрепить', disabled: locked.value, onSelect: () => void run('pin') },
      { label: 'Сделать копию', disabled: locked.value, onSelect: () => void run('copy') },
      { label: props.entry?.template ? 'Убрать из шаблонов' : 'Сделать шаблоном',
        disabled: locked.value, onSelect: () => void run('setTemplate') },
      { label: 'Объединить с другой', disabled: locked.value, onSelect: () => void run('merge') },
    )
  }
  return [commands, ...props.menu]
})

async function run(action: 'pin' | 'copy' | 'setTemplate' | 'versions' | 'merge') {
  if (locked.value) return
  const draft = props.draft
  working.value = true
  try {
    if (!await props.prepare(draft) || !draft.id || !draft.version) {
      if (button.value) toast.add({ color: 'error', title: 'Сначала сохраните правку заметки или разрешите конфликт.' })
      return
    }
    if (!button.value) return
    if (action === 'versions') return emit('versions')
    const target = { id: draft.id, expectedVersion: draft.version }
    if (action === 'merge') {
      mergeSource.value = target
      return
    }
    const result = await props.send(action === 'pin' ? { ...target, op: action, pinned: !props.entry?.pinned }
      : action === 'setTemplate' ? { ...target, op: action, template: !props.entry?.template }
        : { ...target, op: action, ref: 'copy' })
    const receipt = result?.entries.find(row => row.id === draft.id)
    if (receipt && draft.version === target.expectedVersion) draft.version = receipt.version
    if (!button.value) return
    if (result?.refs.copy) emit('copied', result.refs.copy)
    else await props.reload()
  }
  finally { working.value = false }
}

async function merge(target: { id: string, version: number }) {
  const source = mergeSource.value
  if (!source || props.locked || props.draft.conflict) return false
  const result = await props.send({ op: 'mergeNotes', ...source, targetId: target.id, targetVersion: target.version })
  if (!result?.refs.merged || !button.value) return false
  mergeSource.value = undefined
  emit('merged', result.refs.merged, result.groupId)
  return true
}

function closeMerge() {
  mergeSource.value = undefined
  void nextTick(() => button.value?.$el.focus({ preventScroll: true }))
}

function closeMenu(event: Event) {
  if (mergeSource.value || document.activeElement?.closest('#entry-find')) event.preventDefault()
}

defineExpose({ busy, focus: () => button.value?.$el.focus({ preventScroll: true }) })
</script>

<template>
  <UDropdownMenu :items="menu" :modal="false" :content="{ align: 'end', onCloseAutoFocus: closeMenu }">
    <UButton ref="button" aria-label="Действия с записью" icon="i-lucide-ellipsis" variant="ghost" color="neutral" class="size-11 shrink-0 justify-center" />
  </UDropdownMenu>
  <NotebookMerge
    v-if="mergeSource" :source-id="mergeSource.id" :locked="props.locked || !!draft.conflict" :merge="merge" @close="closeMerge"
  />
</template>
