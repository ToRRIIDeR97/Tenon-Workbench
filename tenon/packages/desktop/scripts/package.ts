#!/usr/bin/env bun
import { parseArgs } from "node:util"
import path from "node:path"
import { channelIdentity, packageSteps, parseChannel } from "./channel"

const { values } = parseArgs({ args: Bun.argv.slice(2), options: { channel: { type: "string" } } })
const channel = parseChannel(values.channel)
const identity = channelIdentity(channel)
const steps = packageSteps(channel, process.platform)
const cwd = path.resolve(import.meta.dir, "..")

console.log(`Building ${identity.productName} (${channel}) into ${identity.outputDir}`)
for (const command of steps.commands) {
  const child = Bun.spawn(command, { cwd, env: { ...process.env, ...steps.env }, stdout: "inherit", stderr: "inherit" })
  const code = await child.exited
  if (code !== 0) process.exit(code)
}
