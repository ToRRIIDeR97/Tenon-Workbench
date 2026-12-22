import { useNavigate } from "@solidjs/router"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Icon } from "@tenon/ui/v2/icon"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import { makeEventListener } from "@solid-primitives/event-listener"
import { Markdown } from "@tenon/session-ui/markdown"
import { createEffect, createMemo, For, on, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { ComposerModelPill, createComposerHarness } from "@/components/prompt-input/composer-harness"
import { PromptDictationButton } from "@/components/prompt-input/dictation-button"
import { formatKeybind, useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useSettings } from "@/context/settings"
import { Persist, persisted } from "@/utils/persist"
import { useCommandCentre } from "./command-centre"
import { commandStripAnchor } from "./command-strip-anchor"
import { runsOnLabel } from "./command-strip-target"
import { speakReply, stopSpeech, ttsSupported } from "./command-tts"

export function CommandStrip() {
  const language = useLanguage()
  const navigate = useNavigate()
  const command = useCommand()
  const centre = useCommandCentre()
  const platform = usePlatform()
  const settings = useSettings()
  const [ttsPref, setTtsPref] = persisted(Persist.global("command.tts"), createStore({ enabled: false }))
  const [state, setState] = createStore({
    open: false,
    expanded: false,
    draft: "",
    speaking: false,
  })

  const target = createMemo(() => centre.latest())
  const targetID = createMemo(() => target()?.id)
  const history = createMemo(() => centre.messages(targetID()))
  const working = createMemo(() => centre.working(targetID()))
  const nudge = () => centre.nudge()

  const harness = createComposerHarness({
    scope: "command",
    directory: () => centre.directory() ?? "",
    initial: () => {
      const current = settings.commandCentre.current()
      return current.harnessID
        ? { harnessID: current.harnessID, model: current.modelID ? { id: current.modelID } : undefined }
        : undefined
    },
  })

  const runsOn = createMemo(() => {
    const thread = target()
    if (!thread) return ""
    return runsOnLabel({
      harnessID: thread.session.harnessInstanceID ?? "",
      harnessModel: thread.session.harnessModel,
      defaultModel: settings.commandCentre.current().modelID,
      instances: harness.controller.instances(),
    })
  })

  const shortcut = () => formatKeybind("mod+j")

  let input: HTMLTextAreaElement | undefined
  let card: HTMLDivElement | undefined
  let stream: HTMLDivElement | undefined
  let returnFocus: HTMLElement | undefined
  let spokenMessageID: string | undefined
  let spokenNudgeID: string | undefined

  const stopSpeaking = () => {
    stopSpeech()
    setState("speaking", false)
  }

  onCleanup(stopSpeaking)

  const speakText = (text: string) => {
    if (!ttsPref.enabled || !ttsSupported()) return
    const started = speakReply(text, () => setState("speaking", false))
    setState("speaking", started)
  }

  const lastDoneAssistant = createMemo(() => {
    const last = history().findLast((message) => message.role === "assistant" && message.done && !!message.text.trim())
    return last ? { id: last.id, text: last.text } : undefined
  })

  createEffect(
    on(
      lastDoneAssistant,
      (reply, previous) => {
        if (!reply || !previous || reply.id === previous.id) return
        if (reply.id === spokenMessageID) return
        spokenMessageID = reply.id
        if (state.open && ttsPref.enabled) speakText(reply.text)
      },
      { defer: true },
    ),
  )

  createEffect(
    on(nudge, (active) => {
      if (!active || active.id === spokenNudgeID) return
      spokenNudgeID = active.id
      if (ttsPref.enabled) speakText(active.summary)
    }),
  )

  const toggleTts = () => {
    const next = !ttsPref.enabled
    setTtsPref("enabled", next)
    if (!next) stopSpeaking()
  }

  const scrollStream = () => {
    if (!stream) return
    stream.scrollTop = stream.scrollHeight
  }

  const openPopover = (expand?: boolean) => {
    const hasNudge = !!nudge()
    const shouldExpand = expand ?? (hasNudge || working())
    if (hasNudge) centre.dismissNudge()
    setState({ open: true, expanded: shouldExpand })
    const id = targetID()
    if (id) centre.sync(id)
  }

  const closePopover = () => {
    stopSpeaking()
    setState("open", false)
  }

  const toggle = () => {
    if (state.open) closePopover()
    else openPopover()
  }

  command.register("command-strip", () => [
    {
      id: "commandCentre.strip.toggle",
      title: language.t("secondBrain.commandCentre.strip.toggle"),
      category: language.t("command.category.view"),
      keybind: "mod+j",
      onSelect: toggle,
    },
  ])

  createEffect(() => {
    if (state.open) {
      centre.clearError()
      if (!card?.contains(document.activeElement)) returnFocus = document.activeElement as HTMLElement | undefined
      queueMicrotask(() => {
        input?.focus()
        if (state.expanded) scrollStream()
      })
      return
    }
    if (document.activeElement !== document.body && !card?.contains(document.activeElement)) return
    const restore = returnFocus?.isConnected ? returnFocus : undefined
    returnFocus = undefined
    if (restore) restore.focus()
    else (document.activeElement as HTMLElement | null)?.blur()
  })

  createEffect(
    on(
      () => [state.open, state.expanded, history().length, history().at(-1)?.text] as const,
      ([open, expanded]) => {
        if (open && expanded) queueMicrotask(scrollStream)
      },
    ),
  )

  makeEventListener(window, "keydown", (event) => {
    if (event.key !== "Escape" || !state.open || event.defaultPrevented) return
    event.preventDefault()
    closePopover()
  })

  const canSend = () =>
    !!centre.directory() && !!state.draft.trim() && !centre.sending() && (!!targetID() || !harness.waiting())

  const submit = async () => {
    const text = state.draft.trim()
    if (!text || !canSend()) return
    stopSpeaking()
    setState({ draft: "", expanded: true })
    const id = targetID()
    const sent = await centre.send(
      text,
      id,
      id
        ? undefined
        : { harnessID: harness.harnessID(), harnessModel: harness.harnessModel(), model: harness.builtInModel() },
    )
    if (!sent) setState("draft", text)
    queueMicrotask(() => {
      scrollStream()
      input?.focus()
    })
  }

  const openDashboard = () => {
    closePopover()
    navigate("/command")
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault()
      void submit()
    }
  }

  const urgencyDotClass = (urgency: "info" | "attention" | "error") => {
    if (urgency === "error") return "bg-v2-state-fill-danger"
    if (urgency === "attention") return "bg-v2-state-fill-warning"
    return "bg-v2-icon-icon-accent running-pulse"
  }

  const centerLeft = () => {
    const anchor = commandStripAnchor()
    return anchor ? `${anchor.center}px` : "50%"
  }

  const cardWidth = () => {
    const anchor = commandStripAnchor()
    return anchor ? `${Math.min(540, Math.max(300, anchor.span))}px` : "min(540px, calc(100% - 32px))"
  }

  return (
    <div
      data-command-strip
      data-state={state.open ? "open" : "closed"}
      class="pointer-events-none absolute inset-0 z-(--z-command-strip)"
    >
      <div
        style={{ left: centerLeft() }}
        classList={{
          "absolute bottom-1 flex -translate-x-1/2 flex-col items-center gap-2 transition-opacity motion-reduce:duration-0": true,
          "opacity-0 duration-short ease-standard": state.open,
          "pointer-events-auto opacity-100 duration-medium ease-standard": !state.open,
        }}
        aria-hidden={state.open ? true : undefined}
      >
        <Show when={nudge()} keyed>
          {(active) => (
            <div
              data-slot="command-nudge"
              data-urgency={active.urgency}
              role="status"
              class="flex max-w-[min(380px,calc(100vw-32px))] items-start gap-2 rounded-[18px] bg-v2-background-bg-floating py-2.5 pl-3.5 pr-2 shadow-[var(--v2-elevation-floating)] ring-1 ring-v2-border-border-strong"
            >
              <button
                type="button"
                class="flex min-w-0 flex-1 items-start gap-2 text-left outline-none focus-visible:rounded-[10px] focus-visible:ring-2 focus-visible:ring-v2-border-border-focus"
                onClick={() => openPopover(true)}
              >
                <span class={`mt-1.5 size-2 shrink-0 rounded-full ${urgencyDotClass(active.urgency)}`} />
                <span class="min-w-0 flex-1 text-[13px] leading-[18px] text-v2-text-text-base">{active.summary}</span>
              </button>
              <button
                type="button"
                data-action="command-nudge-dismiss"
                aria-label={language.t("secondBrain.commandCentre.strip.dismissNudge")}
                class="flex size-6 shrink-0 items-center justify-center rounded-full text-v2-text-text-muted transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus"
                onClick={() => centre.dismissNudge()}
              >
                <Icon name="close" size="small" />
              </button>
            </div>
          )}
        </Show>

        <button
          type="button"
          data-slot="command-trigger-slit"
          tabIndex={state.open ? -1 : undefined}
          aria-label={language.t("secondBrain.commandCentre.strip.open")}
          aria-keyshortcuts="Control+J Meta+J"
          title={language.t("secondBrain.commandCentre.strip.openShortcut", { shortcut: shortcut() })}
          class="group flex h-5 min-w-20 items-center justify-center rounded-full px-2 outline-none focus-visible:ring-2 focus-visible:ring-v2-border-border-focus"
          onClick={() => openPopover()}
        >
          <span
            classList={{
              "inline-flex items-center justify-center gap-1.5 overflow-hidden whitespace-nowrap rounded-full transition-[width,height,background-color,box-shadow,padding,color] duration-medium ease-emphasized-decelerate motion-reduce:transition-none": true,
              "h-1 w-14 bg-v2-icon-icon-accent shadow-[0_0_10px_var(--v2-icon-icon-accent)]": working(),
              "h-1 w-12 bg-v2-border-border-strong": !working(),
              "group-hover:h-7 group-hover:w-36 group-hover:bg-v2-background-bg-floating group-hover:px-3 group-hover:text-v2-text-text-base group-hover:shadow-[var(--v2-elevation-floating)] group-hover:ring-1 group-hover:ring-v2-border-border-strong group-focus-visible:h-7 group-focus-visible:w-36 group-focus-visible:bg-v2-background-bg-floating group-focus-visible:px-3 group-focus-visible:text-v2-text-text-base group-focus-visible:shadow-[var(--v2-elevation-floating)] group-focus-visible:ring-1 group-focus-visible:ring-v2-border-border-strong": true,
            }}
          >
            <span class="inline-flex items-center gap-1.5 text-[11.5px] [font-weight:500] opacity-0 transition-opacity duration-short ease-standard group-hover:opacity-100 group-focus-visible:opacity-100">
              <Show
                when={working()}
                fallback={<Icon name="command-centre" size="small" class="text-v2-text-text-muted" />}
              >
                <span aria-hidden="true" class="size-1.5 shrink-0 rounded-full bg-v2-icon-icon-accent running-pulse" />
              </Show>
              <span>{language.t("secondBrain.commandCentre.strip.chip")}</span>
              <kbd class="rounded-[5px] bg-v2-background-bg-layer-02 px-1 py-0.5 font-sans text-[10.5px] leading-none text-v2-text-text-muted">
                {shortcut()}
              </kbd>
            </span>
          </span>
        </button>
      </div>

      <div
        data-slot="command-strip-backdrop"
        classList={{
          "fixed inset-0 transition-opacity motion-reduce:duration-0": true,
          "pointer-events-auto opacity-100 duration-short ease-standard": state.open,
          "pointer-events-none opacity-0 duration-exit-small ease-exit": !state.open,
        }}
        onClick={closePopover}
      />

      <div
        data-command-strip-card
        ref={card}
        inert={state.open ? undefined : true}
        style={{ left: centerLeft(), width: cardWidth() }}
        classList={{
          "absolute bottom-3 -translate-x-1/2 origin-bottom motion-reduce:duration-0": true,
          "pointer-events-auto translate-y-0 scale-100 opacity-100 transition-[opacity,translate,scale] duration-medium ease-emphasized-decelerate":
            state.open,
          "invisible translate-y-3 scale-[0.97] opacity-0 transition-[opacity,translate,scale,visibility] duration-exit-small ease-exit":
            !state.open,
        }}
      >
        <div
          role="dialog"
          aria-label={language.t("secondBrain.commandCentre.strip.title")}
          class="flex flex-col overflow-hidden rounded-[24px] bg-v2-background-bg-floating shadow-[var(--v2-elevation-floating)] ring-1 ring-v2-border-border-strong"
        >
          <Show when={state.expanded}>
            <div data-slot="command-bar-drawer" class="flex flex-col border-b border-v2-border-border-muted">
              <div class="flex items-center justify-between gap-2 border-b border-v2-border-border-muted px-3 py-1.5">
                <div class="flex min-w-0 items-center gap-2">
                  <Show when={target()} fallback={<ComposerModelPill harness={harness} />}>
                    <span
                      data-slot="command-card-runs-on"
                      title={language.t("secondBrain.commandCentre.strip.runsOn", { name: runsOn() })}
                      class="max-w-56 truncate px-1 type-meta text-v2-text-text-muted"
                    >
                      {runsOn()}
                    </span>
                  </Show>
                  <Show when={state.speaking}>
                    <span
                      data-slot="command-bar-speaking"
                      class="inline-flex items-center gap-1 rounded-full bg-v2-background-bg-accent-soft px-2 py-0.5 text-[11px] [font-weight:500] text-v2-text-text-accent"
                    >
                      <span class="size-1.5 rounded-full bg-v2-icon-icon-accent running-pulse" />
                      {language.t("secondBrain.commandCentre.strip.speaking")}
                    </span>
                  </Show>
                  <Show when={centre.lastWriteOf(targetID())} keyed>
                    {(write) => (
                      <Show
                        when={write.undoState === "idle" || write.undoState === "pending"}
                        fallback={
                          <span class="shrink-0 type-meta text-v2-text-text-muted" role="status">
                            {language.t(
                              write.undoState === "undone"
                                ? "secondBrain.agentWrites.undone"
                                : write.undoState === "changed"
                                  ? "secondBrain.agentWrites.changed"
                                  : "secondBrain.agentWrites.undoFailed",
                            )}
                          </span>
                        }
                      >
                        <ButtonV2
                          size="small"
                          variant="ghost-muted"
                          data-action="command-strip-undo"
                          disabled={write.undoState === "pending"}
                          onClick={() => void centre.undo(write.id)}
                        >
                          {language.t("secondBrain.agentWrites.undo")}
                        </ButtonV2>
                      </Show>
                    )}
                  </Show>
                </div>

                <ButtonV2
                  size="small"
                  variant="ghost-muted"
                  data-action="command-bar-dashboard"
                  onClick={openDashboard}
                >
                  {language.t("secondBrain.commandCentre.strip.dashboard")}
                </ButtonV2>
              </div>

              <div
                ref={stream}
                data-slot="command-bar-history-list"
                class="flex max-h-[340px] flex-col gap-3 overflow-y-auto px-4 py-3"
              >
                <div class="flex items-center gap-2.5 text-center type-meta text-v2-text-text-faint">
                  <span class="h-px flex-1 bg-v2-border-border-muted" />
                  <span>{language.t("secondBrain.commandCentre.strip.memoryHint")}</span>
                  <span class="h-px flex-1 bg-v2-border-border-muted" />
                </div>

                <Show
                  when={history().length > 0}
                  fallback={
                    <p class="m-0 py-2 text-center text-[13px] leading-5 text-v2-text-text-muted">
                      {language.t("secondBrain.commandCentre.strip.empty")}
                    </p>
                  }
                >
                  <For each={history()}>
                    {(message) => (
                      <Show
                        when={message.role === "user"}
                        fallback={
                          <div
                            data-slot="command-bar-reply"
                            class="self-start text-[13px] leading-[21px] text-v2-text-text-base [&_li]:my-0 [&_li>p]:my-0 [&_ol]:my-1 [&_p]:my-1 [&_ul]:my-1 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
                          >
                            <Show
                              when={message.text.trim()}
                              fallback={
                                <span class="text-v2-text-text-muted">
                                  {language.t("secondBrain.commandCentre.working")}
                                </span>
                              }
                            >
                              <Markdown text={message.text} class="text-[13px]" />
                            </Show>
                          </div>
                        }
                      >
                        <div
                          data-slot="command-bar-ask"
                          class="max-w-[85%] self-end rounded-[16px] rounded-br-[6px] bg-v2-background-bg-layer-02 px-3 py-2 text-[13px] leading-5 text-v2-text-text-base"
                        >
                          {message.text}
                        </div>
                      </Show>
                    )}
                  </For>
                </Show>

                <Show when={centre.error()}>
                  <p class="m-0 text-[12px] leading-4 text-v2-state-fg-danger">{centre.error()}</p>
                </Show>
              </div>
            </div>
          </Show>

          <div class="flex items-center gap-1.5 py-2 pl-4 pr-2">
            <Show
              when={working() || centre.sending() || state.speaking}
              fallback={<Icon name="command-centre" size="small" class="shrink-0 text-v2-text-text-muted" />}
            >
              <span aria-hidden="true" class="size-2 shrink-0 rounded-full bg-v2-icon-icon-accent running-pulse" />
            </Show>
            <textarea
              ref={input}
              rows={1}
              data-slot="command-bar-input"
              aria-label={language.t("secondBrain.commandCentre.composer.label")}
              placeholder={language.t("secondBrain.commandCentre.strip.placeholder")}
              disabled={!centre.directory()}
              value={state.draft}
              onInput={(event) => setState("draft", event.currentTarget.value)}
              onKeyDown={handleKeyDown}
              class="max-h-28 min-h-[24px] flex-1 resize-none border-none bg-transparent py-0.5 text-[14px] leading-6 text-v2-text-text-base outline-none placeholder:text-v2-text-text-faint disabled:opacity-50"
            />
            <Show when={platform.dictation}>
              {(dictation) => <PromptDictationButton dictation={dictation()} restoreFocus={() => input?.focus()} />}
            </Show>
            <Show when={ttsSupported()}>
              <TooltipV2
                placement="top"
                value={language.t(
                  ttsPref.enabled ? "secondBrain.commandCentre.strip.ttsOn" : "secondBrain.commandCentre.strip.ttsOff",
                )}
              >
                <button
                  type="button"
                  data-action="command-bar-tts"
                  aria-pressed={ttsPref.enabled}
                  aria-label={language.t(
                    ttsPref.enabled
                      ? "secondBrain.commandCentre.strip.ttsOn"
                      : "secondBrain.commandCentre.strip.ttsOff",
                  )}
                  onClick={toggleTts}
                  classList={{
                    "flex size-7 shrink-0 items-center justify-center rounded-full transition-colors duration-short ease-standard focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus": true,
                    "bg-v2-background-bg-accent-soft text-v2-text-text-accent": ttsPref.enabled,
                    "text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base":
                      !ttsPref.enabled,
                  }}
                >
                  <Icon name={ttsPref.enabled ? "volume" : "volume-off"} size="small" />
                </button>
              </TooltipV2>
            </Show>
            <ButtonV2
              size="small"
              variant="ghost-muted"
              data-action="command-bar-history"
              aria-expanded={state.expanded}
              onClick={() => setState("expanded", (expanded) => !expanded)}
            >
              {language.t(
                state.expanded
                  ? "secondBrain.commandCentre.strip.hideHistory"
                  : "secondBrain.commandCentre.strip.history",
              )}
            </ButtonV2>
            <button
              type="button"
              data-action="command-bar-send"
              aria-label={language.t("secondBrain.commandCentre.composer.send")}
              disabled={!canSend()}
              onClick={() => void submit()}
              class="flex size-8 shrink-0 items-center justify-center rounded-full bg-v2-background-bg-accent text-white transition-opacity duration-short ease-standard hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus disabled:opacity-40"
            >
              <Icon name="arrow-up" size="small" />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
