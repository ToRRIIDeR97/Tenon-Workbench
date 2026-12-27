import type { Part } from "@opencode-ai/sdk/v2/client"
import { readPartText } from "@tenon/session-ui/message-part-text"
import type { CommandTranscript } from "./command-centre"
import { isQuietReply } from "./quiet"

const QUIET_WORK_MS = 9_000
const CHECK_MS = 300
const QUIET_REPLY_MS = 1_500

export type SpokenTurn = { update?: { id: string; text: string }; answer: string; done: boolean }

function read(data: CommandTranscript, parts: ReadonlyArray<Part>) {
  const lastTool = parts.findLastIndex((part) => part.type === "tool")
  const lines = parts.flatMap((part, index) => {
    if (part.type !== "text") return []
    const text = readPartText(data.part_text_accum_delta, part).trim()
    return isQuietReply(text) ? [] : [{ id: part.id, text, before: index < lastTool }]
  })
  const update = lines.findLast((line) => line.before)
  const answer = lines
    .filter((line) => !line.before)
    .map((line) => line.text)
    .join("\n")
  return { update: update && { id: update.id, text: update.text }, answer: answer || (update?.text ?? "") }
}

export const spokenAnswer = (data: CommandTranscript, messageID: string) =>
  read(data, data.part[messageID] ?? []).answer

export function spokenTurn(data: CommandTranscript, sessionID: string, after: string | undefined): SpokenTurn {
  const messages = data.message[sessionID] ?? []
  const known = messages.findIndex((message) => message.id === after)
  const replies = (after && known < 0 ? messages.slice(-1) : messages.slice(known + 1)).filter(
    (message) => message.role === "assistant",
  )
  const last = replies.at(-1)
  return {
    ...read(
      data,
      replies.flatMap((message) => data.part[message.id] ?? []),
    ),
    done: last?.role === "assistant" && last.time.completed !== undefined,
  }
}

export async function followTurn(input: {
  turn: () => SpokenTurn
  working: () => boolean
  waiting: () => boolean
  say: (update?: string) => Promise<void>
  quietWorkMs?: number
}) {
  const began = Date.now()
  let said: string | undefined
  let silentSince: number | undefined
  while (input.waiting()) {
    const turn = input.turn()
    if (turn.done && turn.answer && !input.working()) return turn.answer
    silentSince = turn.done && !turn.answer && !input.working() ? (silentSince ?? Date.now()) : undefined
    if (silentSince !== undefined && Date.now() - silentSince >= QUIET_REPLY_MS) return undefined
    if (turn.update && turn.update.id !== said) {
      said = turn.update.id
      await input.say(turn.update.text)
      continue
    }
    if (!said && !turn.answer && Date.now() - began >= (input.quietWorkMs ?? QUIET_WORK_MS)) {
      said = "working"
      await input.say()
      continue
    }
    await new Promise((resolve) => setTimeout(resolve, CHECK_MS))
  }
  return undefined
}
