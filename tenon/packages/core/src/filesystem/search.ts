export * as FileSystemSearch from "./search"

import { makeLocationNode } from "../effect/app-node"
import { Entry, Match } from "@tenon/schema/filesystem"
import path from "path"
import { Clock, Context, Duration, Effect, Layer, Option } from "effect"
import { Fff } from "#fff"
import fuzzysort from "fuzzysort"
import type { FileSystem } from "../filesystem"
import { FSUtil } from "../fs-util"
import { Location } from "../location"
import { Native } from "../native"
import { Ripgrep } from "../ripgrep"
import { RelativePath } from "../schema"
import { Flag } from "../flag/flag"
import { EventV2 } from "../event"
import { Watcher } from "./watcher"

export interface Interface {
  readonly find: (input: FileSystem.FindInput) => Effect.Effect<FileSystem.Entry[]>
  readonly glob: (input: FileSystem.GlobInput) => Effect.Effect<readonly FileSystem.Entry[]>
  readonly grep: (input: FileSystem.GrepInput) => Effect.Effect<readonly FileSystem.Match[]>
}

export class Service extends Context.Service<Service, Interface>()("@tenon/v2/FileSystem/Search") {}

export const LISTING_TTL = Duration.seconds(3)
export const WATCHED_LISTING_TTL = Duration.seconds(30)

export const NATIVE_FILTER_FROM = 20_000

const IGNORE_FILES = new Set([".gitignore", ".ignore"])

const containedPath = (fs: FSUtil.Interface, directory: string) =>
  Effect.fnUntraced(function* (inputPath: string | undefined) {
    const target = path.resolve(directory, inputPath ?? ".")
    if (!FSUtil.contains(directory, target)) {
      return yield* Effect.die(new Error(`Path escapes location: ${inputPath ?? "."}`))
    }
    const root = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => directory))
    const realTarget = yield* fs.realPath(target).pipe(Effect.orDie)
    if (!FSUtil.contains(root, realTarget)) {
      return yield* Effect.die(new Error(`Path escapes location: ${inputPath ?? "."}`))
    }
    return realTarget
  })

export const ripgrepLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const location = yield* Location.Service
    const ripgrep = yield* Ripgrep.Service
    const watcher = Option.getOrUndefined(yield* Effect.serviceOption(Watcher.Service))
    const events = Option.getOrUndefined(yield* Effect.serviceOption(EventV2.Service))
    let builtAt = 0
    const [cached, invalidate] = yield* Effect.cachedInvalidateWithTTL(
      Effect.gen(function* () {
        builtAt = yield* Clock.currentTimeMillis
        const indexed = yield* Effect.promise(() => Native.indexWorkspace(location.directory, 100_000))
        if (indexed) {
          return {
            files: indexed.files.map((file) => file.replaceAll("\\", "/")),
            directories: indexed.directories.map(
              (directory) => `${directory.replaceAll("\\", "/").replace(/\/+$/, "")}${path.sep}`,
            ),
          }
        }
        const entries = yield* ripgrep
          .find({ cwd: location.directory, pattern: "*", limit: 100_000 })
          .pipe(Effect.orDie)
        const files = entries.map((entry) => entry.path)
        const directories = new Set<string>()
        for (const file of files) {
          const parts = file.replaceAll("\\", "/").split("/")
          parts.slice(0, -1).forEach((_, index) => directories.add(parts.slice(0, index + 1).join("/") + path.sep))
        }
        return { files, directories: [...directories] }
      }),
      WATCHED_LISTING_TTL,
    )
    if (events) {
      const unsubscribe = yield* events.listen((event) => {
        if (event.type !== Watcher.Event.Updated.type) return Effect.void
        const update = event.data as { file: string; event: "add" | "change" | "unlink" }
        if (update.event === "change" && !IGNORE_FILES.has(path.basename(update.file))) return Effect.void
        if (!FSUtil.contains(location.directory, update.file)) return Effect.void
        return invalidate
      })
      yield* Effect.addFinalizer(() => unsubscribe)
    }
    const listing = Effect.gen(function* () {
      const age = (yield* Clock.currentTimeMillis) - builtAt
      if (!watcher?.watching?.() && age >= Duration.toMillis(LISTING_TTL)) yield* invalidate
      return yield* cached
    })
    const resolveContained = containedPath(fs, location.directory)
    return Service.of({
      glob: (input) =>
        Effect.gen(function* () {
          const target = yield* resolveContained(input.path)
          const info = yield* fs.stat(target).pipe(Effect.orDie)
          const cwd = info.type === "File" ? path.dirname(target) : target
          return yield* ripgrep
            .glob({
              cwd,
              pattern: input.pattern,
              limit: input.limit ?? Number.MAX_SAFE_INTEGER,
            })
            .pipe(
              Effect.map((result) =>
                result.map((entry) =>
                  Entry.make({
                    ...entry,
                    path: RelativePath.make(path.relative(location.directory, path.resolve(cwd, entry.path))),
                  }),
                ),
              ),
              Effect.orDie,
            )
        }),
      grep: (input) =>
        Effect.gen(function* () {
          const target = yield* resolveContained(input.path)
          const info = yield* fs.stat(target).pipe(Effect.orDie)
          const cwd = info.type === "File" ? path.dirname(target) : target
          return yield* ripgrep
            .grep({
              cwd,
              pattern: input.pattern,
              file: info.type === "File" ? path.basename(target) : undefined,
              include: input.include,
              limit: input.limit ?? Number.MAX_SAFE_INTEGER,
            })
            .pipe(
              Effect.map((result) =>
                result.map((match) =>
                  Match.make({
                    ...match,
                    entry: Entry.make({
                      ...match.entry,
                      path: RelativePath.make(path.relative(location.directory, path.resolve(cwd, match.entry.path))),
                    }),
                  }),
                ),
              ),
              Effect.orDie,
            )
        }),
      find: (input) =>
        Effect.gen(function* () {
          const state = yield* listing
          const items =
            input.type === "file"
              ? state.files
              : input.type === "directory"
                ? state.directories
                : [...state.files, ...state.directories]
          const matches =
            items.length >= NATIVE_FILTER_FROM
              ? yield* Effect.promise(() => Native.fuzzyFilter(input.query, items, input.limit ?? 50))
              : undefined
          const selected = matches
            ? matches.map((item) => item.text)
            : fuzzysort.go(input.query, items, { limit: input.limit ?? 50 }).map((item) => item.target)
          return selected.map((relative) => {
            const type = relative.endsWith(path.sep) ? ("directory" as const) : ("file" as const)
            return Entry.make({
              path: RelativePath.make(relative),
              type,
            })
          })
        }),
    })
  }),
)

