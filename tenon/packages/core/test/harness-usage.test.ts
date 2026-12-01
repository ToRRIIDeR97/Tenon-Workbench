import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { HarnessUsage } from "@tenon/core/harness/usage"
import { it } from "./lib/effect"

describe("parseClaudeUsage", () => {
  test("lists known windows in order with labels, clamped percents and ms reset times", () => {
    expect(
      HarnessUsage.parseClaudeUsage({
        seven_day_sonnet: { utilization: 12.5, resets_at: null },
        seven_day: { utilization: 140, resets_at: "2026-11-03T10:00:00.000Z" },
        five_hour: { utilization: -3, resets_at: "2026-10-29T15:30:00+00:00" },
        seven_day_opus: null,
      }),
    ).toEqual([
      { id: "five_hour", label: "5-hour", usedPercent: 0, resetsAt: Date.parse("2026-10-29T15:30:00Z") },
      { id: "seven_day", label: "Weekly", usedPercent: 100, resetsAt: Date.parse("2026-11-03T10:00:00Z") },
      { id: "seven_day_sonnet", label: "Weekly (Sonnet)", usedPercent: 12.5 },
    ])
  })

  test("reports only the known windows and drops other keys, even with the same shape", () => {
    expect(
      HarnessUsage.parseClaudeUsage({
        internal_window: { utilization: 100, resets_at: null },
        seven_day_opus: { utilization: 50, resets_at: "not a date" },
        seven_day_oauth_apps: { utilization: 5, resets_at: null },
        extra_usage: { is_enabled: false, utilization: 10 },
        plan: "max",
      }),
    ).toEqual([{ id: "seven_day_opus", label: "Weekly (Opus)", usedPercent: 50 }])
  })

  test("returns no windows for malformed input and never throws", () => {
    for (const body of [undefined, null, "text", 42, [], [{ utilization: 1 }], { five_hour: { utilization: "9" } }])
      expect(HarnessUsage.parseClaudeUsage(body)).toEqual([])
    expect(HarnessUsage.parseClaudeUsage({ five_hour: { utilization: Number.NaN, resets_at: null } })).toEqual([])
  })
})

describe("parseCodexRateLimits", () => {
  test("reads primary then secondary with window labels, clamping and ms reset times", () => {
    expect(
      HarnessUsage.parseCodexRateLimits({
        rateLimits: {
          secondary: { usedPercent: 120, windowDurationMins: 10080, resetsAt: 1_762_000_000 },
          primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_761_750_000 },
        },
      }),
    ).toEqual([
      { id: "primary", label: "5-hour", usedPercent: 42, resetsAt: 1_761_750_000_000, windowMinutes: 300 },
      { id: "secondary", label: "Weekly", usedPercent: 100, resetsAt: 1_762_000_000_000, windowMinutes: 10080 },
    ])
  })

  test("labels other lengths in days, hours or minutes and falls back to Primary/Secondary", () => {
    expect(
      HarnessUsage.parseCodexRateLimits({
        rateLimits: {
          primary: { usedPercent: -1, windowDurationMins: 90, resetsAt: null },
          secondary: { usedPercent: 3, windowDurationMins: 120 },
        },
      }),
    ).toEqual([
      { id: "primary", label: "90-minute", usedPercent: 0, windowMinutes: 90 },
      { id: "secondary", label: "2-hour", usedPercent: 3, windowMinutes: 120 },
    ])
    expect(
      HarnessUsage.parseCodexRateLimits({
        rateLimits: {
          primary: { usedPercent: 1, windowDurationMins: 1440 },
          secondary: { usedPercent: 2, windowDurationMins: 43200 },
        },
      }).map((window) => window.label),
    ).toEqual(["1-day", "30-day"])
    expect(
      HarnessUsage.parseCodexRateLimits({
        rateLimits: { primary: { usedPercent: 1, windowDurationMins: 1380 } },
      }).map((window) => window.label),
    ).toEqual(["23-hour"])
    expect(
      HarnessUsage.parseCodexRateLimits({
        rateLimits: { primary: { usedPercent: 7, windowDurationMins: null }, secondary: { usedPercent: 8 } },
      }),
    ).toEqual([
      { id: "primary", label: "Primary", usedPercent: 7 },
      { id: "secondary", label: "Secondary", usedPercent: 8 },
    ])
  })

  test("returns no windows for malformed input and never throws", () => {
    for (const body of [
      undefined,
      null,
      "x",
      {},
      { rateLimits: null },
      { rateLimits: [] },
      { rateLimits: { primary: null, secondary: { usedPercent: "5" } } },
    ])
      expect(HarnessUsage.parseCodexRateLimits(body)).toEqual([])
  })
})

