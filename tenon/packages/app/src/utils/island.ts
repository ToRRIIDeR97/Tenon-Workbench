import { islands, loadIslands, type Islands, type Translate } from "@tenon/ui-leptos"
import { createEffect, on, onCleanup, onMount, type Accessor } from "solid-js"
import { useLanguage } from "@/context/language"

type Island = { unmount(): void; free(): void }

export function sameFields<T extends object>(a: T, b: T) {
  const keys = Object.keys(a) as (keyof T)[]
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key])
}

export function useIsland<T extends Island>(
  mount: (bindings: Islands, translate: Translate) => T,
  track: Accessor<unknown>,
  update: (island: T, translate: Translate) => void,
) {
  const language = useLanguage()
  const translate: Translate = (key, params) => language.t(key as Parameters<typeof language.t>[0], params)
  const state: { island?: T; disposed?: boolean } = {}
  const start = (bindings: Islands) => {
    if (!state.disposed) state.island = mount(bindings, translate)
  }
  onMount(() => {
    const loaded = islands()
    if (loaded) start(loaded)
    else void loadIslands().then(start, () => loadIslands().then(start))
  })
  createEffect(on([track, language.locale], () => state.island && update(state.island, translate), { defer: true }))
  onCleanup(() => {
    state.disposed = true
    state.island?.unmount()
    state.island?.free()
  })
}