export const fffLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const location = yield* Location.Service
    const resolveContained = containedPath(fs, location.directory)
    const result = yield* Effect.try({
      try: () =>
        Fff.create({
          basePath: location.directory,
          aiMode: true,
          disableMmapCache: true,
          disableContentIndexing: true,
        }),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((error) => Effect.logWarning("failed to initialize fff", { error }).pipe(Effect.as(undefined))),
    )
    if (!result?.ok) {
      if (result) yield* Effect.logWarning("failed to initialize fff", { error: result.error })
      return Service.of({
        find: () => Effect.succeed([]),
        glob: () => Effect.succeed([]),
        grep: () => Effect.succeed([]),
      })
    }
    yield* Effect.addFinalizer(() => Effect.sync(() => result.value.destroy()).pipe(Effect.ignore))
    return Service.of({
      glob: (input) =>
        Effect.gen(function* () {
          if (input.path) yield* resolveContained(input.path)
          const prefix = input.path?.replaceAll("\\", "/").replace(/\/$/, "")
          const found = result.value.glob(prefix ? `${prefix}/${input.pattern}` : input.pattern, {
            pageIndex: 0,
            pageSize: input.limit,
          })
          if (!found.ok) throw found.error
          return found.value.items.map((item) =>
            Entry.make({
              path: RelativePath.make(item.relativePath.replaceAll("\\", "/")),
              type: "file",
            }),
          )
        }),
      grep: (input) =>
        Effect.gen(function* () {
          if (input.path) yield* resolveContained(input.path)
          const prefix = input.path?.replaceAll("\\", "/").replace(/\/$/, "")
          const found = result.value.grep(
            [prefix ? `${prefix}/**` : undefined, input.include, input.pattern]
              .filter((value) => value !== undefined)
              .join(" "),
            { mode: "regex", pageSize: input.limit, timeBudgetMs: 1_500 },
          )
          if (!found.ok) throw found.error
          return found.value.items.map((match) => {
            const bytes = Buffer.from(match.lineContent)
            return Match.make({
              entry: Entry.make({
                path: RelativePath.make(match.relativePath.replaceAll("\\", "/")),
                type: "file",
              }),
              line: match.lineNumber,
              offset: match.byteOffset,
              text: match.lineContent.length > 2_000 ? match.lineContent.slice(0, 2_000) + "..." : match.lineContent,
              submatches: match.matchRanges.map(([start, end]) => ({
                text: bytes.subarray(start, end).toString("utf8"),
                start,
                end,
              })),
            })
          })
        }),
      find: (input) =>
        Effect.sync(() => {
          const options = { pageIndex: 0, pageSize: input.limit ?? 50 }
          const items = (() => {
            if (input.type === "file") {
              const found = result.value.fileSearch(input.query.trim(), options)
              if (!found.ok) throw found.error
              return found.value.items.map((item, index) => ({
                path: item.relativePath,
                type: "file" as const,
                score: found.value.scores[index]?.total ?? 0,
              }))
            }
            if (input.type === "directory") {
              const found = result.value.directorySearch(input.query.trim(), options)
              if (!found.ok) throw found.error
              return found.value.items.map((item, index) => ({
                path: item.relativePath,
                type: "directory" as const,
                score: found.value.scores[index]?.total ?? 0,
              }))
            }
            const found = result.value.mixedSearch(input.query.trim(), options)
            if (!found.ok) throw found.error
            return found.value.items.map((item, index) => ({
              path: item.item.relativePath,
              type: item.type,
              score: found.value.scores[index]?.total ?? 0,
            }))
          })()
          return items
            .sort((a, b) => b.score - a.score || a.path.length - b.path.length)
            .map((item) => {
              const relative = item.path.replaceAll("\\", "/").replace(/\/$/, "")
              return Entry.make({
                path: RelativePath.make(relative + (item.type === "directory" ? path.sep : "")),
                type: item.type,
              })
            })
        }),
    })
  }),
)

const layer = Layer.unwrap(Effect.sync(() => (Flag.TENON_DISABLE_FFF || !Fff.available() ? ripgrepLayer : fffLayer)))

export const locationLayer = layer

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [FSUtil.node, Location.node, Ripgrep.node, Watcher.node, EventV2.node],
})