describe("readClaudeToken", () => {
  const configDir = async (credentials?: unknown) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-usage-"))
    if (credentials !== undefined) await fs.writeFile(path.join(dir, ".credentials.json"), JSON.stringify(credentials))
    return dir
  }
  const read = (dir: string, now = 1_000) =>
    Effect.runPromise(HarnessUsage.readClaudeToken({ CLAUDE_CONFIG_DIR: dir }, now))

  test("reports a missing file, a missing token, or unreadable JSON as missing", async () => {
    expect(await read(await configDir())).toEqual({ status: "missing" })
    expect(await read(await configDir({ claudeAiOauth: {} }))).toEqual({ status: "missing" })
    const broken = await configDir()
    await fs.writeFile(path.join(broken, ".credentials.json"), "{")
    expect(await read(broken)).toEqual({ status: "missing" })
  })

  test("reports an expired token without returning it", async () => {
    const result = await read(await configDir({ claudeAiOauth: { accessToken: "tok-old", expiresAt: 999 } }))
    expect(result).toEqual({ status: "expired" })
  })

  test("treats an oversized file or a directory at the path as missing", async () => {
    const big = await configDir()
    await fs.writeFile(
      path.join(big, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok-1", padding: "x".repeat(70 * 1024) } }),
    )
    expect(await read(big)).toEqual({ status: "missing" })
    const folder = await configDir()
    await fs.mkdir(path.join(folder, ".credentials.json"))
    expect(await read(folder)).toEqual({ status: "missing" })
  })

  test("returns a valid token", async () => {
    expect(await read(await configDir({ claudeAiOauth: { accessToken: "tok-1", expiresAt: 5_000 } }))).toEqual({
      status: "valid",
      token: "tok-1",
    })
  })
})

describe("readClaudeToken on macOS", () => {
  const home = async (credentials?: unknown) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-usage-mac-"))
    if (credentials !== undefined) {
      await fs.mkdir(path.join(dir, ".claude"))
      await fs.writeFile(path.join(dir, ".claude", ".credentials.json"), JSON.stringify(credentials))
    }
    return dir
  }
  const entry = (accessToken: string, expiresAt: number) =>
    JSON.stringify({ claudeAiOauth: { accessToken, expiresAt } })
  const read = (
    env: Record<string, string | undefined>,
    keychain: (account: string) => Promise<string | undefined>,
    platform: NodeJS.Platform = "darwin",
  ) => Effect.runPromise(HarnessUsage.readClaudeToken(env, 1_000, keychain, platform))

  test("prefers the keychain entry for the user over a stale credentials file", async () => {
    const accounts: string[] = []
    const keychain = async (account: string) => {
      accounts.push(account)
      return entry("tok-live", 5_000)
    }
    const dir = await home({ claudeAiOauth: { accessToken: "tok-old", expiresAt: 999 } })
    expect(await read({ HOME: dir, USER: "me" }, keychain)).toEqual({ status: "valid", token: "tok-live" })
    expect(accounts).toEqual(["me"])
  })

  test("falls back to the file when the keychain has no usable token", async () => {
    const dir = await home({ claudeAiOauth: { accessToken: "tok-file", expiresAt: 5_000 } })
    expect(await read({ HOME: dir, USER: "me" }, async () => undefined)).toEqual({ status: "valid", token: "tok-file" })
    expect(await read({ HOME: dir, USER: "me" }, async () => "not json")).toEqual({
      status: "valid",
      token: "tok-file",
    })
    expect(await read({ HOME: await home(), USER: "me" }, async () => entry("tok-old", 999))).toEqual({
      status: "expired",
    })
  })

  test("skips the keychain off macOS, with CLAUDE_CONFIG_DIR, or without a user name", async () => {
    const accounts: string[] = []
    const keychain = async (account: string) => {
      accounts.push(account)
      return entry("tok-live", 5_000)
    }
    const dir = await home()
    expect(await read({ HOME: dir, USER: "me" }, keychain, "linux")).toEqual({ status: "missing" })
    expect(await read({ HOME: dir, USER: "me", CLAUDE_CONFIG_DIR: dir }, keychain)).toEqual({ status: "missing" })
    expect(await read({ HOME: dir }, keychain)).toEqual({ status: "missing" })
    expect(accounts).toEqual([])
  })
})

