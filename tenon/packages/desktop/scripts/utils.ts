import { $ } from "bun"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseChannel } from "./channel"
import { CUA_DRIVER_VERSION, cuaDriverArchive, cuaDriverFolder, cuaDriverFor, cuaDriverURL } from "./cua-driver-release"
import { archiveFolder, archiveName, archiveURL, PLATFORM, VERSION } from "../../core/src/ripgrep/release"

const CLI_VERSION = "0.0.0-next-16350"

export type { Channel } from "./channel"

export function resolveChannel() {
  return parseChannel(Bun.env.TENON_CHANNEL)
}

export const CLI_BINARIES: Array<{ rustTarget: string; package: string; os: string; cpu: string }> = [
  {
    rustTarget: "aarch64-apple-darwin",
    package: "@opencode-ai/cli-darwin-arm64",
    os: "darwin",
    cpu: "arm64",
  },
  {
    rustTarget: "x86_64-apple-darwin",
    package: "@opencode-ai/cli-darwin-x64-baseline",
    os: "darwin",
    cpu: "x64",
  },
  {
    rustTarget: "aarch64-pc-windows-msvc",
    package: "@opencode-ai/cli-windows-arm64",
    os: "win32",
    cpu: "arm64",
  },
  {
    rustTarget: "x86_64-pc-windows-msvc",
    package: "@opencode-ai/cli-windows-x64-baseline",
    os: "win32",
    cpu: "x64",
  },
  {
    rustTarget: "x86_64-unknown-linux-gnu",
    package: "@opencode-ai/cli-linux-x64-baseline",
    os: "linux",
    cpu: "x64",
  },
  {
    rustTarget: "aarch64-unknown-linux-gnu",
    package: "@opencode-ai/cli-linux-arm64",
    os: "linux",
    cpu: "arm64",
  },
]

export const RUST_TARGET = Bun.env.RUST_TARGET

function nativeTarget() {
  const { platform, arch } = process
  if (platform === "darwin") return arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin"
  if (platform === "win32") return arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc"
  if (platform === "linux") return arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu"
  throw new Error(`Unsupported platform: ${platform}/${arch}`)
}

export function getCurrentCli(target = RUST_TARGET ?? nativeTarget()) {
  const binaryConfig = CLI_BINARIES.find((item) => item.rustTarget === target)
  if (!binaryConfig) throw new Error(`CLI configuration not available for target '${target}'`)

  return binaryConfig
}

