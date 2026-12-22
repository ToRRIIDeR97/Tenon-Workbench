import "@tenon/ui/v2/icon-button-v2.css"
import { TooltipV2Host } from "@tenon/ui/v2/tooltip-v2"
import type { CalendarMonthAction, CalendarMonthDay } from "@tenon/ui-leptos"
import { createMemo, createSignal, For, onCleanup, onMount } from "solid-js"
import { useLanguage } from "@/context/language"
import { useIsland } from "@/utils/island"
import { monthCellRows, monthCellShown, type CalendarDay } from "./calendar-domain"
import type { CalendarEvent, PlannerTask } from "./client"

const WEEKS = 6

export function CalendarMonth(props: {
  days: CalendarDay[]
  eventsFor: (date: string) => CalendarEvent[]
  tasksFor: (date: string) => PlannerTask[]
  dateLabel: (date: string) => string
  onOpenEvent: (event: CalendarEvent) => void
  onOpenTask: (task: PlannerTask) => void
  onOpenDay: (date: string) => void
  onNew: (date: string) => void
}) {
  const language = useLanguage()
  const [rows, setRows] = createSignal(1)
  const weekdays = createMemo(() =>
    Array.from({ length: 7 }, (_, index) =>
      new Intl.DateTimeFormat(language.locale(), { weekday: "short" }).format(new Date(2024, 0, 7 + index, 12)),
    ),
  )
  let grid!: HTMLDivElement
  onMount(() => {
    const observer = new ResizeObserver((entries) =>
      setRows(monthCellRows((entries[0]?.contentRect.height ?? 0) / WEEKS)),
    )
    observer.observe(grid)
    onCleanup(() => observer.disconnect())
  })
  const cells = createMemo((): ReadonlyArray<CalendarMonthDay> =>
    props.days.map((day) => {
      const events = props.eventsFor(day.date)
      const tasks = props.tasksFor(day.date)
      const total = events.length + tasks.length
      const shown = monthCellShown(total, rows())
      const date = props.dateLabel(day.date)
      return {
        date: day.date,
        day: String(day.day),
        today: day.today,
        inMonth: day.inMonth,
        open: language.t("secondBrain.calendar.openDate", { date }),
        new: language.t("secondBrain.calendar.newOnDate", { date }),
        items: [
          ...events.slice(0, shown).map((event) => ({
            kind: "event" as const,
            id: event.id,
            time: event.start && event.date === day.date ? event.start : undefined,
            title: event.title,
          })),
          ...tasks.slice(0, Math.max(shown - events.length, 0)).map((task) => ({
            kind: "task" as const,
            id: task.id,
            time: task.start || undefined,
            title: task.title,
          })),
        ],
        more: total > shown ? language.t("secondBrain.calendar.more", { count: total - shown }) : undefined,
        moreLabel: total > shown ? language.plural("secondBrain.calendar.moreOnDate", total - shown, { date }) : "",
      }
    }),
  )
  const act = (action: CalendarMonthAction, date: string, id: string) => {
    if (action === "day") return props.onOpenDay(date)
    if (action === "new") return props.onNew(date)
    if (action === "event") {
      const event = props.eventsFor(date).find((item) => item.id === id)
      return event && props.onOpenEvent(event)
    }
    const task = props.tasksFor(date).find((item) => item.id === id)
    return task && props.onOpenTask(task)
  }
  useIsland(
    (bindings) => new bindings.CalendarMonth(grid, cells(), act),
    cells,
    (island) => island.update(cells()),
  )

  return (
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[24px] shadow-[0_0_0_1px_var(--v2-border-border-muted)]">
      <div class="grid h-8 shrink-0 grid-cols-7 bg-v2-background-bg-layer-01">
        <For each={weekdays()}>
          {(weekday) => (
            <div class="flex items-center justify-center type-caption text-v2-text-text-muted">{weekday}</div>
          )}
        </For>
      </div>
      <div ref={grid} class="grid min-h-0 flex-1 grid-cols-7 grid-rows-6" />
      <TooltipV2Host root={() => grid} />
    </div>
  )
}
