#!/usr/bin/env bun
import fs from "node:fs"
import path from "node:path"

const file = process.argv[2]
const rules = JSON.parse(fs.readFileSync(file, "utf8")).rules
const log = path.join(path.dirname(file), "log-" + path.basename(file))
const record = (value) => fs.appendFileSync(log, JSON.stringify(value) + "\n")
const hidden = process.env.TENON_SERVER_PASSWORD !== undefined

record({ cwd: process.cwd(), args: process.argv.slice(3), given: process.env.GIVEN ?? null, hidden })
console.error("ready")
let rest = ""
for await (const chunk of process.stdin) {
  rest += chunk
  const lines = rest.split("\n")
  rest = lines.pop()
  for (const line of lines) {
    const message = JSON.parse(line)
    record(message)
    const key = "rpc:" + (message.method ?? "reply")
    const rule = rules.find((rule) => rule.on === key && (rule.times ?? 1) > 0)
    if (!rule) continue
    if (rule.times) rule.times--
    if (rule.delay) await Bun.sleep(rule.delay)
    for (const item of rule.lines ?? [])
      fs.writeSync(1, item.replaceAll("$ID", JSON.stringify(message.id ?? null)) + "\n")
    if (rule.exit) process.exit(0)
  }
}
record("ended")
