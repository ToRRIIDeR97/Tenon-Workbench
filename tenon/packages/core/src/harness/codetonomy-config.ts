export * as HarnessCodeTonomyConfig from "./codetonomy-config"

import { Cause, Effect, Exit } from "effect"
import fs from "fs/promises"
import path from "path"
import { HarnessSetup } from "./setup"

export interface StoredCredential {
  readonly integrationID: string
  readonly value: { readonly type: string; readonly key?: string }
}

export interface ProviderSettings {
  readonly id: string
  readonly name: string
  readonly kind: string
  readonly modelId: string
  readonly models: ReadonlyArray<string>
  readonly apiKeyEnv: string
}

export interface Configuration {
  readonly version: 1
  readonly providers: ReadonlyArray<ProviderSettings>
  readonly defaultProvider: string
}

export interface BridgeInput {
  readonly credentials?: ReadonlyArray<StoredCredential>
  readonly harnessKeys?: HarnessSetup.Keys
  readonly homeDir: string
  readonly models?: Readonly<Record<string, ReadonlyArray<string>>>
  readonly defaultProvider?: string
}

export interface Bridge {
  readonly homeDir: string
  readonly config: Configuration | undefined
  readonly env: Record<string, string>
  readonly skippedSubscriptionProviders: ReadonlyArray<string>
  readonly skippedUnsupportedProviders: ReadonlyArray<string>
}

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

const aliases: Readonly<Record<string, string>> = { gemini: "google" }

const safeModel = /^[A-Za-z0-9~][A-Za-z0-9._:/~-]{0,191}$/
const maxModelsPerProvider = 512

export const fileName = "config.json"
export const managedDirName = "codetonomy-home"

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
  readonly wrote: boolean
}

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
