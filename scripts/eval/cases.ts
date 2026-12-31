import { parseArgs } from 'node:util'
import { cashScenario } from './cash'
import { catScenario } from './cat'
import { chatScenarios } from './chats'
import { chatTargetScenario } from './chat-targets'
import { computedScenarios } from './computed'
import { deadlineTransferScenario } from './deadline-transfers'
import { dialogueScenarios } from './dialogues'
import { deadlineScenarios } from './deadlines'
import { eventScenarios } from './events'
import { eventDialogue } from './event-dialogue'
import { followupScenario } from './event-followups'
import { existingEventScenario } from './event-existing'
import { formulaScenarios } from './formulas'
import { goalScenario } from './goals'
import { homeScenarios } from './home'
import { loanScenario } from './loans'
import { missingDateScenario } from './missing-date'
import { notebookScenario } from './notebook'
import { notesScenario } from './notes'
import { plannerScenarios } from './planner'
import { recordPartsScenario } from './record-parts'
import { rulesScenarios } from './rules'
import { evaluationScenarios } from './scenarios'
import { scopeRetryScenario } from './scope-retry'
import { upcomingScenario } from './upcoming'
import { chatExpenseScenario, widgetExpenseScenario } from './widget-expense'
import { widgetScenarios } from './widgets'

const cases = [
  ...eventScenarios, existingEventScenario, eventDialogue, followupScenario, missingDateScenario, ...homeScenarios, ...rulesScenarios, upcomingScenario, notesScenario,
  ...plannerScenarios, notebookScenario, chatTargetScenario, ...formulaScenarios, recordPartsScenario, ...deadlineScenarios, deadlineTransferScenario, goalScenario,
  ...evaluationScenarios, ...dialogueScenarios, catScenario, cashScenario,
  ...computedScenarios, ...chatScenarios, chatExpenseScenario, ...widgetScenarios, widgetExpenseScenario, loanScenario, scopeRetryScenario,
]
export const availableScenarios = new Map<string, typeof cases[number]>(
  cases.map(item => ['dialogue' in item ? item.dialogue : item.id, item]),
)

function selectScenarios(list: string) {
  const ids = list.split(',').map(id => id.trim())
  if (new Set(ids).size !== ids.length || ids.some(id => !availableScenarios.has(id))) return
  return ids.map(id => availableScenarios.get(id)!)
}

export function evalSelection(args: string[]) {
  try {
    const { values } = parseArgs({
      args,
      options: {
        'confirm-paid': { type: 'boolean', multiple: true },
        'scenarios': { type: 'string', multiple: true },
      },
    })
    if (values.scenarios?.length !== 1 || (values['confirm-paid']?.length ?? 0) > 1) return
    const scenarios = selectScenarios(values.scenarios[0]!)
    if (scenarios) return { scenarios, paid: values['confirm-paid']?.[0] === true }
  } catch {
    // Не печатаем аргументы: при ошибке в них может попасть значение из окружения.
  }
}
