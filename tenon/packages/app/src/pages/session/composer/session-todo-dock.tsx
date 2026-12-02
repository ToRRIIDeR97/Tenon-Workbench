import type { Todo } from "@opencode-ai/sdk/v2"
import { Icon } from "@tenon/ui/v2/icon"
import { IconButtonV2 } from "@tenon/ui/v2/icon-button-v2"
import { useSpring } from "@tenon/ui/motion-spring"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { Index, Match, Switch, createEffect, createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"

export function SessionTodoDock(props: {
  todos: Todo[]
  collapsed: boolean
  onToggle: () => void
  collapseLabel: string
  expandLabel: string
  dockProgress: number
}) {
  const language = useLanguage()
  const [store, setStore] = createStore({
    height: undefined as number | undefined,
  })

  const total = createMemo(() => props.todos.filter((todo) => todo.status !== "cancelled").length)
  const done = createMemo(() => props.todos.filter((todo) => todo.status === "completed").length)
  const finished = createMemo(() => total() > 0 && done() >= total())
  const label = createMemo(() => language.t("session.todo.progress", { done: done(), total: total() }))

  const active = createMemo(
    () =>
      props.todos.find((todo) => todo.status === "in_progress") ??
      props.todos.find((todo) => todo.status === "pending") ??
      props.todos.filter((todo) => todo.status === "completed").at(-1) ??
      props.todos[0],
  )

  const collapse = useSpring(() => (props.collapsed ? 1 : 0), { visualDuration: 0.22, bounce: 0 })
  const value = createMemo(() => Math.max(0, Math.min(1, collapse())))
  const shut = createMemo(() => 1 - Math.max(0, Math.min(1, props.dockProgress)))
  const hide = createMemo(() => Math.max(value(), shut()))
  const off = createMemo(() => hide() > 0.98)
  let contentRef: HTMLDivElement | undefined

  createEffect(() => {
    const el = contentRef
    if (!el) return
    const update = () => {
      if (el.scrollHeight > 0) setStore("height", el.scrollHeight)
    }
    update()
    createResizeObserver(el, update)
  })

  return (
    <div
      data-component="session-todo-dock"
      class="flex min-w-0 flex-col justify-end overflow-hidden"
      style={{ "max-height": todoDockMaxHeight(store.height, value()), opacity: `${1 - shut()}` }}
    >
      <div ref={contentRef} class="flex min-w-0 shrink-0 flex-col">
        <div
          data-slot="session-todo-list"
          aria-hidden={props.collapsed || off()}
          classList={{ "pointer-events-none": hide() > 0.1 }}
          style={{ visibility: off() ? "hidden" : "visible", opacity: `${1 - hide()}` }}
        >
          <TodoList todos={props.todos} />
        </div>
        <div
          data-action="session-todo-toggle"
          class="flex h-9 min-w-0 shrink-0 cursor-pointer items-center gap-2.5 rounded-[12px] pl-3.5 pr-2 outline-none transition-colors duration-short hover:bg-v2-background-bg-layer-03/40 focus-visible:shadow-[inset_0_0_0_2px_var(--v2-border-border-focus)]"
          role="button"
          tabIndex={0}
          aria-label={label()}
          aria-expanded={!props.collapsed}
          onClick={props.onToggle}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return
            event.preventDefault()
            props.onToggle()
          }}
        >
          <span class="flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
            <TodoDot status={finished() ? "completed" : "in_progress"} />
          </span>
          <div data-slot="session-todo-preview" class="min-w-0 flex-1 overflow-hidden">
            <span class="block truncate text-[13px] leading-5 text-v2-text-text-base">
              {active()?.content ?? language.t("session.todo.title")}
            </span>
          </div>
          <span class="shrink-0 text-[12px] leading-5 tabular-nums text-v2-text-text-muted" aria-hidden="true">
            {`${done()}/${total()}`}
          </span>
          <div class="shrink-0">
            <TooltipV2 placement="top" value={props.collapsed ? props.expandLabel : props.collapseLabel}>
              <IconButtonV2
                data-action="session-todo-toggle-button"
                data-collapsed={props.collapsed ? "true" : "false"}
                icon={<Icon name="outline-chevron-down" size="small" />}
                size="small"
                variant="ghost-muted"
                style={{ transform: `rotate(${value() * 180}deg)` }}
                tabIndex={-1}
                onMouseDown={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                }}
                onClick={(event) => {
                  event.stopPropagation()
                  props.onToggle()
                }}
                aria-label={props.collapsed ? props.expandLabel : props.collapseLabel}
              />
            </TooltipV2>
          </div>
        </div>
      </div>
    </div>
  )
}

const ROW = 36

export function todoDockMaxHeight(measured: number | undefined, collapse: number) {
  if (measured === undefined) return collapse > 0 ? `${ROW}px` : undefined
  const full = Math.max(ROW, measured)
  return `${full - collapse * (full - ROW)}px`
}

function TodoList(props: { todos: Todo[] }) {
  const language = useLanguage()

  return (
    <div class="flex max-h-48 flex-col gap-1 overflow-y-auto px-3.5 pt-2 pb-1" style={{ "overflow-anchor": "none" }}>
      <Index each={props.todos}>
        {(todo) => (
          <div
            data-slot="session-todo-item"
            data-state={todo().status}
            class="flex items-start gap-2.5 py-0.5 text-[12.5px] leading-[1.45]"
            classList={{
              "text-v2-text-text-muted": todo().status === "completed" || todo().status === "cancelled",
              "text-v2-text-text-base [font-weight:500]": todo().status === "in_progress",
              "text-v2-text-text-subtle": todo().status === "pending",
            }}
          >
            <span
              class="mt-[3px] flex size-3.5 shrink-0 items-center justify-center"
              role="img"
              aria-label={language.t(statusLabel(todo().status))}
            >
              <TodoMark status={todo().status} />
            </span>
            <span class="min-w-0 break-words" classList={{ "line-through": todo().status === "cancelled" }}>
              {todo().content}
            </span>
          </div>
        )}
      </Index>
    </div>
  )
}

function statusLabel(status: string) {
  if (status === "completed") return "secondBrain.todo.status.completed" as const
  if (status === "in_progress") return "secondBrain.todo.status.inProgress" as const
  if (status === "cancelled") return "secondBrain.todo.status.cancelled" as const
  return "secondBrain.todo.status.pending" as const
}

function TodoDot(props: { status: string }) {
  return (
    <Switch fallback={<span class="size-[7px] rounded-full bg-v2-icon-icon-accent" />}>
      <Match when={props.status === "completed"}>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" class="text-v2-icon-icon-muted" aria-hidden="true">
          <path
            d="M2.5 6.2 4.8 8.5 9.5 3.5"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </Match>
    </Switch>
  )
}

function TodoMark(props: { status: string }) {
  return (
    <Switch
      fallback={
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" class="text-v2-icon-icon-muted" aria-hidden="true">
          <circle cx="6" cy="6" r="3.5" stroke="currentColor" stroke-width="1.2" />
        </svg>
      }
    >
      <Match when={props.status === "completed"}>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" class="text-v2-icon-icon-muted" aria-hidden="true">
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
        <span class="size-[7px] rounded-full bg-v2-icon-icon-accent" />
      </Match>
      <Match when={props.status === "cancelled"}>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" class="text-v2-icon-icon-muted" aria-hidden="true">
          <path d="M3.5 3.5 8.5 8.5M8.5 3.5 3.5 8.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
        </svg>
      </Match>
    </Switch>
  )
}
