<script setup lang="ts">
import { entryLines, type EntryPreview } from '#shared/planner'
import { RequestError } from '~/composables/useNoteApi'
import { hasPhoneNumber, notePreviewText } from '~/utils/noteMarkdown'
import { quickNoteDaysLeft } from '~/utils/quickNote'

const props = defineProps<{ items: EntryPreview[], timeZone: string, inTasks?: boolean }>()
const inputLabel = computed(() => props.inTasks ? 'Быстрая запись' : 'Быстрая заметка')
const emit = defineEmits<{ open: [id: string], changed: [] }>()
const api = useNoteApi()
const hintId = useId()
const draft = useState('planner-quick-note', () => ({
  body: '',
  busy: false,
  error: '',
  attempt: null as { body: string, clientId: string } | null,
  revision: 0,
}))

watch(() => draft.value.body, () => { draft.value.error = '' })
watch(() => draft.value.revision, () => emit('changed'))

const clock = useQuickNoteClock(() => props.items.map(item => item.expiresAt), props.timeZone)
const rows = computed(() => {
  return props.items.map((item) => {
    const lines = entryLines(item.preview)
    const title = item.title || (lines[0] && notePreviewText(lines[0])) || 'Без названия'
    const lineCount = item.lineCount ?? (item.checkedLines ? lines.length : 0)
    const details = (item.title ? lines : lines.slice(1)).map(line => notePreviewText(line, title)).filter(Boolean)
    return {
      id: item.id,
      title,
      subtitle: details.find(hasPhoneNumber) ?? (lineCount < 2 ? details[0] : undefined),
      progress: lineCount > 1 ? `${item.checkedLines?.length ?? 0} из ${lineCount}` : '',
      expiring: quickNoteDaysLeft(item.expiresAt, props.timeZone, clock.value) === 1,
    }
  })
})

async function save() {
  const { body, busy, attempt } = draft.value
  if (busy || !body.trim()) return

  const request = attempt?.body === body ? attempt : { body, clientId: newClientId() }
  draft.value.attempt = request
  draft.value.busy = true
  draft.value.error = ''
  try {
    await api('/planner/entries', {
      method: 'POST',
      body: { clientId: request.clientId, commands: [{ op: 'create', quick: true, body }] },
    })
    if (draft.value.body === body) draft.value.body = ''
    draft.value.attempt = null
    draft.value.revision++
  }
  catch (error) {
    draft.value.error = error instanceof RequestError ? error.message : 'Не удалось сохранить заметку. Проверьте подключение.'
  }
  finally {
    draft.value.busy = false
  }
}

function onEnter(event: KeyboardEvent) {
  if (event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  if (!event.repeat) void save()
}
</script>

<template>
  <section aria-label="Быстрые заметки" data-testid="quick-notes" class="min-w-0" :class="!inTasks && 'rounded-2xl bg-default px-3'">
    <form class="flex min-w-0 items-start gap-1" :class="inTasks && 'rounded-lg bg-default px-2 ring ring-inset ring-default'" :aria-busy="draft.busy" @submit.prevent="save">
      <UTextarea
        v-model="draft.body" :rows="1" :maxrows="5" autoresize variant="none" :readonly="draft.busy"
        :aria-label="inputLabel" :aria-describedby="hintId" :placeholder="inputLabel + '…'" enterkeyhint="send"
        data-testid="quick-note-input" class="min-w-0 flex-1"
        :ui="{ base: 'min-h-11 resize-none px-1 py-3 leading-5 focus-visible:outline-2 focus-visible:outline-primary' }"
        @keydown.enter="onEnter"
      />
      <UButton
        type="submit" icon="i-lucide-corner-down-left" variant="ghost" color="neutral" :loading="draft.busy"
        :disabled="!draft.body.trim()" aria-label="Сохранить быструю заметку" title="Сохранить (Enter)"
        data-testid="quick-note-save" class="-me-2 size-11 shrink-0 justify-center" @mousedown.prevent
      />
      <span :id="hintId" class="sr-only">Enter сохраняет заметку. Shift+Enter добавляет строку.</span>
    </form>

    <p v-if="draft.error" role="alert" class="px-1 pb-2 text-sm text-error">{{ draft.error }}</p>

    <ul v-if="rows.length" class="divide-y divide-default border-t border-default">
      <li
        v-for="row in rows" :key="row.id"
        class="relative isolate grid min-h-11 items-baseline gap-x-2 py-2 text-sm hover:bg-muted"
        :class="inTasks ? 'grid-cols-[minmax(0,1fr)_auto]' : 'grid-cols-[1rem_minmax(0,1fr)_auto]'"
      >
        <button
          type="button" class="absolute inset-0 w-full rounded-sm" :aria-label="`Открыть заметку «${row.title}»`"
          data-testid="quick-note-open" @click="emit('open', row.id)"
        />
        <span v-if="!inTasks" aria-hidden="true" class="text-center text-dimmed">–</span>
        <span class="min-w-0 wrap-anywhere text-highlighted">
          <PhoneText :text="row.title" />
          <PhoneText v-if="row.subtitle" :text="row.subtitle" class="block text-[13px] text-muted" />
        </span>
        <span class="text-end text-[13px] whitespace-nowrap text-muted tabular-nums">
          <span v-if="row.progress" class="block">{{ row.progress }}</span>
          <span v-if="row.expiring" class="block">ещё 1 день</span>
        </span>
      </li>
    </ul>
  </section>
</template>
