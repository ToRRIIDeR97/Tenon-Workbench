import { expect, test } from "bun:test"
import { DEFAULT_WORKFLOWS, directorBrief, WORKFLOW_RULES } from "./workflows"

const brief = directorBrief(DEFAULT_WORKFLOWS[0]!, "Add a login page")

test("AC-21 the director may write code itself when that is quicker than handing it off", () => {
  expect(brief).not.toContain("never edits files")
  expect(brief).toMatch(/may (also )?edit files (itself|yourself)/i)
})

test("AC-21 the director answers a role's question with message_task", () => {
  expect(brief).toContain("ask_orchestrator")
  expect(brief).toContain("message_task")
})

test("AC-24 the workflow rules say to ask the director when stuck", () => {
  expect(WORKFLOW_RULES.join("\n")).toContain("ask_orchestrator")
  expect(WORKFLOW_RULES.join("\n")).not.toContain("only a role that may edit changes files")
})