describe("fetchClaudeUsage", () => {
  test("sends the token only in the Authorization header and parses the windows", async () => {
    const calls: { url: string; headers: Headers }[] = []
    const request = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), headers: new Headers(init?.headers) })
      return Response.json({ five_hour: { utilization: 20, resets_at: null } })
    }) as typeof fetch
    const result = await Effect.runPromise(HarnessUsage.fetchClaudeUsage("tok-1", request))
    expect(result).toEqual({ status: "available", windows: [{ id: "five_hour", label: "5-hour", usedPercent: 20 }] })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("https://api.anthropic.com/api/oauth/usage")
    expect(calls[0]!.url).not.toContain("tok-1")
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok-1")
    expect(calls[0]!.headers.get("anthropic-beta")).toBe("oauth-2025-04-20")
  })

  test("reports an oversized or non-JSON body from either service as an error", async () => {
    const body = (text: string) => (async () => new Response(text)) as unknown as typeof fetch
    const huge = JSON.stringify({ five_hour: { utilization: 1, resets_at: null }, pad: "x".repeat(300 * 1024) })
    const bad: HarnessUsage.Result = {
      status: "error",
      windows: [],
      reason: "Usage response was too large or not JSON.",
    }
    expect(await Effect.runPromise(HarnessUsage.fetchClaudeUsage("tok-1", body(huge)))).toEqual(bad)
    expect(await Effect.runPromise(HarnessUsage.fetchClaudeUsage("tok-1", body("<html>")))).toEqual(bad)
    expect(await Effect.runPromise(HarnessUsage.fetchCommandCodeUsage("cc-key", body(huge)))).toEqual(bad)
    expect(await Effect.runPromise(HarnessUsage.fetchCommandCodeUsage("cc-key", body("not json")))).toEqual(bad)
  })

  test("maps a rejected token to signed-out and other failures to errors without the token", async () => {
    const status = (code: number) => (async () => new Response("{}", { status: code })) as unknown as typeof fetch
    expect((await Effect.runPromise(HarnessUsage.fetchClaudeUsage("tok-1", status(401)))).status).toBe("signed-out")
    const failed = await Effect.runPromise(HarnessUsage.fetchClaudeUsage("tok-1", status(500)))
    expect(failed).toEqual({ status: "error", windows: [], reason: "Usage request failed (HTTP 500)." })
    const offline = (async () => {
      throw new Error("connect failed tok-1")
    }) as unknown as typeof fetch
    const error = await Effect.runPromise(Effect.flip(HarnessUsage.fetchClaudeUsage("tok-1", offline)))
    expect(error.message).toBe("Could not reach api.anthropic.com.")
  })
})

