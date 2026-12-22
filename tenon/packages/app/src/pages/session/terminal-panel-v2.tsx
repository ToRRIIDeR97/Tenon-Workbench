import { For, Show, createEffect, createMemo, on, onCleanup, onMount, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createMediaQuery } from "@solid-primitives/media"
import { ResizeHandle } from "@tenon/ui/resize-handle"
import { ScrollView } from "@tenon/ui/scroll-view"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Icon } from "@tenon/ui/v2/icon"
import { IconButtonV2 } from "@tenon/ui/v2/icon-button-v2"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import { KeybindV2 } from "@tenon/ui/v2/keybind-v2"

import { useLiveTerminals, useThreadTasks } from "@/components/session/background-tasks-tab"
import { stopTarget, taskElapsed } from "@/components/session/background-tasks"
import { useNow } from "@/components/session/subagent-tab"
import { formatTurnDuration } from "@/components/session/turn-steps-summary"
import {
  resolveSelectedCommand,
  unifiedCommands,
  unifiedTerminalItems,
  type TerminalDrawerFilter,
  type TerminalDrawerItem,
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

  onCleanup(() => terminal.cancelFocus())

  const [store, setStore] = createStore({
    servedKey: undefined as string | undefined,
    recovered: {} as Record<string, boolean>,
    filter: "all" as TerminalDrawerFilter,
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
  const allItems = createMemo(() => unifiedTerminalItems(labeledPtys(), commands(), "all"))
  const totalCount = createMemo(() => allItems().running.length + allItems().recent.length)
  const sections = createMemo(() => unifiedTerminalItems(labeledPtys(), commands(), store.filter))
  const selectedCommand = createMemo(() => resolveSelectedCommand(commands(), terminal.selectedCommand()))

  const activeItem = createMemo<TerminalDrawerItem | undefined>(() => {
    const list = [...sections().running, ...sections().recent]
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

  const selectItem = (item: TerminalDrawerItem) => {
    if (item.kind === "pty") {
      terminal.open(item.ptyID)
      return
    }
    if (item.ptyID) {
      terminal.open(item.ptyID)
      return
    }
    terminal.openCommand(item.command.id)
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

  const commandSubtitle = (item: UnifiedCommand) => {
    const duration = formatTurnDuration(language, taskElapsed(item.task.part, now(), live()))
    if (item.status === "running") {
      return [item.sourceLabel, duration].filter(Boolean).join(" · ")
    }
    const status = language.t(`secondBrain.backgroundTasks.status.${item.status}`)
    const exit =
      item.exitCode === undefined ? undefined : language.t("secondBrain.backgroundTasks.exit", { code: item.exitCode })
    return [item.sourceLabel, status, duration, exit].filter(Boolean).join(" · ")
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

  const filters: TerminalDrawerFilter[] = ["all", "shells", "agent"]

  const filterLabel = (filter: TerminalDrawerFilter) => {
    if (filter === "all") {
      const count = totalCount()
      const base = language.t("secondBrain.terminal.filter.all")
      return count > 0 ? `${base} (${count.toLocaleString(language.intl())})` : base
    }
    if (filter === "shells") return language.t("secondBrain.terminal.filter.shells")
    return language.t("secondBrain.terminal.filter.agent")
  }

  const renderRow = (item: TerminalDrawerItem) => {
    const isActive = () => activeItem()?.key === item.key
    const failed = () => item.kind === "command" && item.command.status === "failed"
    return (
      <div class="group relative flex items-center">
        <button
          type="button"
          data-slot="terminal-drawer-item"
          data-active={isActive() ? "true" : "false"}
          data-source={item.source}
          class="flex w-full min-w-0 flex-col gap-0.5 rounded-[10px] px-2.5 py-2 text-start transition-colors duration-short ease-standard motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus"
          classList={{
            "bg-v2-background-bg-accent-container/70 text-v2-text-text-on-accent-container": isActive(),
            "text-v2-text-text-base hover:bg-v2-overlay-simple-overlay-hover": !isActive(),
          }}
          onClick={() => selectItem(item)}
        >
          <span class="flex min-w-0 items-center gap-1.5">
            <Show when={item.running}>
              <span class="size-1.5 shrink-0 rounded-full bg-v2-icon-icon-accent running-pulse" />
            </Show>
            <span class="min-w-0 flex-1 truncate font-mono text-[12px] leading-4 [font-weight:500]">{item.title}</span>
          </span>
          <span
            class="min-w-0 truncate text-[11px] leading-4"
            classList={{
              "text-v2-text-text-critical": failed() && !isActive(),
              "text-v2-text-text-muted": !failed() && !isActive(),
              "opacity-80": isActive(),
            }}
          >
            {item.kind === "pty" ? language.t("secondBrain.terminal.shellInteractive") : commandSubtitle(item.command)}
          </span>
        </button>
        <Show when={item.kind === "pty" ? item.ptyID : undefined}>
          {(ptyID) => (
            <button
              type="button"
              aria-label={language.t("secondBrain.terminal.closeShell")}
              class="absolute right-1.5 top-1.5 hidden size-5 items-center justify-center rounded-[6px] text-v2-text-text-muted transition-colors hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base group-hover:flex focus-visible:flex"
              onClick={(event) => {
                event.stopPropagation()
                void terminal.close(ptyID()).catch(() => {})
              }}
            >
              <Icon name="close" size="small" />
            </button>
          )}
        </Show>
      </div>
    )
  }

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
            <div class="flex flex-col h-full pointer-events-none">
              <div class="flex h-11 shrink-0 items-center gap-2 overflow-hidden border-b border-v2-border-border-muted px-3">
                <For each={handoff()}>
                  {(title) => (
                    <div class="flex h-7 max-w-40 items-center truncate rounded-full px-2.5 text-[12px] font-medium text-v2-text-text-muted">
                      {title}
                    </div>
                  )}
                </For>
                <div class="flex-1" />
                <div role="status" class="text-[12px] text-v2-text-text-muted">
                  {language.t("common.loading")}
                  {language.t("common.loading.ellipsis")}
                </div>
              </div>
              <div class="m-2.5 flex flex-1 items-center justify-center rounded-[12px] bg-v2-background-bg-layer-01 text-[13px] text-v2-text-text-muted">
                {language.t("terminal.loading")}
              </div>
            </div>
          }
        >
          <div class="flex h-full min-h-0 flex-col">
            <div
              data-slot="terminal-drawer-header"
              class="flex h-11 shrink-0 items-center gap-2 border-b border-v2-border-border-muted px-3"
            >
              <span class="shrink-0 text-[14px] leading-5 text-v2-text-text-base [font-weight:500]">
                {language.t("terminal.title")}
              </span>
              <div
                role="tablist"
                aria-label={language.t("terminal.title")}
                class="flex shrink-0 items-center rounded-full bg-v2-background-bg-layer-01 p-0.5"
              >
                <For each={filters}>
                  {(filter) => (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={store.filter === filter}
                      class="h-6 rounded-full px-2.5 text-[12px] leading-4 transition-colors duration-short ease-standard motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus"
                      classList={{
                        "bg-v2-background-bg-layer-02 text-v2-text-text-base [font-weight:500]":
                          store.filter === filter,
                        "text-v2-text-text-muted hover:text-v2-text-text-base": store.filter !== filter,
                      }}
                      onClick={() => setStore("filter", filter)}
                    >
                      {filterLabel(filter)}
                    </button>
                  )}
                </For>
              </div>
              <div class="flex-1" />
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
                class="flex items-center"
              >
                <ButtonV2 size="small" variant="neutral" class="gap-1" onClick={() => terminal.new({ focus: true })}>
                  <Icon name="plus" size="small" />
                  <span>{language.t("secondBrain.terminal.newShell")}</span>
                </ButtonV2>
              </TooltipV2>
              <IconButtonV2
                icon={<Icon name="close" size="small" />}
                variant="ghost-muted"
                onClick={close}
                aria-label={language.t("common.close")}
              />
            </div>

            <div class="@container flex min-h-0 flex-1 flex-col gap-2.5 p-2.5 @[520px]:flex-row">
              <div
                data-slot="terminal-sessions-drawer"
                class="flex max-h-[36%] shrink-0 flex-col overflow-hidden rounded-[12px] bg-v2-background-bg-layer-01 shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)] @[520px]:max-h-none @[520px]:w-[204px]"
              >
                <ScrollView class="h-full">
                  <div class="flex flex-col gap-0.5 p-1.5">
                    <Show when={sections().running.length > 0}>
                      <div class="px-2 pt-1 pb-0.5 text-[11px] leading-4 text-v2-text-text-faint [font-weight:500]">
                        {language.t("secondBrain.terminal.section.running")}
                      </div>
                      <For each={sections().running}>{renderRow}</For>
                    </Show>
                    <Show when={sections().recent.length > 0}>
                      <div
                        class="px-2 pb-0.5 text-[11px] leading-4 text-v2-text-text-faint [font-weight:500]"
                        classList={{ "pt-2.5": sections().running.length > 0, "pt-1": sections().running.length === 0 }}
                      >
                        {language.t("secondBrain.terminal.section.recent")}
                      </div>
                      <For each={sections().recent}>{renderRow}</For>
                    </Show>
                    <Show when={sections().running.length === 0 && sections().recent.length === 0}>
                      <div class="px-2 py-4 text-center text-[12px] text-v2-text-text-muted">
                        {language.t("secondBrain.terminal.commandsEmpty")}
                      </div>
                    </Show>
                  </div>
                </ScrollView>
              </div>

              <div
                data-slot="terminal-active-viewport"
                class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[12px] bg-v2-background-bg-layer-01 shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)]"
              >
                <Show when={activeItem()}>
                  {(item) => {
                    const subtitle = () => {
                      const current = item()
                      if (current.kind === "pty") return language.t("secondBrain.terminal.shellInteractive")
                      if (current.ptyID) return `· ${language.t("secondBrain.terminal.agentPty")}`
                      return `· ${commandSubtitle(current.command)}`
                    }
                    const canStop = () => {
                      const current = item()
                      if (current.kind === "pty") return true
                      return !!stopTarget(current.command.task, params.id, live())
                    }
                    return (
                      <div class="flex h-9 shrink-0 items-center gap-2 border-b border-v2-border-border-muted px-3">
                        <span class="min-w-0 truncate font-mono text-[12px] leading-4 text-v2-text-text-base [font-weight:500]">
                          {item().title}
                        </span>
                        <span class="shrink-0 text-[11px] leading-4 text-v2-text-text-muted">{subtitle()}</span>
                        <div class="flex-1" />
                        <ButtonV2 size="small" variant="ghost" onClick={copyActiveOutput}>
                          {language.t(
                            store.copied
                              ? "secondBrain.backgroundTasks.copied"
                              : "secondBrain.backgroundTasks.copyOutput",
                          )}
                        </ButtonV2>
                        <Show when={canStop()}>
                          <ButtonV2 size="small" variant="neutral" onClick={stopActive}>
                            {item().kind === "pty"
                              ? language.t("secondBrain.terminal.closeShell")
                              : language.t("secondBrain.backgroundTasks.stop")}
                          </ButtonV2>
                        </Show>
                      </div>
                    )
                  }}
                </Show>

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
                            class="h-full overflow-auto whitespace-pre-wrap break-words px-3.5 py-2.5 font-mono text-[12px] leading-5 text-v2-text-text-base"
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
                            class="!px-[14px]"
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
            </div>
          </div>
        </Show>
      </div>
    </aside>
  )
}
