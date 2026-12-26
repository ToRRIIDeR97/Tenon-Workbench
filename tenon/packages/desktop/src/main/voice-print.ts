export const VOICE_MODEL = {
  url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
  size: 28281165,
  sha256: "53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b",
}

export const PHRASES_NEEDED = 5
const SAME_VOICE = 0.3
const LONGEST_PRINT = 1_024

export function parsePrint(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > LONGEST_PRINT) return undefined
  return value.every((item) => typeof item === "number" && Number.isFinite(item)) ? value : undefined
}

function unit(print: number[]) {
  const length = Math.hypot(...print)
  return length > 0 ? print.map((value) => value / length) : print
}

export function averagePrint(prints: number[][]) {
  return unit(prints[0]!.map((_, at) => prints.reduce((sum, print) => sum + unit(print)[at]!, 0)))
}

export function sameVoice(known: number[][], next: number[]) {
  if (known.length === 0) return true
  const average = averagePrint(known)
  return unit(next).reduce((sum, value, at) => sum + value * (average[at] ?? 0), 0) >= SAME_VOICE
}
