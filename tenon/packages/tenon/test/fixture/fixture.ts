import { deflateSync } from "node:zlib"
import { $ } from "bun"
import { ConfigV1 } from "@tenon/core/v1/config/config"
import { mkdtempSync, rmSync, symlinkSync } from "fs"
import * as fs from "fs/promises"
import os from "os"
import path from "path"
import { Effect, Context, Layer } from "effect"
import type * as PlatformError from "effect/PlatformError"
import type * as Scope from "effect/Scope"
import { CrossSpawnSpawner } from "@tenon/core/cross-spawn-spawner"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { ChildProcessSpawner } from "effect/process"
import type { Config } from "@/config/config"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { InstanceRef } from "../../src/effect/instance-ref"
import { InstanceBootstrap } from "../../src/project/bootstrap-service"
import type { InstanceContext } from "../../src/project/instance-context"
import { InstanceRuntime } from "../../src/project/instance-runtime"
import { InstanceStore } from "../../src/project/instance-store"
import { TestLLMServer } from "../lib/llm-server"

const noopBootstrap = Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void }))
// Windows only creates symlinks with Developer Mode or elevation, so symlink tests skip without it.
export const canSymlink = (() => {
  if (process.platform !== "win32") return true
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-symlink-"))
  try {
    symlinkSync(path.join(dir, "target"), path.join(dir, "link"))
    return true
  } catch {
    return false
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})()

export const testInstanceStoreLayer = LayerNode.compile(InstanceStore.node, [
  [InstanceStore.bootstrapNode, noopBootstrap],
])

export async function provideTestInstance<R>(input: {
  directory: string
  init?: Effect.Effect<void>
  fn: (ctx: InstanceContext) => R
}) {
  const ctx = await InstanceRuntime.load({ directory: input.directory })
  try {
    if (input.init) await Effect.runPromise(input.init.pipe(Effect.provideService(InstanceRef, ctx)))
    return await input.fn(ctx)
  } finally {
    await InstanceRuntime.disposeInstance(ctx)
  }
}

export async function withTestInstance<R>(input: { directory: string; fn: (ctx: InstanceContext) => R }) {
  return input.fn(await InstanceRuntime.load({ directory: input.directory }))
}

export async function reloadTestInstance(input: { directory: string }) {
  return InstanceRuntime.reloadInstance(input)
}

export async function disposeAllInstances() {
  await InstanceRuntime.disposeAllInstances()
}

// Strip null bytes from paths (defensive fix for CI environment issues)
function sanitizePath(p: string): string {
  return p.replace(/\0/g, "")
}

function exists(dir: string) {
  return fs
    .stat(dir)
    .then(() => true)
    .catch(() => false)
}

function clean(dir: string) {
  return fs.rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  })
}

async function stop(dir: string) {
  if (!(await exists(path.join(dir, ".git", "fsmonitor--daemon")))) return
  await $`git fsmonitor--daemon stop`.cwd(dir).quiet().nothrow()
}

const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
const EMPTY_TREE_OBJECT = deflateSync(Buffer.from("tree 0\0"))

type GitTemplate = {
  gitDir: string
  headRef: string
}

let gitTemplatePromise: Promise<GitTemplate> | undefined

function getGitTemplate(): Promise<GitTemplate> {
  if (gitTemplatePromise) return gitTemplatePromise
  gitTemplatePromise = (async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-git-template-"))
    process.once("exit", () => {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {}
    })
    await $`git init`.cwd(dir).quiet()
    await $`git config core.fsmonitor false`.cwd(dir).quiet()
    await $`git config commit.gpgsign false`.cwd(dir).quiet()
    await $`git config user.email "test@opencode.test"`.cwd(dir).quiet()
    await $`git config user.name "Test"`.cwd(dir).quiet()
    const gitDir = path.join(dir, ".git")
    const emptyTreeDir = path.join(gitDir, "objects", EMPTY_TREE_SHA.slice(0, 2))
    await fs.mkdir(emptyTreeDir, { recursive: true })
    await fs.writeFile(path.join(emptyTreeDir, EMPTY_TREE_SHA.slice(2)), EMPTY_TREE_OBJECT)
    const head = (await fs.readFile(path.join(gitDir, "HEAD"), "utf8")).trim()
    const headRef = head.startsWith("ref: ") ? head.slice(5).trim() : "refs/heads/master"
    return { gitDir, headRef }
  })()
  return gitTemplatePromise
}

async function initGitRepo(dir: string) {
  const template = await getGitTemplate()
  const gitDir = path.join(dir, ".git")
  await fs.cp(template.gitDir, gitDir, { recursive: true })
  const timestamp = Math.floor(Date.now() / 1000)
  const body = `tree ${EMPTY_TREE_SHA}\nauthor Test <test@opencode.test> ${timestamp} +0000\ncommitter Test <test@opencode.test> ${timestamp} +0000\n\nroot commit ${dir}\n`
  const raw = Buffer.from(`commit ${Buffer.byteLength(body)}\0${body}`)
  const sha = new Bun.CryptoHasher("sha1").update(raw).digest("hex")
  const objDir = path.join(gitDir, "objects", sha.slice(0, 2))
  await fs.mkdir(objDir, { recursive: true })
  await fs.writeFile(path.join(objDir, sha.slice(2)), deflateSync(raw))
  const refPath = path.join(gitDir, ...template.headRef.split("/"))
  await fs.mkdir(path.dirname(refPath), { recursive: true })
  await fs.writeFile(refPath, `${sha}\n`)
}

