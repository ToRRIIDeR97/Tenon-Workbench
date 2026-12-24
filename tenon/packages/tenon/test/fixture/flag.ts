import type { WorkspaceV2 } from "@tenon/core/workspace"
import { Flag } from "@tenon/core/flag/flag"
import { Effect, Scope } from "effect"

export function withFixedWorkspaceID(id: WorkspaceV2.ID): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const previous = Flag.TENON_WORKSPACE_ID
    Flag.TENON_WORKSPACE_ID = id
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        Flag.TENON_WORKSPACE_ID = previous
      }),
    )
  })
}
