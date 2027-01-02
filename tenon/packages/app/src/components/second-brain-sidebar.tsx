import { prefetchPage } from "@/pages/page-loaders"
import { warmMarkdownWorker } from "@tenon/session-ui/markdown-cache"
import { THREAD_DRAG_PREFIX } from "@/utils/thread-reference"
import type { Session } from "@opencode-ai/sdk/v2/client"
import { createMediaQuery } from "@solid-primitives/media"
import { useIsRouting, useNavigate } from "@solidjs/router"
import { PHONE_QUERY } from "@/utils/phone"
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  splitProps,
  Switch,
  type ComponentProps,
  type ParentProps,
} from "solid-js"
import { createStore } from "solid-js/store"
import { Icon } from "@tenon/ui/v2/icon"
import { IconButtonV2 } from "@tenon/ui/v2/icon-button-v2"
import { MenuV2 } from "@tenon/ui/v2/menu-v2"
import { motionDuration, prefersReducedMotion } from "@tenon/ui/v2/motion"
import { createReveal, Reveal } from "@tenon/ui/v2/reveal"
import { PathTooltip, TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import { useDialog } from "@tenon/ui/context/dialog"
import { useCommand } from "@/context/command"
import { useGlobal } from "@/context/global"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useSettingsDialog } from "@/components/settings-dialog"
import {
  BRAIN_GROUP,
  COMMAND_GROUP,
  useSidebarController,
  type SidebarController,
  type SidebarProjectItem,
} from "@/components/sidebar/sidebar-controller"
import { onThreadMenuKey, ThreadMenuItems, type ThreadMenuRun } from "@/components/sidebar/thread-menu"
import { DialogArchivedThreads } from "@/components/sidebar/dialog-archived-threads"
import { DialogInstructions } from "@/components/sidebar/dialog-instructions"
import {
  DialogAddProject,
  DialogRemoveProject,
  DialogResolveMissingProject,
} from "@/components/sidebar/dialog-project-folder"
import { useServer } from "@/context/server"
import { displayName } from "@/pages/layout/helpers"
import { useCommandCentre } from "@/features/command-centre/command-centre"
import { sessionFromPath } from "@/features/agent-writes/store"
import { usePlatform } from "@/context/platform"
import { showToast } from "@/utils/toast"
import { lastUpdate, type CardSummary, type ThreadState } from "@/features/second-brain/sidebar-grouping"
import type { FinishMark } from "@/features/second-brain/thread-finish"
import { descendantCount, projectForDirectory, type ThreadNode } from "@/features/second-brain/sidebar-threads"
import { createFreshItems } from "@/utils/fresh-items"
import { sessionPinnedAt } from "@/utils/session"
import { sessionOrigin } from "@/features/command-centre/hub-model"
import { sessionHref } from "@/utils/session-route"
import { sessionTitle } from "@/utils/session-title"
import { createVisibleInterval } from "@/utils/visible-interval"
import { sidebarRowCue, type CompactTimePart } from "@/components/sidebar/sidebar-row-cue"

const rowClass =
  "group/row relative grid h-[34px] w-full min-w-0 shrink-0 cursor-default items-center overflow-hidden rounded-[8px] bg-transparent text-left type-control text-v2-text-text-muted transition-[color] duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base active:bg-v2-overlay-simple-overlay-pressed data-[selected]:bg-v2-overlay-simple-overlay-pressed data-[selected]:text-v2-text-text-base data-[selected]:hover:bg-v2-overlay-simple-overlay-pressed data-[selected]:[font-weight:600] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus has-[>button:focus-visible]:outline has-[>button:focus-visible]:outline-2 has-[>button:focus-visible]:-outline-offset-2 has-[>button:focus-visible]:outline-v2-border-border-focus motion-reduce:transition-none"

const captionRowClass =
  "group/row relative grid h-7 w-full min-w-0 shrink-0 cursor-default items-center overflow-hidden rounded-[7px] bg-transparent text-left transition-[color] duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed data-[selected]:bg-v2-overlay-simple-overlay-pressed data-[selected]:hover:bg-v2-overlay-simple-overlay-pressed focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus has-[>button:focus-visible]:outline has-[>button:focus-visible]:outline-2 has-[>button:focus-visible]:-outline-offset-2 has-[>button:focus-visible]:outline-v2-border-border-focus motion-reduce:transition-none"

const headerActionsClass =
  "flex w-0 items-center gap-0.5 overflow-hidden group-hover/row:w-auto group-hover/row:pr-0.5 focus-within:w-auto focus-within:pr-0.5 has-[[data-expanded]]:w-auto has-[[data-expanded]]:pr-0.5"

const groupedCardLabel = {
  "attention:needs": "secondBrain.sidebar.needsYou",
  "attention:running": "secondBrain.sidebar.running",
  "attention:other": "secondBrain.sidebar.otherThreads",
  "recent:today": "secondBrain.sidebar.today",
  "recent:yesterday": "secondBrain.sidebar.yesterday",
  "recent:earlier": "secondBrain.sidebar.earlier",
} as const

