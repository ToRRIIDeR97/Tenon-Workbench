import { makeEventListener } from "@solid-primitives/event-listener"
import { createEffect, createMemo, onCleanup } from "solid-js"
import { usePlatform } from "@/context/platform"
import { useCommandCentre } from "./command-centre"
import { dictationInUse } from "./dictation-use"
import { AWAY_SECONDS } from "./reach-policy"

const CHECK_MS = 5_000
const LOCK = "tenon-live-microphone"

function holdMicrophone(take: boolean, onTaken: () => void) {
  if (!navigator.locks) return Promise.resolve(() => undefined)
  return new Promise<(() => void) | undefined>((resolve) => {
    let held = false
    void navigator.locks
      .request(LOCK, take ? { steal: true } : { ifAvailable: true }, (lock) => {
        if (!lock) return resolve(undefined)
        held = true
        return new Promise<void>((release) =>
          resolve(() => {
            held = false
            release()
          }),
        )
      })
      .catch(() => {
        resolve(undefined)
        if (held) onTaken()
      })
  })
}

export function LiveListening() {
  const platform = usePlatform()
  const { voice } = useCommandCentre()
  const wanted = createMemo(() => {
    if (!voice.canStayLive() || !voice.live()) return "closed"
    return dictationInUse() || voice.recording() ? "paused" : "open"
  })
  createEffect(() => {
    const state = wanted()
    if (state !== "open") return voice.closeLive(state)
    let gone = false
    let checking = false
    let release: (() => void) | undefined
    const letGo = () => {
      voice.closeLive("paused")
      release?.()
      release = undefined
    }
    const check = async (focused: boolean) => {
      if (checking) return
      checking = true
      try {
        const idle = (await platform.reach?.idle().catch(() => 0)) ?? 0
        if (gone) return
        if (idle >= AWAY_SECONDS) return letGo()
        const free = (await platform.reach?.microphoneFree?.(!!release).catch(() => false)) ?? true
        if (gone) return
        if (!free) return letGo()
        if (!release) {
          const held = await holdMicrophone(focused || voice.ear() === "open", () => {
            release = undefined
            if (gone) return
            voice.closeLive("paused")
            voice.stop()
          })
          if (gone) return held?.()
          release = held
        }
        if (release) await voice.openLive()
        else voice.closeLive("paused")
      } finally {
        checking = false
      }
    }
    void check(document.hasFocus())
    const timer = setInterval(() => void check(false), CHECK_MS)
    makeEventListener(window, "focus", () => void check(true))
    onCleanup(() => {
      gone = true
      clearInterval(timer)
      letGo()
    })
  })
  onCleanup(() => voice.closeLive())
  return null
}
