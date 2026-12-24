import { preloadMarkdown } from "@tenon/session-ui/markdown-cache"
import type { Part } from "@opencode-ai/sdk/v2/client"

export const HOVER_INTENT_MS = 60

type ThreadStore = {
  data: {
    message: Record<string, readonly { id: string }[] | undefined>
    part: Record<string, readonly Part[] | undefined>
  }
  sync: (sessionID: string) => Promise<unknown>
}

export async function warmThread(store: ThreadStore, sessionID: string, preload = preloadMarkdown) {
  await store.sync(sessionID)
  const parts = (store.data.message[sessionID] ?? []).flatMap((message) => store.data.part[message.id] ?? [])
  await Promise.all(parts.map((part) => (part.type === "text" && part.text ? preload(part.text, part.id) : undefined)))
}

export function createThreadWarmer(warm: (sessionID: string) => Promise<unknown>, delay = HOVER_INTENT_MS) {
  const running = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | undefined

  const cancel = () => {
    clearTimeout(timer)
    timer = undefined
  }
  const start = (sessionID: string) => {
    cancel()
    if (running.has(sessionID)) return
    running.add(sessionID)
    void warm(sessionID)
      .catch(() => undefined)
      .finally(() => running.delete(sessionID))
  }
  const hover = (sessionID: string) => {
    cancel()
    timer = setTimeout(() => start(sessionID), delay)
  }
  return { hover, start, cancel }
}
