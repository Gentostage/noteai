export interface Dimensions { width: number, height: number }
export interface CleanImage extends Dimensions {
  data: Buffer
  type: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'image/avif'
}

export function check(condition: unknown): asserts condition {
  if (!condition) throw new RangeError('Некорректная структура изображения')
}

// Заменяем только метаданные. Сжатые данные копируются целыми диапазонами.
export class ImageEdits {
  private output?: Buffer
  private written = 0
  private copied = 0

  constructor(private input: Buffer) {}

  replace(start: number, end: number, replacement?: Buffer) {
    const output = this.output ??= Buffer.allocUnsafe(this.input.length)
    this.written += this.input.copy(output, this.written, this.copied, start)
    if (replacement) this.written += replacement.copy(output, this.written)
    this.copied = end
  }

  finish(end = this.input.length) {
    if (!this.output) return this.input.subarray(0, end)
    this.written += this.input.copy(this.output, this.written, this.copied, end)
    return this.output.subarray(0, this.written)
  }
}

export function oriented({ width, height }: Dimensions, orientation?: number): Dimensions {
  return orientation && orientation >= 5 ? { width: height, height: width } : { width, height }
}
