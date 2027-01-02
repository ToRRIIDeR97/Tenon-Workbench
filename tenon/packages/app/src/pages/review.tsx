import { useNavigate } from "@solidjs/router"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Icon, type IconProps } from "@tenon/ui/v2/icon"
import { SegmentedControlItemV2, SegmentedControlV2 } from "@tenon/ui/v2/segmented-control-v2"
import { createMemo, For, Match, Show, Switch, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import {
  PageEmpty,
  PageFrame,
  PageHeader,
  dashboardCardClass,
  dashboardKpiGridClass,
  pageDashboardColumnClass,
} from "@/components/page"
import { listRowClass } from "@/components/surface-classes"
import { useBrainProjects } from "@/components/sidebar/sidebar-controller"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { useServerSDK } from "@/context/server-sdk"
import { listVaultPages, readCalendar } from "@/features/second-brain/client"
import { CountUp } from "@/features/second-brain/project-home"
import { weeklyReview, type ReviewThread, type UpcomingItem } from "@/features/second-brain/weekly-review"
import { localDate } from "@/features/second-brain/templates"
import { createCachedResource } from "@/utils/page-cache"
import { settled } from "@/utils/resource"
import { normalizeSessionInfo } from "@/utils/session"
import { sessionHref } from "@/utils/session-route"

const THREAD_LIMIT = 200
const DAY = 24 * 60 * 60 * 1000

type WeekTab = "done" | "threads" | "pages"

function folderOwner(directory: string, folders: ReadonlyArray<{ id: string; folder: string }>) {
  const fold = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase()
  const target = fold(directory)
  return folders
    .filter((item) => {
      const folder = fold(item.folder)
      return target === folder || target.startsWith(`${folder}/`)
    })
    .sort((left, right) => right.folder.length - left.folder.length)[0]?.id
}

export default function ReviewPage() {
  const language = useLanguage()
  const layout = useLayout()
  const platform = usePlatform()
  const server = useServer()
  const serverSDK = useServerSDK()
  const navigate = useNavigate()
  const brainProjects = useBrainProjects()
  const client = (directory: string) => ({ server: serverSDK().server, fetch: platform.fetch, target: { directory } })

  const [data, { refetch }] = createCachedResource(
    `review:${serverSDK().server.http.url}`,
    () => layout.home.workspace() ?? undefined,
    async (directory) => {
      const [calendar, pages, sessions] = await Promise.all([
        readCalendar(client(directory)),
        listVaultPages(client(directory)).catch(() => []),
        serverSDK()
          .api.session.list({ parentID: null, limit: THREAD_LIMIT })
          .then((result) => result.data.map(normalizeSessionInfo))
          .catch(() => []),
      ])
      return { calendar, pages, sessions }
    },
  )

  const review = createMemo(() => {
    const value = settled(data)
    if (!value) return undefined
    const entries = brainProjects.entries() ?? []
    const folders = entries.map((entry) => ({ id: entry.project.id, folder: entry.threadDirectory }))
    const threads: ReviewThread[] = value.sessions
      .filter((session) => !session.time.archived)
      .map((session) => ({
        id: session.id,
        title: session.title || language.t("secondBrain.project.untitledThread"),
        updated: session.time.updated,
        projectId: folderOwner(session.directory, folders),
      }))
    return weeklyReview({
      now: new Date(),
      tasks: value.calendar.tasks,
      events: value.calendar.events,
      threads,
      projects: entries.map((entry) => entry.project),
      pages: value.pages,
    })
  })
  const projectName = (id: string | undefined) =>
    id
      ? (brainProjects.list()?.find((project) => project.id === id)?.name ?? id)
      : language.t("secondBrain.review.general")
  const day = (date: string) =>
    new Date(`${date}T12:00:00`).toLocaleDateString(language.intl(), {
      weekday: "short",
      month: "short",
      day: "numeric",
    })

  const today = () => localDate(new Date())
  const wholeDays = (from: string, to: string) =>
    Math.round((Date.parse(`${to}T12:00:00`) - Date.parse(`${from}T12:00:00`)) / DAY)
  const dayLabel = (date: string) => {
    const offset = wholeDays(today(), date)
    if (offset === 0) return language.t("secondBrain.review.today")
    if (offset === 1) return language.t("secondBrain.review.tomorrow")
    return new Date(`${date}T12:00:00`).toLocaleDateString(language.intl(), { weekday: "long" })
  }
  const upcomingTime = (item: UpcomingItem) => {
    if (item.kind === "task") return language.t("secondBrain.review.due")
    return item.time ?? language.t("secondBrain.review.allDay")
  }
  const openTask = (id: string) => navigate(`/calendar?task=${encodeURIComponent(id)}`)
  const openUpcoming = (item: UpcomingItem) =>
    navigate(
      item.kind === "event"
        ? `/calendar?event=${encodeURIComponent(item.id)}&date=${item.date}`
        : `/calendar?task=${encodeURIComponent(item.id)}`,
    )
  const [view, setView] = createStore({ tab: "done" as WeekTab })

  const caption = (title: string, count?: number) => (
    <h2 class="flex items-baseline gap-2 px-0.5 type-section text-v2-text-text-base">
      {title}
      <Show when={count !== undefined}>
        <span class="type-meta tabular-nums text-v2-text-text-muted">{count}</span>
      </Show>
    </h2>
  )
  const card = (children: JSX.Element) => <div class={`${dashboardCardClass} flex-1 p-1.5`}>{children}</div>
  const empty = (text: string) => <p class="px-3 py-2 type-meta text-v2-text-text-muted">{text}</p>
  const row = (input: {
    icon: IconProps["name"]
    title: string
    note?: string
    detail?: string
    tone?: "warning"
    onClick: () => void
  }) => (
    <li>
      <button type="button" class={listRowClass} onClick={input.onClick}>
        <Icon
          name={input.icon}
          class={`shrink-0 ${input.tone === "warning" ? "text-v2-state-fg-warning" : "text-v2-icon-icon-muted"}`}
        />
        <span class="min-w-0 flex-1 truncate">{input.title}</span>
        <Show when={input.note}>
          <span class="hidden shrink-0 truncate type-meta text-v2-text-text-muted @min-[560px]:inline">
            {input.note}
          </span>
        </Show>
        <Show when={input.detail}>
          <span class="shrink-0 type-meta tabular-nums text-v2-text-text-muted">{input.detail}</span>
        </Show>
      </button>
    </li>
  )
  const list = (children: JSX.Element) => <ul class="m-0 flex list-none flex-col gap-0.5 p-0">{children}</ul>

  return (
    <PageFrame labelledBy="review-title" class="@container">
      <PageHeader
        id="review-title"
        column="dashboard"
        title={language.t("secondBrain.review.title")}
        actions={
          <ButtonV2 variant="ghost" icon="refresh" onClick={() => void refetch()}>
            {language.t("secondBrain.review.refresh")}
          </ButtonV2>
        }
      />
      <div class={`${pageDashboardColumnClass} flex flex-col gap-6 pb-10`}>
        <Show
          when={!data.error}
          fallback={
            <PageEmpty
              error
              action={
                <ButtonV2 size="small" variant="outline" onClick={() => void refetch()}>
                  {language.t("secondBrain.error.retry")}
                </ButtonV2>
              }
            >
              {language.t("common.requestFailed")}
            </PageEmpty>
          }
        >
          <Show
            when={review()}
            fallback={
              <Show
                when={layout.home.workspace()}
                fallback={<PageEmpty>{language.t("secondBrain.review.noWorkspace")}</PageEmpty>}
              >
                <PageEmpty loading>{language.t("common.loading")}</PageEmpty>
              </Show>
            }
          >
            {(value) => {
              const threadTotal = () => value().threads.reduce((total, group) => total + group.threads.length, 0)
              const attention = () => value().overdue.length + value().stalled.length
              const days = () =>
                value().upcoming.reduce<Array<{ date: string; items: UpcomingItem[] }>>((groups, item) => {
                  const last = groups.at(-1)
                  if (last?.date === item.date) last.items.push(item)
                  else groups.push({ date: item.date, items: [item] })
                  return groups
                }, [])
              const numbers = () => [
                { key: "done", value: value().completed.length, label: language.t("secondBrain.review.numbers.done") },
                { key: "overdue", value: value().overdue.length, label: language.t("secondBrain.review.overdue") },
                {
                  key: "upcoming",
                  value: value().upcoming.length,
                  label: language.t("secondBrain.review.numbers.upcoming"),
                },
                {
                  key: "touched",
                  value: threadTotal() + value().pages.length,
                  label: language.t("secondBrain.review.numbers.touched"),
                },
              ]
              return (
                <>
                  <dl
                    data-review-numbers
                    aria-label={language.t("secondBrain.review.numbers.label")}
                    class={`${dashboardKpiGridClass} animate-enter`}
                  >
                    <For each={numbers()}>
                      {(cell, index) => (
                        <div
                          data-review-number={cell.key}
                          classList={{
                            "flex min-w-0 flex-col-reverse justify-end gap-0.5 border-v2-border-border-muted px-3.5 py-3 sm:px-4": true,
                            "border-l": index() % 2 === 1,
                            "border-t @min-[560px]:border-t-0": index() >= 2,
                            "@min-[560px]:border-l": index() === 2,
                          }}
                        >
                          <dt class="type-caption leading-4 text-v2-text-text-muted">{cell.label}</dt>
                          <dd class="m-0 type-display tabular-nums text-v2-text-text-base">
                            <CountUp value={cell.value} />
                          </dd>
                        </div>
                      )}
                    </For>
                  </dl>
                  <div class="grid grid-cols-1 gap-6 @min-[860px]:grid-cols-2">
                    <section
                      class="flex flex-col gap-2 animate-enter"
                      aria-label={language.t("secondBrain.review.attention")}
                      data-review-section="attention"
                    >
                      {caption(language.t("secondBrain.review.attention"), attention())}
                      {card(
                        <Show when={attention() > 0} fallback={empty(language.t("secondBrain.review.attention.empty"))}>
                          {list(
                            <>
                              <For each={value().overdue}>
                                {(task) =>
                                  row({
                                    icon: "warning",
                                    tone: "warning",
                                    title: task.title,
                                    detail: language.plural(
                                      "secondBrain.review.late",
                                      wholeDays(task.dueDate!, today()),
                                    ),
                                    onClick: () => openTask(task.id),
                                  })
                                }
                              </For>
                              <For each={value().stalled}>
                                {(project) =>
                                  row({
                                    icon: "folder",
                                    title: project.name,
                                    detail: language.t("secondBrain.review.quiet"),
                                    onClick: () => navigate(`/projects?project=${encodeURIComponent(project.id)}`),
                                  })
                                }
                              </For>
                            </>,
                          )}
                        </Show>,
                      )}
                    </section>
                    <section
                      class="flex flex-col gap-2 animate-enter"
                      aria-label={language.t("secondBrain.review.comingUp")}
                      data-review-section="coming-up"
                    >
                      {caption(language.t("secondBrain.review.comingUp"), value().upcoming.length)}
                      {card(
                        <Show
                          when={days().length > 0}
                          fallback={empty(language.t("secondBrain.review.upcoming.empty"))}
                        >
                          <div class="flex flex-col">
                            <For each={days()}>
                              {(group) => (
                                <div class="flex flex-col gap-0.5" data-review-day={group.date}>
                                  <h3 class="flex items-baseline gap-2 px-3 pb-0.5 pt-2.5 type-meta">
                                    <span class="text-v2-text-text-base">{dayLabel(group.date)}</span>
                                    <span class="tabular-nums text-v2-text-text-muted">{day(group.date)}</span>
                                  </h3>
                                  {list(
                                    <For each={group.items}>
                                      {(item) =>
                                        row({
                                          icon: item.kind === "event" ? "calendar" : "task",
                                          title: item.title,
                                          detail: upcomingTime(item),
                                          onClick: () => openUpcoming(item),
                                        })
                                      }
                                    </For>,
                                  )}
                                </div>
                              )}
                            </For>
                          </div>
                        </Show>,
                      )}
                    </section>
                  </div>
                  <section
                    class="flex flex-col gap-2 animate-enter"
                    aria-label={language.t("secondBrain.review.week")}
                    data-review-section="week"
                  >
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      {caption(language.t("secondBrain.review.week"))}
                      <SegmentedControlV2
                        aria-label={language.t("secondBrain.review.week")}
                        value={view.tab}
                        onChange={(tab) => tab && setView("tab", tab === "threads" || tab === "pages" ? tab : "done")}
                      >
                        <SegmentedControlItemV2 value="done" data-review-tab="done">
                          {language.t("secondBrain.review.tab.done")}
                          <span class="ml-1.5 tabular-nums">{value().completed.length}</span>
                        </SegmentedControlItemV2>
                        <SegmentedControlItemV2 value="threads" data-review-tab="threads">
                          {language.t("secondBrain.review.tab.threads")}
                          <span class="ml-1.5 tabular-nums">{threadTotal()}</span>
                        </SegmentedControlItemV2>
                        <SegmentedControlItemV2 value="pages" data-review-tab="pages">
                          {language.t("secondBrain.review.tab.pages")}
                          <span class="ml-1.5 tabular-nums">{value().pages.length}</span>
                        </SegmentedControlItemV2>
                      </SegmentedControlV2>
                    </div>
                    {card(
                      <Switch>
                        <Match when={view.tab === "done"}>
                          <div class="animate-enter" data-review-pane="done">
                            <Show
                              when={value().completed.length > 0}
                              fallback={empty(language.t("secondBrain.review.completed.empty"))}
                            >
                              {list(
                                <For each={value().completed}>
                                  {(task) =>
                                    row({
                                      icon: "check",
                                      title: task.title,
                                      detail: task.completedAt ? day(localDate(new Date(task.completedAt))) : undefined,
                                      onClick: () => openTask(task.id),
                                    })
                                  }
                                </For>,
                              )}
                            </Show>
                          </div>
                        </Match>
                        <Match when={view.tab === "threads"}>
                          <div class="animate-enter" data-review-pane="threads">
                            <Show
                              when={threadTotal() > 0}
                              fallback={empty(language.t("secondBrain.review.threads.empty"))}
                            >
                              {list(
                                <For each={value().threads}>
                                  {(group) => (
                                    <For each={group.threads}>
                                      {(thread) =>
                                        row({
                                          icon: "speech-bubble",
                                          title: thread.title,
                                          note: projectName(group.projectId),
                                          detail: day(localDate(new Date(thread.updated))),
                                          onClick: () => navigate(sessionHref(server.key, thread.id)),
                                        })
                                      }
                                    </For>
                                  )}
                                </For>,
                              )}
                            </Show>
                          </div>
                        </Match>
                        <Match when={view.tab === "pages"}>
                          <div class="animate-enter" data-review-pane="pages">
                            <Show
                              when={value().pages.length > 0}
                              fallback={empty(language.t("secondBrain.review.pages.empty"))}
                            >
                              {list(
                                <For each={value().pages}>
                                  {(page) =>
                                    row({
                                      icon: "document",
                                      title: page.title,
                                      note: page.projectId ? projectName(page.projectId) : undefined,
                                      detail: day(localDate(new Date(page.updatedAt))),
                                      onClick: () => navigate(`/projects?page=${encodeURIComponent(page.path)}`),
                                    })
                                  }
                                </For>,
                              )}
                            </Show>
                          </div>
                        </Match>
                      </Switch>,
                    )}
                  </section>
                </>
              )
            }}
          </Show>
        </Show>
      </div>
    </PageFrame>
  )
}
