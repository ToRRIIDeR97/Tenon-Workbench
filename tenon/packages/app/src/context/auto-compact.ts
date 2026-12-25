import { Harness } from "@tenon/schema/harness"

export type AutoCompactLimit = { percent: number } | { tokens: number } | { off: true }

export type AutoCompactSetting = {
  default?: AutoCompactLimit
  models?: Record<string, AutoCompactLimit>
}

export type AutoCompactUsage = { used: number; window?: number }

const MIN_TOKENS = 1_000
const SUFFIX: Record<string, number> = { "": 1, k: 1_000, m: 1_000_000 }

export function parseAutoCompactLimit(text: string): AutoCompactLimit | undefined | null {
  const value = text.trim().toLowerCase()
  if (!value) return undefined
  if (value === "off") return { off: true }
  const percent = /^(\d+)\s*%$/.exec(value)
  if (percent) {
    const number = Number(percent[1])
    return number >= 1 && number <= 99 ? { percent: number } : null
  }
  const tokens = /^(\d+(?:\.\d+)?|\d{1,3}(?:,\d{3})+)\s*([km]?)$/.exec(value)
  if (!tokens) return null
  const count = Math.round(Number(tokens[1]!.replaceAll(",", "")) * SUFFIX[tokens[2] ?? ""]!)
  return Number.isFinite(count) && count >= MIN_TOKENS ? { tokens: count } : null
}

export function formatAutoCompactLimit(limit: AutoCompactLimit | undefined) {
  if (!limit) return ""
  if ("off" in limit) return "off"
  if ("percent" in limit) return `${limit.percent}%`
  if (limit.tokens >= 1_000_000 && limit.tokens % 100_000 === 0) return `${limit.tokens / 1_000_000}m`
  if (limit.tokens % 1_000 === 0) return `${limit.tokens / 1_000}k`
  return String(limit.tokens)
}

export function effectiveAutoCompactLimit(setting: AutoCompactSetting | undefined, modelID: string | undefined) {
  const model = modelID ? setting?.models?.[modelID] : undefined
  if (model) return { limit: model, source: "model" as const }
  if (setting?.default) return { limit: setting.default, source: "harness" as const }
  return undefined
}

export function autoCompactThreshold(limit: AutoCompactLimit | undefined, window: number | undefined) {
  if (!limit || "off" in limit) return undefined
  if ("tokens" in limit) return limit.tokens
  if (!window || window <= 0) return undefined
  return Math.round((window * limit.percent) / 100)
}

export function autoCompactModelID(harness: string, message: { providerID?: string; modelID?: string }) {
  if (!message.modelID) return undefined
  if (harness === Harness.OpenCode && message.providerID) return `${message.providerID}/${message.modelID}`
  return message.modelID
}

export function autoCompactDue(limit: AutoCompactLimit | undefined, usage: AutoCompactUsage) {
  if (!limit || "off" in limit || usage.used <= 0) return false
  if ("tokens" in limit) return usage.used >= limit.tokens
  if (!usage.window || usage.window <= 0) return false
  return (usage.used / usage.window) * 100 >= limit.percent
}

export function withAutoCompactLimit(
  setting: AutoCompactSetting | undefined,
  modelID: string | undefined,
  limit: AutoCompactLimit | undefined,
): AutoCompactSetting | undefined {
  const models = { ...setting?.models }
  let fallback = setting?.default
  if (modelID === undefined) fallback = limit
  else if (limit) models[modelID] = limit
  else delete models[modelID]
  const next: AutoCompactSetting = {
    ...(fallback ? { default: fallback } : {}),
    ...(Object.keys(models).length > 0 ? { models } : {}),
  }
  return next.default || next.models ? next : undefined
}

type StepEvent = { type: string; properties?: unknown }

type Prompted = { sessionID?: string; prompt?: { text?: string } }

type Started = {
  sessionID?: string
  harnessInstanceID?: string
  harnessModel?: { id?: string }
  model?: { providerID?: string; id?: string; modelID?: string }
}

type Ended = {
  sessionID?: string
  finish?: string
  contextUsed?: number
  contextWindow?: number
  tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }
}

export function stepTarget(step: Started) {
  const harness = step.harnessInstanceID ?? Harness.OpenCode
  const modelID = step.model?.id ?? step.model?.modelID
  const model =
    step.harnessModel?.id ?? (step.model?.providerID && modelID ? `${step.model.providerID}/${modelID}` : undefined)
  return { harness, model }
}

export function stepUsage(step: Ended): AutoCompactUsage {
  const tokens = step.tokens
  const sum =
    (tokens?.input ?? 0) +
    (tokens?.output ?? 0) +
    (tokens?.reasoning ?? 0) +
    (tokens?.cache?.read ?? 0) +
    (tokens?.cache?.write ?? 0)
  return {
    used: step.contextUsed && step.contextUsed > 0 ? step.contextUsed : sum,
    ...(step.contextWindow && step.contextWindow > 0 ? { window: step.contextWindow } : {}),
  }
}

type SessionState = {
  target?: { harness: string; model?: string }
  phase: "ready" | "compacting" | "due" | "settled"
  retries: number
  compactTurn?: boolean
  timer?: ReturnType<typeof setTimeout>
}

export const AUTO_COMPACT_RETRY_MS = 3_000
export const AUTO_COMPACT_MAX_RETRIES = 5
export const COMPACT_BUSY_SERVICE = "session.compact.busy"

export class CompactBusyError extends Error {
  override readonly name = "CompactBusyError"
}

