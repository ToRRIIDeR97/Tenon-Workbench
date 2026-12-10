import { afterEach, describe, expect, test } from "bun:test"
import { browserCovered } from "../src/pages/session/browser-cover"

const stage = { left: 800, top: 60, right: 1280, bottom: 800, width: 480, height: 740 }

function mountDialog(attrs: string, rect: { left: number; top: number; right: number; bottom: number }) {
  const el = document.createElement("div")
  el.innerHTML = `<div ${attrs}></div>`
  const dialog = el.firstElementChild as HTMLElement
  dialog.getBoundingClientRect = () =>
    ({
      ...rect,
      width: rect.right - rect.left,
      height: rect.bottom - rect.top,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }) as DOMRect
  document.body.appendChild(el)
  return dialog
}

afterEach(() => {
  document.body.innerHTML = ""
})

describe("browserCovered", () => {
  test("a non-modal popover outside the browser area does not cover the browser", () => {
    mountDialog('role="dialog"', { left: 320, top: 400, right: 680, bottom: 720 })
    expect(browserCovered(document, stage)).toBe(false)
  })

  test("a non-modal popover overlapping the browser area covers the browser", () => {
    mountDialog('role="dialog"', { left: 720, top: 400, right: 920, bottom: 720 })
    expect(browserCovered(document, stage)).toBe(true)
  })

  test("a modal dialog always covers the browser regardless of its rect", () => {
    mountDialog('role="dialog" aria-modal="true"', { left: 100, top: 100, right: 400, bottom: 400 })
    expect(browserCovered(document, stage)).toBe(true)
  })

  test("an expanded dialog-stack entry always covers the browser", () => {
    const stack = document.createElement("div")
    stack.setAttribute("data-component", "dialog-stack")
    const entry = document.createElement("div")
    entry.setAttribute("data-expanded", "")
    stack.appendChild(entry)
    document.body.appendChild(stack)
    expect(browserCovered(document, stage)).toBe(true)
  })
})
