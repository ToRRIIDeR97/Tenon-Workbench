import { BrowserWindow, powerMonitor, webContents } from "electron"
import { execFile } from "node:child_process"
import { uptime } from "node:os"
import { join } from "node:path"
import type { ReachCard, ReachPresence } from "@tenon/app"
import { foregroundWindow } from "./foreground"
import {
  createClaims,
  MAC_PRESENCE_SCRIPT,
  macPresence,
  microphoneBusy,
  parseGames,
  shared,
  windowsPresence,
  windowsSurroundings,
  type ScreenPresence,
} from "./presence"
import { hideCard, showCard, setAnswerHandler } from "./widget"
import { mainWindows, showMainWindows } from "./windows"

const GAMES_KEY = "HKCU\\System\\GameConfigStore\\Children"
const MICROPHONE_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone"
const GAMES_FOR_MS = 60_000
const PENDING_FOR_MS = 5 * 60_000
const CARD_CHECK_MS = 1_000
const MAC_CARD_CHECK_MS = 3_000
const LIVE_FOR_MS = 12_000
const PROBE_FRESH_MS = 2_000
const LOCKED_SECONDS = 24 * 60 * 60
export const AWAY_SECONDS = 300

const output = (command: string, args: string[]) =>
  new Promise<string | undefined>((resolve) =>
    execFile(command, args, { windowsHide: true, timeout: 3_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) =>
      resolve(error ? (typeof error.code === "number" && !error.killed ? "" : undefined) : stdout),
    ),
  )

const registry = (args: string[]) =>
  output(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe"), ["query", ...args])

export function createReachService(input: { dictating: () => boolean }) {
  const microphoneListing = shared(PROBE_FRESH_MS, () => registry([MICROPHONE_KEY, "/s"]))
  const claims = createClaims()
  let games: { at: number; known: ReadonlySet<string> } | undefined
  let pending: { sender: number; until: number } | undefined
  let cardRequest = 0
  let owner: number | undefined
  let liveUntil = 0
  let watching: ReturnType<typeof setInterval> | undefined

  const ownMicrophone = () => process.platform === "darwin" && Date.now() < liveUntil

  const focused = () => {
    const win = BrowserWindow.getFocusedWindow()
    return !!win && mainWindows().includes(win)
  }
  const knownGames = async () => {
    if (games && Date.now() - games.at <= GAMES_FOR_MS) return games.known
    const listed = await registry([GAMES_KEY, "/s", "/v", "MatchedExeFullPath"])
    if (listed !== undefined) games = { at: Date.now(), known: parseGames(listed) }
    return games?.known ?? new Set<string>()
  }
  const macSurroundings = shared(PROBE_FRESH_MS, async () =>
    macPresence((await output("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_PRESENCE_SCRIPT])) ?? ""),
  )
  const surroundings = async (): Promise<ScreenPresence & { micBusy: boolean }> => {
    if (process.platform === "win32") {
      const [known, microphone] = await Promise.all([knownGames(), microphoneListing()])
      return windowsSurroundings({
        seen: foregroundWindow(),
        games: known,
        microphone,
        bootedAt: Date.now() - uptime() * 1000,
      })
    }
    if (process.platform === "darwin") return macSurroundings()
    return { screen: "unknown", game: false, micBusy: false }
  }
  const idle = () =>
    powerMonitor.getSystemIdleState(60) === "locked" ? LOCKED_SECONDS : powerMonitor.getSystemIdleTime()
  const target = (id: number | undefined) => {
    const contents = id === undefined ? undefined : webContents.fromId(id)
    return contents && !contents.isDestroyed() ? contents : undefined
  }
  const stopWatching = () => {
    clearInterval(watching)
    watching = undefined
  }
  const clearCard = () => {
    stopWatching()
    hideCard()
  }
  const coversNow = async () => {
    const seen =
      process.platform === "darwin" ? await macSurroundings() : windowsPresence(foregroundWindow(), new Set())
    return seen.screen !== "clear"
  }
  const watch = () => {
    if (watching) return
    let checking = false
    watching = setInterval(
      async () => {
        if (checking) return
        checking = true
        if (await coversNow()) clearCard()
        checking = false
      },
      process.platform === "darwin" ? MAC_CARD_CHECK_MS : CARD_CHECK_MS,
    )
  }

  setAnswerHandler(() => {
    const contents = pending && pending.until > Date.now() ? target(pending.sender) : undefined
    pending = undefined
    if (!contents) return false
    contents.send("reach-answer-key")
    return true
  })

  return {
    idle,
    locked: () => idle() === LOCKED_SECONDS,
    async otherAppUsesMicrophone() {
      const listed = await microphoneListing()
      return listed === undefined || microphoneBusy(listed, Date.now() - uptime() * 1000)
    },
    async microphoneFree(open: boolean) {
      liveUntil = open ? Date.now() + LIVE_FOR_MS : 0
      if (idle() >= AWAY_SECONDS) return false
      if (process.platform === "win32") return !(await this.otherAppUsesMicrophone())
      return open || !(await surroundings()).micBusy
    },
    async presence(): Promise<ReachPresence> {
      const front = focused()
      const around = await surroundings()
      return {
        ...around,
        micBusy: (around.micBusy && !ownMicrophone()) || input.dictating(),
        ...(front ? { screen: "clear" as const, game: false } : {}),
        idleSeconds: idle(),
        focused: front,
      }
    },
    claim: (id: unknown) => typeof id === "string" && id.length <= 200 && claims(id),
    pending(sender: number, waiting: unknown) {
      if (waiting === true) pending = { sender, until: Date.now() + PENDING_FOR_MS }
      else if (pending?.sender === sender) pending = undefined
    },
    async card(sender: number, value: unknown) {
      const request = ++cardRequest
      const card = parseCard(value)
      if (!card) {
        if (owner === sender) clearCard()
        return
      }
      const covered = await coversNow()
      if (request !== cardRequest) return
      if (covered) return clearCard()
      owner = sender
      showCard(card)
      watch()
    },
    cardAction(id: unknown, action: unknown) {
      if (typeof id !== "string" || (action !== "open" && action !== "dismiss" && action !== "listen")) return
      if (action !== "listen") {
        cardRequest += 1
        clearCard()
      }
      if (action === "open") showMainWindows()
      target(owner)?.send("reach-card-action", { id, action })
    },
  }
}

export type ReachService = ReturnType<typeof createReachService>

const PHASES = ["message", "speaking", "listening", "heard", "thinking"] as const

function parseCard(value: unknown): ReachCard | undefined {
  if (!value || typeof value !== "object") return undefined
  const card = value as Record<string, unknown>
  const phase = PHASES.find((item) => item === card.phase)
  if (typeof card.id !== "string" || typeof card.summary !== "string" || !phase) return undefined
  return {
    id: card.id.slice(0, 200),
    summary: card.summary.slice(0, 400),
    phase,
    canListen: card.canListen === true,
    ...(typeof card.heard === "string" ? { heard: card.heard.slice(0, 400) } : {}),
  }
}
