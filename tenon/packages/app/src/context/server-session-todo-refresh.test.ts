import { describe, expect, test } from "bun:test"
import type { OpencodeClient, Todo } from "@opencode-ai/sdk/v2/client"
import { createServerSession } from "./server-session"

const item = (content: string, status: string): Todo => ({ content, status, priority: "medium" }) as Todo

const setup = (server: Record<string, Todo[]>) => {
  const fetched: string[] = []
  const client = {
    session: {
      todo: async (input: { sessionID: string }) => {
        fetched.push(input.sessionID)
        return { data: server[input.sessionID] ?? [] }
      },
    },
  } as unknown as OpencodeClient
  return { fetched, store: createServerSession(client) }
}

describe("checklist refresh after a missed update", () => {
  test("refreshTodos refetches every cached checklist so a missed update is recovered", async () => {
    const server = { open: [item("Write a.txt", "in_progress"), item("Write b.txt", "pending")] }
    const ctx = setup(server)
    await ctx.store.todo("open")
    expect(ctx.store.data.todo.open?.map((todo) => todo.status)).toEqual(["in_progress", "pending"])

    server.open = [item("Write a.txt", "completed"), item("Write b.txt", "in_progress")]
    await ctx.store.todo("open")
    expect(ctx.store.data.todo.open?.map((todo) => todo.status)).toEqual(["in_progress", "pending"])

    await ctx.store.refreshTodos()
    expect(ctx.store.data.todo.open?.map((todo) => todo.status)).toEqual(["completed", "in_progress"])
  })

  test("refreshTodos leaves threads whose checklist was never loaded alone", async () => {
    const ctx = setup({ open: [item("Write a.txt", "pending")], other: [item("Other", "pending")] })
    await ctx.store.todo("open")
    ctx.fetched.length = 0
    await ctx.store.refreshTodos()
    expect(ctx.fetched).toEqual(["open"])
  })
})
