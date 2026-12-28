import type { MicrophonePlatform } from "@/context/platform"

const RATE = 16_000
export const CHUNK_SAMPLES = 480
const WORKLET = `
registerProcessor("tenon-microphone", class extends AudioWorkletProcessor {
  constructor() {
    super()
    this.held = new Int16Array(${CHUNK_SAMPLES})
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
      if (this.count < ${CHUNK_SAMPLES}) continue
      const samples = this.held.slice()
      this.port.postMessage({ samples, rms: Math.sqrt(this.squares / ${CHUNK_SAMPLES}) }, [samples.buffer])
      this.count = 0
      this.squares = 0
    }
    return true
  }
})`

export const microphone: MicrophonePlatform = {
  async open(onChunk, onEnded) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: { ideal: "all" as unknown as boolean },
        noiseSuppression: true,
        autoGainControl: true,
      },
    })
    const context = new AudioContext({ sampleRate: RATE })
    const close = () => {
      stream.getTracks().forEach((track) => track.stop())
      void context.close().catch(() => undefined)
    }
    const script = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }))
    try {
      await context.audioWorklet.addModule(script)
      if (context.state === "suspended") await context.resume()
      const node = new AudioWorkletNode(context, "tenon-microphone", { numberOfOutputs: 0 })
      node.port.onmessage = ({ data }: MessageEvent<{ samples: Int16Array; rms: number }>) =>
        onChunk(data.samples, data.rms)
      context.createMediaStreamSource(stream).connect(node)
    } catch (error) {
      close()
      throw error
    } finally {
      URL.revokeObjectURL(script)
    }
    stream.getAudioTracks().forEach((track) => track.addEventListener("ended", onEnded))
    return { close }
  },
}
