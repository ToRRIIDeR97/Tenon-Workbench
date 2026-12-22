import { For, Match, Show, Switch, createMemo, createSignal, type Accessor } from "solid-js"
import { Dynamic } from "solid-js/web"
import { Icon } from "@tenon/ui/v2/icon"
import type { PlanChange, PlanTask } from "@tenon/session-ui/step-kind"
import { useLanguage } from "@/context/language"
import "./turn-steps-summary.css"
import "./task-update-line.css"

export function TaskUpdateLine(props: {
  update: Accessor<{ change: PlanChange; tasks: readonly PlanTask[] } | undefined>
  onResize?: () => void
}) {
  const language = useLanguage()
  const [open, setOpen] = createSignal(false)
  const change = () => props.update()?.change ?? EMPTY
  const label = createMemo(() => {
    const current = change()
    const task = current.tasks[0] ?? ""
    if (current.kind === "planned")
      return { text: language.plural("secondBrain.taskUpdate.planned", current.total), strong: undefined }
    if (current.kind === "completed" && current.tasks.length > 1)
      return { text: language.plural("secondBrain.taskUpdate.completedMany", current.tasks.length), strong: undefined }
    if (current.kind === "completed")
      return { text: language.t("secondBrain.taskUpdate.completed", { task }), strong: task }
    if (current.kind === "started")
      return { text: language.t("secondBrain.taskUpdate.started", { task }), strong: task }
    return { text: language.t("secondBrain.taskUpdate.updated"), strong: undefined }
  })
  const pieces = createMemo(() => {
    const value = label()
    const at = value.strong ? value.text.indexOf(value.strong) : -1
    if (!value.strong || at < 0) return { before: value.text, strong: "", after: "" }
    return {
      before: value.text.slice(0, at),
      strong: value.strong,
      after: value.text.slice(at + value.strong.length),
    }
  })
  const state = createMemo(() => taskUpdateState(change(), !!pieces().strong))
  const openable = () => state().openable
  const expanded = () => openable() && open()
  const toggle = () => {
    if (!openable()) return
    setOpen(!open())
    props.onResize?.()
  }
  return (
    <div data-slot="task-update" data-kind={change().kind} class="min-w-0">
      <Dynamic
        component={openable() ? "button" : "div"}
        type={openable() ? "button" : undefined}
        data-slot="task-update-line"
        data-static={openable() ? undefined : ""}
        class="flex min-h-6 w-full min-w-0 items-center gap-2 text-start text-[12.5px] text-v2-text-text-muted"
        aria-expanded={openable() ? expanded() : undefined}
        onClick={openable() ? toggle : undefined}
      >
        <TaskMark status={change().kind === "completed" ? "completed" : "in_progress"} draw />
        <span
          data-slot="task-update-label"
          data-slash={state().slash === "label" ? "" : undefined}
          class="min-w-0 truncate"
        >
          {pieces().before}
          <Show when={pieces().strong}>
            <strong
              data-slot="task-update-task"
              data-slash={state().slash === "task" ? "" : undefined}
              class={
                change().kind === "completed"
                  ? "font-medium text-v2-text-text-muted"
                  : "font-medium text-v2-text-text-base"
              }
            >
              {pieces().strong}
            </strong>
          </Show>
          {pieces().after}
        </span>
        <span class="shrink-0 text-[12px] tabular-nums">
          {language.t("secondBrain.todo.count", { done: change().done, total: change().total })}
        </span>
        <Show when={openable()}>
          <Icon
            name="chevron-right"
            size="small"
            class="shrink-0 transition-transform motion-reduce:transition-none"
            classList={{ "rotate-90 rtl:-rotate-90": expanded() }}
          />
        </Show>
      </Dynamic>
      <Show when={openable()}>
        <div data-slot="turn-steps-reveal" data-open={expanded() ? "" : undefined}>
          <div>
            <div class="flex flex-col gap-0.5 pt-0.5 pb-1.5 ps-[22px]">
              <For each={props.update()?.tasks ?? []}>
                {(task) => (
                  <div data-slot="task-update-item" data-state={task.status}>
                    <TaskMark status={task.status} />
                    <span class="min-w-0">{task.content}</span>
                  </div>
                )}
              </For>
            </div>
          </div>
        </div>
      </Show>
    </div>
  )
}

export function taskUpdateState(change: PlanChange, hasTask: boolean) {
  if (change.kind !== "completed") return { openable: true, slash: undefined }
  return { openable: false, slash: hasTask ? ("task" as const) : ("label" as const) }
}

const EMPTY: PlanChange = { kind: "updated", tasks: [], done: 0, total: 0 }

function TaskMark(props: { status: PlanTask["status"]; draw?: boolean }) {
  return (
    <span data-slot="task-update-mark" class="flex size-3.5 shrink-0 items-center justify-center">
      <Switch fallback={<span data-slot="task-update-ring" />}>
        <Match when={props.status === "completed" || props.status === "cancelled"}>
          <svg
            data-slot="task-update-check"
            data-draw={props.draw ? "" : undefined}
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M2.5 6.2 4.8 8.5 9.5 3.5"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </Match>
        <Match when={props.status === "in_progress"}>
          <span data-slot="task-update-dot" />
        </Match>
      </Switch>
    </span>
  )
}
