import { execFileSync } from "child_process"
import { mkdtempSync, readFileSync, rmSync, statSync } from "fs"
import { tmpdir } from "os"
import { join, resolve } from "path"
import { Database as Sqlite } from "bun:sqlite"
import { DateTime, Effect } from "effect"
import { Database } from "@tenon/core/database/database"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { makeGlobalNode } from "@tenon/core/effect/app-node"
import { EventV2 } from "@tenon/core/event"
import { EventStore } from "@tenon/core/event/store"
import { ModelV2 } from "@tenon/core/model"
import { Project } from "@tenon/core/project"
import { ProjectTable } from "@tenon/core/project/sql"
import { ProviderV2 } from "@tenon/core/provider"
import { AbsolutePath } from "@tenon/core/schema"
import { SessionV2 } from "@tenon/core/session"
import { SessionEvent } from "@tenon/core/session/event"
import { SessionHistory } from "@tenon/core/session/history"
import { SessionMessage } from "@tenon/core/session/message"
import { SessionProjector } from "@tenon/core/session/projector"
import { SessionTable } from "@tenon/core/session/sql"

const threads = Number(process.argv[2] ?? 6)
const turns = Number(process.argv[3] ?? 12)
const kept = process.argv[4]
const root = resolve(import.meta.dir, "../../../..")
const directory = kept ? undefined : mkdtempSync(join(tmpdir(), "tenon-storage-bench-"))
const filename = kept ?? join(directory!, "bench.db")

let state = 42
const random = () => {
  state = (state * 1664525 + 1013904223) >>> 0
  return state / 2 ** 32
}
const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!
const files = execFileSync("git", ["ls-files", "tenon/packages/*.ts", "tenon/packages/*.tsx", "docs/*.md"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 1e8,
})
  .trim()
  .split("\n")
  .filter((file) => !file.includes("/gen/") && !file.includes("i18n"))
const prose = files.filter((file) => file.endsWith(".md")).map((file) => readFileSync(join(root, file), "utf8"))
const sentences = (length: number) => {
  const source = pick(prose)
  const start = Math.floor(random() * Math.max(1, source.length - length))
  return source.slice(start, start + length)
}
const clip = (value: string) =>
  value.length <= 32_000 ? value : `${value.slice(0, 8_000)}\n… omitted …\n${value.slice(-24_000)}`
const id = (prefix: string) =>
  `${prefix}${Array.from({ length: 24 }, () => "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"[Math.floor(random() * 62)]).join("")}`

const databaseNode = makeGlobalNode({
  service: Database.Service,
  layer: Database.layerFromPath(filename),
  deps: [],
})
const layer = LayerNode.compile(LayerNode.group([Database.node, EventV2.node, SessionProjector.node]), [
  [Database.node, databaseNode],
])
const model = { id: ModelV2.ID.make("claude-opus"), providerID: ProviderV2.ID.make("anthropic") }

