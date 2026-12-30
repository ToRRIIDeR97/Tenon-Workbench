import { describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { define } from "@opencode-ai/plugin/v2/effect"
import { AgentV2 } from "@tenon/core/agent"
import { Catalog } from "@tenon/core/catalog"
import { CommandV2 } from "@tenon/core/command"
import { PluginV2 } from "@tenon/core/plugin"
import { ProviderV2 } from "@tenon/core/provider"
import { Reference } from "@tenon/core/reference"
import { SkillV2 } from "@tenon/core/skill"
import { State } from "@tenon/core/state"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)

describe("PluginV2", () => {
  it.effect("waits for a plugin and returns immediately once active", () =>
    Effect.gen(function* () {
      const plugins = yield* PluginV2.Service
      const id = PluginV2.ID.make("waited")
      const waiting = yield* plugins.wait(id).pipe(Effect.forkChild)

      yield* plugins.add(id, () => Effect.void)
      yield* Fiber.join(waiting)
      yield* plugins.wait(id)
    }),
  )

  it.effect("propagates plugin activation defects to waiters", () =>
    Effect.gen(function* () {
      const plugins = yield* PluginV2.Service
      const id = PluginV2.ID.make("failed")
      const waiting = yield* plugins.wait(id).pipe(Effect.exit, Effect.forkChild)

      const added = yield* plugins.add(id, () => Effect.die("boom")).pipe(Effect.exit)
      const pending = yield* Fiber.join(waiting)
      const later = yield* plugins.wait(id).pipe(Effect.exit)

      expect(Exit.isFailure(added)).toBe(true)
      expect(Exit.isFailure(pending)).toBe(true)
      expect(Exit.isFailure(later)).toBe(true)
    }),
  )

  it.effect("adds, replaces, and removes plugins", () =>
    Effect.gen(function* () {
      const plugins = yield* PluginV2.Service
      const agents = yield* AgentV2.Service
      let description = "first"

      const managed = () =>
        define({
          id: "managed",
          effect: (ctx) =>
            ctx.agent
              .transform((agents) =>
                agents.update("configured", (agent) => {
                  agent.description = description
                }),
              )
              .pipe(Effect.asVoid),
        })

      yield* plugins.add(PluginV2.ID.make("managed"), managed().effect)

      expect((yield* agents.get(AgentV2.ID.make("configured")))?.description).toBe("first")

      description = "second"
      yield* plugins.add(PluginV2.ID.make("managed"), managed().effect)
      expect((yield* agents.get(AgentV2.ID.make("configured")))?.description).toBe("second")

      yield* plugins.remove(PluginV2.ID.make("managed"))
      expect(yield* agents.get(AgentV2.ID.make("configured"))).toBeUndefined()
    }),
  )

  it.effect("releases waiters only once the batched state of the plugin can be read", () =>
    Effect.gen(function* () {
      const plugins = yield* PluginV2.Service
      const agents = yield* AgentV2.Service
      const references = yield* Reference.Service
      const commands = yield* CommandV2.Service
      const skills = yield* SkillV2.Service
      const catalog = yield* Catalog.Service
      const id = PluginV2.ID.make("batched")
      const added = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const read = Effect.gen(function* () {
        yield* plugins.wait(id)
        return {
          agent: (yield* agents.get(AgentV2.ID.make("batched")))?.description,
          references: (yield* references.list()).map((item) => item.name),
          command: (yield* commands.get("batched"))?.template,
          skills: (yield* skills.sources()).length,
          provider: (yield* catalog.provider.get(ProviderV2.ID.make("batched")))?.name,
        }
      })
      const early = yield* read.pipe(Effect.forkChild({ startImmediately: true }))
      const batch = yield* State.batch(
        Effect.gen(function* () {
          yield* plugins.add(id, (ctx) =>
            Effect.gen(function* () {
              yield* ctx.agent.transform((draft) =>
                draft.update("batched", (agent) => {
                  agent.description = "ready"
                }),
              )
              yield* ctx.reference.transform((draft) => draft.add("docs", { type: "local", path: "/docs" }))
              yield* ctx.command.transform((draft) =>
                draft.update("batched", (command) => {
                  command.template = "ready"
                }),
              )
              yield* ctx.skill.transform((draft) => draft.source({ type: "directory", path: "/skills" }))
              yield* ctx.catalog.transform((draft) =>
                draft.provider.update("batched", (provider) => {
                  provider.name = "ready"
                }),
              )
            }),
          )
          yield* Deferred.succeed(added, undefined)
          yield* Deferred.await(release)
        }),
      ).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(added)
      const late = yield* read.pipe(Effect.forkChild({ startImmediately: true }))
      for (let index = 0; index < 10; index++) yield* Effect.yieldNow

      expect([early.pollUnsafe(), late.pollUnsafe()]).toEqual([undefined, undefined])
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(batch)
      const expected = { agent: "ready", references: ["docs"], command: "ready", skills: 1, provider: "ready" }
      expect(yield* Fiber.join(early)).toEqual(expected)
      expect(yield* Fiber.join(late)).toEqual(expected)
    }),
  )

  it.effect("releases waiters when a batch fails after the plugin was added", () =>
    Effect.gen(function* () {
      const plugins = yield* PluginV2.Service
      const id = PluginV2.ID.make("abandoned")
      const waiting = yield* plugins.wait(id).pipe(Effect.forkChild({ startImmediately: true }))

      const batch = yield* State.batch(
        plugins.add(id, () => Effect.void).pipe(Effect.andThen(Effect.die("boom"))),
      ).pipe(Effect.exit)

      expect(Exit.isFailure(batch)).toBe(true)
      yield* Fiber.join(waiting)
    }),
  )

  it.effect("does not strand waiters for plugins added by work that outlives its batch", () =>
    Effect.gen(function* () {
      const plugins = yield* PluginV2.Service
      const id = PluginV2.ID.make("late")
      const start = yield* Deferred.make<void>()

      const adding = yield* State.batch(
        Deferred.await(start).pipe(
          Effect.andThen(plugins.add(id, () => Effect.void)),
          Effect.forkChild({ startImmediately: true }),
        ),
      )
      yield* Deferred.succeed(start, undefined)
      yield* Fiber.join(adding)
      yield* plugins.wait(id)
    }),
  )
})
