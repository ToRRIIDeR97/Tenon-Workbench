import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "fs"
import path from "path"
import { EventV2 } from "@tenon/core/event"
import { Location } from "@tenon/core/location"
import { Context, Schema } from "effect"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

const context = Context.empty() as Context.Context<unknown>

function request(route: string, directory: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set("x-opencode-directory", directory)
  return HttpApiApp.webHandler().handler(
    new Request(`http://localhost${route}`, {
      ...init,
      headers,
    }),
    context,
  )
}

const Event = Schema.Struct({
  id: EventV2.ID,
  type: Schema.String,
  location: Schema.optional(Location.Ref),
  data: Schema.Unknown,
})

async function* eventStream(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    while (true) {
      const boundary = buffer.match(/(?:\r\n|\r|\n){2}/)
      if (!boundary || boundary.index === undefined) {
        const value = await reader.read()
        if (value.done) return
        buffer += decoder.decode(value.value, { stream: true })
        continue
      }

      const record = buffer.slice(0, boundary.index)
      buffer = buffer.slice(boundary.index + boundary[0].length)
      const data = record
        .split(/\r\n|\r|\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
      if (data.length) yield Schema.decodeUnknownSync(Event)(JSON.parse(data.join("\n")))
    }
  } finally {
    try {
      await reader.cancel()
    } finally {
      reader.releaseLock()
    }
  }
}

async function readEvent(reader: AsyncIterator<typeof Event.Type>) {
  const value = await reader.next()
  if (value.done) throw new Error("event stream closed")
  return value.value
}

async function readEventType(reader: AsyncIterator<typeof Event.Type>, type: string) {
  for (let index = 0; index < 20; index++) {
    const event = await readEvent(reader)
    if (event.type === type) return event
  }
  throw new Error(`timed out waiting for ${type}`)
}

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("v2 location HttpApi", () => {
  test("decodes EventV2 location refs without resolved project metadata", () => {
    expect(
      Schema.decodeUnknownSync(Event)({
        id: "evt_test",
        type: "file.watcher.updated",
        location: { directory: "/tmp/project" },
        data: {},
      }),
    ).toMatchObject({ location: { directory: "/tmp/project" } })
  })

  test("returns command and skill snapshots with resolved locations", async () => {
    await using tmp = await tmpdir({ git: true })

    for (const route of ["/api/command", "/api/skill"]) {
      const response = await request(route, tmp.path)
      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        location: { directory: string; project: { id: string } }
        data: unknown
      }
      expect(body.data).toBeArray()
      expect(body.location.directory).toBe(tmp.path)
      expect(body.location.project.id).toBeTruthy()
    }
  })

  test("serves a project and its threads after the project folder is gone", async () => {
    await using tmp = await tmpdir()
    const missing = path.join(tmp.path, "deleted-project")
    const created = await request("/session", missing, { method: "POST" })
    expect(created.status).toBe(200)
    const { id } = (await created.json()) as { id: string }

    const routes = [
      "/api/location",
      "/api/agent",
      "/api/command",
      "/api/skill",
      "/api/model",
      "/api/provider",
      "/api/integration",
      "/api/reference",
      "/api/harness",
      "/api/harness/settings",
      "/api/harness/title-agent",
      "/api/pty",
      "/api/permission/request",
      "/api/question/request",
      `/api/session/${id}`,
      `/api/session/${id}/message`,
      `/api/session/${id}/context`,
      `/api/session/${id}/queued`,
      `/api/session/${id}/diff`,
      `/api/session/${id}/permission`,
      `/api/session/${id}/question`,
      `/session/${id}`,
      `/session/${id}/message`,
      "/project/current",
      "/path",
      "/config",
      "/agent",
      "/command",
      "/vcs",
      "/mcp",
      "/lsp",
    ]
    const failed = (
      await Promise.all(
        routes.map(async (route) => {
          const response = await request(route, missing)
          return response.status === 200 ? [] : [`${response.status} ${route}`]
        }),
      )
    ).flat()
    expect(failed).toEqual([])

    const listed = await request("/file?path=.", missing)
    expect(listed.status).toBe(404)
    expect(await listed.json()).toMatchObject({ name: "WorkspaceFolderNotFoundError" })
    expect(existsSync(missing)).toBe(false)
  })

  test("answers a file read path with a malformed percent escape as not found, not a server error", async () => {
    await using tmp = await tmpdir({ git: true })
    await Bun.write(`${tmp.path}/100%.txt`, "hello\n")

    const read = await request("/api/fs/read/100%25.txt", tmp.path)
    expect(read.status).toBe(200)
    expect(await read.text()).toBe("hello\n")

    const response = await request("/api/fs/read/100%.txt", tmp.path)
    expect(response.status).toBe(404)
  })

  test("streams native EventV2 payloads across locations", async () => {
    await using subscriber = await tmpdir({ git: true })
    await using publisher = await tmpdir({ git: true })
    const response = await request("/api/event", subscriber.path)
    const reader = eventStream(response.body!)
    const connected = await readEvent(reader)
    expect(connected.type).toBe("server.connected")
    expect(connected.location).toBeUndefined()

    const created = await request("/session", publisher.path, { method: "POST" })
    expect(created.status).toBe(200)
    expect(await readEventType(reader, "session.created")).toMatchObject({
      type: "session.created",
      location: { directory: publisher.path },
      data: { sessionID: expect.any(String) },
    })
    await reader.return(undefined)
  })

  test("keeps streaming after an event outside the served schema", async () => {
    await using tmp = await tmpdir({ git: true })
    const response = await request("/api/event", tmp.path)
    const reader = eventStream(response.body!)
    expect((await readEvent(reader)).type).toBe("server.connected")

    const toast = await request("/tui/show-toast", tmp.path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hello", variant: "info" }),
    })
    expect(toast.status).toBe(200)

    const created = await request("/session", tmp.path, { method: "POST" })
    expect(created.status).toBe(200)
    const event = await readEventType(reader, "session.created")
    expect(event.type).toBe("session.created")
    await reader.return(undefined)
  })
})
