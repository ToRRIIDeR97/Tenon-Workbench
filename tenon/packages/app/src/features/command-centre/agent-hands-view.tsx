import type { PermissionRequest, QuestionRequest } from "@opencode-ai/sdk/v2"
import { createEffect, createMemo, createResource, For, on, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { PermissionModeControl } from "@/components/prompt-input/permission-mode-pill"
import type { SidebarController } from "@/components/sidebar/sidebar-controller"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePermission } from "@/context/permission"
import { usePlatform } from "@/context/platform"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { approvalQueue, type QueueItem } from "@/features/command-centre/approval-queue"
import { useCommandCentre } from "@/features/command-centre/command-centre"
import type { MissionThread } from "@/features/command-centre/mission-board-view"
import { rootThread } from "@/features/command-centre/thread-owner"
import { listCommandActions, type CommandAction } from "@/features/second-brain/client"
import { permissionSummary } from "@/pages/session/composer/permission-summary"
import { useIsland } from "@/utils/island"
import type { ApprovalQueueView } from "@tenon/ui-leptos"
import { getRelativeTime } from "@/utils/time"

export type WaitingRequest = {
  item: QueueItem
  root: MissionThread
  permission?: PermissionRequest
  question?: QuestionRequest
}

const VISIBLE = 3

export function createWaitingQueue(ctrl: SidebarController, threads: () => MissionThread[]) {
  const serverSync = useServerSync()
  return createMemo<WaitingRequest[]>(() => {
    const data = serverSync().session.data
    const roots = new Map(threads().map((thread) => [thread.id, thread]))
    const links = ctrl.parentLinks()
    const owned = [...new Set([...Object.keys(data.permission), ...Object.keys(data.question)])].flatMap((id) => {
      const root = rootThread(id, roots, (child) => serverSync().session.get(child)?.parentID, links)
      return root ? [{ id, root }] : []
    })
    const rootByID = new Map(owned.map((entry) => [entry.id, entry.root]))
    return approvalQueue(
      owned.map((entry) => ({ id: entry.id, title: entry.root.title, project: entry.root.project })),
      data,
    ).flatMap((item): WaitingRequest[] => {
      const root = rootByID.get(item.sessionID)
      if (!root) return []
      return [
        {
          item,
          root,
          permission: data.permission[item.sessionID]?.find((request) => request.id === item.requestID),
          question: data.question[item.sessionID]?.find((request) => request.id === item.requestID),
        },
      ]
    })
  })
}

const startOfToday = () => new Date().setHours(0, 0, 0, 0)

