import type { Part, ToolPart } from "@opencode-ai/sdk/v2"
import type { IconProps } from "@tenon/ui/icon"
import stripAnsi from "strip-ansi"

export type StepKind =
  | "read"
  | "search"
  | "edit"
  | "run"
  | "fetch"
  | "mcp"
  | "skill"
  | "subagent"
  | "thread"
  | "todo"
  | "question"
  | "other"

export type Step = { kind: StepKind; target?: string }

export type TurnSteps = {
  counts: Partial<Record<StepKind, number>>
  failed: number
  declined: number
  running: number
  durationMs?: number
}

type Options = { mcpServers?: readonly string[] }

const KINDS: Record<string, StepKind> = {
  read: "read",
  acp_read: "read",
  glob: "search",
  grep: "search",
  list: "search",
  codesearch: "search",
  acp_search: "search",
  edit: "edit",
  write: "edit",
  patch: "edit",
  apply_patch: "edit",
  multiedit: "edit",
  file_change: "edit",
  acp_edit: "edit",
  acp_delete: "edit",
  acp_move: "edit",
  bash: "run",
  shell: "run",
  command_execution: "run",
  acp_execute: "run",
  webfetch: "fetch",
  websearch: "fetch",
  web_search: "fetch",
  acp_fetch: "fetch",
  mcp_tool_call: "mcp",
  skill: "skill",
  task: "subagent",
  acp_subagent: "subagent",
  todowrite: "todo",
  question: "question",
}

const ICONS: Record<StepKind, IconProps["name"]> = {
  read: "glasses",
  search: "magnifying-glass-menu",
  edit: "code-lines",
  run: "console",
  fetch: "window-cursor",
  mcp: "mcp",
  skill: "brain",
  subagent: "task",
  thread: "new-session",
  todo: "checklist",
  question: "bubble-5",
  other: "mcp",
}

const VERBS: Record<StepKind, string> = {
  read: "secondBrain.step.read",
  search: "secondBrain.step.searched",
  edit: "secondBrain.step.edited",
  run: "secondBrain.step.ran",
  fetch: "secondBrain.step.fetched",
  mcp: "secondBrain.step.called",
  skill: "secondBrain.step.loadedSkill",
  subagent: "ui.tool.agent.default",
  thread: "secondBrain.step.startedThread",
  todo: "ui.tool.todos",
  question: "secondBrain.step.asked",
  other: "secondBrain.step.called",
}

export function stepOf(part: ToolPart, options?: Options): Step {
  return toolStep(part.tool, part.state.input, options)
}

export function toolStep(tool: string, input: Record<string, unknown> | undefined, options?: Options): Step {
  const call = tenonCall(tool, input)
  if (call) return tenonStep(call)
  const kind = KINDS[tool] ?? (Array.isArray(input?.questions) ? "question" : undefined)
  if (kind) return withTarget(kind, targetOf(kind, input ?? {}))
  const server = options?.mcpServers?.find((name) => tool.startsWith(`${sanitize(name)}_`))
  if (server) return { kind: "mcp", target: `${server} · ${tool.slice(sanitize(server).length + 1)}` }
  return { kind: "other", target: (tool.startsWith("acp_") ? text(input?.title) : undefined) ?? tool }
}

const RUNNING_VERBS: Partial<Record<StepKind, string>> = {
  read: "secondBrain.step.reading",
  search: "secondBrain.step.searching",
  edit: "secondBrain.step.editing",
  run: "secondBrain.step.running",
  fetch: "secondBrain.step.fetching",
  mcp: "secondBrain.step.calling",
  skill: "secondBrain.step.loadingSkill",
  thread: "secondBrain.step.startingThread",
  question: "secondBrain.step.asking",
  other: "secondBrain.step.calling",
}

export function stepVerbKey(kind: StepKind, running = false) {
  return (running && RUNNING_VERBS[kind]) || VERBS[kind]
}

export function stepIcon(kind: StepKind) {
  return ICONS[kind]
}

export type TenonCall = { name: string; args: Record<string, unknown> }