describe("claudeUsage", () => {
  const run = (input: {
    token: { status: "valid"; token: string } | { status: "missing" | "expired" }
    fetched?: HarnessUsage.Result
    marker: "signed-in" | "signed-out" | "unknown"
  }) => {
    const sent: string[] = []
    return Effect.runPromise(
      HarnessUsage.claudeUsage({
        token: Effect.succeed(input.token),
        fetch: (token) => {
          sent.push(token)
          return Effect.succeed(input.fetched ?? { status: "available", windows: [] })
        },
        signedIn: Effect.succeed(input.marker),
      }),
    ).then((result) => ({ result, sent }))
  }
  const cantRead = HarnessUsage.unsupported("Claude Code keeps its sign-in where the app can't read it.")

  test("uses a valid token and never consults the marker when the provider accepts it", async () => {
    const windows = [{ id: "five_hour", label: "5-hour", usedPercent: 12 }]
    const { result, sent } = await run({
      token: { status: "valid", token: "tok-1" },
      fetched: { status: "available", windows },
      marker: "signed-out",
    })
    expect(result).toEqual({ status: "available", windows })
    expect(sent).toEqual(["tok-1"])
  })

  test("does not call a stale, missing or rejected token signed out while Claude Code is signed in", async () => {
    expect((await run({ token: { status: "expired" }, marker: "signed-in" })).result).toEqual(cantRead)
    expect((await run({ token: { status: "missing" }, marker: "signed-in" })).result).toEqual(cantRead)
    const rejected = await run({
      token: { status: "valid", token: "tok-old" },
      fetched: { status: "signed-out", windows: [], reason: "Claude Code sign-in has expired." },
      marker: "signed-in",
    })
    expect(rejected.result).toEqual(cantRead)
    expect((await run({ token: { status: "expired" }, marker: "signed-in" })).sent).toEqual([])
  })

  test("reports signed out only when nothing shows a sign-in, keeping the provider's reason", async () => {
    expect((await run({ token: { status: "missing" }, marker: "signed-out" })).result).toEqual({
      status: "signed-out",
      windows: [],
      reason: undefined,
    })
    const rejected = await run({
      token: { status: "valid", token: "tok-old" },
      fetched: { status: "signed-out", windows: [], reason: "Claude Code sign-in has expired." },
      marker: "signed-out",
    })
    expect(rejected.result).toEqual({ status: "signed-out", windows: [], reason: "Claude Code sign-in has expired." })
  })

  test("passes other failures through without consulting the marker", async () => {
    const failed: HarnessUsage.Result = { status: "error", windows: [], reason: "Usage request failed (HTTP 500)." }
    expect(
      (await run({ token: { status: "valid", token: "tok-1" }, fetched: failed, marker: "signed-in" })).result,
    ).toEqual(failed)
  })
})

describe("OpenCode Go usage", () => {
  const dataDir = async (auth?: unknown) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-usage-go-"))
    if (auth !== undefined) await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify(auth))
    return dir
  }
  const respond = (status: number, body: unknown, calls: { url: string; headers: Headers }[] = []) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), headers: new Headers(init?.headers) })
      return Response.json(body, { status })
    }) as typeof fetch

  test("reads the 5-hour, weekly and monthly windows with clamped percents and ms reset times", () => {
    expect(
      HarnessUsage.parseOpenCodeGoUsage({
        usage: {
          rolling: { status: "ok", percent: 37, resetsAt: "2026-10-30T08:00:00.000Z" },
          weekly: { status: "ok", percent: 120, resetsAt: 1_793_400_000 },
          monthly: { status: "rate-limited", percent: -5, resetsAt: 1_793_400_000_000 },
        },
      }),
    ).toEqual([
      { id: "five_hour", label: "5-hour", usedPercent: 37, resetsAt: Date.parse("2026-10-30T08:00:00.000Z") },
      { id: "weekly", label: "Weekly", usedPercent: 100, resetsAt: 1_793_400_000_000 },
      { id: "monthly", label: "Monthly", usedPercent: 0, resetsAt: 1_793_400_000_000 },
    ])
  })

  test("leaves out missing windows and returns none for malformed input", () => {
    expect(HarnessUsage.parseOpenCodeGoUsage({ usage: { weekly: { percent: 4 } } })).toEqual([
      { id: "weekly", label: "Weekly", usedPercent: 4 },
    ])
    for (const body of [undefined, null, "x", { usage: [] }, { usage: { rolling: { percent: "5" } } }])
      expect(HarnessUsage.parseOpenCodeGoUsage(body)).toEqual([])
  })

  test("reads only the opencode-go key from auth.json", async () => {
    const read = async (auth?: unknown) => Effect.runPromise(HarnessUsage.readOpenCodeGoKey(await dataDir(auth)))
    expect(await read({ "opencode-go": { type: "api", key: "go-key" }, openrouter: { key: "or" } })).toBe("go-key")
    expect(await read({ openrouter: { type: "api", key: "or" } })).toBeUndefined()
    expect(await read()).toBeUndefined()
  })

  test("sends the key only in the Authorization header and reads the windows", async () => {
    const calls: { url: string; headers: Headers }[] = []
    const result = await Effect.runPromise(
      HarnessUsage.fetchOpenCodeGoUsage("go-key", respond(200, { usage: { rolling: { percent: 10 } } }, calls)),
    )
    expect(result).toEqual({ status: "available", windows: [{ id: "five_hour", label: "5-hour", usedPercent: 10 }] })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("https://opencode.ai/zen/go/v1/usage")
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer go-key")
  })

  test("explains an expired or rejected key, a key without Go, and other failures", async () => {
    const fetchWith = (status: number, body: unknown) =>
      Effect.runPromise(HarnessUsage.fetchOpenCodeGoUsage("go-key", respond(status, body)))
    expect(await fetchWith(401, { error: { code: "api_key_expired", message: "expired" } })).toEqual({
      status: "signed-out",
      windows: [],
      reason: "The OpenCode Go API key has expired. Create a new one in the OpenCode Console.",
    })
    expect((await fetchWith(401, {})).reason).toBe("OpenCode rejected the OpenCode Go API key.")
    expect(await fetchWith(403, {})).toEqual(
      HarnessUsage.unsupported("This OpenCode key has no OpenCode Go subscription."),
    )
    expect(await fetchWith(500, {})).toEqual({
      status: "error",
      windows: [],
      reason: "Usage request failed (HTTP 500).",
    })
  })

  test("reports no plan without a Go key and never calls OpenCode", async () => {
    const calls: { url: string; headers: Headers }[] = []
    const result = await Effect.runPromise(HarnessUsage.openCodeGoUsage(await dataDir({}), respond(200, {}, calls)))
    expect(result).toEqual(HarnessUsage.unsupported("No OpenCode Go key is connected."))
    expect(calls).toHaveLength(0)
  })
})

