registerProcessor(
  "tenon-microphone",
  class extends AudioWorkletProcessor {
    constructor(options) {
      super()
      this.held = new Int16Array(options.processorOptions.chunk)
      this.count = 0
      this.squares = 0
    }
    process([input]) {
      const channel = input[0]
      if (!channel) return true
      for (const sample of channel) {
        const value = Math.max(-1, Math.min(1, sample))
        this.held[this.count++] = Math.round(value * 32767)
        this.squares += value * value
        if (this.count < this.held.length) continue
        const samples = this.held.slice()
        this.port.postMessage({ samples, rms: Math.sqrt(this.squares / this.held.length) }, [samples.buffer])
        this.count = 0
        this.squares = 0
      }
      return true
    }
  },
)
