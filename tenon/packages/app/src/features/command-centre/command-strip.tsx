import { useLocation, useNavigate } from "@solidjs/router"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Icon } from "@tenon/ui/v2/icon"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import { makeEventListener } from "@solid-primitives/event-listener"
import { Harness } from "@tenon/schema/harness"
import { Markdown } from "@tenon/session-ui/markdown"
import { createEffect, createMemo, For, on, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { ComposerModelPill, createComposerHarness } from "@/components/prompt-input/composer-harness"
import { MicIcon, PromptDictationButton } from "@/components/prompt-input/dictation-button"
import { formatKeybind, useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useSettings } from "@/context/settings"
import { defaultCommandModel, modelChoice, useCommandCentre } from "./command-centre"
import { commandStripAnchor } from "./command-strip-anchor"
import { CommandSetupPill } from "./command-setup-pill"
import { createThreadHarness, rememberBuiltInModel } from "./thread-harness"
import { CommandNudgeCard, VoiceStatus } from "./command-nudge-card"
import { LivePill } from "./live-pill"
import { createWakeStatus } from "./wake-status"
import { asksQuestion, AWAY_SECONDS, canCarryOn } from "./reach-policy"

const JUST_SPOKEN_MS = 60_000

export function CommandStrip() {
  const language = useLanguage()
  const location = useLocation()
  const navigate = useNavigate()
  const command = useCommand()
  const centre = useCommandCentre()
  const platform = usePlatform()
  const settings = useSettings()
  const [state, setState] = createStore({
    open: false,
    used: false,
    expanded: false,
    draft: "",
  })

  const target = createMemo(() => centre.latest())
  const targetID = createMemo(() => target()?.id)
  const history = createMemo(() => centre.messages(targetID()))
  const working = createMemo(() => centre.working(targetID()))
  const nudge = () => centre.nudge()

  const threadHarness = createThreadHarness({ thread: target, working })
  const harness = createComposerHarness({
    scope: "command",
    bound: threadHarness.bound,
    directory: () => centre.directory() ?? "",
    builtIn: {
      prefer: () => {
        const current = settings.commandCentre.current()
        const saved = current.harnessID === Harness.OpenCode ? modelChoice(current.modelID) : undefined
        return saved ?? centre.modelOf(targetID())
      },
      pick: (model) => rememberBuiltInModel(settings, model),
    },
    initial: () => {
      const current = settings.commandCentre.current()
      return current.harnessID ? { harnessID: current.harnessID, model: defaultCommandModel(current) } : undefined
    },
  })

  const shortcut = () => formatKeybind("mod+j")

  let input: HTMLTextAreaElement | undefined
  let card: HTMLDivElement | undefined
  let stream: HTMLDivElement | undefined
  let returnFocus: HTMLElement | undefined
  let spokenMessageID: string | undefined
  let spokenNudgeID: string | undefined

  const voice = centre.voice
  const wakeStatus = createWakeStatus(platform.wake)
  const microphoneLabel = () =>
    language.t(
      voice.ear() === "open" ? "secondBrain.commandCentre.live.listening" : "secondBrain.commandCentre.wake.on",
    )
  const reading = () => !!targetID() && location.pathname.endsWith(`/session/${targetID()}`)
  const inView = () => state.open || reading()
  const speaking = () => voice.phase() === "speaking" && voice.sessionID() === targetID()
  const inConversation = () => voice.phase() !== "idle" && voice.sessionID() === targetID()
  const conversing = () => voice.showing() || (inConversation() && voice.phase() !== "listening")
  const stopSpeaking = () => inConversation() && voice.stop()

  onCleanup(stopSpeaking)

  const speakText = async (text: string, sessionID: string) => {
    const idle = await platform.reach?.idle().catch(() => 0)
    if (idle !== undefined && idle >= AWAY_SECONDS) return
    const finished = await voice.speak(text, sessionID)
    if (!finished || voice.ear() === "open" || !inView() || state.draft.trim() || !asksQuestion(text)) return
    const presence = await platform.reach?.presence().catch(() => undefined)
    if (presence && canCarryOn(presence) && inView()) await voice.carryOn(sessionID)
  }

  const lastDoneAssistant = createMemo(() => {
    const last = history().findLast((message) => message.role === "assistant" && message.done && !!message.text.trim())
    return last ? { id: last.id, text: centre.spokenAnswer(last.id) } : undefined
  })

  createEffect(
    on(
      lastDoneAssistant,
      (reply, previous) => {
        if (!reply || !previous || reply.id === previous.id) return
        if (reply.id === spokenMessageID) return
        spokenMessageID = reply.id
        const id = targetID()
        const justSpoken = voice.sessionID() === id && Date.now() - voice.spokeAt() < JUST_SPOKEN_MS
        if (id && inView() && voice.live() && !voice.talking() && voice.phase() === "idle" && !justSpoken)
          void speakText(reply.text, id)
      },
      { defer: true },
    ),
  )

  createEffect(
    on(nudge, (active) => {
      if (!active || active.id === spokenNudgeID) return
      spokenNudgeID = active.id
      if (!platform.reach && voice.enabled()) void voice.speak(active.spoken ?? active.summary, active.sessionID)
    }),
  )

  const scrollStream = () => {
    if (!stream) return
    stream.scrollTop = stream.scrollHeight
  }

  const openPopover = (expand?: boolean) => {
    const hasNudge = !!nudge()
    const shouldExpand = expand ?? (hasNudge || working())
    if (hasNudge) centre.dismissNudge()
    setState({ open: true, used: true, expanded: shouldExpand })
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

  createEffect(
    on(centre.stripRequest, (request) => {
      if (request === "open" && !state.open && !reading()) openPopover(true)
      if (request === "close" && state.open && !state.draft.trim()) closePopover()
    }),
  )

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
    if (reading() && !state.open && inConversation() && (event.key === "Escape" || event.key.length === 1)) {
      if (event.key === "Escape") event.preventDefault()
      return stopSpeaking()
    }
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
    await threadHarness.settled()
    const sent = await centre.send(text, id, {
      harnessID: harness.harnessID(),
      harnessModel: harness.harnessModel(),
      model: harness.builtInModel(),
    })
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
          {(active) => <CommandNudgeCard nudge={active} onOpen={() => openPopover(true)} />}
        </Show>

        <Show when={!state.open && !nudge() && voice.live() && conversing()}>
          <span
            data-slot="command-live-words"
            class="flex max-w-[min(540px,calc(100vw-32px))] rounded-[18px] bg-v2-background-bg-floating px-3.5 py-2 shadow-[var(--v2-elevation-floating)] ring-1 ring-v2-border-border-strong"
          >
            <VoiceStatus phase={voice.phase()} heard={voice.heard()} />
          </span>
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
          <Show when={voice.ear() === "open" || wakeStatus()?.state === "listening"}>
            <span
              data-slot="wake-listening"
              title={microphoneLabel()}
              class="order-last ml-1.5 text-v2-icon-icon-muted [&_svg]:size-3"
            >
              <MicIcon />
              <span class="sr-only">{microphoneLabel()}</span>
            </span>
          </Show>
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
          data-dictation-box
          role="dialog"
          aria-label={language.t("secondBrain.commandCentre.strip.title")}
          class="flex flex-col overflow-hidden rounded-[24px] bg-v2-background-bg-floating shadow-[var(--v2-elevation-floating)] ring-1 ring-v2-border-border-strong"
        >
          <Show when={state.expanded}>
            <div data-slot="command-bar-drawer" class="flex flex-col border-b border-v2-border-border-muted">
              <div class="flex items-center justify-between gap-2 border-b border-v2-border-border-muted px-3 py-1.5">
                <div class="flex min-w-0 items-center gap-2">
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

          <Show when={state.open && conversing()}>
            <div data-slot="command-bar-voice" class="flex px-4 pt-3">
              <VoiceStatus phase={voice.phase()} heard={voice.heard()} />
            </div>
          </Show>
          <div class="flex items-center gap-1.5 pl-4 pr-3 pt-3">
            <Show
              when={working() || centre.sending() || speaking()}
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
              onInput={(event) => {
                setState("draft", event.currentTarget.value)
                if (voice.phase() === "listening" && voice.ear() !== "open") stopSpeaking()
              }}
              onKeyDown={handleKeyDown}
              class="max-h-28 min-h-[24px] flex-1 resize-none border-none bg-transparent py-0.5 text-[14px] leading-6 text-v2-text-text-base outline-none placeholder:text-v2-text-text-faint disabled:opacity-50"
            />
          </div>
          <div data-dictation-row class="flex items-center gap-0.5 p-2">
            <div class="flex min-w-0 flex-1 items-center gap-0.5">
              <Show when={state.used}>
                <ComposerModelPill harness={harness} />
                <CommandSetupPill instances={harness.controller.instances()} />
              </Show>
            </div>
            <Show when={platform.dictation}>
              {(dictation) => (
                <PromptDictationButton
                  dictation={dictation()}
                  restoreFocus={() => input?.focus()}
                  onSend={() => void submit()}
                />
              )}
            </Show>
            <LivePill />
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