describe("parseCommandCodeUsage", () => {
  test("reads the 5-hour then weekly window as a clamped share of its cap with ms reset times", () => {
    expect(
      HarnessUsage.parseCommandCodeUsage({
        credits: { monthlyCredits: 10 },
        windowLimits: {
          limited: true,
          weekly: { used: 150, cap: 100, resetAt: 1_762_000_000_000 },
          fiveHour: { used: 5, cap: 20, resetAt: "2026-10-29T15:30:00Z" },
        },
      }),
    ).toEqual([
      { id: "five_hour", label: "5-hour", usedPercent: 25, resetsAt: Date.parse("2026-10-29T15:30:00Z") },
      { id: "weekly", label: "Weekly", usedPercent: 100, resetsAt: 1_762_000_000_000 },
    ])
    expect(
      HarnessUsage.parseCommandCodeUsage({ windowLimits: { fiveHour: { used: -4, cap: 8, resetAt: null } } }),
    ).toEqual([{ id: "five_hour", label: "5-hour", usedPercent: 0 }])
  })

  test("skips windows without a positive cap and plans without window limits", () => {
    expect(
      HarnessUsage.parseCommandCodeUsage({
        windowLimits: { limited: true, fiveHour: { used: 1, resetAt: 5 }, weekly: { used: 1, cap: 0 } },
      }),
    ).toEqual([])
    expect(
      HarnessUsage.parseCommandCodeUsage({ windowLimits: { limited: false, fiveHour: { used: 1, cap: 2 } } }),
    ).toEqual([])
  })

  test("returns no windows for malformed input and never throws", () => {
    for (const body of [
      undefined,
      null,
      "x",
      [],
      { windowLimits: null },
      { windowLimits: [] },
      { windowLimits: { fiveHour: { used: "1", cap: 2 }, weekly: "full" } },
    ])
      expect(HarnessUsage.parseCommandCodeUsage(body)).toEqual([])
  })
})