export async function downloadCliToResources() {
  const cli = getCurrentCli()
  const dest = windowsify("resources/opencode-cli")
  const sentinel = Bun.file("resources/opencode-cli.version")
  const wanted = `${cli.package}@${CLI_VERSION}`
  if (existsSync(dest) && (await sentinel.exists()) && (await sentinel.text()) === wanted) return
  const directory = await mkdtemp(join(tmpdir(), "opencode-cli-"))
  try {
    await $`bun install --no-save --cwd ${directory} ${`${cli.package}@${CLI_VERSION}`} ${`--os=${cli.os}`} ${`--cpu=${cli.cpu}`}`
    await copyFile(
      join(directory, "node_modules", cli.package, "bin", cli.os === "win32" ? "opencode2.exe" : "opencode2"),
      dest,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
  if (process.platform !== "win32") await chmod(dest, 0o755)
  if (process.platform === "win32" && process.env.GITHUB_ACTIONS === "true") {
    await $`pwsh -NoLogo -NoProfile -ExecutionPolicy Bypass -File ../../script/sign-windows.ps1 ${dest}`
  }
  if (process.platform === "darwin") await $`codesign --force --sign - ${dest}`
  await Bun.write(sentinel, wanted)

  console.log(`Copied ${cli.package} to ${dest}`)
}

export async function downloadRipgrepToResources() {
  const cli = getCurrentCli()
  const key = `${cli.cpu}-${cli.os}`
  if (!(key in PLATFORM)) throw new Error(`ripgrep is not available for ${key}`)
  const config = PLATFORM[key as keyof typeof PLATFORM]
  const binary = cli.os === "win32" ? "rg.exe" : "rg"
  const stamp = "resources/ripgrep/.version"
  if ((await readFile(stamp, "utf8").catch(() => "")) === `${VERSION}-${key}`) return

  const response = await fetch(archiveURL(config), { signal: AbortSignal.timeout(120_000) })
  if (!response.ok) throw new Error(`ripgrep download failed (${response.status})`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (createHash("sha256").update(bytes).digest("hex") !== config.sha256)
    throw new Error(`ripgrep checksum mismatch for ${archiveName(config)}`)

  const directory = await mkdtemp(join(tmpdir(), "tenon-ripgrep-"))
  try {
    const archive = join(directory, archiveName(config))
    await writeFile(archive, bytes)
    if (config.extension === "zip")
      await $`powershell -NoProfile -NonInteractive -Command ${`Expand-Archive -LiteralPath '${archive.replaceAll("'", "''")}' -DestinationPath '${directory.replaceAll("'", "''")}' -Force`}`
    else await $`tar -xzf ${archive} -C ${directory}`
    await rm("resources/ripgrep", { recursive: true, force: true })
    await mkdir("resources/ripgrep", { recursive: true })
    await copyFile(join(directory, archiveFolder(config), binary), join("resources/ripgrep", binary))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
  if (cli.os !== "win32") await chmod(join("resources/ripgrep", binary), 0o755)
  await writeFile(stamp, `${VERSION}-${key}`)
  console.log(`Copied ripgrep ${VERSION} (${key}) to resources/ripgrep`)
}

export async function downloadCuaDriverToResources() {
  const cli = getCurrentCli()
  const key = `${cli.cpu}-${cli.os}`
  const config = cuaDriverFor(key)
  if (!config) {
    console.warn(`The Cua Driver isn't bundled for ${key}; computer use there needs the user's own install`)
    return
  }
  const dest = "resources/cua-driver"
  const stamp = join(dest, ".version")
  if ((await readFile(stamp, "utf8").catch(() => "")) === `${CUA_DRIVER_VERSION}-${key}`) return

  const response = await fetch(cuaDriverURL(config), { signal: AbortSignal.timeout(300_000) })
  if (!response.ok) throw new Error(`Cua Driver download failed (${response.status})`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (createHash("sha256").update(bytes).digest("hex") !== config.sha256)
    throw new Error(`Cua Driver checksum mismatch for ${cuaDriverArchive(config)}`)

  const directory = await mkdtemp(join(tmpdir(), "tenon-cua-driver-"))
  try {
    const archive = join(directory, cuaDriverArchive(config))
    await writeFile(archive, bytes)
    if (config.extension === "zip")
      await $`powershell -NoProfile -NonInteractive -Command ${`Expand-Archive -LiteralPath '${archive.replaceAll("'", "''")}' -DestinationPath '${directory.replaceAll("'", "''")}' -Force`}`
    else await $`tar -xzf ${archive} -C ${directory}`
    await rm(dest, { recursive: true, force: true })
    await mkdir(dest, { recursive: true })
    for (const file of config.files)
      await cp(join(directory, cuaDriverFolder(config), file), join(dest, file), {
        recursive: true,
        verbatimSymlinks: true,
      })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
  if (!existsSync(join(dest, config.executable))) throw new Error(`Cua Driver archive has no ${config.executable}`)
  await writeFile(stamp, `${CUA_DRIVER_VERSION}-${key}`)
  console.log(`Copied the Cua Driver ${CUA_DRIVER_VERSION} (${key}) to ${dest}`)
}

export function windowsify(path: string) {
  if (path.endsWith(".exe")) return path
  return `${path}${process.platform === "win32" ? ".exe" : ""}`
}
