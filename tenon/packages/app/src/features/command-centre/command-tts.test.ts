import { describe, expect, test } from "bun:test"
import { stripForSpeech } from "./command-tts"

describe("command TTS text cleanup", () => {
  test("strips markdown syntax, links, and code blocks for natural speech", () => {
    expect(
      stripForSpeech(
        "### Done\n- Started **Billing** with [CloudWorks 5](https://example.com) and `Helium`.\n```ts\nconst x = 1\n```",
      ),
    ).toBe("Done Started Billing with CloudWorks 5 and Helium.")
  })

  test("returns empty string for whitespace or code-only input", () => {
    expect(stripForSpeech("```sh\necho hi\n```")).toBe("")
    expect(stripForSpeech("   \n\t  ")).toBe("")
  })
})
