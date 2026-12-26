import { createStore } from "solid-js/store"
import { dictationLanguage } from "@/components/prompt-input/dictation-language"
import type { useLanguage } from "@/context/language"
import type { Platform } from "@/context/platform"
import type { useSettings } from "@/context/settings"
import { canListen, listenOnce, say, stopVoice } from "./voice"

export const SPOKEN_PREFIX = "(spoken) "

export type VoicePhase = "idle" | "speaking" | "listening" | "heard"
export type VoiceOutcome = "answered" | "unanswered" | "stopped"

export function createCommandVoice(input: {
  platform: Platform
  language: ReturnType<typeof useLanguage>
  settings: ReturnType<typeof useSettings>
  send: (text: string, sessionID: string) => Promise<string | undefined>
}) {
  const { platform, language, settings } = input
  const [state, setState] = createStore({ phase: "idle" as VoicePhase, heard: "", sessionID: "", spokeAt: 0 })
  let turn = 0
  let microphone: ReturnType<typeof listenOnce> | undefined

  const stop = () => {
    turn += 1
    stopVoice()
    microphone?.stop()
    microphone = undefined
    setState({ phase: "idle", heard: "" })
  }
  const begin = (sessionID: string) => {
    stop()
    setState("sessionID", sessionID)
    return turn
  }

  const speak = async (text: string, sessionID: string) => {
    const mine = begin(sessionID)
    setState("phase", "speaking")
    const finished = await say(platform.speech, text)
    if (mine !== turn) return false
    setState({ phase: "idle", spokeAt: Date.now() })
    return finished
  }

  const available = () => canListen(platform.dictation)

  const listen = async (sessionID: string): Promise<VoiceOutcome> => {
    const dictation = platform.dictation
    const mine = begin(sessionID)
    if (!dictation || !(await available())) return "unanswered"
    if (mine !== turn) return "stopped"
    setState("phase", "listening")
    microphone = listenOnce(dictation, {
      language: dictationLanguage(settings.dictation.language(), language.intl()),
    })
    const heard = await microphone.heard
    if (mine !== turn) return "stopped"
    microphone = undefined
    if (!("text" in heard)) {
      setState("phase", "idle")
      return "unanswered"
    }
    setState({ phase: "heard", heard: heard.text })
    const sent = await input.send(`${SPOKEN_PREFIX}${heard.text}`, sessionID)
    if (mine !== turn) return sent ? "answered" : "stopped"
    await say(
      platform.speech,
      sent
        ? language.t("secondBrain.commandCentre.voice.heard", { text: heard.text })
        : language.t("secondBrain.commandCentre.voice.notSent"),
    )
    if (mine === turn) setState({ phase: "idle", spokeAt: Date.now() })
    return sent ? "answered" : "unanswered"
  }

  return {
    phase: () => state.phase,
    heard: () => state.heard,
    sessionID: () => state.sessionID,
    spokeAt: () => state.spokeAt,
    enabled: () => settings.commandCentre.current().voice === true,
    available,
    speak,
    listen,
    stop,
  }
}
