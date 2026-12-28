import { afterEach, describe, expect, test } from "bun:test"
import path from "node:path"
import { AgentAppTools } from "../../src/agents/app-tools"

const root = path.resolve("vault-root-for-catalog-test")
const names = (directory: string) => AgentAppTools.catalogFor(directory).map((tool) => tool.name)

afterEach(() => {
  delete process.env.TENON_VAULT_DIR
  delete process.env.TENON_MAIL_URL
  delete process.env.TENON_MAIL_TOKEN
})

describe("AgentAppTools.catalogFor", () => {
  test("a Project folder gets only the app tools", () => {
    process.env.TENON_VAULT_DIR = root
    process.env.TENON_MAIL_URL = "http://127.0.0.1:9/mail"
    process.env.TENON_MAIL_TOKEN = "t"
    const project = names(path.resolve("some-workspace", "projects", "Acme"))
    expect(project).toContain("notes_write")
    expect(project).toContain("project_setup")
    expect(project).toContain("thread_start")
    for (const name of [
      "memory_search",
      "threads_overview",
      "thread_read",
      "thread_message",
      "thread_stop",
      "permission_reply",
      "mail_search",
      "mail_read",
      "mail_draft",
    ])
      expect(project).not.toContain(name)
  })

  test("the Command Centre folder gets memory, setup and (with the endpoint) mail tools", () => {
    process.env.TENON_VAULT_DIR = root
    expect(names(path.join(root, ".command-centre"))).toEqual(
      expect.arrayContaining([
        "memory_search",
        "project_setup",
        "threads_overview",
        "thread_message",
        "thread_stop",
        "permission_reply",
      ]),
    )
    expect(names(path.join(root, ".command-centre"))).not.toContain("mail_search")
    process.env.TENON_MAIL_URL = "http://127.0.0.1:9/mail"
    process.env.TENON_MAIL_TOKEN = "t"
    expect(names(path.join(root, ".command-centre"))).toEqual(
      expect.arrayContaining(["mail_search", "mail_read", "mail_draft"]),
    )
  })
})

describe("AgentAppTools names", () => {
  test("only the Command Centre has permission_reply, and no tool answers a question", () => {
    process.env.TENON_MAIL_URL = "http://127.0.0.1:9/mail"
    process.env.TENON_MAIL_TOKEN = "t"
    const names = [...AgentAppTools.TOOLS, ...AgentAppTools.COMMAND_TOOLS, ...AgentAppTools.catalog()].map(
      (tool) => tool.name,
    )
    expect(names.length).toBeGreaterThan(0)
    expect(names).toContain("permission_reply")
    expect(AgentAppTools.TOOLS.map((tool) => tool.name)).not.toContain("permission_reply")
    expect(
      names.filter((name) => name !== "permission_reply" && /approve|permission|allow|question|answer/i.test(name)),
    ).toEqual([])
  })
})

describe("AgentAppTools.distinctDirectories", () => {
  test("keeps each folder's first spelling, in the order they came", () => {
    const a = path.resolve("dedupe-root", "a")
    const b = path.resolve("dedupe-root", "b")
    expect(
      AgentAppTools.distinctDirectories([`${a}${path.sep}`, b, a, path.join(b, "..", "b"), path.dirname(a), b]),
    ).toEqual([`${a}${path.sep}`, b, path.dirname(a)])
  })
})
