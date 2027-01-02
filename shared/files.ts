export type FileInfo = {
  id: string
  name: string
  type: string
  size: number
  width: number | null
  height: number | null
}

export const maxRecordFiles = 20
export const maxFileSize = 50 * 1024 * 1024
export const maxFileName = 200
const imageTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'] as const

export function isPicture(file: FileInfo) {
  return !!file.width && !!file.height && imageTypes.some(type => type === file.type)
}

export function attachmentUrl(base: string, id: string, download = false) {
  return `${base.replace(/\/$/, '')}/files/${encodeURIComponent(id)}${download ? '?download=1' : ''}`
}

export function fileKey(name: string) {
  return name.normalize('NFC').trim().toLowerCase()
}
