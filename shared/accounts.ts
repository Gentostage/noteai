export type AccountInfo = {
  id: string
  name: string
  admin: boolean
  enabled: boolean
  pending: boolean
  migrationFailed: boolean
  timeZone: string
  quotaMb: number | null
  usedBytes: number
  sharedKey: boolean
  monthlyLimit: string | null
  spent: string
  incomplete: boolean
  key: 'shared' | 'own' | 'none'
  keySuffix?: string
  canSetKey: boolean
}
