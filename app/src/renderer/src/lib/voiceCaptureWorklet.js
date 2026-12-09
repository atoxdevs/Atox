/**
 * Обработчик звука микрофона (AudioWorklet): сводит каналы в моно, приводит частоту к той,
 * что нужна распознаванию, и отдаёт звук кусками вместе с громкостью для индикатора.
 * Простой JS без импортов: worklet загружается отдельным файлом.
 */
class VoiceCapture extends AudioWorkletProcessor {
  constructor(options) {
    super()
    const { targetRate, chunkSamples } = options.processorOptions
    // `sampleRate` — частота контекста: глобальная переменная AudioWorkletGlobalScope.
    this.step = sampleRate / targetRate
    this.chunkSamples = chunkSamples
    this.chunk = new Float32Array(chunkSamples)
    this.filled = 0
    // Сумма и число входных отсчётов на текущий выходной: понижение частоты усреднением.
    this.position = 0
    this.sum = 0
    this.count = 0
  }

  process(inputs) {
    const channels = inputs[0]
    if (!channels || channels.length === 0 || !channels[0]) {
      return true
    }
    const frames = channels[0].length
    for (let frame = 0; frame < frames; frame++) {
      let sample = 0
      for (let channel = 0; channel < channels.length; channel++) {
        sample += channels[channel][frame]
      }
      sample /= channels.length
      if (this.step === 1) {
        this.push(sample)
        continue
      }
      this.sum += sample
      this.count += 1
      this.position += 1
      if (this.position >= this.step) {
        this.position -= this.step
        this.push(this.sum / this.count)
        this.sum = 0
        this.count = 0
      }
    }
    return true
  }

  push(sample) {
    this.chunk[this.filled++] = sample
    if (this.filled === this.chunkSamples) {
      let energy = 0
      for (let index = 0; index < this.chunkSamples; index++) {
        energy += this.chunk[index] * this.chunk[index]
      }
      const level = Math.sqrt(energy / this.chunkSamples)
      this.port.postMessage({ pcm: this.chunk, level }, [this.chunk.buffer])
      this.chunk = new Float32Array(this.chunkSamples)
      this.filled = 0
    }
  }
}

registerProcessor('atox-voice-capture', VoiceCapture)
