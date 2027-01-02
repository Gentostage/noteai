import { widgetBlocks, type WidgetBinding, type WidgetFormulaBinding, type WidgetMeta } from './widgets'

export function asFormula(binding: WidgetBinding): WidgetFormulaBinding {
  return binding.kind === 'formula' ? binding
    : { kind: 'formula', inputs: { value: binding }, formula: { op: 'input', name: 'value' } }
}

// В строке редактируется одно число. Остальные подписи и расположение блоков
// сохраняются, а второе независимое число требует полного дерева карточки.
export function widgetFormula(widget: WidgetMeta) {
  const blocks = widgetBlocks(widget.root)
  const values = blocks.filter(b => b.kind === 'value')
  const bars = blocks.filter(b => b.kind === 'progress')
  const value = values[0]
  if (!value || values.length !== 1 || bars.length > 1 || blocks.some(b =>
    !['stack', 'icon', 'value', 'progress', 'sparkline', 'title', 'caption'].includes(b.kind))) return
  const binding = widget.bindings[value.slot]
  if (!binding || (binding.kind === 'record' && !binding.fieldId)) return
  const bar = bars[0]
  if (bar?.kind !== 'progress') return { slot: value.slot }
  const limit = widget.bindings[bar.limit]
  if (bar.slot !== value.slot || limit?.kind !== 'formula' || limit.formula.op !== 'value') return
  const amount = limit.formula.value
  return { slot: value.slot, limit: String(typeof amount === 'object' ? amount.amount : amount) }
}
