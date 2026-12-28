export const SILENT_AFTER_MS = 8_000
const PAUSE_MS = 1_400
const LONGEST_MS = 60_000
const SPEECH_MS = 250
const FORGET_MS = 600
const FLOOR_WINDOW_MS = 3_000
const LOUDEST_FLOOR = 0.04
const QUIETEST_SPEECH = 0.0005
const UNKNOWN_VOICE_BAR = 0.0015
const OVER_FLOOR = 2.2
const SOFTER_THAN_NAME = 0.1
const LOUDEST_BAR = 0.008

export type ListenState = "listening" | "done" | "silent"

export function createEndpointer(
  startedAt: number,
  options: { silentAfter?: number; now?: number; voice?: number; speaking?: boolean } = {},
) {
  const silentAfter = options.silentAfter ?? SILENT_AFTER_MS
  const quietest = options.voice
    ? Math.max(QUIETEST_SPEECH, Math.min(LOUDEST_BAR, options.voice * SOFTER_THAN_NAME))
    : UNKNOWN_VOICE_BAR
  let recent: { at: number; rms: number }[] = []
  let last = options.now ?? startedAt
  let voiced = 0
  let heardAt = options.speaking ? startedAt : undefined
  let speaking = options.speaking === true
  return {
    level(rms: number, at: number, other = false): ListenState {
      const step = Math.min(FORGET_MS, Math.max(0, at - last))
      last = at
      recent = [...recent.filter((item) => at - item.at <= FLOOR_WINDOW_MS), { at, rms }]
      const floor = Math.min(LOUDEST_FLOOR, ...recent.map((item) => item.rms))
      if (!other && rms > Math.max(quietest, floor * OVER_FLOOR)) {
        voiced += step
        heardAt = at
        if (voiced >= SPEECH_MS) speaking = true
      } else if (!speaking && heardAt !== undefined && at - heardAt > FORGET_MS) voiced = 0
      if (at - startedAt >= LONGEST_MS) return speaking ? "done" : "silent"
      if (speaking) return at - heardAt! >= PAUSE_MS ? "done" : "listening"
      return at - startedAt >= silentAfter ? "silent" : "listening"
    },
  }
}
