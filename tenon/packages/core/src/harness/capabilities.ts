export * as HarnessCapabilities from "./capabilities"

import path from "path"
import { Harness } from "@tenon/schema/harness"
import { isCommandCode } from "./usage"

export interface CapabilitySet {
  readonly askUserLongWait: boolean
  readonly nativeCompact: boolean
  readonly nativeComputerUse: boolean
}

export interface SkillLocationSet {
  readonly global: string[]
  readonly system?: string[]
  readonly project: string[]
}

const DEFAULT_CAPABILITIES: CapabilitySet = {
  askUserLongWait: false,
  nativeCompact: false,
  nativeComputerUse: false,
}

const BUILTIN_CAPABILITIES: Readonly<Record<string, CapabilitySet>> = {
  [Harness.OpenCodeAcp]: {
    askUserLongWait: true,
    nativeCompact: true,
    nativeComputerUse: false,
  },
  [Harness.ClaudeCode]: {
    askUserLongWait: true,
    nativeCompact: true,
    nativeComputerUse: true,
  },
  [Harness.Antigravity]: {
    askUserLongWait: true,
    nativeCompact: false,
    nativeComputerUse: false,
  },
  [Harness.Codex]: {
    askUserLongWait: false,
    nativeCompact: true,
    nativeComputerUse: true,
  },
  [Harness.CodeTonomy]: {
    askUserLongWait: true,
    nativeCompact: true,
    nativeComputerUse: false,
  },
}

export function forInstance(id: string): CapabilitySet {
  return BUILTIN_CAPABILITIES[id] ?? DEFAULT_CAPABILITIES
}

export function nativeCompactIds(): ReadonlySet<string> {
  return new Set(
    Object.entries(BUILTIN_CAPABILITIES)
      .filter(([, caps]) => caps.nativeCompact)
      .map(([id]) => id),
  )
}

const COMMAND_CODE = "command-code"

function commandName(command: string | undefined) {
  if (!command) return ""
  const base = path.win32.basename(command.replace(/\//g, "\\")).toLowerCase()
  return base.replace(/\.(exe|cmd|bat|ps1)$/, "")
}

export function compactCommandIsNoop(harness: { readonly id: string; readonly command?: string }) {
  return harness.id === COMMAND_CODE || commandName(harness.command).startsWith(COMMAND_CODE)
}

export function connectsHttpMcp(harness: { readonly command?: string }, advertised: boolean) {
  return advertised && isCommandCode(harness.command)
}

export function withoutNoopCompact<T extends { readonly name: string }>(
  harness: { readonly id: string; readonly command?: string },
  commands: ReadonlyArray<T>,
): ReadonlyArray<T> {
  if (!compactCommandIsNoop(harness)) return commands
  return commands.filter((command) => command.name.replace(/^\//, "") !== "compact")
}

export function skillLocations(harness: {
  readonly id: string
  readonly driver: string
  readonly command?: string
}): SkillLocationSet | undefined {
  if (harness.driver === Harness.CodexDriver) {
    return {
      global: [".agents/skills", ".codex/skills"],
      system: ["/etc/codex/skills"],
      project: [".agents/skills"],
    }
  }
  if (harness.driver !== Harness.AcpDriver) return undefined
  const command = commandName(harness.command)
  if (harness.id === Harness.OpenCodeAcp || command.startsWith("opencode")) {
    return {
      global: [".config/opencode/skills", ".config/opencode/skill", ".claude/skills", ".agents/skills"],
      project: [".opencode/skills", ".opencode/skill", ".claude/skills", ".agents/skills"],
    }
  }
  if (harness.id === Harness.ClaudeCode || command.startsWith("claude")) {
    return {
      global: [".claude/skills"],
      project: [".claude/skills"],
    }
  }
  if (harness.id === Harness.Antigravity || command === "agy" || command.startsWith("antigravity")) {
    return {
      global: [".gemini/antigravity-cli/skills", ".gemini/antigravity/skills", ".agents/skills", ".gemini/skills"],
      project: [".agents/skills", ".gemini/skills"],
    }
  }
  if (harness.id === Harness.CodeTonomy || command.startsWith("codetonomy")) {
    return {
      global: [".codetonomy/skills", ".agents/skills"],
      project: [".agents/skills"],
    }
  }
  return undefined
}
