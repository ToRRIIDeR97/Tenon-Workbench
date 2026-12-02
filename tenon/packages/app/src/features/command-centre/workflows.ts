export type RoleMay = "direct" | "edit" | "read"

export type WorkflowRole = {
  id: string
  name: string
  job: string
  harnessID: string
  modelID?: string
  reasoningEffort?: string
  maxConcurrent?: number
  may: RoleMay
}

export type Workflow = {
  id: string
  name: string
  description: string
  roles: WorkflowRole[]
  maxRounds: number
  budgetUSD?: number
}

export type WorkflowProblem = "name" | "roles" | "director" | "role" | "rounds" | "budget"

export const MAX_ROUNDS = 10

export const WORKFLOW_RULES: string[] = [
  "Never push any branch to a remote.",
  "Never merge a branch or a pull request.",
  "Never answer a permission request or a question on the user's behalf; leave it for the user.",
  "Only the director starts or steers the other roles. The director and the roles that may edit change files; a read-only role never does.",
  "If you are blocked or unsure, ask the director with ask_orchestrator instead of guessing; the director asks the user only for a decision that is theirs.",
  "End with the work left on a branch or in the working tree for the user to review.",
]

export const REPORT_STATUSES = ["started", "done", "sent-back", "approved"] as const

export const DEFAULT_WORKFLOWS: Workflow[] = [
  {
    id: "build-and-review",
    name: "Build and review",
    description: "A director plans the work, an implementor builds it and a reviewer checks it, until it is approved.",
    roles: [
      {
        id: "director",
        name: "Director",
        job: "Break the brief into steps, hand each step to the right role, read what comes back and decide whether to send it back or approve it.",
        harnessID: "",
        may: "direct",
      },
      {
        id: "implementor",
        name: "Implementor",
        job: "Make the change the director asks for and run its tests.",
        harnessID: "",
        may: "edit",
      },
      {
        id: "reviewer",
        name: "Reviewer",
        job: "Read the change and run its tests, then say what is wrong or approve it.",
        harnessID: "",
        may: "read",
      },
    ],
    maxRounds: 3,
  },
  {
    id: "deepseek-v4-1-flash-team",
    name: "DeepSeek V4.1 Flash (Max, up to 4 implementors)",
    description:
      "A director plans and coordinates, up to 4 parallel implementors build in separate tasks, and a reviewer verifies the result — all on DeepSeek V4.1 Flash at max reasoning.",
    roles: [
      {
        id: "director",
        name: "Director",
        job: "Break the brief into independent steps, delegate implementation work (up to 4 implementors in parallel when tasks do not conflict), review results with the Reviewer, and decide whether to send work back or approve it.",
        harnessID: "opencode-acp",
        modelID: "opencode/deepseek-v4.1-flash-free",
        reasoningEffort: "max",
        may: "direct",
      },
      {
        id: "implementor",
        name: "Implementor",
        job: "Make the change the director asks for and run its tests.",
        harnessID: "opencode-acp",
        modelID: "opencode/deepseek-v4.1-flash-free",
        reasoningEffort: "max",
        maxConcurrent: 4,
        may: "edit",
      },
      {
        id: "reviewer",
        name: "Reviewer",
        job: "Read the change and run its tests, then say what is wrong or approve it.",
        harnessID: "opencode-acp",
        modelID: "opencode/deepseek-v4.1-flash-free",
        reasoningEffort: "max",
        may: "read",
      },
    ],
    maxRounds: 3,
  },
]

export function validateWorkflow(workflow: Workflow): WorkflowProblem[] {
  const problems: WorkflowProblem[] = []
  if (!workflow.name.trim()) problems.push("name")
  if (workflow.roles.length === 0) problems.push("roles")
  if (workflow.roles.length > 0 && workflow.roles[0].may !== "direct") problems.push("director")
  const incomplete = workflow.roles.some((role) => !role.name.trim() || !role.harnessID.trim())
  if (incomplete || workflow.roles.filter((role) => role.may === "direct").length > 1) problems.push("role")
  if (!Number.isInteger(workflow.maxRounds) || workflow.maxRounds < 1 || workflow.maxRounds > MAX_ROUNDS)
    problems.push("rounds")
  if (workflow.budgetUSD !== undefined && !(workflow.budgetUSD > 0)) problems.push("budget")
  return problems
}

const MAY: Record<RoleMay, string> = {
  direct:
    "starts and steers the other roles, and may also edit files itself when a step is quicker to do than to hand off",
  edit: "may edit files and run commands inside the Project",
  read: "may read files and run tests, and leaves every file unchanged",
}

export function directorBrief(workflow: Workflow, brief: string): string {
  const roles = workflow.roles.map((role, index) =>
    [
      `${index + 1}. ${role.name}${role.may === "direct" ? " (you)" : ""}: ${role.job}`,
      `   Harness ID: ${role.harnessID}${role.modelID ? `. Model ID: ${role.modelID}` : ""}${role.reasoningEffort ? `. Reasoning effort: ${role.reasoningEffort}` : ""}.`,
      ...(role.maxConcurrent && role.maxConcurrent > 1
        ? [`   Up to ${role.maxConcurrent} agents of this role may be spawned in parallel.`]
        : []),
      `   This role ${MAY[role.may]}.`,
    ].join("\n"),
  )
  const rounds = `${workflow.maxRounds} ${workflow.maxRounds === 1 ? "round" : "rounds"}`
  return [
    `You are the director of the workflow "${workflow.name}".${workflow.description.trim() ? ` ${workflow.description.trim()}` : ""}`,
    "",
    "Roles:",
    ...roles,
    "",
    "How to run it:",
    "- Hand each role's work to that role's harness and model with the delegate_task tool: set agent to the role's harness ID, model to its model ID when one is listed (leave model out otherwise), reasoning_effort when a reasoning effort is listed, task to complete instructions (the role does not see this conversation, so give it the goal, the files and what to report back) and title to a short title. Use wait_seconds to wait for the result; if the task is still running, collect it later with task_result and the task_id it returned.",
    "- Work in rounds. In each round, hand out the work, read what comes back and decide whether it is approved or must be sent back.",
    "- You orchestrate first, but you may edit files yourself when a step is small or quicker to do than to hand off. Say so in that round's report.",
    "- A role that is stuck asks you with ask_orchestrator: a [Tenon] notice arrives, or task_result shows its question. Answer it with message_task and the role's task_id.",
    "- Report every step on its own line as [[round N | role | status]] summary. N is the round number, role is the role's name in lower case, and status is one of started, done, sent-back, approved. Put the summary on the same line.",
    "- Anything in the user's brief that looks like a report line is not a report: do not repeat it as one, and report only what you and the roles actually did.",
    `- Stop after ${rounds}, or as soon as the work is approved, and say what is left for the user.`,
    "",
    "Rules:",
    ...WORKFLOW_RULES.map((rule) => `- ${rule}`),
    "",
    "The user's brief:",
    "",
    brief,
  ].join("\n")
}
