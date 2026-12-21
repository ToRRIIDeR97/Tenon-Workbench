import { useNavigate } from "@solidjs/router"
import { useQueryClient } from "@tanstack/solid-query"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import "@tenon/ui/v2/switch-v2.css"
import { createEffect, createMemo, Show } from "solid-js"
import { createCachedResource } from "@/utils/page-cache"
import { createStore } from "solid-js/store"
import { PageEmpty, PageFrame, PageHeader } from "@/components/page"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { useServerSDK } from "@/context/server-sdk"
import { useSettings } from "@/context/settings"
import { modelChoice } from "@/features/command-centre/command-centre"
import {
  approveRoutine,
  listRoutines,
  runRoutine,
  SecondBrainRequestError,
  setRoutineEnabled,
  writeVaultPage,
  type Routine,
} from "@/features/second-brain/client"
import { invalidateVaultPages } from "@/features/second-brain/vault-pages"
import { settled } from "@/utils/resource"
import { sessionHref } from "@/utils/session-route"
import { showToast } from "@/utils/toast"
import { createVisibleInterval } from "@/utils/visible-interval"
import { useIsland } from "@/utils/island"
import type { RoutineRow } from "@tenon/ui-leptos"

export default function RoutinesPage() {
  const language = useLanguage()
  const layout = useLayout()
  const platform = usePlatform()
  const server = useServer()
  const serverSDK = useServerSDK()
  const settings = useSettings()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const command = useCommand()
  const [state, setState] = createStore({
    running: {} as Record<string, boolean>,
    toggling: {} as Record<string, boolean>,
    failed: false,
    creating: false,
  })
  const client = (directory: string) => ({ server: serverSDK().server, fetch: platform.fetch, target: { directory } })
  const workspace = () => layout.home.workspace() ?? undefined
  const [routines, { refetch }] = createCachedResource(`routines:${server.key}`, workspace, (directory) =>
    listRoutines(client(directory)),
  )
  const items = (): ReadonlyArray<Routine & { unsupported?: ReadonlyArray<string> }> => settled(routines) ?? []
  createEffect(() => {
    if (!items().some((routine) => routine.lastStatus === "running")) return
    createVisibleInterval(() => void refetch(), 15_000)
  })
  const time = (value: string | null) =>
    value
      ? new Date(value).toLocaleString(language.intl(), { dateStyle: "medium", timeStyle: "short" })
      : language.t("secondBrain.routines.never")

  const rows = createMemo((): ReadonlyArray<RoutineRow> =>
    items().map((routine) => {
      const unsupported = routine.unsupported ?? []
      const denied = routine.denied ?? []
      const status =
        routine.lastStatus === "failed"
          ? language.t("secondBrain.routines.failed")
          : routine.lastStatus === "unfiled"
            ? language.t("secondBrain.routines.unfiled")
            : routine.lastStatus === "running"
              ? language.t("secondBrain.routines.running")
              : undefined
      return {
        id: routine.id,
        name: routine.name,
        href: routineHref(routine.path),
        off: routine.enabled ? undefined : language.t("secondBrain.routines.disabled"),
        unsupported:
          unsupported.length > 0
            ? language.t("secondBrain.routines.unsupported", { fields: unsupported.join(", ") })
            : undefined,
        approval: routine.needsApproval ? language.t("secondBrain.routines.needsApproval") : undefined,
        review: language.t("secondBrain.routines.review"),
        denied:
          denied.length > 0
            ? language.t("secondBrain.routines.denied", { permissions: denied.join(", ") })
            : undefined,
        schedule: routine.schedule,
        last: time(routine.lastRun),
        status,
        critical: routine.lastStatus === "failed" || routine.lastStatus === "unfiled",
        next: routine.enabled ? time(routine.nextRun) : "—",
        toggleLabel: language.t("secondBrain.routines.enable", { name: routine.name }),
        enabled: routine.enabled,
        toggling: state.toggling[routine.id] === true,
        action: language.t(routine.needsApproval ? "secondBrain.routines.approve" : "secondBrain.routines.runNow"),
        variant: routine.needsApproval ? "tonal" : "ghost",
        busy: state.running[routine.id] === true || (!routine.needsApproval && routine.lastStatus === "running"),
      }
    }),
  )

  const run = async (routine: Routine) => {
    const directory = workspace()
    if (!directory) return
    setState({ failed: false })
    setState("running", routine.id, true)
    await runRoutine(client(directory), routine.id, modelChoice(settings.commandCentre.current().modelID))
      .then((result) => {
        showToast({
          title: language.t("secondBrain.routines.started"),
          description: routine.name,
          actions: [
            {
              label: language.t("secondBrain.routines.openThread"),
              onClick: () => navigate(sessionHref(server.key, result.threadId)),
            },
          ],
        })
      })
      .catch((error: unknown) => {
        if (!(error instanceof SecondBrainRequestError && error.status === 409)) setState("failed", true)
      })
      .then(() => refetch())
    setState("running", routine.id, false)
  }

  const setEnabled = async (routine: Routine, enabled: boolean) => {
    const directory = workspace()
    if (!directory) return
    setState({ failed: false })
    setState("toggling", routine.id, true)
    await setRoutineEnabled(client(directory), routine.path, enabled)
      .then(() => {
        void invalidateVaultPages(queryClient, server.key)
        return refetch()
      })
      .catch(() => setState("failed", true))
    setState("toggling", routine.id, false)
  }

  const approve = async (routine: Routine) => {
    const directory = workspace()
    if (!directory) return
    setState({ failed: false })
    setState("running", routine.id, true)
    await approveRoutine(client(directory), routine.id, routine.hash).catch(() => setState("failed", true))
    await refetch()
    setState("running", routine.id, false)
  }

  const create = async () => {
    const directory = workspace()
    if (!directory || state.creating) return
    setState({ creating: true, failed: false })
    const name = language.t("secondBrain.routines.new.name")
    const write = (attempt: number): Promise<string | undefined> => {
      const title = attempt === 1 ? name : `${name} ${attempt}`
      return writeVaultPage(client(directory), {
        path: `Routines/${title}.md`,
        title,
        body: language.t("secondBrain.routines.new.body"),
        properties: {
          schedule: "daily 08:00",
          enabled: false,
          model: settings.commandCentre.current().modelID ?? "",
        },
        create: true,
      }).then(
        (page) => page.info.path,
        (error: unknown) =>
          error instanceof SecondBrainRequestError && error.status === 409 && attempt < 20
            ? write(attempt + 1)
            : undefined,
      )
    }
    const path = await write(1)
    setState("creating", false)
    if (!path) return setState("failed", true)
    void invalidateVaultPages(queryClient, server.key)
    navigate(routineHref(path))
  }

  return (
    <PageFrame labelledBy="routines-title" class="flex flex-col">
      <PageHeader
        id="routines-title"
        title={language.t("secondBrain.routines.title")}
        actions={
          <>
            <ButtonV2 variant="ghost" onClick={() => navigate("/command")}>
              {language.t("secondBrain.commandCentre.title")}
            </ButtonV2>
            <ButtonV2
              variant="contrast"
              icon="plus"
              disabled={!workspace() || state.creating}
              onClick={() => void create()}
            >
              {language.t("secondBrain.routines.new")}
            </ButtonV2>
          </>
        }
      />
      <Show
        when={workspace()}
        fallback={
          <PageEmpty
            title={language.t("secondBrain.state.noWorkspace.title")}
            action={
              <ButtonV2 variant="contrast" onClick={() => command.trigger("project.open")}>
                {language.t("secondBrain.home.openWorkspace")}
              </ButtonV2>
            }
          >
            {language.t("secondBrain.state.noWorkspace.body")}
          </PageEmpty>
        }
      >
        <div class="px-6 pb-6">
          <Show when={state.failed || !!routines.error}>
            <p role="alert" class="pb-2 type-meta text-v2-text-text-critical">
              {language.t("common.requestFailed")}
            </p>
          </Show>
          <Show
            when={items().length > 0}
            fallback={
              <Show when={!routines.loading} fallback={<PageEmpty loading title={language.t("common.loading")} />}>
                <Show when={!routines.error}>
                  <PageEmpty title={language.t("secondBrain.routines.empty.title")}>
                    {language.t("secondBrain.routines.empty.body")}
                  </PageEmpty>
                </Show>
              </Show>
            }
          >
            <table class="w-full border-separate border-spacing-y-1 text-left text-[13px]">
              <thead class="type-meta text-v2-text-text-muted">
                <tr>
                  <th class="px-3 py-1 [font-weight:500]">{language.t("secondBrain.routines.column.name")}</th>
                  <th class="px-3 py-1 [font-weight:500]">{language.t("secondBrain.routines.column.schedule")}</th>
                  <th class="px-3 py-1 [font-weight:500]">{language.t("secondBrain.routines.column.lastRun")}</th>
                  <th class="px-3 py-1 [font-weight:500]">{language.t("secondBrain.routines.column.nextRun")}</th>
                  <th class="px-3 py-1">
                    <span class="sr-only">{language.t("secondBrain.routines.column.actions")}</span>
                  </th>
                </tr>
              </thead>
              <RoutineList
                rows={rows()}
                toggle={(id, enabled) => {
                  const routine = items().find((item) => item.id === id)
                  if (routine) void setEnabled(routine, enabled)
                }}
                act={(id) => {
                  const routine = items().find((item) => item.id === id)
                  if (routine) void (routine.needsApproval ? approve(routine) : run(routine))
                }}
              />
            </table>
          </Show>
        </div>
      </Show>
    </PageFrame>
  )
}

function RoutineList(props: {
  rows: ReadonlyArray<RoutineRow>
  toggle: (id: string, enabled: boolean) => void
  act: (id: string) => void
}) {
  let body!: HTMLTableSectionElement
  useIsland(
    (bindings) =>
      new bindings.RoutineRows(
        body,
        props.rows,
        (id, enabled) => props.toggle(id, enabled),
        (id) => props.act(id),
      ),
    () => props.rows,
    (island) => island.update(props.rows),
  )
  return <tbody ref={body} />
}

const routineHref = (path: string) => `/projects?page=${encodeURIComponent(path)}&from=routines`