export function tenonCall(tool: string, input: Record<string, unknown> | undefined): TenonCall | undefined {
  const args = input ?? {}
  if (tool === "mcp_tool_call") {
    const server = text(args.server)
    const name = text(args.tool)
    if (!server || !name || !TENON_SERVERS.includes(server)) return undefined
    return { name, args: isRecord(args.arguments) ? args.arguments : {} }
  }
  const name = tenonToolName(tool) ?? (tool.startsWith("acp_") ? tenonToolName(text(args.title)) : undefined)
  return name ? { name, args } : undefined
}

export type Delegation = {
  via: "agent" | "thread"
  tool: string
  title?: string
  agent?: string
  project?: string
  sessionID?: string
}

export function delegationOf(part: ToolPart): Delegation | undefined {
  const call = tenonCall(part.tool, part.state.input)
  const via = call ? delegationVia(call.name) : undefined
  if (!call || !via) return undefined
  const title = delegationTitle(call.args)
  const agent = clean(call.args.agent)
  const project = clean(call.args.project_id) ?? clean(call.args.project)
  const sessionID = part.state.status === "completed" ? reportedSession(part.state.output) : undefined
  return {
    via,
    tool: call.name,
    ...(title ? { title } : {}),
    ...(agent ? { agent } : {}),
    ...(project ? { project } : {}),
    ...(sessionID ? { sessionID } : {}),
  }
}

export function summarizeTurn(
  parts: readonly Part[],
  options?: Options & { startedAt?: number; endedAt?: number },
): TurnSteps {
  const tools = parts.filter((part): part is ToolPart => part.type === "tool")
  const counts = tools.reduce<Partial<Record<StepKind, number>>>((acc, part) => {
    const kind = stepOf(part, options).kind
    acc[kind] = (acc[kind] ?? 0) + 1
    return acc
  }, {})
  const declined = tools.filter(isDeclined).length
  const failed = tools.filter((part) => part.state.status === "error" && !isStopped(part)).length - declined
  const running = tools.filter((part) => part.state.status === "pending" || part.state.status === "running").length
  const durationMs =
    options?.startedAt !== undefined && options.endedAt !== undefined ? options.endedAt - options.startedAt : undefined
  return durationMs === undefined
    ? { counts, failed, declined, running }
    : { counts, failed, declined, running, durationMs }
}

const DECLINED = [
  /The user rejected permission to use this specific tool call/i,
  /The user declined this tool call/i,
  /The user dismissed this question/i,
]

export function isDeclined(part: ToolPart) {
  const state = part.state
  if (state.status !== "error" || blockedBy(part)) return false
  return DECLINED.some((pattern) => pattern.test(state.error))
}

export type Blocked = { reason: "rules" | "error"; action: string }

export function blockedBy(part: ToolPart): Blocked | undefined {
  if (part.state.status !== "error") return undefined
  const blocked = part.state.metadata?.blocked
  if (typeof blocked !== "object" || blocked === null) return undefined
  const reason = "reason" in blocked ? blocked.reason : undefined
  const action = "action" in blocked ? blocked.action : undefined
  if ((reason !== "rules" && reason !== "error") || typeof action !== "string") return undefined
  return { reason, action }
}

const STOPPED = "Tool execution interrupted"

export function isStopped(part: ToolPart) {
  return part.state.status === "error" && part.state.error === STOPPED
}

export function plainOutput(value: string) {
  return stripAnsi(value).replace(/\r\n?/g, "\n")
}

export function subagentName(input: Record<string, unknown> | undefined): { name?: string; tag?: string } {
  const description = typeof input?.description === "string" ? input.description : ""
  const delegated = isRecord(input?.arguments) && typeof input?.server === "string" ? input.arguments : input
  const name =
    description.replace(/\s*\(@[^)]+ subagent\)\s*$/, "").trim() ||
    (delegated && !description && "task" in delegated ? delegationTitle(delegated) : undefined)
  const tag = typeof input?.subagent_type === "string" ? input.subagent_type.trim() || undefined : undefined
  return { name, tag }
}

const TENON_SERVERS = ["tenon", "second_brain_os"]

