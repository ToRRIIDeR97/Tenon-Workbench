import type { Part } from "@opencode-ai/sdk/v2"
import { delegationOf } from "@tenon/session-ui/step-kind"

export type ThreadCardState = "pending" | "running" | "needs" | "done" | "failed"

export type ThreadCard = {
  partID: string
  sessionID?: string
  title: string
  project?: string
  harness?: string
  verb: "started" | "sent"
  state: ThreadCardState
}

export type ThreadLookup = {
  session: (
    id: string,
  ) => { title?: string; directory: string; harnessInstanceID?: string; time: { created: number } } | undefined
  state: (id: string) => "running" | "approval" | "idle"
}

const REUSE_SLACK_MS = 2_000

export function threadCards(parts: readonly Part[], lookup: ThreadLookup): ThreadCard[] {
  return parts.flatMap((part) => {
    if (part.type !== "tool") return []
    const delegation = delegationOf(part)
    if (delegation?.via !== "thread") return []
    const id = delegation.sessionID
    const session = id ? lookup.session(id) : undefined
    const project = session ? folderName(session.directory) : undefined
    const started = part.state.status === "pending" ? undefined : part.state.time.start
    const reused =
      delegation.tool === "project_lead" &&
      session !== undefined &&
      started !== undefined &&
      session.time.created < started - REUSE_SLACK_MS
    const card: ThreadCard = {
      partID: part.id,
      ...(id ? { sessionID: id } : {}),
      title: session?.title || delegation.title || "",
      ...(project ? { project } : {}),
      ...(session?.harnessInstanceID ? { harness: session.harnessInstanceID } : {}),
      verb: reused ? "sent" : "started",
      state: cardState(part.state.status, id ? lookup.state(id) : undefined),
    }
    return [card]
  })
}

function cardState(status: string, thread: "running" | "approval" | "idle" | undefined): ThreadCardState {
  if (status === "error") return "failed"
  if (thread === "approval") return "needs"
  if (thread === "running") return "running"
  if (thread === "idle") return "done"
  return status === "completed" ? "done" : "pending"
}

function folderName(directory: string) {
  return (
    directory
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .at(-1) || undefined
  )
}