type TmpDirOptions<T> = {
  git?: boolean
  config?: Partial<ConfigV1.Info>
  init?: (dir: string) => Promise<T>
  dispose?: (dir: string) => Promise<T>
}
export async function tmpdir<T>(options?: TmpDirOptions<T>) {
  const dirpath = sanitizePath(path.join(os.tmpdir(), "opencode-test-" + Math.random().toString(36).slice(2)))
  await fs.mkdir(dirpath, { recursive: true })
  if (options?.git) {
    await initGitRepo(dirpath)
  }
  if (options?.config) {
    await Bun.write(
      path.join(dirpath, "opencode.json"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        ...options.config,
      }),
    )
  }
  const realpath = sanitizePath(await fs.realpath(dirpath))
  const extra = await options?.init?.(realpath)
  const result = {
    [Symbol.asyncDispose]: async () => {
      try {
        await options?.dispose?.(realpath)
      } finally {
        if (options?.git) await stop(realpath).catch(() => undefined)
        await clean(realpath).catch(() => undefined)
      }
    },
    path: realpath,
    extra: extra as T,
  }
  return result
}

export function tmpdirScoped<E = never, R = never>(options?: {
  git?: boolean
  config?: Partial<ConfigV1.Info> | (() => Partial<ConfigV1.Info>)
  init?: (directory: string) => Effect.Effect<void, E, R>
}) {
  return Effect.gen(function* () {
    const dirpath = sanitizePath(path.join(os.tmpdir(), "opencode-test-" + Math.random().toString(36).slice(2)))
    yield* Effect.promise(() => fs.mkdir(dirpath, { recursive: true }))
    const dir = sanitizePath(yield* Effect.promise(() => fs.realpath(dirpath)))

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        if (options?.git) await stop(dir).catch(() => undefined)
        await clean(dir).catch(() => undefined)
      }),
    )

    if (options?.git) {
      yield* Effect.promise(() => initGitRepo(dir))
    }

    if (options?.config) {
      const resolved = typeof options.config === "function" ? options.config() : options.config
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(dir, "opencode.json"),
          JSON.stringify({ $schema: "https://opencode.ai/config.json", ...resolved }),
        ),
      )
    }

    if (options?.init) yield* options.init(dir)

    return dir
  })
}

export const provideInstance =
  (directory: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | InstanceStore.Service> =>
    InstanceStore.Service.use((store) => store.provide({ directory }, self))

export const provideInstanceEffect =
  (directory: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | InstanceStore.Service> =>
    InstanceStore.Service.use((store) => store.provide({ directory }, self))

export const reloadInstance = (input: InstanceStore.LoadInput) =>
  InstanceStore.Service.use((store) => store.reload(input))

export const disposeAllInstancesEffect = InstanceStore.Service.use((store) => store.disposeAll())

export function provideTmpdirInstance<A, E, R>(
  self: (path: string) => Effect.Effect<A, E, R>,
  options?: { git?: boolean; config?: Partial<ConfigV1.Info> | (() => Partial<ConfigV1.Info>) },
) {
  return Effect.gen(function* () {
    const path = yield* tmpdirScoped(options)
    return yield* self(path).pipe(provideInstance(path))
  }).pipe(Effect.provide(testInstanceStoreLayer))
}

export class TestInstance extends Context.Service<TestInstance, { readonly directory: string }>()("@test/Instance") {}

export const requireInstance = Effect.gen(function* () {
  const instance = yield* InstanceRef
  if (!instance) return yield* Effect.die(new Error("missing test instance"))
  return instance
})

export const withTmpdirInstance =
  <E2 = never, R2 = never>(options?: {
    git?: boolean
    config?: Partial<ConfigV1.Info> | (() => Partial<ConfigV1.Info>)
    init?: (directory: string) => Effect.Effect<void, E2, R2>
  }) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped(options)
      return yield* self.pipe(Effect.provideService(TestInstance, { directory }), provideInstanceEffect(directory))
    }).pipe(Effect.provide(testInstanceStoreLayer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node)))

export function provideTmpdirServer<A, E, R>(
  self: (input: { dir: string; llm: TestLLMServer["Service"] }) => Effect.Effect<A, E, R>,
  options?: { git?: boolean; config?: (url: string) => Partial<ConfigV1.Info> },
): Effect.Effect<
  A,
  E | PlatformError.PlatformError,
  R | TestLLMServer | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  return Effect.gen(function* () {
    const llm = yield* TestLLMServer
    return yield* provideTmpdirInstance((dir) => self({ dir, llm }), {
      git: options?.git,
      config: options?.config?.(llm.url),
    })
  })
}
