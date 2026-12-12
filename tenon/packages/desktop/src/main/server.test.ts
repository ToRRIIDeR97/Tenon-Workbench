import { describe, expect, mock, test } from "bun:test"
import { join } from "node:path"

mock.module("electron", () => ({
  default: {},
  net: {},
  protocol: {},
  app: { getPath: () => "", isPackaged: false, on: () => {}, off: () => {} },
  crashReporter: {},
  shell: {},
  utilityProcess: {},
}))
const { codetonomyResourceEnv, createSidecarEnv } = await import("./server")

describe("createSidecarEnv", () => {
  test("adds the bridge env to the server's env without writing it to the base env", () => {
    const base: NodeJS.ProcessEnv = { PATH: "/usr/bin", DEBUG: "1", LD_PRELOAD: "x.so", EMPTY: undefined }
    const bridge = {
      TENON_BROWSER_URL: "http://127.0.0.1:1",
      TENON_BROWSER_TOKEN: "browser-token",
      TENON_MAIL_URL: "http://127.0.0.1:2",
      TENON_MAIL_TOKEN: "mail-token",
    }

    expect(createSidecarEnv(base, bridge, "linux")).toEqual({ PATH: "/usr/bin", ...bridge })
    expect(base).toEqual({ PATH: "/usr/bin", DEBUG: "1", LD_PRELOAD: "x.so", EMPTY: undefined })
  })

  test("points the server at a bundled binary and Windows sandbox when staged", () => {
    const dir = join("/res", "codetonomy")
    const present = new Set([join(dir, "Codetonomy.exe"), join(dir, "sandbox-windows")])
    expect(codetonomyResourceEnv("/res", "win32", (candidate) => present.has(candidate))).toEqual({
      TENON_CODETONOMY_BIN: join(dir, "Codetonomy.exe"),
      TENON_CODETONOMY_WORKER_ROOT: dir,
    })
    // Nothing staged (dev): no env, PATH fallback downstream.
    expect(codetonomyResourceEnv("/res", "win32", () => false)).toEqual({})
    expect(codetonomyResourceEnv(undefined, "win32", () => true)).toEqual({})
    // The sandbox worker root is only advertised on Windows.
    expect(codetonomyResourceEnv("/res", "darwin", (candidate) => candidate === join(dir, "Codetonomy"))).toEqual({
      TENON_CODETONOMY_BIN: join(dir, "Codetonomy"),
    })
  })

  test("keeps LD_PRELOAD outside Linux", () => {
    expect(createSidecarEnv({ LD_PRELOAD: "x.so" }, {}, "darwin")).toEqual({ LD_PRELOAD: "x.so" })
    expect(createSidecarEnv({ LD_PRELOAD: "x.so" }, {}, "win32")).toEqual({ LD_PRELOAD: "x.so" })
  })
})
