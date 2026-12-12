import type { UserMessage } from "@opencode-ai/sdk/v2"
import { describe, expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { messageIdFromHash } from "./message-id-from-hash"
import { useSessionHashScroll } from "./use-session-hash-scroll"

const userMessage = (id: string): UserMessage => ({
  id,
  sessionID: "ses_1",
  role: "user",
  time: { created: 1 },
  agent: "default",
  model: { providerID: "openai", modelID: "gpt-5" },
})

const flushFrames = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  })

describe("messageIdFromHash", () => {
  test("parses hash with leading #", () => {
    expect(messageIdFromHash("#message-abc123")).toBe("abc123")
  })

  test("parses raw hash fragment", () => {
    expect(messageIdFromHash("message-42")).toBe("42")
  })

  test("ignores non-message anchors", () => {
    expect(messageIdFromHash("#review-panel")).toBeUndefined()
  })
})

describe("useSessionHashScroll", () => {
  test("clearing the hash on a new user message neither jumps up to the old hash nor forces scroll to bottom", async () => {
    const revealed: string[] = []
    let forcedBottom = 0
    let navigated = 0

    let dispose = () => {}
    await createRoot(async (cleanup) => {
      dispose = cleanup
      const [hash, setHash] = createSignal("#message-u1")
      const [messages, setMessages] = createSignal<UserMessage[]>([userMessage("u1")])
      const [currentMessageId, setCurrentMessageId] = createSignal<string | undefined>("u1")
      const [pendingMessage, setPendingMessage] = createSignal<string | undefined>(undefined)

      const { clearMessageHash } = useSessionHashScroll({
        sessionKey: () => "ses_1",
        sessionID: () => "ses_1",
        messagesReady: () => true,
        visibleUserMessages: messages,
        historyMore: () => false,
        historyLoading: () => false,
        loadMore: async () => {},
        currentMessageId,
        pendingMessage,
        setPendingMessage,
        setActiveMessage: (msg) => setCurrentMessageId(msg?.id),
        autoScroll: {
          pause: () => {},
          forceScrollToBottom: () => {
            forcedBottom += 1
          },
        },
        scroller: () => undefined,
        anchor: (id) => `message-${id}`,
        revealMessage: (id) => revealed.push(id),
        scheduleScrollState: () => {},
        consumePendingMessage: () => undefined,
        router: {
          location: {
            pathname: "/session/ses_1",
            search: "",
            get hash() {
              return hash()
            },
          },
          navigate: (to) => {
            navigated += 1
            const idx = to.indexOf("#")
            setHash(idx >= 0 ? to.slice(idx) : "")
          },
        },
      })

      await flushFrames()
      revealed.length = 0
      forcedBottom = 0
      navigated = 0

      setCurrentMessageId(undefined)
      clearMessageHash()
      setMessages([userMessage("u1"), userMessage("u2")])

      await flushFrames()
    })
    dispose()

    expect(navigated).toBe(1)
    expect(revealed).toEqual([])
    expect(forcedBottom).toBe(0)
  })
})