describe("readCommandCodeKey", () => {
  const home = async (auth?: unknown) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-usage-cmd-"))
    if (auth !== undefined) {
      await fs.mkdir(path.join(dir, ".commandcode"))
      await fs.writeFile(path.join(dir, ".commandcode", "auth.json"), JSON.stringify(auth))
    }
    return dir
  }

  test("finds no key without the variable or an auth file key", async () => {
    expect(await Effect.runPromise(HarnessUsage.readCommandCodeKey({ HOME: await home() }))).toBeUndefined()
    expect(
      await Effect.runPromise(HarnessUsage.readCommandCodeKey({ HOME: await home({ userName: "me" }) })),
    ).toBeUndefined()
  })

  test("treats an oversized auth file or a directory at the path as no key", async () => {
    const big = await home({ apiKey: "file-key", padding: "x".repeat(70 * 1024) })
    expect(await Effect.runPromise(HarnessUsage.readCommandCodeKey({ HOME: big }))).toBeUndefined()
    const folder = await home()
    await fs.mkdir(path.join(folder, ".commandcode", "auth.json"), { recursive: true })
    expect(await Effect.runPromise(HarnessUsage.readCommandCodeKey({ HOME: folder }))).toBeUndefined()
  })

  test("prefers COMMAND_CODE_API_KEY over the auth file, which it falls back to", async () => {
    const dir = await home({ apiKey: "file-key" })
    expect(await Effect.runPromise(HarnessUsage.readCommandCodeKey({ HOME: dir }))).toBe("file-key")
    expect(await Effect.runPromise(HarnessUsage.readCommandCodeKey({ USERPROFILE: dir }))).toBe("file-key")
    expect(
      await Effect.runPromise(HarnessUsage.readCommandCodeKey({ HOME: dir, COMMAND_CODE_API_KEY: " env-key " })),
    ).toBe("env-key")
    expect(await Effect.runPromise(HarnessUsage.readCommandCodeKey({ HOME: dir, COMMAND_CODE_API_KEY: "  " }))).toBe(
      "file-key",
    )
  })
})

describe("fetchCommandCodeUsage", () => {
  test("sends the key only in the Authorization header and reads the organization's windows", async () => {
    const calls: { url: string; headers: Headers }[] = []
    const request = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), headers: new Headers(init?.headers) })
      if (String(url).includes("/alpha/whoami")) return Response.json({ org: { id: "org_1" } })
      return Response.json({ windowLimits: { limited: true, weekly: { used: 3, cap: 12, resetAt: 9 } } })
    }) as typeof fetch
    const result = await Effect.runPromise(HarnessUsage.fetchCommandCodeUsage("cc-key", request))
    expect(result).toEqual({
      status: "available",
      windows: [{ id: "weekly", label: "Weekly", usedPercent: 25, resetsAt: 9 }],
    })
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.commandcode.ai/alpha/whoami?limits=1",
      "https://api.commandcode.ai/alpha/billing/credits?orgId=org_1",
    ])
    for (const call of calls) {
      expect(call.url).not.toContain("cc-key")
      expect(call.headers.get("authorization")).toBe("Bearer cc-key")
    }
  })

  test("reads a personal account without orgId and maps a rejected key to signed-out", async () => {
    const urls: string[] = []
    const personal = (async (url: string | URL | Request) => {
      urls.push(String(url))
      return Response.json(String(url).includes("whoami") ? { user: { userName: "me" } } : {})
    }) as typeof fetch
    expect(await Effect.runPromise(HarnessUsage.fetchCommandCodeUsage("cc-key", personal))).toEqual({
      status: "available",
      windows: [],
    })
    expect(urls[1]).toBe("https://api.commandcode.ai/alpha/billing/credits")
    const rejected = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch
    expect((await Effect.runPromise(HarnessUsage.fetchCommandCodeUsage("cc-key", rejected))).status).toBe("signed-out")
  })

  test("recognizes Command Code commands by the names its package installs", () => {
    for (const command of [
      "command-code",
      "commandcode",
      "cmdc",
      "C:\\Users\\me\\AppData\\Roaming\\npm\\command-code.cmd",
      "/usr/local/lib/node_modules/command-code/dist/index.mjs",
    ])
      expect(HarnessUsage.isCommandCode(command)).toBe(true)
    for (const command of [undefined, "", "cmd", "cmd.exe", "opencode", "claude-agent-acp"])
      expect(HarnessUsage.isCommandCode(command)).toBe(false)
  })
})

