import { describe, expect, test } from "bun:test"
import { htmlFrame } from "./view-renderer"

describe.skipIf(typeof document === "undefined")("html files", () => {
  test("run scripts in a sandboxed frame with the design policy", () => {
    const frame = htmlFrame("<script>parent.document</script>", "page.html")
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts")
    expect(frame.getAttribute("srcdoc")).toContain("default-src 'none'")
  })
})
