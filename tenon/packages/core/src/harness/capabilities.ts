export * as HarnessCapabilities from "./capabilities"

import path from "path"
import { Harness } from "@tenon/schema/harness"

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
    nativeCompact: false,
    nativeComputerUse: true,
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

function commandName(command: string | undefined) {
  if (!command) return ""
  const base = path.win32.basename(command.replace(/\//g, "\\")).toLowerCase()
  return base.replace(/\.(exe|cmd|bat|ps1)$/, "")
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
      global: [".gemini/antigravity-cli/skills", ".agents/skills", ".gemini/skills"],
      project: [".agents/skills", ".gemini/skills"],
    }
  }
  return undefined
}
