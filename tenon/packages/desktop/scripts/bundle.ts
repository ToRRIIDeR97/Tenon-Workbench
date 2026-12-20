#!/usr/bin/env bun
import { $ } from "bun"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { cp, mkdir, rm } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { channelIdentity, parseChannel, tauriConfig } from "./channel"
import { buildSidecar, hostTriple } from "./sidecar"

const desktop = path.resolve(import.meta.dir, "..")
const channel = parseChannel(process.env.TENON_CHANNEL)
const identity = channelIdentity(channel)
const version = (await Bun.file(path.join(desktop, "package.json")).json()).version as string

const macIdentity = (() => {
  if (process.platform !== "darwin") return true
  if (process.env.APPLE_SIGNING_IDENTITY) return true
  try {
    return execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" }).includes(
      "Developer ID Application",
    )
  } catch {
    return false
  }
})()

const dictationDir = path.join(
  process.env.CARGO_TARGET_DIR ?? path.join(desktop, "..", "dictation", "target"),
  "release",
)
const dictationEngine = path.join(
  dictationDir,
  process.platform === "win32" ? "tenon-dictation.exe" : "tenon-dictation",
)
await $`bun ${path.join(desktop, "scripts", "build-native.ts")}`

const resource = (relative: string, label: string) => {
  const found = existsSync(path.join(desktop, relative))
  if (!found) console.warn(`${label} not found in ${relative}; the package will not include it`)
  return found
}

const config = tauriConfig(
  channel,
  version,
  {
    dictation: existsSync(dictationEngine) ? dictationEngine : undefined,
    nativeAddon: resource("../native/tenon_native.node", "tenon_native.node"),
    ripgrep: resource("resources/ripgrep", "ripgrep"),
    cuaDriver: resource("resources/cua-driver/.version", "Cua Driver"),
    codetonomy: resource(
      `resources/codetonomy/${process.platform === "win32" ? "Codetonomy.exe" : "Codetonomy"}`,
      "Codetonomy",
    ),
  },
  {
    macIdentity,
    windowsSignScript:
      process.platform === "win32" && process.env.GITHUB_ACTIONS === "true"
        ? path.resolve(desktop, "../../script/sign-windows.ps1")
        : undefined,
  },
)
if (!existsSync(dictationEngine))
  console.warn(`tenon-dictation not found in ${dictationDir}; the package will have no dictation engine`)

const renderer = path.join(desktop, "out", "renderer")
for (const map of new Bun.Glob("**/*.map").scanSync(renderer)) await rm(path.join(renderer, map))

await buildSidecar(hostTriple())
const generated = path.join(desktop, "src-tauri", "gen")
await mkdir(generated, { recursive: true })
const configFile = path.join(generated, `tauri.${channel}.json`)
await Bun.write(configFile, `${JSON.stringify(config, null, 2)}\n`)

const macCache =
  process.platform === "darwin" && process.env.GITHUB_ACTIONS !== "true"
    ? path.join(homedir(), "Library", "Caches", "tenon-workbench")
    : undefined
const targetDir =
  process.env.CARGO_TARGET_DIR ?? (macCache ? path.join(macCache, "target") : path.join(desktop, "src-tauri", "target"))

const tauri = Bun.spawn(["bun", "x", "tauri", "build", "--config", configFile], {
  cwd: desktop,
  env: { ...process.env, TENON_CHANNEL: channel, CARGO_TARGET_DIR: targetDir },
  stdout: "inherit",
  stderr: "inherit",
})
const code = await tauri.exited
if (code !== 0) process.exit(code)

const bundles = path.join(targetDir, "release", "bundle")
const output = path.join(macCache ?? desktop, identity.outputDir)
await rm(output, { recursive: true, force: true })
await cp(bundles, output, { recursive: true })
console.log(`Copied ${identity.productName} bundles to ${output}`)
