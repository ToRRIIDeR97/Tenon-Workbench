import { createMediaQuery } from "@solid-primitives/media"
import { useLocation, useNavigate } from "@solidjs/router"
import { KeepVisible } from "@/utils/keep-visible"
import { PHONE_QUERY } from "@/utils/phone"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { ViewSwitch } from "@tenon/ui/v2/view-switch"
import {
  createEffect,
  createMemo,
  createSignal,
  ErrorBoundary,
  on,
  onMount,
  Show,
  Suspense,
  untrack,
  type ParentProps,
} from "solid-js"
import { createStore } from "solid-js/store"
import { PageEmpty, PageFrame } from "@/components/page"
import { DebugBar } from "@/components/debug-bar"
import { Titlebar, type TitlebarUpdate } from "@/components/titlebar"
import { SecondBrainSidebar } from "@/components/second-brain-sidebar"
import { SidebarControllerProvider } from "@/components/sidebar/sidebar-controller"
import { AgentWritePill } from "@/features/agent-writes/cards"
import { AgentWritesProvider } from "@/features/agent-writes/store"
import { CommandCentreProvider } from "@/features/command-centre/command-centre"
import { WorkflowsProvider } from "@/features/command-centre/workflow-store"
import { createDomFindTarget, FindProvider, useFindTarget } from "@/features/find/find-bar"
import { CalendarReminders } from "@/features/second-brain/calendar-reminders"
import { CommandReach } from "@/features/command-centre/command-reach"
import { CommandStrip } from "@/features/command-centre/command-strip"
import { useLanguage } from "@/context/language"
import { useCommand } from "@/context/command"
import { usePlatform } from "@/context/platform"
import { setV2Toast, ToastRegion } from "@/utils/toast"
import { nextPageMotionKey, routeSection, type PageMotionKey } from "./page-motion"

function PageFindTarget(props: { root: () => HTMLElement | undefined }) {
  useFindTarget(createDomFindTarget({ id: "page", layer: 0, root: props.root }))
  return null
}

function GlobalPageCommands() {
  const command = useCommand()
  const language = useLanguage()
  const navigate = useNavigate()
  command.register("global-pages", () => [
    {
      id: "search.everywhere",
      title: language.t("secondBrain.palette.searchEverywhere"),
      category: language.t("command.category.view"),
      keybind: "mod+shift+f",
      onSelect: () => command.show(),
    },
    {
      id: "notes.daily",
      title: language.t("secondBrain.daily.command"),
      category: language.t("command.category.view"),
      onSelect: () => navigate("/projects?daily=1"),
    },
    {
      id: "notes.inbox",
      title: language.t("secondBrain.inbox.command"),
      category: language.t("command.category.view"),
      onSelect: () => navigate("/projects?inbox=1"),
    },
    {
      id: "review.open",
      title: language.t("secondBrain.review.command"),
      category: language.t("command.category.view"),
      onSelect: () => navigate("/review"),
    },
  ])
  return null
}

function FirstRouteMark() {
  const platform = usePlatform()
  onMount(() => platform.recordStartupMilestone?.("first-route"))
  return null
}

export default function NewLayout(props: ParentProps) {
  const platform = usePlatform()
  const location = useLocation()
  const phone = createMediaQuery(PHONE_QUERY)
  const [state, setState] = createStore({ debugTools: true })
  const [mainRoot, setMainRoot] = createSignal<HTMLElement>()
  const pageKey = createMemo<PageMotionKey>((previous) => nextPageMotionKey(previous, location.pathname), {
    section: routeSection(untrack(() => location.pathname)),
    count: 0,
  })

  createEffect(() => setV2Toast(true))

  const update: TitlebarUpdate = {
    version: () => {
      const state = platform.updater?.state()
      if (state?.status !== "ready") return
      return state.version
    },
    installing: () => platform.updater?.state().status === "installing",
    install: () => void platform.updater?.install(),
  }

  return (
    <AgentWritesProvider>
      <FindProvider>
        <div
          class="relative bg-v2-background-bg-deep flex-1 min-h-0 min-w-0 flex flex-col"
          style={{
            "padding-top": "env(safe-area-inset-top, 0px)",
            "padding-bottom": "env(safe-area-inset-bottom, 0px)",
          }}
        >
          <div class="select-none">
            <Titlebar
              update={update}
              debugTools={
                import.meta.env.DEV
                  ? { visible: state.debugTools, toggle: () => setState("debugTools", (value) => !value) }
                  : undefined
              }
            />
          </div>
          <CommandCentreProvider>
            <WorkflowsProvider>
              <SidebarControllerProvider>
                <div class="relative flex flex-1 min-h-0 min-w-0" classList={{ "pb-14": phone() }}>
                  <SecondBrainSidebar />
                  <main
                    ref={setMainRoot}
                    class="relative flex-1 min-h-0 min-w-0 overflow-x-hidden flex flex-col items-start contain-strict select-text"
                  >
                    <PageFindTarget root={mainRoot} />
                    <CalendarReminders />
                    <GlobalPageCommands />
                    <ErrorBoundary fallback={(error, reset) => <PageError error={error} reset={reset} />}>
                      <Suspense>
                        <KeepVisible>
                          <ViewSwitch
                            key={pageKey().count}
                            exit={false}
                            class="page-switch flex min-h-0 min-w-0 w-full flex-1 flex-col items-start"
                          >
                            {props.children}
                          </ViewSwitch>
                          <FirstRouteMark />
                        </KeepVisible>
                      </Suspense>
                    </ErrorBoundary>
                    <Show when={location.pathname !== "/command"}>
                      <CommandStrip />
                    </Show>
                    <CommandReach />
                    <AgentWritePill />
                  </main>
                </div>
              </SidebarControllerProvider>
            </WorkflowsProvider>
          </CommandCentreProvider>
          {import.meta.env.DEV && state.debugTools && <DebugBar inline />}
          <ToastRegion v2 />
        </div>
      </FindProvider>
    </AgentWritesProvider>
  )
}

function PageError(props: { error: unknown; reset: () => void }) {
  const language = useLanguage()
  const location = useLocation()
  createEffect(on(() => location.pathname, props.reset, { defer: true }))
  console.error("[page] render failed", props.error instanceof Error ? props.error.message : props.error)
  return (
    <PageFrame>
      <PageEmpty
        error
        title={language.t("secondBrain.state.error.title")}
        action={
          <ButtonV2 variant="outline" onClick={props.reset}>
            {language.t("secondBrain.state.retry")}
          </ButtonV2>
        }
      >
        {language.t("secondBrain.state.error.body")}
      </PageEmpty>
    </PageFrame>
  )
}
