export const loadFile = () => import("@tenon/session-ui/file")
export const loadSessionPage = () => import("@/pages/session")

export const pageLoaders = {
  newSession: () => import("@/pages/new-session"),
  calendar: () => import("@/pages/calendar"),
  projects: () => import("@/pages/projects"),
  projectOverview: () => import("@/pages/project-overview"),
  brainHome: () => import("@/pages/brain-home"),
  commandCentre: () => import("@/pages/command-centre"),
  routines: () => import("@/pages/routines"),
  usage: () => import("@/pages/usage"),
  review: () => import("@/pages/review"),
}

const routes: Record<string, () => Promise<unknown>> = {
  "/": pageLoaders.brainHome,
  "/calendar": pageLoaders.calendar,
  "/projects": pageLoaders.projects,
  "/command": pageLoaders.commandCentre,
  "/review": pageLoaders.review,
  "/usage": pageLoaders.usage,
}

export function prefetchPage(href: string) {
  void routes[href]?.().catch(() => {})
}

export function prefetchThreads() {
  const run = () => void Promise.all([loadSessionPage(), loadFile()]).catch(() => {})
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 3000 })
  else setTimeout(run, 1500)
}
