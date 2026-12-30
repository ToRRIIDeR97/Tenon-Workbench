import { createEffect, createSignal, untrack, type Accessor } from "solid-js"

export function createCommitted<T>(source: Accessor<T>): Accessor<T> {
  const [value, setValue] = createSignal(untrack(source))
  createEffect(() => {
    const next = source()
    setValue(() => next)
  })
  return value
}
