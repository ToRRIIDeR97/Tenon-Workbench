import { execFileSync } from "node:child_process"
import path from "node:path"

const desktop = path.resolve(import.meta.dir, "..")

export function hostTriple() {
  const output = execFileSync("rustc", ["-vV"], { encoding: "utf8" })
  const triple = output.match(/^host:\s*(\S+)/m)?.[1]
  if (!triple) throw new Error("rustc -vV did not report a host triple")
  return triple
}

export function sidecarPath(triple: string) {
  const suffix = triple.includes("windows") ? ".exe" : ""
  return path.join(desktop, "src-tauri", "binaries", `tenon-server-${triple}${suffix}`)
}

export async function buildSidecar(triple: string) {
  const outfile = sidecarPath(triple)
  const child = Bun.spawn(["bun", "script/desktop-sidecar.ts", "--outfile", outfile], {
    cwd: path.resolve(desktop, "..", "tenon"),
    stdout: "inherit",
    stderr: "inherit",
  })
  const code = await child.exited
  if (code !== 0) throw new Error(`The server sidecar build failed with exit code ${code}`)
  return outfile
}

if (import.meta.main) console.log(`Built ${await buildSidecar(hostTriple())}`)
