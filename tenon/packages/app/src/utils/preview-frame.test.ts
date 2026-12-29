import { afterEach, expect, test } from "bun:test"
import { writePreview } from "@tenon/session-ui/preview-frame"

afterEach(() => {
  delete document.documentElement.dataset.previewShell
})

test("a frame not yet in the page still uses the page's preview shell", () => {
  const frame = document.implementation.createHTMLDocument().createElement("iframe")

  writePreview(frame, "<p>inline</p>")
  expect(frame.srcdoc).toBe("<p>inline</p>")

  document.documentElement.dataset.previewShell = "tenon-preview://frame/"
  writePreview(frame, "<p>shell</p>")
  expect(frame.getAttribute("src")).toBe("tenon-preview://frame/")
})
