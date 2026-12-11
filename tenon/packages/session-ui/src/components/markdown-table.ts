type TableParentLike<T> = {
  getAttribute(name: string): string | null
  replaceChild(next: T, current: T): unknown
}

type TableElementLike<T> = {
  parentElement: TableParentLike<T> | null
  ownerDocument?: { createElement(tagName: "div"): T } | null
  setAttribute(name: string, value: string): void
  appendChild(child: T): unknown
}

type TableRootLike<T extends TableElementLike<T>> = {
  querySelectorAll(selector: "table"): Iterable<T>
}

export function wrapMarkdownTables<T extends TableElementLike<T>>(root: TableRootLike<T>) {
  const tables = Array.from(root.querySelectorAll("table"))
  for (const table of tables) {
    const parent = table.parentElement
    if (!parent) continue
    if (parent.getAttribute("data-component") === "markdown-table") continue
    const doc = table.ownerDocument
    if (!doc) continue
    const wrapper = doc.createElement("div")
    wrapper.setAttribute("data-component", "markdown-table")
    parent.replaceChild(wrapper, table)
    wrapper.appendChild(table)
  }
}
