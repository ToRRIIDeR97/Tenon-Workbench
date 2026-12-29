import { afterEach, expect, test } from "bun:test"
import { createCopyButton, setupCodeCopy } from "@tenon/session-ui/markdown-copy"

const labels = { copy: "Copy", copied: "Copied" }
const template = () => document.createElement("button")

const block = (text: string) => {
  const wrapper = document.createElement("div")
  wrapper.setAttribute("data-component", "markdown-code")
  const code = document.createElement("code")
  code.textContent = text
  wrapper.append(code, createCopyButton(labels, template))
  return wrapper
}

const tooltips = () => document.querySelectorAll('[data-component="tooltip-v2"]:not([data-closed])')

afterEach(() => {
  document.body.innerHTML = ""
})

test("one handler copies the clicked block and one tooltip follows the hovered button", async () => {
  const written: string[] = []
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (value: string) => void written.push(value) },
  })
  const root = document.createElement("div")
  root.append(block("first"), block("second"))
  document.body.append(root)
  const cleanup = setupCodeCopy(root, () => labels)
  const [first, second] = [...root.querySelectorAll("button")]

  expect(first!.getAttribute("aria-label")).toBe("Copy")
  second!.click()
  await Promise.resolve()
  expect(written).toEqual(["second"])
  expect(second!.getAttribute("aria-label")).toBe("Copied")
  expect(first!.getAttribute("aria-label")).toBe("Copy")

  const hover = (target: Element) =>
    target.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }))
  hover(first!)
  await new Promise((resolve) => setTimeout(resolve, 450))
  hover(second!)
  await new Promise((resolve) => setTimeout(resolve, 450))
  expect([...tooltips()].map((item) => item.textContent)).toEqual(["Copied"])

  cleanup()
  expect(tooltips()).toHaveLength(0)
})
