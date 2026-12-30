import { afterEach, describe, expect, test } from "bun:test"
import {
  createComponent,
  createResource,
  createSignal,
  lazy,
  Show,
  startTransition,
  Suspense,
  type JSX,
} from "solid-js"
import { render } from "solid-js/web"
import { KeepVisible } from "../src/utils/keep-visible"

const cleanups: Array<() => void> = []
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()))

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function mount(content: () => JSX.Element, keep: boolean) {
  const root = document.createElement("div")
  cleanups.push(
    render(
      () =>
        createComponent(Suspense, {
          fallback: "fallback",
          get children() {
            if (!keep) return content()
            return createComponent(KeepVisible, {
              get children() {
                return content()
              },
            })
          },
        }),
      root,
    ),
  )
  return root
}

function pageWithLatePanel() {
  const [open, setOpen] = createSignal(false)
  const loaded = Promise.withResolvers<string>()
  const Panel = () => {
    const [value] = createResource(() => loaded.promise)
    return (() => value() ?? "…") as unknown as JSX.Element
  }
  const page = () => [
    "page ",
    createComponent(Show, {
      get when() {
        return open()
      },
      get children() {
        return createComponent(Panel, {})
      },
    }),
  ]
  return { page, setOpen, loaded }
}

describe("KeepVisible", () => {
  test("a panel that loads later no longer replaces the page", async () => {
    const plain = pageWithLatePanel()
    const blanked = mount(plain.page, false)
    plain.setOpen(true)
    expect(blanked.textContent).toBe("fallback")

    const kept = pageWithLatePanel()
    const root = mount(kept.page, true)
    kept.setOpen(true)
    expect(root.textContent).toBe("page …")
    kept.loaded.resolve("ready")
    await tick()
    expect(root.textContent).toBe("page ready")
  })

  test("the first load still shows the fallback until it is ready", async () => {
    const loaded = Promise.withResolvers<{ default: () => JSX.Element }>()
    const Page = lazy(() => loaded.promise)
    const root = mount(() => createComponent(Page, {}), true)
    expect(root.textContent).toBe("fallback")
    loaded.resolve({ default: () => "page" })
    await tick()
    expect(root.textContent).toBe("page")
  })

  test("a navigation keeps the old page until the next one has loaded", async () => {
    const loaded = Promise.withResolvers<{ default: () => JSX.Element }>()
    const Next = lazy(() => loaded.promise)
    const [next, setNext] = createSignal(false)
    const root = mount(
      () =>
        createComponent(Show, {
          get when() {
            return next()
          },
          fallback: "old page",
          get children() {
            return createComponent(Next, {})
          },
        }),
      true,
    )
    void startTransition(() => setNext(true))
    await tick()
    expect(root.textContent).toBe("old page")
    loaded.resolve({ default: () => "new page" })
    await tick()
    await tick()
    expect(root.textContent).toBe("new page")
  })
})
