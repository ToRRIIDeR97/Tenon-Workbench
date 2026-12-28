import { useParams } from "@solidjs/router"
import { IconButtonV2 } from "@tenon/ui/v2/icon-button-v2"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import { createStore } from "solid-js/store"
import { createEffect, Index, on, onCleanup, onMount, Show } from "solid-js"
import { Portal } from "solid-js/web"
import { Icon } from "@tenon/ui/v2/icon"
import { motionDuration, prefersReducedMotion } from "@tenon/ui/v2/motion"
import { makeEventListener } from "@solid-primitives/event-listener"
import type { DictationFailure, DictationPlatform } from "@/context/platform"
import { useLanguage } from "@/context/language"
import { useSettings } from "@/context/settings"
import { useMicrophone } from "@/features/command-centre/dictation-use"
import { showToast } from "@/utils/toast"
import { dictationLanguage } from "./dictation-language"
import { mergeCaption } from "./dictation-caption"
import { captionChanges, dictationLanguageName, replaceBeforeCaret } from "./dictation-review"
import { levelReading, voiceGain, waveBars } from "./dictation-wave"
import { elapsedLabel, ghostLayer, type GhostLayer } from "./dictation-ghost"
import "./dictation.css"

const METER_BARS = 24
const LINE_METER_BARS = 7

export function dictationRow(button: Element | undefined) {
  return button?.closest<HTMLElement>("[data-dictation-row]") ?? undefined
}

function composerBox(button: HTMLElement | undefined) {
  if (dictationRow(button)?.dataset.dictationRow === "line") return undefined
  return (
    button?.closest<HTMLElement>("[data-dictation-box]") ??
    button?.closest<HTMLElement>('[data-slot="prompt-input-box"]') ??
    button?.closest<HTMLElement>('[data-component="composer-box"]:not([data-size="compact"])') ??
    undefined
  )
}

const TRANSCRIPT_PREVIEW = 300

