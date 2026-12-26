import { createStore } from "solid-js/store"
import { dictationLanguage } from "@/components/prompt-input/dictation-language"
import type { useLanguage } from "@/context/language"
import type { Platform, WakeHeard } from "@/context/platform"
import type { useSettings } from "@/context/settings"
import { asksQuestion } from "./reach-policy"
import {
  canListen,
  hearAfterName,
  listenOnce,
  rememberLine,
  say,
  SOUND_RETURNS_MS,
  stopVoice,
  type Heard,
} from "./voice"

export const SPOKEN_PREFIX = "(spoken) "

export type VoicePhase = "idle" | "speaking" | "listening" | "heard" | "thinking"
export type VoiceOutcome = "answered" | "unanswered" | "stopped"

const THINKING_SHOWN_MS = 45_000

export function createCommandVoice(input: {
  platform: Platform
  language: ReturnType<typeof useLanguage>
  settings: ReturnType<typeof useSettings>
  send: (text: string, sessionID: string | undefined) => Promise<string | undefined>
  reply: (sessionID: string, after: string | undefined, waiting: () => boolean) => Promise<string | undefined>
  lastReplyID: (sessionID: string | undefined) => string | undefined
}) {
  const { platform, language, settings } = input
  const [state, setState] = createStore({
    phase: "idle" as VoicePhase,
    heard: "",
    sessionID: "",
    spokeAt: 0,
    talking: false,
  })
  let turn = 0
  let microphone: ReturnType<typeof listenOnce> | undefined

  const stop = () => {
    turn += 1
    stopVoice()
    microphone?.stop()
    microphone = undefined
    setState({ phase: "idle", heard: "", talking: false })
  }
  const spokenLanguage = () => dictationLanguage(settings.dictation.language(), language.intl())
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
      language: spokenLanguage(),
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

  const prompt = () => language.t("secondBrain.commandCentre.wake.prompt")

  const converse = async (named: WakeHeard, sessionID: string | undefined): Promise<VoiceOutcome> => {
    const dictation = platform.dictation
    if (!dictation) return "unanswered"
    const mine = begin(sessionID ?? "")
    const here = () => mine === turn
    setState("talking", true)
    const hear = async (listening: { heard: Promise<Heard>; stop: () => void }) => {
      setState("phase", "listening")
      microphone = listening
      const heard = await listening.heard
      if (!here()) return undefined
      microphone = undefined
      return "text" in heard ? heard.text : undefined
    }
    const again = () => hear(listenOnce(dictation, { language: spokenLanguage(), voice: named.voice }))
    const aloud = async (text: string) => {
      setState("phase", "speaking")
      await say(platform.speech, text)
      if (here()) setState("spokeAt", Date.now())
    }
    const finish = (outcome: VoiceOutcome) => {
      if (!here()) return "stopped"
      setState({ phase: "idle", heard: "", talking: false })
      return outcome
    }

    let text = await hear(hearAfterName(dictation, named))
    if (!here()) return "stopped"
    if (!text) {
      if (named.ducked) await new Promise((resolve) => setTimeout(resolve, SOUND_RETURNS_MS))
      if (!here()) return "stopped"
      await aloud(prompt())
      if (!here()) return "stopped"
      text = await again()
    }
    let thread = sessionID
    let outcome: VoiceOutcome = "unanswered"
    while (text && here()) {
      setState({ phase: "heard", heard: text })
      const before = input.lastReplyID(thread)
      thread = await input.send(`${SPOKEN_PREFIX}${text}`, thread)
      if (!here()) return "stopped"
      if (!thread) {
        await aloud(language.t("secondBrain.commandCentre.voice.notSent"))
        return finish("unanswered")
      }
      outcome = "answered"
      setState({ phase: "thinking", sessionID: thread })
      const letOthersSpeak = setTimeout(() => here() && setState("phase", "idle"), THINKING_SHOWN_MS)
      const reply = await input.reply(thread, before, here)
      clearTimeout(letOthersSpeak)
      if (!here()) return "stopped"
      if (!reply) break
      await aloud(reply)
      if (!here()) return "stopped"
      if (!asksQuestion(reply)) break
      text = await again()
    }
    return finish(outcome)
  }

  const live = () => settings.commandCentre.current().voice === true && settings.commandCentre.current().live !== false

  return {
    converse,
    spokenLanguage,
    prepare: () => rememberLine(platform.speech, prompt()),
    talking: () => state.talking,
    live,
    setLive(on: boolean) {
      settings.commandCentre.set(on ? { voice: true, live: true } : { live: false })
      if (!on) stop()
    },
    wake: () => settings.commandCentre.current().voice === true && settings.commandCentre.current().wake === true,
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
