import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { existsSync } from "fs"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { HarnessCodeTonomyConfig } from "../src/harness/codetonomy-config"
import { harnessEnvironment } from "../src/harness/env"

const key = (integrationID: string, value: string): HarnessCodeTonomyConfig.StoredCredential => ({
  integrationID,
  value: { type: "key", key: value },
})

const oauth = (integrationID: string, secret: string): HarnessCodeTonomyConfig.StoredCredential =>
  // Real OAuth rows also carry access/refresh tokens; the bridge must never read or leak them.
  ({
    integrationID,
    value: { type: "oauth", access: secret, refresh: secret },
  }) as unknown as HarnessCodeTonomyConfig.StoredCredential

const connected = [
  key("openai", "sk-openai-test"),
  key("anthropic", "sk-ant-test"),
  key("google", "google-test-key"),
  key("deepseek", "sk-deepseek-test"),
  key("openrouter", "sk-or-test"),
  key("opencode-go", "opencode-go-test-key"),
]

const homeDir = path.join(os.tmpdir(), "tenon-codetonomy-bridge-test", "codetonomy-home")

describe("CodeTonomy credentials bridge", () => {
  test("maps connected API-key providers into a valid CodeTonomy v1 config and scoped env", () => {
    const bridge = HarnessCodeTonomyConfig.synthesize({ credentials: connected, homeDir })

    expect(bridge.config).toEqual({
      version: 1,
      providers: [
        {
          id: "openai",
          name: "OpenAI",
          kind: "openai",
          modelId: "gpt-5.4-mini",
          models: ["gpt-5.4-mini"],
          apiKeyEnv: "OPENAI_API_KEY",
        },
        {
          id: "anthropic",
          name: "Anthropic",
          kind: "anthropic",
          modelId: "claude-sonnet-4-6",
          models: ["claude-sonnet-4-6"],
          apiKeyEnv: "ANTHROPIC_API_KEY",
        },
        {
          id: "google",
          name: "Google Gemini",
          kind: "google",
          modelId: "gemini-3.5-flash",
          models: ["gemini-3.5-flash"],
          apiKeyEnv: "GEMINI_API_KEY",
        },
        {
          id: "deepseek",
          name: "DeepSeek",
          kind: "deepseek",
          modelId: "deepseek-v4-flash",
          models: ["deepseek-v4-flash"],
          apiKeyEnv: "DEEPSEEK_API_KEY",
        },
        {
          id: "openrouter",
          name: "OpenRouter",
          kind: "openrouter",
          modelId: "~openai/gpt-mini-latest",
          models: ["~openai/gpt-mini-latest"],
          apiKeyEnv: "OPENROUTER_API_KEY",
        },
        {
          id: "opencode-go",
          name: "OpenCode Go",
          kind: "opencode-go",
          modelId: "kimi-k2.6",
          models: ["kimi-k2.6"],
          apiKeyEnv: "OPENCODE_API_KEY",
        },
      ],
      defaultProvider: "openai",
    })
    expect(bridge.env).toEqual({
      CODETONOMY_HOME: homeDir,
      OPENAI_API_KEY: "sk-openai-test",
      ANTHROPIC_API_KEY: "sk-ant-test",
      GEMINI_API_KEY: "google-test-key",
      DEEPSEEK_API_KEY: "sk-deepseek-test",
      OPENROUTER_API_KEY: "sk-or-test",
      OPENCODE_API_KEY: "opencode-go-test-key",
    })
    expect(bridge.skippedSubscriptionProviders).toEqual([])
    expect(bridge.skippedUnsupportedProviders).toEqual([])
  })

  test("never writes plaintext API keys into config.json", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "tenon-codetonomy-bridge-"))
    const written = await Effect.runPromise(HarnessCodeTonomyConfig.write(dataDir, { credentials: connected }))

    expect(written.wrote).toBe(true)
    const file = path.join(dataDir, "codetonomy-home", "config.json")
    const text = await fs.readFile(file, "utf8")
    expect(JSON.parse(text)).toEqual(written.config)
    for (const credential of connected) {
      expect(text).not.toContain(credential.value.key!)
      expect(text).not.toContain("API_KEY:")
    }
    if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o777).toBe(0o600)

    // Unchanged content is not rewritten on the next load.
    const again = await Effect.runPromise(HarnessCodeTonomyConfig.write(dataDir, { credentials: connected }))
    expect(again.wrote).toBe(false)
    expect(again.env).toEqual(written.env)
  })

  test("skips OAuth/subscription credentials and reports them without leaking tokens", () => {
    const bridge = HarnessCodeTonomyConfig.synthesize({
      credentials: [
        oauth("openai", "chatgpt-oauth-secret"),
        oauth("opencode", "opencode-oauth-secret"),
        key("anthropic", "sk-ant-test"),
      ],
      homeDir,
    })

    expect(bridge.skippedSubscriptionProviders).toEqual(["openai", "opencode"])
    expect(bridge.config?.providers.map((provider) => provider.id)).toEqual(["anthropic"])
    expect(bridge.config?.defaultProvider).toBe("anthropic")
    expect(bridge.env).toEqual({ CODETONOMY_HOME: homeDir, ANTHROPIC_API_KEY: "sk-ant-test" })
    expect(JSON.stringify(bridge)).not.toContain("chatgpt-oauth-secret")
    expect(JSON.stringify(bridge)).not.toContain("opencode-oauth-secret")
  })

  test("never injects CODEX_HOME or unrelated TENON_* variables", () => {
    const bridge = HarnessCodeTonomyConfig.synthesize({
      credentials: [...connected, key("groq", "groq-test")],
      homeDir,
    })

    expect(Object.keys(bridge.env)).not.toContain("CODEX_HOME")
    expect(Object.keys(bridge.env).some((name) => name.startsWith("TENON_"))).toBe(false)
    expect(bridge.skippedUnsupportedProviders).toEqual(["groq"])

    // The managed CODETONOMY_HOME wins over the inherited one, and nothing else leaks through.
    const env = harnessEnvironment(bridge.env, {
      PATH: "/usr/bin",
      CODETONOMY_HOME: "/standalone/.codetonomy",
      TENON_SECRET: "leak-me-not",
    })
    expect(env.CODETONOMY_HOME).toBe(homeDir)
    expect(env.TENON_SECRET).toBeUndefined()
    expect(env.OPENAI_API_KEY).toBe("sk-openai-test")
  })

  test("falls back to harness setup keys and prefers connected credentials", () => {
    const bridge = HarnessCodeTonomyConfig.synthesize({
      credentials: [key("openrouter", "sk-or-connected")],
      harnessKeys: {
        "opencode-acp": { option: "openrouter", key: "sk-or-harness" },
        "claude-code": { option: "anthropic", key: "sk-ant-harness" },
      },
      homeDir,
    })

    expect(bridge.config?.providers.map((provider) => provider.id)).toEqual(["anthropic", "openrouter"])
    expect(bridge.env.OPENROUTER_API_KEY).toBe("sk-or-connected")
    expect(bridge.env.ANTHROPIC_API_KEY).toBe("sk-ant-harness")
  })

  test("prefers the OpenCode Go key when both OpenCode providers share OPENCODE_API_KEY", () => {
    const bridge = HarnessCodeTonomyConfig.synthesize({
      credentials: [key("opencode", "zen-key"), key("opencode-go", "go-key")],
      homeDir,
    })

    expect(bridge.env.OPENCODE_API_KEY).toBe("go-key")
    expect(bridge.config?.providers.map((provider) => provider.id)).toEqual(["opencode", "opencode-go"])
  })

  test("honors caller-selected models and default provider, sanitized to CodeTonomy rules", () => {
    const bridge = HarnessCodeTonomyConfig.synthesize({
      credentials: [key("openai", "sk-openai-test"), key("anthropic", "sk-ant-test")],
      models: { openai: ["gpt-5.4-mini", "bad model!", "gpt-5.4-mini"] },
      defaultProvider: "anthropic",
      homeDir,
    })

    const openai = bridge.config?.providers.find((provider) => provider.id === "openai")
    expect(openai?.models).toEqual(["gpt-5.4-mini"])
    expect(openai?.modelId).toBe("gpt-5.4-mini")
    expect(bridge.config?.defaultProvider).toBe("anthropic")
  })

  test("leaves the standalone ~/.codetonomy untouched when no API-key provider is configured", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "tenon-codetonomy-standalone-"))
    const standalone = path.join(root, ".codetonomy", "config.json")
    await fs.mkdir(path.dirname(standalone), { recursive: true })
    await fs.writeFile(standalone, '{"version":1,"providers":[]}\n')
    const dataDir = path.join(root, "data")

    for (const credentials of [[], [oauth("openai", "chatgpt-oauth-secret")]]) {
      const written = await Effect.runPromise(HarnessCodeTonomyConfig.write(dataDir, { credentials }))
      expect(written.config).toBeUndefined()
      expect(written.env).toEqual({})
      expect(written.wrote).toBe(false)
    }

    expect(await fs.readFile(standalone, "utf8")).toBe('{"version":1,"providers":[]}\n')
    expect(existsSync(path.join(dataDir, "codetonomy-home", "config.json"))).toBe(false)
  })
})
