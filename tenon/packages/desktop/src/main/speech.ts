import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"

export const SPEECH_TEXT_LIMIT = 500
const SPEAK_TIMEOUT = 60_000

export function speechArguments(input: { model: string; voice: string; output: string; text: string }) {
  return [
    "-m",
    input.model,
    "--quant",
    "q8",
    "--lang",
    "en",
    "--threads",
    "4",
    "-v",
    input.voice,
    "-o",
    input.output,
    "--",
    input.text,
  ]
}

export function createSpeechEngine(input: {
  command: string
  prefix?: string[]
  model: string
  voice: string
  folder: string
  env?: Record<string, string>
}) {
  const running = new Set<ChildProcess>()
  let queue: Promise<unknown> = Promise.resolve()
  let generation = 0

  const speak = async (text: string, started: number): Promise<Uint8Array> => {
    if (started !== generation) throw new Error("speech_stopped")
    await mkdir(input.folder, { recursive: true })
    const output = join(input.folder, `${randomUUID()}.wav`)
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          input.command,
          [...(input.prefix ?? []), ...speechArguments({ model: input.model, voice: input.voice, output, text })],
          {
            env: { ...process.env, ...input.env, HF_HUB_OFFLINE: "1" },
            stdio: "ignore",
            windowsHide: true,
            timeout: SPEAK_TIMEOUT,
          },
        )
        running.add(child)
        child.once("error", (error) => {
          running.delete(child)
          reject(error)
        })
        child.once("exit", (code) => {
          running.delete(child)
          if (code === 0 && started === generation) return resolve()
          reject(new Error(started === generation ? "speech_failed" : "speech_stopped"))
        })
      })
      return new Uint8Array(await readFile(output))
    } finally {
      await rm(output, { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined)
    }
  }

  return {
    say(text: string) {
      const started = generation
      const run = () => speak(text.slice(0, SPEECH_TEXT_LIMIT), started)
      const spoken = queue.then(run, run)
      queue = spoken.catch(() => undefined)
      return spoken
    },
    stop() {
      generation += 1
      for (const child of running) child.kill()
    },
  }
}
