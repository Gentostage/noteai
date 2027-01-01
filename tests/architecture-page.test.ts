import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { instructions } from '../server/assistant/prompt'
import { areaSpecs } from '../server/assistant/tools'
import { planReply } from '../server/assistant/write-reply'
import { planSchema } from '../shared/commands'
import { querySchema } from '../shared/query'

const file = 'docs/site/architecture.html'
const html = readFileSync(file, 'utf8')

it('в трёх примерах на странице видны настоящие аргументы инструментов', () => {
  const write = z.strictObject({ commands: planSchema, expectedSchemaVersion: z.int().nonnegative().optional(), reply: planReply.optional() })
  const blocks = [...html.matchAll(/<code[^>]*data-example="(\w+)"[^>]*>([\s\S]*?)<\/code>/g)]
  expect(blocks.map(([, kind]) => kind).sort()).toEqual(['denied', 'read', 'write'])
  for (const [, kind, code] of blocks) {
    const json = code!.replace(/<[^>]+>/g, '').replaceAll('&quot;', '"')
      .replace(/"([0-9a-f]{4})…"/g, (_, prefix: string) => '"' + prefix + '0000-0000-4000-8000-000000000000"')
    const schema = kind === 'read' ? querySchema : write
    expect(() => schema.parse(JSON.parse(json)), kind).not.toThrow()
  }
})

it('пути на схеме и ссылки лендинга и архитектуры ведут к существующим страницам и файлам', () => {
  const paths = [...html.matchAll(/data-file="([^"]+)"/g)].map(([, path]) => path!)
  expect(paths).toContain('server/engine/index.ts')
  for (const path of paths) expect(existsSync(path), path).toBe(true)

  for (const source of [file, 'docs/index.html']) {
    const text = readFileSync(source, 'utf8')
    for (const [, url] of text.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
      if (url!.startsWith('#')) expect(text).toContain('id="' + url!.slice(1) + '"')
      else if (url!.startsWith('https://')) {
        const repository = 'https://github.com/Gentostage/noteai'
        if (url !== repository) {
          expect(url).toMatch(/^https:\/\/github\.com\/Gentostage\/noteai\/blob\/main\//)
          expect(existsSync(url!.slice((repository + '/blob/main/').length)), url).toBe(true)
        }
      }
      else expect(existsSync(join(dirname(source), url!)), url).toBe(true)
    }
  }
})

it('размеры на диаграмме отличаются от инструкций со схемами не больше чем на 0,5 кБ', () => {
  const rows = [...html.matchAll(/<dd data-area="(\w+)"[^>]*>([\s\S]*?)<\/dd>/g)]
  expect(rows.map(([, area]) => area).sort()).toEqual(Object.keys(areaSpecs).sort())
  for (const [, name, value] of rows) {
    const area = name as keyof typeof areaSpecs
    const bytes = Buffer.byteLength(instructions[area]) + Buffer.byteLength(JSON.stringify(areaSpecs[area]))
    expect(Math.abs(bytes - Number(value!.replace(/<[^>]+>/g, '').trim().replace(',', '.')) * 1000), area).toBeLessThanOrEqual(500)
  }
})
