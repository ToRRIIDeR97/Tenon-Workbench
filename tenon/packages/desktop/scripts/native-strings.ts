#!/usr/bin/env bun
import { mkdir } from "node:fs/promises"
import { DESKTOP_NATIVE_ENGLISH } from "@tenon/app/i18n/desktop-native"

const target = new URL("../src-tauri/gen/native-en.json", import.meta.url)
await mkdir(new URL(".", target), { recursive: true })
await Bun.write(target, `${JSON.stringify(DESKTOP_NATIVE_ENGLISH, null, 2)}\n`)
console.log(`Wrote ${target.pathname}`)
