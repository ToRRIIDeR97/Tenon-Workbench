export * as State from "./state"

import { Context, Effect, Scope, Semaphore } from "effect"

type TransformCallback<DraftApi> = (draft: DraftApi) => Effect.Effect<void> | void
export type MakeDraft<State, DraftApi> = (state: State) => DraftApi

export interface Registration {
  readonly dispose: Effect.Effect<void>
}

export type Transform<DraftApi> = (
  transform: TransformCallback<DraftApi>,
) => Effect.Effect<Registration, never, Scope.Scope>

export type Reload = () => Effect.Effect<void>

export interface Transformable<DraftApi> {
  readonly transform: Transform<DraftApi>
  readonly reload: Reload
}

type Batch = {
  readonly reloads: Set<Reload>
  readonly committed: Effect.Effect<void>[]
  closed: boolean
}

const CurrentBatch = Context.Reference<Batch | undefined>("@tenon/State/CurrentBatch", {
  defaultValue: () => undefined,
})

const openBatch = Effect.map(CurrentBatch, (batch) => (batch?.closed ? undefined : batch))

export function batch<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    if (yield* openBatch) return yield* effect
    const pending: Batch = { reloads: new Set(), committed: [], closed: false }
    return yield* Effect.gen(function* () {
      const result = yield* effect.pipe(Effect.provideService(CurrentBatch, pending))
      yield* Effect.forEach(pending.reloads, (reload) => reload(), { discard: true })
      return result
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          pending.closed = true
          return Effect.all(pending.committed, { discard: true })
        }),
      ),
    )
  })
}

export function afterCommit(effect: Effect.Effect<void>) {
  return Effect.gen(function* () {
    const current = yield* openBatch
    if (!current) return yield* effect
    current.committed.push(effect)
  })
}

export interface Options<State, DraftApi> {
  readonly initial: () => State
  readonly draft: MakeDraft<State, DraftApi>
  readonly finalize?: (draft: DraftApi) => Effect.Effect<void>
}

export interface Interface<State, DraftApi> extends Transformable<DraftApi> {
  readonly get: () => State
}

export function create<State, DraftApi>(options: Options<State, DraftApi>): Interface<State, DraftApi> {
  let state = options.initial()
  let transforms: { run: TransformCallback<DraftApi> }[] = []
  const semaphore = Semaphore.makeUnsafe(1)

  const commit = Effect.fn("State.commit")(function* (next: State) {
    const api = options.draft(next)
    if (options.finalize) yield* options.finalize(api)
    state = next
  })

  const apply = (transform: TransformCallback<DraftApi>, draft: DraftApi) =>
    Effect.suspend(() => {
      const result = transform(draft)
      return Effect.isEffect(result) ? Effect.asVoid(result).pipe(Effect.orDie) : Effect.void
    })

  const materialize = Effect.fnUntraced(function* () {
    const next = options.initial()
    const api = options.draft(next)
    for (const transform of transforms) yield* apply(transform.run, api).pipe(Effect.withSpan("State.reload.update"))
    yield* commit(next)
  })

  const reload = () => semaphore.withPermit(materialize())

  const result: Interface<State, DraftApi> = {
    get: () => state,
    transform: Effect.fn("State.transform")(function* (update) {
      const scope = yield* Scope.Scope
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const transform = { run: update }
          let active = true
          const dispose = Effect.uninterruptible(
            semaphore.withPermit(
              Effect.suspend(() => {
                if (!active) return Effect.void
                active = false
                transforms = transforms.filter((item) => item !== transform)
                return Effect.gen(function* () {
                  const batch = yield* openBatch
                  if (batch) {
                    batch.reloads.add(reload)
                    return
                  }
                  yield* materialize()
                })
              }),
            ),
          )
          yield* semaphore.withPermit(
            Effect.sync(() => {
              transforms = [...transforms, transform]
            }),
          )
          yield* Scope.addFinalizer(scope, dispose)
          const batch = yield* openBatch
          if (batch) batch.reloads.add(reload)
          else yield* reload()
          return { dispose }
        }),
      )
    }),
    reload,
  }
  return result
}