export function SecondBrainSidebar() {
  const language = useLanguage()
  const layout = useLayout()
  const navigate = useNavigate()
  const openSettings = useSettingsDialog()
  const ctrl = useSidebarController()
  const command = useCommand()
  const dialog = useDialog()
  const global = useGlobal()
  const server = useServer()
  command.register("sidebar.palette", () => [
    {
      id: "command.palette",
      title: language.t("command.palette"),
      hidden: true,
      onSelect: async () => {
        const conn = server.current
        if (!conn) return
        const ctx = global.ensureServerCtx(conn)
        const { DialogHomeCommandPaletteV2 } = await import("@/components/dialog-command-palette-v2")
        void dialog.show(() => (
          <DialogHomeCommandPaletteV2
            server={conn}
            onSelectSession={(entry) => {
              if (!entry.sessionID || !entry.directory || !entry.server) return
              const directory = entry.project?.worktree ?? entry.directory
              ctx.projects.open(directory)
              ctx.projects.touch(directory)
              navigate(sessionHref(entry.server, entry.sessionID))
            }}
          />
        ))
      },
    },
  ])
  const phone = createMediaQuery(PHONE_QUERY)
  const wide = createMediaQuery("(min-width: 768px)")
  const [sheet, setSheet] = createSignal(false)
  const shown = () => (phone() ? sheet() : wide() && layout.sidebar.opened())
  const panel = createReveal(shown)
  const body = createMemo<{ mounted: boolean; waited: boolean }>(
    (was) => {
      const phase = panel.phase()
      if (phase === "closed") return { mounted: false, waited: false }
      if (phase === "opening") return was.mounted ? was : { mounted: false, waited: true }
      if (phase === "open") return was.mounted ? was : { mounted: true, waited: was.waited }
      return was
    },
    { mounted: panel.phase() === "open", waited: false },
  )
  const path = () => ctrl.location.pathname
  createEffect(on(path, () => setSheet(false), { defer: true }))
  createEffect(on(phone, () => setSheet(false), { defer: true }))
  const closeOnEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !phone() || !sheet()) return
    event.preventDefault()
    setSheet(false)
  }
  onMount(() => window.addEventListener("keydown", closeOnEscape))
  onCleanup(() => window.removeEventListener("keydown", closeOnEscape))
  const fromRoutines = () => new URLSearchParams(ctrl.location.search).get("from") === "routines"
  createEffect(
    on(
      () => path().startsWith("/projects") && !fromRoutines(),
      (onProjects, was) => {
        if (onProjects && !was && !phone() && !layout.sidebar.opened()) layout.sidebar.open()
      },
    ),
  )
  const workspaceLabel = () => {
    const directory = ctrl.brainDirectory()
    if (!directory) return language.t("secondBrain.sidebar.workspace")
    return displayName({ worktree: directory, name: ctrl.workspaceName(directory) })
  }
  const centre = useCommandCentre()
  const inCommandThread = () => {
    const id = sessionFromPath(path())
    return !!id && centre.threads().some((thread) => thread.id === id)
  }
  const railActive = (id: string, href: string) => {
    if (id === "projects") return path().startsWith("/projects") && !fromRoutines()
    if (id === "command") return path() === href || path() === "/routines" || fromRoutines() || inCommandThread()
    return path() === href
  }
  const routing = useIsRouting()
  const [pressed, setPressed] = createSignal<string>()
  const [now, setNow] = createSignal(Date.now())
  createVisibleInterval(() => setNow(Date.now()), 60_000)
  const openPage = (id: string, href: string) => {
    setPressed(id)
    navigate(href)
  }
  const items = () => [
    { id: "overview", icon: "home" as const, label: language.t("secondBrain.sidebar.overview"), href: "/" },
    { id: "projects", icon: "book" as const, label: language.t("secondBrain.sidebar.projects"), href: "/projects" },
    { id: "calendar", icon: "calendar" as const, label: language.t("secondBrain.sidebar.calendar"), href: "/calendar" },
    {
      id: "command",
      icon: "command-centre" as const,
      label: language.t("secondBrain.sidebar.command"),
      href: "/command",
    },
    { id: "review", icon: "checklist" as const, label: language.t("secondBrain.sidebar.review"), href: "/review" },
    { id: "usage", icon: "activity" as const, label: language.t("secondBrain.sidebar.usage"), href: "/usage" },
  ]

  return (
    <div
      data-component="second-brain-sidebar"
      data-expanded={shown() ? "" : undefined}
      data-phone={phone() ? "" : undefined}
      classList={{
        "flex min-h-0 overflow-hidden bg-v2-background-bg-base select-none": true,
        "titlebar-inset-margin m-2 shrink-0 rounded-[16px] shadow-[0_0_0_1px_var(--v2-border-border-muted)] transition-[width] motion-reduce:duration-0":
          !phone(),
        "fixed inset-x-0 bottom-0 z-30 w-full flex-col pb-[env(safe-area-inset-bottom,0px)] shadow-[0_-1px_0_var(--v2-border-border-muted)]":
          phone(),
        "w-16 duration-medium ease-emphasized-decelerate md:w-[320px]": !phone() && layout.sidebar.opened(),
        "w-16 duration-short ease-emphasized-accelerate": !phone() && !layout.sidebar.opened(),
      }}
      onPointerEnter={() => void warmMarkdownWorker().catch(() => undefined)}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget && event.propertyName === "width") panel.settle()
      }}
    >
      <nav
        classList={{
          "flex shrink-0 bg-v2-background-bg-layer-01": true,
          "w-16 flex-col items-center gap-1.5 self-stretch py-2": !phone(),
          "w-full flex-row items-center justify-around px-1 py-1.5": phone(),
          "shadow-[inset_-1px_0_0_var(--v2-border-border-muted)]": !phone() && panel.phase() !== "closed",
        }}
        aria-label={language.t("secondBrain.sidebar.title")}
      >
        <For each={items()}>
          {(item) => (
            <RailItem
              id={item.id}
              icon={item.icon}
              label={item.label}
              phone={phone()}
              active={routing() && pressed() ? pressed() === item.id : railActive(item.id, item.href)}
              onClick={() => openPage(item.id, item.href)}
              onIntent={() => prefetchPage(item.href)}
            />
          )}
        </For>
        <Show when={phone()}>
          <RailItem
            id="threads"
            icon="sidebar"
            label={language.t("secondBrain.sidebar.threads")}
            phone
            active={sheet()}
            expanded={sheet()}
            onClick={() => setSheet((open) => !open)}
          />
        </Show>
        <RailItem
          id="settings"
          icon="settings-gear"
          label={language.t("sidebar.settings")}
          phone={phone()}
          onClick={() => openSettings()}
        />
      </nav>

      <aside
        aria-label={language.t("secondBrain.sidebar.projectsSection")}
        inert={shown() ? undefined : true}
        classList={{
          "hidden min-h-0 min-w-0 flex-1 flex-col overflow-hidden transition-opacity motion-reduce:duration-0": true,
          "md:flex": !phone(),
          "fixed inset-x-2 top-[calc(env(safe-area-inset-top,0px)+8px)] bottom-[calc(env(safe-area-inset-bottom,0px)+64px)] z-40 rounded-[16px] bg-v2-background-bg-base shadow-[0_0_0_1px_var(--v2-border-border-muted)]":
            phone(),
          "!flex": phone() && panel.phase() !== "closed",
          "opacity-100 duration-medium ease-emphasized-decelerate": shown(),
          "opacity-0 duration-short ease-emphasized-accelerate": !shown(),
        }}
      >
        <Show when={body().mounted}>
          <div
            data-sidebar-section="projects"
            class="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-3 pt-1"
            classList={{ "animate-enter": body().waited, "w-[256px]": !phone(), "w-full": phone() }}
          >
            <WorkspaceHeader ctrl={ctrl} />
            <Show
              when={ctrl.brainDirectory()}
              fallback={
                <p class="px-3 py-1 type-meta text-v2-text-text-muted">
                  {language.t("secondBrain.sidebar.noWorkspace")}
                </p>
              }
            >
              <Show when={ctrl.folderMissing(ctrl.brainDirectory()!)}>
                <MissingFolder ctrl={ctrl} directory={ctrl.brainDirectory()!} />
              </Show>
              <Show when={ctrl.folderMissing(ctrl.brainDirectory()!) !== true}>
                <GroupTabs ctrl={ctrl} />
                <SelectionGlide ctrl={ctrl}>
                  <Show
                    when={ctrl.grouping() === "project"}
                    fallback={
                      <>
                        <ProjectsFailed ctrl={ctrl} />
                        <GroupedCards ctrl={ctrl} now={now()} />
                      </>
                    }
                  >
                    <Show when={ctrl.groups().command.length > 0}>
                      <ThreadGroup
                        ctrl={ctrl}
                        id={COMMAND_GROUP}
                        label={language.t("secondBrain.sidebar.command")}
                        threads={ctrl.groups().command}
                        now={now()}
                        onNewThread={() => navigate("/command")}
                      />
                    </Show>
                    <For each={ctrl.projects()}>
                      {(project) => (
                        <ProjectGroup
                          ctrl={ctrl}
                          project={project}
                          threads={ctrl.projectThreads().get(project.id) ?? []}
                          now={now()}
                        />
                      )}
                    </For>
                    <ProjectsFailed ctrl={ctrl} />
                    <Show when={!ctrl.loading() && !ctrl.failed() && ctrl.projects().length === 0}>
                      <p class="px-3 py-1 type-meta text-v2-text-text-muted">
                        {language.t("secondBrain.sidebar.noProjectFolders")}
                      </p>
                    </Show>
                    <ThreadGroup
                      ctrl={ctrl}
                      id={BRAIN_GROUP}
                      label={workspaceLabel()}
                      threads={ctrl.groups().workspace}
                      now={now()}
                      onNewThread={ctrl.newBrainThread}
                      archivedDirectory={ctrl.brainDirectory()}
                    />
                  </Show>
                </SelectionGlide>
              </Show>
            </Show>
          </div>
        </Show>
      </aside>
    </div>
  )
}