export function AgentHands(props: { ctrl: SidebarController; queue: WaitingRequest[]; open: (id: string) => void }) {
  const language = useLanguage()
  const layout = useLayout()
  const platform = usePlatform()
  const permission = usePermission()
  const serverSDK = useServerSDK()
  const centre = useCommandCentre()
  const [state, setState] = createStore({
    answered: {} as Record<string, true>,
    busy: undefined as string | undefined,
    failed: undefined as string | undefined,
    all: {} as Record<string, true>,
  })
  const waiting = createMemo(() => props.queue.filter((entry) => !state.answered[entry.item.requestID]))

  const [done, { refetch }] = createResource(
    () => layout.home.workspace(),
    (workspace) =>
      listCommandActions(
        { server: serverSDK().server, fetch: platform.fetch, target: { directory: workspace } },
        startOfToday(),
      ).then(
        (items) => ({ items, failed: false }),
        () => ({ items: [] as CommandAction[], failed: true }),
      ),
  )
  createEffect(
    on(
      () =>
        centre
          .threads()
          .map((thread) => `${thread.id}:${centre.working(thread.id)}`)
          .join(","),
      () => void refetch(),
      { defer: true },
    ),
  )

  const time = createMemo(() => new Intl.DateTimeFormat(language.locale(), { timeStyle: "short" }))
  const ago = (ms: number) => getRelativeTime(new Date(ms).toISOString(), language.t)

  const answer = (entry: WaitingRequest, reply: "once" | "always" | "reject") => {
    if (state.busy) return
    setState({ busy: entry.item.requestID, failed: undefined })
    void serverSDK()
      .ensureDirSdkContext(entry.root.directory)
      .api.permission.reply({ sessionID: entry.item.sessionID, requestID: entry.item.requestID, reply })
      .then(
        () => setState({ busy: undefined, answered: { ...state.answered, [entry.item.requestID]: true } }),
        () => setState({ busy: undefined, failed: entry.item.requestID }),
      )
  }

  const queueView = createMemo(() => ({
    rows: waiting().map((entry) => {
      const summary = entry.permission ? permissionSummary(entry.permission) : undefined
      const patterns = entry.permission?.patterns ?? []
      const all = state.all[entry.item.requestID]
      return {
        id: entry.item.requestID,
        kind: entry.item.kind,
        risky: !!summary?.risky,
        title: language.t(
          entry.item.kind === "permission"
            ? "secondBrain.commandCentre.hands.permissionTitle"
            : "secondBrain.commandCentre.hands.questionTitle",
          { title: entry.item.title },
        ),
        project: entry.item.project,
        ago: ago(entry.item.asked > 0 ? entry.item.asked : entry.root.updated),
        summary: summary ? language.plural(summary.key, summary.count, { count: summary.count, tool: summary.tool }) : "",
        patterns: all ? patterns : patterns.slice(0, VISIBLE),
        more:
          !all && patterns.length > VISIBLE
            ? language.t("secondBrain.permission.showMore", { count: patterns.length - VISIBLE })
            : "",
        question: entry.question ? (entry.question.questions[0]?.question ?? "") : undefined,
        busy: state.busy === entry.item.requestID,
        failed: state.failed === entry.item.requestID,
      }
    }),
    labels: {
      once: language.t("ui.permission.allowOnce"),
      always: language.t("secondBrain.permission.always"),
      deny: language.t("ui.permission.deny"),
      open: language.t("secondBrain.commandCentre.agent.openThread"),
      failed: language.t("common.requestFailed"),
    },
  }))
  const entryOf = (id: string) => waiting().find((entry) => entry.item.requestID === id)

  const verb = (action: CommandAction) =>
    language.t(
      action.kind === "message"
        ? "secondBrain.commandCentre.hands.steered"
        : action.kind === "stop"
          ? "secondBrain.commandCentre.hands.stopped"
          : "secondBrain.commandCentre.hands.started",
    )

  return (
    <div class="grid min-h-0 flex-1 grid-cols-1 gap-2 overflow-y-auto @[900px]:grid-cols-[minmax(0,1fr)_minmax(300px,380px)] @[900px]:overflow-hidden">
      <div class="flex min-h-0 min-w-0 flex-col gap-6 rounded-[16px] bg-v2-background-bg-layer-01 p-5 @[900px]:overflow-y-auto">
        <section
          data-component="approval-queue"
          aria-labelledby="approval-queue-title"
          class="flex min-w-0 flex-col gap-3"
        >
          <div class="flex flex-col gap-0.5 px-1">
            <h2 id="approval-queue-title" class="type-toolbar-title text-v2-text-text-base">
              {language.t("secondBrain.commandCentre.hands.waiting")}
            </h2>
            <p class="type-meta text-v2-text-text-muted">
              {language.t("secondBrain.commandCentre.hands.waiting.body")}
            </p>
          </div>
          <Show
            when={waiting().length > 0}
            fallback={
              <p class="px-1 type-body text-v2-text-text-muted">
                {language.t("secondBrain.commandCentre.hands.waiting.empty")}
              </p>
            }
          >
            <QueueRows
              view={queueView()}
              answer={(id, reply) => {
                const entry = entryOf(id)
                if (entry) answer(entry, reply)
              }}
              open={(id) => {
                const entry = entryOf(id)
                if (entry) props.open(entry.root.id)
              }}
              more={(id) => setState("all", id, true)}
            />
          </Show>
        </section>
        <Show when={props.ctrl.projects().length > 0}>
          <section data-component="project-modes" aria-labelledby="project-modes-title" class="flex flex-col gap-1">
            <h2 id="project-modes-title" class="px-1 pb-1 type-section text-v2-text-text-base">
              {language.t("secondBrain.commandCentre.hands.modes")}
            </h2>
            <ul class="flex flex-col">
              <For each={props.ctrl.projects()}>
                {(project) => (
                  <li data-project-mode={project.id} class="flex min-w-0 items-center gap-3 px-1 py-0.5">
                    <span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">{project.name}</span>
                    <PermissionModeControl
                      mode={permission.mode(undefined, project.threadDirectory)}
                      onPick={(next) => permission.setMode(undefined, project.threadDirectory, next)}
                      label={language.t("secondBrain.commandCentre.hands.modeLabel", { project: project.name })}
                    />
                  </li>
                )}
              </For>
            </ul>
          </section>
        </Show>
      </div>
      <section
        data-component="command-actions"
        aria-labelledby="command-actions-title"
        class="flex min-h-0 min-w-0 flex-col gap-3 rounded-[16px] bg-v2-background-bg-layer-01 p-5 @[900px]:overflow-y-auto"
      >
        <div class="flex flex-col gap-0.5 px-1">
          <h2 id="command-actions-title" class="type-section text-v2-text-text-base">
            {language.t("secondBrain.commandCentre.hands.done")}
          </h2>
          <p class="type-meta text-v2-text-text-muted">{language.t("secondBrain.commandCentre.hands.done.body")}</p>
        </div>
        <Show when={done.latest?.failed}>
          <p role="alert" class="px-1 type-meta text-v2-text-text-critical">
            {language.t("common.requestFailed")}
          </p>
        </Show>
        <Show
          when={(done.latest?.items.length ?? 0) > 0}
          fallback={
            <Show when={!done.loading && !done.latest?.failed}>
              <p class="px-1 type-body text-v2-text-text-muted">
                {language.t("secondBrain.commandCentre.hands.done.empty")}
              </p>
            </Show>
          }
        >
          <ActionRows actions={done.latest?.items ?? []} time={time()} verb={verb} open={props.open} />
        </Show>
      </section>
    </div>
  )
}