const TENON_TOOLS = new Set([
  "ask_orchestrator",
  "ask_user",
  "browser_click",
  "browser_console",
  "browser_navigate",
  "browser_screenshot",
  "browser_snapshot",
  "browser_type",
  "calendar_apply",
  "calendar_list",
  "cancel_task",
  "computer_indicator",
  "computer_use",
  "computer_watch",
  "delegate_task",
  "delegate_to_project",
  "device_install",
  "device_key",
  "device_launch",
  "device_list",
  "device_logs",
  "device_screenshot",
  "device_swipe",
  "device_tap",
  "device_type",
  "list_agents",
  "log_append",
  "memory_search",
  "message_task",
  "notes_read",
  "notes_search",
  "notes_write",
  "project_lead",
  "project_setup",
  "render_svg",
  "task_result",
  "tasks_create",
  "terminal_read",
  "terminal_start",
  "terminal_stop",
  "thread_message",
  "thread_read",
  "thread_start",
  "thread_stop",
  "threads_list",
  "threads_overview",
  "timeline_get",
  "timeline_update",
])

const TENON_PREFIX = new RegExp(`^(?:mcp__(?:${TENON_SERVERS.join("|")})__|(?:${TENON_SERVERS.join("|")})[_-])`)

const TENON_SUFFIX = new RegExp(`\\s*\\((?:${TENON_SERVERS.join("|")}) MCP Server\\)$`, "i")

const THREAD_TOOLS = new Set(["project_lead", "delegate_to_project", "thread_start"])

function tenonStep(call: TenonCall): Step {
  const via = delegationVia(call.name)
  if (via) return withTarget(via === "agent" ? "subagent" : "thread", delegationTitle(call.args))
  if (Array.isArray(call.args.questions)) return withTarget("question", targetOf("question", call.args))
  return { kind: "mcp", target: tenonTarget(call.name) }
}

function delegationVia(name: string) {
  if (name === "delegate_task") return "agent" as const
  if (THREAD_TOOLS.has(name)) return "thread" as const
  return undefined
}

function delegationTitle(args: Record<string, unknown>) {
  const task = clean(args.task)?.split("\n")[0]?.trim()
  return clean(args.title) ?? (task || undefined) ?? clean(args.project_id) ?? clean(args.project)
}

function reportedSession(output: string) {
  return output.match(/"(?:taskID|threadId)"\s*:\s*"([^"]+)"/)?.[1]
}

function clean(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function tenonToolName(name: string | undefined) {
  if (!name) return undefined
  const bare = name.trim().replace(TENON_PREFIX, "").replace(TENON_SUFFIX, "")
  return TENON_TOOLS.has(bare) ? bare : undefined
}

function tenonTarget(tool: string) {
  return `Tenon · ${tool}`
}

function sanitize(name: string) {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_")
}

function withTarget(kind: StepKind, target: string | undefined): Step {
  return target === undefined ? { kind } : { kind, target }
}

function targetOf(kind: StepKind, input: Record<string, unknown>) {
  if (kind === "read") return text(input.filePath, input.path, input.file_path, input.title)
  if (kind === "search") return text(input.pattern, input.query, input.path, input.title)
  if (kind === "edit") return text(input.filePath, input.path, firstChange(input.changes), input.title)
  if (kind === "run") return command(input.command) ?? text(input.title)
  if (kind === "fetch") return text(input.url, input.query, input.title)
  if (kind === "mcp") {
    const server = text(input.server)
    const tool = text(input.tool)
    return server && tool ? `${server} · ${tool}` : (tool ?? server)
  }
  if (kind === "skill") return text(input.name)
  if (kind === "subagent") return text(input.description)
  if (kind === "question" && Array.isArray(input.questions)) {
    const first: unknown = input.questions[0]
    return typeof first === "object" && first !== null && "question" in first ? text(first.question) : undefined
  }
  return undefined
}

function text(...values: unknown[]) {
  return values.find((value): value is string => typeof value === "string" && value.length > 0)
}

function command(value: unknown) {
  if (Array.isArray(value)) {
    const joined = value.filter((item): item is string => typeof item === "string").join(" ")
    return joined || undefined
  }
  return text(value)
}

function firstChange(changes: unknown) {
  if (Array.isArray(changes)) {
    const first = changes.find((item) => typeof item === "object" && item !== null && "path" in item)
    return text((first as { path?: unknown } | undefined)?.path)
  }
  if (typeof changes === "object" && changes !== null) return Object.keys(changes)[0]
  return undefined
}
