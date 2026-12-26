import { TimelineRow } from "@/pages/session/timeline/timeline-row"

export const NOTICE_PREFIX = "[Tenon] "
const QUIET = "[quiet]"

export const isCompactRequest = (text: string) => /^\/compact(\s|$)/.test(text.trim())

export const isAgentNotice = (text: string) => text.startsWith(NOTICE_PREFIX)

export function isQuietReply(text: string) {
  const said = text.trim().toLowerCase()
  return QUIET.startsWith(said) || said === `${QUIET}.`
}

export function quietRows(
  rows: TimelineRow.TimelineRow[],
  turn: { notice: boolean; text: (row: TimelineRow.AssistantPart) => string | undefined },
): TimelineRow.TimelineRow[] {
  const shown = rows.filter((row) => {
    if (row._tag === "AssistantPart") {
      const text = turn.text(row)
      if (turn.notice) return !row.step && text !== undefined && !isQuietReply(text)
      return text === undefined || !isQuietReply(text)
    }
    if (!turn.notice) return true
    return row._tag === "TurnGap" || row._tag === "TurnDivider" || row._tag === "Error" || row._tag === "Retry"
  })
  return shown.some((row) => row._tag !== "TurnGap") ? shown : []
}
