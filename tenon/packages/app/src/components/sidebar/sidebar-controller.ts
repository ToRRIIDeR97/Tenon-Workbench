import { needsYou } from "@/pages/activity-runs"
import type { Session } from "@opencode-ai/sdk/v2/client"
import { useLocation, useNavigate } from "@solidjs/router"
import { type QueryClient, useQueries, useQuery, useQueryClient } from "@tanstack/solid-query"
import { createComputed, createEffect, createMemo, createResource, on, onCleanup, onMount } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createSimpleContext } from "@tenon/ui/context"
import { useDirectoryPicker } from "@/components/directory-picker"
import { outsideEditable, useCommand } from "@/context/command"
import { useDrafts } from "@/context/drafts"
import {
  homeSessionIndexQueryOptions,
  retainHomeSessions,
  type HomeSessionEvents,
} from "@/context/global-sync/home-session-index"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useNotification } from "@/context/notification"
import { finishMark } from "@/features/second-brain/thread-finish"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { createCommitted } from "@/utils/committed"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import {
  adoptProjectFolders,
  ignoreProjectFolders,
  deleteProject,
  linkProjectFolder,
  listProjectThreads,
  scanProjects,
  unlinkProjectFolder,
  updateProject,
  type ProjectThreads,
} from "@/features/second-brain/client"
import { invalidateVaultPages } from "@/features/second-brain/vault-pages"
import {
  attentionCards,
  cardSummary,
  isGroupingCard,
  lastUpdate,
  linkedStates,
  nodeState,
  parseGrouping,
  recentCards,
  threadState,
  type ThreadCard,
  type ThreadGrouping,
} from "@/features/second-brain/sidebar-grouping"
import {
  childThreadsOpen,
  createThreadNodeCache,
  flattenThreads,
  groupSidebarThreads,
  hasChildThreads,
  isWithinDirectory,
  mergeSidebarSessions,
  projectForDirectory,
  type ThreadNode,
} from "@/features/second-brain/sidebar-threads"
import {
  collectNewSessionDeepLinks,
  collectOpenProjectDeepLinks,
  deepLinkEvent,
  drainPendingDeepLinks,
} from "@/pages/layout/deep-links"
import { errorMessage, homeProjectDirectories } from "@/pages/layout/helpers"
import { isServerNotFoundError, isWorkspaceFolderMissing } from "@/utils/server-errors"
import { pathKey } from "@/utils/path-key"
import { Persist, persisted } from "@/utils/persist"
import { sessionHref } from "@/utils/session-route"
import { normalizeSessionInfo } from "@/utils/session"
import { sessionTitle } from "@/utils/session-title"
import { dismissToast, showToast } from "@/utils/toast"
import { createUndoQueue } from "@/utils/undo-action"
import { createVisibleInterval } from "@/utils/visible-interval"
import { useQueryValue } from "@/utils/query-value"
import { createThreadWarmer, warmThread } from "@/utils/warm-thread"
import { isCommandThread } from "@/features/command-centre/command-centre"
import { sessionOrigin } from "@/features/command-centre/hub-model"
import { folderName, NEW_FOLDER_CHECK_MS, newFolderPrompts } from "@/components/sidebar/new-folders"
import { isAbsoluteFolder, relocatedLocation } from "@/components/sidebar/missing-project"
import { downloadSessionExport, fetchSessionExport, sessionExportFilename } from "@/utils/session-export"

export type SidebarProjectItem = {
  id: string
  name: string
  threadDirectory: string
  folderMissing: boolean
  entry: ProjectThreads
}

export const BRAIN_GROUP = "__brain__"
export const COMMAND_GROUP = "__command__"
const HOME_SESSION_LIMIT = 64
const ARCHIVED_THREAD_LIMIT = 500

export const projectThreadsQueryKey = (server: string, brain: string | undefined) =>
  ["second-brain", "project-threads", server, brain ?? ""] as const

export const invalidateProjectThreads = (queryClient: QueryClient, server: string) =>
  queryClient.invalidateQueries({ queryKey: ["second-brain", "project-threads", server] })

export function useProjectThreads() {
  const layout = useLayout()
  const server = useServer()
  const serverSDK = useServerSDK()
  const platform = usePlatform()
  return useQuery(() => {
    const directory = layout.home.workspace()
    return {
      queryKey: projectThreadsQueryKey(server.key, directory),
      enabled: !!directory,
      queryFn: () =>
        listProjectThreads({
          server: serverSDK().server,
          fetch: platform.fetch,
          target: { directory: directory ?? "" },
        }),
      staleTime: 30_000,
      refetchOnMount: true,
      retry: false,
      networkMode: "always" as const,
    }
  })
}