describe("usage cache", () => {
  const available = (percent: number): HarnessUsage.Result => ({
    status: "available",
    windows: [{ id: "primary", label: "Primary", usedPercent: percent }],
  })

  it.effect("serves a report from cache for a minute and reads it again afterwards", () =>
    Effect.gen(function* () {
      const cache = HarnessUsage.makeCache()
      let reads = 0
      const source = { instanceID: "codex", read: Effect.sync(() => available(++reads)) }
      const first = yield* cache([source])
      yield* TestClock.adjust("59 seconds")
      expect(yield* cache([source])).toEqual(first)
      expect(reads).toBe(1)
      yield* TestClock.adjust("1 second")
      const fresh = yield* cache([source])
      expect(reads).toBe(2)
      expect(fresh[0]!.windows[0]!.usedPercent).toBe(2)
      expect(fresh[0]!.checkedAt).toBe(first[0]!.checkedAt + 60_000)
    }),
  )

  it.effect("times out one slow harness without holding up the others", () =>
    Effect.gen(function* () {
      const cache = HarnessUsage.makeCache()
      const fiber = yield* cache([
        { instanceID: "slow", read: Effect.never },
        { instanceID: "codex", read: Effect.succeed(available(10)) },
        { instanceID: "claude-code", read: Effect.succeed<HarnessUsage.Result>({ status: "signed-out", windows: [] }) },
      ]).pipe(Effect.forkChild)
      yield* TestClock.adjust("8 seconds")
      expect(yield* Fiber.join(fiber)).toEqual([
        { instanceID: "slow", status: "error", windows: [], reason: "Usage check timed out.", checkedAt: 8_000 },
        { instanceID: "codex", ...available(10), checkedAt: 0 },
        { instanceID: "claude-code", status: "signed-out", windows: [], checkedAt: 0 },
      ])
    }),
  )

  it.effect("turns a failed or crashed read into an error report", () =>
    Effect.gen(function* () {
      const cache = HarnessUsage.makeCache()
      const reports = yield* cache([
        { instanceID: "a", read: Effect.fail(new Error("Codex process failed.")) },
        { instanceID: "b", read: Effect.die("boom") },
      ])
      expect(reports.map((report) => [report.status, report.reason])).toEqual([
        ["error", "Codex process failed."],
        ["error", "Usage check failed."],
      ])
    }),
  )
})

describe("Antigravity usage", () => {
  const body = {
    status: "SUCCESS",
    num_turns: 0,
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: 0.925,
                reset_time: "2026-12-03T08:54:48Z",
              },
              { id: "gemini-5h", window: "5h", remaining_fraction: 1, reset_time: "2026-12-01T10:46:37Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
              { id: "odd", window: "monthly", remaining_fraction: 0.5 },
            ],
          },
        ],
      },
    },
  }

  test("maps the official CLI's /usage groups to windows", () => {
    expect(HarnessUsage.parseAntigravityUsage(body)).toEqual([
      {
        id: "gemini-weekly",
        label: "Weekly (Gemini Models)",
        usedPercent: expect.closeTo(7.5, 5),
        windowMinutes: 10080,
        resetsAt: Date.parse("2026-12-03T08:54:48Z"),
      },
      {
        id: "gemini-5h",
        label: "5-hour (Gemini Models)",
        usedPercent: 0,
        windowMinutes: 300,
        resetsAt: Date.parse("2026-12-01T10:46:37Z"),
      },
      { id: "3p-weekly", label: "Weekly (Claude and GPT models)", usedPercent: 0, windowMinutes: 10080 },
    ])
  })

  test("reports sign-in, failure and API-key output without guessing", () => {
    const run = (stdout: string, exitCode = 0, stderr = "") =>
      HarnessUsage.antigravityUsageResult({ stdout, exitCode, stderr })
    expect(run(JSON.stringify(body)).status).toBe("available")
    expect(run("", 1, "Error: Authentication required").status).toBe("signed-out")
    expect(run("not json").status).toBe("error")
    expect(run(JSON.stringify({ status: "ERROR" }), 1).status).toBe("error")
    expect(run(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: {} } }))).toEqual(
      HarnessUsage.unsupported("Antigravity reports plan limits only for Google sign-ins."),
    )
    expect(HarnessUsage.ANTIGRAVITY_USAGE_ARGS).toEqual(["-p", "/usage", "--output-format", "json"])
  })
})
