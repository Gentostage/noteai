<script setup lang="ts">
import type { AgentIssue, AgentIssuePage } from '#shared/agent-calls'

const emit = defineEmits<{ select: [issue: AgentIssue] }>()
const api = useNoteApi()
const toast = useToast()
const lifetime = new AbortController()
const items = shallowRef<AgentIssue[]>([])
const nextOffset = ref<number | null>(null)
const loading = ref(false)
const copying = ref(false)
const loadError = ref('')
const copyError = ref('')
const id = useId()
const counts = new Intl.PluralRules('ru-RU')
const count = (n: number) => n + (counts.select(n) === 'few' ? ' раза' : ' раз')
const getPage = (offset: number) => api<AgentIssuePage>('/agents/issues?offset=' + offset, { signal: lifetime.signal })

async function load(offset = nextOffset.value ?? 0, focus?: HTMLElement) {
  if (loading.value) return
  loading.value = true
  loadError.value = ''
  try {
    const page = await getPage(offset)
    if (lifetime.signal.aborted) return
    items.value = offset ? [...items.value, ...page.items] : page.items
    nextOffset.value = page.nextOffset
    if (focus && page.items[0]) {
      await nextTick()
      if (!lifetime.signal.aborted && (document.activeElement === focus || !focus.isConnected)) {
        document.getElementById(id + '-' + page.items[0].id)?.focus()
      }
    }
  }
  catch (error) {
    if (!lifetime.signal.aborted) loadError.value = error instanceof RequestError ? error.message : 'Не удалось загрузить узкие места.'
  }
  finally { loading.value = false }
}

function plainText(rows: AgentIssue[]) {
  return rows.map(item => [`${item.title} — ${count(item.count)}`, item.description].filter(Boolean).join('\n')).join('\n\n')
}

async function remainingText(offset: number) {
  const rows = [...items.value]
  let next: number | null = offset
  while (next !== null) {
    const page = await getPage(next)
    rows.push(...page.items)
    next = page.nextOffset
  }
  return plainText(rows)
}

async function copyList() {
  if (copying.value) return
  copying.value = true
  copyError.value = ''
  try {
    const offset = nextOffset.value
    if (offset === null) await navigator.clipboard.writeText(plainText(items.value))
    else if (typeof ClipboardItem === 'function' && typeof navigator.clipboard?.write === 'function') {
      // Safari требует начать запись при нажатии, пока список догружается.
      const text = remainingText(offset)
      const blob = text.then(value => new Blob([value], { type: 'text/plain' }))
      await Promise.all([text, blob, navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])])
    }
    else await navigator.clipboard.writeText(await remainingText(offset))
    if (!lifetime.signal.aborted) toast.add({ title: 'Скопировано' })
  }
  catch {
    if (!lifetime.signal.aborted) copyError.value = 'Не удалось скопировать список.'
  }
  finally { copying.value = false }
}

onMounted(() => load())
onBeforeUnmount(() => lifetime.abort())
</script>

<template>
  <p v-if="loading && !items.length" class="py-3 text-sm text-muted" role="status">Загрузка…</p>
  <p v-else-if="!loadError && !items.length" class="py-3 text-sm text-muted">Узких мест не видно</p>
  <template v-if="items.length">
    <p class="py-1 text-sm text-muted">За 30 дней. Частое сверху.</p>
    <ul aria-label="Узкие места агентов">
      <li v-for="item in items" :key="item.id">
        <button :id="id + '-' + item.id" type="button" class="agent-row" @click="emit('select', item)">
          <span class="min-w-0 flex-1">
            <span class="block text-[15px] font-medium wrap-anywhere text-highlighted">{{ item.title }}</span>
            <span v-if="item.description" class="block text-[13px] wrap-anywhere text-muted">{{ item.description }}</span>
          </span>
          <span class="max-w-[35%] shrink-0 text-end text-[13px] text-muted tabular-nums">{{ count(item.count) }}</span>
        </button>
      </li>
    </ul>
    <div class="flex flex-wrap gap-x-5">
      <UButton type="button" variant="link" class="min-h-11 px-0" :loading="copying" @click="copyList">Скопировать список</UButton>
      <UButton
        v-if="nextOffset !== null && !loadError" type="button" variant="link" class="min-h-11 px-0" :loading="loading" :disabled="copying"
        @click="load(nextOffset, $event.currentTarget as HTMLElement)"
      >Показать ещё</UButton>
    </div>
    <p v-if="copyError" class="text-sm text-error" role="alert">{{ copyError }}</p>
  </template>
  <div v-if="loadError" class="flex flex-wrap items-center gap-x-3">
    <p class="py-2 text-sm text-error" role="alert">{{ loadError }}</p>
    <UButton type="button" variant="link" class="min-h-11 px-0" @click="load()">Повторить</UButton>
  </div>
</template>