const program = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const events = yield* EventV2.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make(root), sandboxes: [] })
    .onConflictDoNothing()
    .run()
  const sessions: SessionV2.ID[] = []
  let clock = 1_760_000_000_000
  let count = 0
  const now = () => DateTime.makeUnsafe((clock += 1 + Math.floor(random() * 4_000)))
  const started = performance.now()

  for (let thread = 0; thread < threads; thread++) {
    const sessionID = SessionV2.ID.create()
    sessions.push(sessionID)
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: `bench-${thread}`,
        directory: root,
        title: `Bench ${thread}`,
        version: "test",
      })
      .run()
    for (let turn = 0; turn < turns; turn++) {
      const messageID = SessionMessage.ID.create()
      const prompt = { text: sentences(80 + Math.floor(random() * 600)) }
      const asked = now()
      yield* events.publish(SessionEvent.PromptAdmitted, {
        sessionID,
        messageID,
        timestamp: asked,
        prompt,
        delivery: "steer",
      })
      yield* events.publish(SessionEvent.Prompted, {
        sessionID,
        messageID,
        timestamp: asked,
        prompt,
        delivery: "steer",
      })
      const assistantMessageID = SessionMessage.ID.create()
      const base = () => ({ sessionID, assistantMessageID, timestamp: now() })
      yield* events.publish(SessionEvent.Step.Started, { ...base(), agent: "build", model })
      count += 4
      const calls = 4 + Math.floor(random() * 14)
      for (let call = 0; call < calls; call++) {
        if (random() < 0.4) {
          const reasoningID = `reasoning-${call}`
          yield* events.publish(SessionEvent.Reasoning.Started, { ...base(), reasoningID })
          yield* events.publish(SessionEvent.Reasoning.Ended, {
            ...base(),
            reasoningID,
            text: sentences(200 + Math.floor(random() * 900)),
          })
          count += 2
        }
        if (random() < 0.5) {
          const textID = `text-${call}`
          yield* events.publish(SessionEvent.Text.Started, { ...base(), textID })
          yield* events.publish(SessionEvent.Text.Ended, {
            ...base(),
            textID,
            text: sentences(80 + Math.floor(random() * 500)),
          })
          count += 2
        }
        const callID = id("toolu_01")
        const file = pick(files)
        const source = readFileSync(join(root, file), "utf8")
        const lines = source.split("\n")
        const from = Math.floor(random() * Math.max(1, lines.length - 40))
        const kind = random()
        const edit = kind > 0.75
        const name = edit ? "edit" : kind > 0.45 ? "bash" : "read"
        const block = lines.slice(from, from + 12).join("\n")
        const input = edit
          ? { file_path: join(root, file), old_string: block, new_string: `${block}\n${lines.slice(0, 3).join("\n")}` }
          : name === "bash"
            ? { command: `rg -n "${lines[from]?.trim().slice(0, 30)}" ${file}`, description: "Search the file" }
            : { file_path: join(root, file), offset: from, limit: 400 }
        const output = clip(
          edit
            ? `The file ${file} has been updated.\n${lines
                .slice(from, from + 20)
                .map((line, index) => `${from + index}\t${line}`)
                .join("\n")}`
            : name === "bash"
              ? lines
                  .filter(() => random() < 0.15)
                  .map((line, index) => `${file}:${index * 6}:${line}`)
                  .join("\n")
              : lines
                  .slice(from, from + 400)
                  .map((line, index) => `${String(from + index).padStart(6)}\t${line}`)
                  .join("\n"),
        )
        const metadata = {
          acp: { kind: name, title: `${name} ${file}`, locations: [{ path: join(root, file), line: from }] },
        }
        yield* events.publish(SessionEvent.Tool.Input.Started, { ...base(), callID, name })
        yield* events.publish(SessionEvent.Tool.Input.Ended, { ...base(), callID, text: JSON.stringify(input) })
        yield* events.publish(SessionEvent.Tool.Called, {
          ...base(),
          callID,
          tool: name,
          input,
          provider: { executed: true, metadata },
        })
        yield* events.publish(SessionEvent.Tool.Success, {
          ...base(),
          callID,
          structured: {},
          content: [{ type: "text", text: output }],
          outputPaths: [],
          result: { type: "text", value: output },
          provider: { executed: true, metadata },
        })
        count += 4
      }
      const textID = "text-final"
      yield* events.publish(SessionEvent.Text.Started, { ...base(), textID })
      yield* events.publish(SessionEvent.Text.Ended, {
        ...base(),
        textID,
        text: sentences(600 + Math.floor(random() * 2_000)),
      })
      yield* events.publish(SessionEvent.Step.Ended, {
        ...base(),
        finish: "stop",
        cost: 0.1,
        tokens: { input: 1200, output: 800, reasoning: 10, cache: { read: 40_000, write: 900 } },
      })
      count += 2
    }
  }
  const publish = performance.now() - started
  const packing: number[] = []
  if (process.env.BENCH_PACK !== "0")
    for (const session of sessions)
      while (true) {
        const start = performance.now()
        if (!(yield* EventStore.packNext(db, session))) break
        packing.push(performance.now() - start)
      }
  const times: number[] = []
  for (let round = 0; round < 5; round++)
    for (const session of sessions) {
      const start = performance.now()
      yield* SessionHistory.load(db, session)
      times.push(performance.now() - start)
    }
  return {
    publish,
    count,
    packing: Math.max(0, ...packing),
    load: times.toSorted((left, right) => left - right)[Math.floor(times.length / 2)]!,
  }
})

const result = await Effect.runPromise(
  program.pipe(Effect.scoped, Effect.provide(layer)) as Effect.Effect<{
    publish: number
    count: number
    packing: number
    load: number
  }>,
)
const sqlite = new Sqlite(filename)
sqlite.run("PRAGMA wal_checkpoint(TRUNCATE)")
sqlite.run("VACUUM")
sqlite.run("PRAGMA wal_checkpoint(TRUNCATE)")
const tables = sqlite
  .query<
    { name: string; bytes: number },
    []
  >("SELECT coalesce(s.tbl_name, d.name) AS name, sum(d.pgsize) AS bytes FROM dbstat d LEFT JOIN sqlite_schema s ON s.name = d.name GROUP BY 1 ORDER BY 2 DESC LIMIT 8")
  .all()
sqlite.close()
console.log(
  `events=${result.count} publish_ms_per_event=${(result.publish / result.count).toFixed(3)} pack_max_ms=${result.packing.toFixed(1)} thread_load_ms=${result.load.toFixed(2)} file_mb=${(statSync(filename).size / 1e6).toFixed(2)}`,
)
for (const table of tables) console.log(`  ${table.name} ${(table.bytes / 1e6).toFixed(2)} MB`)
if (directory) rmSync(directory, { recursive: true, force: true })
