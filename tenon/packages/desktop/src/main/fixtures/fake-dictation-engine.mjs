// Acceptance fixture for P2 (implementations/notes-command-centre): speaks the tenon-dictation
// JSON-lines protocol without audio or models. FAKE_DICTATION_CRASH=1 exits right after "start";
// FAKE_DICTATION_HANG_LOAD=1 never answers a "load"; FAKE_DICTATION_HANG_STOP=1 never answers a "stop".
// A recording sends one "partial" soon after "start"; a "start" with a language makes the final name it.
// FAKE_DICTATION_SPAWN_LOG appends a line per spawn; FAKE_DICTATION_LOAD_MS delays the "load" answer;
// FAKE_DICTATION_NEEDS_LOAD=1 refuses "start" until a model has loaded.
// A "wake" answers "waiting", then "woke" after FAKE_DICTATION_WAKE_MS; FAKE_DICTATION_FAIL_WAKE=1 refuses it.
// A "fed" recording ends with the number of samples its "audio" requests held.
// A "voice" is remembered, and "learn" ends the recording with that print.
import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

if (process.env.FAKE_DICTATION_SPAWN_LOG) appendFileSync(process.env.FAKE_DICTATION_SPAWN_LOG, "spawn\n")

const send = (event) => process.stdout.write(JSON.stringify(event) + "\n")
send({ type: "ready" })
let recording = false
let loaded = false
let language
let fed
let waiting
let print = null
let testing = false
let startRequest
const BANDS = Array.from({ length: 24 }, (_, index) => index / 23)

createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line)
  if (request.type === "load") {
    if (process.env.FAKE_DICTATION_HANG_LOAD === "1") return
    if (process.env.FAKE_DICTATION_FAIL_LOAD === "1")
      return send({ type: "error", id: request.id, code: "load_failed", message: "model load failed" })
    return setTimeout(
      () => {
        loaded = true
        send({ type: "ready" })
      },
      Number(process.env.FAKE_DICTATION_LOAD_MS ?? 0),
    )
  }
  if (request.type === "wake") {
    if (process.env.FAKE_DICTATION_FAIL_WAKE === "1")
      return send({ type: "error", id: request.id, code: "wake_failed", message: "The wake word model did not load" })
    send({ type: "waiting", id: request.id })
    if (!process.env.FAKE_DICTATION_WAKE_MS) return
    waiting = setTimeout(() => {
      recording = true
      language = request.language
      send({ type: "woke", quiet_ms: 320, more: false })
    }, Number(process.env.FAKE_DICTATION_WAKE_MS))
    return
  }
  if (request.type === "start") {
    if (process.env.FAKE_DICTATION_NEEDS_LOAD === "1" && !loaded)
      return send({ type: "error", id: request.id, code: "no_model", message: "No speech model is loaded" })
    recording = true
    startRequest = request.id
    fed = request.fed ? 0 : undefined
    language = request.language
    if (process.env.FAKE_DICTATION_CRASH === "1") process.exit(3)
    send({ type: "level", rms: 0.4 })
    if (process.env.FAKE_DICTATION_DEVICE_LOG)
      appendFileSync(process.env.FAKE_DICTATION_DEVICE_LOG, `start:${request.device ?? "default"}\n`)
    if (process.env.FAKE_DICTATION_DROP === "1")
      return setTimeout(() => {
        if (!recording) return
        recording = false
        send({ type: "device", state: "lost", name: "USB Microphone" })
        send({ type: "final", id: startRequest, text: "words heard so far" })
        if (process.env.FAKE_DICTATION_BACK_MS)
          setTimeout(
            () => send({ type: "device", state: "back", name: "USB Microphone" }),
            Number(process.env.FAKE_DICTATION_BACK_MS),
          )
      }, 30)
    // A live transcript while recording (harness-ux-batch-2, AC-6).
    return setTimeout(() => recording && send({ type: "partial", text: "hello from" }), 20)
  }
  if (request.type === "stop") {
    if (!recording) return send({ type: "error", id: request.id, code: "not_recording", message: "Not recording" })
    recording = false
    if (process.env.FAKE_DICTATION_HANG_STOP === "1") return
    send({
      type: "final",
      id: request.id,
      text: fed !== undefined ? `heard ${fed}` : language ? `hello (${language})` : "hello from the fake engine",
    })
    // A preview that finished after stop (FAKE_DICTATION_LATE_PARTIAL=1): the supervisor must drop it.
    if (process.env.FAKE_DICTATION_LATE_PARTIAL === "1") send({ type: "partial", text: "too late" })
    return
  }
  if (request.type === "audio") {
    if (recording && fed !== undefined) fed += request.samples.length
    return
  }
  if (request.type === "voice") {
    print = request.print ?? null
    return
  }
  if (request.type === "learn") {
    if (!recording) return send({ type: "error", id: request.id, code: "not_recording", message: "Not recording" })
    recording = false
    return send({ type: "learnt", id: request.id, print })
  }
  if (request.type === "cancel") {
    clearTimeout(waiting)
    recording = false
    testing = false
    return
  }
  if (request.type === "devices") {
    if (process.env.FAKE_DICTATION_NO_DEVICES === "1") return send({ type: "devices", id: request.id, devices: [] })
    return send({
      type: "devices",
      id: request.id,
      default: "USB Microphone",
      devices: [
        { id: "usb", name: "USB Microphone", default: true },
        { id: "builtin", name: "Built-in Microphone", default: false },
      ],
    })
  }
  if (request.type === "test") {
    if (process.env.FAKE_DICTATION_DEVICE_LOG)
      appendFileSync(process.env.FAKE_DICTATION_DEVICE_LOG, `test:${request.device ?? "default"}\n`)
    const failure = process.env.FAKE_DICTATION_FAIL_TEST
    if (failure) return send({ type: "error", id: request.id, code: failure, message: `test failed: ${failure}` })
    testing = true
    send({ type: "test", id: request.id, name: "USB Microphone" })
    send({ type: "level", rms: 0.4 })
    send({ type: "bands", values: BANDS })
    return
  }
  if (request.type === "test_stop") {
    testing = false
    return send({ type: "test_stopped", id: request.id })
  }
  send({ type: "error", id: request.id, code: "bad_request", message: `Unknown request ${request.type}` })
})
