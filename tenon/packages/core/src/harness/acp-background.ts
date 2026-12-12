export * as AcpBackground from "./acp-background"

export type State = "running" | "completed" | "failed" | "stopped"

export interface Outcome {
  readonly state: State
  readonly exit?: number
}

export interface Ended {
  readonly callID: string
  readonly outcome: Outcome
}

export interface Tracker {
  readonly observe: (update: Record<string, unknown>) => ReadonlyArray<Ended>
  readonly claim: (callID: string) => Outcome | undefined
  readonly finish: (callID: string, outcome: Outcome) => ReadonlyArray<Ended>
  readonly active: () => boolean
  readonly close: () => ReadonlyArray<Ended>
}

export interface Owners<Owner> {
  readonly own: (callID: string, owner: Owner) => Ended | undefined
  readonly end: (ended: Ended) => { readonly owner: Owner; readonly ended: Ended } | undefined
}

const EXIT_LIMIT = 500

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export function outcome(exit: { readonly exitCode: number | null; readonly signal: string | null }): Outcome {
  if (exit.signal) return { state: "stopped" }
  if (exit.exitCode === null) return { state: "completed" }
  return { state: exit.exitCode === 0 ? "completed" : "failed", exit: exit.exitCode }
}

export function terminalExit(update: Record<string, unknown>) {
  const meta = isRecord(update._meta) ? update._meta : undefined
  const exit = isRecord(meta?.terminal_exit) ? meta.terminal_exit : undefined
  if (!exit) return undefined
  return {
    exitCode: typeof exit.exit_code === "number" && Number.isFinite(exit.exit_code) ? exit.exit_code : null,
    signal: typeof exit.signal === "string" && exit.signal ? exit.signal : null,
  }
}

export function make(): Tracker {
  const exits = new Map<string, Outcome>()
  const claimed = new Set<string>()
  const finish = (callID: string, ended: Outcome): ReadonlyArray<Ended> => {
    if (exits.has(callID)) return []
    exits.set(callID, ended)
    if (exits.size > EXIT_LIMIT) exits.delete(exits.keys().next().value!)
    if (!claimed.delete(callID)) return []
    return [{ callID, outcome: ended }]
  }
  return {
    observe: (update) => {
      const callID = typeof update.toolCallId === "string" ? update.toolCallId : undefined
      const exit = callID ? terminalExit(update) : undefined
      if (!callID || !exit) return []
      return finish(callID, outcome(exit))
    },
    finish,
    claim: (callID) => {
      const ended = exits.get(callID)
      if (ended) return ended
      claimed.add(callID)
      return undefined
    },
    active: () => claimed.size > 0,
    close: () => {
      const stopped = [...claimed].map((callID) => ({ callID, outcome: { state: "stopped" as const } }))
      claimed.clear()
      return stopped
    },
  }
}

export function owners<Owner>(): Owners<Owner> {
  const known = new Map<string, Owner>()
  const early = new Map<string, Ended>()
  return {
    own: (callID, owner) => {
      const ended = early.get(callID)
      if (ended) {
        early.delete(callID)
        return ended
      }
      known.set(callID, owner)
      return undefined
    },
    end: (ended) => {
      const owner = known.get(ended.callID)
      if (owner === undefined) {
        early.set(ended.callID, ended)
        return undefined
      }
      known.delete(ended.callID)
      return { owner, ended }
    },
  }
}
