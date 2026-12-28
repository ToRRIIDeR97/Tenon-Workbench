import { makeEventListener } from "@solid-primitives/event-listener"
import { useLocation, useNavigate } from "@solidjs/router"
import { createEffect, on, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { usePlatform, type ReachCard, type ReachPlatform, type WakeHeard } from "@/context/platform"
import { useServer } from "@/context/server"
import { useServerSDK } from "@/context/server-sdk"
import { useSettings } from "@/context/settings"
import { useLayout } from "@/context/layout"
import { listCommandActions } from "@/features/second-brain/client"
import { compactHarnessForServer } from "@/utils/server"
import { Persist, persisted } from "@/utils/persist"
import { sessionHref } from "@/utils/session-route"
import { showToast } from "@/utils/toast"
import { playNudgeSound, useCommandCentre, type CommandNudge } from "./command-centre"
import { CommandNudgeCard, VoiceStatus } from "./command-nudge-card"
import { asksQuestion, AWAY_SECONDS, combineHeld, dayKey, decideReach, rhythmDue, tidyDue } from "./reach-policy"
import { LiveListening } from "./live-listening"
import { BRIEF_PROMPT, createRhythm, TIDY_PROMPT, wrapPrompt } from "./rhythm"

const HELD_CHECK_MS = 15_000
const RHYTHM_CHECK_MS = 60_000
const NEWS_CARD_MS = 12_000
const QUESTION_FIRST_MS = 60_000
const TIDY_LIMIT_MS = 15 * 60_000

const spokenText = (nudge: CommandNudge) => nudge.spoken ?? nudge.summary
const asks = (nudge: CommandNudge) => asksQuestion(spokenText(nudge)) || asksQuestion(nudge.summary)

export function CommandReach() {
  const platform = usePlatform()
  const centre = useCommandCentre()
  const location = useLocation()
  return (
    <>
      <VoiceDownload />
      <LiveListening />
      <Show when={platform.wake && platform.reach}>{(_) => <NameWatch />}</Show>
      <Show when={location.pathname === "/command" && centre.voice.showing()}>
        <div class="pointer-events-none absolute inset-x-0 bottom-20 z-(--z-command-strip) flex justify-center px-4">
          <span class="flex max-w-[min(540px,100%)] rounded-[18px] bg-v2-background-bg-floating px-3.5 py-2 shadow-[var(--v2-elevation-floating)] ring-1 ring-v2-border-border-strong">
            <VoiceStatus phase={centre.voice.phase()} heard={centre.voice.heard()} />
          </span>
        </div>
      </Show>
      <Show when={platform.reach}>{(reach) => <Coordinator reach={reach()} />}</Show>
      <Show when={location.pathname === "/command" && centre.nudge()} keyed>
        {(nudge) => (
          <div class="pointer-events-none absolute inset-x-0 bottom-3 z-(--z-command-strip) flex justify-center">
            <CommandNudgeCard nudge={nudge} />
          </div>
        )}
      </Show>
    </>
  )
}

function NameWatch() {
  const platform = usePlatform()
  const { voice } = useCommandCentre()
  const wake = platform.wake!
  createEffect(
    on([() => voice.wake() && voice.ear() !== "open", voice.spokenLanguage], ([listening, language]) => {
      void wake.set({ on: listening, language }).catch(() => undefined)
      if (listening) void platform.speech?.prepare().then(voice.prepare, () => undefined)
    }),
  )
  return null
}

function VoiceDownload() {
  const language = useLanguage()
  const platform = usePlatform()
  const centre = useCommandCentre()
  const settings = useSettings()
  const [previous] = persisted(Persist.global("command.tts"), createStore({ enabled: false }))
  createEffect(() => {
    if (previous.enabled && settings.commandCentre.current().voice === undefined)
      settings.commandCentre.set({ voice: true })
  })
  createEffect(
    on(centre.voice.enabled, async (enabled) => {
      const speech = platform.speech
      if (!speech) return
      if (!enabled) return centre.voice.stop()
      const status = await speech.status().catch(() => undefined)
      if (!status?.supported || status.ready) return
      if (!status.downloading)
        showToast({
          title: language.t("secondBrain.commandCentre.voice.downloading.title"),
          description: language.t("secondBrain.commandCentre.voice.downloading.description", {
            size: Math.round(status.total / 1_000_000),
          }),
        })
      const done = await speech.prepare().catch(() => undefined)
      if (done?.ready || !centre.voice.enabled()) return
      showToast({
        variant: "error",
        title: language.t("secondBrain.commandCentre.voice.failed.title"),
        description: language.t("secondBrain.commandCentre.voice.failed.description"),
      })
    }),
  )
  return null
}

function Coordinator(props: { reach: ReachPlatform }) {
  const language = useLanguage()
  const layout = useLayout()
  const navigate = useNavigate()
  const platform = usePlatform()
  const server = useServer()
  const serverSDK = useServerSDK()
  const settings = useSettings()
  const centre = useCommandCentre()
  const { reach } = props
  const voice = centre.voice
  const rhythm = createRhythm(typeof localStorage === "undefined" ? undefined : localStorage)
  let disposed = false
  let waiting: CommandNudge[] = []
  let delivering = false
  let question: CommandNudge | undefined
  let askedAt = 0
  let card: ReachCard | undefined
  let cardTimer: ReturnType<typeof setTimeout> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let talk: string | undefined
  let tidying: { sessionID: string; askedAt: number; since: number } | undefined

  const showCard = (value: ReachCard | undefined) => {
    clearTimeout(cardTimer)
    if (!card && !value) return
    card = value
    void reach.card(value ?? null).catch(() => undefined)
  }
  const leaveSoon = (nudge: CommandNudge) => {
    if (asks(nudge)) return
    clearTimeout(cardTimer)
    cardTimer = setTimeout(() => showCard(undefined), NEWS_CARD_MS)
  }
  const endTalkSoon = () => {
    clearTimeout(cardTimer)
    cardTimer = setTimeout(() => {
      talk = undefined
      showCard(undefined)
    }, NEWS_CARD_MS)
  }
  const openTalkCard = (mine: string, onFocused?: () => void) =>
    void reach.presence().then(
      (presence) => {
        if (disposed || talk !== mine || !voice.talking()) return
        if (presence.focused) return onFocused?.()
        if (presence.screen !== "clear") return
        const phase = voice.phase()
        showCard({
          id: mine,
          summary: "",
          phase: phase === "idle" ? "message" : phase,
          canListen: false,
          heard: voice.heard() || undefined,
        })
      },
      () => undefined,
    )
  const waitForAnswer = (nudge: CommandNudge | undefined) => {
    question = nudge
    if (nudge) askedAt = Date.now()
    void reach.pending(!!nudge).catch(() => undefined)
  }

  createEffect(
    on([voice.phase, voice.heard], ([phase, heard]) => {
      if (!talk && !card && phase === "listening" && heard && voice.ear() === "open") {
        talk = `live:${Date.now()}`
        openTalkCard(talk)
      }
      if (talk && voice.ear() === "open") {
        clearTimeout(cardTimer)
        if (phase === "idle") endTalkSoon()
      }
      if (talk && card?.id === talk) {
        const said = phase === "speaking" ? centre.replyOf(voice.sessionID() || centre.latest()?.id) : undefined
        showCard({
          ...card,
          phase: phase === "idle" ? "message" : phase,
          heard: heard || undefined,
          ...(heard && said ? { summary: said } : {}),
        })
        if (phase === "idle" && voice.ear() === "open") endTalkSoon()
        return
      }
      const nudge = centre.nudge()
      if (!nudge || card?.id !== nudge.id || voice.sessionID() !== nudge.sessionID) return
      showCard({ ...card, phase: phase === "idle" ? "message" : phase, heard: heard || undefined })
      if (phase === "idle") leaveSoon(nudge)
    }),
  )

  const settle = (nudge: CommandNudge) => {
    if (centre.nudge()?.id === nudge.id) centre.dismissNudge()
    else showCard(undefined)
  }

  const listen = async (nudge: CommandNudge) => {
    waitForAnswer(undefined)
    const outcome = await voice.listen(nudge.sessionID)
    if (outcome === "answered") return settle(nudge)
    if (outcome === "unanswered" && centre.nudge()?.id === nudge.id) waitForAnswer(nudge)
  }

  const converse = async (named: WakeHeard) => {
    if (centre.nudge()) centre.dismissNudge()
    waitForAnswer(undefined)
    const mine = `wake:${Date.now()}`
    talk = mine
    openTalkCard(mine, () => centre.requestStrip("open"))
    const outcome = await voice.converse(named, centre.latest()?.id)
    if (talk !== mine) return
    if (outcome === "unanswered") centre.requestStrip("close")
    if (outcome === "stopped" && voice.live()) return
    if (card?.id !== mine) {
      talk = undefined
      return
    }
    if (outcome !== "answered") {
      talk = undefined
      return showCard(undefined)
    }
    endTalkSoon()
  }
  if (platform.wake) onCleanup(platform.wake.onHeard((named) => void converse(named)))

  const deliver = async () => {
    if (delivering || disposed || waiting.length === 0) return
    if (voice.phase() !== "idle") return
    const questionFirst = !!question && Date.now() - askedAt < QUESTION_FIRST_MS
    if (questionFirst && waiting.every((nudge) => nudge.urgency === "info" && !asks(nudge))) return
    delivering = true
    let taken = false
    try {
      const presence = await reach.presence()
      const held = combineHeld(waiting)
      if (!held || disposed || voice.phase() !== "idle") return
      const nudge = { ...held.first, ...(held.rest ? { rest: held.rest } : {}) }
      const now = Date.now()
      const decision = decideReach({
        message: { urgency: nudge.urgency, asks: asks(nudge), brief: nudge.brief === true },
        presence,
        hour: new Date(now).getHours(),
        sentToday: rhythm.sentToday(now),
        voice: voice.enabled(),
      })
      if (decision.when === "held") return
      waiting = []
      taken = true
      waitForAnswer(undefined)
      centre.showNudge(nudge)
      if (decision.sound || decision.speak || decision.surface === "card") rhythm.countSent(now)
      const canAnswer = decision.listen !== "no" && (await voice.available())
      if (decision.surface === "card") {
        const text = nudge.rest
          ? `${nudge.summary} ${language.t("secondBrain.commandCentre.reach.more", { count: nudge.rest })}`
          : nudge.summary
        showCard({ id: nudge.id, summary: text, phase: "message", canListen: canAnswer })
        leaveSoon(nudge)
      } else showCard(undefined)
      if (decision.sound) await playNudgeSound(settings, nudge.urgency)
      if (canAnswer) waitForAnswer(nudge)
      if (!decision.speak) return
      const finished = await voice.speak(spokenText(nudge), nudge.sessionID)
      if (finished && canAnswer && decision.listen === "auto" && centre.nudge()?.id === nudge.id) await listen(nudge)
    } catch {
      return
    } finally {
      delivering = false
      if (!disposed && taken && waiting.length > 0) retry = setTimeout(() => void deliver(), 1_000)
    }
  }

  onCleanup(
    centre.onNudge((nudge) => {
      void reach.claim(nudge.id).then(
        (mine) => {
          if (disposed) return
          if (!mine) return centre.showNudge(nudge)
          waiting = [...waiting, nudge]
          void deliver()
        },
        () => centre.showNudge(nudge),
      )
    }),
  )

  createEffect(
    on(
      () => centre.nudge()?.id,
      (id, before) => {
        if (id || !before) return
        waitForAnswer(undefined)
        showCard(undefined)
        if (voice.phase() !== "heard" && !voice.talking()) voice.stop()
      },
    ),
  )

  onCleanup(reach.onAnswerKey(() => question && void listen(question)))
  onCleanup(
    reach.onCardAction(({ id, action }) => {
      if (id === talk) {
        const sessionID = voice.sessionID() || centre.latest()?.id
        clearTimeout(cardTimer)
        card = undefined
        talk = undefined
        if (action === "dismiss") voice.stop()
        if (action === "open") navigate(sessionID ? sessionHref(server.key, sessionID) : "/command")
        return
      }
      const nudge = centre.nudge()
      if (!nudge || nudge.id !== id) return
      if (action === "listen") return void listen(nudge)
      clearTimeout(cardTimer)
      card = undefined
      centre.dismissNudge()
      if (action === "open") navigate(sessionHref(server.key, nudge.sessionID))
    }),
  )
  makeEventListener(window, "focus", () => showCard(undefined))

  const workingOn = (sessionID: string) => centre.working(sessionID) || centre.sending()

  const tidy = async (idleSeconds: number) => {
    if (tidying) {
      const current = tidying
      if (Date.now() - current.since > TIDY_LIMIT_MS) return void (tidying = undefined)
      if (workingOn(current.sessionID) || !centre.repliedSince(current.sessionID, current.since)) return
      tidying = undefined
      if (idleSeconds < AWAY_SECONDS || centre.askedAt(current.sessionID) !== current.askedAt) return
      await compactHarnessForServer({ server: serverSDK().server.http, fetch: platform.fetch }, current.sessionID)
      return
    }
    const sessionID = centre.latest()?.id
    const askedAt = centre.askedAt(sessionID)
    if (!sessionID || askedAt === undefined) return
    const { tidied, lastTidyAt } = rhythm.read()
    const due = tidyDue({
      now: Date.now(),
      idleSeconds,
      askedAt,
      tidiedAt: tidied?.[sessionID],
      lastTidyAt,
      working: workingOn(sessionID),
    })
    if (!due) return
    if (centre.waitingOn(sessionID) || !(await reach.claim(`tidy:${sessionID}:${askedAt}`))) return
    const since = Date.now()
    if (!(await centre.send(TIDY_PROMPT, sessionID))) return centre.clearError()
    rhythm.markTidied(sessionID, askedAt, since)
    tidying = { sessionID, askedAt, since }
  }

  const greet = async (idleSeconds: number) => {
    const sessionID = centre.latest()?.id
    const now = Date.now()
    const record = rhythm.read()
    const due = rhythmDue({ now, idleSeconds, ...record })
    if (!due || !sessionID || tidying || workingOn(sessionID) || centre.waitingOn(sessionID)) return
    if (!(await reach.claim(`${due}:${dayKey(now)}:${new Date(now).getHours()}`))) return
    const workspace = layout.home.workspace()
    const midnight = new Date(now).setHours(0, 0, 0, 0)
    const actions =
      due === "wrap" && workspace
        ? await listCommandActions(
            { server: serverSDK().server, fetch: platform.fetch, target: { directory: workspace } },
            midnight,
          ).catch(() => [])
        : []
    if (!(await centre.send(due === "brief" ? BRIEF_PROMPT : wrapPrompt(actions), sessionID)))
      return centre.clearError()
    rhythm.write(due === "brief" ? { briefedOn: dayKey(now) } : { wrappedOn: dayKey(now) })
  }

  let checking = false
  const check = async () => {
    if (checking || disposed) return
    checking = true
    try {
      const asked = centre.askedAt(centre.latest()?.id)
      if (asked !== undefined && asked > (rhythm.read().usedAt ?? 0)) rhythm.write({ usedAt: asked })
      const idleSeconds = await reach.idle()
      await tidy(idleSeconds)
      await greet(idleSeconds)
    } catch {
      return
    } finally {
      checking = false
    }
  }

  const heldTimer = setInterval(() => {
    if (waiting.length === 0) return
    void reach.idle().then(
      (idle) => idle < AWAY_SECONDS && void deliver(),
      () => undefined,
    )
  }, HELD_CHECK_MS)
  const rhythmTimer = setInterval(() => void check(), RHYTHM_CHECK_MS)
  const firstCheck = setTimeout(() => void check(), 20_000)
  onCleanup(() => {
    disposed = true
    clearInterval(heldTimer)
    clearInterval(rhythmTimer)
    clearTimeout(firstCheck)
    clearTimeout(retry)
    voice.stop()
    waitForAnswer(undefined)
    showCard(undefined)
  })
  return null
}
