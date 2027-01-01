<script setup lang="ts">
import type { Roadmap } from '#shared/help'
import source from '../../docs/index.html?raw'
import roadmap from '../../docs/roadmap.json'
import { bindExamples, showStages } from '../../docs/site/landing.js'
import '../../docs/site/landing.css'
import '../../docs/site/navigation.css'

const host = useTemplateRef('host')

onMounted(() => {
  // В template ресурсы GitHub Pages остаются неактивны. Переносим только
  // собственную статическую разметку без скриптов, снимков и установки.
  const template = document.createElement('template')
  template.innerHTML = source
  const root = template.content.querySelector<HTMLElement>('.landing')!
  for (const item of root.querySelectorAll('[data-pages-only]')) item.remove()
  for (const link of root.querySelectorAll<HTMLAnchorElement>('a[data-site]')) {
    link.href = link.dataset.site!
    link.hidden = false
  }
  bindExamples(root)
  showStages(root, roadmap as Roadmap, true)
  host.value!.replaceChildren(root)
})
</script>

<template>
  <div ref="host" />
</template>