function RailItem(props: {
  id: string
  icon: string
  label: string
  active?: boolean
  phone?: boolean
  expanded?: boolean
  onClick: () => void
  onIntent?: () => void
}) {
  const wrapper = () => {
    if (props.phone) return "flex min-w-11 flex-1 justify-center"
    return props.id === "settings" ? "mt-auto w-full" : "w-full"
  }
  return (
    <TooltipV2 placement={props.phone ? "top" : "right"} value={props.label} class={wrapper()}>
      <button
        type="button"
        data-sidebar-item={props.id}
        data-selected={props.active ? "" : undefined}
        class="group/rail flex w-full justify-center focus-visible:outline-none"
        aria-label={props.label}
        aria-current={props.active && props.expanded === undefined ? "page" : undefined}
        aria-expanded={props.expanded}
        onClick={props.onClick}
        onPointerEnter={() => props.onIntent?.()}
        onFocus={() => props.onIntent?.()}
      >
        <span
          classList={{
            "flex size-11 items-center justify-center rounded-[12px] transition-colors duration-short ease-standard group-focus-visible/rail:outline group-focus-visible/rail:outline-2 group-focus-visible/rail:outline-offset-2 group-focus-visible/rail:outline-v2-border-border-focus motion-reduce:transition-none": true,
            "bg-v2-background-bg-accent-container text-v2-text-text-on-accent-container": !!props.active,
            "text-v2-icon-icon-muted group-hover/rail:bg-v2-overlay-simple-overlay-hover group-hover/rail:text-v2-icon-icon-base":
              !props.active,
          }}
        >
          <Icon name={props.icon} size="large" />
        </span>
      </button>
    </TooltipV2>
  )
}

function MissingFolder(props: { ctrl: SidebarController; directory: string }) {
  const language = useLanguage()
  const action =
    "rounded-full px-2 py-0.5 type-meta text-v2-text-text-muted transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base motion-reduce:transition-none"
  return (
    <div role="alert" data-sidebar-item="folder-missing" class="flex flex-col gap-1 px-3 py-1">
      <p class="type-meta text-v2-text-text-critical [font-weight:600]">
        {language.t("secondBrain.sidebar.folderMissing")}
      </p>
      <p class="break-all type-meta text-v2-text-text-muted">
        {language.t("secondBrain.sidebar.folderMissingDescription", { path: props.directory })}
      </p>
      <div class="-ml-2 flex flex-wrap gap-1">
        <button type="button" class={action} onClick={() => props.ctrl.locateWorkspace(props.directory)}>
          {language.t("secondBrain.sidebar.locateFolder")}
        </button>
        <button type="button" class={action} onClick={() => props.ctrl.removeWorkspace(props.directory)}>
          {language.t("secondBrain.sidebar.removeWorkspace")}
        </button>
      </div>
    </div>
  )
}

function WorkspaceHeader(props: { ctrl: SidebarController }) {
  const language = useLanguage()
  const dialog = useDialog()
  const navigate = useNavigate()
  const server = useServer()
  const addProject = () => {
    const current = server.current
    if (current) void dialog.show(() => <DialogAddProject server={current} onAdd={props.ctrl.addProject} />)
  }
  const present = () => {
    const directory = props.ctrl.brainDirectory()
    return directory && props.ctrl.folderMissing(directory) !== true ? directory : undefined
  }
  const name = (directory: string) => displayName({ worktree: directory, name: props.ctrl.workspaceName(directory) })
  return (
    <div class="flex h-10 w-full shrink-0 items-center gap-1 pt-1.5">
      <MenuV2 gutter={4} modal={false} placement="bottom-start" onOpenChange={props.ctrl.setSwitcherOpen}>
        <MenuV2.Trigger
          as="button"
          type="button"
          data-sidebar-item="workspace"
          class="flex min-w-0 items-center gap-1 rounded-full px-3 py-1 text-left type-section text-v2-text-text-base transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
          aria-label={language.t("secondBrain.sidebar.switchWorkspace")}
        >
          <span class="min-w-0 truncate">
            {props.ctrl.brainDirectory()
              ? name(props.ctrl.brainDirectory()!)
              : language.t("secondBrain.sidebar.workspace")}
          </span>
          <Icon name="chevron-down" size="small" class="shrink-0 text-v2-icon-icon-muted" />
        </MenuV2.Trigger>
        <MenuV2.Portal>
          <MenuV2.Content>
            <For each={props.ctrl.workspaces()}>
              {(workspace) => (
                <MenuV2.Item onSelect={() => props.ctrl.selectWorkspace(workspace.worktree)}>
                  <span class="flex min-w-0 items-center gap-2">
                    <span class="flex size-4 shrink-0 items-center justify-center">
                      <Show when={workspace.worktree === props.ctrl.brainDirectory()}>
                        <Icon name="check" size="small" />
                      </Show>
                    </span>
                    <PathTooltip
                      placement="right"
                      class="min-w-0"
                      name={name(workspace.worktree)}
                      path={workspace.worktree}
                    >
                      <span class="min-w-0 truncate">{name(workspace.worktree)}</span>
                    </PathTooltip>
                    <Show when={props.ctrl.folderMissing(workspace.worktree)}>
                      <span class="shrink-0 type-meta text-v2-text-text-muted">
                        {language.t("secondBrain.sidebar.folderMissing")}
                      </span>
                    </Show>
                  </span>
                </MenuV2.Item>
              )}
            </For>
            <MenuV2.Item onSelect={props.ctrl.chooseFolder}>{language.t("secondBrain.command.openFolder")}</MenuV2.Item>
            <Show when={present()}>
              {(directory) => (
                <>
                  <MenuV2.Separator />
                  <MenuV2.Item onSelect={() => navigate("/projects?new=1")}>
                    {language.t("secondBrain.projects.new")}
                  </MenuV2.Item>
                  <MenuV2.Item onSelect={addProject}>{language.t("secondBrain.sidebar.addProject")}</MenuV2.Item>
                  <MenuV2.Separator />
                  <MenuV2.Item onSelect={() => navigate("/projects/overview")}>
                    {language.t("secondBrain.projects.overview.title")}
                  </MenuV2.Item>
                  <MenuV2.Item
                    onSelect={() => dialog.show(() => <DialogInstructions workspaceDirectory={directory()} />)}
                  >
                    {language.t("secondBrain.sidebar.workspaceInstructions")}
                  </MenuV2.Item>
                </>
              )}
            </Show>
          </MenuV2.Content>
        </MenuV2.Portal>
      </MenuV2>
      <div class="flex-1" />
      <Show when={present()}>
        <div class="flex shrink-0 overflow-hidden rounded-[10px] bg-v2-background-bg-layer-01 shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)]">
          <TooltipV2 placement="bottom" class="flex" value={language.t("secondBrain.sidebar.addProject")}>
            <IconButtonV2
              type="button"
              data-sidebar-item="add-project"
              variant="ghost-muted"
              size="large"
              class="!h-[30px] !w-8 !rounded-none focus-visible:!outline-offset-[-2px]"
              icon={<Icon name="folder-add-left" size="small" />}
              aria-label={language.t("secondBrain.sidebar.addProject")}
              onClick={addProject}
            />
          </TooltipV2>
        </div>
      </Show>
    </div>
  )
}

