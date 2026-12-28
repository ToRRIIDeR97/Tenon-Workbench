import { createStore } from "solid-js/store"
import { mergeCaption } from "@/components/prompt-input/dictation-caption"
import { dictationLanguage } from "@/components/prompt-input/dictation-language"
import type { useLanguage } from "@/context/language"
import type { Platform, WakeHeard } from "@/context/platform"
import type { useSettings } from "@/context/settings"
import { isEcho, isHush, openEar, type LiveEar } from "./live-ear"
import { asksQuestion, AWAY_SECONDS } from "./reach-policy"
import { SILENT_AFTER_MS } from "./endpointer"
import {
  canListen,
  hearAfterName,
  listenOnce,
  rememberLine,
  say,
  SOUND_RETURNS_MS,
  speechChunks,
  stopVoice,
  type Heard,
} from "./voice"

export const SPOKEN_PREFIX = "(spoken) "

export type VoicePhase = "idle" | "speaking" | "listening" | "heard" | "thinking"
export type EarState = "closed" | "open" | "paused"
export type VoiceOutcome = "answered" | "unanswered" | "stopped"

const THINKING_SHOWN_MS = 45_000
const ECHO_FADES_MS = 500
const SAME_TALK_MS = 60_000
const ANSWER_CHECK_MS = 100
const EMPTY_CUTS = 2

