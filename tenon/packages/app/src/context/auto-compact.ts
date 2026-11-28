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

type Started = {
  sessionID?: string
  harnessInstanceID?: string
  harnessModel?: { id?: string }
  model?: { providerID?: string; modelID?: string }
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
  const model =
    step.harnessModel?.id ??
    (step.model?.providerID && step.model.modelID ? `${step.model.providerID}/${step.model.modelID}` : undefined)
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
  phase: "ready" | "compacting" | "settled"
}

export function createAutoCompactTracker(input: {
  limitFor: (harness: string, model: string | undefined) => AutoCompactLimit | undefined
  compact: (sessionID: string) => Promise<void>
  onError?: (sessionID: string, error: unknown) => void
}) {
  const sessions = new Map<string, SessionState>()
  const state = (sessionID: string) => {
    const current = sessions.get(sessionID)
    if (current) return current
    const created: SessionState = { phase: "ready" }
    sessions.set(sessionID, created)
    return created
  }

  const started = (properties: Started) => {
    if (!properties.sessionID) return
    const session = state(properties.sessionID)
    session.target = stepTarget(properties)
    if (session.phase === "settled") session.phase = "ready"
  }

  const ended = (properties: Ended) => {
    const sessionID = properties.sessionID
    if (!sessionID || properties.finish === "tool-calls") return
    const session = sessions.get(sessionID)
    if (!session?.target || session.phase !== "ready") return
    const limit = input.limitFor(session.target.harness, session.target.model)
    if (!autoCompactDue(limit, stepUsage(properties))) return
    session.phase = "compacting"
    const settle = () => {
      session.phase = "settled"
    }
    compactNow(sessionID).then(settle, (error: unknown) => {
      settle()
      input.onError?.(sessionID, error)
    })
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
      const properties = (event.properties ?? {}) as Started & Ended
      if (event.type === "session.next.step.started") return started(properties)
      if (event.type === "session.next.step.ended") return ended(properties)
      if (event.type === "session.deleted" && properties.sessionID) sessions.delete(properties.sessionID)
    },
  }
}
