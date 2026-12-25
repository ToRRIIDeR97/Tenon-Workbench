export * as HarnessComputerUse from "./computer-use"

import { execFile } from "child_process"
import { existsSync } from "fs"
import path from "path"
import { Harness } from "@tenon/schema/harness"
import { which } from "../util/which"
import type { McpServer } from "./acp"
import { HarnessCapabilities } from "./capabilities"

export function serverFor(harness: Harness.InstanceID, driver: string | undefined): McpServer | undefined {
  if (!driver || HarnessCapabilities.forInstance(harness).nativeComputerUse) return undefined
  return { name: "computer", command: driver, args: ["mcp"], env: [] }
}

export function findDriver(
  bundled = process.env.TENON_CUA_DRIVER_PATH,
  onPath: () => string | null = () => which("cua-driver"),
) {
  return onPath() ?? (bundled && existsSync(bundled) ? bundled : undefined)
}

export function sameFolder(a: string, b: string, api: Pick<typeof path, "resolve" | "sep"> = path) {
  const normal = (value: string) => {
    const resolved = api.resolve(value.replace(/[\\/]+$/, "") || value)
    return api.sep === "\\" ? resolved.toLowerCase() : resolved
  }
  return normal(a) === normal(b)
}

export function inside(
  parent: string,
  folder: string,
  api: Pick<typeof path, "relative" | "isAbsolute" | "sep"> = path,
) {
  const fold = (value: string) => (api.sep === "\\" ? value.toLowerCase() : value)
  const relative = api.relative(fold(parent), fold(folder))
  const leaves = relative === ".." || relative.startsWith(`..${api.sep}`)
  return !!relative && !leaves && !api.isAbsolute(relative)
}

export type Status = {
  installed: boolean
  permissions: "granted" | "missing" | "unknown"
  grants?: { accessibility: boolean; screen: boolean }
  grantCommand?: string
}

export async function status(input: {
  driver: string | undefined
  platform: NodeJS.Platform
  run?: (command: string, args: string[]) => Promise<string>
}): Promise<Status> {
  if (!input.driver) return { installed: false, permissions: "unknown" }
  if (input.platform !== "darwin") return { installed: true, permissions: "granted" }
  const output = await (input.run ?? execute)(input.driver, ["permissions", "status"]).catch(() => "")
  const lines = output.split("\n").map((line) => line.toLowerCase())
  const grant = (name: string) => {
    const line = lines.find((item) => item.includes(name))
    if (!line) return undefined
    return !/\b(not|missing|denied|no|false|off)\b|\u2717|\u274c/.test(line)
  }
  const accessibility = grant("accessibility")
  const screen = grant("screen")
  const grantCommand = `"${input.driver}" permissions grant`
  if (accessibility === undefined || screen === undefined)
    return { installed: true, permissions: "unknown", grantCommand }
  return {
    installed: true,
    permissions: accessibility && screen ? "granted" : "missing",
    grants: { accessibility, screen },
    grantCommand,
  }
}

function execute(command: string, args: string[]) {
  return new Promise<string>((resolve, reject) =>
    execFile(command, args, { timeout: 10_000, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    ),
  )
}
