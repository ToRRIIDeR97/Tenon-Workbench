export type Row = { store: "v2"; type: string; data: unknown } | { store: "v1"; data: unknown }

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

export function rowText(row: Row) {
  const data = record(row.data)
  if (!data) return ""
  if (row.store === "v1") {
    if (data.type !== "text" || data.synthetic === true || data.ignored === true) return ""
    return typeof data.text === "string" ? data.text : ""
  }
  if (row.type === "user") return typeof data.text === "string" ? data.text : ""
  if (row.type !== "assistant" || !Array.isArray(data.content)) return ""
  return data.content
    .flatMap((item) => {
      const part = record(item)
      return part?.type === "text" && typeof part.text === "string" ? [part.text] : []
    })
    .join("\n")
}
