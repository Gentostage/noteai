import { parseHelpArticle, type Roadmap } from '#shared/help'
import plan from '../../docs/roadmap.json'

const sources = import.meta.glob<string>('../../docs/help/*.md', { eager: true, query: '?raw', import: 'default' })
export const helpArticles = Object.entries(sources)
  .map(([path, text]) => parseHelpArticle(path.split('/').at(-1)!.slice(0, -3), text))
  .sort((a, b) => a.order - b.order)
export const roadmap = plan as Roadmap
