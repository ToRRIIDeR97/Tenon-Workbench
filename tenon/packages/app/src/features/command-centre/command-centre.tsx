import { needsYou } from "@/pages/activity-runs"
import type { Message, Part } from "@opencode-ai/sdk/v2/client"
import { createSimpleContext } from "@tenon/ui/context"
import { readPartText } from "@tenon/session-ui/message-part-text"
import { Harness } from "@tenon/schema/harness"
import { debounce } from "@solid-primitives/scheduled"
import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { useServerSDK } from "@/context/server-sdk"
import { createCachedResource } from "@/utils/page-cache"
import { useServerSync } from "@/context/server-sync"
import { useSettings, type CommandCentreSettings } from "@/context/settings"
import {
  commandDirectory,
  commandFolders,
  compactCommandMemory,
  readVault,
  type ModelChoice,
} from "@/features/second-brain/client"
import { useAgentWrites, type AgentWrite } from "@/features/agent-writes/store"
import { Identifier } from "@/utils/id"
import { settled } from "@/utils/resource"
import { normalizeSessionInfo, type HarnessSession } from "@/utils/session"
import { playSoundById } from "@/utils/sound"
import { promptRoute } from "./command-strip-target"
import { createCommandVoice } from "./command-voice"
import { followTurn, spokenAnswer, spokenTurn } from "./spoken-turn"
import { isAgentNotice, isCompactRequest, isQuietReply } from "./quiet"

export type CommandThread = {
  id: string
  title: string
  directory: string
  updated: number
  session: ReturnType<typeof normalizeSessionInfo>
}
export type CommandMessage = { id: string; role: "user" | "assistant"; text: string; done: boolean }
export type CommandNudgeUrgency = "info" | "attention" | "error"
export type CommandNudge = {
  id: string
  sessionID: string
  summary: string
  urgency: CommandNudgeUrgency
  projectId?: string
  spoken?: string
  brief?: boolean
  rest?: number
  at: number
}
export type CommandChoice = {
  harnessID: Harness.InstanceID
  harnessModel?: Harness.ModelSelection
  model?: { providerID: string; modelID: string; variant?: string | null }
}

export function parseCommandNudge(event: { type?: unknown; properties?: unknown }): CommandNudge | undefined {
  if (event.type !== "command.nudge" || !event.properties || typeof event.properties !== "object") return undefined
  const value = event.properties as Record<string, unknown>
  if (typeof value.id !== "string" || typeof value.sessionID !== "string" || typeof value.summary !== "string")
    return undefined
  const summary = value.summary.trim()
  if (!summary) return undefined
  const urgency: CommandNudgeUrgency =
    value.urgency === "attention" || value.urgency === "error" ? value.urgency : "info"
  const spoken = typeof value.spoken === "string" ? value.spoken.trim() : ""
  return {
    id: value.id,
    sessionID: value.sessionID,
    summary,
    urgency,
    ...(spoken ? { spoken } : {}),
    ...(value.brief === true ? { brief: true } : {}),
    ...(typeof value.projectId === "string" ? { projectId: value.projectId } : {}),
    at: typeof value.at === "number" ? value.at : Date.now(),
  }
}

export async function playNudgeSound(settings: ReturnType<typeof useSettings>, urgency: CommandNudgeUrgency) {
  const { sounds } = settings
  if (urgency === "error") return sounds.errorsEnabled() ? playSoundById(sounds.errors()) : undefined
  if (urgency === "info" && sounds.agentEnabled()) return playSoundById(sounds.agent())
  return sounds.permissionsEnabled() ? playSoundById(sounds.permissions()) : undefined
}

const DAY = 24 * 60 * 60 * 1000
const REPLY_LIMIT_MS = 10 * 60_000
const HOUR = 60 * 60 * 1000

export function commandDirectoryFor(root: string) {
  const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/"
  return `${root.replace(/[\\/]+$/, "")}${separator}.command-centre`
}

export function isCommandThread(directory: string | undefined) {
  return !!directory && /(^|[\\/])\.command-centre[\\/]*$/.test(directory)
}

