import { For, Show, createEffect, createMemo, on, onCleanup, onMount, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createMediaQuery } from "@solid-primitives/media"
import { ResizeHandle } from "@tenon/ui/resize-handle"
import { Icon } from "@tenon/ui/v2/icon"
import { IconButtonV2 } from "@tenon/ui/v2/icon-button-v2"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import { KeybindV2 } from "@tenon/ui/v2/keybind-v2"
import { MenuV2 } from "@tenon/ui/v2/menu-v2"

import { useLiveTerminals, useThreadTasks } from "@/components/session/background-tasks-tab"
import { stopTarget, taskElapsed } from "@/components/session/background-tasks"
import { useNow } from "@/components/session/subagent-tab"
import { formatTurnDuration } from "@/components/session/turn-steps-summary"
import {
  resolveSelectedCommand,
  unifiedCommands,
  terminalSections,
  type TerminalItem,
  type UnifiedCommand,
} from "@/components/session/unified-terminal"
import { Terminal } from "@/components/terminal"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useTerminal } from "@/context/terminal"
import { useSDK } from "@/context/sdk"
import { terminalTabLabel } from "@/pages/session/terminal-label"
import { createSizing, focusTerminalById } from "@/pages/session/helpers"
import { getTerminalHandoff, setTerminalHandoff } from "@/pages/session/handoff"
import { useSessionLayout } from "@/pages/session/session-layout"

