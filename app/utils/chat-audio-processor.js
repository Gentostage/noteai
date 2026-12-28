/* global AudioWorkletProcessor, registerProcessor, sampleRate */

class ChatAudioProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super()
    const { outputRate, sampleLimit } = processorOptions
    this.outputRate = outputRate
    this.sampleLimit = sampleLimit
    this.samples = new Int16Array(outputRate / 20)
    this.count = 0
    this.offset = 0
    this.weight = 0
    this.sum = 0
    this.energy = 0
    this.finished = false
    this.port.onmessage = () => this.flush(true)
  }

  flush(done) {
    if (this.finished) return
    const samples = this.samples.slice(0, this.offset)
    const level = Math.sqrt(this.energy / Math.max(1, this.offset))
    this.port.postMessage({ samples, level, done }, [samples.buffer])
    this.finished = done
    this.offset = 0
    this.energy = 0
  }

  process(inputs) {
    if (this.finished) return false
    const channel = inputs[0]?.[0]
    if (!channel) return true

    // Усредняем вход по интервалам выходных сэмплов. Целочисленные веса
    // сохраняют фазу между блоками и при несовпадающей частоте микрофона.
    for (const sample of channel) {
      let remaining = this.outputRate
      while (remaining > 0) {
        const weight = Math.min(sampleRate - this.weight, remaining)
        this.weight += weight
        this.sum += sample * weight
        remaining -= weight
        if (this.weight !== sampleRate) continue

        const value = Math.max(-1, Math.min(1, this.sum / sampleRate))
        this.samples[this.offset++] = Math.round(value * (value < 0 ? 32768 : 32767))
        this.energy += value * value
        this.sum = 0
        this.weight = 0
        if (++this.count === this.sampleLimit) {
          this.flush(true)
          return false
        }
        if (this.offset === this.samples.length) this.flush(false)
      }
    }
    return true
  }
}

registerProcessor('noteai-chat-audio', ChatAudioProcessor)
