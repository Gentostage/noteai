import { z } from 'zod'
import { maxRecordFiles } from './files'

export const recordFileIdsSchema = z.array(z.uuid().toLowerCase()).max(maxRecordFiles)
  .refine(ids => new Set(ids).size === ids.length, 'Файл уже добавлен.')
