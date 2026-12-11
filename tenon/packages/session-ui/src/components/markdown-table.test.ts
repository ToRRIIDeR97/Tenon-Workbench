import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { expect, test } from "bun:test"
import { wrapMarkdownTables } from "./markdown-table"

type FakeNode = {
  tagName: string
  parentElement: FakeNode | null
  children: FakeNode[]
  attrs: Map<string, string>
  ownerDocument: FakeDocument
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  appendChild(child: FakeNode): FakeNode
  replaceChild(next: FakeNode, current: FakeNode): FakeNode
  querySelectorAll(selector: string): FakeNode[]
}

type FakeDocument = {
  createElement(tagName: string): FakeNode
}

function createFakeDocument(): FakeDocument {
  const doc: FakeDocument = {
    createElement(tagName: string) {
      const node: FakeNode = {
        tagName: tagName.toUpperCase(),
        parentElement: null,
        children: [],
        attrs: new Map(),
        ownerDocument: doc,
        getAttribute(name) {
          return node.attrs.get(name) ?? null
        },
        setAttribute(name, value) {
          node.attrs.set(name, value)
        },
        appendChild(child) {
          if (child.parentElement) {
            const idx = child.parentElement.children.indexOf(child)
            if (idx >= 0) child.parentElement.children.splice(idx, 1)
          }
          child.parentElement = node
          node.children.push(child)
          return child
        },
        replaceChild(next, current) {
          const idx = node.children.indexOf(current)
          if (idx >= 0) {
            node.children[idx] = next
            next.parentElement = node
            current.parentElement = null
          }
          return current
        },
        querySelectorAll(selector) {
          const target = selector.toUpperCase()
          const result: FakeNode[] = []
          const visit = (el: FakeNode) => {
            for (const child of el.children) {
              if (child.tagName === target) result.push(child)
              visit(child)
            }
          }
          visit(node)
          return result
        },
      }
      return node
    },
  }
  return doc
}

test("wraps markdown tables in a scroll container once", () => {
  const doc = createFakeDocument()
  const root = doc.createElement("div")
  const table = doc.createElement("table")
  root.appendChild(table)

  wrapMarkdownTables(root)

  expect(root.children).toHaveLength(1)
  const [wrapper] = root.children
  expect(wrapper?.tagName).toBe("DIV")
  expect(wrapper?.getAttribute("data-component")).toBe("markdown-table")
  expect(wrapper?.children).toEqual([table])

  wrapMarkdownTables(root)

  expect(root.children).toHaveLength(1)
  expect(root.children[0]).toBe(wrapper)
  expect(wrapper?.children).toEqual([table])
})

test("markdown table CSS preserves word sizing and scrolls wide tables inside the thread", () => {
  const css = readFileSync(resolve(import.meta.dir, "markdown.css"), "utf8")
  expect(css).toContain('[data-component="markdown-table"]')
  expect(css).toContain("overflow-x: auto;")
  expect(css).not.toMatch(/th,\s*td\s*\{[^}]*overflow-wrap:\s*anywhere/s)
  expect(css).toMatch(/th,\s*td\s*\{[^}]*overflow-wrap:\s*break-word/s)
})
