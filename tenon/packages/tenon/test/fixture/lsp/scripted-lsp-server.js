const fs = require("node:fs")

const [script, log] = process.argv.slice(2)
const plan = JSON.parse(fs.readFileSync(script, "utf8"))
const counts = {}
let requests = 0
let input = Buffer.alloc(0)

function send(message) {
  const body = JSON.stringify({ jsonrpc: "2.0", ...message })
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

function fill(value, params) {
  if (value === "$URI") return params?.textDocument?.uri ?? null
  if (value === "$VERSION") return params?.textDocument?.version ?? null
  if (Array.isArray(value)) return value.map((item) => fill(item, params))
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, params)]))
}

function handle({ jsonrpc, id, ...message }) {
  if (message.method === "initialize") message.params.processId = typeof message.params.processId
  fs.appendFileSync(log, JSON.stringify(message) + "\n")
  if (message.method === undefined) return
  for (const next of plan.after[message.method] ?? []) {
    const filled = fill(next, message.params)
    send(next.id === undefined ? filled : { ...filled, id: ++requests })
  }
  if (id === undefined) return
  const answers = plan.answers[message.method]
  if (!answers) return send({ id, error: { code: -32601, message: "Unknown" } })
  const count = (counts[message.method] = (counts[message.method] ?? 0) + 1)
  send({ id, ...fill(answers[(count - 1) % answers.length], message.params) })
}

process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk])
  for (;;) {
    const end = input.indexOf("\r\n\r\n")
    if (end < 0) return
    const size = Number(/Content-Length: (\d+)/.exec(input.subarray(0, end).toString())[1])
    if (input.length < end + 4 + size) return
    const body = input.subarray(end + 4, end + 4 + size).toString()
    input = input.subarray(end + 4 + size)
    handle(JSON.parse(body))
  }
})
process.stdin.on("end", () => process.exit(0))
