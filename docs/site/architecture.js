const layers = Array.from(document.querySelectorAll('[data-layer]'))
const layerPanels = document.querySelectorAll('[data-layer-panel]')

for (const layer of layers) {
  layer.addEventListener('click', () => {
    for (const button of layers) {
      button.setAttribute('aria-pressed', String(button === layer))
    }
    for (const panel of layerPanels) {
      panel.hidden = panel.dataset.layerPanel !== layer.dataset.layer
    }
  })
  layer.disabled = false
}

const flow = document.querySelector('#message-flow')
const examplePicker = flow.querySelector('.example-picker')
const path = flow.querySelector('.flow-path')
const controls = flow.querySelector('.flow-controls')
const next = controls.querySelector('.next-step')
const counter = controls.querySelector('.step-counter')
const announcement = controls.querySelector('.step-announcement')
const examples = examplePicker.querySelectorAll('button')
const pathButtons = Array.from(path.querySelectorAll('button'))
const panels = Array.from(flow.querySelectorAll('[data-flow]'))

let currentPanel = panels[0]
let steps = Array.from(currentPanel.children)
let currentStep = 0

function showStep(index) {
  currentStep = index
  const isLast = index === steps.length - 1
  const isRejected = isLast && currentPanel.dataset.flow === 'denied'
  for (const [position, step] of steps.entries()) {
    step.hidden = position !== index
  }
  for (const [position, button] of pathButtons.entries()) {
    button.classList.toggle('is-passed', position < index)
    button.classList.toggle('is-rejected', isRejected && position === index)
    if (position === index) button.setAttribute('aria-current', 'step')
    else button.removeAttribute('aria-current')
    button.disabled = position >= steps.length
  }
  next.textContent = isLast ? 'Сначала' : 'Дальше'
  counter.textContent = `${index + 1} из ${steps.length}`
  announcement.textContent = ` · ${steps[index].querySelector('h3').textContent}`
}

for (const example of examples) {
  example.addEventListener('click', () => {
    example.focus({ preventScroll: true })
    for (const button of examples) {
      button.setAttribute('aria-pressed', String(button === example))
    }
    currentPanel = panels.find(panel => panel.dataset.flow === example.dataset.demo)
    steps = Array.from(currentPanel.children)
    showStep(0)
    for (const panel of panels) panel.hidden = panel !== currentPanel
  })
}
for (const [index, button] of pathButtons.entries()) {
  button.addEventListener('click', () => showStep(index))
}
next.addEventListener('click', () => showStep((currentStep + 1) % steps.length))

showStep(0)
flow.classList.add('is-interactive')
examplePicker.hidden = false
path.hidden = false
controls.hidden = false
