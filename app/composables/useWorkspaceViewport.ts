export function useWorkspaceViewport(pages: Pick<ReturnType<typeof usePlannerPages>, 'overlay' | 'back'>) {
  const { overlay } = pages
  const desktop = window.matchMedia('(min-width: 821px)')
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const wide = ref(desktop.matches)
  const viewport = window.visualViewport
  const size = ref<{ height: string, top: string }>()
  const keyboardOpen = ref(false)

  function resize() {
    wide.value = desktop.matches
    if (wide.value && (overlay.value === 'sidebar' || overlay.value === 'chat')) pages.back()
    // Сдвиг нужен только над клавиатурой. На краю прокрутки iOS сообщает такой же offsetTop
    // и не всегда возвращает ноль, тогда экран остаётся смещённым.
    const typing = !!document.activeElement?.matches('input, textarea, [contenteditable="true"]')
    const mobileViewport = !wide.value && viewport?.scale === 1 ? viewport : undefined
    // На iOS клавиатура уменьшает видимую область, но нижний safe area может остаться прежним.
    keyboardOpen.value = !!(typing && mobileViewport && window.innerHeight - mobileViewport.height > 100)
    size.value = mobileViewport
      ? { height: mobileViewport.height + 'px', top: (typing ? mobileViewport.offsetTop : 0) + 'px' }
      : undefined
    if (size.value && !typing && window.scrollY) window.scrollTo(0, 0)
  }

  onMounted(() => {
    resize()
    desktop.addEventListener('change', resize)
    viewport?.addEventListener('resize', resize)
    viewport?.addEventListener('scroll', resize)
    window.addEventListener('focusin', resize)
    window.addEventListener('focusout', resize)
  })
  onBeforeUnmount(() => {
    desktop.removeEventListener('change', resize)
    viewport?.removeEventListener('resize', resize)
    viewport?.removeEventListener('scroll', resize)
    window.removeEventListener('focusin', resize)
    window.removeEventListener('focusout', resize)
  })

  return { wide, reducedMotion, size, keyboardOpen }
}
