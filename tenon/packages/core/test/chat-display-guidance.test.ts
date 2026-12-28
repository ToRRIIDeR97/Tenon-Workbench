import { describe, expect, test } from "bun:test"
import { ChatDisplay } from "@tenon/core/chat-display"

describe("ChatDisplay.abilities", () => {
  test.each(["harness", "native", "reply"] as const)("%s agents get the checklist and Tenon work guidance", (kind) => {
    const text = ChatDisplay.abilities(kind)
    expect(text).toContain(ChatDisplay.checklistGuidance)
    expect(text).toContain(ChatDisplay.workGuidance)
    expect(text).toContain("timeline_update")
    expect(text).toContain("notes_write")
    expect(text).toContain("gh issue create")
  })

  test.each(["harness", "native", "reply"] as const)("%s agents can show files with a view block", (kind) => {
    const text = ChatDisplay.abilities(kind)
    expect(text).toContain(ChatDisplay.viewGuidance)
    expect(text).toContain("```view")
    expect(text).toContain(".glb")
    expect(text).toContain("Artifacts.md")
  })

  test.each(["harness", "native", "reply"] as const)(
    "%s agents are instructed to use Claude Code's frontend-design skill for designs",
    (kind) => {
      const text = ChatDisplay.abilities(kind)
      expect(text).toContain(ChatDisplay.designGuidance)
      expect(text).toContain("frontend-design")
    },
  )
})
