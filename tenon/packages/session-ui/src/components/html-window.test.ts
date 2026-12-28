import { describe, expect, test } from "bun:test"
import { mountHtmlWindows } from "./html-window"

const labels = {
  title: "Design",
  badge: "Preview",
  use: "Use",
  open: "Open",
  source: "Source",
  preview: "Preview",
  streaming: "Drawing",
  tooLarge: "Too large",
  card: (title: string) => title,
}

describe.skipIf(typeof document === "undefined")("html windows", () => {
  test("does not render a source button for inline designs or canvas cards", () => {
    const root = document.createElement("div")
    root.innerHTML = [
      '<div data-component="markdown-code"><pre><code class="language-html">&lt;div&gt;Inline&lt;/div&gt;</code></pre></div>',
      '<div data-component="markdown-code"><pre><code class="language-html">&lt;div&gt;Board&lt;/div&gt;</code></pre></div>',
    ].join("")
    const raw = [
      '```html title="Card"',
      "<div>Inline</div>",
      "```",
      '```html canvas title="Page"',
      "<div>Board</div>",
      "```",
    ].join("\n")

    mountHtmlWindows(root, raw, labels, { live: false, space: { open: () => {}, use: () => {} } })

    const barButtons = Array.from(root.querySelectorAll('[data-slot="html-window-bar"] > button')).map(
      (el) => el.textContent,
    )
    const cardButtons = Array.from(root.querySelectorAll('[data-slot="html-window-card"] > button')).map(
      (el) => el.textContent,
    )
    expect(barButtons).toEqual([])
    expect(cardButtons).toEqual(["Open"])
  })
})
