export const workspaceViewport: InjectionKey<{
  wide: Ref<boolean>, size: Ref<{ height: string, top: string } | undefined>,
}> = Symbol('workspaceViewport')

export function useWorkspaceViewport(pages: Pick<ReturnType<typeof usePlannerPages>, 'overlay' | 'back'>) {
  const { overlay } = pages
  const desktop = window.matchMedia('(min-width: 821px)')
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const wide = ref(desktop.matches)
  const viewport = window.visualViewport
  const size = ref<{ height: string, top: string }>()
  const keyboardOpen = ref(false)
  const editable = 'input, textarea, [contenteditable="true"]'
  const listeners = new AbortController()
  let pressed: number | undefined
  let frame: number | undefined

  function resize() {
    wide.value = desktop.matches
    if (wide.value && (overlay.value === 'sidebar' || overlay.value === 'chat')) pages.back()
    const typing = document.activeElement?.matches(editable)
    // Между нажатием и отпусканием кнопки поле теряет фокус. Если сдвинуть
    // экран в focusout, focusin или при прокрутке viewport, click потеряется.
    if (!wide.value && !typing && (pressed !== undefined || frame !== undefined)) return
    const mobileViewport = !wide.value && viewport?.scale === 1 ? viewport : undefined
    // На iOS клавиатура уменьшает видимую область, но нижний safe area может остаться прежним.
    keyboardOpen.value = !!(typing && mobileViewport && window.innerHeight - mobileViewport.height > 100)
    // После закрытия клавиатуры WebKit может сохранить прежнюю высоту без resize,
    // а на краю прокрутки — ненулевой offsetTop. Без фокуса оставляем CSS (100dvh, top: 0).
    size.value = typing && mobileViewport
      ? { height: mobileViewport.height + 'px', top: mobileViewport.offsetTop + 'px' }
      : undefined
    if (mobileViewport && !typing && window.scrollY) window.scrollTo(0, 0)
  }

  function deferResize() {
    if (wide.value || pressed !== undefined || frame !== undefined) return
    // За это время фокус может перейти прямо в другое поле.
    frame = requestAnimationFrame(() => {
      frame = undefined
      resize()
    })
  }

  function press(event: PointerEvent) {
    if (!event.isPrimary) return
    // Удалённая кнопка могла не передать pointerup. Дождёмся конца уже нового нажатия.
    const holdPosition = pressed !== undefined || document.activeElement?.matches(editable)
    pressed = !wide.value && holdPosition ? event.pointerId : undefined
  }

  function release(event: PointerEvent | FocusEvent) {
    if (pressed === undefined || ('pointerId' in event && event.pointerId !== pressed)) return
    pressed = undefined
    deferResize()
  }

  onMounted(() => {
    const { signal } = listeners
    resize()
    desktop.addEventListener('change', resize, { signal })
    viewport?.addEventListener('resize', resize, { signal })
    viewport?.addEventListener('scroll', resize, { signal })
    window.addEventListener('focusin', resize, { signal })
    window.addEventListener('focusout', deferResize, { signal })
    window.addEventListener('pointerdown', press, { signal, capture: true })
    window.addEventListener('pointerup', release, { signal, capture: true })
    window.addEventListener('pointercancel', release, { signal, capture: true })
    window.addEventListener('blur', release, { signal })
  })
  onBeforeUnmount(() => {
    if (frame !== undefined) cancelAnimationFrame(frame)
    listeners.abort()
  })

  provide(workspaceViewport, { wide, size })
  return { wide, reducedMotion, size, keyboardOpen }
}
