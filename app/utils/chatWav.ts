export const chatSampleRate = 16_000
export const chatRecordingSeconds = 300
export const chatSampleLimit = chatSampleRate * chatRecordingSeconds

export function chatWav(chunks: Int16Array[], count: number) {
  const dataLength = Math.min(count, chatSampleLimit) * 2
  const buffer = new ArrayBuffer(44 + dataLength)
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  const encode = new TextEncoder()

  bytes.set(encode.encode('RIFF'), 0)
  view.setUint32(4, buffer.byteLength - 8, true)
  bytes.set(encode.encode('WAVEfmt '), 8)
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // Моно
  view.setUint32(24, chatSampleRate, true)
  view.setUint32(28, chatSampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  bytes.set(encode.encode('data'), 36)
  view.setUint32(40, dataLength, true)

  let offset = 44
  for (const chunk of chunks) {
    for (const value of chunk) {
      if (offset >= buffer.byteLength) break
      view.setInt16(offset, value, true)
      offset += 2
    }
  }
  return new Blob([buffer], { type: 'audio/wav' })
}
