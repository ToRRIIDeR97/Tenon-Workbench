import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Location } from "@tenon/core/location"
import { ProjectV2 } from "@tenon/core/project"
import { AbsolutePath } from "@tenon/core/schema"
import { tmpdir } from "../fixture/fixture"
import { KnowledgeSearch } from "../../src/knowledge/search"
import { PlannerCalendarStore } from "../../src/planner/calendar-store"

const base = { source: "local" as const, syncState: "local" as const }
const google = { source: "google" as const, syncState: "pending" as const, providerId: "p", outboxKey: "k" }
const created = { createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }

async function search(calendar: { events: unknown[]; tasks: unknown[] }, query: string, limit: number) {
  await using tmp = await tmpdir()
  mkdirSync(path.join(tmp.path, ".tenon"), { recursive: true })
  writeFileSync(
    path.join(tmp.path, PlannerCalendarStore.CALENDAR_PATH),
    JSON.stringify({ version: 2, revision: "r", ...calendar }),
  )
  const directory = AbsolutePath.make(tmp.path)
  return Effect.runPromise(
    PlannerCalendarStore.search(query, limit).pipe(
      Effect.provideService(Location.Service, { directory, project: { id: ProjectV2.ID.global, directory } }),
    ),
  )
}

describe("AC-18 calendar search", () => {
  test("matches task title and notes, event title and details, with snippets and a limit", async () => {
    const calendar = {
      events: [
        { ...base, id: "e1", title: "Deploy review", date: "2026-11-30" },
        { ...base, id: "e2", title: "Lunch", date: "2026-11-30", details: "talk about the deploy" },
        { ...base, id: "e3", title: "Gym", date: "2026-11-30" },
      ],
      tasks: [
        { ...base, ...created, id: "t1", title: "Write deploy notes" },
        { ...base, ...created, id: "t2", title: "Other", notes: "DEPLOY on Friday" },
      ],
    }
    const result = await search(calendar, "deploy", 8)
    expect(result.events.map((item) => item.id)).toEqual(["e1", "e2"])
    expect(result.tasks.map((item) => item.id)).toEqual(["t1", "t2"])
    expect(result.tasks[1]?.snippet).toContain("DEPLOY")
    expect((await search(calendar, " DEPLOY ", 1)).events.length).toBe(1)
  })

  test("a query under two characters is empty", () => {
    expect(KnowledgeSearch.validQuery(" d ")).toBe(false)
    expect(KnowledgeSearch.validQuery("de")).toBe(true)
  })

  test("items waiting to be deleted are not results", async () => {
    const calendar = {
      events: [
        {
          ...google,
          id: "e1",
          title: "deploy",
          date: "2026-11-30",
          calendarId: "primary",
          allDay: false,
          participantCount: 0,
          outboxKind: "delete",
        },
      ],
      tasks: [
        {
          ...google,
          ...created,
          id: "t1",
          title: "deploy",
          taskListId: "l",
          taskListTitle: "List",
          outboxKind: "delete",
        },
      ],
    }
    expect(await search(calendar, "deploy", 8)).toEqual({ events: [], tasks: [] })
  })

  test("a result carries what the app needs to open it", async () => {
    const calendar = {
      events: [{ ...base, id: "e1", title: "Deploy", date: "2026-11-30", start: "10:00", end: "11:00" }],
      tasks: [],
    }
    expect((await search(calendar, "dep", 8)).events[0]).toEqual({
      id: "e1",
      title: "Deploy",
      date: "2026-11-30",
      snippet: "Deploy",
    })
  })

  test("snippets cut long text around the match and keep the original case", async () => {
    const details = `${"a ".repeat(60)}İstanbul DEPLOY window${" b".repeat(60)}`
    const calendar = { events: [{ ...base, id: "e1", title: "Trip", date: "2026-11-30", details }], tasks: [] }
    const snippet = (await search(calendar, "deploy", 8)).events[0]?.snippet ?? ""
    expect(snippet.startsWith("…")).toBe(true)
    expect(snippet.endsWith("…")).toBe(true)
    expect(snippet).toContain("İstanbul DEPLOY window")
  })
})
