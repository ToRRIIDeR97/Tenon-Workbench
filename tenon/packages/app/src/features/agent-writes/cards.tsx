import { useLocation, useNavigate } from "@solidjs/router"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Presence } from "@tenon/ui/v2/presence"
import { Reveal } from "@tenon/ui/v2/reveal"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js"
import { useLanguage } from "@/context/language"
import { useServer } from "@/context/server"
import { useIsland } from "@/utils/island"
import type { AgentWriteRow } from "@tenon/ui-leptos"
import { AgentWritePreview } from "./preview"
import {
  type AgentWrite,
  type AgentWrites,
  COMMAND_KINDS,
  openHref,
  PILL_HIDE_MS,
  pillWrite,
  prefersReducedMotion,
  sessionFromPath,
  useAgentWrites,
} from "./store"

export function AgentWritesInline(props: { writes: ReadonlyArray<AgentWrite>; centered?: boolean }) {
  const writes = useAgentWrites()
  return (
    <Show when={writes && props.writes.length > 0}>
      <div
        data-slot="agent-writes-inline"
        classList={{
          "flex w-full min-w-0 max-w-full flex-col gap-2 px-4 pb-4 md:px-5": true,
          "md:mx-auto md:max-w-[var(--tenon-thread-width,640px)]": props.centered,
        }}
      >
        <For each={props.writes}>{(write) => <AgentWriteCard write={write} store={writes!} />}</For>
      </div>
    </Show>
  )
}

export function AgentWritesDone(props: { writes: ReadonlyArray<AgentWrite>; centered?: boolean }) {
  const writes = useAgentWrites()
  const language = useLanguage()
  return (
    <Show when={writes && props.writes.length > 0}>
      <div
        data-slot="agent-writes-done"
        classList={{
          "flex w-full min-w-0 max-w-full flex-col px-4 pb-4 md:px-5": true,
          "md:mx-auto md:max-w-[var(--tenon-thread-width,640px)]": props.centered,
        }}
      >
        <section
          aria-label={language.plural("secondBrain.agentWrites.doneForYou", props.writes.length, {
            count: props.writes.length.toLocaleString(language.intl()),
          })}
          class="animate-enter flex flex-col rounded-[16px] bg-v2-background-bg-layer-01 py-1 shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)]"
        >
          <h3 class="m-0 px-3 pb-1 pt-2 type-caption text-v2-text-text-muted">
            {language.plural("secondBrain.agentWrites.doneForYou", props.writes.length, {
              count: props.writes.length.toLocaleString(language.intl()),
            })}
          </h3>
          <DoneRows writes={props.writes} store={writes!} />
        </section>
      </div>
    </Show>
  )
}

function DoneRows(props: { writes: ReadonlyArray<AgentWrite>; store: AgentWrites }) {
  const language = useLanguage()
  const navigate = useNavigate()
  const server = useServer()
  createEffect(() => {
    for (const write of props.writes) if (write.phase === "done" && !write.hidden) props.store.hide(write.id)
  })
  const rows = (): ReadonlyArray<AgentWriteRow> =>
    props.writes.map((write) => {
      const undoable = write.undo && !write.failed
      return {
        id: write.id,
        kind: write.kind,
        writing: write.phase === "started" && !write.failed,
        headline: headline(language, write),
        open: openHref(write, server.key) ? language.t("secondBrain.agentWrites.open") : undefined,
        status:
          undoable && write.undoState !== "idle" && write.undoState !== "pending"
            ? language.t(undoStatus(write.undoState))
            : undefined,
        undo:
          undoable && ["idle", "pending", "failed"].includes(write.undoState)
            ? language.t("secondBrain.agentWrites.undo")
            : undefined,
        pending: write.undoState === "pending",
      }
    })
  let list!: HTMLUListElement
  useIsland(
    (bindings) =>
      new bindings.AgentWriteRows(
        list,
        rows(),
        (id) => {
          const write = props.writes.find((item) => item.id === id)
          const target = write && openHref(write, server.key)
          if (target) navigate(target)
        },
        (id) => void props.store.undo(id),
      ),
    rows,
    (island) => island.update(rows()),
  )
  return <ul ref={list} class="m-0 flex list-none flex-col p-0" />
}

