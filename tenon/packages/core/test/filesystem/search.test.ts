import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { FSUtil } from "@tenon/core/fs-util"
import { EventV2 } from "@tenon/core/event"
import { Watcher } from "@tenon/core/filesystem/watcher"
import { FileSystemSearch } from "@tenon/core/filesystem/search"
import { Location } from "@tenon/core/location"
import { ProjectV2 } from "@tenon/core/project"
import { Ripgrep } from "@tenon/core/ripgrep"
import { AbsolutePath, RelativePath } from "@tenon/core/schema"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Ripgrep.node, FSUtil.node])))

const withTmp = <A, E, R>(f: (directory: AbsolutePath) => Effect.Effect<A, E, R>) =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ).pipe(Effect.flatMap((tmp) => f(AbsolutePath.make(tmp.path))))

describe("Ripgrep", () => {
  it.live("globs files as an array", () =>
    withTmp((cwd) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.mkdir(path.join(cwd, "src")))
        yield* Effect.promise(() => fs.writeFile(path.join(cwd, "src", "match.ts"), "needle\n"))
        const result = yield* (yield* Ripgrep.Service).glob({ cwd, pattern: "**/*.ts", limit: 10 })
        expect(result.map((item) => item.path)).toEqual([RelativePath.make("src/match.ts")])
      }),
    ),
  )

  it.live("greps files with include filtering", () =>
    withTmp((cwd) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.mkdir(path.join(cwd, "src")))
        yield* Effect.promise(() => fs.writeFile(path.join(cwd, "src", "match.ts"), "needle\n"))
        yield* Effect.promise(() => fs.writeFile(path.join(cwd, "src", "skip.txt"), "needle\n"))
        const result = yield* (yield* Ripgrep.Service).grep({ cwd, pattern: "needle", include: "*.ts", limit: 10 })
        expect(result).toHaveLength(1)
        expect(result[0]?.entry.path).toBe(RelativePath.make("src/match.ts"))
        expect(result[0]?.submatches[0]?.text).toBe("needle")
      }),
    ),
  )
})

it.effect("file search reuses its listing within the TTL and observes changes after it", () =>
  withTmp((cwd) =>
    Effect.gen(function* () {
      const search = yield* FileSystemSearch.Service
      expect(yield* search.find({ query: "fresh", type: "file" })).toEqual([])
      yield* Effect.promise(() => fs.writeFile(path.join(cwd, "fresh.md"), "created after initialization"))
      expect(yield* search.find({ query: "fresh", type: "file" })).toEqual([])
      yield* TestClock.adjust(FileSystemSearch.LISTING_TTL)
      expect((yield* search.find({ query: "fresh", type: "file" })).map((entry) => entry.path)).toEqual([
        RelativePath.make("fresh.md"),
      ])
      yield* Effect.promise(() => fs.unlink(path.join(cwd, "fresh.md")))
      yield* TestClock.adjust(FileSystemSearch.LISTING_TTL)
      expect(yield* search.find({ query: "fresh", type: "file" })).toEqual([])
    }).pipe(
      Effect.provide(FileSystemSearch.ripgrepLayer),
      Effect.provideService(Location.Service, { directory: cwd, project: { id: ProjectV2.ID.global, directory: cwd } }),
    ),
  ),
)

it.effect("a watched listing is kept until the watcher reports a new or removed file", () =>
  withTmp((cwd) =>
    Effect.gen(function* () {
      const listeners = new Set<EventV2.Subscriber>()
      const events = {
        listen: (listener: EventV2.Subscriber) =>
          Effect.sync(() => {
            listeners.add(listener)
            return Effect.sync(() => void listeners.delete(listener))
          }),
      } as unknown as EventV2.Interface
      const publish = (file: string, event: "add" | "change") =>
        Effect.forEach(listeners, (listener) =>
          listener({ type: Watcher.Event.Updated.type, data: { file, event } } as unknown as EventV2.Payload),
        )
      yield* Effect.gen(function* () {
        const search = yield* FileSystemSearch.Service
        const find = search.find({ query: "fresh", type: "file" }).pipe(Effect.map((entries) => entries.length))
        const file = path.join(cwd, "fresh.md")
        expect(yield* find).toBe(0)
        yield* Effect.promise(() => fs.writeFile(file, "new"))
        yield* TestClock.adjust(FileSystemSearch.LISTING_TTL)
        yield* publish(file, "change")
        expect(yield* find).toBe(0)
        yield* publish(file, "add")
        expect(yield* find).toBe(1)
      }).pipe(
        Effect.provide(FileSystemSearch.ripgrepLayer),
        Effect.provideService(Watcher.Service, { watching: () => true }),
        Effect.provideService(EventV2.Service, events),
        Effect.provideService(Location.Service, {
          directory: cwd,
          project: { id: ProjectV2.ID.global, directory: cwd },
        }),
      )
    }),
  ),
)

it.live("indexed search refuses a path outside the location", () =>
  withTmp((cwd) =>
    Effect.gen(function* () {
      const outside = yield* Effect.promise(() => tmpdir())
      yield* Effect.promise(() => fs.writeFile(path.join(outside.path, "secret.txt"), "needle\n"))
      yield* Effect.promise(() => fs.symlink(outside.path, path.join(cwd, "link")))
      const search = yield* FileSystemSearch.Service
      for (const escape of ["..", "link"]) {
        const grep = yield* search.grep({ pattern: "needle", path: RelativePath.make(escape) }).pipe(Effect.exit)
        const glob = yield* search.glob({ pattern: "*", path: RelativePath.make(escape) }).pipe(Effect.exit)
        expect([grep._tag, glob._tag]).toEqual(["Failure", "Failure"])
      }
      yield* Effect.promise(() => outside[Symbol.asyncDispose]())
    }).pipe(
      Effect.provide(FileSystemSearch.fffLayer),
      Effect.provideService(Location.Service, { directory: cwd, project: { id: ProjectV2.ID.global, directory: cwd } }),
    ),
  ),
)
