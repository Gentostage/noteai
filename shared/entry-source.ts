// CodeMirror и ссылки считают CRLF одним знаком. Срезы берём из исходного текста.
export function entrySourceSlice(raw: string) {
  const extra: number[] = []
  for (const match of raw.matchAll(/\r\n/gu)) extra.push(match.index! - extra.length)
  function index(at: number) {
    let head = 0
    let tail = extra.length
    while (head < tail) {
      const pivot = Math.floor((head + tail) / 2)
      if (extra[pivot]! < at) head = pivot + 1
      else tail = pivot
    }
    return at + head
  }
  return (from: number, to?: number) => raw.slice(index(from), to === undefined ? undefined : index(to))
}
