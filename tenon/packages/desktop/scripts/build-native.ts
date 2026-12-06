#!/usr/bin/env bun
import { $ } from "bun"
import path from "node:path"

const nativeDir = path.resolve(import.meta.dir, "..", "..", "native")
const targetDir = process.env.CARGO_TARGET_DIR ?? path.join(nativeDir, "target")
const library =
  {
    win32: "tenon_native.dll",
    darwin: "libtenon_native.dylib",
  }[process.platform as string] ?? "libtenon_native.so"

await $`cargo build --release --manifest-path ${path.join(nativeDir, "Cargo.toml")}`
await Bun.write(path.join(nativeDir, "tenon_native.node"), Bun.file(path.join(targetDir, "release", library)))
console.log(`built ${path.join(nativeDir, "tenon_native.node")}`)
