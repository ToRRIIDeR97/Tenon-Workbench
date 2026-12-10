import { describe, expect, test } from "bun:test"
import { languageFromPath, splitHighlightedLines } from "./markdown-file-reference-highlight"

describe("file reference hover highlight helpers", () => {
  test("infers Shiki languages from file paths and special filenames", () => {
    expect(languageFromPath("src/pages/session/file-reference.tsx")).toBe("tsx")
    expect(languageFromPath("C:\\repo\\src\\main.rs")).toBe("rust")
    expect(languageFromPath("docs/README.md")).toBe("markdown")
    expect(languageFromPath("Dockerfile")).toBe("dockerfile")
    expect(languageFromPath(".env.local")).toBe("dotenv")
    expect(languageFromPath("notes/plain")).toBe("text")
  })

  test("splits flat Shiki tokens into per-line token arrays", () => {
    expect(
      splitHighlightedLines([
        ["const ", "color:red"],
        ["x = 1\nconst y", "color:blue"],
        [" = 2\n", "color:green"],
      ]),
    ).toEqual([
      [
        ["const ", "color:red"],
        ["x = 1", "color:blue"],
      ],
      [
        ["const y", "color:blue"],
        [" = 2", "color:green"],
      ],
      [],
    ])
  })
})
