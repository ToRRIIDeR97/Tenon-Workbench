import { writeFileSync } from "node:fs"

const args = process.argv.slice(2)
const output = args[args.indexOf("-o") + 1]
const text = args.at(-1)
if (process.env.FAKE_SPEECH_HANG === "1") setInterval(() => undefined, 1_000)
else {
  writeFileSync(output, JSON.stringify({ text, offline: process.env.HF_HUB_OFFLINE }))
  if (process.env.FAKE_SPEECH_FAIL === "1") process.exit(3)
}