export function sameDirectory(left: string | undefined, right: string | undefined) {
  if (!left || !right) return false
  const fold = (value: string) => {
    const normal = value.replaceAll("\\", "/").replace(/\/+$/, "")
    return /^[a-z]:\//i.test(normal) ? normal.toLowerCase() : normal
  }
  return fold(left) === fold(right)
}

export function modelChoice(modelID: string | undefined): ModelChoice | undefined {
  const index = modelID?.indexOf("/") ?? -1
  if (!modelID || index <= 0 || index === modelID.length - 1) return undefined
  return { providerID: modelID.slice(0, index), modelID: modelID.slice(index + 1) }
}

export const defaultCommandModel = (
  current: Pick<CommandCentreSettings, "modelID" | "reasoningEffort">,
): Harness.ModelSelection | undefined =>
  current.modelID
    ? { id: current.modelID, ...(current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}) }
    : undefined

export function turnWrites(writes: ReadonlyArray<AgentWrite>, turnStart: number | undefined) {
  return writes.filter((write) => turnStart === undefined || write.at >= turnStart)
}

export function threadLabel(title: string, firstMessage: string | undefined) {
  if (title && !/^New session - \d{4}-\d{2}-\d{2}T/.test(title)) return title
  const line = firstMessage?.trim().replace(/\s+/g, " ") ?? ""
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

export function threadWorking(
  status: string | undefined,
  messages: ReadonlyArray<Pick<CommandMessage, "role" | "done">>,
) {
  if (status !== undefined && status !== "idle") return true
  const last = messages.at(-1)
  return last !== undefined && (!last.done || (last.role === "user" && status === undefined))
}

export type CommandTranscript = {
  message: Record<string, ReadonlyArray<Message> | undefined>
  part: Record<string, ReadonlyArray<Part> | undefined>
  part_text_accum_delta: Record<string, string>
}

export function commandMessages(data: CommandTranscript, sessionID: string | undefined): CommandMessage[] {
  if (!sessionID) return []
  return (data.message[sessionID] ?? []).flatMap((message) => {
    const state = messageState(message)
    if (!state) return []
    const text = messageText(data, message.id)
    if (hiddenMessage(data, message, text)) return []
    return [{ id: message.id, ...state, text }]
  })
}

export function lastAskText(data: CommandTranscript, sessionID: string | undefined) {
  const ask = sessionID ? data.message[sessionID]?.findLast((message) => fromUser(data, message)) : undefined
  return ask ? messageText(data, ask.id).trim().replace(/\s+/g, " ") : ""
}

export const lastAskAt = (data: CommandTranscript, sessionID: string | undefined) =>
  sessionID ? data.message[sessionID]?.findLast((message) => fromUser(data, message))?.time.created : undefined

export function lastAskModel(data: CommandTranscript, sessionID: string | undefined) {
  const message = sessionID ? data.message[sessionID]?.findLast((item) => item.role === "user") : undefined
  return message?.role === "user" && message.model
    ? { providerID: message.model.providerID, modelID: message.model.modelID }
    : undefined
}

export function lastReplyText(data: CommandTranscript, sessionID: string | undefined) {
  for (const message of (sessionID ? data.message[sessionID] : undefined)?.toReversed() ?? []) {
    if (message.role !== "assistant") continue
    const text = messageText(data, message.id)
    if (!hiddenMessage(data, message, text)) return text.trim()
  }
  return ""
}

export function commandWorking(status: string | undefined, data: CommandTranscript, sessionID: string) {
  const last = data.message[sessionID]?.findLast((message) => messageState(message) !== undefined)
  const state = last && messageState(last)
  return threadWorking(status, state ? [state] : [])
}

export function commandLabel(title: string, data: CommandTranscript, sessionID: string) {
  if (threadLabel(title, undefined)) return title
  const first = data.message[sessionID]?.find((message) => fromUser(data, message))
  return threadLabel(title, first && messageText(data, first.id))
}

const fromUser = (data: CommandTranscript, message: Message) =>
  message.role === "user" && !fromTenon(messageText(data, message.id))

const fromTenon = (text: string) => isAgentNotice(text) || isCompactRequest(text)

function hiddenMessage(data: CommandTranscript, message: Message, text: string) {
  if (message.role === "user") return isAgentNotice(text)
  if (message.role !== "assistant" || !isQuietReply(text)) return false
  if (text.trim() || message.time.completed !== undefined) return true
  return !!message.parentID && isAgentNotice(messageText(data, message.parentID))
}

function messageState(message: Message) {
  if (message.role !== "user" && message.role !== "assistant") return undefined
  return { role: message.role, done: message.role === "user" || message.time.completed !== undefined }
}

export function messageText(data: CommandTranscript, messageID: string) {
  return (data.part[messageID] ?? [])
    .flatMap((part) => (part.type === "text" ? [readPartText(data.part_text_accum_delta, part)] : []))
    .join("\n")
}

const runningOn = (info: HarnessSession) => ({
  ...(info.harnessInstanceID ? { harnessInstanceID: info.harnessInstanceID, harnessModel: info.harnessModel } : {}),
  ...(info.harnessRevision === undefined ? {} : { harnessRevision: info.harnessRevision }),
})

export function compactionDue(compactedAt: number | undefined, now: number) {
  return compactedAt === undefined || now - compactedAt >= DAY
}

export const { use: useCommandCentre, provider: CommandCentreProvider } = createSimpleContext({
  name: "CommandCentre",
  gate: false,
  init: () => {
    const layout = useLayout()
    const platform = usePlatform()
    const server = useServer()
    const serverSDK = useServerSDK()
    const serverSync = useServerSync()
    const settings = useSettings()
    const language = useLanguage()
    const [state, setState] = createStore({ sending: false, error: "" })
    const [shownNudge, showNudge] = createSignal<CommandNudge>()
    const workspace = () => layout.home.workspace() ?? undefined
    const client = (directory: string) => ({
      server: serverSDK().server,
      fetch: platform.fetch,
      target: { directory },
    })
    const [vault] = createCachedResource(`command-centre.vault:${server.key}`, workspace, (directory) =>
      readVault({ ...client(directory), target: { directory, header: true } }).catch(() => undefined),
    )
    const directory = createMemo(() => {
      const root = vault()?.root
      return root ? commandDirectoryFor(root) : undefined
    })
    const [threads, { refetch }] = createCachedResource(
      `command-centre.threads:${server.key}`,
      directory,
      async (folder) => {
        const target = workspace()
        const known = target
          ? await commandFolders({ ...client(target), target: { directory: target, header: true } }).then(
              (result) => result.folders,
              () => [],
            )
          : []
        const folders = [folder, ...known.filter((item) => !sameDirectory(item, folder))]
        const results = await Promise.all(
          folders.map((item, index) => {
            const listed = serverSDK().api.session.list({ directory: item, parentID: null, limit: 100 })
            return index === 0 ? listed.catch(() => undefined) : listed.catch(() => ({ data: [] }))
          }),
        )
        if (!results[0]) throw new Error("command_threads_unavailable")
        return results
          .flatMap((result) => result?.data ?? [])
          .filter(
            (session) =>
              folders.some((item) => sameDirectory(session.location?.directory, item)) && !session.time.archived,
          )
          .map(
            (session): CommandThread => ({
              id: session.id,
              title: session.title,
              directory: session.location?.directory ?? folder,
              updated: session.time.updated,
              session: normalizeSessionInfo(session),
            }),
          )
          .sort((left, right) => right.updated - left.updated)
      },
    )
    const nudged = new Set<(nudge: CommandNudge) => void>()
    const refresh = debounce(() => void refetch(), 500)
    onCleanup(() => refresh.clear())
    createEffect(() => {
      const unsubscribe = serverSDK().event.listen((e) => {
        const event = e.details as { type?: string; properties?: Record<string, unknown> }
        const nudge = parseCommandNudge(event)
        if (nudge) {
          sync(nudge.sessionID)
          if (platform.reach) nudged.forEach((listener) => listener(nudge))
          else {
            showNudge(nudge)
            void playNudgeSound(settings, nudge.urgency)
          }
          return
        }
        if (event.type !== "session.created" && event.type !== "session.updated" && event.type !== "session.deleted")
          return
        const info = event.properties?.info as { directory?: string } | undefined
        if (sameDirectory(info?.directory, directory())) refresh()
      })
      onCleanup(unsubscribe)
    })
    const list = createMemo(() =>
      (settled(threads) ?? [])
        .filter((thread) => !thread.session.parentID)
        .map((thread) => {
          const info = serverSync().session.get(thread.id)
          return {
            ...thread,
            title: info?.title ?? thread.title,
            updated: Math.max(thread.updated, info?.time.updated ?? 0),
            session: info ? { ...thread.session, ...runningOn(info) } : thread.session,
          }
        })
        .sort((left, right) => right.updated - left.updated),
    )
    const latest = () => list()[0]

    const messages = (sessionID: string | undefined) => commandMessages(serverSync().session.data, sessionID)
    const lastReply = createMemo(() => lastReplyText(serverSync().session.data, latest()?.id))
    const lastAsk = createMemo(() => lastAskText(serverSync().session.data, latest()?.id))
    const sync = (sessionID: string) => void serverSync().session.sync(sessionID)
    const agentWrites = useAgentWrites()
    const turnStart = (sessionID: string) =>
      (serverSync().session.data.message[sessionID] ?? []).findLast((message) => message.role === "user")?.time.created
    const writes = (sessionID: string | undefined) =>
      sessionID && agentWrites ? turnWrites(agentWrites.forSession(sessionID), turnStart(sessionID)) : []
    createEffect(
      on(
        () => latest()?.id,
        (id) => id && sync(id),
      ),
    )

    let compacting = false
    const compact = (target: string | undefined) => {
      if (!target || compacting) return
      const current = settings.commandCentre.current()
      const now = Date.now()
      if (!compactionDue(current.compactedAt, now)) return
      compacting = true
      void compactCommandMemory(client(target), { days: current.memoryDays, model: modelChoice(current.modelID) })
        .then((result) => {
          settings.commandCentre.set({ compactedAt: now })
          if (result.deleted > 0) void refetch()
        })
        .catch(() => undefined)
        .finally(() => {
          compacting = false
        })
    }
    createEffect(on(workspace, compact))
    const timer = setInterval(() => compact(workspace()), HOUR)
    onCleanup(() => clearInterval(timer))

    const createThread = async (folder: string, target: string, choice?: CommandChoice) => {
      const current = settings.commandCentre.current()
      const harnessID = choice?.harnessID ?? Harness.InstanceID.make(current.harnessID ?? Harness.OpenCode)
      const harnessModel = choice ? choice.harnessModel : defaultCommandModel(current)
      await commandDirectory(client(target)).catch(() => undefined)
      const info = await serverSDK().api.session.create({
        harnessInstanceID: harnessID,
        harnessModel: harnessID !== Harness.OpenCode ? harnessModel : undefined,
        location: { directory: folder },
      })
      if (!info?.id) throw new Error("command_centre_thread_failed")
      return info.id
    }

    const send = async (text: string, sessionID?: string | null, choice?: CommandChoice) => {
      const folder = directory()
      const target = workspace()
      if (!folder || !target || !text.trim()) return undefined
      setState({ sending: true, error: "" })
      try {
        const current = settings.commandCentre.current()
        const newest = list().find((thread) => sameDirectory(thread.directory, folder))
        const existing = sessionID === null ? undefined : (sessionID ?? newest?.id)
        const thread = existing ? list().find((item) => item.id === existing) : undefined
        const { harness, model } = promptRoute({
          choice,
          defaults: {
            harnessID: Harness.InstanceID.make(current.harnessID ?? Harness.OpenCode),
            model: modelChoice(current.modelID),
          },
          thread: thread ? { harnessID: thread.session.harnessInstanceID ?? Harness.OpenCode } : undefined,
        })
        const id = existing ?? (await createThread(folder, target, choice))
        if (existing) await commandDirectory(client(target)).catch(() => undefined)
        await serverSDK()
          .ensureDirSdkContext(folder)
          .api.session.prompt({
            sessionID: id,
            id: Identifier.ascending("message"),
            text,
            harness,
            ...(model ? { model: { providerID: model.providerID, modelID: model.modelID } } : {}),
            ...(!harness && model?.variant ? { variant: model.variant } : {}),
          })
        sync(id)
        if (!existing) void refetch()
        return id
      } catch (error) {
        setState("error", error instanceof Error ? error.message : String(error))
        return undefined
      } finally {
        setState("sending", false)
      }
    }

    const lastSaid = (sessionID: string | undefined) =>
      messages(sessionID).findLast((message) => message.role === "assistant")
    const working = (sessionID: string | undefined) =>
      !!sessionID &&
      commandWorking(serverSync().session.data.session_status[sessionID]?.type, serverSync().session.data, sessionID)
    const reply = (
      sessionID: string,
      after: string | undefined,
      waiting: () => boolean,
      say: (update?: string) => Promise<void>,
    ) => {
      const until = Date.now() + REPLY_LIMIT_MS
      return followTurn({
        turn: () => spokenTurn(serverSync().session.data, sessionID, after),
        working: () => working(sessionID),
        waiting: () => waiting() && Date.now() < until,
        say,
      })
    }
    const voice = createCommandVoice({
      platform,
      language,
      settings,
      reply,
      lastReplyID: (sessionID) => lastSaid(sessionID)?.id,
      send: (text, sessionID) => send(text, sessionID),
      thread: () => latest()?.id,
    })
    const [stripRequest, requestStrip] = createSignal<"open" | "close" | undefined>(undefined, { equals: false })
    onCleanup(() => {
      voice.closeLive()
      voice.stop()
    })

    return {
      directory,
      voice,
      spokenAnswer: (messageID: string) => spokenAnswer(serverSync().session.data, messageID),
      stripRequest,
      requestStrip,
      onNudge(listener: (nudge: CommandNudge) => void) {
        nudged.add(listener)
        return () => void nudged.delete(listener)
      },
      modelOf: (sessionID: string | undefined) => lastAskModel(serverSync().session.data, sessionID),
      showNudge: (nudge: CommandNudge) => void showNudge(nudge),
      askedAt: (sessionID: string | undefined) => lastAskAt(serverSync().session.data, sessionID),
      repliedSince: (sessionID: string, at: number) => {
        const last = serverSync().session.data.message[sessionID]?.at(-1)
        return last?.role === "assistant" && last.time.created >= at && last.time.completed !== undefined
      },
      lastWrite: () =>
        writes(latest()?.id).findLast((write) => write.phase === "done" && !!write.undo && !write.failed),
      lastWriteOf: (sessionID: string | undefined) =>
        writes(sessionID).findLast((write) => write.phase === "done" && !!write.undo && !write.failed),
      replyOf: (sessionID: string | undefined) => lastReplyText(serverSync().session.data, sessionID),
      askOf: (sessionID: string | undefined) => lastAskText(serverSync().session.data, sessionID),
      waitingOn: (sessionID: string | undefined) => needsYou(serverSync().session.data, sessionID ?? "") > 0,
      undo: (id: string) => agentWrites?.undo(id),
      threads: list,
      tasks: createMemo(() => (settled(threads) ?? []).filter((thread) => !!thread.session.parentID)),
      loading: () => threads.loading || vault.loading,
      latest,
      messages,
      waiting: () => needsYou(serverSync().session.data, latest()?.id ?? "") > 0,
      working,
      label: (thread: CommandThread) => commandLabel(thread.title, serverSync().session.data, thread.id),
      sync,
      lastReply,
      lastAsk,
      sending: () => state.sending,
      error: () => state.error,
      clearError: () => setState("error", ""),
      nudge: shownNudge,
      dismissNudge: () => void showNudge(undefined),
      send,
      create: async () => {
        const folder = directory()
        const target = workspace()
        if (!folder || !target) return undefined
        const id = await createThread(folder, target).catch((error: unknown) => {
          setState("error", error instanceof Error ? error.message : String(error))
          return undefined
        })
        if (id) void refetch()
        return id
      },
      refetch,
    }
  },
})
