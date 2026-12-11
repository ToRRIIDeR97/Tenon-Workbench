export * as HarnessCodeTonomyConfig from "./codetonomy-config"

import { Cause, Effect, Exit } from "effect"
import fs from "fs/promises"
import path from "path"
import { HarnessSetup } from "./setup"

/**
 * Settings -> Models & Credentials bridge (PR B2).
 *
 * Tenon's Default agent connects provider API keys in Settings -> Models
 * (`Credential` rows keyed by integrationID) and harness API keys in the
 * harness setup panel (`harness-credentials.json`). Standalone CodeTonomy
 * instead reads `<CODETONOMY_HOME>/config.json` plus provider keys from the
 * process environment (`apiKeyEnv` per provider).
 *
 * This module synthesizes a valid CodeTonomy v1 `config.json` from those
 * stored keys and writes it, atomically and owner-only, into a Tenon-managed
 * directory (`<data>/codetonomy-home`) that is completely separate from the
 * user's standalone `~/.codetonomy`. Plaintext keys are never written to
 * `config.json`: they travel only in the scoped child-process environment
 * handed to the CodeTonomy harness (`CODETONOMY_HOME` plus one `apiKeyEnv`
 * per configured provider). `CODEX_HOME` is never touched here, and no
 * unrelated `TENON_*`/process env vars are copied across.
 *
 * Subscription/OAuth credentials (e.g. ChatGPT Pro/Plus tokens for `openai`,
 * OpenCode Console OAuth for `opencode`) are not API keys the standalone
 * engine can use, so they are skipped and reported in
 * `skippedSubscriptionProviders` for Settings/diagnostics to surface. When
 * no API-key provider is configured, synthesis yields no config and an empty
 * env, so the harness launch falls back to the user's standalone
 * `~/.codetonomy` untouched.
 */

/** Structural view of a stored credential (`Credential.Info`). Only `type`/`key` are read. */
export interface StoredCredential {
  readonly integrationID: string
  readonly value: { readonly type: string; readonly key?: string }
}

/** One CodeTonomy v1 provider entry. Serialized key order matches CodeTonomy's `ProviderSettings`. */
export interface ProviderSettings {
  readonly id: string
  readonly name: string
  readonly kind: string
  readonly modelId: string
  readonly models: ReadonlyArray<string>
  readonly apiKeyEnv: string
}

/** CodeTonomy `config.json` (version 1). */
export interface Configuration {
  readonly version: 1
  readonly providers: ReadonlyArray<ProviderSettings>
  readonly defaultProvider: string
}

export interface BridgeInput {
  /** Tenon Settings -> Models connections (`Credential.all()`). */
  readonly credentials?: ReadonlyArray<StoredCredential>
  /** Harness setup keys (`<data>/harness-credentials.json`), used as a fallback source. */
  readonly harnessKeys?: HarnessSetup.Keys
  /** Tenon-managed CodeTonomy home directory. */
  readonly homeDir: string
  /** Optional per-provider model lists (Tenon-selected), sanitized to CodeTonomy's rules. */
  readonly models?: Readonly<Record<string, ReadonlyArray<string>>>
  /** Optional default provider; must be configured, else the first configured provider wins. */
  readonly defaultProvider?: string
}

export interface Bridge {
  readonly homeDir: string
  /** Synthesized CodeTonomy configuration, or `undefined` when nothing is configured. */
  readonly config: Configuration | undefined
  /** Scoped launch env: only `CODETONOMY_HOME` and configured providers' key variables. */
  readonly env: Record<string, string>
  /** Provider IDs skipped because their stored credential is subscription/OAuth only. */
  readonly skippedSubscriptionProviders: ReadonlyArray<string>
  /** Provider IDs skipped because CodeTonomy has no built-in kind for them. */
  readonly skippedUnsupportedProviders: ReadonlyArray<string>
}

/** Key order matches CodeTonomy's `PROVIDER_PRESETS` (`config.json` defaults). */
interface Preset {
  readonly id: string
  readonly name: string
  readonly kind: string
  readonly modelID: string
  readonly apiKeyEnv: string
}

const presets: ReadonlyArray<Preset> = [
  { id: "openai", name: "OpenAI", kind: "openai", modelID: "gpt-5.4-mini", apiKeyEnv: "OPENAI_API_KEY" },
  {
    id: "anthropic",
    name: "Anthropic",
    kind: "anthropic",
    modelID: "claude-sonnet-4-6",
    apiKeyEnv: "ANTHROPIC_API_KEY",
  },
  { id: "google", name: "Google Gemini", kind: "google", modelID: "gemini-3.5-flash", apiKeyEnv: "GEMINI_API_KEY" },
  { id: "deepseek", name: "DeepSeek", kind: "deepseek", modelID: "deepseek-v4-flash", apiKeyEnv: "DEEPSEEK_API_KEY" },
  {
    id: "openrouter",
    name: "OpenRouter",
    kind: "openrouter",
    modelID: "~openai/gpt-mini-latest",
    apiKeyEnv: "OPENROUTER_API_KEY",
  },
  { id: "opencode", name: "OpenCode Zen", kind: "opencode", modelID: "kimi-k2.6", apiKeyEnv: "OPENCODE_API_KEY" },
  { id: "opencode-go", name: "OpenCode Go", kind: "opencode-go", modelID: "kimi-k2.6", apiKeyEnv: "OPENCODE_API_KEY" },
]

const presetByID = new Map(presets.map((preset) => [preset.id, preset]))

// Tenon integration aliases that name the same CodeTonomy built-in.
const aliases: Readonly<Record<string, string>> = { gemini: "google" }

