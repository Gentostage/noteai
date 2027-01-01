// Этот модуль запускают и GitHub Pages, и гостевая страница приложения.
/** @param {import('../../shared/help').Roadmap} roadmap */
export function nextFeatures({ features }) {
  const current = features.filter(item => item.status === 'now')
  const next = features.filter(item => item.status === 'next')
  return [...current, ...next].slice(0, 3)
}

/** @param {HTMLElement} root */
export function bindExamples(root) {
  const buttons = [...root.querySelectorAll('.examples button')]
  const views = root.querySelectorAll('.example-result')
  const message = root.querySelector('.example-message')
  const reply = root.querySelector('.example-reply')
  buttons.forEach((button, index) => {
    button.addEventListener('click', () => {
      buttons.forEach(item => item.setAttribute('aria-pressed', String(item === button)))
      views.forEach((view, i) => { view.hidden = i !== index })
      message.textContent = button.textContent
      reply.textContent = button.dataset.reply
    })
  })
}

/**
 * @param {HTMLElement} root
 * @param {import('../../shared/help').Roadmap} roadmap
 */
export function showNextFeatures(root, roadmap) {
  const href = root.querySelector('main a[data-site="/roadmap"]').getAttribute('href')
  const links = nextFeatures(roadmap).map(({ title }) => {
    const link = document.createElement('a')
    link.href = href
    link.textContent = title
    return link
  })
  root.querySelector('.next-features').replaceChildren(...links)
}

if (typeof document !== 'undefined' && document.body.hasAttribute('data-github-pages')) {
  const root = document.querySelector('.landing')
  bindExamples(root)
  fetch('./roadmap.json')
    .then(response => response.json())
    .then(plan => showNextFeatures(root, plan))
    .catch(() => { /* Оставляем обычную ссылку на карту. */ })
}
