#!/usr/bin/env bun
import { $ } from "bun"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const targetDir = process.env.CARGO_TARGET_DIR ?? path.join(root, "target")
const manifest = await Bun.file(path.join(root, "Cargo.toml")).text()
const wanted = manifest.match(/^wasm-bindgen = .*"=([^"]+)"/m)?.[1]
const installed = (await $`wasm-bindgen --version`.nothrow().quiet().text()).trim().split(" ")[1]
if (!wanted || installed !== wanted)
  throw new Error(
    `wasm-bindgen ${wanted} is required (found ${installed || "none"}): cargo install wasm-bindgen-cli --version ${wanted} --locked`,
  )

await $`cargo build --release --target wasm32-unknown-unknown --manifest-path ${path.join(root, "Cargo.toml")}`
await $`wasm-bindgen --target web --no-typescript --remove-name-section --remove-producers-section --out-dir ${path.join(root, "pkg")} ${path.join(targetDir, "wasm32-unknown-unknown", "release", "tenon_ui_leptos.wasm")}`
console.log(`built ${path.join(root, "pkg")}`)