export function useBrainProjects() {
  const query = useProjectThreads()
  const entries = () => (query.isPending || query.isError ? undefined : query.data)
  return {
    entries,
    list: () => entries()?.map((entry) => entry.project),
    loading: () => query.isLoading,
    failed: () => query.isError,
    retry: () => void query.refetch(),
  }
}

export function createSidebarController() {
  const layout = useLayout()
  const server = useServer()
  const serverSDK = useServerSDK()
  const serverSync = useServerSync()
  const platform = usePlatform()
  const drafts = useDrafts()
  const command = useCommand()
  const language = useLanguage()
  const navigate = useNavigate()
  const location = useLocation()
  const queryClient = useQueryClient()
  const pickDirectory = useDirectoryPicker()

  const [state, setState] = persisted(
    Persist.window("sidebar"),
    createStore({
      current: undefined as string | undefined,
      expanded: {} as Record<string, boolean>,
      grouping: "project" as ThreadGrouping,
    }),
  )

  const brainDirectory = layout.home.workspace
  const client = (directory: string) => ({ server: serverSDK().server, fetch: platform.fetch, target: { directory } })

  const projectsQuery = useProjectThreads()
  const projects = createMemo<SidebarProjectItem[]>(() =>
    (Array.isArray(projectsQuery.data) ? projectsQuery.data : [])
      .filter((entry) => entry.project.status === "active")
      .map((entry) => ({
        id: entry.project.id,
        name: entry.project.name,
        threadDirectory: entry.threadDirectory,
        folderMissing: entry.folderMissing === true,
        entry,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  )
  const refreshProjects = () => invalidateProjectThreads(queryClient, server.key)

  createEffect(() => {
    const unsubscribe = serverSDK().event.listen((e) => {
      const event = e.details as { type: string; properties?: { phase?: string; kind?: string } }
      if (event.type === "agent.write" && event.properties?.phase === "done") {
        void invalidateVaultPages(queryClient, server.key)
        if (event.properties.kind === "project") void refreshProjects()
      }
    })
    onCleanup(unsubscribe)
  })

  const workspaces = () => layout.projects.list()
  const workspaceName = (directory: string) =>
    workspaces().find((workspace) => pathKey(workspace.worktree) === pathKey(directory))?.name
  const selectWorkspace = (directory: string) => layout.home.setSelection({ server: server.key, directory })

  const [switcher, setSwitcher] = createStore({ open: false })
  const folderQueries = useQueries(() => ({
    queries: workspaces().map((workspace) => ({
      queryKey: ["workspace-folder", server.key, workspace.worktree] as const,
      enabled: switcher.open || workspace.worktree === brainDirectory(),
      queryFn: () =>
        serverSDK()
          .client.file.list({ directory: workspace.worktree, path: "." })
          .then(
            () => false,
            (cause: unknown) => {
              if (isWorkspaceFolderMissing(cause)) return true
              throw cause
            },
          ),
      staleTime: 30_000,
      retry: false,
    })),
  }))
  const folderMissing = (directory: string) =>
    folderQueries[workspaces().findIndex((workspace) => workspace.worktree === directory)]?.data

  const scanned = new Set<string>()
  const offered = new Set<string>()
  const offerNewFolders = (directory: string, pending: ReadonlyArray<string>) => {
    const fresh = newFolderPrompts(`${server.key}:${directory}`, pending, offered)
    if (fresh.length === 0) return
    const answer = (send: typeof adoptProjectFolders) => () =>
      void send(client(directory), fresh)
        .then(() => refreshProjects())
        .catch(requestFailed)
    showToast({
      title: language.plural("secondBrain.sidebar.newFolder.title", fresh.length, { count: fresh.length }),
      description: language.plural("secondBrain.sidebar.newFolder.description", fresh.length, {
        names: fresh.map(folderName).join(", "),
      }),
      persistent: true,
      actions: [
        { label: language.t("secondBrain.sidebar.newFolder.add"), onClick: answer(adoptProjectFolders) },
        { label: language.t("secondBrain.sidebar.newFolder.ignore"), onClick: answer(ignoreProjectFolders) },
      ],
    })
  }
  const checkFolders = (directory: string) =>
    scanProjects(client(directory)).then(async (result) => {
      const pending = result.pending ?? []
      setLocal("pendingFolders", pending)
      if (result.created > 0 || (result.missing?.length ?? 0) > 0 || projects().length > 0) await refreshProjects()
      offerNewFolders(directory, pending)
    })
  createEffect(() => {
    const directory = brainDirectory()
    const key = `${server.key}:${directory}`
    if (!directory || scanned.has(key) || folderMissing(directory) !== false) return
    scanned.add(key)
    void checkFolders(directory).catch((cause: unknown) => {
      scanned.delete(key)
      requestFailed(cause)
    })
  })
  createVisibleInterval(() => {
    const directory = brainDirectory()
    if (!directory || !scanned.has(`${server.key}:${directory}`) || folderMissing(directory) !== false) return
    void checkFolders(directory).catch(() => undefined)
  }, NEW_FOLDER_CHECK_MS)

  const addProject = async (folder: string) => {
    const directory = brainDirectory()
    if (!directory) return
    await linkProjectFolder(client(directory), folder)
    await refreshProjects()
  }

  const isLinked = (project: SidebarProjectItem) =>
    /^([a-zA-Z]:)?[\\/]/.test(project.entry.project.location?.path ?? "")

  const unlinkProject = (project: SidebarProjectItem) => {
    const directory = brainDirectory()
    const folder = project.entry.project.location?.path
    if (!directory || !folder) return Promise.resolve()
    const previous = project.entry.project.status
    return unlinkProjectFolder(client(directory), folder)
      .then(async () => {
        await refreshProjects()
        undo.push({
          title: language.t("secondBrain.sidebar.projectUnlinked"),
          description: project.name,
          undo: () =>
            linkProjectFolder(client(directory), folder)
              .then(() => updateProject(client(directory), project.id, { status: previous }))
              .then(refreshProjects),
        })
      })
      .catch(requestFailed)
  }

  const removeProject = (project: SidebarProjectItem) =>
    isLinked(project) ? unlinkProject(project) : archiveProject(project)

  const deleteProjectCard = async (project: SidebarProjectItem, files: boolean) => {
    const directory = brainDirectory()
    if (!directory) return
    const wasOpen = activeProjectID() === project.id
    await deleteProject(client(directory), project.id, files)
    if (wasOpen && files) navigate("/")
    await refreshProjects()
    showToast({
      title: language.t(
        files ? "secondBrain.sidebar.projectDeleted.withFiles" : "secondBrain.sidebar.projectDeleted.keepFiles",
      ),
      description: project.name,
    })
  }

  const relocateProject = async (project: SidebarProjectItem, folder: string) => {
    const directory = brainDirectory()
    if (!directory) return
    const next = relocatedLocation(directory, folder)
    if (!next) return
    const previous = project.entry.project.location?.path
    await updateProject(client(directory), project.id, {
      location: { displayPath: next.displayPath, path: next.path },
      expectedUpdatedAt: project.entry.project.updatedAt,
    })
    if (next.external) await linkProjectFolder(client(directory), next.path)
    if (previous && isAbsoluteFolder(previous) && pathKey(previous) !== pathKey(next.path)) {
      await unlinkProjectFolder(client(directory), previous).catch(() => undefined)
    }
    await checkFolders(directory)
    await refreshProjects()
  }

  const refreshFolders = () => {
    const directory = brainDirectory()
    return directory ? checkFolders(directory) : Promise.resolve()
  }

  const directories = createMemo(() => {
    const brain = brainDirectory()
    const all = [
      ...projects()
        .filter((project) => state.expanded[project.id] && !project.folderMissing)
        .map((project) => project.threadDirectory),
      ...(brain && state.expanded[BRAIN_GROUP] ? [brain] : []),
    ]
    return [...new Map(all.map((directory) => [pathKey(directory), directory] as const)).values()]
  })
  createEffect(() => {
    for (const directory of directories()) void serverSync().project.loadSessions(directory)
  })
  const directoryLists = createMemo(() =>
    directories().map((directory) => ({
      directory,
      sessions: serverSync().child(directory, { bootstrap: false })[0].session,
    })),
  )

  const homeSessions = () => serverSync().homeSessions
  const sessionEvents = useQueryValue(() => ({
    queryKey: homeSessions().eventsKey,
    queryFn: async (): Promise<HomeSessionEvents> => ({ sequence: 0, entries: [] }),
    initialData: { sequence: 0, entries: [] } satisfies HomeSessionEvents,
    enabled: false,
  }))
  const sessionIndex = useQueryValue(() =>
    homeSessionIndexQueryOptions(homeSessions(), (input, options) =>
      serverSDK().client.v2.session.list(input, options),
    ),
  )
  const indexSessions = createMemo(() => homeSessions().sessions(sessionIndex().data, sessionEvents().data))
  const [indexStore, setIndexStore] = createStore({ sessions: [] as Session[] })
  createComputed(() =>
    setIndexStore(
      "sessions",
      reconcile(retainHomeSessions(indexSessions(), HOME_SESSION_LIMIT, Date.now()), { key: "id" }),
    ),
  )

  const [local, setLocal] = createStore({
    hidden: {} as Record<string, boolean>,
    undoPending: 0,
    childrenOpen: {} as Record<string, boolean>,
    fetched: {} as Record<string, string[]>,
    pendingFolders: [] as string[],
  })
  const sessions = createMemo<Session[]>(() => {
    const fetched = Object.values(local.fetched)
      .flat()
      .flatMap((id) => serverSync().session.get(id) ?? [])
    const all = mergeSidebarSessions(directoryLists(), [...indexStore.sessions, ...fetched])
    const parents = new Map(all.map((session) => [session.id, session.parentID] as const))
    const hidden = (id: string | undefined, depth = 0): boolean =>
      !!id && depth < 64 && (local.hidden[id] || hidden(parents.get(id), depth + 1))
    return all.filter((session) => !hidden(session.id))
  })
  const stableNodes = createThreadNodeCache<Session>()
  const groups = createMemo(() => {
    return stableNodes(
      groupSidebarThreads({
        projects: projects(),
        workspaceDirectory: brainDirectory(),
        sessions: sessions(),
        command: {
          owns: (session) => isCommandThread(session.directory) || sessionOrigin(session)?.commandCentre === true,
          startedBy: (session) => {
            const origin = sessionOrigin(session)
            return origin?.commandCentre ? origin.sessionID : undefined
          },
        },
      }),
    )
  })
  const grouping = () => parseGrouping(state.grouping)
  const notification = useNotification()
  const finishOf = (session: Pick<Session, "id">) => {
    const unseen = notification.session.unseen(session.id)
    const last = unseen.at(-1)
    return finishMark({
      unseen: unseen.length,
      error: last?.type === "error",
      asks: last?.type === "turn-complete" && (last.metadata as { asks?: boolean } | undefined)?.asks === true,
    })
  }
  const stateOf = (session: Pick<Session, "id">) => {
    const data = serverSync().session.data
    return threadState(data.session_status[session.id], needsYou(data, session.id))
  }
  const childLinks = createMemo(() => homeSessions().parents(sessionIndex().data, sessionEvents().data))
  const linkedThreads = createMemo(() => {
    const data = serverSync().session.data
    return linkedStates([...Object.keys(data.session_status), ...Object.keys(data.permission)], childLinks(), (id) =>
      stateOf({ id }),
    )
  })
  const linked = (session: Pick<Session, "id">) => linkedThreads().get(session.id) ?? []
  const cards = createMemo<ThreadCard<Session>[]>(() => {
    const value = groups()
    const mode = grouping()
    if (mode === "project") {
      return [
        ...value.projects.map((group) => ({ id: group.project.id, threads: group.threads })),
        { id: BRAIN_GROUP, threads: value.workspace },
        { id: COMMAND_GROUP, threads: value.command },
      ].map((card) => ({ ...card, summary: cardSummary(card.threads, stateOf, linked) }))
    }
    const roots = [...value.projects.flatMap((group) => group.threads), ...value.workspace, ...value.command].sort(
      (a, b) => lastUpdate(b.session) - lastUpdate(a.session),
    )
    return mode === "attention"
      ? attentionCards(roots, stateOf, linked)
      : recentCards(roots, stateOf, Date.now(), linked)
  })
  const waitingCount = createMemo(() => {
    const value = groups()
    return [...value.projects.flatMap((group) => group.threads), ...value.workspace, ...value.command].filter(
      (node) => nodeState(node, stateOf, linked) === "approval",
    ).length
  })
  const projectThreads = createMemo(
    () => new Map(groups().projects.map((group) => [group.project.id, group.threads] as const)),
  )

  const route = layout.route
  const activeSessionID = createCommitted(
    createMemo(() => {
      const value = route()
      if (value.type !== "session" || value.server !== server.key) return
      return value.sessionId
    }),
  )
  const activeDraft = createMemo(() => {
    const value = route()
    if (value.type !== "draft") return
    return drafts.get(value.draftID)
  })
  const knownSession = (sessionID: string) =>
    sessions().find((session) => session.id === sessionID) ?? serverSync().session.get(sessionID)
  const [fetchedSession] = createResource(
    () => {
      const sessionID = activeSessionID()
      if (!sessionID || knownSession(sessionID)) return
      return sessionID
    },
    (sessionID) =>
      serverSDK()
        .api.session.get({ sessionID })
        .then(normalizeSessionInfo)
        .catch(() => undefined),
  )
  const activeDirectory = createMemo(() => {
    const draft = activeDraft()
    if (draft) return draft.directory
    const sessionID = activeSessionID()
    if (!sessionID) return
    return knownSession(sessionID)?.directory ?? fetchedSession()?.directory
  })
  const commandThreadIDs = createMemo(() => new Set(flattenThreads(groups().command).map((session) => session.id)))
  const activeProjectID = createMemo(() => {
    const draft = activeDraft()
    if (draft?.projectID) return draft.projectID
    const sessionID = activeSessionID()
    if (sessionID && commandThreadIDs().has(sessionID)) return COMMAND_GROUP
    const directory = activeDirectory()
    if (!directory) return
    const project = projectForDirectory(projects(), directory)
    if (project) return project.id
    const brain = brainDirectory()
    if (brain && isWithinDirectory(brain, directory)) return BRAIN_GROUP
  })
  createEffect(
    on(activeProjectID, (id) => {
      if (!id) return
      if (state.current !== id) setState("current", id)
      if (!state.expanded[id]) setState("expanded", id, true)
    }),
  )
  const currentProject = createMemo(() => {
    const id = activeProjectID() ?? state.current
    return projects().find((project) => project.id === id)
  })

  const cardByID = createMemo(() => new Map(cards().map((card) => [card.id, card] as const)))

  const expanded = (id: string) => state.expanded[id] ?? isGroupingCard(id)
  const toggleExpanded = (id: string) => setState("expanded", id, !expanded(id))

  const visibleThreads = createMemo(() =>
    flattenThreads(cards().flatMap((card) => (expanded(card.id) ? card.threads : []))),
  )

  const openThread = (session: Pick<Session, "id">) => navigate(sessionHref(server.key, session.id))
  const threadWarmer = createThreadWarmer((sessionID) => warmThread(serverSync().session, sessionID))
  onCleanup(threadWarmer.cancel)

  const childLoads = new Set<string>()
  const loadChildren = (session: Pick<Session, "id" | "directory">) => {
    if (childLoads.has(session.id)) return
    childLoads.add(session.id)
    void serverSDK()
      .client.session.children({ sessionID: session.id, directory: session.directory }, { throwOnError: true })
      .then((result) => {
        const children = result.data.map((child) => serverSync().session.remember(normalizeSessionInfo(child)))
        setLocal(
          "fetched",
          session.id,
          children.map((child) => child.id),
        )
      })
      .catch(requestFailed)
      .finally(() => childLoads.delete(session.id))
  }
  const hasChildren = (node: ThreadNode<Session>) => hasChildThreads(node, childLinks())
  const childrenOpen = (node: ThreadNode<Session>) =>
    childThreadsOpen(node, activeSessionID(), local.childrenOpen[node.session.id])
  const toggleChildren = (node: ThreadNode<Session>) => {
    const open = !childrenOpen(node)
    setLocal("childrenOpen", node.session.id, open)
    if (open) loadChildren(node.session)
  }
  createEffect(
    on(activeSessionID, (sessionID) => {
      const links = childLinks()
      const seen = new Set<string>()
      for (let id = sessionID; id && !seen.has(id); id = links[id]) {
        seen.add(id)
        const session = knownSession(id)
        if (session && !local.fetched[id] && Object.values(links).includes(id)) loadChildren(session)
      }
    }),
  )

  const newThread = (project?: SidebarProjectItem) => {
    const target = project ?? currentProject()
    if (target) {
      void drafts.create({ server: server.key, directory: target.threadDirectory, projectID: target.id })
      return
    }
    const brain = brainDirectory()
    if (brain) return void drafts.create({ server: server.key, directory: brain })
    if (server.current) chooseFolder()
  }

  const newBrainThread = () => {
    const brain = brainDirectory()
    if (brain) void drafts.create({ server: server.key, directory: brain })
  }

  const requestFailed = (cause: unknown) =>
    showToast({
      title: language.t("common.requestFailed"),
      description: errorMessage(cause, language.t("common.requestFailed")),
    })

  const undo = createUndoQueue({
    show: (action, run) =>
      showToast({
        title: action.title,
        description: action.description,
        persistent: true,
        actions: [{ label: language.t("secondBrain.sidebar.undo"), onClick: run }],
      }),
    dismiss: dismissToast,
    onChange: (pending) => setLocal("undoPending", pending),
    onError: requestFailed,
  })
  onCleanup(() => undo.flush())

  const threadLabel = (session: Session) => sessionTitle(session.title) || session.id

  const loadedStores = () => directories().map((directory) => serverSync().child(directory, { bootstrap: false }))
  const dropSession = (sessionID: string) => {
    for (const [, setStore] of loadedStores())
      setStore("session", (items) => items.filter((item) => item.id !== sessionID))
  }

  const applySession = (info: Session) => {
    homeSessions().apply({ type: "session.updated", properties: { sessionID: info.id, info } })
    if (info.time.archived) return dropSession(info.id)
    for (const [store, setStore] of loadedStores()) {
      const index = store.session.findIndex((item) => item.id === info.id)
      if (index !== -1) setStore("session", index, info)
    }
    if (!directories().some((directory) => pathKey(directory) === pathKey(info.directory))) return
    const [own, setOwn] = serverSync().child(info.directory, { bootstrap: false })
    if (own.session.some((item) => item.id === info.id)) return
    setOwn("session", (items) => [...items, info].sort((a, b) => a.id.localeCompare(b.id)))
  }

  const leaveThread = (session: Session) => {
    if (activeSessionID() !== session.id) return
    const order = visibleThreads()
    const index = order.findIndex((item) => item.id === session.id)
    const next = order[index + 1] ?? order[index - 1]
    if (session.parentID) openThread({ id: session.parentID })
    else if (next && next.id !== session.id) openThread(next)
    else navigate("/")
  }

  const rename = async (session: Session, title: string, previous: string) => {
    const update = (value: string) => {
      for (const [, setStore] of loadedStores())
        setStore(
          "session",
          (item) => item.id === session.id,
          produce((item) => {
            item.title = value
          }),
        )
      homeSessions().apply({
        type: "session.updated",
        properties: { sessionID: session.id, info: { ...session, title: value } },
      })
    }
    update(title)
    await serverSDK()
      .api.session.rename({ sessionID: session.id, title, directory: session.directory })
      .catch((cause: unknown) => {
        update(previous)
        throw cause
      })
  }

  const renameThread = async (session: Session, title: string) => {
    const next = title.trim()
    const previous = session.title
    if (!next || next === previous) return
    await rename(session, next, previous)
      .then(() =>
        undo.push({
          title: language.t("secondBrain.sidebar.threadRenamed"),
          description: next,
          undo: () => rename(session, previous, next),
        }),
      )
      .catch(requestFailed)
  }

  const archiveThread = async (session: Session) => {
    await serverSDK()
      .client.session.update(
        { sessionID: session.id, directory: session.directory, time: { archived: Date.now() } },
        { throwOnError: true },
      )
      .then((result) => {
        const wasOpen = activeSessionID() === session.id
        leaveThread(session)
        applySession(result.data)
        undo.push({
          title: language.t("secondBrain.sidebar.threadArchived"),
          description: threadLabel(session),
          undo: () => unarchiveThread(session).then(() => wasOpen && openThread(session)),
        })
      })
      .catch(requestFailed)
  }

  const unarchiveThread = (session: Pick<Session, "id" | "directory">) =>
    serverSDK()
      .client.session.update(
        { sessionID: session.id, directory: session.directory, time: { archived: null } },
        { throwOnError: true },
      )
      .then((result) => applySession(result.data))

  const deleteThread = (session: Session) => {
    const wasOpen = activeSessionID() === session.id
    leaveThread(session)
    setLocal("hidden", session.id, true)
    const restore = () => setLocal("hidden", session.id, false)
    undo.push({
      title: language.t("secondBrain.sidebar.threadDeleted"),
      description: threadLabel(session),
      undo: () => {
        restore()
        if (wasOpen) openThread(session)
      },
      commit: () => {
        const removed = () => {
          const all = mergeSidebarSessions(directoryLists(), indexStore.sessions)
          const gone = new Set([session.id])
          for (let size = 0; size !== gone.size; ) {
            size = gone.size
            all.forEach((item) => item.parentID && gone.has(item.parentID) && gone.add(item.id))
          }
          all
            .filter((item) => gone.has(item.id))
            .concat(session)
            .forEach((item) => {
              dropSession(item.id)
              homeSessions().apply({ type: "session.deleted", properties: { sessionID: item.id, info: item } })
            })
        }
        return serverSDK()
          .api.session.remove({ sessionID: session.id, directory: session.directory })
          .then(removed)
          .catch((cause: unknown) => {
            if (isServerNotFoundError(cause)) return removed()
            restore()
            throw cause
          })
      },
    })
  }

  const setThreadPinned = (session: Session, pinned: boolean) =>
    serverSDK()
      .client.session.update({ sessionID: session.id, directory: session.directory, pinned }, { throwOnError: true })
      .then((result) => applySession(result.data))
      .catch(requestFailed)

  const forkThread = async (session: Session) => {
    await serverSDK()
      .api.session.fork({ sessionID: session.id })
      .then((forked) => openThread(forked))
      .catch(requestFailed)
  }

  const exportThread = async (session: Pick<Session, "id" | "directory">) => {
    try {
      const data = await fetchSessionExport({
        sessionID: session.id,
        client: serverSDK().createClient({ directory: session.directory }),
      })
      const filename = sessionExportFilename(data.info)
      downloadSessionExport(filename, data)
      showToast({
        variant: "success",
        icon: "circle-check",
        title: language.t("toast.session.export.success.title"),
        description: language.t("toast.session.export.success.description", { filename }),
      })
    } catch (err) {
      showToast({
        variant: "error",
        title: language.t("toast.session.export.failed.title"),
        description: err instanceof Error ? err.message : language.t("toast.session.export.failed.description"),
      })
    }
  }

  const openProjectCard = (project: SidebarProjectItem) =>
    navigate(`/projects?project=${encodeURIComponent(project.id)}`)

  const archiveProject = async (project: SidebarProjectItem) => {
    const brain = brainDirectory()
    if (!brain) return
    const previous = project.entry.project.status
    await updateProject(client(brain), project.id, {
      status: "archived",
      expectedUpdatedAt: project.entry.project.updatedAt,
    })
      .then(async (archived) => {
        await refreshProjects()
        undo.push({
          title: language.t("secondBrain.sidebar.projectArchived"),
          description: project.name,
          undo: () =>
            updateProject(client(brain), project.id, { status: previous, expectedUpdatedAt: archived.updatedAt }).then(
              refreshProjects,
            ),
        })
      })
      .catch(requestFailed)
  }

  const listArchivedThreads = (directory: string) =>
    serverSDK()
      .client.experimental.session.list(
        { directory, archived: true, limit: ARCHIVED_THREAD_LIMIT },
        { throwOnError: true },
      )
      .then((result) => result.data.filter((session) => !!session.time.archived) as Session[])

  const openFolder = async (directory: string, options: { initEmpty?: boolean } = {}) => {
    layout.projects.open(directory)
    server.projects.touch(directory)
    const sdk = serverSDK()
    const location = { directory }
    const current = () => sdk.api.project.current({ location })
    const project = await (
      options.initEmpty
        ? sdk.api.file.list({ path: ".", location }).then(async (files) => {
            if (files.data.length > 0) return current()
            const result = await sdk.client.project.initGit({ directory })
            return result.data ?? current()
          })
        : current()
    ).catch(() => undefined)
    if (!project) return
    serverSync().child(directory, { bootstrap: false })[1]("project", project.id)
    selectWorkspace(directory)
  }

  const locateWorkspace = (directory: string) =>
    pickDirectory({
      server: server.current!,
      title: language.t("secondBrain.sidebar.locateFolder"),
      onSelect: (result) => {
        const [folder] = homeProjectDirectories(result)
        if (!folder) return
        layout.projects.close(directory)
        void openFolder(folder)
      },
    })

  const removeWorkspace = (directory: string) => layout.projects.close(directory)

  const chooseFolder = () =>
    pickDirectory({
      server: server.current!,
      title: language.t("command.project.open"),
      multiple: true,
      onSelect: (result) => {
        for (const directory of homeProjectDirectories(result)) void openFolder(directory, { initEmpty: true })
      },
    })

  const stepThread = (offset: 1 | -1) => {
    const list = visibleThreads()
    if (list.length === 0) return
    const index = list.findIndex((item) => item.id === activeSessionID())
    const next = index === -1 ? (offset === 1 ? list[0] : list.at(-1)) : list[index + offset]
    if (next) openThread(next)
  }

  const stepProject = (offset: 1 | -1) => {
    const list = projects()
    if (list.length === 0) return
    const index = list.findIndex((project) => project.id === currentProject()?.id)
    const next = index === -1 ? list[0] : list[(index + offset + list.length) % list.length]
    if (!next) return
    setState("current", next.id)
    setState("expanded", next.id, true)
    const latest = groups().projects.find((group) => group.project.id === next.id)?.threads[0]
    if (latest) openThread(latest.session)
    else newThread(next)
  }

  command.register("sidebar", () => [
    ...(
      [
        ["home", "/", "secondBrain.sidebar.goHome"],
        ["projects", "/projects", "secondBrain.sidebar.goProjects"],
        ["calendar", "/calendar", "secondBrain.sidebar.goCalendar"],
        ["command", "/command", "secondBrain.sidebar.goCommand"],
      ] as const
    ).map(([id, href, title]) => ({
      id: `navigate.${id}`,
      title: language.t(title),
      category: language.t("command.category.view"),
      onSelect: () => navigate(href),
    })),
    {
      id: "sidebar.undo",
      title: language.t("secondBrain.command.undo"),
      category: language.t("command.category.view"),
      keybind: "mod+z",
      disabled: local.undoPending === 0,
      when: outsideEditable,
      onSelect: () => undo.undoLatest(),
    },
    {
      id: "session.new",
      title: language.t("command.session.new"),
      category: language.t("command.category.session"),
      keybind: "mod+n,mod+t",
      slash: "new",
      onSelect: () => newThread(),
    },
    {
      id: "project.open",
      title: language.t("secondBrain.command.openFolder"),
      category: language.t("command.category.project"),
      keybind: "mod+shift+n",
      disabled: !server.current,
      onSelect: chooseFolder,
    },
    {
      id: "sidebar.toggle",
      title: language.t("command.sidebar.toggle"),
      category: language.t("command.category.view"),
      keybind: "mod+b",
      onSelect: () => layout.sidebar.toggle(),
    },
    {
      id: "session.previous",
      title: language.t("command.session.previous"),
      category: language.t("command.category.session"),
      keybind: "alt+arrowup",
      onSelect: () => stepThread(-1),
    },
    {
      id: "session.next",
      title: language.t("command.session.next"),
      category: language.t("command.category.session"),
      keybind: "alt+arrowdown",
      onSelect: () => stepThread(1),
    },
    {
      id: "project.previous",
      title: language.t("command.project.previous"),
      category: language.t("command.category.project"),
      keybind: "mod+shift+[,mod+shift+{",
      onSelect: () => stepProject(-1),
    },
    {
      id: "project.next",
      title: language.t("command.project.next"),
      category: language.t("command.category.project"),
      keybind: "mod+shift+],mod+shift+}",
      onSelect: () => stepProject(1),
    },
  ])

  const handleDeepLinks = (urls: string[]) => {
    if (!server.isLocal()) return
    for (const directory of collectOpenProjectDeepLinks(urls)) void openFolder(directory)
    for (const link of collectNewSessionDeepLinks(urls)) {
      layout.projects.open(link.directory)
      const project = projectForDirectory(projects(), link.directory)
      void drafts.create(
        { server: server.key, directory: project?.threadDirectory ?? link.directory, projectID: project?.id },
        link.prompt,
      )
    }
  }
  onMount(() => {
    handleDeepLinks(drainPendingDeepLinks(window))
    makeEventListener(window, deepLinkEvent, ((event: CustomEvent<{ urls?: string[] }>) => {
      const urls = event.detail?.urls ?? []
      if (urls.length > 0) handleDeepLinks(urls)
    }) as EventListener)
  })

  return {
    location,
    brainDirectory,
    workspaces,
    workspaceName,
    selectWorkspace,
    setSwitcherOpen: (open: boolean) => setSwitcher("open", open),
    folderMissing,
    locateWorkspace,
    removeWorkspace,
    addProject,
    isLinked,
    removeProject,
    deleteProject: deleteProjectCard,
    relocateProject,
    refreshFolders,
    pendingFolders: () => local.pendingFolders,
    projects,
    groups,
    cards,
    card: (id: string) => cardByID().get(id),
    grouping,
    setGrouping: (value: ThreadGrouping) => setState("grouping", value),
    needsYou: waitingCount,
    stateOf,
    finishOf,
    subtreeState: (node: ThreadNode<Session>) => nodeState(node, stateOf, linked),
    projectThreads,
    parentLinks: childLinks,
    loading: () => projectsQuery.isLoading,
    failed: () => projectsQuery.isError,
    retryProjects: () => void projectsQuery.refetch(),
    activeSessionID,
    activeDraftID: () => activeDraft()?.draftID,
    activeProjectID,
    expanded,
    toggleExpanded,
    openThread,
    threadWarmer,
    hasChildren,
    childrenOpen,
    toggleChildren,
    newThread,
    newBrainThread,
    renameThread,
    archiveThread,
    unarchiveThread,
    deleteThread,
    threadHidden: (sessionID: string) => !!local.hidden[sessionID],
    setThreadPinned,
    listArchivedThreads,
    forkThread,
    exportThread,
    openProjectCard,
    archiveProject,
    chooseFolder,
  }
}

export type SidebarController = ReturnType<typeof createSidebarController>

export const { use: useSidebarController, provider: SidebarControllerProvider } = createSimpleContext({
  name: "SidebarController",
  gate: false,
  init: createSidebarController,
})
