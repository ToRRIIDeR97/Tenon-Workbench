import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { it, json, put, request, setup } from "./vault-harness"

type Search = {
  pages: ReadonlyArray<{ path: string; title: string; snippet: string }>
  tasks: ReadonlyArray<{ id: string }>
  events: ReadonlyArray<{ id: string }>
  threads: ReadonlyArray<{ id: string }>
}

describe("AC-18 search route", () => {
  it.instance("searches pages and the calendar of the workspace", () =>
    Effect.gen(function* () {
      const { headers } = yield* setup
      yield* put(headers, "Release.md", { body: "Steps to deploy the API", title: "Release", create: true })
      yield* put(headers, "Other.md", { body: "nothing here", title: "Other", create: true })
      yield* request("/second-brain/calendar", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          events: [{ id: "event_a", title: "Deploy day", date: "2026-11-30", source: "local", syncState: "local" }],
          tasks: [],
        }),
      })
      const result = yield* request(`/second-brain/search?q=${encodeURIComponent("deploy")}`, { headers }).pipe(
        Effect.flatMap(json<Search>),
      )
      expect(result.pages.map((page) => page.path)).toEqual(["Release.md"])
      expect(result.pages[0]?.snippet).toContain("deploy")
      expect(result.events.map((event) => event.id)).toEqual(["event_a"])
      expect(result.threads).toEqual([])
      const short = yield* request("/second-brain/search?q=d", { headers }).pipe(Effect.flatMap(json<Search>))
      expect(short).toEqual({ pages: [], tasks: [], events: [], threads: [] })
    }),
  )

  it.instance("search and backlinks see edits made through Tenon and on disk", () =>
    Effect.gen(function* () {
      const { headers, folder } = yield* setup
      const paths = (query: string) =>
        request(`/second-brain/search?q=${encodeURIComponent(query)}`, { headers }).pipe(
          Effect.flatMap(json<Search>),
          Effect.map((result) => result.pages.map((page) => page.path)),
        )
      const linking = () =>
        request("/second-brain/vault/backlinks?path=Target.md", { headers }).pipe(
          Effect.flatMap(json<ReadonlyArray<{ path: string }>>),
          Effect.map((links) => links.map((link) => link.path)),
        )
      yield* put(headers, "Target.md", { body: "target page", title: "Target", create: true })
      yield* put(headers, "Notes.md", { body: "first draft", title: "Notes", create: true })
      expect(yield* paths("first draft")).toEqual(["Notes.md"])
      expect(yield* linking()).toEqual([])
      yield* put(headers, "Notes.md", { body: "second pass about [[Target]]" })
      expect(yield* paths("first draft")).toEqual([])
      expect(yield* paths("second pass")).toEqual(["Notes.md"])
      expect(yield* linking()).toEqual(["Notes.md"])
      yield* Effect.promise(() =>
        writeFile(path.join(folder, "Notes.md"), "---\ntitle: Notes\n---\nedited elsewhere, longer text\n"),
      )
      expect(yield* paths("second pass")).toEqual([])
      expect(yield* paths("edited elsewhere")).toEqual(["Notes.md"])
      expect(yield* linking()).toEqual([])
    }),
  )
})
