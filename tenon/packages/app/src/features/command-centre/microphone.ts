import type { MicrophonePlatform } from "@/context/platform"
import workletURL from "./microphone.worklet.js?worker&url"

const RATE = 16_000
export const CHUNK_SAMPLES = 480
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
    try {
      await context.audioWorklet.addModule(workletURL)
      if (context.state === "suspended") await context.resume()
      const node = new AudioWorkletNode(context, "tenon-microphone", {
        numberOfOutputs: 0,
        processorOptions: { chunk: CHUNK_SAMPLES },
      })
      node.port.onmessage = ({ data }: MessageEvent<{ samples: Int16Array; rms: number }>) =>
        onChunk(data.samples, data.rms)
      context.createMediaStreamSource(stream).connect(node)
    } catch (error) {
      close()
      throw error
    }
    stream.getAudioTracks().forEach((track) => track.addEventListener("ended", onEnded))
    return { close }
  },
}