// Mirrors CodeTonomy's `SAFE_MODEL` validation (crates/config/src/lib.rs).
const safeModel = /^[A-Za-z0-9~][A-Za-z0-9._:/~-]{0,191}$/
const maxModelsPerProvider = 512

export const fileName = "config.json"
export const managedDirName = "codetonomy-home"

/** The Tenon-managed CodeTonomy home under Tenon's data directory. */
export const homeDirFor = (dataDir: string) => path.join(dataDir, managedDirName)

const canonical = (id: string) => aliases[id.trim().toLowerCase()] ?? id.trim().toLowerCase()

function modelsFor(preset: Preset, override: ReadonlyArray<string> | undefined): { modelID: string; models: string[] } {
  const wanted = [
    ...new Map(
      (override ?? [])
        .filter((model) => typeof model === "string" && safeModel.test(model))
        .map((model) => [model, model]),
    ).values(),
  ].slice(0, maxModelsPerProvider)
  if (wanted.length === 0) return { modelID: preset.modelID, models: [preset.modelID] }
  return { modelID: wanted[0], models: wanted }
}

/**
 * Pure synthesis: stored credentials + harness keys -> CodeTonomy config and scoped env.
 * API-key credentials win over harness setup keys for the same provider; OAuth/subscription
 * credentials and providers without a CodeTonomy built-in kind are reported as skipped.
 */
export function synthesize(input: BridgeInput): Bridge {
  const keys = new Map<string, string>()
  const subscription = new Set<string>()
  const unsupported = new Set<string>()

  for (const stored of Object.values(input.harnessKeys ?? {})) {
    const id = canonical(stored.option)
    if (presetByID.has(id) && stored.key.trim()) keys.set(id, stored.key)
  }

  for (const credential of input.credentials ?? []) {
    const id = canonical(credential.integrationID)
    if (credential.value.type === "key" && credential.value.key?.trim()) {
      if (presetByID.has(id)) keys.set(id, credential.value.key)
      else unsupported.add(id)
    } else if (credential.value.type === "oauth") {
      subscription.add(id)
    }
  }

  // Both `opencode` and `opencode-go` read `OPENCODE_API_KEY`. Tenon already prefers the
  // Go key (`HarnessUsage.openCodeGoKeyFrom`), so env assignment is first-wins in that
  // priority order; both providers stay in config.json (they normally share one key).
  const envPriority = ["opencode-go", "opencode"]

  const providers: ProviderSettings[] = []
  for (const preset of presets) {
    if (!keys.has(preset.id)) continue
    const { modelID, models } = modelsFor(preset, input.models?.[preset.id])
    providers.push({
      id: preset.id,
      name: preset.name,
      kind: preset.kind,
      modelId: modelID,
      models,
      apiKeyEnv: preset.apiKeyEnv,
    })
  }

  const configured = new Set(providers.map((provider) => provider.id))
  const skippedSubscriptionProviders = [...subscription].filter((id) => !configured.has(id)).sort()
  const skippedUnsupportedProviders = [...unsupported].filter((id) => !configured.has(id)).sort()

  if (providers.length === 0) {
    return {
      homeDir: input.homeDir,
      config: undefined,
      env: {},
      skippedSubscriptionProviders,
      skippedUnsupportedProviders,
    }
  }

  const env: Record<string, string> = { CODETONOMY_HOME: input.homeDir }
  const assign = (provider: ProviderSettings) => {
    if (!(provider.apiKeyEnv in env)) env[provider.apiKeyEnv] = keys.get(provider.id)!
  }
  for (const id of envPriority) {
    const provider = providers.find((item) => item.id === id)
    if (provider) assign(provider)
  }
  for (const provider of providers) assign(provider)

  const defaultProvider =
    input.defaultProvider && configured.has(input.defaultProvider) ? input.defaultProvider : providers[0].id

  return {
    homeDir: input.homeDir,
    config: { version: 1, providers, defaultProvider },
    env,
    skippedSubscriptionProviders,
    skippedUnsupportedProviders,
  }
}

export interface WrittenBridge extends Bridge {
  /** Whether `config.json` was (re)written; unchanged content is left in place. */
  readonly wrote: boolean
}

/**
 * Synthesize and persist the managed `config.json` (atomic, owner-only).
 * Never fails: on a write error it logs and returns an empty env so the harness
 * launch falls back to the user's standalone `~/.codetonomy`. With no configured
 * provider it writes nothing and creates no directory.
 */
export const write = (dataDir: string, input: Omit<BridgeInput, "homeDir"> & { readonly homeDir?: string }) =>
  Effect.gen(function* () {
    const homeDir = input.homeDir ?? homeDirFor(dataDir)
    const bridge = synthesize({ ...input, homeDir })
    if (!bridge.config) return { ...bridge, wrote: false } satisfies WrittenBridge

    const file = path.join(homeDir, fileName)
    const text = `${JSON.stringify(bridge.config, null, 2)}\n`
    const existing = yield* Effect.promise(() => fs.readFile(file, "utf8").catch(() => undefined))
    if (existing === text) return { ...bridge, wrote: false } satisfies WrittenBridge

    const exit = yield* Effect.tryPromise({
      try: () => HarnessSetup.writeAtomic(file, text),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.exit)
    if (Exit.isFailure(exit)) {
      const cause = Cause.squash(exit.cause)
      yield* Effect.logWarning("could not write CodeTonomy bridge config; falling back to standalone config", {
        cause: cause instanceof Error ? cause.message : String(cause),
      })
      return { ...bridge, env: {}, wrote: false } satisfies WrittenBridge
    }
    return { ...bridge, wrote: true } satisfies WrittenBridge
  })
