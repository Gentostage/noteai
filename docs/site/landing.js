// Этот модуль запускают и GitHub Pages, и гостевая страница приложения.
/** @param {import('../../shared/help').Roadmap} roadmap */
export function nextStages(roadmap) {
  const planned = new Set(roadmap.features.filter(item => item.status !== 'done').map(item => item.month))
  return roadmap.months.filter(item => planned.has(item.month)).slice(0, 3)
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
 * @param {boolean} hosted
 */
export function showStages(root, roadmap, hosted) {
  const stages = root.querySelector('.stages')
  const format = new Intl.DateTimeFormat('ru-RU', { month: 'long', timeZone: 'UTC' })
  const links = nextStages(roadmap).map(({ month, title }) => {
    const link = document.createElement('a')
    link.href = hosted ? '/roadmap?month=' + month : 'https://github.com/Gentostage/noteai/blob/main/docs/roadmap.json'
    link.textContent = title
    const label = document.createElement('span')
    label.textContent = format.format(new Date(month + '-01T00:00:00Z'))
    link.append(label)
    return link
  })
  if (links.length) stages.replaceChildren(...links)
}

if (typeof document !== 'undefined' && document.body.hasAttribute('data-github-pages')) {
  const root = document.querySelector('.landing')
  bindExamples(root)
  fetch('./roadmap.json')
    .then(response => response.json())
    .then(plan => showStages(root, plan, false))
    .catch(() => { /* Оставляем обычную ссылку на карту. */ })
}
