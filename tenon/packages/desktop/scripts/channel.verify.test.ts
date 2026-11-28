import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { channelIdentity, parseChannel } from "./channel"

const desktop = path.resolve(import.meta.dir, "..")
const read = (file: string) => readFileSync(path.join(desktop, file), "utf8")
const hash = (file: string) =>
  createHash("sha256")
    .update(readFileSync(path.join(desktop, file)))
    .digest("hex")

test("AC-16 an unknown or missing channel is dev, and beta keeps its own identity", () => {
  expect(parseChannel(undefined)).toBe("dev")
  expect(parseChannel("nightly")).toBe("dev")
  expect(parseChannel("prod")).toBe("prod")
  expect(channelIdentity("beta").scheme).toBe("tenon-beta")
  expect(channelIdentity("beta").outputDir).toBe("dist/beta")
})

test("AC-16 and AC-18 the builder config and the main process read the shared identity", () => {
  expect(read("electron-builder.config.ts")).toContain("channelIdentity(")
  const constants = read("src/main/constants.ts")
  expect(constants).toContain("channelIdentity(")
  expect(constants).not.toMatch(/DEEP_LINK_SCHEME\s*=\s*"tenon"/)
  expect(read("src/main/index.ts")).not.toMatch(/const APP_IDS: Record<string, string> = \{/)
})

test("AC-19 the dev icon set differs from prod's and the release doc names both builds", () => {
  for (const file of ["icon.ico", "icon.png", "icon.icns"])
    expect(hash(`icons/dev/${file}`)).not.toBe(hash(`icons/prod/${file}`))
  const doc = readFileSync(path.resolve(desktop, "../../../docs/release-operations.md"), "utf8")
  expect(doc).toContain("desktop:build:dev")
  expect(doc).toContain("desktop:build:prod")
})
