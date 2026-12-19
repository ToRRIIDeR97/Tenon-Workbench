#!/usr/bin/env bun
import { Script } from "@tenon/script"
import { mkdir, rm } from "node:fs/promises"
import path from "path"
import { fileURLToPath } from "url"
import { parseArgs } from "node:util"

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
process.chdir(dir)

const { values } = parseArgs({
  options: {
    target: { type: "string" },
    outfile: { type: "string" },
  },
})

const generated = await import("./generate.ts")
const MODELS_SNAPSHOT_FILE = "models-snapshot.json"
const staging = path.join(dir, "dist", "sidecar")
const windows = (values.target ?? process.platform).includes("windows") || process.platform === "win32"
const outfile = path.resolve(values.outfile ?? path.join(staging, windows ? "tenon-server.exe" : "tenon-server"))

await rm(staging, { recursive: true, force: true })
await mkdir(staging, { recursive: true })
await Bun.write(path.join(staging, MODELS_SNAPSHOT_FILE), generated.modelsData)

const result = await Bun.build({
  entrypoints: ["./src/desktop-sidecar.ts", path.join(staging, MODELS_SNAPSHOT_FILE)],
  compile: {
    outfile,
    ...(values.target ? { target: values.target as Bun.Build.CompileTarget } : {}),
  },
  target: "bun",
  plugins: [
    {
      name: "bundle-ws",
      setup(build) {
        const wrapper = path.join(path.dirname(Bun.resolveSync("ws/package.json", dir)), "wrapper.mjs")
        build.onResolve({ filter: /^@effect\/platform-node-shared\/NodeWS$/ }, () => ({
          path: "node-ws",
          namespace: "tenon-sidecar",
        }))
        build.onLoad({ filter: /^node-ws$/, namespace: "tenon-sidecar" }, () => ({
          contents: `export * from ${JSON.stringify(wrapper)}`,
          loader: "js",
        }))
      },
    },
  ],
  minify: true,
  sourcemap: "none",
  naming: { asset: "[name].[ext]" },
  define: {
    TENON_MODELS_DEV_FILE: JSON.stringify(MODELS_SNAPSHOT_FILE),
    TENON_VERSION: `'${Script.version}'`,
    TENON_CHANNEL: `'${Script.channel}'`,
  },
  files: {
    "tenon-web-ui.gen.ts": "",
  },
})

if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}

console.log(`Built ${outfile}`)
