<script setup lang="ts">
import type { EditorView } from '@codemirror/view'
import type { LinkPreview } from '#shared/planner'

type Hover = { link: HTMLButtonElement, id: string, heading?: string }
const props = defineProps<{ view: EditorView }>()
const { dom } = props.view
const api = useNoteApi()
const preview = shallowRef<LinkPreview & { heading?: string }>()
const popup = useTemplateRef<HTMLElement>('popup')
const position = shallowRef<{ left: string, top: string }>()
const tooltipId = useId()
let hovered: Hover | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let request: AbortController | undefined
let observer: MutationObserver | undefined

const heading = computed(() => preview.value?.missing ? undefined : preview.value?.heading)
const noteTitle = computed(() => preview.value?.title || 'Без названия')
const excerpt = computed(() => {
  const text = preview.value?.text ?? ''
  if (!heading.value) return text
  const lines = text.split('\n')
  const normalize = (label: string) => label.trim().replace(/\s+/gu, ' ').toLowerCase()
  return normalize(lines[0] ?? '') === normalize(heading.value) ? lines.slice(1).join('\n').trimStart() : text
})

function describe(link: HTMLElement, show: boolean) {
  const ids = link.getAttribute('aria-describedby')?.split(/\s+/u).filter(id => id && id !== tooltipId) ?? []
  if (show) ids.push(tooltipId)
  if (ids.length) link.setAttribute('aria-describedby', ids.join(' '))
  else link.removeAttribute('aria-describedby')
}

function close() {
  clearTimeout(timer)
  request?.abort()
  observer?.disconnect()
  if (hovered && preview.value) describe(hovered.link, false)
  hovered = undefined
  preview.value = undefined
  position.value = undefined
}

function current(item: Hover) {
  return hovered === item && dom.contains(item.link) && item.link.dataset.targetId === item.id
    && (item.link.dataset.heading || undefined) === item.heading
}

function place(link: HTMLElement, card: HTMLElement) {
  const anchor = link.getBoundingClientRect()
  const { width, height } = card.getBoundingClientRect()
  const { clientWidth, clientHeight } = link.ownerDocument.documentElement
  const gap = 8
  const bottom = anchor.bottom + gap
  const above = anchor.top - gap - height
  const belowFits = bottom + height <= clientHeight - gap
  const y = belowFits || clientHeight - anchor.bottom > anchor.top ? bottom : above
  return {
    left: Math.max(gap, Math.min(anchor.left, clientWidth - width - gap)) + 'px',
    top: Math.max(gap, Math.min(y, clientHeight - height - gap)) + 'px',
  }
}

async function load(item: Hover) {
  if (!current(item)) return
  const controller = new AbortController()
  request = controller
  const { signal } = controller
  const params = new URLSearchParams({ id: item.id, preview: '1' })
  if (item.heading) params.set('heading', item.heading)
  try {
    const data = await api<LinkPreview>('/planner/links?' + params, { signal })
    if (signal.aborted || !current(item)) return
    preview.value = { ...data, heading: item.heading }
    await nextTick()
    if (current(item) && popup.value) {
      position.value = place(item.link, popup.value)
      describe(item.link, true)
    }
  }
  catch { if (!signal.aborted && current(item)) close() }
}

function over(event: PointerEvent) {
  if (event.pointerType !== 'mouse' || !(event.target instanceof Element)) return
  const link = event.target.closest<HTMLButtonElement>('button.md-link[data-target-id]')
  const id = link?.dataset.targetId
  if (!link || !id || !dom.contains(link) || hovered?.link === link) return
  close()
  const item: Hover = { link, id, heading: link.dataset.heading || undefined }
  hovered = item
  timer = setTimeout(() => { void load(item) }, 320)
  observer ??= new MutationObserver(() => { if (hovered && !current(hovered)) close() })
  observer.observe(dom, { childList: true, subtree: true, attributeFilter: ['data-target-id', 'data-heading'] })
}

function out(event: PointerEvent) {
  const link = hovered?.link
  if (!link || !(event.target instanceof Node) || !link.contains(event.target)) return
  if (event.relatedTarget instanceof Node && link.contains(event.relatedTarget)) return
  close()
}

function scroll() {
  // При наведении сразу после перехода запоздавший scroll может прийти уже после pointerover.
  if (!preview.value && hovered?.link.matches(':hover')) return
  close()
}

function keydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !hovered || event.isComposing) return
  if (position.value) {
    event.preventDefault()
    event.stopPropagation()
  }
  close()
}

onMounted(() => {
  dom.addEventListener('pointerover', over)
  dom.addEventListener('pointerout', out)
  dom.addEventListener('pointerleave', close)
  dom.addEventListener('pointerdown', close)
  window.addEventListener('scroll', scroll, { capture: true, passive: true })
  window.addEventListener('resize', close)
  window.addEventListener('blur', close)
  window.addEventListener('keydown', keydown, true)
})
onBeforeUnmount(() => {
  close()
  dom.removeEventListener('pointerover', over)
  dom.removeEventListener('pointerout', out)
  dom.removeEventListener('pointerleave', close)
  dom.removeEventListener('pointerdown', close)
  window.removeEventListener('scroll', scroll, true)
  window.removeEventListener('resize', close)
  window.removeEventListener('blur', close)
  window.removeEventListener('keydown', keydown, true)
})
</script>

<template>
  <Teleport to="body">
    <aside
      v-if="preview" :id="tooltipId" ref="popup" role="tooltip" data-testid="notebook-link-preview"
      class="notebook-link-preview" :style="position" :data-positioned="!!position"
    >
      <strong class="line-clamp-2 block text-sm wrap-anywhere text-highlighted">{{ heading || noteTitle }}</strong>
      <span v-if="heading" class="block truncate text-xs text-muted">{{ noteTitle }}</span>
      <p v-if="excerpt" class="mt-1.5 wrap-anywhere whitespace-pre-wrap">{{ excerpt }}</p>
    </aside>
  </Teleport>
</template>

<style scoped>
.notebook-link-preview {
  position: fixed;
  z-index: 70;
  inset: 0 auto auto 0;
  width: min(280px, 100vw - 16px);
  max-height: calc(100dvh - 16px);
  overflow: hidden;
  padding: 12px 14px;
  pointer-events: none;
  border: 1px solid var(--ui-border);
  border-radius: 12px;
  background: var(--ui-bg);
  color: var(--ui-text);
  box-shadow: 0 8px 28px rgb(0 0 0 / 16%);
  font-size: 13.5px;
}

.notebook-link-preview[data-positioned='false'] { visibility: hidden; }
</style>