function ProjectsFailed(props: { ctrl: SidebarController }) {
  const language = useLanguage()
  return (
    <Show when={props.ctrl.failed()}>
      <div class="flex items-center gap-1 px-3 py-1">
        <p role="alert" class="min-w-0 flex-1 type-meta text-v2-text-text-critical">
          {language.t("common.requestFailed")}
        </p>
        <button
          type="button"
          class="shrink-0 rounded-full px-2 py-0.5 text-[12px] text-v2-text-text-muted transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base motion-reduce:transition-none"
          onClick={props.ctrl.retryProjects}
        >
          {language.t("secondBrain.error.retry")}
        </button>
      </div>
    </Show>
  )
}

const groupings = ["project", "attention", "recent"] as const
const groupingLabel = {
  project: "secondBrain.sidebar.groupByProject",
  attention: "secondBrain.sidebar.groupByAttention",
  recent: "secondBrain.sidebar.groupByRecent",
} as const

function GroupTabs(props: { ctrl: SidebarController }) {
  const language = useLanguage()
  const tabs: HTMLButtonElement[] = []
  const [ink, setInk] = createStore({ left: 0, width: 0, ready: false })
  const measure = () => {
    const tab = tabs[groupings.indexOf(props.ctrl.grouping())]
    if (tab) setInk({ left: tab.offsetLeft, width: tab.offsetWidth })
  }
  onMount(() => {
    measure()
    const observer = new ResizeObserver(measure)
    tabs.forEach((tab) => observer.observe(tab))
    onCleanup(() => observer.disconnect())
    requestAnimationFrame(() => setInk("ready", true))
  })
  createEffect(on(props.ctrl.grouping, measure, { defer: true }))
  const step = (event: KeyboardEvent) => {
    const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0
    if (!delta) return
    event.preventDefault()
    const index = (groupings.indexOf(props.ctrl.grouping()) + delta + groupings.length) % groupings.length
    props.ctrl.setGrouping(groupings[index])
    tabs[index]?.focus()
  }
  return (
    <div
      role="tablist"
      aria-label={language.t("secondBrain.sidebar.groupBy")}
      class="relative mb-1 flex shrink-0 gap-4 border-b border-v2-border-border-muted px-3"
      onKeyDown={step}
    >
      <For each={groupings}>
        {(mode, index) => (
          <button
            ref={(element) => (tabs[index()] = element)}
            type="button"
            role="tab"
            id={`sidebar-tab-${mode}`}
            aria-controls="sidebar-threads"
            aria-selected={props.ctrl.grouping() === mode}
            tabIndex={props.ctrl.grouping() === mode ? 0 : -1}
            class="flex items-center gap-1 pb-2 pt-1.5 type-control text-v2-text-text-muted transition-colors duration-short ease-standard hover:text-v2-text-text-base aria-selected:text-v2-text-text-base focus-visible:rounded-[4px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
            onClick={() => props.ctrl.setGrouping(mode)}
          >
            {language.t(groupingLabel[mode])}
            <Show when={mode === "attention" && props.ctrl.needsYou()}>
              {(count) => <span class="type-caption text-v2-state-fg-warning [font-weight:600]">{count()}</span>}
            </Show>
          </button>
        )}
      </For>
      <span
        aria-hidden="true"
        class="pointer-events-none absolute -bottom-px left-0 h-0.5 rounded-full bg-v2-text-text-base"
        classList={{
          "transition-[transform,width] duration-medium ease-standard motion-reduce:transition-none": ink.ready,
        }}
        style={{ width: `${ink.width}px`, transform: `translateX(${ink.left}px)` }}
      />
    </div>
  )
}

function SelectionGlide(props: ParentProps<{ ctrl: SidebarController }>) {
  let list!: HTMLDivElement
  createEffect(
    on(
      props.ctrl.grouping,
      (mode, previous) => {
        if (!previous || prefersReducedMotion()) return
        const side = groupings.indexOf(mode) > groupings.indexOf(previous) ? 1 : -1
        list.animate(
          [
            { opacity: 0, transform: `translateX(${side * 12}px)` },
            { opacity: 1, transform: "none" },
          ],
          {
            duration: motionDuration("swap-in"),
            easing: getComputedStyle(list).getPropertyValue("--v2-ease-standard").trim() || "ease-out",
          },
        )
      },
      { defer: true },
    ),
  )
  return (
    <div
      ref={list}
      id="sidebar-threads"
      role="tabpanel"
      aria-labelledby={`sidebar-tab-${props.ctrl.grouping()}`}
      class="relative flex flex-col gap-6 pt-3"
    >
      {props.children}
    </div>
  )
}

function ThreadStatusMark(props: { state: ThreadState }) {
  const language = useLanguage()
  return (
    <Switch>
      <Match when={props.state === "approval"}>
        <span
          data-sidebar-status="approval"
          class="sidebar-mark-pop flex shrink-0 items-center text-v2-state-fg-warning"
          role="img"
          aria-label={language.t("secondBrain.activity.run.approval")}
        >
          <Icon name="warning" size="small" />
        </span>
      </Match>
      <Match when={props.state === "running"}>
        <span
          data-sidebar-status="running"
          class="size-2 shrink-0 rounded-full bg-v2-icon-icon-accent running-pulse"
          role="img"
          aria-label={language.t("secondBrain.sidebar.running")}
        />
      </Match>
    </Switch>
  )
}

function ThreadFinishMark(props: { mark: FinishMark | undefined }) {
  const language = useLanguage()
  return (
    <Switch>
      <Match when={props.mark === "reply"}>
        <span
          data-sidebar-status="reply"
          class="sidebar-mark-pop flex shrink-0 items-center text-v2-icon-icon-accent"
          role="img"
          aria-label={language.t("secondBrain.sidebar.finish.reply")}
          title={language.t("secondBrain.sidebar.finish.reply")}
        >
          <Icon name="reply" size="small" />
        </span>
      </Match>
      <Match when={props.mark === "done"}>
        <span
          data-sidebar-status="done"
          class="sidebar-mark-pop flex shrink-0 items-center text-v2-state-fg-success"
          role="img"
          aria-label={language.t("secondBrain.sidebar.finish.done")}
          title={language.t("secondBrain.sidebar.finish.done")}
        >
          <Icon name="check" size="small" />
        </span>
      </Match>
      <Match when={props.mark === "failed"}>
        <span
          data-sidebar-status="failed"
          class="sidebar-mark-pop flex shrink-0 items-center text-v2-text-text-critical"
          role="img"
          aria-label={language.t("secondBrain.sidebar.finish.failed")}
          title={language.t("secondBrain.sidebar.finish.failed")}
        >
          <Icon name="warning" size="small" />
        </span>
      </Match>
    </Switch>
  )
}

function CardMarks(props: { summary?: CardSummary }) {
  return (
    <>
      <Show when={props.summary?.approvals}>
        <ThreadStatusMark state="approval" />
      </Show>
      <Show when={props.summary?.running}>
        <ThreadStatusMark state="running" />
      </Show>
    </>
  )
}

