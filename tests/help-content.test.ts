import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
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

it('у функций карты постоянные уникальные адреса, у готовых есть дата и статья', () => {
  const { features, months } = roadmap
  const ids = features.map(item => item.id)
  const stages = months.map(item => item.month)
  expect(new Set(ids).size).toBe(ids.length)
  expect([...new Set(stages)].sort()).toEqual(stages)
  for (const item of features) {
    expect(item.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    expect(item.title.trim(), item.id).not.toBe('')
    expect(item.description.trim(), item.id).not.toBe('')
    expect(['now', 'next', 'done']).toContain(item.status)
    expect(typeof item.reserve).toBe('boolean')
    expect(item.topics.length, item.id).toBeGreaterThan(0)
    for (const topic of item.topics) expect(slugs, item.id).toContain(topic)
    if (item.status === 'done') {
      expect(item.date, item.id).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(new Date(item.date!).toISOString().slice(0, 10)).toBe(item.date)
    }
    else expect(stages, item.id).toContain(item.month)
  }
  for (const [, id] of read('plans/roadmap.md').matchAll(/`([a-z]+(?:-[a-z]+)+)`/g)) {
    expect(ids).toContain(id)
  }
})
