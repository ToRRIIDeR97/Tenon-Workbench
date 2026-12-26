import type { SessionMessageInfo } from "@opencode-ai/client/promise"
import type { AssistantMessage, Message, Part, SessionStatus, UserMessage } from "@opencode-ai/sdk/v2"
import { createMemo, createSelector, mapArray, untrack, type Accessor } from "solid-js"
import { unwrap } from "solid-js/store"
import { foldTimelineRows, reuseTimelineRows } from "./row-reconciliation"
import { Timeline, TimelineRow } from "./rows"
import { same } from "@/utils/same"
import { isAgentNotice, quietRows } from "@/features/command-centre/quiet"
import { observedCompactions } from "./harness-compaction"

export { reuseTimelineRows } from "./row-reconciliation"

export function createTimelineProjection(input: {
  messages: Accessor<Message[]>
  userMessages: Accessor<UserMessage[]>
  sessionMessages: Accessor<SessionMessageInfo[]>
  parts: (messageID: string) => Part[]
  status: Accessor<SessionStatus>
  showReasoningSummaries: Accessor<boolean>
  inlineComments: Accessor<boolean>
  folded?: (row: TimelineRow.TurnSteps, active: boolean) => boolean
  quiet?: { enabled: Accessor<boolean>; text: (part: Part) => string }
}) {
  const messageByID = createMemo(() => new Map(input.messages().map((message) => [message.id, message] as const)))
  const assistantMessagesByParent = createMemo(() => {
    const result = new Map<string, AssistantMessage[]>()
    input.messages().forEach((message) => {
      if (message.role !== "assistant") return
      const messages = result.get(message.parentID)
      if (messages) {
        messages.push(message)
        return
      }
      result.set(message.parentID, [message])
    })
    return result
  })
  const turns = createMemo(() =>
    Timeline.constructSessionTurns(
      input.sessionMessages(),
      (messageID) => messageByID().get(messageID) as UserMessage | AssistantMessage | undefined,
      input.userMessages(),
    ),
  )
  const activeMessageID = createMemo(() => turns().at(-1)?.user.id)
  const observed = createMemo(() => observedCompactions(input.sessionMessages()))
  const before = createMemo(
    () => new Map(input.sessionMessages().map((message, index) => [message.id, index] as const)),
  )
  const isActive = createSelector(activeMessageID)
  const turnByID = createMemo(() => new Map(turns().map((turn, index) => [turn.user.id, { turn, index }] as const)))
  const turnRows = mapArray(
    () => turns().map((turn) => turn.user.id),
    (userMessageID) => {
      const entry = createMemo(() => turnByID().get(userMessageID), undefined, { equals: sameTurn })
      const signature = createMemo(() => {
        const current = entry()
        if (!current) return ""
        return Timeline.turnPartsSignature(
          current.turn.assistants,
          input.parts,
          input.showReasoningSummaries(),
          isActive(userMessageID) && input.status().type === "busy",
        )
      })
      const turn = createMemo((previous: TimelineRow.TimelineRow[] | undefined) => {
        signature()
        const current = entry()
        if (!current) return []
        return reuseTimelineRows(
          previous,
          Timeline.constructTurnRows(
            current.turn,
            (messageID) =>
              messageID === userMessageID ? input.parts(messageID) : unwrap(untrack(() => input.parts(messageID))),
            current.index,
            input.showReasoningSummaries(),
            input.status().type,
            isActive(userMessageID) ? userMessageID : undefined,
            input.inlineComments(),
            observed().get(userMessageID),
            before().get(userMessageID),
          ),
        )
      })
      const quiet = input.quiet
      if (!quiet) return turn
      const partText = (messageID: string, partID?: string) =>
        input
          .parts(messageID)
          .flatMap((part) => (part.type === "text" && (!partID || part.id === partID) ? [quiet.text(part)] : []))
          .join("\n")
      const notice = createMemo(() => quiet.enabled() && isAgentNotice(partText(userMessageID)))
      return createMemo(
        () => {
          const rows = turn()
          if (!quiet.enabled()) return rows
          return quietRows(rows, {
            notice: notice(),
            text: (row) =>
              row.group.type === "part"
                ? partText(row.group.ref.messageID, row.group.ref.partID) || undefined
                : undefined,
          })
        },
        undefined,
        { equals: same },
      )
    },
  )
  const allRows = createMemo((previous: TimelineRow.TimelineRow[] | undefined) => {
    const next = turnRows().flatMap((rows) => rows())
    return previous && same(previous, next) ? previous : next
  })
  const rows = createMemo(() => foldTimelineRows(allRows(), input.folded, activeMessageID()), undefined, {
    equals: same,
  })
  const rowByKey = createMemo(() => new Map(rows().map((row) => [TimelineRow.key(row), row] as const)))
  const messageRowIndex = createMemo(() => {
    const result = new Map<string, number>()
    rows().forEach((row, index) => {
      if (!("userMessageID" in row) || result.has(row.userMessageID)) return
      result.set(row.userMessageID, index)
    })
    return result
  })
  const messageLastRowIndex = createMemo(() => {
    const result = new Map<string, number>()
    rows().forEach((row, index) => {
      if ("userMessageID" in row) result.set(row.userMessageID, index)
    })
    return result
  })
  const lastAssistantGroupKey = createMemo(() => {
    const result = new Map<string, string>()
    rows().forEach((row) => {
      if (row._tag === "AssistantPart") result.set(row.userMessageID, row.group.key)
    })
    return result
  })

  return {
    activeMessageID,
    assistantMessagesByParent,
    lastAssistantGroupKey,
    messageByID,
    messageRowIndex,
    messageLastRowIndex,
    rowByKey,
    rows,
  }
}

type TurnEntry = { turn: Timeline.Turn; index: number }

function sameTurn(a: TurnEntry | undefined, b: TurnEntry | undefined) {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.turn.user === b.turn.user &&
    a.turn.shell === b.turn.shell &&
    a.index > 0 === b.index > 0 &&
    same(a.turn.assistants, b.turn.assistants)
  )
}