function SidebarCard(props: ComponentProps<"div"> & { cardID: string; label: string; summary?: CardSummary }) {
  const language = useLanguage()
  const [local, rest] = splitProps(props, ["cardID", "label", "summary", "children"])
  const running = () => local.summary?.running ?? 0
  return (
    <div
      {...rest}
      data-sidebar-card={local.cardID}
      role="group"
      aria-label={
        running() > 0
          ? language.plural("secondBrain.sidebar.cardRunning", running(), { name: local.label, count: running() })
          : local.label
      }
      class="relative flex shrink-0 flex-col gap-1"
    >
      {local.children}
    </div>
  )
}

function formatCompactTime(part: CompactTimePart, t: ReturnType<typeof useLanguage>["t"]) {
  if (part.unit === "now") return t("secondBrain.sidebar.time.now")
  if (part.unit === "minutes") return t("secondBrain.sidebar.time.minutes", { count: part.count })
  if (part.unit === "hours") return t("secondBrain.sidebar.time.hours", { count: part.count })
  if (part.unit === "days") return t("secondBrain.sidebar.time.days", { count: part.count })
  return t("secondBrain.sidebar.time.weeks", { count: part.count })
}

function threadFolderName(ctrl: SidebarController, session: Session, commandLabel: string) {
  if (sessionOrigin(session)?.commandCentre) return commandLabel
  const matched = projectForDirectory(ctrl.projects(), session.directory)?.name
  if (matched) return matched
  const brain = ctrl.brainDirectory()
  return displayName({
    worktree: brain ?? session.directory,
    name: brain ? ctrl.workspaceName(brain) : undefined,
  })
}

function GroupedCards(props: { ctrl: SidebarController; now: number }) {
  const language = useLanguage()
  return (
    <For
      each={props.ctrl.cards().map((card) => card.id)}
      fallback={
        <p class="px-3 py-1 type-meta text-v2-text-text-muted">{language.t("secondBrain.sidebar.noThreads")}</p>
      }
    >
      {(id) => <GroupedCard ctrl={props.ctrl} id={id as keyof typeof groupedCardLabel} now={props.now} />}
    </For>
  )
}

function GroupedCard(props: { ctrl: SidebarController; id: keyof typeof groupedCardLabel; now: number }) {
  const language = useLanguage()
  const card = () => props.ctrl.card(props.id)
  const open = () => props.ctrl.expanded(props.id)
  const label = () => language.t(groupedCardLabel[props.id])
  return (
    <SidebarCard cardID={props.id} label={label()} summary={card()?.summary}>
      <div class={`${captionRowClass} grid-cols-[1fr]`}>
        <button
          type="button"
          class="flex h-7 min-w-0 items-center gap-1.5 pl-2 pr-1.5 text-left focus-visible:outline-none"
          aria-expanded={open()}
          onClick={() => props.ctrl.toggleExpanded(props.id)}
        >
          <span class="min-w-0 flex-1 truncate type-caption tracking-[0.02em] text-v2-text-text-faint [font-weight:600] transition-colors duration-short ease-standard group-hover/row:text-v2-text-text-base motion-reduce:transition-none">
            {label()}
          </span>
          <CardMarks summary={card()?.summary} />
          <span class="shrink-0 type-caption text-v2-text-text-faint tabular-nums">{card()?.summary.total ?? 0}</span>
          <Chevron open={open()} />
        </button>
      </div>
      <Reveal open={open()} variant="even">
        <Show
          when={props.id === "attention:needs" || props.id === "attention:running"}
          fallback={<ThreadList ctrl={props.ctrl} threads={card()?.threads ?? []} now={props.now} showProject />}
        >
          <InboxCards ctrl={props.ctrl} threads={card()?.threads ?? []} />
        </Show>
      </Reveal>
    </SidebarCard>
  )
}

function InboxCards(props: { ctrl: SidebarController; threads: ThreadNode<Session>[] }) {
  const language = useLanguage()
  const fresh = createFreshItems()
  return (
    <div class="flex flex-col gap-1.5 pb-1 pl-3 pr-0.5 pt-0.5">
      <For each={props.threads}>
        {(node) => {
          const enter = fresh(node.session.id)
          const approach = warmOnApproach(props.ctrl, () => node.session.id)
          const state = () => props.ctrl.subtreeState(node)
          const folder = () => threadFolderName(props.ctrl, node.session, language.t("secondBrain.sidebar.command"))
          return (
            <button
              type="button"
              data-sidebar-thread={node.session.id}
              data-sidebar-thread-open
              data-selected={props.ctrl.activeSessionID() === node.session.id ? "" : undefined}
              aria-current={props.ctrl.activeSessionID() === node.session.id ? "page" : undefined}
              class={`relative flex w-full min-w-0 flex-col gap-0.5 overflow-hidden rounded-[12px] bg-v2-background-bg-layer-01 px-3 py-2 text-left shadow-[0_0_0_1px_var(--v2-border-border-muted)] transition-[background-color,box-shadow] duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover data-[selected]:shadow-[0_0_0_1px_var(--v2-border-border-focus)] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none ${enter ? "animate-enter" : ""}`}
              onPointerEnter={approach.onPointerEnter}
              onPointerLeave={approach.onPointerLeave}
              onPointerDown={approach.onPointerDown}
              onFocus={approach.onFocus}
              onClick={() => props.ctrl.openThread(node.session)}
            >
              <Show when={state() === "running"}>
                <span aria-hidden="true" class="sidebar-card-line" />
              </Show>
              <span class="flex min-w-0 items-center gap-1.5">
                <span class="min-w-0 flex-1 truncate type-control text-v2-text-text-base">
                  {sessionTitle(node.session.title) || node.session.id}
                </span>
                <ThreadStatusMark state={state()} />
              </span>
              <span class="truncate type-meta text-v2-text-text-muted">{folder()}</span>
              <Show when={state() === "approval"}>
                <span class="type-meta text-v2-state-fg-warning">
                  {language.t("secondBrain.activity.run.approval")}
                </span>
              </Show>
            </button>
          )
        }}
      </For>
    </div>
  )
}

function warmOnApproach(ctrl: SidebarController, sessionID: () => string) {
  const open = () => ctrl.activeSessionID() === sessionID()
  return {
    onPointerEnter: () => void (open() || ctrl.threadWarmer.hover(sessionID())),
    onPointerLeave: () => ctrl.threadWarmer.cancel(),
    onPointerDown: () => void (open() || ctrl.threadWarmer.start(sessionID())),
    onFocus: () => void (open() || ctrl.threadWarmer.hover(sessionID())),
  }
}

function openRowMenu(event: MouseEvent, open: (value: true) => void) {
  if (
    event.target instanceof Element &&
    event.target.closest("input, textarea, [contenteditable]:not([contenteditable='false'])")
  )
    return
  event.preventDefault()
  open(true)
}

function Chevron(props: { open: boolean }) {
  return (
    <span
      class="flex size-4 shrink-0 items-center justify-center text-v2-icon-icon-muted opacity-60 transition-transform duration-medium ease-standard motion-reduce:transition-none"
      classList={{ "-rotate-90": !props.open }}
    >
      <Icon name="chevron-down" size="small" />
    </span>
  )
}