export function createAutoCompactTracker(input: {
  limitFor: (harness: string, model: string | undefined) => AutoCompactLimit | undefined
  compact: (sessionID: string) => Promise<void>
  onError?: (sessionID: string, error: unknown) => void
  claim?: (sessionID: string) => boolean
  release?: (sessionID: string) => void
  retryMs?: number
}) {
  const sessions = new Map<string, SessionState>()
  const state = (sessionID: string) => {
    const current = sessions.get(sessionID)
    if (current) return current
    const created: SessionState = { phase: "ready", retries: 0 }
    sessions.set(sessionID, created)
    return created
  }

  const prompted = (properties: Prompted) => {
    if (!properties.sessionID) return
    state(properties.sessionID).compactTurn = /^\/compact(\s|$)/.test(properties.prompt?.text?.trim() ?? "")
  }

  const started = (properties: Started) => {
    if (!properties.sessionID) return
    const session = state(properties.sessionID)
    session.target = stepTarget(properties)
    if (session.phase === "settled") session.phase = "ready"
  }

  const ended = (properties: Ended) => {
    const sessionID = properties.sessionID
    if (!sessionID || properties.finish === "tool-calls" || properties.finish === "steer") return
    const session = sessions.get(sessionID)
    if (session?.compactTurn) {
      session.compactTurn = false
      return
    }
    if (!session?.target || session.phase !== "ready") return
    const limit = input.limitFor(session.target.harness, session.target.model)
    if (!autoCompactDue(limit, stepUsage(properties))) return
    session.retries = 0
    attempt(sessionID, session)
  }

  const attempt = (sessionID: string, session: SessionState) => {
    clearTimeout(session.timer)
    if (input.claim && !input.claim(sessionID)) {
      session.phase = "settled"
      return
    }
    session.phase = "compacting"
    compactNow(sessionID).then(
      () => settle(sessionID, session),
      (error: unknown) => {
        if (error instanceof CompactBusyError) return wait(sessionID, session)
        settle(sessionID, session)
        input.onError?.(sessionID, error)
      },
    )
  }

  const settle = (sessionID: string, session: SessionState) => {
    session.phase = "settled"
    input.release?.(sessionID)
  }

  const wait = (sessionID: string, session: SessionState) => {
    if (session.retries >= AUTO_COMPACT_MAX_RETRIES) return settle(sessionID, session)
    session.retries += 1
    session.phase = "due"
    session.timer = setTimeout(() => {
      if (sessions.get(sessionID) === session && session.phase === "due") attempt(sessionID, session)
    }, input.retryMs ?? AUTO_COMPACT_RETRY_MS)
  }

  const idle = (sessionID: string | undefined) => {
    const session = sessionID ? sessions.get(sessionID) : undefined
    if (sessionID && session?.phase === "due") attempt(sessionID, session)
  }

  const compactedElsewhere = (sessionID: string | undefined) => {
    const session = sessionID ? sessions.get(sessionID) : undefined
    if (!sessionID || !session || session.phase !== "due") return
    clearTimeout(session.timer)
    settle(sessionID, session)
  }

  const compactNow = (sessionID: string) => {
    try {
      return Promise.resolve(input.compact(sessionID))
    } catch (error) {
      return Promise.reject(error)
    }
  }

  return {
    observe(event: StepEvent) {
      const properties = (event.properties ?? {}) as Prompted & Started & Ended & { status?: { type?: string } }
      if (event.type === "session.next.prompted") return prompted(properties)
      if (event.type === "session.next.step.started") return started(properties)
      if (event.type === "session.next.step.ended") return ended(properties)
      if (event.type === "session.idle") return idle(properties.sessionID)
      if (event.type === "session.status" && properties.status?.type === "idle") return idle(properties.sessionID)
      if (event.type === "session.next.compaction.started") return compactedElsewhere(properties.sessionID)
      if (event.type !== "session.deleted" || !properties.sessionID) return
      clearTimeout(sessions.get(properties.sessionID)?.timer)
      sessions.delete(properties.sessionID)
    },
    dispose() {
      for (const session of sessions.values()) clearTimeout(session.timer)
      sessions.clear()
    },
  }
}

export const AUTO_COMPACT_CLAIM_MS = 120_000

type ClaimStorage = Pick<Storage, "getItem" | "setItem">

export function claimAutoCompact(storage: ClaimStorage | undefined, owner: string, sessionID: string, now: number) {
  if (!storage) return true
  const key = `tenon.auto-compact.${sessionID}`
  const read = () => {
    const raw = storage.getItem(key)
    const held = raw ? (JSON.parse(raw) as { owner?: string; at?: number }) : undefined
    return held && typeof held.owner === "string" && typeof held.at === "number" ? held : undefined
  }
  try {
    const held = read()
    if (held && held.owner !== owner && now - (held.at ?? 0) < AUTO_COMPACT_CLAIM_MS) return false
    storage.setItem(key, JSON.stringify({ owner, at: now }))
    return read()?.owner === owner
  } catch {
    return true
  }
}

export function releaseAutoCompact(
  storage: Pick<Storage, "getItem" | "removeItem"> | undefined,
  owner: string,
  sessionID: string,
) {
  const key = `tenon.auto-compact.${sessionID}`
  try {
    const raw = storage?.getItem(key)
    if (raw && (JSON.parse(raw) as { owner?: string }).owner === owner) storage?.removeItem(key)
  } catch {
    return
  }
}
