import type { Message, Session } from "@opencode-ai/sdk/v2/client"
import { showToast } from "@/utils/toast"
import { base64Encode } from "@tenon/core/util/encode"
import { Binary } from "@tenon/core/util/binary"
import { useNavigate, useParams, useSearchParams } from "@solidjs/router"
import { batch, startTransition, type Accessor } from "solid-js"
import { useDrafts } from "@/context/drafts"
import { useServer } from "@/context/server"
import { sessionHref } from "@/utils/session-route"
import { useServerSync, type ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useLocal, type ModelSelection } from "@/context/local"
import { usePermission } from "@/context/permission"
import { type ContextItem, type ImageAttachmentPart, type Prompt, type usePrompt } from "@/context/prompt"
import { useSDK, type DirectorySDK } from "@/context/sdk"
import { useSync, type DirectorySync } from "@/context/sync"
import { Identifier } from "@/utils/id"
import { Worktree as WorktreeState } from "@/utils/worktree"
import { buildRequestParts, harnessPromptInput } from "./build-request-parts"
import { promptSkills } from "@/utils/skill-reference"
import { profileDue } from "@/utils/model-profile"
import { setCursorPosition } from "./editor-dom"
import { formatServerError } from "@/utils/server-errors"
import { ScopedKey } from "@/utils/server-scope"
import { createPromptSubmissionState } from "./submission-state"
import { replySubmission, type PromptReply } from "./reply-bridge"
import { normalizeSessionInfo } from "@/utils/session"
import { Event } from "@tenon/schema/event"
import { blobDataUrl } from "@/utils/draft-store"
import { Harness } from "@tenon/schema/harness"
import { prepareAttachments } from "./attachment-prepare"
import { DEFAULT_INPUTS, mediaPlan, type ModelInputs } from "./attachment-media"

type PendingPrompt = {
  abort: AbortController
  cleanup: VoidFunction
}

const pending = new Map<string, PendingPrompt>()

export type PromptDelivery = "steer" | "queue"

export type PromptSubmitOptions = { opposite?: boolean; background?: boolean; reply?: PromptReply }

export function followupPreference(input: {
  preference: PromptDelivery
  external: boolean
  runningSubagents: number
  runningBackground?: number
}): PromptDelivery {
  return input.external && input.runningSubagents + (input.runningBackground ?? 0) > 0 ? "queue" : input.preference
}

export function promptDelivery(input: { working: boolean; preference: PromptDelivery; opposite?: boolean }) {
  if (!input.working) return undefined
  if (!input.opposite) return input.preference
  return input.preference === "queue" ? "steer" : "queue"
}

export type FollowupDraft = {
  sessionID: string
  sessionDirectory: string
  prompt: Prompt
  context: (ContextItem & { key: string })[]
  agent: string
  model: { providerID: string; modelID: string }
  harness?: boolean
  variant?: string
  delivery?: PromptDelivery
  profile?: { model: string; rules: string }
  inputs?: ModelInputs
}

type FollowupSendInput = {
  api: DirectorySDK["api"]["session"]
  serverSync: ServerSync
  sync: DirectorySync
  draft: FollowupDraft
  messageID?: string
  optimisticBusy?: boolean
  before?: () => Promise<boolean> | boolean
  skill?: (name: string) => string | undefined
}

export function modelInputs(model: unknown): ModelInputs | undefined {
  const input = (model as { capabilities?: { input?: Partial<Record<keyof ModelInputs, boolean>> } } | undefined)
    ?.capabilities?.input
  if (!input) return undefined
  return { image: !!input.image, video: !!input.video, audio: !!input.audio, pdf: !!input.pdf }
}

const draftText = (prompt: Prompt) => prompt.map((part) => ("content" in part ? part.content : "")).join("")

const draftImages = (prompt: Prompt) => prompt.filter((part): part is ImageAttachmentPart => part.type === "image")

