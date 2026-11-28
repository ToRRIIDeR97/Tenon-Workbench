import { expect, test } from "bun:test"
import COMMAND_AGENT from "../../src/agents/command-agent.md" with { type: "text" }

const text = COMMAND_AGENT.replace(/\s+/g, " ")

test("AC-20 the Command Centre agent is the user's personal agent", () => {
  expect(text).toContain("personal agent")
  for (const service of ["Google Calendar", "Google Tasks", "Gmail"]) expect(text).toContain(service)
})

test("AC-20 to-dos, tasks and reminders mean the user's own list unless a Project or code is named", () => {
  expect(text).toMatch(/"to-do"/i)
  expect(text).toContain("Google Tasks")
  expect(text).toMatch(/unless the user names a Project/i)
})

test("AC-20 it gives updates, doesn't write code and hands Project work to the lead", () => {
  expect(text).toMatch(/updates/i)
  expect(text).toMatch(/don't (write )?code/i)
  expect(text).toContain("project_lead")
})

test("P3 the instructions no longer say new folders become Projects by themselves", () => {
  expect(text).not.toContain("become new Projects")
})