export function AgentWriteCard(props: { write: AgentWrite; store: AgentWrites }) {
  const language = useLanguage()
  const [shown, setShown] = createSignal(false)
  const writing = () => props.write.phase === "started" && !props.write.failed
  const expanded = () => writing() || shown()
  seenWhenSaved(() => props.write, props.store)
  return (
    <section
      data-agent-write
      data-variant="inline"
      data-kind={props.write.kind}
      data-phase={props.write.phase}
      aria-label={language.t(`secondBrain.agentWrites.kind.${props.write.kind}`)}
      class="animate-enter w-full rounded-[12px] border border-v2-border-border-muted bg-v2-background-bg-layer-01"
    >
      <div class="flex min-h-10 items-center gap-2 px-3 py-1.5">
        <StatusDot active={writing()} />
        <span class="min-w-0 flex-1 truncate text-[13px] text-v2-text-text-base">
          <Headline write={props.write} />
        </span>
        <Show when={!writing()}>
          <Actions write={props.write} store={props.store}>
            <ButtonV2 size="small" variant="ghost" aria-expanded={shown()} onClick={() => setShown((value) => !value)}>
              {language.t(shown() ? "secondBrain.agentWrites.hide" : "secondBrain.agentWrites.show")}
            </ButtonV2>
          </Actions>
        </Show>
      </div>
      <Grow open={expanded()}>
        <div class="px-3 pb-3">
          <AgentWritePreview kind={props.write.kind} preview={props.write.preview} typing={writing()} />
        </div>
      </Grow>
    </section>
  )
}

export function AgentWritePill() {
  const writes = useAgentWrites()
  const location = useLocation()
  const current = createMemo(() => {
    const store = writes
    if (!store) return undefined
    return pillWrite(store.writes(), sessionFromPath(location.pathname), Date.now())
  })
  const shown = createMemo<AgentWrite | undefined>((previous) => current() ?? previous)
  return (
    <div class="pointer-events-none absolute inset-x-0 top-2 z-50 flex justify-center px-4">
      <Presence
        when={!!current()}
        class="flex min-w-0 max-w-full justify-center"
        enterClass="animate-enter"
        exitClass="animate-[v2-motion-exit_var(--v2-duration-exit)_var(--v2-ease-emphasized-accelerate)_forwards] motion-reduce:animate-none"
      >
        <Show when={writes && shown()} keyed>
          {(write) => <Pill write={write} store={writes!} />}
        </Show>
      </Presence>
    </div>
  )
}

function Pill(props: { write: AgentWrite; store: AgentWrites }) {
  const language = useLanguage()
  const [held, setHeld] = createSignal(false)
  const writing = () => props.write.phase === "started" && !props.write.failed
  createEffect(() => {
    if (writing() || held() || props.write.undoState === "pending") return
    const timer = setTimeout(() => props.store.hide(props.write.id), PILL_HIDE_MS)
    onCleanup(() => clearTimeout(timer))
  })
  return (
    <section
      data-agent-write
      data-variant="pill"
      data-kind={props.write.kind}
      data-phase={props.write.phase}
      role="status"
      aria-label={language.t(`secondBrain.agentWrites.kind.${props.write.kind}`)}
      class="pointer-events-auto w-fit max-w-[min(560px,100%)] rounded-[16px] bg-v2-background-bg-floating shadow-[var(--v2-elevation-floating)]"
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocusIn={() => setHeld(true)}
      onFocusOut={() => setHeld(false)}
    >
      <div class="flex min-h-9 items-center gap-2 px-3 py-1">
        <StatusDot active={writing()} />
        <span class="min-w-0 truncate text-[13px] text-v2-text-text-base">
          <Show when={writing() || props.write.failed} fallback={language.t("secondBrain.agentWrites.saved")}>
            <Headline write={props.write} />
          </Show>
        </span>
        <Show when={!writing() && props.write.target}>
          <span class="min-w-0 truncate text-[13px] text-v2-text-text-muted">{props.write.target}</span>
        </Show>
        <Show when={!writing()}>
          <Actions write={props.write} store={props.store} />
        </Show>
      </div>
      <Grow open={writing()}>
        <div class="px-3 pb-3" classList={{ "w-[min(480px,calc(100vw-64px))]": writing() }}>
          <AgentWritePreview kind={props.write.kind} preview={props.write.preview} typing={writing()} />
        </div>
      </Grow>
    </section>
  )
}

