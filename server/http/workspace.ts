import { getQuery, type H3Event } from 'h3'
import { z } from 'zod'
import { removeChartSchema, saveChartSchema } from '../../shared/charts'
import { manualPlanSchema, messageSchema } from '../../shared/commands'
import { recordBatchSchema } from '../../shared/record-batch'
import { widgetPlanSchema } from '../../shared/widgets'
import {
  applyPlan, changeRecords, changeWidgets, describeCatalog, listCharts, previewWidget, readGoal, readOverview, readRecordParts, readRecordSelection,
  removeChart, runQuery, saveChart, undoGroup, undoMessage, upcoming,
} from '../engine'
import { readFieldArchive } from '../engine/catalog'
import { parse } from '../engine/errors'
import { previewFieldConversion } from '../engine/field-conversion/preview'
import { expectedPartsSchema } from '../engine/record-parts'
import { search } from '../engine/search'
import { readSidebar, renameSidebarGroup } from '../engine/sidebar'
import type { ApiContext, ApiRequest } from './api'
import { readJson } from './body'

const mutation = messageSchema.extend({ source: messageSchema.shape.source.optional() })
const recordBatch = mutation.extend({ batch: recordBatchSchema })
const plan = mutation.extend({ commands: manualPlanSchema, expectedParts: expectedPartsSchema.optional() })
const widgets = mutation.extend({ commands: widgetPlanSchema })
const undo = z.union([
  mutation.extend({ groupId: z.uuid() }),
  mutation.extend({ messageId: z.uuid().optional() }),
])
const save = saveChartSchema.extend(mutation.shape)
const remove = removeChartSchema.extend(mutation.shape)

export function workspaceRoutes({ pool, timeZone, checkQuota }: ApiContext) {
  function context(request: z.infer<typeof mutation>, label: string, onCommit: ApiRequest['onCommit']) {
    return {
      pool, timeZone, onCommit, source: request.source ?? label, clientId: request.clientId,
      expectedSchemaVersion: request.expectedSchemaVersion,
    }
  }

  async function renameGroup({ event, onCommit }: ApiRequest) {
    await checkQuota()
    const result = await renameSidebarGroup(pool, await readJson(event))
    onCommit({ targets: ['sidebar'] })
    return result
  }

  function overview(event: H3Event) {
    const sectionId = parse(z.uuid().optional(), getQuery(event).sectionId)
    return readOverview({ pool, sectionId, timeZone })
  }

  async function preview(event: H3Event) {
    return previewWidget(await readJson(event), { pool, timeZone })
  }

  async function editWidgets({ event, onCommit }: ApiRequest) {
    const request = parse(widgets, await readJson(event))
    await checkQuota(request.commands)
    return changeWidgets(request.commands, context(request, 'Настройка обзора', onCommit))
  }

  async function editData({ event, onCommit }: ApiRequest) {
    const request = parse(plan, await readJson(event))
    await checkQuota(request.commands)
    return applyPlan(request.commands, { ...context(request, 'Ручная правка', onCommit), expectedParts: request.expectedParts })
  }

  async function editRecords({ event, onCommit }: ApiRequest) {
    const request = parse(recordBatch, await readJson(event))
    const removing = request.batch.op === 'delete'
    await checkQuota([{ op: removing ? 'deleteRecord' : 'updateRecord' }])
    return changeRecords(request.batch, context(request, removing ? 'Удаление записей' : 'Изменение записей', onCommit))
  }

  async function undoChanges({ event, onCommit }: ApiRequest) {
    const input = await readJson(event)
    await checkQuota()
    const request = parse(undo, input)
    const ctx = context(request, 'Отмена изменений', onCommit)
    return 'groupId' in request ? undoGroup(request.groupId, ctx) : undoMessage(request.messageId, ctx)
  }

  async function saveChartConfig({ event, onCommit }: ApiRequest) {
    const input = await readJson(event)
    await checkQuota()
    const { clientId, source, expectedSchemaVersion, ...chart } = parse(save, input)
    return saveChart(chart, context({ clientId, source, expectedSchemaVersion }, 'Сохранение графика', onCommit))
  }

  async function removeChartConfig({ event, onCommit }: ApiRequest) {
    const { clientId, source, expectedSchemaVersion, ...chart } = parse(remove, await readJson(event))
    return removeChart(chart, context({ clientId, source, expectedSchemaVersion }, 'Удаление графика', onCommit))
  }

  return {
    renameGroup, overview, preview, editWidgets, editData, editRecords, undoChanges, saveChartConfig, removeChartConfig,
    sidebar: () => readSidebar(pool),
    catalog: () => describeCatalog({ pool }),
    fieldArchive: async (event: H3Event) => {
      const { fieldId } = parse(z.strictObject({ fieldId: z.uuid().toLowerCase() }), await readJson(event))
      return readFieldArchive(fieldId, { pool })
    },
    charts: () => listCharts({ pool }),
    query: async (event: H3Event) => runQuery(await readJson(event), { pool, timeZone }),
    columnPreview: async (event: H3Event) => previewFieldConversion(await readJson(event), { pool, timeZone }),
    recordSelection: async (event: H3Event) => readRecordSelection(await readJson(event), { pool }),
    recordParts: async (event: H3Event) => readRecordParts(await readJson(event), { pool, timeZone }),
    search: async (event: H3Event) => search(await readJson(event), { pool, timeZone }),
    goalDetail: async (event: H3Event) => readGoal(await readJson(event), { pool, timeZone }),
    upcoming: async (event: H3Event) => upcoming(await readJson(event), { pool, timeZone }),
  }
}
