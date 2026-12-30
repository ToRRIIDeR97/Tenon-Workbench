export type ForegroundWindow = { state: number; covers: boolean; executable: string }
export type ScreenPresence = { screen: "clear" | "full" | "unknown"; game: boolean }

const NOT_PRESENT = 1
const BUSY = 2
const EXCLUSIVE = 3
const PRESENTING = 4
const CLAIMS = 500
const FILETIME_EPOCH_MS = 11_644_473_600_000

export function parseGames(registry: string): ReadonlySet<string> {
  return new Set(
    registry
      .split(/\r?\n/)
      .flatMap((line) => /^\s*MatchedExeFullPath\s+REG_SZ\s+(.+?)\s*$/.exec(line)?.[1] ?? [])
      .map((file) => file.toLowerCase()),
  )
}

export function microphoneBusy(registry: string, bootedAt = 0) {
  return registry
    .split(/\r?\n(?=HKEY_)/)
    .filter((entry) => !/tenon/i.test(/^\s*HKEY_.*$/m.exec(entry)?.[0] ?? ""))
    .some((entry) => {
      if (!/LastUsedTimeStop\s+REG_QWORD\s+0x0\s*$/m.test(entry)) return false
      const started = /LastUsedTimeStart\s+REG_QWORD\s+(0x[0-9a-f]+)/i.exec(entry)?.[1]
      return !started || Number(BigInt(started) / 10_000n) - FILETIME_EPOCH_MS >= bootedAt
    })
}

export function windowsPresence(seen: ForegroundWindow | undefined, games: ReadonlySet<string>): ScreenPresence {
  if (!seen || seen.state === NOT_PRESENT) return { screen: "unknown", game: false }
  if (seen.state === EXCLUSIVE) return { screen: "full", game: true }
  if (seen.covers) return { screen: "full", game: games.has(seen.executable.toLowerCase()) }
  if (seen.state === BUSY || seen.state === PRESENTING) return { screen: "full", game: false }
  return { screen: "clear", game: false }
}

export function windowsSurroundings(input: {
  seen: ForegroundWindow | undefined
  games: ReadonlySet<string>
  microphone: string | undefined
  bootedAt?: number
}): ScreenPresence & { micBusy: boolean } {
  if (input.microphone === undefined) return { screen: "unknown", game: false, micBusy: true }
  return { ...windowsPresence(input.seen, input.games), micBusy: microphoneBusy(input.microphone, input.bootedAt) }
}

export function macPresence(output: string): ScreenPresence & { micBusy: boolean } {
  const unknown = { screen: "unknown" as const, game: false, micBusy: false }
  try {
    const value = JSON.parse(output) as { full?: unknown; mic?: unknown }
    if (typeof value?.full !== "boolean" || typeof value.mic !== "boolean") return unknown
    return { screen: value.full ? "full" : "clear", game: false, micBusy: value.mic }
  } catch {
    return unknown
  }
}

export function createClaims(limit = CLAIMS) {
  const seen = new Set<string>()
  return (id: string) => {
    if (seen.has(id)) return false
    seen.add(id)
    if (seen.size > limit) seen.delete(seen.values().next().value!)
    return true
  }
}

export function shared<T>(freshFor: number, read: () => Promise<T>, now = Date.now) {
  let last: { at: number; value: Promise<T> } | undefined
  return () => {
    if (!last || now() - last.at >= freshFor) last = { at: now(), value: read() }
    return last.value
  }
}

export const MAC_PRESENCE_SCRIPT = `
ObjC.import("AppKit")
ObjC.import("CoreGraphics")
ObjC.import("AVFoundation")
function run() {
  const front = $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier
  const listed = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || []
  const screens = $.NSScreen.screens
  const sizes = []
  for (let index = 0; index < screens.count; index++) sizes.push(screens.objectAtIndex(index).frame.size)
  const full = listed.some((item) => {
    if (item.kCGWindowOwnerPID !== front || item.kCGWindowLayer !== 0) return false
    const bounds = item.kCGWindowBounds
    return sizes.some((size) => bounds.Width >= size.width && bounds.Height >= size.height)
  })
  const devices = $.AVCaptureDevice.devicesWithMediaType($.AVMediaTypeAudio)
  let mic = false
  for (let index = 0; index < devices.count; index++)
    if (devices.objectAtIndex(index).isInUseByAnotherApplication) mic = true
  return JSON.stringify({ full, mic })
}
`