export function createCommandVoice(input: {
  platform: Platform
  language: ReturnType<typeof useLanguage>
  settings: ReturnType<typeof useSettings>
  send: (text: string, sessionID: string | undefined) => Promise<string | undefined>
  reply: (
    sessionID: string,
    after: string | undefined,
    waiting: () => boolean,
    say: (update?: string) => Promise<void>,
  ) => Promise<string | undefined>
  lastReplyID: (sessionID: string | undefined) => string | undefined
  thread: () => string | undefined
}) {
  const { platform, language, settings } = input
  const [state, setState] = createStore({
    phase: "idle" as VoicePhase,
    heard: "",
    hearing: "",
    sessionID: "",
    spokeAt: 0,
    talking: false,
    userTalking: false,
    ear: "closed" as EarState,
  })
  let turn = 0
  let nameLoudness: number | undefined
  let microphone: ReturnType<typeof listenOnce> | undefined
  let ear: LiveEar | undefined
  let opening: { turn: number; done: Promise<void> } | undefined
  let earTurn = 0
  let utterances = 0
  let asked = 0
  let cuts = 0
  let emptyCuts = 0
  let saying = ""
  let echoOf: string | undefined
  let conversation: Promise<VoiceOutcome> | undefined
  let floorFree: (() => void)[] = []

  const phase = (): VoicePhase => (state.userTalking ? "listening" : state.phase)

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

  const captions = () =>
    platform.dictation?.onPartial?.((text) => {
      if (phase() === "listening") setState("hearing", (shown) => mergeCaption(shown, text))
    })
  const giveFloorBack = () => {
    setState({ userTalking: false, hearing: "" })
    floorFree.splice(0).forEach((free) => free())
  }
  const userFinished = () =>
    state.userTalking ? new Promise<void>((resolve) => floorFree.push(resolve)) : Promise.resolve()

  const aloud = async (text: string, mine: number) => {
    let rest = text
    emptyCuts = 0
    while (true) {
      await userFinished()
      if (mine !== turn) return false
      setState("phase", "speaking")
      saying = rest
      const before = cuts
      let at = 0
      const finished = await say(platform.speech, rest, (index) => (at = index))
      if (mine !== turn) return false
      if (cuts === before) {
        setState("spokeAt", Date.now())
        return finished
      }
      emptyCuts += 1
      rest = speechChunks(rest).slice(at).join(" ")
    }
  }

  const speak = async (text: string, sessionID: string) => {
    const mine = begin(sessionID)
    const finished = await aloud(text, mine)
    if (mine !== turn) return false
    setState("phase", "idle")
    return finished
  }

  const available = () => canListen(platform.dictation)
  const away = async () => {
    if (!platform.reach) return false
    return (await platform.reach.idle().catch(() => 0)) >= AWAY_SECONDS
  }

  const listen = async (sessionID: string): Promise<VoiceOutcome> => {
    if (await away()) return "unanswered"
    if (ear) {
      setState({ sessionID, spokeAt: Date.now() })
      return (await nextAsk()) ? "answered" : "unanswered"
    }
    const dictation = platform.dictation
    if (!dictation) return "unanswered"
    const mine = begin(sessionID)
    if (!(await available())) return "unanswered"
    if (mine !== turn) return "stopped"
    const heard = await hear(listenOnce(dictation, { language: spokenLanguage(), voice: nameLoudness }), mine)
    if (mine !== turn) return "stopped"
    if (!heard) {
      setState("phase", "idle")
      return "unanswered"
    }
    setState({ phase: "heard", heard })
    const sent = await input.send(`${SPOKEN_PREFIX}${heard}`, sessionID)
    if (mine !== turn) return sent ? "answered" : "stopped"
    await say(
      platform.speech,
      language.t(sent ? "secondBrain.commandCentre.voice.gotIt" : "secondBrain.commandCentre.voice.notSent"),
    )
    if (mine === turn) setState({ phase: "idle", spokeAt: Date.now() })
    return sent ? "answered" : "unanswered"
  }

  const prompt = () => language.t("secondBrain.commandCentre.wake.prompt")

  const hear = async (listening: { heard: Promise<Heard>; stop: () => void }, mine: number) => {
    setState({ phase: "listening", hearing: "" })
    microphone = listening
    const off = captions()
    const heard = await listening.heard
    off?.()
    if (mine !== turn) return undefined
    microphone = undefined
    return "text" in heard ? heard.text : undefined
  }

  const exchange = async (text: string, sessionID: string | undefined, mine: number) => {
    const here = () => mine === turn
    setState({ phase: "heard", heard: text })
    const before = input.lastReplyID(sessionID)
    const thread = await input.send(`${SPOKEN_PREFIX}${text}`, sessionID)
    if (!here()) return undefined
    if (!thread) {
      await aloud(language.t("secondBrain.commandCentre.voice.notSent"), mine)
      return undefined
    }
    setState({ phase: "thinking", sessionID: thread })
    let othersMaySpeak = false
    let said: string | undefined
    const letOthersSpeak = setTimeout(() => {
      othersMaySpeak = true
      if (here() && state.phase === "thinking") setState("phase", "idle")
    }, THINKING_SHOWN_MS)
    const reply = await input.reply(thread, before, here, async (update) => {
      const lines = speechChunks(update ?? language.t("secondBrain.commandCentre.voice.working"))
      if (!here() || !lines[0]) return
      if (lines.length === 1) said = update
      await aloud(lines[0], mine)
      if (here()) setState("phase", othersMaySpeak ? "idle" : "thinking")
    })
    clearTimeout(letOthersSpeak)
    if (here() && reply && reply !== said) await aloud(reply, mine)
    return { thread, reply }
  }

  const finish = (outcome: VoiceOutcome, mine: number): VoiceOutcome => {
    if (mine !== turn) return "stopped"
    setState({ phase: "idle", heard: "", talking: false })
    return outcome
  }

  const talk = async (sessionID: string | undefined, named?: WakeHeard): Promise<VoiceOutcome> => {
    const dictation = platform.dictation
    if (!dictation) return "unanswered"
    if (await away()) {
      if (named) void dictation.cancel().catch(() => undefined)
      return "unanswered"
    }
    const mine = begin(sessionID ?? "")
    const here = () => mine === turn
    if (named?.voice) nameLoudness = named.voice
    setState("talking", true)
    const again = () => hear(listenOnce(dictation, { language: spokenLanguage(), voice: nameLoudness }), mine)

    let text = await (named ? hear(hearAfterName(dictation, named), mine) : again())
    if (!here()) return "stopped"
    if (await away()) return finish("unanswered", mine)
    if (!text && named) {
      if (named.ducked) await new Promise((resolve) => setTimeout(resolve, SOUND_RETURNS_MS))
      if (!here()) return "stopped"
      if (canStayLive()) {
        const outcome = await askLive(mine)
        if (outcome) return outcome
      }
      if (await away()) return finish("unanswered", mine)
      await aloud(prompt(), mine)
      if (!here()) return "stopped"
      if (await away()) return finish("unanswered", mine)
      text = await again()
    }
    if (text && named && canStayLive()) {
      if (await away()) return finish("unanswered", mine)
      setLive(true)
      conversation = respond(text, sessionID)
      return conversation
    }
    let thread = sessionID
    let outcome: VoiceOutcome = "unanswered"
    while (text && here()) {
      if (await away()) return finish(outcome, mine)
      const done = await exchange(text, thread, mine)
      if (!here()) return "stopped"
      if (!done) return finish("unanswered", mine)
      outcome = "answered"
      thread = done.thread
      if (!done.reply || !asksQuestion(done.reply)) break
      if (await away()) break
      text = await again()
    }
    return finish(outcome, mine)
  }

  const respond = async (text: string, sessionID: string | undefined): Promise<VoiceOutcome> => {
    if (await away()) return "unanswered"
    const mine = begin(sessionID ?? "")
    setState("talking", true)
    const done = await exchange(text, sessionID, mine)
    return finish(done ? "answered" : "unanswered", mine)
  }

  const canStayLive = () => !!platform.microphone && !!platform.dictation?.feed

  const askLive = async (mine: number): Promise<VoiceOutcome | undefined> => {
    if (await away()) {
      finish("unanswered", mine)
      return "unanswered"
    }
    setState("phase", "idle")
    setLive(true)
    await openLive()
    if (mine !== turn) return "stopped"
    if (!ear) {
      setLive(false, false)
      if (await away()) {
        finish("unanswered", mine)
        return "unanswered"
      }
      return undefined
    }
    if (await away()) {
      closeLive("paused")
      finish("unanswered", mine)
      return "unanswered"
    }
    const before = asked
    await aloud(prompt(), mine)
    if (await away()) {
      closeLive("paused")
      finish("unanswered", mine)
      return "unanswered"
    }
    if (asked === before) {
      if (mine !== turn) return "stopped"
      finish("unanswered", mine)
      if (!(await nextAsk())) {
        if (live()) setLive(false)
        return "unanswered"
      }
    }
    return conversation ?? "unanswered"
  }

  const nextAsk = async () => {
    const before = asked
    let until = Date.now() + SILENT_AFTER_MS
    while (ear && asked === before && Date.now() < until) {
      if (state.userTalking) until = Date.now() + SILENT_AFTER_MS
      await new Promise((resolve) => setTimeout(resolve, ANSWER_CHECK_MS))
    }
    return asked !== before
  }

  const threadFor = () =>
    state.sessionID && Date.now() - state.spokeAt < SAME_TALK_MS ? state.sessionID : input.thread()

  const heardUser = (text: string | undefined) => {
    utterances -= 1
    const echo = !!text && !!echoOf && isEcho(text, echoOf)
    const interrupted = state.phase === "speaking"
    if (text && !echo) {
      if (interrupted && isHush(text)) stop()
      else {
        asked += 1
        conversation = respond(text, threadFor())
      }
    }
    if (utterances <= 0) giveFloorBack()
  }

  const openLive = () => {
    const dictation = platform.dictation
    if (ear || !dictation || !platform.microphone || !canStayLive())
      return away().then((isAway) => {
        if (isAway) closeLive("paused")
      })
    if (opening?.turn === earTurn) return opening.done
    const mine = ++earTurn
    const earlier = opening?.done
    const run = async () => {
      await earlier
      if (await away()) {
        if (mine === earTurn) closeLive("paused")
        return
      }
      if (!(await available()) || mine !== earTurn) return
      void dictation.warm?.().catch(() => undefined)
      const off = captions()
      const release = () => {
        off?.()
        utterances = 0
        giveFloorBack()
      }
      const opened = await openEar({
        dictation,
        microphone: platform.microphone!,
        language: spokenLanguage,
        talking: () => state.phase === "speaking",
        away,
        onSpeech: () => {
          const speaking = state.phase === "speaking"
          echoOf = speaking || Date.now() - state.spokeAt < ECHO_FADES_MS ? saying : undefined
          utterances += 1
          setState({ userTalking: true, hearing: "" })
          if (!speaking || emptyCuts >= EMPTY_CUTS) return
          cuts += 1
          stopVoice()
        },
        onHeard: heardUser,
        onLost: () => closeLive("paused"),
      }).catch(() => undefined)
      if (!opened) {
        off?.()
        if (mine === earTurn) setState("ear", "paused")
        return
      }
      const close = () => {
        opened.close()
        release()
      }
      if (mine !== earTurn) return close()
      ear = { close }
      setState("ear", "open")
    }
    const done = run().finally(() => {
      if (opening?.turn === mine) opening = undefined
    })
    opening = { turn: mine, done }
    return done
  }

  const closeLive = (reason: Exclude<EarState, "open"> = "closed") => {
    earTurn += 1
    const open = ear
    ear = undefined
    open?.close()
    setState("ear", reason)
  }

  const converse = (named: WakeHeard, sessionID: string | undefined) => talk(sessionID, named)
  const carryOn = (sessionID: string) => talk(sessionID)

  const live = () => settings.commandCentre.current().voice === true && settings.commandCentre.current().live === true
  const setLive = (on: boolean, hush = true) => {
    settings.commandCentre.set(on ? { voice: true, live: true } : { live: false })
    if (on) return
    closeLive()
    if (hush) stop()
  }

  return {
    converse,
    carryOn,
    spokenLanguage,
    prepare: () => rememberLine(platform.speech, prompt()),
    talking: () => state.talking || state.userTalking,
    recording: () => state.phase === "listening",
    live,
    setLive: (on: boolean) => setLive(on),
    showing: () => state.talking || (state.userTalking && !!state.hearing),
    canStayLive,
    openLive,
    closeLive,
    ear: () => state.ear,
    wake: () => settings.commandCentre.current().voice === true && settings.commandCentre.current().wake === true,
    phase,
    heard: () => (phase() === "listening" ? state.hearing : state.heard),
    sessionID: () => state.sessionID,
    spokeAt: () => state.spokeAt,
    enabled: () => settings.commandCentre.current().voice === true,
    available,
    speak,
    listen,
    stop,
  }
}