export function PromptDictationButton(props: {
  dictation: DictationPlatform
  restoreFocus: () => void
  onSend: () => void
}) {
  const language = useLanguage()
  const settings = useSettings()
  const params = useParams()
  let thread: string | undefined
  let button: HTMLElement | undefined
  const [state, setState] = createStore({
    phase: "idle" as "idle" | "starting" | "recording" | "transcribing",
    level: 0,
    partial: "",
    language: undefined as string | undefined,
    ending: undefined as "stop" | "send" | undefined,
    row: undefined as HTMLElement | undefined,
  })
  onMount(() => void props.dictation.warm?.().catch(() => undefined))
  const offLevel = props.dictation.onLevel((rms) => setState("level", Math.min(1, rms * 4)))
  let bands: number[] | undefined
  const offBands = props.dictation.onBands?.((values) => {
    if (state.phase === "recording") bands = values
  })
  let ghost: GhostLayer | undefined
  const dropGhost = () => {
    ghost?.remove()
    ghost = undefined
  }
  onCleanup(dropGhost)
  let started = 0
  let settling = false
  const runMeter = (meter: HTMLElement) => {
    const timer = () => meter.parentElement?.querySelector<HTMLElement>('[data-slot="dictation-timer"]')
    let bars: number[] = []
    let peak = 0
    let frame = 0
    const draw = () => {
      const spans = Array.from(meter.children as HTMLCollectionOf<HTMLElement>)
      const middle = (spans.length - 1) / 2
      const count = Math.ceil(spans.length / 2)
      const gained = voiceGain(bands ?? [levelReading(state.level)], peak)
      peak = gained.peak
      bars = bands ? waveBars(gained.values, bars, count) : waveBars(undefined, bars, count, gained.values[0])
      spans.forEach((span, index) => {
        const height = bars[Math.floor(Math.abs(index - middle))] ?? 0
        span.style.transform = `scaleY(${0.14 + height * 0.86})`
      })
      const time = timer()
      if (time) time.textContent = elapsedLabel(performance.now() - started)
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    onCleanup(() => cancelAnimationFrame(frame))
  }
  const offPartial = props.dictation.onPartial?.((text) => {
    if (state.phase !== "recording") return
    setState("partial", (shown) => mergeCaption(shown, text))
    ghost?.write(state.partial)
  })
  const offLimit = props.dictation.onLimit(() => {
    if (state.phase !== "recording") return
    showToast({ description: language.t("dictation.limitReached") })
    void finish("stop")
  })
  let disposed = false
  let release: (() => void) | undefined
  createEffect(
    on(
      () => state.phase,
      (phase) => {
        if (phase !== "idle") return
        release?.()
        release = undefined
      },
    ),
  )
  onCleanup(() => release?.())
  onCleanup(() => {
    disposed = true
    offLevel()
    offBands?.()
    offPartial?.()
    offLimit()
    if (state.phase === "recording") void finish("stop")
  })

  const report = (error: DictationFailure) => {
    const known = [
      "no_model",
      "engine_unavailable",
      "engine_exited",
      "no_microphone",
      "microphone_busy",
      "microphone_lost",
      "microphone_failed",
      "transcribe_timeout",
      "already_recording",
      "transcribing",
    ]
    const key =
      error.help?.key ?? (known.includes(error.code) ? `dictation.error.${error.code}` : "dictation.error.generic")
    showToast({
      variant: "error",
      title: language.t("dictation.error.title"),
      description: language.t(key as Parameters<typeof language.t>[0]),
      actions: error.help
        ? [
            {
              label: language.t("dictation.permission.open"),
              onClick: () => void props.dictation.openPermissionSettings(),
            },
          ]
        : undefined,
    })
  }

  const review = (shown: string, inserted: string, caret: Range | undefined) => {
    const changed = captionChanges(shown, inserted)
    if (changed === 0) return
    showToast({
      title: language.t(changed === 1 ? "dictation.revised.one" : "dictation.revised.other", { count: changed }),
      actions: [
        {
          label: language.t("dictation.revised.useShown"),
          onClick: () => {
            props.restoreFocus()
            requestAnimationFrame(() => {
              const selection = window.getSelection()
              if (
                caret &&
                caret.startContainer.nodeType === Node.TEXT_NODE &&
                caret.startContainer.isConnected &&
                selection
              ) {
                selection.removeAllRanges()
                selection.addRange(caret)
              }
              const spaced = inserted.startsWith(" ") ? ` ${shown.trim()}` : shown.trim()
              if (replaceBeforeCaret(inserted, spaced)) return
              void navigator.clipboard.writeText(shown.trim())
              showToast({ description: language.t("dictation.revised.copied") })
            })
          },
        },
        { label: language.t("common.dismiss"), onClick: "dismiss" },
      ],
    })
  }

  const row = (on: boolean) => {
    const element = dictationRow(button)
    const inner = element
      ? Array.from(element.children).filter((child) => !("dictationMount" in (child as HTMLElement).dataset))
      : []
    inner.forEach((child) => child.toggleAttribute("inert", on))
    element?.toggleAttribute("data-dictating", on)
    setState("row", on ? element : undefined)
  }
  onCleanup(() => row(false))

  const finish = async (ending: "stop" | "send") => {
    if (state.phase !== "recording") return
    setState({ phase: "transcribing", level: 0, ending })
    ghost?.pause()
    const shown = state.partial
    const result = await props.dictation.stop()
    row(false)
    setState({ phase: "idle", partial: "", ending: undefined })
    bands = undefined
    const here = () => !disposed && params.id === thread
    if (result.error || !result.text || !here()) dropGhost()
    if (result.error?.code === "cancelled") return
    if (result.error) return report(result.error)
    if (!result.text) return
    if (ending === "send") dropGhost()
    if (ghost) {
      ghost.settle(result.text)
      const settle = prefersReducedMotion() ? 0 : motionDuration("long")
      settling = true
      if (settle > 0) await new Promise((done) => setTimeout(done, settle))
      settling = false
      dropGhost()
    }
    if (here())
      return insertAtCaret(result.text, props.restoreFocus, (inserted, caret) =>
        ending === "send" ? props.onSend() : review(shown, inserted, caret),
      )
    const text = result.text
    showToast({
      persistent: true,
      title: language.t("dictation.transcript.title"),
      description: text.length > TRANSCRIPT_PREVIEW ? `${text.slice(0, TRANSCRIPT_PREVIEW)}…` : text,
      actions: [
        {
          label: language.t("dictation.transcript.copy"),
          onClick: () => void navigator.clipboard.writeText(text),
        },
        { label: language.t("common.dismiss"), onClick: "dismiss" },
      ],
    })
  }

  const offError = props.dictation.onError?.((error) => {
    if (state.phase !== "recording") return
    if (error.code === "microphone_lost") {
      void finish("stop")
      return
    }
    row(false)
    dropGhost()
    setState({ phase: "idle", level: 0, partial: "", ending: undefined })
    report(error)
  })
  onCleanup(() => offError?.())

  const inComposer = (target: EventTarget | null) =>
    target === document.body ||
    (target instanceof Node && !!(composerBox(button) ?? dictationRow(button))?.contains(target))

  const toggle = async (clicks: number) => {
    if (state.phase === "starting" || settling) return
    if (state.phase === "transcribing") {
      if (clicks < 2) void props.dictation.cancel()
      return
    }
    if (state.phase === "idle") {
      thread = params.id
      const spoken = dictationLanguage(settings.dictation.language(), language.intl())
      release = useMicrophone()
      setState({ phase: "starting", partial: "", language: dictationLanguageName(spoken, language.intl()) })
      const result = await props.dictation.start({ language: spoken })
      if (disposed) {
        if (!result.error) void props.dictation.cancel()
        return
      }
      if (result.error) {
        setState({ phase: "idle", level: 0 })
        return report(result.error)
      }
      started = performance.now()
      const box = composerBox(button)
      if (box) ghost = ghostLayer(box)
      setState("phase", "recording")
      row(true)
      return
    }
    await finish("stop")
  }

  const discard = () => {
    row(false)
    setState({ phase: "idle", partial: "", level: 0, ending: undefined })
    dropGhost()
    void props.dictation.cancel()
    props.restoreFocus()
  }

  makeEventListener(
    window,
    "keydown",
    (event) => {
      if (state.phase !== "recording") return
      const sends =
        event.key === "Enter" &&
        !event.shiftKey &&
        !event.isComposing &&
        !endsWithButton(event.target) &&
        inComposer(event.target)
      if (event.key !== "Escape" && !sends) return
      event.preventDefault()
      event.stopPropagation()
      if (sends) return void finish("send")
      discard()
    },
    { capture: true },
  )

  const label = () =>
    state.phase === "transcribing"
      ? language.t("dictation.transcribing.cancel")
      : state.phase === "recording"
        ? language.t("dictation.live.stop")
        : language.t("dictation.action.dictate")
  const live = () => state.phase === "recording" || state.phase === "transcribing"
  return (
    <>
      <TooltipV2 placement="top" value={label()}>
        <IconButtonV2
          ref={(element: HTMLElement) => (button = element)}
          type="button"
          data-action="prompt-dictate"
          data-phase={state.phase}
          variant="ghost-muted"
          size="large"
          aria-label={label()}
          aria-pressed={state.phase === "recording"}
          aria-busy={state.phase === "starting" || state.phase === "transcribing"}
          state={state.phase === "recording" ? "pressed" : undefined}
          onClick={(event) => void toggle(event.detail)}
          icon={<MicIcon level={state.phase === "recording" ? state.level : undefined} />}
        />
      </TooltipV2>
      <Show when={live() && state.row} keyed>
        {(mount) => (
          <Portal mount={mount} ref={(element: HTMLElement) => (element.dataset.dictationMount = "")}>
            <DictationBar
              line={mount.dataset.dictationRow === "line"}
              finishing={state.phase === "transcribing" ? state.ending : undefined}
              partial={state.partial}
              language={state.language}
              runMeter={runMeter}
              onDiscard={discard}
              onStop={() => void finish("stop")}
              onSend={() => void finish("send")}
            />
          </Portal>
        )}
      </Show>
    </>
  )
}

function endsWithButton(target: EventTarget | null) {
  return (
    target instanceof Element && !!target.closest('[data-action="dictation-stop"], [data-action="dictation-discard"]')
  )
}

function DictationBar(props: {
  line: boolean
  finishing: "stop" | "send" | undefined
  partial: string
  language: string | undefined
  runMeter: (meter: HTMLElement) => void
  onDiscard: () => void
  onStop: () => void
  onSend: () => void
}) {
  const language = useLanguage()
  const spoken = () => props.language ?? language.t("dictation.live.detect")
  let send: HTMLButtonElement | undefined
  onMount(() => send?.focus({ preventScroll: true }))
  return (
    <div
      data-component="dictation-bar"
      data-phase={props.finishing ? "transcribing" : "recording"}
      role="group"
      aria-label={language.t("dictation.live.label")}
    >
      <button
        type="button"
        data-action="dictation-discard"
        data-slot="dictation-discard"
        aria-label={language.t("dictation.live.discard")}
        title={language.t("dictation.live.discard")}
        onClick={props.onDiscard}
      >
        <Icon name="xmark-small" size="small" />
      </button>
      <span data-slot="dictation-timer">0:00</span>
      <Show when={props.line && props.partial}>
        <span data-slot="dictation-line" dir="auto">
          {captionTail(props.partial)}
        </span>
      </Show>
      <span data-slot="dictation-meter" ref={props.runMeter} aria-hidden="true">
        <Index each={Array.from({ length: props.line ? LINE_METER_BARS : METER_BARS })}>{() => <span />}</Index>
      </span>
      <Show when={!props.line}>
        <span data-slot="dictation-live-language" title={language.t("dictation.live.language", { name: spoken() })}>
          {spoken()}
        </span>
      </Show>
      <button
        type="button"
        data-action="dictation-stop"
        data-slot="dictation-end"
        title={language.t("dictation.live.stop.hint")}
        disabled={!!props.finishing}
        onClick={props.onStop}
      >
        <Show when={props.finishing === "stop"} fallback={<StopIcon />}>
          <span data-slot="dictation-spinner" aria-hidden="true" />
        </Show>
        <span data-slot="dictation-word">
          {language.t(props.finishing === "stop" ? "dictation.live.finishing" : "dictation.live.stop")}
        </span>
      </button>
      <button
        ref={send}
        type="button"
        data-action="dictation-send"
        data-slot="dictation-end"
        data-primary=""
        title={language.t("dictation.live.send.hint")}
        disabled={!!props.finishing}
        onClick={props.onSend}
      >
        <Show when={props.finishing === "send"} fallback={<Icon name="arrow-up" size="small" />}>
          <span data-slot="dictation-spinner" aria-hidden="true" />
        </Show>
        <span data-slot="dictation-word">
          {language.t(props.finishing === "send" ? "dictation.live.sending" : "dictation.live.send")}
        </span>
      </button>
      <span class="sr-only" role="status" aria-live="polite">
        {props.finishing ? language.t("dictation.live.finishing") : language.t("dictation.live.listening")}
      </span>
    </div>
  )
}

const CAPTION_CHARS = 180

function captionTail(text: string) {
  if (text.length <= CAPTION_CHARS) return text
  const tail = text.slice(-CAPTION_CHARS)
  return `…${tail.slice(tail.indexOf(" ") + 1)}`
}

function StopIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <rect x="4" y="4" width="8" height="8" rx="2" fill="currentColor" />
    </svg>
  )
}

