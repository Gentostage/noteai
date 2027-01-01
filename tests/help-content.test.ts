import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { entryAreas } from '../shared/planner'
import { helpAddress, helpPath } from '../shared/help'
import { readHelpContent } from '../server/help/content'

const { articles, roadmap } = readHelpContent()
const slugs = articles.map(item => item.slug)
const read = (file: string) => readFileSync('docs/' + file, 'utf8')

it('у каждой встроенной области своя статья, все темы доступны из оглавления и все ссылки открываются', () => {
  expect(slugs).toEqual(expect.arrayContaining([...entryAreas]))
  expect(new Set(articles.map(item => item.order)).size).toBe(articles.length)
  expect(new Set(articles.map(item => item.title)).size).toBe(articles.length)
  const guide = read('guide.md')
  const links = [...guide.matchAll(/\]\(help\/([\w-]+)\.md\)/g)].map(([, slug]) => slug)
  expect(links.sort()).toEqual([...slugs].sort())
  for (const { slug, examples } of articles) {
    expect(examples.length, slug).toBeGreaterThan(0)
    const page = { kind: 'help', slug } as const
    expect(helpAddress(new URL(helpPath(page), 'https://example.test'))).toEqual(page)
    for (const [, href] of read('help/' + slug + '.md').matchAll(/\]\(([^)]+)\)/g)) {
      expect(slugs.map(id => id + '.md'), slug).toContain(href)
    }
  }
})

it('карта содержит только задачи с уникальными ID и известными темами, у готовых есть дата', () => {
  const task = z.strictObject({
    id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    title: z.string().trim().min(1),
    description: z.string().trim().min(1),
    status: z.enum(['now', 'next', 'done']),
    topics: z.array(z.enum(slugs)).min(1),
    confirm: z.boolean().optional(),
    date: z.iso.date().optional(),
  })
  const { features } = z.strictObject({ features: z.array(task).min(1) }).parse(roadmap)
  const ids = features.map(item => item.id)
  expect(new Set(ids).size).toBe(ids.length)
  for (const item of features) {
    expect(!!item.date, item.id).toBe(item.status === 'done')
  }
  for (const [, id] of read('plans/roadmap.md').matchAll(/`([a-z]+(?:-[a-z]+)+)`/g)) {
    expect(ids).toContain(id)
  }
})
