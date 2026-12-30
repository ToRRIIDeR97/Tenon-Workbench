import { Effect } from "effect"

export const yieldToRequests = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
