import { For, Show, createEffect, createMemo, on, onCleanup, onMount, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createMediaQuery } from "@solid-primitives/media"
import { DragDropProvider, PointerSensor } from "@dnd-kit/solid"
import { isSortable } from "@dnd-kit/solid/sortable"
import { Accessibility, AutoScroller, Feedback, PointerActivationConstraints } from "@dnd-kit/dom"
import { RestrictToHorizontalAxis } from "@dnd-kit/abstract/modifiers"
import { RestrictToElement } from "@dnd-kit/dom/modifiers"
import { ResizeHandle } from "@tenon/ui/resize-handle"
import { Icon } from "@tenon/ui/v2/icon"
import { IconButtonV2 } from "@tenon/ui/v2/icon-button-v2"
import { TabsV2 } from "@tenon/ui/v2/tabs-v2"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import { KeybindV2 } from "@tenon/ui/v2/keybind-v2"

import { SortableTerminalTabV2 } from "@/components/session/session-sortable-terminal-tab-v2"
import { useLiveTerminals, useThreadTasks } from "@/components/session/background-tasks-tab"
import { COMMANDS_TAB_ID, unifiedCommands } from "@/components/session/unified-terminal"
import { Terminal } from "@/components/terminal"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useTerminal } from "@/context/terminal"
import { useSDK } from "@/context/sdk"
import { terminalTabLabel } from "@/pages/session/terminal-label"
import { TerminalCommandsView } from "@/pages/session/terminal-commands-view"
import { createSizing, focusTerminalById } from "@/pages/session/helpers"
import { getTerminalHandoff, setTerminalHandoff } from "@/pages/session/handoff"
import { useSessionLayout } from "@/pages/session/session-layout"