export function MicIcon(props: { level?: number }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
      <rect x="5.5" y="1.5" width="5" height="8.5" rx="2.5" stroke="currentColor" />
      <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2" stroke="currentColor" stroke-linecap="round" />
      <Show when={props.level !== undefined}>
        <rect
          x="6"
          y={9.5 - 7.5 * (props.level ?? 0)}
          width="4"
          height={7.5 * (props.level ?? 0)}
          rx="2"
          fill="currentColor"
          opacity="0.6"
        />
      </Show>
    </svg>
  )
}

function insertAtCaret(
  text: string,
  restoreFocus: () => void,
  inserted?: (spaced: string, caret: Range | undefined) => void,
) {
  restoreFocus()
  requestAnimationFrame(() => {
    const selection = window.getSelection()
    const node = selection?.anchorNode
    const before = node?.nodeType === Node.TEXT_NODE ? (node.textContent ?? "").slice(0, selection!.anchorOffset) : ""
    const spaced = before && !/\s$/.test(before) ? ` ${text}` : text
    const done = () => {
      const current = window.getSelection()
      inserted?.(spaced, current && current.rangeCount > 0 ? current.getRangeAt(0).cloneRange() : undefined)
    }
    if (typeof document.execCommand === "function" && document.execCommand("insertText", false, spaced)) return done()
    const target = document.activeElement
    if (!(target instanceof HTMLElement) || !target.isContentEditable || !selection?.rangeCount) return
    const range = selection.getRangeAt(0)
    range.deleteContents()
    const added = document.createTextNode(spaced)
    range.insertNode(added)
    range.setStartAfter(added)
    range.collapse(true)
    selection.removeAllRanges()
    selection.addRange(range)
    target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: spaced }))
    done()
  })
}
