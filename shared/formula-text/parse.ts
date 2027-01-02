import type { FormulaTree, NamedInput } from '../formula'
import type { WidgetFormulaBinding } from '../widgets'
import { ColumnSources, type ColumnLeaf } from './column-sources'
import { inferConstants, inputMeasure } from './measures'
import { fail, scanName, type Name } from './names'
import { FormulaReader, tokenHint } from './reader'
import { FormulaSources, type SourceReader } from './sources'
import { arithmetic, arithmeticAliases, functionLabels, functions, normalizeName } from './syntax'
import { precedence, type FormulaLeaf } from './tree'
import type { ColumnExpression, FormulaDocument, FormulaHint, FormulaRange, FormulaScope, RecordLookup } from './types'
import { readConstant, readScale, type Constant } from './values'

const operatorHints = Object.values(arithmetic).map(op => tokenHint(op, ` ${op} `))
const delimiterHints = [tokenHint(';', '; '), tokenHint(')')]
const functionHints = Object.entries(functionLabels).map(([name, label]) => ({ label, insert: `${label}(`, detail: name }))
const rootHints = [...functionHints, tokenHint('(')]

function readFormula<T extends FormulaLeaf>(sources: SourceReader<T>) {
  type Node = FormulaTree<T>
  const { reader } = sources
  const bare = new WeakMap<Constant, number>()
  const heights = new WeakMap<Node, number>()
  let count = 0

  function track(node: Node, from: number, children: Node[] = []) {
    const height = 1 + Math.max(0, ...children.map(child => heights.get(child)!))
    const range: FormulaRange = { from, to: reader.position }
    if (height > 6) fail(range, 'В формуле допустимо до 6 уровней.')
    if (++count > 30) fail(range, 'В формуле допустимо до 30 частей.')
    heights.set(node, height)
    return node
  }

  function call(kind: NonNullable<ReturnType<typeof functions.get>>, token: Name, depth: number) {
    const from = token.from
    reader.expect('(', 'После имени функции откройте скобку.')
    if (kind === 'firstOf') {
      const items = [expression(depth, 1, delimiterHints.slice(0, 1))]
      reader.expect(';', 'Укажите запасное значение после точки с запятой.', delimiterHints.slice(0, 1))
      do { items.push(expression(depth, 1, delimiterHints)) } while (reader.accept(';'))
      reader.expect(')', 'Закройте скобку функции.')
      return track({ op: 'firstOf', items }, from, items)
    }
    if (kind === 'round') {
      const value = expression(depth, 1, delimiterHints.slice(0, 1))
      reader.expect(';', 'Укажите число знаков после точки с запятой.', delimiterHints.slice(0, 1))
      reader.suggestTokens(Array.from({ length: 13 }, (_, index) => tokenHint(String(index))))
      const scale = readScale(reader)
      reader.expect(')', 'Закройте скобку округления.')
      return track({ op: 'round', value, scale }, from, [value])
    }
    return track(sources.readAggregate(kind, token), from)
  }

  function atom(depth: number): Node {
    const from = reader.position
    if (depth > 64) fail(reader.point(), 'В формуле слишком много вложенных скобок.')
    if (reader.accept('(')) {
      const inner = expression(depth + 1, 1, [tokenHint(')')])
      reader.expect(')', 'Закройте скобку.')
      return inner
    }
    const token = reader.name()
    const block = sources.readBlock(token)
    if (block) return track(block, from)
    const next = reader.text.slice(token.to).trimStart()
    const kind = !token.quoted && functions.get(normalizeName(token.text))
    const wholeToken = reader.cursor !== undefined ? scanName(reader.document.text, from) : token
    const hasOpening = reader.cursor !== undefined && reader.document.text.slice(wholeToken.to).trimStart().startsWith('(')
    if (kind && (next.startsWith('(') || !next && !sources.hasName(token))) {
      if (!next && reader.atCursor(token.to)) {
        const hint = functionHints.find(item => item.label === functionLabels[kind])!
        reader.suggest(wholeToken, [hasOpening ? { ...hint, insert: hint.label } : hint])
      }
      reader.takeName(token, 'Укажите функцию.')
      return call(kind, token, depth + 1)
    }
    const constant = next.startsWith('.') && sources.hasName(token) ? undefined : readConstant(reader, bare)
    if (constant) return track(constant, from)
    if (next.startsWith('(')) fail(token, `Не нашёл функцию «${token.text}».`)
    const hints = hasOpening ? functionHints.map(hint => ({ ...hint, insert: hint.label })) : rootHints
    return track(sources.readNamed(token, hints), from)
  }

  function expression(depth: number, minimum = 1, tail: FormulaHint[] = []): Node {
    const from = reader.position
    let node = atom(depth)
    let op = arithmeticAliases[reader.peek()]
    while (op && precedence[op] >= minimum) {
      reader.accept(reader.peek())
      const right = expression(depth, precedence[op] + 1)
      node = track({ op, left: node, right }, from, [node, right])
      op = arithmeticAliases[reader.peek()]
    }
    if (minimum === 1) reader.suggestTokens([...operatorHints, ...tail])
    return node
  }

  const formula = expression(1)
  reader.finish()
  return { formula, bare }
}

export function parseFormula(doc: FormulaDocument, scope: FormulaScope, currencyAt?: number[]): WidgetFormulaBinding {
  const sources = new FormulaSources(new FormulaReader(doc), scope, false)
  const { formula, bare } = readFormula(sources)
  return {
    kind: 'formula', inputs: sources.inputs,
    formula: inferConstants<NamedInput>(formula, scope.currency, bare, leaf => inputMeasure(sources.inputs[leaf.name]!, sources.names), currencyAt),
  }
}

export function parseColumnFormula(doc: FormulaDocument, scope: FormulaScope, currencyAt?: number[]): ColumnExpression {
  const sources = new ColumnSources(new FormulaReader(doc), scope, false)
  const { formula, bare } = readFormula(sources)
  return {
    formula: inferConstants<ColumnLeaf>(formula, scope.currency, bare, leaf => sources.measure(leaf), currencyAt),
    ...(Object.keys(sources.rollups).length && { rollups: sources.rollups }),
  }
}

function readForScope(reader: FormulaReader, scope: FormulaScope, collecting: boolean) {
  const sources = scope.collectionId
    ? new ColumnSources(reader, scope, collecting)
    : new FormulaSources(reader, scope, collecting)
  readFormula<FormulaLeaf>(sources)
  return sources
}

export function formulaLookups(doc: FormulaDocument, scope: FormulaScope): RecordLookup[] {
  return readForScope(new FormulaReader(doc), scope, true).lookups
}

export function readFormulaCompletions(reader: FormulaReader, scope: FormulaScope) {
  readForScope(reader, scope, false)
}
