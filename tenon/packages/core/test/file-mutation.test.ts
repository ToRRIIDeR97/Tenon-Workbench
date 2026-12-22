import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { FileMutation } from "@tenon/core/file-mutation"
import { Location } from "@tenon/core/location"
import { LocationMutation } from "@tenon/core/location-mutation"
import { AbsolutePath } from "@tenon/core/schema"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

function provide(directory: string) {
  const activeLocation = Layer.succeed(
    Location.Service,
    Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
  )
  return Effect.provide(
    AppNodeBuilder.build(LayerNode.group([LocationMutation.node, FileMutation.node]), [
      [Location.node, activeLocation],
    ]),
  )
}

function withTmp<A, E, R>(f: (directory: string) => Effect.Effect<A, E, R>) {
  return Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ).pipe(Effect.flatMap((tmp) => f(tmp.path)))
}

describe("FileMutation", () => {
  it.live("writes an existing internal file and returns a stable result", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const targetPath = path.join(directory, "hello.txt")
        yield* Effect.promise(() => fs.writeFile(targetPath, "before"))
        const target = yield* (yield* LocationMutation.Service).resolve({ path: "hello.txt" })

        expect(yield* (yield* FileMutation.Service).write({ target, content: "after" })).toEqual({
          operation: "write",
          target: target.canonical,
          resource: "hello.txt",
          existed: true,
        })
        expect(yield* Effect.promise(() => fs.readFile(targetPath, "utf8"))).toBe("after")
      }).pipe(provide(directory)),
    ),
  )

  it.live("writes a prospective internal file and creates parent directories", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const target = yield* (yield* LocationMutation.Service).resolve({
          path: path.join("src", "nested", "hello.txt"),
        })
        const result = yield* (yield* FileMutation.Service).write({ target, content: "hello" })

        expect(result).toEqual({
          operation: "write",
          target: target.canonical,
          resource: "src/nested/hello.txt",
          existed: false,
        })
        expect(yield* Effect.promise(() => fs.readFile(result.target, "utf8"))).toBe("hello")
      }).pipe(provide(directory)),
    ),
  )

  it.live("preserves exactly one BOM for text writes and normalizes created text", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const preservedPath = path.join(directory, "preserved.txt")
        yield* Effect.promise(() => fs.writeFile(preservedPath, "\uFEFFbefore"))
        const preserved = yield* (yield* LocationMutation.Service).resolve({ path: "preserved.txt" })
        const created = yield* (yield* LocationMutation.Service).resolve({ path: "created.txt" })
        const files = yield* FileMutation.Service

        yield* files.writeTextPreservingBom({ target: preserved, content: "\uFEFFafter" })
        yield* files.writeTextPreservingBom({ target: created, content: "\uFEFF\uFEFF\uFEFFcreated" })

        expect(yield* Effect.promise(() => fs.readFile(preservedPath, "utf8"))).toBe("\uFEFFafter")
        expect(yield* Effect.promise(() => fs.readFile(created.canonical, "utf8"))).toBe("\uFEFFcreated")
      }).pipe(provide(directory)),
    ),
  )

  it.live("rejects create when a prospective target appears after resolution", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const targetPath = path.join(directory, "appeared.txt")
        const target = yield* (yield* LocationMutation.Service).resolve({ path: "appeared.txt" })
        yield* Effect.promise(() => fs.writeFile(targetPath, "winner"))

        expect(
          yield* (yield* FileMutation.Service).create({ target, content: "replacement" }).pipe(Effect.flip),
        ).toMatchObject({
          _tag: "FileMutation.TargetExistsError",
        })
        expect(yield* Effect.promise(() => fs.readFile(targetPath, "utf8"))).toBe("winner")
      }).pipe(provide(directory)),
    ),
  )

  it.live("creates when an existing target disappears after resolution", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const targetPath = path.join(directory, "removed.txt")
        yield* Effect.promise(() => fs.writeFile(targetPath, "before"))
        const target = yield* (yield* LocationMutation.Service).resolve({ path: "removed.txt" })
        yield* Effect.promise(() => fs.rm(targetPath))

        expect(yield* (yield* FileMutation.Service).create({ target, content: "after" })).toEqual({
          operation: "write",
          target: target.canonical,
          resource: "removed.txt",
          existed: false,
        })
        expect(yield* Effect.promise(() => fs.readFile(targetPath, "utf8"))).toBe("after")
      }).pipe(provide(directory)),
    ),
  )

  it.live("removes an existing internal file", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const targetPath = path.join(directory, "remove.txt")
        yield* Effect.promise(() => fs.writeFile(targetPath, "remove"))
        const target = yield* (yield* LocationMutation.Service).resolve({ path: "remove.txt" })
        const result = yield* (yield* FileMutation.Service).remove({ target })

        expect(result).toEqual({
          operation: "remove",
          target: target.canonical,
          resource: "remove.txt",
          existed: true,
        })
        expect(
          yield* Effect.promise(() =>
            fs.stat(targetPath).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(false)
      }).pipe(provide(directory)),
    ),
  )

  it.live("writes an explicitly resolved external target", () =>
    withTmp((directory) =>
      withTmp((outside) =>
        Effect.gen(function* () {
          const targetPath = path.join(outside, "external.txt")
          const target = yield* (yield* LocationMutation.Service).resolve({ path: targetPath })
          const result = yield* (yield* FileMutation.Service).write({ target, content: "external" })

          expect(result).toEqual({
            operation: "write",
            target: target.canonical,
            resource: target.resource,
            existed: false,
          })
          expect(yield* Effect.promise(() => fs.readFile(targetPath, "utf8"))).toBe("external")
        }).pipe(provide(directory)),
      ),
    ),
  )

  it.live("removes an explicitly resolved external target", () =>
    withTmp((directory) =>
      withTmp((outside) =>
        Effect.gen(function* () {
          const targetPath = path.join(outside, "external.txt")
          yield* Effect.promise(() => fs.writeFile(targetPath, "external"))
          const target = yield* (yield* LocationMutation.Service).resolve({ path: targetPath })
          const result = yield* (yield* FileMutation.Service).remove({ target })

          expect(result).toEqual({
            operation: "remove",
            target: target.canonical,
            resource: target.resource,
            existed: true,
          })
          expect(
            yield* Effect.promise(() =>
              fs.stat(targetPath).then(
                () => true,
                () => false,
              ),
            ),
          ).toBe(false)
        }).pipe(provide(directory)),
      ),
    ),
  )

  it.live("reports a missing target as not removed without checking existence first", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const target = yield* (yield* LocationMutation.Service).resolve({ path: "missing.txt" })

        expect(yield* (yield* FileMutation.Service).remove({ target })).toEqual({
          operation: "remove",
          target: target.canonical,
          resource: "missing.txt",
          existed: false,
        })
      }).pipe(provide(directory)),
    ),
  )

  it.live("serializes concurrent writes to the same canonical target", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const targetPath = path.join(directory, "shared.txt")
        yield* Effect.promise(() => fs.writeFile(targetPath, "initial"))
        const contents = Array.from({ length: 24 }, (_, index) => `write ${index} `.repeat(4096))
        const results = yield* Effect.gen(function* () {
          const mutation = yield* LocationMutation.Service
          const files = yield* FileMutation.Service
          const target = yield* mutation.resolve({ path: "shared.txt" })
          return yield* Effect.forEach(contents, (content) => files.write({ target, content }), {
            concurrency: "unbounded",
          })
        }).pipe(provide(directory))

        expect(results.every((result) => result.existed)).toBe(true)
        expect(contents).toContain(yield* Effect.promise(() => fs.readFile(targetPath, "utf8")))
        expect(yield* Effect.promise(() => fs.readdir(directory))).toEqual(["shared.txt"])
      }),
    ),
  )

  it.live("allows only one concurrent conditional write based on the same bytes", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const targetPath = path.join(directory, "shared.txt")
        yield* Effect.promise(() => fs.writeFile(targetPath, "initial"))
        const exits = yield* Effect.gen(function* () {
          const mutation = yield* LocationMutation.Service
          const files = yield* FileMutation.Service
          const target = yield* mutation.resolve({ path: "shared.txt" })
          const expected = new TextEncoder().encode("initial")
          return yield* Effect.forEach(
            Array.from({ length: 12 }, (_, index) => `next ${index}`),
            (content) => files.writeIfUnchanged({ target, expected, content }).pipe(Effect.exit),
            { concurrency: "unbounded" },
          )
        }).pipe(provide(directory))

        const won = exits.flatMap((exit, index) => (exit._tag === "Success" ? [`next ${index}`] : []))
        expect(won).toHaveLength(1)
        expect(
          exits.filter((exit) => exit._tag === "Failure" && String(exit.cause).includes("StaleContentError")),
        ).toHaveLength(11)
        expect(yield* Effect.promise(() => fs.readFile(targetPath, "utf8"))).toBe(won[0])
      }),
    ),
  )

  it.live("rejects a conditional write when target content is already stale", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const targetPath = path.join(directory, "stale.txt")
        yield* Effect.promise(() => fs.writeFile(targetPath, "current"))
        const target = yield* (yield* LocationMutation.Service).resolve({ path: "stale.txt" })

        expect(
          yield* (yield* FileMutation.Service)
            .writeIfUnchanged({ target, expected: new TextEncoder().encode("older"), content: "replacement" })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "FileMutation.StaleContentError", path: target.canonical })
        expect(yield* Effect.promise(() => fs.readFile(targetPath, "utf8"))).toBe("current")
      }).pipe(provide(directory)),
    ),
  )

  it.live("replaces through a temp file, keeps the file mode and leaves no temp file", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const targetPath = path.join(directory, "script.sh")
        yield* Effect.promise(() => fs.writeFile(targetPath, "before"))
        yield* Effect.promise(() => fs.chmod(targetPath, 0o751))
        const target = yield* (yield* LocationMutation.Service).resolve({ path: "script.sh" })
        const files = yield* FileMutation.Service

        yield* files.writeIfUnchanged({ target, expected: new TextEncoder().encode("before"), content: "after" })

        expect(yield* Effect.promise(() => fs.readFile(targetPath, "utf8"))).toBe("after")
        if (process.platform !== "win32") {
          expect((yield* Effect.promise(() => fs.stat(targetPath))).mode & 0o777).toBe(0o751)
        }
        expect(yield* Effect.promise(() => fs.readdir(directory))).toEqual(["script.sh"])
      }).pipe(provide(directory)),
    ),
  )

  it.live("refuses to replace a read-only target", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        if (process.platform === "win32" || process.getuid?.() === 0) return
        const targetPath = path.join(directory, "locked.txt")
        yield* Effect.promise(() => fs.writeFile(targetPath, "locked"))
        yield* Effect.promise(() => fs.chmod(targetPath, 0o444))
        const target = yield* (yield* LocationMutation.Service).resolve({ path: "locked.txt" })

        const error = yield* (yield* FileMutation.Service).write({ target, content: "changed" }).pipe(Effect.flip)
        expect(error).toMatchObject({ _tag: "PlatformError", reason: { _tag: "PermissionDenied" } })
        expect(yield* Effect.promise(() => fs.readFile(targetPath, "utf8"))).toBe("locked")
      }).pipe(provide(directory)),
    ),
  )

  it.live("writes a writable target in place when its directory refuses new files", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        if (process.platform === "win32" || process.getuid?.() === 0) return
        const locked = path.join(directory, "locked")
        const targetPath = path.join(locked, "shared.txt")
        yield* Effect.promise(() => fs.mkdir(locked))
        yield* Effect.promise(() => fs.writeFile(targetPath, "before"))
        yield* Effect.promise(() => fs.chmod(locked, 0o555))

        const result = yield* Effect.gen(function* () {
          const target = yield* (yield* LocationMutation.Service).resolve({ path: "locked/shared.txt" })
          return yield* (yield* FileMutation.Service).write({ target, content: "after" })
        }).pipe(provide(directory), Effect.ensuring(Effect.promise(() => fs.chmod(locked, 0o755))))

        expect(result.existed).toBe(true)
        expect(yield* Effect.promise(() => fs.readFile(targetPath, "utf8"))).toBe("after")
        expect(yield* Effect.promise(() => fs.readdir(locked))).toEqual(["shared.txt"])
      }),
    ),
  )

  it.live("create refuses an existing target and keeps its content", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const targetPath = path.join(directory, "taken.txt")
        yield* Effect.promise(() => fs.writeFile(targetPath, "mine"))
        const exit = yield* Effect.gen(function* () {
          const target = yield* (yield* LocationMutation.Service).resolve({ path: "taken.txt" })
          return yield* (yield* FileMutation.Service).create({ target, content: "theirs" }).pipe(Effect.flip)
        }).pipe(provide(directory))
        expect(exit).toBeInstanceOf(FileMutation.TargetExistsError)
        expect(yield* Effect.promise(() => fs.readFile(targetPath, "utf8"))).toBe("mine")
        expect(yield* Effect.promise(() => fs.readdir(directory))).toEqual(["taken.txt"])
      }),
    ),
  )
})
