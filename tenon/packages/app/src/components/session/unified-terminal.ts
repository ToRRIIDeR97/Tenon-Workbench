import type { ToolPart } from "@opencode-ai/sdk/v2"
import {
  commandExit,
  commandOutput,
  commandTitle,
  isTerminalTask,
  lastOutputLine,
  taskSections,
  taskStatus,
  terminalID,
  type BackgroundTask,
  type TaskStatus,
} from "./background-tasks"

export const COMMANDS_TAB_ID = "__commands__"

export type CommandSourceKind = "tenon" | "harness"

export interface UnifiedCommand {
  readonly id: string
  readonly title: string
  readonly status: TaskStatus
  readonly exitCode?: number
  readonly ptyID?: string
  readonly livePty: boolean
  readonly isTerminalTask: boolean
  readonly source: CommandSourceKind
  readonly sourceLabel: string
  readonly output: string
  readonly lastLine?: string
  readonly task: BackgroundTask
}

export type TerminalOpenTarget =
  | { readonly kind: "pty"; readonly ptyID: string }
  | { readonly kind: "command"; readonly partID: string }

export function commandSource(
  task: Pick<BackgroundTask, "part" | "harness">,
  harnessName?: (id: string) => string | undefined,
): { readonly kind: CommandSourceKind; readonly label: string } {
  if (isTerminalTask(task.part)) return { kind: "tenon", label: "Tenon" }
  if (task.harness) {
    const named = harnessName?.(task.harness)?.trim()
    return { kind: "harness", label: named || task.harness }
  }
  if (task.part.tool === "acp_execute" || task.part.tool === "command_execution")
    return { kind: "harness", label: "Harness" }
  return { kind: "tenon", label: "Tenon" }
}

export function terminalOpenTarget(part: ToolPart, live?: ReadonlySet<string>): TerminalOpenTarget {
  const id = terminalID(part)
  if (id && live?.has(id)) return { kind: "pty", ptyID: id }
  return { kind: "command", partID: part.id }
}

export function unifiedCommands(
  tasks: readonly BackgroundTask[],
  live?: ReadonlySet<string>,
  options?: {
    readonly harnessName?: (id: string) => string | undefined
    readonly ptyOutput?: (id: string) => string | undefined
    readonly fallbackTitle?: string
  },
): UnifiedCommand[] {
  const sections = taskSections(tasks, "command", live)
  const ordered = [...sections.running, ...sections.finished]
  return ordered.map((task) => {
    const ptyID = terminalID(task.part)
    const livePty = !!(ptyID && live?.has(ptyID))
    const source = commandSource(task, options?.harnessName)
    const rawOutput = commandOutput(task.part, options?.ptyOutput)
    const startedOnly = isTerminalTask(task.part) && task.part.state.status !== "error"
    const output = startedOnly && !options?.ptyOutput?.(ptyID ?? "") ? "" : rawOutput
    return {
      id: task.part.id,
      title: commandTitle(task.part) ?? options?.fallbackTitle ?? "Command",
      status: taskStatus(task.part, live),
      exitCode: commandExit(task.part),
      ...(ptyID ? { ptyID } : {}),
      livePty,
      isTerminalTask: isTerminalTask(task.part),
      source: source.kind,
      sourceLabel: source.label,
      output,
      lastLine: lastOutputLine(output),
      task,
    }
  })
}

export function resolveSelectedCommand(
  commands: readonly UnifiedCommand[],
  selectedID: string | undefined,
): UnifiedCommand | undefined {
  if (commands.length === 0) return undefined
  if (selectedID) {
    const found = commands.find((item) => item.id === selectedID)
    if (found) return found
  }
  return commands.find((item) => item.status === "running") ?? commands[0]
}

export type TerminalItem =
  | {
      readonly key: string
      readonly kind: "pty"
      readonly ptyID: string
      readonly title: string
      readonly running: true
      readonly source: "shell"
    }
  | {
      readonly key: string
      readonly kind: "command"
      readonly command: UnifiedCommand
      readonly ptyID?: string
      readonly title: string
      readonly running: boolean
      readonly source: "agent"
    }

export function terminalSections(
  ptys: ReadonlyArray<{ readonly id: string; readonly label: string }>,
  commands: readonly UnifiedCommand[],
): { readonly shells: TerminalItem[]; readonly running: TerminalItem[]; readonly finished: TerminalItem[] } {
  const claimedPtys = new Set(commands.flatMap((item) => (item.livePty && item.ptyID ? [item.ptyID] : [])))
  const agent = commands.map(
    (command): TerminalItem => ({
      key: `cmd:${command.id}`,
      kind: "command",
      command,
      ...(command.livePty && command.ptyID ? { ptyID: command.ptyID } : {}),
      title: command.title,
      running: command.status === "running",
      source: "agent",
    }),
  )
  return {
    shells: ptys
      .filter((pty) => !claimedPtys.has(pty.id))
      .map((pty) => ({
        key: `pty:${pty.id}`,
        kind: "pty",
        ptyID: pty.id,
        title: pty.label,
        running: true,
        source: "shell",
      })),
    running: agent.filter((item) => item.running),
    finished: agent.filter((item) => !item.running),
  }
}