export async function sendFollowupDraft(input: FollowupSendInput) {
  const text = draftText(input.draft.prompt)
  const images = draftImages(input.draft.prompt)
  const setBusy = () => {
    if (!input.optimisticBusy) return
    input.serverSync.session.set("session_status", input.draft.sessionID, { type: "busy" })
  }

  const setIdle = () => {
    if (!input.optimisticBusy) return
    input.serverSync.session.set("session_status", input.draft.sessionID, { type: "idle" })
  }

  const wait = async () => {
    const ok = await input.before?.()
    if (ok === false) return false
    return true
  }

  const [head, ...tail] = text.split(" ")
  const cmd = head?.startsWith("/") && promptSkills(input.draft.prompt).length === 0 ? head.slice(1) : undefined
  if (cmd && input.sync.data.command.find((item) => item.name === cmd)) {
    setBusy()
    try {
      if (!(await wait())) {
        setIdle()
        return false
      }

      const messageID = Identifier.ascending("message")
      await input.api.command({
        sessionID: input.draft.sessionID,
        id: messageID,
        command: cmd,
        arguments: tail.join(" "),
        agent: input.draft.agent,
        model: {
          id: input.draft.model.modelID,
          providerID: input.draft.model.providerID,
          variant: input.draft.variant,
        },
        files: await Promise.all(
          images.map(async (attachment) => ({
            uri: await blobDataUrl(attachment.blob, attachment.mime),
            name: attachment.filename,
          })),
        ),
      })
      return true
    } catch (err) {
      setIdle()
      throw err
    }
  }

  const messageID = input.messageID ?? Identifier.ascending("message")
  const sendable = images.some(
    (attachment) => mediaPlan(attachment.mime, input.draft.inputs ?? DEFAULT_INPUTS) !== "file",
  )
    ? await prepareAttachments(images, input.draft.inputs)
    : images
  const encodedImages = await Promise.all(
    sendable.map(async (attachment) => ({
      ...attachment,
      dataUrl: await blobDataUrl(attachment.blob, attachment.mime),
    })),
  )
  const { requestParts, optimisticParts } = buildRequestParts({
    prompt: input.draft.prompt,
    context: input.draft.context,
    images: encodedImages,
    text,
    sessionID: input.draft.sessionID,
    messageID,
    sessionDirectory: input.draft.sessionDirectory,
    skill: input.skill,
    profile: input.draft.profile,
  })

  const message: Message = {
    id: messageID,
    sessionID: input.draft.sessionID,
    role: "user",
    time: { created: Date.now() },
    agent: input.draft.agent,
    model: { ...input.draft.model, variant: input.draft.variant },
  }

  const add = () =>
    input.sync.session.optimistic.add({
      directory: input.draft.sessionDirectory,
      sessionID: input.draft.sessionID,
      message,
      parts: optimisticParts,
    })

  const remove = () =>
    input.sync.session.optimistic.remove({
      directory: input.draft.sessionDirectory,
      sessionID: input.draft.sessionID,
      messageID,
    })

  const queued = input.draft.delivery === "queue"
  if (!queued)
    batch(() => {
      setBusy()
      add()
    })

  try {
    if (!(await wait())) {
      if (!queued)
        batch(() => {
          setIdle()
          remove()
        })
      return false
    }

    await input.api.prompt({
      sessionID: input.draft.sessionID,
      id: messageID,
      delivery: input.draft.delivery,
      agent: input.draft.agent,
      model: input.draft.model,
      variant: input.draft.variant,
      harness: input.draft.harness,
      legacyParts: requestParts,
      ...harnessPromptInput(requestParts),
    })
    return true
  } catch (err) {
    if (!queued)
      batch(() => {
        setIdle()
        remove()
      })
    throw err
  }
}

