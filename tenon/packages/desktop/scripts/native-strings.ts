#!/usr/bin/env bun
import { mkdir } from "node:fs/promises"
import { DESKTOP_MENU, desktopMenuVisible } from "@tenon/app/desktop-menu"
import { DESKTOP_NATIVE_ENGLISH } from "@tenon/app/i18n/desktop-native"

const dir = new URL("../src-tauri/gen/", import.meta.url)
await mkdir(dir, { recursive: true })
const menu = DESKTOP_MENU.filter((entry) => desktopMenuVisible(entry, "macos")).map((entry) => ({
  ...entry,
  items: entry.items?.filter((item) => desktopMenuVisible(item, "macos")),
}))
await Bun.write(new URL("native-en.json", dir), `${JSON.stringify(DESKTOP_NATIVE_ENGLISH, null, 2)}\n`)
await Bun.write(new URL("desktop-menu.json", dir), `${JSON.stringify(menu, null, 2)}\n`)
console.log(`Wrote ${dir.pathname}`)
