import { describe, expect, test } from "bun:test"
import { fittedMediaWidth, htmlFrame } from "./view-renderer"

describe("fittedMediaWidth", () => {
  test("scales width to the max height for tall or square media and preserves small media", () => {
    expect(fittedMediaWidth(1080, 1920)).toBe(315)
    expect(fittedMediaWidth(1024, 1024)).toBe(560)
    expect(fittedMediaWidth(1920, 1080)).toBe(995)
    expect(fittedMediaWidth(400, 300)).toBe(400)
    expect(fittedMediaWidth(0, 300)).toBeUndefined()
    expect(fittedMediaWidth(400, 0)).toBeUndefined()
  })
})

describe.skipIf(typeof document === "undefined")("html files", () => {
  test("run scripts in a sandboxed frame with the design policy", () => {
    const frame = htmlFrame("<script>parent.document</script>", "page.html")
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts")
    expect(frame.getAttribute("srcdoc")).toContain("default-src 'none'")
  })
})
