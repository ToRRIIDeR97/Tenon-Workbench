import { expect, test } from "bun:test"
import { createMemo, createRenderEffect, createResource, createRoot, createSignal, startTransition } from "solid-js"
import { createComponent, Suspense } from "solid-js"
import { createCommitted } from "../src/utils/committed"

async function rowAddedDuringNavigation(wrap: (source: () => string) => () => string) {
  return createRoot(async (dispose) => {
    const [page, setPage] = createSignal("old")
    const [rows, setRows] = createSignal(0)
    const seen: string[] = []
    let finish = (_: string) => {}
    const active = wrap(createMemo(() => page()))
    createComponent(Suspense, {
      get children() {
        const [data] = createResource(page, (name) =>
          name === "old" ? name : new Promise<string>((resolve) => (finish = resolve)),
        )
        createRenderEffect(() => data())
        return undefined
      },
    })
    createRenderEffect(() => {
      if (rows() === 0) return
      createRenderEffect(() => seen.push(active()))
    })
    await Promise.resolve()
    const navigated = startTransition(() => setPage("new"))
    await new Promise((resolve) => setTimeout(resolve, 5))
    setRows(1)
    await new Promise((resolve) => setTimeout(resolve, 5))
    finish("new")
    await navigated
    await new Promise((resolve) => setTimeout(resolve, 5))
    dispose()
    return seen
  })
}

test("a row added while a page is still opening hears about the page once it is open", async () => {
  expect(await rowAddedDuringNavigation((source) => source)).toEqual(["old"])
  expect(await rowAddedDuringNavigation(createCommitted)).toEqual(["old", "new"])
})
