export type RestoreBackup = { id: string, createdAt: string, expiresAt: string }

export type RestorePreview = {
  id: string
  exportedAt: string
  counts: {
    tables: number
    records: number
    links: number
    notes: number
    tasks: number
    files: number
    chats: number
  }
}

export type RestoreResult = { generation: string, backup: RestoreBackup }