function seenWhenSaved(write: () => AgentWrite, store: AgentWrites) {
  createEffect(() => {
    if (write().phase === "done" && !write().hidden) store.hide(write().id)
  })
}

function headline(language: ReturnType<typeof useLanguage>, write: AgentWrite) {
  const kind = language.t(`secondBrain.agentWrites.kind.${write.kind}`)
  const target = write.target
  const action =
    COMMAND_KINDS.includes(write.kind) && !write.failed
      ? language.t(`secondBrain.agentWrites.action.${write.kind as "project" | "thread" | "steer" | "stop"}`, {
          target,
        })
      : undefined
  return (
    action ??
    (write.failed
      ? language.t("secondBrain.agentWrites.failed", { kind })
      : write.phase === "started"
        ? language.t("secondBrain.agentWrites.writing", { kind, target })
        : language.t("secondBrain.agentWrites.savedTo", { kind, target }))
  )
}

function Headline(props: { write: AgentWrite }) {
  const language = useLanguage()
  return <>{headline(language, props.write)}</>
}

const undoStatus = (state: AgentWrite["undoState"]) =>
  state === "undone"
    ? "secondBrain.agentWrites.undone"
    : state === "changed"
      ? "secondBrain.agentWrites.changed"
      : "secondBrain.agentWrites.undoFailed"

function Actions(props: { write: AgentWrite; store: AgentWrites; children?: JSX.Element }) {
  const language = useLanguage()
  const navigate = useNavigate()
  const server = useServer()
  const href = () => openHref(props.write, server.key)
  const undoable = () => ["idle", "pending", "failed"].includes(props.write.undoState)
  return (
    <div class="flex shrink-0 items-center gap-1">
      <Show when={href()}>
        {(target) => (
          <ButtonV2 size="small" variant="ghost" onClick={() => navigate(target())}>
            {language.t("secondBrain.agentWrites.open")}
          </ButtonV2>
        )}
      </Show>
      <Show when={props.write.undo && !props.write.failed}>
        <Show when={props.write.undoState !== "idle" && props.write.undoState !== "pending"}>
          <span class="px-1 text-[13px] text-v2-text-text-muted" role="status">
            {language.t(undoStatus(props.write.undoState))}
          </span>
        </Show>
        <Show when={undoable()}>
          <ButtonV2
            size="small"
            variant="ghost"
            disabled={props.write.undoState === "pending"}
            onClick={() => void props.store.undo(props.write.id)}
          >
            {language.t("secondBrain.agentWrites.undo")}
          </ButtonV2>
        </Show>
      </Show>
      {props.children}
    </div>
  )
}

function StatusDot(props: { active: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-slot="agent-write-dot"
      class="size-2 shrink-0 rounded-full"
      classList={{
        "bg-v2-icon-icon-accent running-pulse": props.active,
        "bg-v2-icon-icon-muted": !props.active,
      }}
    />
  )
}

function Grow(props: { open: boolean; children: JSX.Element }) {
  const reduced = prefersReducedMotion()
  const [mounted, setMounted] = createSignal(reduced)
  onMount(() => {
    if (reduced) return
    const frame = requestAnimationFrame(() => setMounted(true))
    onCleanup(() => cancelAnimationFrame(frame))
  })
  return <Reveal open={props.open && mounted()}>{props.children}</Reveal>
}
