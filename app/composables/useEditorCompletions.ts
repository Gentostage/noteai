import { autocompletion, type Completion } from '@codemirror/autocomplete'
import { tooltips } from '@codemirror/view'
import { UIcon } from '#components'
import { createVNode, render } from 'vue'
import { completeLink } from '~/utils/editor-links'
import { slashCompletion, slashIcon, slashTooltipClass } from '~/utils/editor-slash'

export function useEditorCompletions(options: Parameters<typeof slashCompletion>[0], props: { quick?: boolean, desktop: boolean }) {
  const context = getCurrentInstance()!.appContext
  const icons = new Map<string, HTMLElement>()
  function optionIcon(completion: Completion) {
    const name = slashIcon(completion)
    if (!name) return null
    let icon = icons.get(name)
    if (!icon) {
      icon = document.createElement('span')
      icon.className = 'notebook-slash-icon'
      icon.setAttribute('aria-hidden', 'true')
      const node = createVNode(UIcon, { name })
      node.appContext = context
      render(node, icon)
      icons.set(name, icon)
    }
    return icon
  }

  onBeforeUnmount(() => {
    for (const icon of icons.values()) render(null, icon)
  })
  const completion = autocompletion({
    override: props.quick ? [completeLink] : [completeLink, slashCompletion(options)],
    activateOnCompletion: item => item.type === 'entry-target',
    tooltipClass: slashTooltipClass, icons: false, addToOptions: [{ render: optionIcon, position: 20 }],
    activateOnTypingDelay: 100, maxRenderedOptions: 21,
  })
  if (!options.note()) return completion
  return [completion, tooltips({
    tooltipSpace({ dom }) {
      const { clientWidth, clientHeight } = dom.ownerDocument.documentElement
      const inset = props.desktop ? 0 : 8
      return { top: 0, bottom: clientHeight, left: inset, right: clientWidth - inset }
    },
  })]
}
