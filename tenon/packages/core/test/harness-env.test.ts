import { describe, expect, test } from "bun:test"
import { harnessEnvironment } from "../src/harness/env"

const noPreload = ""

describe("harnessEnvironment", () => {
  test("passes only the launch allowlist from the app environment", () => {
    const env = harnessEnvironment(
      {},
      {
        PATH: "/usr/bin:/bin",
        HOME: "/home/me",
        TMPDIR: "/tmp",
        TERM: "xterm-256color",
        XDG_CONFIG_HOME: "/home/me/.config",
        SECRET_TOKEN: "s3cret",
        TENON_PROVIDER_KEY: "key",
      },
      noPreload,
    )
    expect(env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/home/me",
      TMPDIR: "/tmp",
      TERM: "xterm-256color",
      XDG_CONFIG_HOME: "/home/me/.config",
    })
  })

  test("merges user-configured env and drops empty values", () => {
    const env = harnessEnvironment(
      { ACME_KEY: "configured", LANG: "" },
      { PATH: "/usr/bin", LANG: "en_US.UTF-8" },
      noPreload,
    )
    expect(env).toEqual({ PATH: "/usr/bin", LANG: "en_US.UTF-8", ACME_KEY: "configured" })
  })

  test("passes Windows folders and machine facts, which are not secrets", () => {
    const windows = {
      TEMP: "C:\\Users\\me\\Temp",
      TMP: "C:\\Users\\me\\Temp",
      HOMEDRIVE: "C:",
      HOMEPATH: "\\Users\\me",
      ProgramData: "C:\\ProgramData",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      ProgramW6432: "C:\\Program Files",
      PROCESSOR_ARCHITECTURE: "AMD64",
      NUMBER_OF_PROCESSORS: "8",
      WINDIR: "C:\\Windows",
    }
    expect(harnessEnvironment({}, { ...windows, SECRET: "x" }, noPreload)).toEqual(windows)
  })

  test("passes the user name keychain-backed sign-ins look up", () => {
    const env = harnessEnvironment(
      {},
      { PATH: "/usr/bin", USER: "me", LOGNAME: "me", USERNAME: "me", SECRET: "x" },
      noPreload,
    )
    expect(env).toEqual({ PATH: "/usr/bin", USER: "me", LOGNAME: "me", USERNAME: "me" })
  })
})