export function TerminalPanelV2(props: { stacked?: boolean; harnessName?: (id: string) => string | undefined } = {}) {
  const layout = useLayout()
  const terminal = useTerminal()
  const sdk = useSDK()
  const language = useLanguage()
  const command = useCommand()
  const { params, sessionKey, view } = useSessionLayout()

  const isDesktop = createMediaQuery("(min-width: 768px)")
  const opened = createMemo(() => view().terminal.opened())
  const tasks = useThreadTasks(opened)
  const live = useLiveTerminals()
  const commands = createMemo(() =>
    unifiedCommands(tasks(), live(), {
      harnessName: props.harnessName,
      ptyOutput: (id) => terminal.output(id),
      fallbackTitle: language.t("secondBrain.backgroundTasks.commandFallback"),
    }),
  )
  const runningCommands = createMemo(() => commands().some((item) => item.status === "running"))
  const now = useNow(() => opened() && runningCommands())
  const size = createSizing()
  const height = createMemo(() => layout.terminal.height())
  const close = () => view().terminal.close()
  let root: HTMLDivElement | undefined
  let outputBox: HTMLPreElement | undefined
  let pickedShell: string | undefined

  onCleanup(() => terminal.cancelFocus())

  const [store, setStore] = createStore({
    servedKey: undefined as string | undefined,
    recovered: {} as Record<string, boolean>,
    menu: false,
    copied: false,
    follow: true,
    view: typeof window === "undefined" ? 1000 : (window.visualViewport?.height ?? window.innerHeight),
  })

  const max = () => store.view * 0.6
  const pane = () => Math.min(height(), max())
  const stacked = createMemo(() => isDesktop() && props.stacked)
  const panelHeight = createMemo(() =>
    isDesktop() ? (stacked() ? `${pane()}px` : "100%") : opened() ? `${pane()}px` : "0px",
  )
  const contentHeight = createMemo(() => (isDesktop() ? (stacked() ? `${pane()}px` : "100%") : `${pane()}px`))
  const newTerminalKeybind = createMemo(() => command.keybindParts("terminal.new"))

  onMount(() => {
    if (typeof window === "undefined") return

    const sync = () => setStore("view", window.visualViewport?.height ?? window.innerHeight)
    const port = window.visualViewport

    sync()
    makeEventListener(window, "resize", sync)
    if (port) makeEventListener(port, "resize", sync)
  })

  createEffect(
    on(
      () => [opened(), terminal.ready(), terminal.key()] as const,
      ([open, ready, key]) => {
        if (!open) return setStore("servedKey", undefined)
        if (!ready || store.servedKey === key) return
        setStore("servedKey", key)
        if (untrack(() => terminal.mode()) === "commands") return
        if (untrack(() => terminal.all().length) === 0) terminal.new()
      },
    ),
  )

  createEffect(
    on(
      () => terminal.all().length,
      (count, prevCount) => {
        if (prevCount === undefined || prevCount <= 0 || count !== 0) return
        if (!opened()) return
        if (untrack(() => terminal.mode()) === "commands") return
        if (untrack(() => commands().length) > 0) return
        close()
      },
    ),
  )

  createEffect(
    on(
      () => [opened(), terminal.mode(), terminal.active(), terminal.focusRequested(terminal.active())] as const,
      ([next, mode, id, requested]) => {
        if (!next || mode !== "pty" || !id || !requested) return
        focusTerminalById(id)
      },
    ),
  )

  createEffect(() => {
    if (opened()) return
    const active = document.activeElement
    if (!(active instanceof HTMLElement)) return
    if (!root?.contains(active)) return
    active.blur()
  })

  const ptyLabel = (pty: { title: string; titleNumber: number }) =>
    terminalTabLabel({
      title: pty.title,
      titleNumber: pty.titleNumber,
      t: language.t as (key: string, vars?: Record<string, string | number | boolean>) => string,
    })

  createEffect(() => {
    const dir = sdk().directory
    if (!dir) return
    if (!terminal.ready()) return
    language.locale()

    setTerminalHandoff(
      sessionKey(),
      terminal.all().map((pty) => ptyLabel(pty)),
    )
  })

  const handoff = createMemo(() => {
    const dir = sdk().directory
    if (!dir) return []
    return getTerminalHandoff(sessionKey()) ?? []
  })

  const all = terminal.all
  const labeledPtys = createMemo(() => all().map((pty) => ({ id: pty.id, label: ptyLabel(pty) })))
  const sections = createMemo(() => terminalSections(labeledPtys(), commands()))
  const selectedCommand = createMemo(() => resolveSelectedCommand(commands(), terminal.selectedCommand()))

  const activeItem = createMemo<TerminalItem | undefined>(() => {
    const list = [...sections().shells, ...sections().running, ...sections().finished]
    if (terminal.mode() === "commands") {
      const cmd = selectedCommand()
      if (cmd) return list.find((item) => item.kind === "command" && item.command.id === cmd.id) ?? list[0]
    }
    const activePty = terminal.active()
    if (activePty) {
      const byPty = list.find((item) => item.ptyID === activePty)
      if (byPty) return byPty
    }
    return list[0]
  })

  const activePty = createMemo(() => {
    const item = activeItem()
    const id = item?.ptyID
    return id ? all().find((pty) => pty.id === id) : undefined
  })

  const activeCommand = createMemo(() => {
    const item = activeItem()
    return item?.kind === "command" ? item.command : undefined
  })

  createEffect(() => {
    activeCommand()?.id
    setStore("follow", true)
  })

  createEffect(() => {
    activeCommand()?.output
    if (outputBox && store.follow) outputBox.scrollTop = outputBox.scrollHeight
  })

  const elsewhere = createMemo(() => sections().running.filter((item) => item.key !== activeItem()?.key))

  const selectItem = (item: TerminalItem) => {
    if (item.ptyID) {
      terminal.requestFocus(item.ptyID)
      terminal.open(item.ptyID)
      return
    }
    if (item.kind === "command") terminal.openCommand(item.command.id)
  }

  const showRunning = () => {
    const only = elsewhere().length === 1 ? elsewhere()[0] : undefined
    if (only) return selectItem(only)
    setStore("menu", true)
  }

  const recoverTerminal = (key: string, id: string, clone: (id: string) => Promise<void>) => {
    if (store.recovered[key]) return
    setStore("recovered", key, true)
    void clone(id)
  }

  const terminalRecoveryKey = (pty: { id: string; title: string; titleNumber: number }) => {
    return String(pty.titleNumber || pty.title || pty.id)
  }

  const markTerminalConnected = (key: string, id: string, trim: (id: string) => void) => {
    setStore("recovered", key, false)
    trim(id)
  }

  const commandDuration = (item: UnifiedCommand) =>
    formatTurnDuration(language, taskElapsed(item.task.part, now(), live()))

  const commandResult = (item: UnifiedCommand) => {
    const failed =
      item.exitCode === undefined
        ? language.t("secondBrain.backgroundTasks.status.failed")
        : language.t("secondBrain.terminal.exited", { code: item.exitCode })
    const result =
      item.status === "failed"
        ? failed
        : item.status === "stopped"
          ? language.t("secondBrain.backgroundTasks.status.stopped")
          : undefined
    return [result, commandDuration(item)].filter(Boolean).join(" · ")
  }

  const copyActiveOutput = () => {
    const pty = activePty()
    const cmd = activeCommand()
    const text = (pty ? terminal.output(pty.id) : undefined) ?? cmd?.output ?? ""
    if (!text.trim()) return
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setStore("copied", true)
        setTimeout(() => setStore("copied", false), 2000)
      })
      .catch(() => {})
  }

  const copyLabel = () =>
    language.t(store.copied ? "secondBrain.backgroundTasks.copied" : "secondBrain.backgroundTasks.copyOutput")

  const stopActive = () => {
    const cmd = activeCommand()
    if (cmd) {
      const target = stopTarget(cmd.task, params.id, live())
      if (target?.scope === "terminal") return void terminal.close(target.terminalID).catch(() => {})
      if (target)
        return void sdk()
          .api.session.interrupt({ sessionID: target.sessionID })
          .catch(() => {})
    }
    const pty = activePty()
    if (pty) void terminal.close(pty.id).catch(() => {})
  }

  const stopLabel = () => {
    const cmd = activeCommand()
    const target = cmd ? stopTarget(cmd.task, params.id, live()) : undefined
    if (!target) return undefined
    return language.t(
      target.scope === "turn" ? "secondBrain.backgroundTasks.stopTurn" : "secondBrain.backgroundTasks.stop",
    )
  }

  const itemIcon = (item: TerminalItem | undefined) => {
    if (item?.kind !== "command") return "console"
    if (item.command.status === "failed") return "warning"
    return item.command.status === "stopped" ? "stop" : "check"
  }

  const renderSection = (label: string, items: () => TerminalItem[]) => (
    <Show when={items().length > 0}>
      <MenuV2.Group>
        <MenuV2.GroupLabel>{label}</MenuV2.GroupLabel>
        <For each={items().map((item) => item.key)}>
          {(key) => {
            const item = createMemo<TerminalItem | undefined>(
              (previous) => items().find((candidate) => candidate.key === key) ?? previous,
            )
            const command = () => {
              const current = item()
              return current?.kind === "command" ? current.command : undefined
            }
            const failed = () => command()?.status === "failed"
            return (
              <MenuV2.Item
                data-slot="terminal-switcher-item"
                data-source={item()?.source}
                aria-current={activeItem()?.key === key ? "true" : undefined}
                data-checked={activeItem()?.key === key ? "" : undefined}
                shortcut={
                  <Show when={command()}>
                    {(current) => (
                      <span classList={{ "text-v2-state-fg-danger": failed() }}>{commandResult(current())}</span>
                    )}
                  </Show>
                }
                onSelect={() => {
                  const picked = item()
                  if (!picked) return
                  pickedShell = picked.ptyID
                  selectItem(picked)
                }}
              >
                <span
                  class="flex size-3.5 shrink-0 items-center justify-center"
                  classList={{ "text-v2-state-fg-danger": failed(), "text-v2-icon-icon-base": !failed() }}
                >
                  <Show when={command()?.status === "running"} fallback={<Icon name={itemIcon(item())} size="small" />}>
                    <span class="size-1.5 rounded-full bg-v2-icon-icon-accent running-pulse" />
                  </Show>
                </span>
                <span class="min-w-0 truncate" title={item()?.title}>
                  {item()?.title}
                </span>
              </MenuV2.Item>
            )
          }}
        </For>
      </MenuV2.Group>
    </Show>
  )

  return (
    <aside
      ref={root}
      id="terminal-panel"
      role="region"
      aria-label={language.t("terminal.title")}
      aria-hidden={!opened()}
      inert={!opened()}
      class="relative shrink-0 overflow-hidden bg-v2-background-bg-base"
      classList={{
        "w-full": !isDesktop() || stacked(),
        "min-w-0 h-full flex-1": isDesktop() && opened() && !stacked(),
        "w-0 h-full pointer-events-none": isDesktop() && !opened(),
        "transition-[height] duration-medium ease-standard will-change-[height] motion-reduce:transition-none":
          !isDesktop() && !size.active(),
      }}
      style={{ height: panelHeight() }}
    >
      <div classList={{ "md:hidden": !stacked(), hidden: stacked() }} onPointerDown={() => size.start()}>
        <ResizeHandle
          class="-top-1"
          direction="vertical"
          size={pane()}
          min={100}
          max={max()}
          collapseThreshold={50}
          onResize={(next) => {
            size.touch()
            layout.terminal.preview(next)
          }}
          onResizeEnd={(next) => layout.terminal.resize(next)}
          onCollapse={() => {
            layout.terminal.preview(undefined)
            close()
          }}
        />
      </div>
      <div
        class="absolute inset-0 flex flex-col overflow-hidden"
        classList={{
          "pointer-events-none": !opened(),
        }}
        style={{ height: contentHeight() }}
      >
        <Show
          when={terminal.ready()}
          fallback={
            <div class="pointer-events-none flex h-full flex-col">
              <div class="flex h-11 shrink-0 items-center px-[18px] type-toolbar-title text-v2-text-text-muted">
                <span class="min-w-0 truncate">{handoff()[0] ?? language.t("terminal.title")}</span>
              </div>
              <div role="status" class="px-4 pt-1.5 text-[13px] text-v2-text-text-muted">
                {language.t("terminal.loading")}
              </div>
            </div>
          }
        >
          <div class="flex h-full min-h-0 flex-col">
            <div data-slot="terminal-header" class="flex h-11 shrink-0 items-center gap-1 pl-2 pr-2">
              <MenuV2
                gutter={4}
                modal={false}
                placement="bottom-start"
                open={store.menu}
                onOpenChange={(open) => {
                  if (open) pickedShell = undefined
                  setStore("menu", open)
                }}
              >
                <MenuV2.Trigger
                  data-action="terminal-switcher"
                  class="flex h-8 min-w-0 items-center gap-1.5 rounded-full px-2.5 text-v2-text-text-base transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover data-[expanded]:bg-v2-overlay-simple-overlay-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
                >
                  <span class="min-w-0 truncate type-toolbar-title">
                    {activeItem()?.title ?? language.t("terminal.title")}
                  </span>
                  <Icon name="chevron-down" size="small" class="shrink-0 text-v2-icon-icon-muted" />
                </MenuV2.Trigger>
                <MenuV2.Portal>
                  <MenuV2.Content
                    data-scrollable
                    data-slot="terminal-switcher-menu"
                    style={{ width: "300px", "max-width": "calc(100vw - 24px)" }}
                    onCloseAutoFocus={(event) => {
                      if (!pickedShell) return
                      event.preventDefault()
                      focusTerminalById(pickedShell)
                      pickedShell = undefined
                    }}
                  >
                    {renderSection(language.t("secondBrain.terminal.section.shells"), () => sections().shells)}
                    {renderSection(language.t("secondBrain.terminal.section.running"), () => sections().running)}
                    {renderSection(language.t("secondBrain.terminal.section.finished"), () => sections().finished)}
                    <Show
                      when={activeItem()?.kind === "pty"}
                      fallback={
                        <Show when={!activeItem()}>
                          <div class="px-3 py-2 text-[13px] text-v2-text-text-muted">
                            {language.t("secondBrain.terminal.commandsEmpty")}
                          </div>
                        </Show>
                      }
                    >
                      <MenuV2.Separator />
                      <MenuV2.Item data-action="terminal-close-shell" onSelect={stopActive}>
                        <span class="flex size-3.5 shrink-0 items-center justify-center text-v2-icon-icon-base">
                          <Icon name="close" size="small" />
                        </span>
                        <span class="min-w-0 truncate">
                          {language.t("secondBrain.terminal.closeNamed", { name: activeItem()?.title ?? "" })}
                        </span>
                      </MenuV2.Item>
                    </Show>
                  </MenuV2.Content>
                </MenuV2.Portal>
              </MenuV2>
              <Show when={activeCommand()}>
                {(cmd) => (
                  <span
                    data-slot="terminal-command-status"
                    class="min-w-0 shrink-[4] truncate type-meta"
                    classList={{
                      "text-v2-state-fg-danger": cmd().status === "failed",
                      "text-v2-text-text-muted": cmd().status !== "failed",
                    }}
                  >
                    {[cmd().sourceLabel, commandResult(cmd())].filter(Boolean).join(" · ")}
                  </span>
                )}
              </Show>
              <Show when={!activeCommand() && elsewhere().length > 0}>
                <button
                  type="button"
                  data-action="terminal-running"
                  class="flex h-7 shrink-0 items-center gap-2 rounded-full px-2.5 type-meta text-v2-text-text-muted transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
                  onClick={showRunning}
                >
                  <span class="size-1.5 shrink-0 rounded-full bg-v2-icon-icon-accent running-pulse" />
                  {language.t("secondBrain.terminal.runningCount", { count: elsewhere().length })}
                </button>
              </Show>
              <div class="flex-1" />
              <Show when={stopLabel()}>
                <TooltipV2 value={stopLabel()} placement="bottom">
                  <IconButtonV2
                    icon={<Icon name="stop" size="small" />}
                    variant="ghost-muted"
                    data-action="terminal-stop"
                    onClick={stopActive}
                    aria-label={stopLabel()}
                  />
                </TooltipV2>
              </Show>
              <Show when={activeItem()}>
                <TooltipV2 value={copyLabel()} placement="bottom">
                  <IconButtonV2
                    icon={<Icon name={store.copied ? "check" : "copy"} size="small" />}
                    variant="ghost-muted"
                    data-action="terminal-copy"
                    onClick={copyActiveOutput}
                    aria-label={copyLabel()}
                  />
                </TooltipV2>
              </Show>
              <TooltipV2
                value={
                  <>
                    {language.t("command.terminal.new")}
                    <Show when={newTerminalKeybind().length > 0}>
                      <KeybindV2 keys={newTerminalKeybind()} variant="neutral" />
                    </Show>
                  </>
                }
                placement="bottom"
              >
                <IconButtonV2
                  icon={<Icon name="plus" size="small" />}
                  variant="ghost-muted"
                  onClick={() => terminal.new({ focus: true })}
                  aria-label={language.t("command.terminal.new")}
                />
              </TooltipV2>
              <IconButtonV2
                icon={<Icon name="close" size="small" />}
                variant="ghost-muted"
                onClick={close}
                aria-label={language.t("common.close")}
              />
            </div>

            <div class="relative min-h-0 flex-1 overflow-hidden">
              <Show
                when={opened() && activePty()}
                keyed
                fallback={
                  <Show
                    when={activeCommand()}
                    fallback={
                      <div class="flex h-full items-center justify-center px-4 text-[13px] text-v2-text-text-muted">
                        {language.t("secondBrain.terminal.commandsEmpty")}
                      </div>
                    }
                  >
                    {(cmd) => (
                      <pre
                        ref={outputBox}
                        class="h-full overflow-auto whitespace-pre-wrap break-words px-4 pb-3 pt-1.5 font-mono text-[13px] leading-5 text-v2-text-text-base"
                        onScroll={(event) => {
                          const el = event.currentTarget
                          setStore("follow", el.scrollHeight - el.scrollTop - el.clientHeight < 24)
                        }}
                      >
                        {cmd().output || language.t("secondBrain.backgroundTasks.noOutput")}
                      </pre>
                    )}
                  </Show>
                }
              >
                {(pty) => {
                  const ops = terminal.bind()
                  return (
                    <div id={`terminal-wrapper-${pty.id}`} class="absolute inset-0">
                      <Terminal
                        pty={pty}
                        autoFocus={terminal.focusRequested(pty.id)}
                        onAutoFocus={() => terminal.consumeFocus(pty.id)}
                        class="!px-4 !pt-1.5"
                        onConnect={() => markTerminalConnected(terminalRecoveryKey(pty), pty.id, ops.trim)}
                        onCleanup={ops.update}
                        onConnectError={() => recoverTerminal(terminalRecoveryKey(pty), pty.id, ops.clone)}
                      />
                    </div>
                  )
                }}
              </Show>
            </div>
          </div>
        </Show>
      </div>
    </aside>
  )
}