function ProjectGroup(props: {
  ctrl: SidebarController
  project: SidebarProjectItem
  threads: ThreadNode<Session>[]
  now: number
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const platform = usePlatform()
  const server = useServer()
  const open = () => props.ctrl.expanded(props.project.id)
  const missing = () => props.project.folderMissing
  const summary = () => props.ctrl.card(props.project.id)?.summary
  const [menuOpen, setMenuOpen] = createSignal(false)
  const missingPath = () =>
    props.project.entry.project.location?.displayPath ??
    props.project.entry.project.location?.path ??
    props.project.threadDirectory
  const openResolve = () => {
    const conn = server.current
    if (!conn) return
    dialog.show(() => (
      <DialogResolveMissingProject
        server={conn}
        name={props.project.name}
        missingPath={missingPath()}
        suggestions={props.ctrl.pendingFolders}
        onRefresh={props.ctrl.refreshFolders}
        onRelocate={(folder) => props.ctrl.relocateProject(props.project, folder)}
        onArchive={() => props.ctrl.removeProject(props.project)}
      />
    ))
  }
  const openFolder = () =>
    platform.openPath?.(props.project.threadDirectory).catch((cause: unknown) =>
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: cause instanceof Error ? cause.message : String(cause),
      }),
    )
  const openFolderLabel = () =>
    language.t(
      platform.os === "macos"
        ? "secondBrain.sidebar.openFolder.finder"
        : platform.os === "windows"
          ? "secondBrain.sidebar.openFolder.fileExplorer"
          : "secondBrain.sidebar.openFolder.fileManager",
    )
  return (
    <SidebarCard
      data-sidebar-project={props.project.id}
      data-folder-missing={missing() ? "" : undefined}
      cardID={props.project.id}
      label={props.project.name}
      summary={summary()}
    >
      <div
        class={`${captionRowClass} grid-cols-[minmax(0,1fr)_auto]`}
        data-selected={props.ctrl.activeProjectID() === props.project.id && !open() ? "" : undefined}
        onContextMenu={(event) => openRowMenu(event, setMenuOpen)}
      >
        <button
          type="button"
          class="flex h-7 min-w-0 items-center gap-1.5 pl-2 pr-1.5 text-left focus-visible:outline-none"
          aria-expanded={missing() ? undefined : open()}
          onClick={() => (missing() ? openResolve() : props.ctrl.toggleExpanded(props.project.id))}
        >
          <Show when={missing()}>
            <span
              data-sidebar-project-missing
              class="flex size-5 shrink-0 items-center justify-center rounded-[6px] bg-v2-state-bg-warning text-v2-state-fg-warning"
              title={language.t("secondBrain.sidebar.folderMissing")}
            >
              <Icon name="folder-missing" size="small" />
            </span>
          </Show>
          <span
            class="min-w-0 flex-1 truncate type-caption tracking-[0.02em] [font-weight:600] transition-colors duration-short ease-standard group-hover/row:text-v2-text-text-base motion-reduce:transition-none"
            classList={{
              "text-v2-text-text-faint": missing() || props.ctrl.activeProjectID() !== props.project.id || open(),
              "text-v2-text-text-base": !missing() && props.ctrl.activeProjectID() === props.project.id && !open(),
            }}
          >
            {props.project.name}
          </span>
          <Show when={!missing()}>
            <span class="flex shrink-0 items-center gap-1.5">
              <CardMarks summary={summary()} />
              <Chevron open={open()} />
            </span>
          </Show>
        </button>
        <Show
          when={missing()}
          fallback={
            <div class={headerActionsClass}>
              <TooltipV2 placement="right" value={language.t("secondBrain.sidebar.newThread")}>
                <IconButtonV2
                  type="button"
                  variant="ghost-muted"
                  size="normal"
                  class="focus-visible:!outline-offset-[-2px]"
                  icon={<Icon name="plus" size="small" />}
                  aria-label={language.t("secondBrain.sidebar.newThread")}
                  onClick={() => props.ctrl.newThread(props.project)}
                />
              </TooltipV2>
              <MenuV2 gutter={4} modal={false} placement="bottom-start" open={menuOpen()} onOpenChange={setMenuOpen}>
                <TooltipV2 placement="right" value={language.t("secondBrain.sidebar.projectActions")}>
                  <MenuV2.Trigger
                    as={IconButtonV2}
                    variant="ghost-muted"
                    size="normal"
                    class="focus-visible:!outline-offset-[-2px]"
                    icon={<Icon name="outline-dots" size="small" />}
                    aria-label={language.t("secondBrain.sidebar.projectActions")}
                  />
                </TooltipV2>
                <MenuV2.Portal>
                  <MenuV2.Content>
                    <MenuV2.Item onSelect={() => props.ctrl.openProjectCard(props.project)}>
                      {language.t("secondBrain.sidebar.openProjectCard")}
                    </MenuV2.Item>
                    <Show when={platform.openPath}>
                      <MenuV2.Item onSelect={() => void openFolder()}>{openFolderLabel()}</MenuV2.Item>
                    </Show>
                    <MenuV2.Item
                      onSelect={() =>
                        dialog.show(() => (
                          <DialogArchivedThreads ctrl={props.ctrl} directory={props.project.threadDirectory} />
                        ))
                      }
                    >
                      {language.t("secondBrain.sidebar.archivedThreads")}
                    </MenuV2.Item>
                    <MenuV2.Item
                      onSelect={() => {
                        const workspace = props.ctrl.brainDirectory()
                        if (workspace)
                          dialog.show(() => (
                            <DialogInstructions workspaceDirectory={workspace} project={props.project} />
                          ))
                      }}
                    >
                      {language.t("secondBrain.sidebar.projectInstructions")}
                    </MenuV2.Item>
                    <MenuV2.Separator />
                    <MenuV2.Item
                      critical
                      onSelect={() =>
                        dialog.show(() => (
                          <DialogRemoveProject
                            name={props.project.name}
                            path={
                              props.project.entry.threadDirectoryKind === "folder"
                                ? undefined
                                : props.project.threadDirectory
                            }
                            onRemove={() => props.ctrl.removeProject(props.project)}
                            onDelete={(files) => props.ctrl.deleteProject(props.project, files)}
                          />
                        ))
                      }
                    >
                      {language.t("secondBrain.sidebar.removeProject")}
                    </MenuV2.Item>
                  </MenuV2.Content>
                </MenuV2.Portal>
              </MenuV2>
            </div>
          }
        >
          <div class="flex items-center pr-1.5">
            <button
              type="button"
              data-sidebar-project-resolve
              class="h-[22px] rounded-full bg-v2-state-bg-warning px-2 text-[11px] [font-weight:600] text-v2-state-fg-warning shadow-[inset_0_0_0_1px_var(--v2-state-border-warning)] transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
              onClick={openResolve}
            >
              {language.t("secondBrain.sidebar.missingProject.resolve")}
            </button>
          </div>
        </Show>
      </div>
      <Show when={!missing()}>
        <Reveal open={open()} variant="even">
          <ThreadList ctrl={props.ctrl} threads={props.threads} now={props.now} />
        </Reveal>
      </Show>
    </SidebarCard>
  )
}

