import { execFile } from "node:child_process"
import path from "node:path"
import { promisify } from "node:util"

export const windowsTool = (env: Readonly<Record<string, string | undefined>>, name: "icacls.exe" | "whoami.exe") =>
  path.win32.join(env.SystemRoot ?? env.windir ?? "C:\\Windows", "System32", name)

export const parseWhoami = (stdout: string) => {
  const match = /^"(.+)","(S-1-[\d-]+)"$/.exec(stdout.trim())
  if (!match) return undefined
  return { name: match[1]!, sid: match[2]! }
}

export const privateAccessSteps = (file: string, sid: string) => [
  [file, "/reset"],
  [file, "/inheritance:r", "/grant:r", `*${sid}:F`],
]

export const currentWindowsAccount = async () => {
  const { stdout } = await promisify(execFile)(windowsTool(process.env, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    windowsHide: true,
  })
  const account = parseWhoami(stdout)
  if (!account) throw new Error("Could not read the signed-in Windows account")
  return account
}

export async function restrictToCurrentUser(file: string) {
  if (process.platform !== "win32") return
  const account = await currentWindowsAccount()
  for (const args of privateAccessSteps(file, account.sid))
    await promisify(execFile)(windowsTool(process.env, "icacls.exe"), args, { windowsHide: true })
}
