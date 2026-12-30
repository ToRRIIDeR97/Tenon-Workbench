import { preloadMarkdown } from "@tenon/session-ui/markdown-cache"
import { readPartText } from "@tenon/session-ui/message-part-text"
import type { Part } from "@opencode-ai/sdk/v2/client"

export const HOVER_INTENT_MS = 60

type ThreadStore = {
  data: {
    message: Record<string, readonly { id: string }[] | undefined>
    part: Record<string, readonly Part[] | undefined>
  }
  sync: (sessionID: string) => Promise<unknown>
}

function threadText(data: ThreadStore["data"], messages: readonly { id: string }[]) {
  return messages
    .flatMap((message) => data.part[message.id] ?? [])
    .flatMap((part) => (part.type === "text" ? [{ id: part.id, text: readPartText(part) }] : []))
    .filter((item) => !!item.text)
}

export async function warmThread(store: ThreadStore, sessionID: string, preload = preloadMarkdown) {
  await store.sync(sessionID)
  await Promise.all(
    threadText(store.data, store.data.message[sessionID] ?? []).map((item) => preload(item.text, item.id)),
  )
}

export const OPEN_WARM_PARTS = 6
export const OPEN_WARM_MS = 400

export function warmLatestText(
  data: ThreadStore["data"],
  sessionID: string,
  preload = preloadMarkdown,
  limit = OPEN_WARM_MS,
): Promise<void> {
  const items = threadText(data, (data.message[sessionID] ?? []).slice(-OPEN_WARM_PARTS)).slice(-OPEN_WARM_PARTS)
  if (items.length === 0) return Promise.resolve()
  const { promise, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, limit)
  void Promise.allSettled(items.map((item) => preload(item.text, item.id))).then(() => {
    clearTimeout(timer)
    resolve()
  })
  return promise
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