function ThreadGroup(props: {
  ctrl: SidebarController
  id: string
  label: string
  threads: ThreadNode<Session>[]
  now: number
  onNewThread?: () => void
  archivedDirectory?: string
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const open = () => props.ctrl.expanded(props.id)
  const summary = () => props.ctrl.card(props.id)?.summary
  const [menuOpen, setMenuOpen] = createSignal(false)
  return (
    <SidebarCard data-sidebar-group={props.id} cardID={props.id} label={props.label} summary={summary()}>
      <div
        class={`${captionRowClass} grid-cols-[minmax(0,1fr)_auto]`}
        onContextMenu={(event) => props.archivedDirectory && openRowMenu(event, setMenuOpen)}
      >
        <button
          type="button"
          class="flex h-7 min-w-0 items-center gap-1.5 pl-2 pr-1.5 text-left focus-visible:outline-none"
          aria-expanded={open()}
          onClick={() => props.ctrl.toggleExpanded(props.id)}
        >
          <span class="min-w-0 flex-1 truncate type-caption tracking-[0.02em] text-v2-text-text-faint [font-weight:600] transition-colors duration-short ease-standard group-hover/row:text-v2-text-text-base motion-reduce:transition-none">
            {props.label}
          </span>
          <span class="flex shrink-0 items-center gap-1.5">
            <CardMarks summary={summary()} />
            <Chevron open={open()} />
          </span>
        </button>
        <div class={headerActionsClass}>
          <Show when={props.onNewThread}>
            {(run) => (
              <TooltipV2 placement="right" value={language.t("secondBrain.sidebar.newThread")}>
                <IconButtonV2
                  type="button"
                  variant="ghost-muted"
                  size="normal"
                  class="focus-visible:!outline-offset-[-2px]"
                  icon={<Icon name="plus" size="small" />}
                  aria-label={language.t("secondBrain.sidebar.newThread")}
                  onClick={run()}
                />
              </TooltipV2>
            )}
          </Show>
          <Show when={props.archivedDirectory}>
            {(directory) => (
              <MenuV2 gutter={4} modal={false} placement="bottom-start" open={menuOpen()} onOpenChange={setMenuOpen}>
                <MenuV2.Trigger
                  as={IconButtonV2}
                  variant="ghost-muted"
                  size="normal"
                  class="focus-visible:!outline-offset-[-2px]"
                  icon={<Icon name="outline-dots" size="small" />}
                  aria-label={language.t("secondBrain.sidebar.workspaceThreadActions")}
                />
                <MenuV2.Portal>
                  <MenuV2.Content>
                    <MenuV2.Item
                      onSelect={() =>
                        dialog.show(() => <DialogArchivedThreads ctrl={props.ctrl} directory={directory()} />)
                      }
                    >
                      {language.t("secondBrain.sidebar.archivedThreads")}
                    </MenuV2.Item>
                  </MenuV2.Content>
                </MenuV2.Portal>
              </MenuV2>
            )}
          </Show>
        </div>
      </div>
      <Reveal open={open()} variant="even">
        <ThreadList ctrl={props.ctrl} threads={props.threads} now={props.now} />
      </Reveal>
    </SidebarCard>
  )
}

function ThreadList(props: {
  ctrl: SidebarController
  threads: ThreadNode<Session>[]
  now: number
  showProject?: boolean
}) {
  const language = useLanguage()
  const fresh = createFreshItems()
  return (
    <div class="flex flex-col gap-0.5 pl-3">
      <For each={props.threads}>
        {(node) => {
          const enter = fresh(node.session.id)
          return (
            <ThreadRow
              ctrl={props.ctrl}
              node={node}
              depth={0}
              now={props.now}
              showProject={props.showProject}
              enter={enter}
            />
          )
        }}
      </For>
      <Show when={props.threads.length === 0}>
        <p class="py-1 pl-[30px] type-meta text-v2-text-text-faint">{language.t("secondBrain.sidebar.noThreads")}</p>
      </Show>
    </div>
  )
}

function ThreadRowCue(props: {
  ctrl: SidebarController
  node: ThreadNode<Session>
  state: ThreadState
  finish: FinishMark | undefined
  active: boolean
  showProject?: boolean
  now: number
  hidden: boolean
}) {
  const language = useLanguage()
  const cue = createMemo(() =>
    sidebarRowCue({
      state: props.state,
      finish: props.finish,
      active: props.active,
      showProject: !!props.showProject,
      projectLabel: props.showProject
        ? threadFolderName(props.ctrl, props.node.session, language.t("secondBrain.sidebar.command"))
        : undefined,
      updatedAt: lastUpdate(props.node.session),
      now: props.now,
    }),
  )
  const text = () => {
    const value = cue()
    if (value.kind === "approval") return language.t("secondBrain.sidebar.cue.approve")
    if (value.kind === "reply") return language.t("secondBrain.sidebar.cue.reply")
    if (value.kind === "done") return language.t("secondBrain.sidebar.cue.done")
    if (value.kind === "failed") return language.t("secondBrain.sidebar.cue.failed")
    if (value.kind === "project") return value.label
    return formatCompactTime(value.value, language.t)
  }
  return (
    <span
      data-sidebar-cue={cue().kind}
      class="pointer-events-none truncate type-caption tabular-nums transition-opacity duration-exit-small ease-standard group-hover/row:opacity-0 group-has-[:focus-visible]/row:opacity-0 [@media(pointer:coarse)]:group-data-[selected]/row:opacity-0 motion-reduce:transition-none"
      classList={{
        "opacity-0": props.hidden,
        "text-v2-state-fg-warning [font-weight:500]": cue().kind === "approval",
        "text-v2-icon-icon-accent [font-weight:500]": cue().kind === "reply",
        "text-v2-state-fg-success [font-weight:500]": cue().kind === "done",
        "text-v2-text-text-critical [font-weight:500]": cue().kind === "failed",
        "max-w-[74px] text-v2-text-text-faint": cue().kind === "project",
        "text-v2-text-text-faint": cue().kind === "time",
      }}
    >
      {text()}
    </span>
  )
}

function ThreadRow(props: {
  ctrl: SidebarController
  node: ThreadNode<Session>
  depth: number
  now: number
  showProject?: boolean
  enter?: boolean
}) {
  const language = useLanguage()
  const [editing, setEditing] = createSignal(false)
  const session = () => props.node.session
  const approach = warmOnApproach(props.ctrl, () => session().id)
  const active = () => props.ctrl.activeSessionID() === session().id
  const isChild = () => props.depth > 0
  const hasChildren = () => props.ctrl.hasChildren(props.node)
  const childTotal = () => descendantCount(props.node)
  const title = () => sessionTitle(session().title) || session().id
  const untitled = () => !session().title || sessionTitle(session().title) !== session().title
  const pinned = () => sessionPinnedAt(session()) !== undefined
  const state = () => props.ctrl.subtreeState(props.node)
  const finish = () => props.ctrl.finishOf(session())
  const hot = () => state() !== "idle" || (!active() && finish() !== undefined)
  const childrenOpen = () => props.ctrl.childrenOpen(props.node)
  let saved = false
  let input: HTMLInputElement | undefined
  let renameFromMenu = false
  const finishRename = (value: string | undefined) => {
    if (saved) return
    saved = true
    renameFromMenu = false
    setEditing(false)
    if (value !== undefined) void props.ctrl.renameThread(session(), value)
  }
  const [menuOpen, setMenuOpen] = createSignal(false)
  const run: ThreadMenuRun = {
    rename: () => {
      renameFromMenu = true
      saved = false
      setEditing(true)
    },
    pin: () => void props.ctrl.setThreadPinned(session(), !pinned()),
    fork: () => void props.ctrl.forkThread(session()),
    export: () => void props.ctrl.exportThread(session()),
    archive: () => void props.ctrl.archiveThread(session()),
    delete: () => props.ctrl.deleteThread(session()),
  }

  return (
    <div class="relative flex flex-col" data-sidebar-thread-depth={props.depth}>
      <div
        data-sidebar-thread={session().id}
        data-selected={active() ? "" : undefined}
        class={`${rowClass} grid-cols-[minmax(0,1fr)_auto] gap-1 pl-2 pr-1.5 ${props.enter ? "animate-enter" : ""}`}
        classList={{
          "!h-7 text-[12px]": isChild(),
        }}
        onContextMenu={(event) => openRowMenu(event, setMenuOpen)}
      >
        <Show
          when={editing()}
          fallback={
            <button
              type="button"
              class="flex min-w-0 items-center gap-2 text-left after:absolute after:inset-0 after:content-[''] focus-visible:outline-none"
              classList={{ "h-7": isChild(), "h-[34px]": !isChild() }}
              data-sidebar-thread-open
              aria-current={active() ? "page" : undefined}
              draggable="true"
              onDragStart={(event) => {
                event.dataTransfer?.setData("text/plain", `${THREAD_DRAG_PREFIX}${session().id}\n${title()}`)
                if (event.dataTransfer) event.dataTransfer.effectAllowed = "copy"
              }}
              onPointerEnter={approach.onPointerEnter}
              onPointerLeave={approach.onPointerLeave}
              onPointerDown={approach.onPointerDown}
              onFocus={approach.onFocus}
              onClick={() => props.ctrl.openThread(session())}
              onDblClick={() => {
                renameFromMenu = false
                saved = false
                setEditing(true)
              }}
            >
              <span class="relative z-[1] flex w-3.5 shrink-0 items-center justify-center">
                <Show
                  when={state() !== "idle"}
                  fallback={
                    <Show when={!active()}>
                      <ThreadFinishMark mark={finish()} />
                    </Show>
                  }
                >
                  <ThreadStatusMark state={state()} />
                </Show>
              </span>
              <span
                class="min-w-0 flex-1 truncate"
                classList={{
                  italic: untitled(),
                  "text-v2-text-text-base [font-weight:500]": hot() && !active(),
                  "text-v2-text-text-muted [font-weight:400] group-hover/row:text-v2-text-text-base":
                    !hot() && !active(),
                }}
              >
                {title()}
              </span>
              <Show when={sessionOrigin(session())?.commandCentre}>
                <TooltipV2 placement="right" value={language.t("secondBrain.sidebar.startedByCommandCentre")}>
                  <span
                    data-sidebar-command-centre
                    class="relative z-[1] flex shrink-0 items-center text-v2-icon-icon-muted"
                    role="img"
                    aria-label={language.t("secondBrain.sidebar.startedByCommandCentre")}
                  >
                    <Icon name="command-centre" size="small" />
                  </span>
                </TooltipV2>
              </Show>
            </button>
          }
        >
          <input
            ref={(el) => {
              input = el
              if (!renameFromMenu) queueMicrotask(() => el.select())
            }}
            class="h-7 min-w-0 rounded-full bg-v2-background-bg-base px-3 text-[13px] text-v2-text-text-base outline-none [box-shadow:inset_0_0_0_1px_var(--v2-border-border-base)] focus:[box-shadow:inset_0_0_0_2px_var(--v2-border-border-focus)]"
            value={session().title ?? ""}
            aria-label={language.t("secondBrain.sidebar.renameThread")}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === "Enter") finishRename(event.currentTarget.value)
              if (event.key === "Escape") finishRename(undefined)
            }}
            onBlur={(event) => finishRename(event.currentTarget.value)}
          />
        </Show>
        <div class="pointer-events-none relative z-[1] flex shrink-0 items-center gap-1">
          <Show when={hasChildren()}>
            <button
              type="button"
              data-sidebar-thread-children
              class="pointer-events-auto flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-v2-background-bg-layer-02 px-1.5 type-caption text-v2-text-text-muted tabular-nums transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base aria-expanded:bg-v2-overlay-simple-overlay-pressed aria-expanded:text-v2-text-text-base focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
              aria-expanded={childrenOpen()}
              aria-label={
                childTotal() > 0
                  ? language.plural(
                      childrenOpen()
                        ? "secondBrain.sidebar.hideSubthreadsCount"
                        : "secondBrain.sidebar.showSubthreadsCount",
                      childTotal(),
                      { count: childTotal() },
                    )
                  : language.t(
                      childrenOpen() ? "secondBrain.sidebar.hideSubthreads" : "secondBrain.sidebar.showSubthreads",
                    )
              }
              onClick={() => props.ctrl.toggleChildren(props.node)}
            >
              <Show when={childTotal() > 0} fallback={<Chevron open={childrenOpen()} />}>
                <span data-sidebar-subthread-count>{childTotal()}</span>
              </Show>
            </button>
          </Show>
          <Show when={pinned()}>
            <span
              data-sidebar-pinned
              class="flex shrink-0 items-center text-v2-icon-icon-muted"
              role="img"
              aria-label={language.t("secondBrain.sidebar.pinned")}
            >
              <Icon name="pin" size="small" />
            </span>
          </Show>
          <div class="relative flex min-w-6 shrink-0 items-center justify-end">
            <ThreadRowCue
              ctrl={props.ctrl}
              node={props.node}
              state={state()}
              finish={finish()}
              active={active()}
              showProject={!isChild() && props.showProject}
              now={props.now}
              hidden={menuOpen()}
            />
            <div
              class="pointer-events-none absolute right-0 flex items-center opacity-0 transition-opacity duration-exit-small ease-standard group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-has-[:focus-visible]/row:pointer-events-auto group-has-[:focus-visible]/row:opacity-100 [@media(pointer:coarse)]:group-data-[selected]/row:pointer-events-auto [@media(pointer:coarse)]:group-data-[selected]/row:opacity-100 motion-reduce:transition-none"
              classList={{ "!pointer-events-auto !opacity-100": menuOpen() }}
            >
              <MenuV2 gutter={4} modal={false} placement="bottom-start" open={menuOpen()} onOpenChange={setMenuOpen}>
                <TooltipV2 placement="right" value={language.t("secondBrain.sidebar.threadActions")}>
                  <MenuV2.Trigger
                    as={IconButtonV2}
                    variant="ghost-muted"
                    size="normal"
                    class="focus-visible:!outline-offset-[-2px]"
                    icon={<Icon name="outline-dots" size="small" />}
                    aria-label={language.t("secondBrain.sidebar.threadActions")}
                  />
                </TooltipV2>
                <MenuV2.Portal>
                  <MenuV2.Content
                    onKeyDown={(event) => onThreadMenuKey(event, run, () => setMenuOpen(false))}
                    onCloseAutoFocus={() => {
                      if (!renameFromMenu) return
                      renameFromMenu = false
                      queueMicrotask(() => {
                        input?.focus()
                        input?.select()
                      })
                    }}
                  >
                    <ThreadMenuItems run={run} pinned={pinned()} />
                  </MenuV2.Content>
                </MenuV2.Portal>
              </MenuV2>
            </div>
          </div>
        </div>
      </div>
      <Show when={props.node.children.length > 0}>
        <Reveal open={childrenOpen()} variant="even">
          <div class="flex flex-col gap-px py-0.5 pl-5">
            <For each={props.node.children}>
              {(child) => <ThreadRow ctrl={props.ctrl} node={child} depth={props.depth + 1} now={props.now} />}
            </For>
          </div>
        </Reveal>
      </Show>
    </div>
  )
}
