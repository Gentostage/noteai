import { posix } from 'node:path'
import { fileKey, maxFileName } from '../../shared/files'
import type { EntryArea } from '../../shared/planner'

export const documentDirectories: Record<EntryArea, string> = {
  notes: 'Заметки', planner: 'Ежедневник', boards: 'Доски',
}

const maxPathLength = 240
const maxNameBytes = 255
const maxDepth = 7 // «Заметки», пять папок и файл.
const nextComponentRoom = 33 // 32 знака и разделитель.
const invalidCharacters = /[<>:"/\\|?*\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu
const deviceName = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i

function trimEnd(name: string) {
  return name.replace(/[\s.]+$/u, '')
}

function isDevice(name: string) {
  return deviceName.test(name.split('.', 1)[0]!.trimEnd())
}

function safeName(name: string) {
  const cleaned = trimEnd(name.normalize('NFC').replace(invalidCharacters, '_').trim())
  return isDevice(cleaned) ? '_' + cleaned : cleaned
}

function truncate(name: string, units: number, bytes: number) {
  let result = ''
  for (const character of name) {
    const size = Buffer.byteLength(character)
    if (units < character.length || bytes < size) break
    result += character
    units -= character.length
    bytes -= size
  }
  return result
}

function pathKey(path: string) {
  return fileKey(path).toUpperCase()
}

export class ExportPaths {
  private readonly paths = new Set<string>()

  allocate(parent: string, title: string, extension: '.md' | '.csv' | '' = ''): string {
    return this.reserve(parent, safeName(title) || 'Без названия', extension, !extension)
  }

  file(parent: string, name: string): string {
    const cleaned = safeName(name) || 'Файл'
    const extension = posix.extname(cleaned)
    const stem = extension ? cleaned.slice(0, -extension.length) : cleaned
    return this.reserve(parent, stem, extension, false)
  }

  private reserve(parent: string, stem: string, extension: string, folder: boolean) {
    const parts = parent ? parent.split('/') : []
    if (parts.some(part => !part || part !== safeName(part) || Buffer.byteLength(part) > maxNameBytes)) {
      throw new Error('Недопустимый путь экспорта.')
    }
    const prefix = parent ? parent + '/' : ''
    const reserved = folder ? Math.max(0, maxDepth - parts.length - 1) * nextComponentRoom : 0
    const limit = Math.min(maxFileName, maxPathLength - prefix.length - reserved)

    for (let number = 1; ; number++) {
      const suffix = number === 1 ? '' : ` (${number})`
      const room = limit - suffix.length
      if (room < 1) throw new Error('Слишком длинный путь экспорта.')
      const fittedExtension = trimEnd(truncate(extension, room - 1, maxNameBytes - suffix.length - 1))
      const stemUnits = room - fittedExtension.length
      const stemBytes = maxNameBytes - Buffer.byteLength(fittedExtension) - suffix.length
      const shortened = truncate(stem, stemUnits, stemBytes)
      const base = (fittedExtension ? shortened : trimEnd(shortened)) || '_'
      // После усечения может появиться зарезервированное имя Windows.
      const fittedBase = isDevice(base + suffix + fittedExtension)
        ? '_' + trimEnd(truncate(base, stemUnits - 1, stemBytes - 1))
        : base
      const path = prefix + fittedBase + suffix + fittedExtension
      const key = pathKey(path)
      if (!this.paths.has(key)) {
        this.paths.add(key)
        return path
      }
    }
  }
}