function QueueRows(props: {
  view: ApprovalQueueView
  answer: (id: string, reply: "once" | "always" | "reject") => void
  open: (id: string) => void
  more: (id: string) => void
}) {
  let list!: HTMLUListElement
  useIsland(
    (bindings) =>
      new bindings.ApprovalQueueRows(
        list,
        props.view,
        (id, reply) => props.answer(id, reply),
        (id) => props.open(id),
        (id) => props.more(id),
      ),
    () => props.view,
    (island) => island.update(props.view),
  )
  return <ul ref={list} class="flex flex-col gap-3" />
}

function ActionRows(props: {
  actions: ReadonlyArray<CommandAction>
  time: Intl.DateTimeFormat
  verb: (action: CommandAction) => string
  open: (sessionID: string) => void
}) {
  const language = useLanguage()
  const view = createMemo(() => ({
    rows: props.actions.map((action) => ({
      id: action.id,
      time: props.time.format(new Date(action.at)),
      verb: props.verb(action),
      title: action.title,
      text: action.text ?? "",
      session: action.sessionID,
    })),
    open: language.t("common.open"),
  }))
  let list!: HTMLUListElement
  useIsland(
    (bindings) => new bindings.CommandActionRows(list, view(), (session) => props.open(session)),
    view,
    (island) => island.update(view()),
  )
  return <ul ref={list} class="flex flex-col" />
}
