#!/usr/bin/env bun
import { Script } from "@tenon/script"
import path from "path"
import { fileURLToPath } from "url"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const dir = path.resolve(__dirname, "..")

process.chdir(dir)

const generated = await import("./generate.ts")

const MODELS_SNAPSHOT_FILE = "models-snapshot.json"

await Bun.build({
  target: "node",
  entrypoints: ["./src/node.ts"],
  outdir: "./dist/node",
  format: "esm",
  sourcemap: "linked",
  external: ["jsonc-parser", "@lydell/node-pty"],
  define: {
    TENON_MODELS_DEV_FILE: JSON.stringify(MODELS_SNAPSHOT_FILE),
    TENON_VERSION: `'${Script.version}'`,
    TENON_CHANNEL: `'${Script.channel}'`,
  },
  files: {
    "tenon-web-ui.gen.ts": "",
  },
})

await Bun.write(path.join("./dist/node", MODELS_SNAPSHOT_FILE), generated.modelsData)

console.log("Build complete")
