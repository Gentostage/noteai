import { StreamLanguage, type StreamParser } from '@codemirror/language'
import type { Parser } from '@lezer/common'
import { tags } from '@lezer/highlight'

type CodeParser = Pick<Parser, 'parse'>

function stream<State>(load: () => Promise<StreamParser<State>>) {
  return async () => {
    const mode = await load()
    // У составного токена "string property" нет устаревшего псевдонима
    // "property", который CodeMirror применяет к одиночным токенам.
    return StreamLanguage.define({
      ...mode, tokenTable: { property: tags.propertyName, ...mode.tokenTable },
    }).parser
  }
}

const loaders = {
  bash: stream(() => import('@codemirror/legacy-modes/mode/shell').then(mode => mode.shell)),
  css: stream(() => import('@codemirror/legacy-modes/mode/css').then(mode => mode.css)),
  diff: stream(() => import('@codemirror/legacy-modes/mode/diff').then(mode => mode.diff)),
  dockerfile: stream(() => import('@codemirror/legacy-modes/mode/dockerfile').then(mode => mode.dockerFile)),
  go: stream(() => import('@codemirror/legacy-modes/mode/go').then(mode => mode.go)),
  html: stream(() => import('@codemirror/legacy-modes/mode/xml').then(mode => mode.html)),
  ini: stream(() => import('@codemirror/legacy-modes/mode/properties').then(({ properties }) => ({
    ...properties, tokenTable: { quote: tags.string },
  }))),
  javascript: stream(() => import('@codemirror/legacy-modes/mode/javascript').then(mode => mode.javascript)),
  json: stream(() => import('@codemirror/legacy-modes/mode/javascript').then(mode => mode.json)),
  nginx: stream(() => import('@codemirror/legacy-modes/mode/nginx').then(mode => mode.nginx)),
  async php(): Promise<CodeParser> {
    const { parser } = await import('@lezer/php')
    const program = parser.configure({ top: 'Program' })
    return {
      parse(input, fragments, ranges) {
        const from = ranges?.[0]?.from ?? 0
        const to = ranges?.[0]?.to ?? input.length
        const prefix = typeof input === 'string' ? input.slice(from, to) : input.read(from, to)
        const mode = /^\s*</.test(prefix) ? parser : program
        return mode.parse(input, fragments, ranges)
      },
    }
  },
  powershell: stream(() => import('@codemirror/legacy-modes/mode/powershell').then(mode => mode.powerShell)),
  python: stream(() => import('@codemirror/legacy-modes/mode/python').then(mode => mode.python)),
  ruby: stream(() => import('@codemirror/legacy-modes/mode/ruby').then(mode => mode.ruby)),
  rust: stream(() => import('@codemirror/legacy-modes/mode/rust').then(mode => mode.rust)),
  sql: stream(() => import('@codemirror/legacy-modes/mode/sql').then(mode => mode.pgSQL)),
  toml: stream(() => import('@codemirror/legacy-modes/mode/toml').then(mode => mode.toml)),
  typescript: stream(() => import('@codemirror/legacy-modes/mode/javascript').then(mode => mode.typescript)),
  xml: stream(() => import('@codemirror/legacy-modes/mode/xml').then(mode => mode.xml)),
  yaml: stream(() => import('@codemirror/legacy-modes/mode/yaml').then(mode => mode.yaml)),
}

type CodeLanguage = keyof typeof loaders

const aliases = new Map<string, CodeLanguage>([
  ['sh', 'bash'], ['shell', 'bash'], ['zsh', 'bash'],
  ['js', 'javascript'], ['mjs', 'javascript'], ['cjs', 'javascript'], ['ts', 'typescript'],
  ['yml', 'yaml'], ['py', 'python'], ['htm', 'html'], ['docker', 'dockerfile'],
  ['golang', 'go'], ['rs', 'rust'], ['rb', 'ruby'], ['ps1', 'powershell'], ['pwsh', 'powershell'],
  ['postgres', 'sql'], ['postgresql', 'sql'],
])

export function codeLanguage(info: string): CodeLanguage | undefined {
  const name = info.trim().split(/\s/, 1)[0]!.toLowerCase()
  return aliases.get(name) ?? (Object.hasOwn(loaders, name) ? name as CodeLanguage : undefined)
}

type ParserLoad = { parser?: CodeParser, ready: Promise<CodeParser | undefined> }
const loads = new Map<CodeLanguage, ParserLoad>()

export function codeParser(language: CodeLanguage) {
  const existing = loads.get(language)
  if (existing) return existing
  const load: ParserLoad = {
    ready: loaders[language]().then(parser => load.parser = parser, () => undefined),
  }
  loads.set(language, load)
  return load
}
