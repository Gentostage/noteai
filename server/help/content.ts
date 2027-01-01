import { readdirSync, readFileSync } from 'node:fs'
import { parseHelpArticle, type HelpArticle, type Roadmap } from '../../shared/help'

let content: { articles: HelpArticle[], roadmap: Roadmap } | undefined

export function readHelpContent() {
  return content ??= {
    articles: readdirSync('docs/help').filter(name => name.endsWith('.md'))
      .map(name => parseHelpArticle(name.slice(0, -3), readFileSync('docs/help/' + name, 'utf8')))
      .sort((a, b) => a.order - b.order),
    roadmap: JSON.parse(readFileSync('docs/roadmap.json', 'utf8')) as Roadmap,
  }
}
