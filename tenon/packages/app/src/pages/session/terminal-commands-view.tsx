import { For, Show, createEffect, createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import { Icon as StepIcon } from "@tenon/ui/icon"
import { stepIcon } from "@tenon/session-ui/step-kind"
import { ScrollView } from "@tenon/ui/scroll-view"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Icon } from "@tenon/ui/v2/icon"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useTerminal } from "@/context/terminal"
import { useSessionLayout } from "@/pages/session/session-layout"
import { stopTarget, taskElapsed } from "@/components/session/background-tasks"
import { useNow } from "@/components/session/subagent-tab"
import { formatTurnDuration } from "@/components/session/turn-steps-summary"
import { resolveSelectedCommand, type UnifiedCommand } from "@/components/session/unified-terminal"

export function TerminalCommandsView(props: {
  commands: readonly UnifiedCommand[]
  selected?: string
  live: ReadonlySet<string>
  onSelect: (partID: string) => void
  onOpenPty: (ptyID: string) => void
}) {
  const language = useLanguage()
  const sdk = useSDK()
  const terminal = useTerminal()
  const { params } = useSessionLayout()
  const running = createMemo(() => props.commands.some((item) => item.status === "running"))
  const now = useNow(running)
  const selected = createMemo(() => resolveSelectedCommand(props.commands, props.selected))
  const [state, setState] = createStore({ copied: false, follow: true })
  let box: HTMLPreElement | undefined

  createEffect(() => {
    selected()?.id
    setState("follow", true)
  })

  createEffect(() => {
    selected()?.output
    if (box && state.follow) box.scrollTop = box.scrollHeight
  })

  const statusText = (item: UnifiedCommand) => {
    if (item.status === "running") {
      const duration = formatTurnDuration(language, taskElapsed(item.task.part, now(), props.live))
      return [language.t("secondBrain.agentTab.status.running"), duration].filter(Boolean).join(" · ")
    }
    const duration = formatTurnDuration(language, taskElapsed(item.task.part, now(), props.live))
    const exit =
      item.exitCode === undefined ? undefined : language.t("secondBrain.backgroundTasks.exit", { code: item.exitCode })
    return [language.t(`secondBrain.backgroundTasks.status.${item.status}`), duration, exit]
      .filter((value) => value !== undefined)
      .join(" · ")
  }

  const stopFor = (item: UnifiedCommand) => stopTarget(item.task, params.id, props.live)

  const runStop = (item: UnifiedCommand) => {
    const target = stopFor(item)
    if (!target) return
    if (target.scope === "terminal") return void terminal.close(target.terminalID).catch(() => {})
    void sdk()
      .api.session.interrupt({ sessionID: target.sessionID })
      .catch(() => {})
  }

  const copy = (value: string) =>
    void navigator.clipboard
      .writeText(value)
      .then(() => {
        setState("copied", true)
        setTimeout(() => setState("copied", false), 2000)
      })
      .catch(() => {})

  return (
    <div
      data-slot="terminal-commands-view"
      class="@container flex h-full min-h-0 flex-col overflow-hidden rounded-[16px] bg-v2-background-bg-layer-01"
    >
      <Show
        when={props.commands.length > 0}
        fallback={
          <div class="flex flex-1 items-center justify-center px-4 text-[13px] text-v2-text-text-muted">
            {language.t("secondBrain.terminal.commandsEmpty")}
          </div>
        }
      >
        <div class="flex min-h-0 flex-1 flex-col @[560px]:flex-row">
          <div
            data-slot="terminal-commands-list"
            class="flex max-h-[38%] shrink-0 flex-col border-b border-v2-border-border-muted @[560px]:max-h-none @[560px]:w-[230px] @[560px]:border-b-0 @[560px]:border-r"
          >
            <ScrollView class="h-full">
              <div class="flex flex-col gap-0.5 p-1.5">
                <For each={props.commands}>
                  {(item) => {
                    const active = () => selected()?.id === item.id
                    return (
                      <button
                        type="button"
                        data-slot="terminal-command-item"
                        data-active={active() ? "true" : "false"}
                        data-source={item.source}
                        class="flex min-w-0 flex-col gap-0.5 rounded-[10px] px-2.5 py-2 text-start transition-colors duration-short ease-standard motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus"
                        classList={{
                          "bg-v2-background-bg-accent-container/70 text-v2-text-text-on-accent-container": active(),
                          "text-v2-text-text-base hover:bg-v2-overlay-simple-overlay-hover": !active(),
                        }}
                        onClick={() => props.onSelect(item.id)}
                      >
                        <span class="flex min-w-0 items-center gap-1.5">
                          <Show when={item.status === "running"}>
                            <span class="size-1.5 shrink-0 rounded-full bg-v2-icon-icon-accent running-pulse" />
                          </Show>
                          <span class="min-w-0 flex-1 truncate font-mono text-[12px] leading-4 [font-weight:500]">
                            {item.title}
                          </span>
                        </span>
                        <span
                          class="flex min-w-0 items-center gap-1.5 text-[11px] leading-4"
                          classList={{
                            "text-v2-text-text-critical": item.status === "failed" && !active(),
                            "text-v2-text-text-muted": item.status !== "failed" && !active(),
                            "opacity-80": active(),
                          }}
                        >
                          <span class="shrink-0">{item.sourceLabel}</span>
                          <span aria-hidden="true">·</span>
                          <span class="min-w-0 truncate">{statusText(item)}</span>
                        </span>
                      </button>
                    )
                  }}
                </For>
              </div>
            </ScrollView>
          </div>
          <Show when={selected()}>
            {(item) => {
              const stop = createMemo(() => stopFor(item()))
              return (
                <div data-slot="terminal-command-detail" class="flex min-h-0 min-w-0 flex-1 flex-col">
                  <div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-v2-border-border-muted px-3 py-2">
                    <span class="flex size-4 shrink-0 items-center justify-center text-v2-icon-icon-muted">
                      <StepIcon name={stepIcon("run")} size="small" />
                    </span>
                    <span class="min-w-0 flex-1 truncate font-mono text-[12px] leading-4 text-v2-text-text-base [font-weight:600]">
                      {item().title}
                    </span>
                    <span class="shrink-0 rounded-full bg-v2-background-bg-base px-2 py-0.5 text-[11px] leading-4 text-v2-text-text-muted">
                      {item().sourceLabel}
                    </span>
                    <span
                      class="shrink-0 text-[11px] leading-4"
                      classList={{
                        "text-v2-text-text-critical": item().status === "failed",
                        "text-v2-text-text-muted": item().status !== "failed",
                      }}
                    >
                      {statusText(item())}
                    </span>
                    <div class="flex shrink-0 items-center gap-1">
                      <Show when={item().livePty && item().ptyID}>
                        {(ptyID) => (
                          <ButtonV2
                            size="small"
                            variant="ghost"
                            data-action="terminal-command-open-pty"
                            onClick={() => props.onOpenPty(ptyID())}
                          >
                            {language.t("secondBrain.terminal.openPty")}
                          </ButtonV2>
                        )}
                      </Show>
                      <Show when={item().output.trim()}>
                        <ButtonV2
                          size="small"
                          variant="ghost"
                          data-action="terminal-command-copy"
                          onClick={() => copy(item().output)}
                        >
                          {language.t(
                            state.copied
                              ? "secondBrain.backgroundTasks.copied"
                              : "secondBrain.backgroundTasks.copyOutput",
                          )}
                        </ButtonV2>
                      </Show>
                      <Show when={stop()}>
                        {(target) => (
                          <ButtonV2
                            size="small"
                            variant="outline"
                            class="gap-1.5"
                            data-action="terminal-command-stop"
                            onClick={() => runStop(item())}
                          >
                            <Icon name="stop" size="small" />
                            <span>
                              {language.t(
                                target().scope === "turn"
                                  ? "secondBrain.backgroundTasks.stopTurn"
                                  : "secondBrain.backgroundTasks.stop",
                              )}
                            </span>
                          </ButtonV2>
                        )}
                      </Show>
                    </div>
                  </div>
                  <div class="min-h-0 flex-1 overflow-hidden">
                    <Show
                      when={item().output.trim()}
                      fallback={
                        <div class="flex h-full items-center justify-center px-4 text-center text-[12px] text-v2-text-text-muted">
                          {item().isTerminalTask
                            ? language.t(
                                item().status === "running"
                                  ? "secondBrain.backgroundTasks.outputInTerminal"
                                  : "secondBrain.backgroundTasks.terminalClosed",
                              )
                            : language.t(
                                item().status === "running"
                                  ? "secondBrain.backgroundTasks.noOutputYet"
                                  : "secondBrain.backgroundTasks.noOutput",
                              )}
                        </div>
                      }
                    >
                      <pre
                        ref={box}
                        data-slot="terminal-command-output"
                        tabIndex={0}
                        class="m-0 h-full overflow-auto whitespace-pre-wrap break-words px-3.5 py-2.5 font-mono text-[12px] leading-[18px] text-v2-text-text-base focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus"
                        onScroll={(event) =>
                          setState(
                            "follow",
                            event.currentTarget.scrollHeight -
                              event.currentTarget.scrollTop -
                              event.currentTarget.clientHeight <
                              24,
                          )
                        }
                      >
                        {item().output}
                      </pre>
                    </Show>
                  </div>
                </div>
              )
            }}
          </Show>
        </div>
      </Show>
    </div>
  )
}