type PromptSubmitInput = {
  prompt: ReturnType<typeof usePrompt>
  info: Accessor<{ id: string } | undefined>
  imageAttachments: Accessor<ImageAttachmentPart[]>
  commentCount: Accessor<number>
  autoAccept: Accessor<boolean>
  mode: Accessor<"normal" | "shell">
  working: Accessor<boolean>
  editor: () => HTMLDivElement | undefined
  queueScroll: () => void
  promptLength: (prompt: Prompt) => number
  addToHistory: (prompt: Prompt, mode: "normal" | "shell") => void
  resetHistoryNavigation: () => void
  setMode: (mode: "normal" | "shell") => void
  setPopover: (popover: "at" | "slash" | null) => void
  newSessionWorktree?: Accessor<string | undefined>
  newSessionHarness?: Accessor<Harness.InstanceID | undefined>
  newSessionHarnessModel?: Accessor<Harness.ModelSelection | undefined>
  harnessDriver?: Accessor<Harness.DriverKind | undefined>
  harnessSettled?: () => Promise<unknown> | undefined
  onNewSessionWorktreeReset?: () => void
  followup?: Accessor<PromptDelivery>
  onAbort?: () => void
  onSubmit?: () => void
  onNewSessionHarness?: (choice: { harnessID: string; model?: Harness.ModelSelection }) => void
  model?: ModelSelection
  skill?: (name: string) => string | undefined
  modelProfile?: (modelID: string) => { model: string; rules: string } | undefined
}

