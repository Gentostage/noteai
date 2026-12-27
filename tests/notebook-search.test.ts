import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { changeEntries, findEntries, readEntry } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест списка' })

it('находит текст и ставит точный заголовок первым среди 2 000 заметок до разбиения на страницы', async () => {
  await pool.query(`INSERT INTO app.entries(area, title, body)
    SELECT 'notes', 'Конспект ' || number, 'Наблюдения за цветением'
    FROM generate_series(1, 1999) AS number`)
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', ref: 'last', title: 'Конспект', body: 'Свет и тень' },
    { op: 'create', area: 'planner', ref: 'schedule', title: 'Конспект', body: 'Только в расписании' },
  ], context())
  const search = (query: string, offset = 0) => findEntries({ area: 'notes', query, offset }, { pool })
  const first = await search('кОНСПЕКТ')
  expect(first.items).toHaveLength(50)
  expect(first.more).toBe(true)
  expect(first.items[0]?.id).toBe(refs.last)
  const last = await search('конспект', 1950)
  expect(last.items).toHaveLength(50)
  expect(last.more).toBe(false)
  expect(last.items.map(row => row.id)).not.toContain(refs.last)
  expect((await search('цветение')).items).toHaveLength(50)
  expect((await search('только в расписании')).items).toEqual([])
})

it('сохраняет 100 000 знаков Markdown и не обрезает текст после ошибки длины', async () => {
  const part = '## Замысел\r\n\r\n  текст  \n\t> 🌱\n'
  const body = part + 'А'.repeat(100000 - Array.from(part).length - 1) + '\n'
  const { refs } = await changeEntries([{ op: 'create', ref: 'draft', area: 'notes', body }], context())
  await expect(changeEntries([{ op: 'update', id: refs.draft, expectedVersion: 1, append: 'Я' }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  const detail = await readEntry(refs.draft!, { pool })
  expect(detail.entry).toMatchObject({ body, version: 1, area: 'notes' })
})