export function TerminalPanelV2(props: { stacked?: boolean; harnessName?: (id: string) => string | undefined } = {}) {
  const layout = useLayout()
  const terminal = useTerminal()
  const sdk = useSDK()
  const language = useLanguage()
  const command = useCommand()
  const { sessionKey, view } = useSessionLayout()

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
  const runningCommands = createMemo(() => commands().filter((item) => item.status === "running").length)
  const showCommandsTab = createMemo(() => commands().length > 0 || terminal.mode() === "commands")
  const activeTab = createMemo(() => (terminal.mode() === "commands" ? COMMANDS_TAB_ID : terminal.active()))
  const size = createSizing()
  const height = createMemo(() => layout.terminal.height())
  const close = () => view().terminal.close()
  let root: HTMLDivElement | undefined
  let tabList: HTMLDivElement | undefined

  onCleanup(() => terminal.cancelFocus())

  const [store, setStore] = createStore({
    servedKey: undefined as string | undefined,
    recovered: {} as Record<string, boolean>,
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

  createEffect(() => {
    const dir = sdk().directory
    if (!dir) return
    if (!terminal.ready()) return
    language.locale()

    setTerminalHandoff(
      sessionKey(),
      terminal.all().map((pty) =>
        terminalTabLabel({
          title: pty.title,
          titleNumber: pty.titleNumber,
          t: language.t as (key: string, vars?: Record<string, string | number | boolean>) => string,
        }),
      ),
    )
  })

  const handoff = createMemo(() => {
    const dir = sdk().directory
    if (!dir) return []
    return getTerminalHandoff(sessionKey()) ?? []
  })

  const all = terminal.all
  const ids = createMemo(() => all().map((pty) => pty.id))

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

  const handleTerminalDragEnd = () => {
    const activeId = terminal.active()
    if (!activeId) return
    requestAnimationFrame(() => {
      if (terminal.active() !== activeId) return
      focusTerminalById(activeId)
    })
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
              <div class="flex h-12 shrink-0 items-center gap-0.5 overflow-hidden px-2.5 pt-2 pb-1">
                <For each={handoff()}>
                  {(title) => (
                    <div class="flex h-8 max-w-40 items-center truncate rounded-full px-3 text-[13px] font-medium text-v2-text-text-muted">
                      {title}
                    </div>
                  )}
                </For>
                <div class="flex-1" />
                <div role="status" class="pr-2 text-[12px] text-v2-text-text-muted">
                  {language.t("common.loading")}
                  {language.t("common.loading.ellipsis")}
                </div>
              </div>
              <div class="mx-2.5 mb-2.5 flex flex-1 items-center justify-center rounded-[16px] bg-v2-background-bg-layer-01 text-[13px] text-v2-text-text-muted">
                {language.t("terminal.loading")}
              </div>
            </div>
          }
        >
          <DragDropProvider
            sensors={[
              PointerSensor.configure({
                activationConstraints: [new PointerActivationConstraints.Distance({ value: 4 })],
                preventActivation: (event) =>
                  event.target instanceof Element &&
                  !!event.target.closest('[data-slot="tabs-v2-close-button"], input, [contenteditable="true"]'),
              }),
            ]}
            modifiers={[RestrictToHorizontalAxis, RestrictToElement.configure({ element: () => tabList ?? null })]}
            plugins={(defaults) => [
              ...defaults.filter((plugin) => plugin !== Accessibility),
              AutoScroller.configure({ acceleration: 8, threshold: { x: 0.05, y: 0 } }),
              Feedback.configure({ dropAnimation: null }),
            ]}
            onDragEnd={(event) => {
              const source = event.operation.source
              if (!event.canceled && isSortable(source) && source.initialIndex !== source.index) {
                terminal.move(source.id.toString(), source.index)
              }
              handleTerminalDragEnd()
            }}
          >
            <div class="flex flex-col h-full">
              <TabsV2
                value={activeTab()}
                onChange={(id) => (id === COMMANDS_TAB_ID ? terminal.openCommand() : terminal.open(id))}
                class="thread-tabs !h-auto !flex-none px-2.5 pt-2 pb-1"
              >
                <TabsV2.List
                  ref={tabList}
                  onPointerDown={(event: PointerEvent & { currentTarget: HTMLDivElement }) => {
                    const active = document.activeElement
                    if (event.target === active) return
                    if (active instanceof HTMLInputElement && event.currentTarget.contains(active)) active.blur()
                  }}
                >
                  <For each={all()}>
                    {(pty, index) => <SortableTerminalTabV2 terminal={pty} index={index} onClose={close} />}
                  </For>
                  <Show when={showCommandsTab()}>
                    <TabsV2.Trigger value={COMMANDS_TAB_ID} data-slot="terminal-commands-tab" class="gap-1.5">
                      <Show when={runningCommands() > 0}>
                        <span class="size-1.5 shrink-0 rounded-full bg-v2-icon-icon-accent running-pulse" />
                      </Show>
                      <span>{language.t("secondBrain.terminal.commandsTab")}</span>
                      <Show when={commands().length > 0}>
                        <span class="tabular-nums text-[11px] opacity-70">
                          {commands().length.toLocaleString(language.intl())}
                        </span>
                      </Show>
                    </TabsV2.Trigger>
                  </Show>
                  <div class="flex h-8 shrink-0 items-center justify-center pl-1">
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
                      <IconButtonV2
                        icon={<Icon name="plus" />}
                        variant="ghost-muted"
                        onClick={() => terminal.new({ focus: true })}
                        aria-label={language.t("command.terminal.new")}
                      />
                    </TooltipV2>
                  </div>
                </TabsV2.List>
              </TabsV2>
              <div class="relative mx-2.5 mb-2.5 min-h-0 flex-1 overflow-hidden rounded-[16px]">
                <Show
                  when={opened() && terminal.mode() === "commands"}
                  fallback={
                    <Show when={opened() && terminal.active()} keyed>
                      {(id) => {
                        const ops = terminal.bind()
                        return (
                          <Show when={all().find((pty) => pty.id === id)}>
                            {(pty) => (
                              <div id={`terminal-wrapper-${id}`} class="absolute inset-0">
                                <Terminal
                                  pty={pty()}
                                  autoFocus={terminal.focusRequested(id)}
                                  onAutoFocus={() => terminal.consumeFocus(id)}
                                  class="!px-[14px]"
                                  onConnect={() => markTerminalConnected(terminalRecoveryKey(pty()), id, ops.trim)}
                                  onCleanup={ops.update}
                                  onConnectError={() => recoverTerminal(terminalRecoveryKey(pty()), id, ops.clone)}
                                />
                              </div>
                            )}
                          </Show>
                        )
                      }}
                    </Show>
                  }
                >
                  <TerminalCommandsView
                    commands={commands()}
                    selected={terminal.selectedCommand()}
                    live={live()}
                    onSelect={(partID) => terminal.openCommand(partID)}
                    onOpenPty={(ptyID) => terminal.open(ptyID)}
                  />
                </Show>
              </div>
            </div>
          </DragDropProvider>
        </Show>
      </div>
    </aside>
  )
}
