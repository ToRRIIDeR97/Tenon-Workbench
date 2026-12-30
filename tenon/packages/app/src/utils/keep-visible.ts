import { children, createRenderEffect, getOwner, type JSX, untrack } from "solid-js"

type SuspenseStore = { increment: () => void; decrement: () => void; resolved?: boolean }

const isSuspenseStore = (value: unknown): value is SuspenseStore =>
  typeof value === "object" && value !== null && "increment" in value && "decrement" in value

export function KeepVisible(props: { children: JSX.Element }) {
  let content: JSX.Element
  createRenderEffect(() => {
    untrack(() => {
      keepBoundaryVisible()
      content = children(() => props.children) as unknown as JSX.Element
    })
  })
  return content
}

function keepBoundaryVisible() {
  const owner = getOwner()
  const contexts: Record<symbol, unknown> = owner?.context ?? {}
  const key = Object.getOwnPropertySymbols(contexts).find((symbol) => isSuspenseStore(contexts[symbol]))
  const boundary = key && contexts[key]
  if (owner && key && isSuspenseStore(boundary)) {
    const kept = Object.create(boundary, {
      increment: { value: () => void (boundary.resolved || boundary.increment()) },
      decrement: { value: () => void (boundary.resolved || boundary.decrement()) },
    })
    owner.context = { ...contexts, [key]: kept }
  }
}
