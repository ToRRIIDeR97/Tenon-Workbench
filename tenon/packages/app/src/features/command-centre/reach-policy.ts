import type { ReachPresence } from "@/context/platform"

export type Presence = ReachPresence
export type Urgency = "info" | "attention" | "error"
export type Reach = {
  when: "now" | "held"
  surface: "app" | "card" | "badge"
  sound: boolean
  speak: boolean
  listen: "no" | "auto" | "key"
}

export const AWAY_SECONDS = 300
export const TIDY_AFTER_SECONDS = 1_800
export const DAILY_LIMIT = 6
const QUIET_FROM = 21
const QUIET_UNTIL = 8
const BRIEF_UNTIL = 17
const WRAP_FROM = 18
const USED_WITHIN_MS = 14 * 86_400_000

export const asksQuestion = (text: string) => /\?["'”’)\]]*$/.test(text.trim())

export const isAway = (presence: Pick<Presence, "idleSeconds">) => presence.idleSeconds >= AWAY_SECONDS

export const canCarryOn = (presence: Presence) => presence.focused && !presence.micBusy && !isAway(presence)

const quietHour = (hour: number) => hour >= QUIET_FROM || hour < QUIET_UNTIL

export function decideReach(input: {
  message: { urgency: Urgency; asks: boolean; brief: boolean }
  presence: Presence
  hour: number
  sentToday: number
  voice: boolean
}): Reach {
  const { message, presence, voice } = input
  const badge: Reach = { when: "now", surface: "badge", sound: false, speak: false, listen: "no" }
  if (quietHour(input.hour) || input.sentToday >= DAILY_LIMIT) return badge
  if (isAway(presence)) return { ...badge, when: "held" }
  const gaming = presence.screen === "full" && presence.game
  if (presence.micBusy && !gaming) return { ...badge, when: "held" }
  if (presence.micBusy) return { ...badge, sound: true, listen: voice && message.asks ? "key" : "no" }
  const listen = voice && message.asks ? "auto" : "no"
  if (presence.screen !== "clear") return { ...badge, sound: true, speak: voice, listen }
  const speak = voice && (message.asks || message.brief)
  if (presence.focused)
    return { ...badge, surface: "app", sound: message.asks || message.urgency === "error", speak, listen }
  return { ...badge, surface: "card", sound: true, speak, listen }
}

const WEIGHT = { attention: 2, error: 1, info: 0 }

export function combineHeld<T extends { urgency: Urgency; at: number }>(held: ReadonlyArray<T>) {
  const [first, ...rest] = held.toSorted(
    (left, right) => WEIGHT[right.urgency] - WEIGHT[left.urgency] || right.at - left.at,
  )
  return first ? { first, rest: rest.length } : undefined
}

export function dayKey(at: number) {
  const date = new Date(at)
  const two = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
}

export function rhythmDue(input: {
  now: number
  idleSeconds: number
  usedAt?: number
  briefedOn?: string
  wrappedOn?: string
}): "brief" | "wrap" | undefined {
  if (input.usedAt === undefined || input.now - input.usedAt > USED_WITHIN_MS) return undefined
  if (input.idleSeconds >= AWAY_SECONDS) return undefined
  const today = dayKey(input.now)
  const hour = new Date(input.now).getHours()
  if (hour >= QUIET_UNTIL && hour < BRIEF_UNTIL) return input.briefedOn === today ? undefined : "brief"
  if (hour >= WRAP_FROM && hour < QUIET_FROM) return input.wrappedOn === today ? undefined : "wrap"
  return undefined
}

export function tidyDue(input: {
  now: number
  idleSeconds: number
  working: boolean
  askedAt?: number
  tidiedAt?: number
  lastTidyAt?: number
}) {
  if (input.working || input.askedAt === undefined || input.idleSeconds < TIDY_AFTER_SECONDS) return false
  const wentAwayAt = input.now - input.idleSeconds * 1_000
  if (input.lastTidyAt !== undefined && input.lastTidyAt >= wentAwayAt) return false
  return input.tidiedAt === undefined || input.askedAt > input.tidiedAt
}