export function createPromptSubmit(input: PromptSubmitInput) {
  const navigate = useNavigate()
  const sdk = useSDK()
  const sync = useSync()
  const serverSync = useServerSync()
  const local = useLocal()
  const permission = usePermission()
  const prompt = input.prompt
  const layout = useLayout()
  const language = useLanguage()
  const params = useParams()
  const [search] = useSearchParams<{ draftId?: string }>()
  const drafts = useDrafts()
  const server = useServer()
  const pendingKey = (sessionID: string) => ScopedKey.from(sdk().scope, sessionID)
  let creatingSession = false

  const errorMessage = (err: unknown) => {
    if (err && typeof err === "object" && "message" in err && typeof err.message === "string" && err.message)
      return err.message
    if (err && typeof err === "object" && "data" in err) {
      const data = (err as { data?: { message?: string } }).data
      if (data?.message) return data.message
    }
    if (err instanceof Error && err.message) return err.message
    return language.t("common.requestFailed")
  }

  const abort = async () => {
    const sessionID = params.id
    if (!sessionID) return Promise.resolve()

    serverSync().session.set("todo", sessionID, [])
    serverSync().session.set("session_status", sessionID, { type: "idle" })

    input.onAbort?.()

    const key = pendingKey(sessionID)
    const queued = pending.get(key)
    if (queued) {
      queued.abort.abort()
      queued.cleanup()
      pending.delete(key)
      return Promise.resolve()
    }
    return sdk()
      .api.session.interrupt({ sessionID })
      .catch(() => {})
  }

  const restoreCommentItems = (
    target: ReturnType<ReturnType<typeof usePrompt>["capture"]>,
    items: (ContextItem & { key: string })[],
  ) => {
    for (const { key: _key, ...item } of items) target.context.add(item)
  }

  const seed = (dir: string, info: Session) => {
    serverSync().session.remember(info)
    const [, setStore] = serverSync().child(dir)
    setStore("session", (list: Session[]) => {
      const result = Binary.search(list, info.id, (item) => item.id)
      const next = [...list]
      if (result.found) {
        next[result.index] = info
        return next
      }
      next.splice(result.index, 0, info)
      return next
    })
  }

  let awaitingSwitch = false
  const handleSubmit = async (event: Event, options: PromptSubmitOptions = {}) => {
    event.preventDefault()

    const switching = input.harnessSettled?.()
    if (switching) {
      if (awaitingSwitch) return
      awaitingSwitch = true
      const switched = await switching.finally(() => {
        awaitingSwitch = false
      })
      if (switched === false) return
    }

    const target = prompt.capture()
    const reply = options.reply ? replySubmission(options.reply) : undefined
    const submission = createPromptSubmissionState({
      target,
      prompt: reply?.prompt ?? target.current(),
      context: reply?.context ?? target.context.items().slice(),
    })
    const currentPrompt = submission.prompt
    const context = submission.context
    const text = currentPrompt.map((part) => ("content" in part ? part.content : "")).join("")
    const images = reply ? [] : input.imageAttachments().slice()
    const mode = reply ? "normal" : input.mode()

    if (options.reply && !options.reply.text.trim()) return
    if (!reply && text.trim().length === 0 && images.length === 0 && input.commentCount() === 0) {
      if (input.working() && !options.background) void abort()
      return
    }

    const background = !!options.background
    const isNewSession = !params.id || background
    const currentInfo = input.info() as
      | { id: string; harnessInstanceID?: Harness.InstanceID; harnessModel?: Harness.ModelSelection }
      | undefined
    const harnessInstanceID = input.newSessionHarness?.() ?? currentInfo?.harnessInstanceID ?? Harness.OpenCode
    const harnessModel = input.newSessionHarnessModel?.() ?? currentInfo?.harnessModel
    const driver = input.harnessDriver?.()
    const usesHostModel = driver ? driver === Harness.OpenCodeDriver : harnessInstanceID === Harness.OpenCode
    const modelSelection = input.model ?? local.model
    const currentModel = modelSelection.current()
    const currentAgent = local.agent.current()
    const variant = usesHostModel ? modelSelection.variant.current() : undefined
    if (usesHostModel && (!currentModel || !currentAgent)) {
      showToast({
        title: language.t("prompt.toast.modelAgentRequired.title"),
        description: language.t("prompt.toast.modelAgentRequired.description"),
      })
      return
    }

    input.addToHistory(currentPrompt, mode)
    input.resetHistoryNavigation()
    if (isNewSession) input.onNewSessionHarness?.({ harnessID: harnessInstanceID, model: harnessModel })

    const projectDirectory = sdk().directory
    const permissionState = permission.currentServerState()
    const shouldAutoAccept = isNewSession && input.autoAccept()
    const worktreeSelection = input.newSessionWorktree?.() || "main"

    let sessionDirectory = projectDirectory
    let client = sdk().client

    if (isNewSession) {
      if (worktreeSelection === "create") {
        const createdWorktree = await client.worktree
          .create({ directory: projectDirectory })
          .then((x) => x.data)
          .catch((err) => {
            showToast({
              title: language.t("prompt.toast.worktreeCreateFailed.title"),
              description: errorMessage(err),
            })
            return undefined
          })

        if (!createdWorktree?.directory) {
          showToast({
            title: language.t("prompt.toast.worktreeCreateFailed.title"),
            description: language.t("common.requestFailed"),
          })
          return
        }
        WorktreeState.pending(sdk().scope, createdWorktree.directory)
        sessionDirectory = createdWorktree.directory
      }

      if (worktreeSelection !== "main" && worktreeSelection !== "create") {
        sessionDirectory = worktreeSelection
      }

      if (sessionDirectory !== projectDirectory) {
        client = sdk().createClient({
          directory: sessionDirectory,
          throwOnError: true,
        })
        serverSync().child(sessionDirectory)
      }

      input.onNewSessionWorktreeReset?.()
    }

    let session = background ? undefined : input.info()
    if (!session && isNewSession) {
      if (creatingSession) return
      creatingSession = true
      const created = await sdk()
        .api.session.create({
          harnessInstanceID: input.newSessionHarness?.() ?? (background ? currentInfo?.harnessInstanceID : undefined),
          harnessModel: input.newSessionHarnessModel?.() ?? (background ? currentInfo?.harnessModel : undefined),
          agent: usesHostModel ? currentAgent?.name : undefined,
          model:
            usesHostModel && currentModel
              ? { id: currentModel.id, providerID: currentModel.provider.id, variant }
              : undefined,
          location: { directory: sessionDirectory },
        })
        .then(normalizeSessionInfo)
        .catch((err) => {
          showToast({
            title: language.t("prompt.toast.sessionCreateFailed.title"),
            description: errorMessage(err),
          })
          return undefined
        })
        .finally(() => {
          creatingSession = false
        })
      if (created) {
        seed(sessionDirectory, created)
        session = created
        await startTransition(() => {
          if (!session) return
          if (shouldAutoAccept) permissionState.enableAutoAccept(session.id, sessionDirectory)
          local.session.promote(sessionDirectory, session.id, {
            agent: currentAgent?.name ?? "build",
            model: usesHostModel
              ? { providerID: currentModel!.provider.id, modelID: currentModel!.id }
              : { providerID: harnessInstanceID, modelID: harnessModel?.id ?? harnessInstanceID },
            variant: variant ?? null,
          })
          layout.handoff.setTabs(base64Encode(sessionDirectory), session.id)
          if (background) return
          layout.review.closePanel()
          const draftID = search.draftId
          const sessionServer = drafts.get(draftID)?.server ?? server.key
          if (draftID) drafts.promote(draftID, { server: sessionServer, sessionID: session.id })
          else navigate(sessionHref(sessionServer, session.id))
          submission.retarget(prompt.capture({ dir: base64Encode(sessionDirectory), id: session.id }))
        })
      }
    }
    if (!session) {
      showToast({
        title: language.t("prompt.toast.promptSendFailed.title"),
        description: language.t("prompt.toast.promptSendFailed.description"),
      })
      return
    }

    const model = usesHostModel
      ? { modelID: currentModel!.id, providerID: currentModel!.provider.id }
      : { modelID: harnessModel?.id ?? harnessInstanceID, providerID: harnessInstanceID }
    const agent = currentAgent?.name ?? "build"
    const candidate = input.modelProfile?.(model.modelID)
    const profile =
      candidate &&
      profileDue({
        newThread: isNewSession,
        previousModel: (sync().data.message[session.id] ?? []).findLast((message) => message.role === "user")?.model
          ?.modelID,
        model: model.modelID,
      })
        ? candidate
        : undefined
    const draft: FollowupDraft = {
      sessionID: session.id,
      sessionDirectory,
      prompt: currentPrompt,
      context,
      agent,
      model,
      harness: !usesHostModel,
      variant,
      profile,
      inputs: usesHostModel ? modelInputs(currentModel) : undefined,
      delivery: promptDelivery({
        working: !isNewSession && input.working(),
        preference: input.followup?.() ?? "steer",
        opposite: options.opposite,
      }),
    }

    const clearInput = () => {
      if (reply) return
      submission.clear()
      input.setMode("normal")
      input.setPopover(null)
    }

    const restoreInput = () => {
      if (reply) {
        const empty = !submission
          .target()
          .current()
          .some((part) => ("content" in part ? part.content.trim() : true))
        if (empty) submission.target().set(currentPrompt, input.promptLength(currentPrompt))
        return empty
      }
      const restored = submission.restore()
      if (!restored) return false
      restored.target.set(restored.prompt, input.promptLength(restored.prompt))
      if (!submission.current(prompt.capture())) return true
      input.setMode(mode)
      input.setPopover(null)
      requestAnimationFrame(() => {
        const editor = input.editor()
        if (!editor) return
        editor.focus()
        setCursorPosition(editor, input.promptLength(currentPrompt))
        input.queueScroll()
      })
      return true
    }

    input.onSubmit?.()

    if (mode === "shell") {
      clearInput()
      const eventID = Event.ID.create()
      sdk()
        .api.session.shell({
          sessionID: session.id,
          id: eventID,
          command: text,
          agent,
          model,
        })
        .catch((err) => {
          showToast({
            title: language.t("prompt.toast.shellSendFailed.title"),
            description: errorMessage(err),
          })
          restoreInput()
        })
      return
    }

    if (text.startsWith("/") && promptSkills(currentPrompt).length === 0) {
      const [cmdName, ...args] = text.split(" ")
      const commandName = cmdName.slice(1)
      const customCommand = sync().data.command.find((c) => c.name === commandName)
      if (customCommand) {
        clearInput()
        const messageID = Identifier.ascending("message")
        serverSync().session.set("session_status", session.id, { type: "busy" })
        sdk()
          .api.session.command({
            sessionID: session.id,
            id: messageID,
            command: commandName,
            arguments: args.join(" "),
            agent,
            model: { id: model.modelID, providerID: model.providerID, variant },
            files: await Promise.all(
              images.map(async (attachment) => ({
                uri: await blobDataUrl(attachment.blob, attachment.mime),
                name: attachment.filename,
              })),
            ),
          })
          .catch((err) => {
            serverSync().session.set("session_status", session.id, { type: "idle" })
            showToast({
              title: language.t("prompt.toast.commandSendFailed.title"),
              description: formatServerError(err, language.t, language.t("common.requestFailed")),
            })
            restoreInput()
          })
        return
      }
    }

    const commentItems = context.filter((item) => item.type === "quote" || !!item.comment?.trim())
    const messageID = Identifier.ascending("message")

    const removeOptimisticMessage = () => {
      sync().session.optimistic.remove({
        directory: sessionDirectory,
        sessionID: session.id,
        messageID,
      })
    }

    for (const item of commentItems) submission.target().context.remove(item.key)
    clearInput()

    const waitForWorktree = async () => {
      const worktree = WorktreeState.get(sdk().scope, sessionDirectory)
      if (!worktree || worktree.status !== "pending") return true

      if (sessionDirectory === projectDirectory) {
        sync().set("session_status", session.id, { type: "busy" })
      }

      const controller = new AbortController()
      const cleanup = () => {
        if (sessionDirectory === projectDirectory) {
          sync().set("session_status", session.id, { type: "idle" })
        }
        removeOptimisticMessage()
        if (restoreInput()) restoreCommentItems(submission.target(), commentItems)
      }

      pending.set(pendingKey(session.id), { abort: controller, cleanup })

      const abortWait = new Promise<Awaited<ReturnType<typeof WorktreeState.wait>>>((resolve) => {
        if (controller.signal.aborted) {
          resolve({ status: "failed", message: "aborted" })
          return
        }
        controller.signal.addEventListener(
          "abort",
          () => {
            resolve({ status: "failed", message: "aborted" })
          },
          { once: true },
        )
      })

      const timeoutMs = 5 * 60 * 1000
      const timer = { id: undefined as number | undefined }
      const timeout = new Promise<Awaited<ReturnType<typeof WorktreeState.wait>>>((resolve) => {
        timer.id = window.setTimeout(() => {
          resolve({
            status: "failed",
            message: language.t("workspace.error.stillPreparing"),
          })
        }, timeoutMs)
      })

      const result = await Promise.race([
        WorktreeState.wait(sdk().scope, sessionDirectory),
        abortWait,
        timeout,
      ]).finally(() => {
        if (timer.id === undefined) return
        clearTimeout(timer.id)
      })
      pending.delete(pendingKey(session.id))
      if (controller.signal.aborted) return false
      if (result.status === "failed") throw new Error(result.message)
      return true
    }

    if (background) {
      const sessionServer = drafts.get(search.draftId)?.server ?? server.key
      const sessionID = session.id
      showToast({
        title: language.t("secondBrain.composer.background.sent"),
        description: text.trim().split(/\r?\n/)[0],
        actions: [
          {
            label: language.t("secondBrain.composer.background.open"),
            onClick: () => navigate(sessionHref(sessionServer, sessionID)),
          },
        ],
      })
    }

    void sendFollowupDraft({
      skill: input.skill,
      api: sdk().api.session,
      sync: sync(),
      serverSync: serverSync(),
      draft,
      messageID,
      optimisticBusy: sessionDirectory === projectDirectory,
      before: waitForWorktree,
    }).catch((err) => {
      pending.delete(pendingKey(session.id))
      if (sessionDirectory === projectDirectory) {
        sync().set("session_status", session.id, { type: "idle" })
      }
      showToast({
        title: language.t("prompt.toast.promptSendFailed.title"),
        description: errorMessage(err),
      })
      removeOptimisticMessage()
      if (restoreInput()) restoreCommentItems(submission.target(), commentItems)
    })
  }

  return {
    abort,
    handleSubmit,
  }
}
