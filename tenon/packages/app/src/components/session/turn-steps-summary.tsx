import { For, Index, Show, createEffect, createMemo, createSignal, lazy, on, onCleanup, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import type { Part, ReasoningPart, ToolPart } from "@opencode-ai/sdk/v2"
import { Icon } from "@tenon/ui/v2/icon"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import { ScrollView } from "@tenon/ui/scroll-view"
import { TextShimmer } from "@tenon/ui/text-shimmer"
import { Icon as StepIcon } from "@tenon/ui/icon"
import {
  blockedBy,
  delegationOf,
  isDeclined,
  isStopped,
  stepIcon,
  stepOf,
  stepVerbKey,
  summarizeTurn,
  subagentName,
  type StepKind,
  type TurnSteps,
} from "@tenon/session-ui/step-kind"
import { readPartText } from "@tenon/session-ui/message-part-text"
import type { ViewDiff } from "@tenon/session-ui/session-diff"
import { useData } from "@tenon/session-ui/context"
import { useLanguage } from "@/context/language"
import { useSettings } from "@/context/settings"
import { DiffChanges } from "@tenon/ui/diff-changes"
import { useFileComponent } from "@tenon/ui/context/file"
import { Dynamic } from "solid-js/web"
import { editDiffs } from "./step-diff"
import { workspaceRelative } from "./step-path"
import {
  SubagentLane,
  childLaneSteps,
  laneHarness,
  laneTokens,
  subagentLanes,
  taskSessionID,
  visibleLanes,
} from "./subagent-lane"
import { HarnessIcon } from "@/components/harness-icon"
import { useServer } from "@/context/server"
import { useServerSync } from "@/context/server-sync"
import { needsYou } from "@/pages/activity-runs"
import { threadState } from "@/features/second-brain/sidebar-grouping"
import { sessionHref } from "@/utils/session-route"
import { normalizeSessionInfo } from "@/utils/session"
import { useNavigate } from "@solidjs/router"
import { threadCards } from "./delegated-threads"
import { ThreadCardRow } from "./thread-card"

const Markdown = lazy(() => import("@tenon/session-ui/markdown").then((module) => ({ default: module.Markdown })))
import "./turn-steps-summary.css"

const KIND_ORDER: StepKind[] = [
  "read",
  "search",
  "edit",
  "run",
  "fetch",
  "mcp",
  "skill",
  "subagent",
  "thread",
  "todo",
  "question",
  "other",
]

export function stepCountPhrases(language: ReturnType<typeof useLanguage>, counts: TurnSteps["counts"]) {
  return stepCounts(counts).map((item) => stepCountPhrase(language, item.kind, item.count))
}

function stepCounts(counts: TurnSteps["counts"]) {
  return KIND_ORDER.flatMap((kind) => {
    const count = counts[kind]
    return count ? [{ kind, count }] : []
  })
}

function stepCountPhrase(language: ReturnType<typeof useLanguage>, kind: StepKind, count: number) {
  return language.plural(`secondBrain.turnSteps.${kind}`, count, { count: count.toLocaleString(language.intl()) })
}

export function stepsSpan(parts: readonly Part[], from?: number) {
  const times = parts.flatMap((part) => {
    if (part.type === "reasoning") return [part.time]
    if (part.type === "tool" && part.state.status !== "pending") return [part.state.time]
    return []
  })
  const starts = times.map((time) => time.start)
  const ends = times.flatMap((time) => ("end" in time && typeof time.end === "number" ? [time.end] : []))
  const start = from ?? (starts.length ? Math.min(...starts) : undefined)
  const end = ends.length ? Math.max(...ends) : undefined
  const durationMs = start === undefined || end === undefined || end < start ? undefined : end - start
  return { start, durationMs }
}

export function hasVisibleSteps(parts: readonly Part[], text: (part: ReasoningPart) => string | undefined) {
  return parts.some((part) => part.type === "tool" || (part.type === "reasoning" && !!text(part)?.trim()))
}

export function foldDuration(height: number) {
  return Math.round(Math.min(700, Math.max(300, 220 + height * 0.5)))
}

const GROUPED = new Set<StepKind>(["read", "search", "edit", "run", "fetch"])
const isRunning = (part: ToolPart) => part.state.status === "pending" || part.state.status === "running"
const isFailed = (part: ToolPart) => part.state.status === "error" && !isDeclined(part) && !isStopped(part)

export function blockedNote(part: ToolPart) {
  const blocked = blockedBy(part)
  if (!blocked) return undefined
  const key =
    blocked.reason === "rules" ? "secondBrain.turnSteps.blockedByRules" : "secondBrain.turnSteps.blockedByError"
  return { key, action: blocked.action } as const
}

const isSubagent = (part: ToolPart) => stepOf(part).kind === "subagent"
const codeTarget = (kind: StepKind) =>
  kind === "read" || kind === "search" || kind === "edit" || kind === "run" || kind === "fetch"
const isThinking = (part: ReasoningPart) => part.time?.end === undefined
const stepRunning = (part: ToolPart | ReasoningPart) => (part.type === "tool" ? isRunning(part) : isThinking(part))

export function tickerStep(parts: readonly Part[]) {
  const steps = parts.filter(
    (part): part is ToolPart | ReasoningPart =>
      (part.type === "tool" && !isSubagent(part)) || part.type === "reasoning",
  )
  return steps.findLast(stepRunning) ?? steps.at(-1)
}

export function reasoningTopic(text: string) {
  const markdown = text.replace(/\r\n?/g, "\n")
  const title = markdown
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => /^#{1,6}\s+\S/.test(line) || /^\*\*[^*]+\*\*:?$/.test(line))
  if (title) return plain(title)
  const paragraph = markdown
    .split(/\n\s*\n/)
    .map((item) => item.trim())
    .findLast(Boolean)
  return paragraph ? plain(paragraph.split(/(?<=[.!?])\s+/)[0] ?? paragraph) : undefined
}

function plain(value: string) {
  return (
    value
      .replace(/^#{1,6}\s+/, "")
      .replace(/[*_`]/g, "")
      .replace(/\s+/g, " ")
      .replace(/:$/, "")
      .trim() || undefined
  )
}

function keepInPlace(element: Element) {
  const scroller = scrollParent(element)
  if (!scroller) return
  let anchoring = scroller.style.overflowAnchor
  const suppress = () => {
    if (scroller.style.overflowAnchor === "none") return
    anchoring = scroller.style.overflowAnchor
    scroller.style.overflowAnchor = "none"
  }
  suppress()
  const start = element.getBoundingClientRect().top
  const until = performance.now() + 700
  const correct = () => {
    if (!element.isConnected) return
    suppress()
    const drift = element.getBoundingClientRect().top - start
    if (Math.abs(drift) >= 1) scroller.scrollTop += drift
  }
  const observer = new ResizeObserver(correct)
  const card = element.closest('[data-slot="turn-steps"]')
  if (card) observer.observe(card)
  if (scroller.firstElementChild) observer.observe(scroller.firstElementChild)
  const step = () => {
    correct()
    if (element.isConnected && performance.now() < until) return requestAnimationFrame(step)
    observer.disconnect()
    scroller.style.overflowAnchor = anchoring
  }
  requestAnimationFrame(step)
}

function scrollParent(element: Element) {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY
    if ((overflow === "auto" || overflow === "scroll") && node.scrollHeight > node.clientHeight) return node
  }
  return undefined
}

export function toolDetail(part: ToolPart) {
  const state = part.state
  if (state.status === "error") return state.error
  const raw =
    state.status === "completed"
      ? state.output
      : state.status === "running" && typeof state.metadata?.output === "string"
        ? state.metadata.output
        : undefined
  if (raw === undefined) return undefined
  // oxlint-disable-next-line no-control-regex
  const output = raw
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .trim()
    .slice(0, 20_000)
  const step = stepOf(part)
  if (step.kind === "run" && step.target) return output ? `$ ${step.target}\n\n${output}` : `$ ${step.target}`
  return output || undefined
}

export type RunKeys = { keys: string[]; byPart: ReadonlyMap<string, string> }

export function assignRunKeys(runs: readonly (readonly Part[])[], previous: ReadonlyMap<string, string>): RunKeys {
  const used = new Set<string>()
  const keys = runs.map((run) => {
    const inherited = run.map((part) => previous.get(part.id)).find((key) => key !== undefined && !used.has(key))
    const own = run.map((part) => part.id).find((id) => !used.has(id))
    const key = inherited ?? own ?? `${run[0]?.id ?? "run"}:${used.size}`
    used.add(key)
    return key
  })
  const byPart = new Map(runs.flatMap((run, index) => run.map((part) => [part.id, keys[index]!] as const)))
  return { keys, byPart }
}

export function stepKeys(parts: readonly (Part | undefined)[]) {
  return parts.flatMap((part) => (part ? [part.id] : []))
}

export function sameDiffs(a: readonly ViewDiff[], b: readonly ViewDiff[]) {
  return a.length === b.length && a.every((diff, index) => sameDiff(diff, b[index]!))
}

function sameDiff(a: ViewDiff, b: ViewDiff) {
  if (a.file !== b.file || a.additions !== b.additions || a.deletions !== b.deletions || a.status !== b.status)
    return false
  return sameFileDiff(a.fileDiff, b.fileDiff)
}

export function sameFileDiff(a: ViewDiff["fileDiff"], b: ViewDiff["fileDiff"]) {
  if (a === b) return true
  return (
    a.name === b.name &&
    a.hunks.length === b.hunks.length &&
    a.additionLines.join("") === b.additionLines.join("") &&
    a.deletionLines.join("") === b.deletionLines.join("")
  )
}

const toolOf = (part: Part | undefined) => (part?.type === "tool" ? part : undefined)
const reasoningOf = (part: Part | undefined) => (part?.type === "reasoning" ? part : undefined)

export { subagentLanes, type LaneStep } from "./subagent-lane"

export function formatTurnDuration(language: ReturnType<typeof useLanguage>, ms: number | undefined) {
  if (ms === undefined || !(ms >= 0)) return
  const total = Math.round(ms / 1000)
  const number = (value: number) => value.toLocaleString(language.intl())
  if (total < 60) return language.t("ui.message.duration.seconds", { count: number(total) })
  return language.t("ui.message.duration.minutesSeconds", {
    minutes: number(Math.floor(total / 60)),
    seconds: number(total % 60),
  })
}

export function TurnStepsSummary(props: {
  parts: Part[]
  working: boolean
  startedAt?: number
  durationMs?: number
  open: boolean
  onToggle: (open: boolean) => void
  onResize?: () => void
  onOpenSubagent?: (part?: ToolPart) => void
  layout?: "grouped" | "rows"
}) {
  const language = useLanguage()
  const settings = useSettings()
  const summary = createMemo(() => summarizeTurn(props.parts))
  const counts = createMemo(() => stepCounts(summary().counts))
  const transcript = () => props.layout === "rows" && props.working
  const shown = () => transcript() || props.open
  const live = () => props.working && !shown()
  const data = useData()
  const fileComponent = useFileComponent()
  const ticker = createMemo(
    () => {
      const part = live() ? tickerStep(props.parts) : undefined
      if (!part) return undefined
      if (part.type === "tool") return { part }
      return { part, topic: reasoningTopic(readPartText(data.store.part_text_accum_delta, part)) }
    },
    undefined,
    { equals: (a, b) => a?.part === b?.part && a?.topic === b?.topic },
  )
  const childParts = (sessionID: string) =>
    (data.store.message[sessionID] ?? []).flatMap((message) => data.store.part[message.id] ?? [])
  const childID = (part: ToolPart) => taskSessionID(part, data.store.session)
  const childSteps = (part: ToolPart) => {
    const id = childID(part)
    return id ? childLaneSteps(childParts(id)) : undefined
  }
  const childStatus = (id: string) => data.store.session_status[id]?.type
  const lanes = createMemo(() =>
    shown() ? [] : visibleLanes(subagentLanes(props.parts, childSteps, childStatus), props.working),
  )
  const server = useServer()
  const serverSync = useServerSync()
  const navigate = useNavigate()
  const openThread = (sessionID: string) => navigate(sessionHref(server.key, sessionID))
  const cards = createMemo(() =>
    threadCards(props.parts, {
      session: (id) => {
        const info = serverSync().session.get(id)
        return info ? normalizeSessionInfo(info) : undefined
      },
      state: (id) => {
        const synced = serverSync().session.data
        return threadState(synced.session_status[id], needsYou(synced, id))
      },
    }),
  )
  const childSession = (part: ToolPart) => {
    const id = childID(part)
    return id ? data.store.session.find((session) => session.id === id) : undefined
  }
  const [body, setBody] = createStore({
    mounted: shown(),
    animate: false,
    expanded: {} as Record<string, boolean>,
    seen: {} as Record<string, boolean>,
  })
  let bodyEl: HTMLDivElement | undefined
  createEffect(
    on(
      () => shown(),
      (open, previous) => {
        if (open) setBody("mounted", true)
        if (open && previous === false) setBody("animate", true)
        const rows = bodyEl?.querySelector<HTMLElement>('[data-slot="turn-steps-rows"]')
        if (!open && previous && rows)
          bodyEl?.style.setProperty("--turn-steps-close", `${foldDuration(rows.scrollHeight)}ms`)
      },
    ),
  )
  const [arriving, setArriving] = createSignal(false)
  createEffect(() => {
    if (!body.mounted) return
    const frame = requestAnimationFrame(() => setArriving(true))
    onCleanup(() => cancelAnimationFrame(frame))
  })
  const fresh = () => (untrack(arriving) ? "" : undefined)
  const toggle = (id: string, anchor: Element, open = !!body.expanded[id]) => {
    props.onResize?.()
    keepInPlace(anchor)
    if (body.seen[id] || open) {
      setBody("seen", id, true)
      return setBody("expanded", id, !open)
    }
    setBody("seen", id, true)
    requestAnimationFrame(() => setBody("expanded", id, true))
  }
  const [now, setNow] = createSignal(Date.now())
  createEffect(() => {
    if (!props.working) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    onCleanup(() => clearInterval(timer))
  })
  const elapsed = (start: number | undefined) =>
    start === undefined ? undefined : formatTurnDuration(language, Math.max(0, now() - start))
  const title = () => {
    if (props.working) {
      const duration = elapsed(props.startedAt)
      return duration
        ? language.t("secondBrain.turnSteps.workingFor", { duration })
        : language.t("secondBrain.turnSteps.working")
    }
    const duration = formatTurnDuration(language, props.durationMs)
    if (!duration) return language.t("secondBrain.turnSteps.workedNoDuration")
    return language.t("secondBrain.turnSteps.worked", { duration })
  }

  const label = (part: ToolPart) => {
    const step = stepOf(part)
    if (step.kind === "subagent") {
      const named = subagentName(part.state.input)
      const name = named.name ?? named.tag
      if (name) return name
    }
    return language.t(stepVerbKey(step.kind, isRunning(part)))
  }
  const rowTarget = (part: ToolPart) => {
    const step = stepOf(part)
    if (step.kind !== "subagent") return step.target
    const named = subagentName(part.state.input)
    return named.name ? named.tag : undefined
  }
  const shortTarget = (target: string) => workspaceRelative(target, data.directory)
  const fullTitle = (target: string) => (shortTarget(target) === target ? undefined : target)
  const startsOpen = (part: ToolPart) => {
    const kind = stepOf(part).kind
    if (kind === "run") return settings.general.shellToolPartsExpanded()
    if (kind === "edit") return settings.general.editToolPartsExpanded()
    return false
  }
  const openable = (part: ToolPart) => {
    if (part.tool === "acp_subagent" || laneHarness(part) !== undefined) return props.onOpenSubagent
    const thread = delegationOf(part)
    const id = thread?.via === "thread" ? thread.sessionID : undefined
    return id ? () => openThread(id) : undefined
  }
  const startOf = (part: ToolPart) => (part.state.status === "running" ? part.state.time.start : undefined)
  const tookOf = (part: ToolPart) => {
    const state = part.state
    if (state.status !== "completed" && state.status !== "error") return undefined
    const ms = state.time.end - state.time.start
    return ms >= 1000 ? formatTurnDuration(language, ms) : undefined
  }

  const stepRow = (part: () => Part | undefined, index: () => number) => (
    <>
      <Show when={toolOf(part())}>
        {(tool) => {
          const detail = createMemo(() => toolDetail(tool()))
          const diffs = createMemo(() => editDiffs(tool()), [], { equals: sameDiffs })
          const expandable = () => diffs().length > 0 || !!detail()
          const open = () => body.expanded[tool().id] ?? (expandable() && startsOpen(tool()))
          const mounted = () => body.seen[tool().id] || open()
          const step = () => stepOf(tool())
          return (
            <div
              data-slot="turn-steps-item"
              data-timeline-part-id={tool().id}
              data-new={fresh()}
              style={{ "--i": index() }}
              class="flex min-w-0 flex-col"
            >
              <button
                type="button"
                data-slot="turn-steps-row"
                data-running={isRunning(tool()) ? "" : undefined}
                tabIndex={shown() ? 0 : -1}
                aria-expanded={expandable() ? open() : undefined}
                class="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-[12px] bg-v2-background-bg-layer-02 px-2.5 py-1.5 text-left text-[13px] leading-5 text-v2-text-text-base transition-colors hover:bg-v2-background-bg-layer-03 focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
                onClick={(event) => {
                  const opener = openable(tool())
                  if (opener) return opener(tool())
                  if (expandable()) toggle(tool().id, event.currentTarget, open())
                }}
              >
                <Show
                  when={laneHarness(tool())}
                  fallback={
                    <StepIcon name={stepIcon(step().kind)} size="small" class="shrink-0 text-v2-text-text-muted" />
                  }
                >
                  {(harness) => (
                    <span data-slot="turn-steps-row-harness" class="flex shrink-0 items-center">
                      <HarnessIcon instance={{ id: harness(), name: harness() }} class="size-3.5" tone="brand" />
                    </span>
                  )}
                </Show>
                <span class="shrink-0 [font-weight:500]" classList={{ "text-v2-text-text-critical": isFailed(tool()) }}>
                  {label(tool())}
                </span>
                <Show when={rowTarget(tool())}>
                  {(target) => (
                    <span
                      class="min-w-0 truncate text-v2-text-text-muted"
                      classList={{ "font-mono text-[12px]": codeTarget(step().kind) }}
                      title={fullTitle(target())}
                    >
                      {shortTarget(target())}
                    </span>
                  )}
                </Show>
                <span class="flex-1" />
                <Show when={isDeclined(tool())}>
                  <span data-slot="turn-steps-declined" class="shrink-0 text-[12px] text-v2-text-text-muted">
                    {language.t("secondBrain.turnSteps.declinedStep")}
                  </span>
                </Show>
                <Show when={blockedNote(tool())}>
                  {(note) => (
                    <span data-slot="turn-steps-blocked" class="shrink-0 text-[12px] text-v2-text-text-muted">
                      {language.t(note().key, { action: note().action })}
                    </span>
                  )}
                </Show>
                <Show when={isStopped(tool())}>
                  <span data-slot="turn-steps-stopped" class="shrink-0 text-[12px] text-v2-text-text-muted">
                    {language.t("secondBrain.turnSteps.stoppedStep")}
                  </span>
                </Show>
                <Show when={isRunning(tool())}>
                  <span class="flex size-3 shrink-0 items-center justify-center" data-slot="turn-steps-step-running">
                    <span class="size-1.5 rounded-full bg-v2-icon-icon-accent running-pulse" />
                  </span>
                </Show>
                <Show when={diffs().length > 0}>
                  <DiffChanges changes={diffs()} class="shrink-0 text-[12px]" />
                </Show>
                <Show when={tookOf(tool())}>
                  {(took) => <span class="shrink-0 tabular-nums text-[12px] text-v2-text-text-muted">{took()}</span>}
                </Show>
                <Show when={expandable() || openable(tool())}>
                  <Icon
                    name="chevron-right"
                    size="small"
                    class="shrink-0 text-v2-text-text-muted transition-transform motion-reduce:transition-none"
                    classList={{ "rotate-90 rtl:-rotate-90": open() }}
                  />
                </Show>
              </button>
              <Show when={mounted() && diffs().length > 0}>
                <div data-slot="turn-steps-reveal" data-open={open() ? "" : undefined}>
                  <div>
                    <ScrollView
                      data-slot="turn-steps-detail"
                      class="mt-1 max-h-96 rounded-[10px] bg-v2-background-bg-base"
                    >
                      <Index each={diffs()}>
                        {(diff) => {
                          const fileDiff = createMemo(() => diff().fileDiff, undefined, { equals: sameFileDiff })
                          return (
                            <div data-slot="turn-steps-diff" class="flex min-w-0 flex-col">
                              <Show when={diffs().length > 1}>
                                <div class="flex min-w-0 items-center gap-2 px-3 pt-2 text-[12px] text-v2-text-text-muted">
                                  <span class="min-w-0 truncate font-mono" title={fullTitle(diff().file)}>
                                    {shortTarget(diff().file)}
                                  </span>
                                  <DiffChanges changes={diff()} class="shrink-0" />
                                </div>
                              </Show>
                              <Dynamic component={fileComponent} mode="diff" fileDiff={fileDiff()} />
                            </div>
                          )
                        }}
                      </Index>
                    </ScrollView>
                  </div>
                </div>
              </Show>
              <Show when={mounted() && diffs().length === 0 ? detail() : undefined}>
                {(text) => (
                  <div data-slot="turn-steps-reveal" data-open={open() ? "" : undefined}>
                    <div>
                      <ScrollView
                        data-slot="turn-steps-detail"
                        class="mt-1 max-h-60 rounded-[10px] bg-v2-background-bg-base"
                      >
                        <pre class="m-0 whitespace-pre-wrap break-words px-3 py-2 font-mono text-[12px] leading-[18px] text-v2-text-text-muted">
                          {text()}
                        </pre>
                      </ScrollView>
                    </div>
                  </div>
                )}
              </Show>
            </div>
          )
        }}
      </Show>
      <Show when={reasoningOf(part())}>
        {(note) => {
          const text = () => readPartText(data.store.part_text_accum_delta, note())
          const open = () => !!body.expanded[note().id]
          return (
            <Show when={text()}>
              <div
                data-slot="turn-steps-note"
                data-new={fresh()}
                data-running={isThinking(note()) ? "" : undefined}
                style={{ "--i": index() }}
                role="button"
                tabIndex={shown() ? 0 : -1}
                aria-expanded={open()}
                class="flex w-full min-w-0 items-start gap-2 rounded-[12px] px-2.5 py-1 text-[13px] leading-5 text-v2-text-text-muted transition-colors select-text hover:bg-v2-background-bg-layer-02 focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
                onClick={(event) => {
                  if (window.getSelection()?.toString()) return
                  toggle(note().id, event.currentTarget)
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return
                  event.preventDefault()
                  toggle(note().id, event.currentTarget)
                }}
              >
                <StepIcon name="brain" size="small" class="mt-0.5 shrink-0" />
                <div data-slot="turn-steps-note-text" data-open={open() ? "" : undefined} class="min-w-0 flex-1">
                  <Markdown text={text()} class="text-[13px] leading-5" />
                </div>
              </div>
            </Show>
          )
        }}
      </Show>
    </>
  )
  const groupRow = (key: string, run: () => ToolPart[], index: () => number) => {
    const id = () => `group:${key}`
    const open = () => !!body.expanded[id()]
    const kind = () => stepOf(run()[0]).kind
    const diffs = createMemo(() => run().flatMap(editDiffs))
    const targets = createMemo(() => run().flatMap((part) => stepOf(part).target ?? []))
    return (
      <div data-slot="turn-steps-item" data-new={fresh()} style={{ "--i": index() }} class="flex min-w-0 flex-col">
        <button
          type="button"
          data-slot="turn-steps-row"
          tabIndex={shown() ? 0 : -1}
          aria-expanded={open()}
          class="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-[12px] bg-v2-background-bg-layer-02 px-2.5 py-1.5 text-left text-[13px] leading-5 text-v2-text-text-base transition-colors hover:bg-v2-background-bg-layer-03 focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
          onClick={(event) => toggle(id(), event.currentTarget)}
        >
          <StepIcon name={stepIcon(kind())} size="small" class="shrink-0 text-v2-text-text-muted" />
          <span class="shrink-0 [font-weight:500]" classList={{ "text-v2-text-text-critical": run().some(isFailed) }}>
            {stepCountPhrase(language, kind(), run().length)}
          </span>
          <span
            class="min-w-0 truncate text-v2-text-text-muted"
            classList={{ "font-mono text-[12px]": codeTarget(kind()) }}
            title={targets().some((target) => fullTitle(target)) ? targets().join("\n") : undefined}
          >
            {targets().map(shortTarget).join(", ")}
          </span>
          <span class="flex-1" />
          <Show when={run().some(isRunning)}>
            <span class="flex size-3 shrink-0 items-center justify-center" data-slot="turn-steps-step-running">
              <span class="size-1.5 rounded-full bg-v2-icon-icon-accent running-pulse" />
            </span>
          </Show>
          <Show when={diffs().length > 0}>
            <DiffChanges changes={diffs()} class="shrink-0 text-[12px]" />
          </Show>
          <Icon
            name="chevron-right"
            size="small"
            class="shrink-0 text-v2-text-text-muted transition-transform motion-reduce:transition-none"
            classList={{ "rotate-90 rtl:-rotate-90": open() }}
          />
        </button>
        <Show when={body.seen[id()]}>
          <div data-slot="turn-steps-reveal" data-open={open() ? "" : undefined}>
            <div>
              <div class="mt-1 flex flex-col gap-1 ps-4">
                <For each={stepKeys(run())}>
                  {(key, at) => stepRow(() => run().find((part) => part.id === key), at)}
                </For>
              </div>
            </div>
          </div>
        </Show>
      </div>
    )
  }
  const runs = createMemo(() =>
    props.parts.reduce<Part[][]>((list, part) => {
      const last = list.at(-1)
      const kind = part.type === "tool" && props.layout !== "rows" ? stepOf(part).kind : undefined
      if (kind && GROUPED.has(kind) && last?.[0]?.type === "tool" && stepOf(last[0]).kind === kind) last.push(part)
      else list.push([part])
      return list
    }, []),
  )
  const runKeys = createMemo<RunKeys>((previous) => assignRunKeys(runs(), previous.byPart), {
    keys: [],
    byPart: new Map(),
  })
  const runByKey = createMemo(() => new Map(runKeys().keys.map((key, index) => [key, runs()[index] ?? []] as const)))

  return (
    <div
      data-slot="turn-steps"
      data-layout={props.layout ?? "grouped"}
      data-transcript={transcript() ? "" : undefined}
      class="flex w-full min-w-0 flex-col rounded-[10px] transition-colors motion-reduce:transition-none"
      classList={{
        "bg-v2-background-bg-layer-01 shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)]": !transcript(),
      }}
    >
      <button
        type="button"
        data-component="turn-steps-summary"
        data-state={props.open ? "open" : "closed"}
        data-working={props.working ? "" : undefined}
        aria-expanded={props.open}
        class="flex h-[26px] w-full min-w-0 items-center gap-2 rounded-[10px] px-2.5 text-left text-[12px] leading-4 text-v2-text-text-muted transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base motion-reduce:transition-none"
        onClick={(event) => {
          keepInPlace(event.currentTarget)
          props.onToggle(!props.open)
        }}
      >
        <Show
          when={props.working}
          fallback={<Icon name="check" size="small" class="size-3 shrink-0 text-v2-text-text-muted" />}
        >
          <span class="flex size-3 shrink-0 items-center justify-center" data-slot="turn-steps-running">
            <span class="size-1.5 rounded-full bg-v2-icon-icon-accent running-pulse" />
          </span>
        </Show>
        <span data-slot="turn-steps-title" class="shrink-0 [font-weight:500] tabular-nums text-v2-text-text-base">
          <TextShimmer text={title()} active={props.working} />
        </span>
        <Show when={counts().length > 0}>
          <span class="h-[11px] w-px shrink-0 bg-v2-border-border-muted" aria-hidden="true" />
        </Show>
        <span data-slot="turn-steps-counts" class="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden">
          <For each={counts()}>
            {(item) => (
              <TooltipV2 placement="top" class="shrink-0" value={stepCountPhrase(language, item.kind, item.count)}>
                <span
                  data-slot="turn-steps-count"
                  class="flex shrink-0 items-center gap-1 text-[11.5px] tabular-nums text-v2-text-text-muted"
                >
                  <StepIcon name={stepIcon(item.kind)} size="small" class="size-3" aria-hidden="true" />
                  <span aria-hidden="true">{item.count.toLocaleString(language.intl())}</span>
                  <span class="sr-only">{stepCountPhrase(language, item.kind, item.count)}</span>
                </span>
              </TooltipV2>
            )}
          </For>
        </span>
        <Show when={summary().failed > 0}>
          <span data-slot="turn-steps-failed" class="shrink-0 text-[11.5px] text-v2-text-text-critical">
            {language.plural("secondBrain.turnSteps.failed", summary().failed, {
              count: summary().failed.toLocaleString(language.intl()),
            })}
          </span>
        </Show>
        <Show when={summary().declined > 0}>
          <span data-slot="turn-steps-declined" class="shrink-0 text-[11.5px] text-v2-text-text-muted">
            {language.plural("secondBrain.turnSteps.declined", summary().declined, {
              count: summary().declined.toLocaleString(language.intl()),
            })}
          </span>
        </Show>
        <Icon
          name="chevron-right"
          size="small"
          class="size-3 shrink-0 text-v2-text-text-muted transition-transform motion-reduce:transition-none"
          classList={{ "rotate-90 rtl:-rotate-90": props.open }}
        />
      </button>
      <Show when={cards().length > 0}>
        <div data-slot="turn-steps-thread-cards" class="flex flex-col gap-0.5 px-3 pb-2">
          <For each={cards()}>{(card) => <ThreadCardRow card={card} onOpen={openThread} />}</For>
        </div>
      </Show>
      <Show when={ticker() || lanes().length > 0}>
        <div class="flex flex-col gap-2 px-3 pb-2.5 text-[13px] leading-5">
          <Show when={ticker()} keyed>
            {(item) => (
              <div data-slot="turn-steps-ticker" aria-live="polite" class="h-5 overflow-hidden">
                <Show
                  when={item.part.type === "tool" ? item.part : undefined}
                  fallback={
                    <Show when={item.part.type === "reasoning" ? item.part : undefined}>
                      {(part) => (
                        <div
                          data-slot="turn-steps-ticker-step"
                          data-running={isThinking(part()) ? "" : undefined}
                          class="flex min-w-0 items-center gap-2 text-v2-text-text-base"
                        >
                          <StepIcon name="brain" size="small" class="shrink-0 text-v2-text-text-muted" />
                          <span class="shrink-0 [font-weight:500]">
                            <TextShimmer
                              text={language.t(
                                isThinking(part()) ? "secondBrain.turnSteps.thinking" : "secondBrain.turnSteps.thought",
                              )}
                              active={isThinking(part())}
                            />
                          </span>
                          <Show when={item.topic}>
                            {(topic) => <span class="min-w-0 truncate text-v2-text-text-muted">{topic()}</span>}
                          </Show>
                          <span class="flex-1" />
                          <Show when={isThinking(part()) && elapsed(part().time?.start)}>
                            {(time) => (
                              <span class="shrink-0 tabular-nums text-v2-text-text-muted" aria-hidden="true">
                                {time()}
                              </span>
                            )}
                          </Show>
                        </div>
                      )}
                    </Show>
                  }
                >
                  {(part) => (
                    <div
                      data-slot="turn-steps-ticker-step"
                      data-running={isRunning(part()) ? "" : undefined}
                      class="flex min-w-0 items-center gap-2 text-v2-text-text-base"
                    >
                      <StepIcon
                        name={stepIcon(stepOf(part()).kind)}
                        size="small"
                        class="shrink-0 text-v2-text-text-muted"
                      />
                      <span class="shrink-0 [font-weight:500]">
                        <TextShimmer text={label(part())} active={isRunning(part())} />
                      </span>
                      <Show when={stepOf(part()).target}>
                        {(target) => (
                          <span
                            class="min-w-0 truncate text-v2-text-text-muted"
                            classList={{ "font-mono text-[12px]": codeTarget(stepOf(part()).kind) }}
                            title={fullTitle(target())}
                          >
                            {shortTarget(target())}
                          </span>
                        )}
                      </Show>
                      <span class="flex-1" />
                      <Show when={isRunning(part()) && elapsed(startOf(part()))}>
                        {(time) => (
                          <span class="shrink-0 tabular-nums text-v2-text-text-muted" aria-hidden="true">
                            {time()}
                          </span>
                        )}
                      </Show>
                    </div>
                  )}
                </Show>
              </div>
            )}
          </Show>
          <Show when={lanes().length > 0 && props.onOpenSubagent}>
            {(open) => (
              <div data-slot="turn-steps-lanes-header" class="flex h-5 min-w-0 items-center gap-2 text-[12px]">
                <span class="min-w-0 truncate text-v2-text-text-muted">
                  {language.t("secondBrain.sessionTab.subagents")}
                </span>
                <span class="flex-1" />
                <button
                  type="button"
                  data-action="turn-steps-open-agents"
                  aria-label={language.t("secondBrain.agents.openList")}
                  class="flex shrink-0 items-center gap-0.5 rounded-[6px] px-1 text-v2-text-text-accent transition-colors duration-short ease-standard hover:bg-v2-background-bg-layer-02 motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus"
                  onClick={() => open()()}
                >
                  {language.t("secondBrain.agents.title")}
                  <Icon name="chevron-right" size="small" />
                </button>
              </div>
            )}
          </Show>
          <Index each={lanes()}>
            {(lane) => (
              <SubagentLane
                lane={lane()}
                now={now()}
                formatDuration={(ms) => formatTurnDuration(language, ms)}
                tokens={laneTokens(lane().part, childSession(lane().part))}
                onOpen={props.onOpenSubagent ? () => props.onOpenSubagent?.(lane().part) : undefined}
              />
            )}
          </Index>
        </div>
      </Show>
      <div
        ref={bodyEl}
        data-slot="turn-steps-body"
        data-open={shown() ? "" : undefined}
        data-animate={body.animate ? "" : undefined}
        aria-hidden={!shown()}
      >
        <div>
          <Show when={body.mounted}>
            <div data-slot="turn-steps-rows" class="flex flex-col gap-1 px-2 pb-2">
              <For each={runKeys().keys}>
                {(key, index) => {
                  const run = () => runByKey().get(key) ?? []
                  return (
                    <Show when={run().length > 1} fallback={untrack(() => stepRow(() => run()[0], index))}>
                      {untrack(() => groupRow(key, () => run() as ToolPart[], index))}
                    </Show>
                  )
                }}
              </For>
            </div>
          </Show>
        </div>
      </div>
    </div>
  )
}
