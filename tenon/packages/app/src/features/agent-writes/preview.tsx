import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { useLanguage } from "@/context/language"
import { useIsland } from "@/utils/island"
import {
  prefersReducedMotion,
  type CalendarPreview,
  type EmailPreview,
  type Kind,
  type NotePreview,
  type TasksPreview,
  type TimelinePreview,
} from "./store"

export function AgentWritePreview(props: { kind: Kind; preview: unknown; typing?: boolean }) {
  const language = useLanguage()
  const reduced = prefersReducedMotion()
  const value = () =>
    (props.preview && typeof props.preview === "object" ? props.preview : {}) as Record<string, unknown>
  const typed = useTyped(
    () =>
      props.kind === "note"
        ? ((value() as NotePreview).text ?? "")
        : props.kind === "email"
          ? ((value() as EmailPreview).body ?? "")
          : "",
    () => Boolean(props.typing) && !reduced,
  )
  const view = createMemo(() => {
    const note = value() as NotePreview
    const email = value() as EmailPreview
    const items = props.kind === "timeline" ? ((value() as TimelinePreview).items ?? []) : []
    const bar = timelineBar(items)
    return {
      kind: props.kind,
      title: props.kind === "note" ? note.title : undefined,
      text: typed(),
      tasks:
        props.kind === "tasks"
          ? ((value() as TasksPreview).tasks ?? []).map((task) => ({ title: task.title, due: task.dueDate }))
          : [],
      events:
        props.kind === "calendar"
          ? ((value() as CalendarPreview).events ?? []).map((event) => ({
              title: event.title,
              meta: [event.date, event.start && event.end ? `${event.start}–${event.end}` : undefined]
                .filter(Boolean)
                .join(" · "),
            }))
          : [],
      bars: items.map((item) => ({ title: item.title, status: item.status, ...bar(item) })),
      to: props.kind === "email" ? (email.to ?? "") : "",
      subject: props.kind === "email" ? (email.subject ?? "") : "",
      labels: {
        tasks: language.t("secondBrain.agentWrites.kind.tasks"),
        to: language.t("secondBrain.agentWrites.email.to"),
        subject: language.t("secondBrain.agentWrites.email.subject"),
        draft: language.t("secondBrain.agentWrites.email.draft"),
      },
    }
  })
  let root!: HTMLDivElement
  useIsland(
    (bindings) => new bindings.AgentWritePreview(root, view()),
    view,
    (island) => island.update(view()),
  )
  return <div ref={root} data-slot="agent-write-preview" class="min-w-0 text-[13px] leading-5 text-v2-text-text-base" />
}

function timelineBar(items: NonNullable<TimelinePreview["items"]>) {
  const times = items
    .flatMap((item) => [item.start, item.end])
    .filter((value): value is string => Boolean(value))
    .map((value) => Date.parse(value))
    .filter(Number.isFinite)
  const from = Math.min(...times)
  const span = times.length === 0 ? undefined : { from, span: Math.max(1, Math.max(...times) - from) }
  return (item: { start?: string; end?: string }) => {
    const start = item.start ? Date.parse(item.start) : NaN
    const end = item.end ? Date.parse(item.end) : start
    if (!span || !Number.isFinite(start)) return { left: "0%", width: "100%" }
    const left = ((start - span.from) / span.span) * 100
    const width = Math.max(4, ((Math.max(end, start) - start) / span.span) * 100)
    return { left: `${Math.min(96, left)}%`, width: `${Math.min(100 - Math.min(96, left), width)}%` }
  }
}

function useTyped(text: () => string, typing: () => boolean | undefined) {
  const [shown, setShown] = createSignal(typing() ? "" : text())
  createEffect(
    on([text, typing], ([value, active]) => {
      if (!active) return setShown(value)
      const step = Math.max(2, Math.ceil(value.length / 60))
      let length = Math.min(shown().length, value.length)
      const timer = setInterval(() => {
        length = Math.min(value.length, length + step)
        setShown(value.slice(0, length))
        if (length >= value.length) clearInterval(timer)
      }, 16)
      onCleanup(() => clearInterval(timer))
    }),
  )
  return shown
}
