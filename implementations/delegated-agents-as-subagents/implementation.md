# Delegated agents as subagents, Command Centre thread cards

## Problem and expected behaviour

When an agent hands work to another harness through Tenon (`delegate_task`), the chat shows a generic
"Called …" row. It should look like the harness's own subagents: a live lane with the delegate's
harness logo (in its brand colour) before the name, steps from the delegate's thread, and the Agents
panel on click. The Command Centre's `project_lead`, `delegate_to_project` and `thread_start` start (or
reuse) Project threads; they should show as thread cards ("Started thread" / "Sent to thread") with the
logo, title, Project and live state, and open the thread on click. Other Tenon tools read
"Tenon · tool".

Before: `Called  mcp__tenon__delegate_task` (Claude Code), `Called  delegate_task` (Default agent).
After: lane `[OpenAI logo] Fix flaky tests  gpt-5.5  3 steps` and, in the Command Centre,
`[Claude logo] Started thread · Sync lead · Mobile Sync · running`.

Baseline note: the working tree already carried the "Tenon · tool" relabel in `step-kind.ts` from this
session (uncommitted) when the tests were written; AC-5 passes on that baseline.

## Scope

- `tenon/packages/core/src/harness/acp.ts` – Tenon MCP calls named `tenon_<tool>`.
- `tenon/packages/session-ui/src/components/step-kind.ts` – `tenonCall`, `delegationOf`, kind `thread`.
- `tenon/packages/ui/src/i18n/en.ts`, `tenon/packages/app/src/i18n/en.ts` – new copy.
- `tenon/packages/app/src/components/session/subagent-lane.tsx`, `turn-steps-summary.tsx`,
  `subagent-tab.tsx`, `subagent-list.ts` – delegated lanes and rows.
- `tenon/packages/app/src/components/session/delegated-threads.ts` (new) – thread cards.
- `tenon/packages/app/src/components/harness-logo.ts`, `harness-icon.tsx` – brand colours.

Exclusions: no change to delegation behaviour, tool names the model sees, or the sidebar. Logos are
coloured only in lanes, rows and thread cards. Invariants: native subagents and other MCP servers render
as before; `isTerminalTask` keeps recognising ACP `terminal_start`.

## Diagrams

![Current: delegation calls render as generic MCP calls](diagrams/current.svg)
![Proposed: lanes with logos and thread cards](diagrams/proposed.svg)
![Implementation parts and files](diagrams/implementation.svg)

## Acceptance criteria

| ID | Criterion | Tests |
|---|---|---|
| AC-1 | An ACP tool call whose name or title names the Tenon MCP server (`mcp__tenon__x`, `tenon_x`, `x (tenon MCP Server)`, or legacy `second_brain_os`) is recorded as `tenon_x`; others keep `acp_<kind>`; native subagents stay `acp_subagent` | acceptance/acp-tenon-tools, verification V-1, V-6 |
| AC-2 | `tenonCall` recognises a Tenon call in native, `tenon_`, `mcp__tenon__`/ACP-title and Codex `mcp_tool_call` forms, returning its bare name and arguments | acceptance/step-kind, V-2 |
| AC-3 | `delegate_task` is kind `subagent`, target = trimmed title or the task's first line | acceptance/step-kind, V-2 |
| AC-4 | `project_lead`, `delegate_to_project`, `thread_start` are kind `thread` | acceptance/step-kind |
| AC-5 | Other Tenon tools are `mcp` with target `Tenon · tool`; questions stay questions | acceptance/step-kind, V-2 |
| AC-6 | `delegationOf` returns via/tool/title/agent/project and the child `sessionID` from `taskID`/`threadId` in the output (JSON may be wrapped in text); none while running or failed | acceptance/step-kind, V-3 |
| AC-7 | Delegated tasks are subagent lanes; running while the call runs or the child is busy; steps from the child; `laneHarness` is the delegate's agent | acceptance/lanes, V-4 |
| AC-8 | After the turn ends, only delegated lanes still running stay visible | acceptance/lanes, V-4 |
| AC-9 | `taskSessionID` finds the delegated child from the output, or by title among this thread's non-archived children | acceptance/lanes, V-4 |
| AC-10 | `threadCards` turns thread calls into cards with session, title, Project folder name, harness, verb (started unless `project_lead` reused an older thread) and state (running / needs / done) | acceptance/threads, V-5 |
| AC-11 | A card shows `pending` before the thread exists and `failed` when the call errors | acceptance/threads |
| AC-12 | `harnessBrandColor` gives Claude `#D97757` and Gemini a colour; OpenAI, Tenon, OpenCode and letters none; Antigravity keeps its own image | acceptance/threads, V-6 |

Manual: lanes, rows and cards render with the logo before the name in the app (screenshot).

## Parts

| Part | Outcome | Criteria | Files | Depends on |
|---|---|---|---|---|
| P1 | ACP Tenon calls keep a Tenon name | AC-1 | core acp.ts | – |
| P2 | Classification and delegation parsing | AC-2..AC-6 | step-kind.ts, i18n | – |
| P3 | Delegated subagent lanes, rows, Agents panel | AC-7..AC-9 | subagent-lane.tsx, turn-steps-summary.tsx, subagent-tab.tsx | P2, P4 |
| P4 | Brand colours | AC-12 | harness-logo.ts, harness-icon.tsx | – |
| P5 | Command Centre thread cards | AC-10, AC-11 | delegated-threads.ts, turn-steps-summary.tsx | P2, P4 |

## Verification

From `tenon/packages/<pkg>` (paths relative to the repository root shown as `$T` =
`implementations/delegated-agents-as-subagents`):

```sh
cd tenon/packages/core && bun test ../../../$T/acceptance/acp-tenon-tools.test.ts
cd tenon/packages/session-ui && bun test ../../../$T/acceptance/step-kind.test.ts
cd tenon/packages/app && bun test ../../../$T/acceptance/lanes.test.ts ../../../$T/acceptance/threads.test.ts
cd tenon/packages/core && bun test ../../../$T/verification/verify-core-and-steps.test.ts
cd tenon/packages/app && bun test ../../../$T/verification/verify-app.test.ts
```

Baseline (base `8d423e9f` + relabel): AC-1 3 fail / 1 pass; step-kind, lanes, threads fail on missing
exports `tenonCall`, `laneHarness`, `delegated-threads`.

Then the repository checks: `bun run typecheck`, `bun run lint`, `bun run format:check`,
`bun run test`, `bun run test:engine` (core changed), `bun run build`.

## Completion evidence

- Base SHA: `8d423e9f` on branch `codex/delegated-agents-as-subagents`
- Authorship note: one agent authored the plan, tests, and code (review panel skipped per user request; self-verified in reviewer mode).
- Defect found and fixed during self-verification in `tenon/packages/app/src/components/session/subagent-tab.tsx`:
  - Unwrapped Codex `mcp_tool_call` task prompts via `tenonCall(part().tool, part().state.input)?.args.task`.
  - Passed `sync().data.session` to `taskSessionID` so an in-progress delegated child is found by title in the Agents panel (AC-9).
  - Checked `sync().data.session_status[id]?.type` in `finished()` so delegated tasks that outlive `wait_seconds` stay marked running until the child finishes.
- Acceptance & verification tests (all 37 pass, 0 fail):
  - `core`: `acp-tenon-tools.test.ts` + `verify-core-and-steps.test.ts` — 11 pass, 0 fail
  - `session-ui`: `step-kind.test.ts` — 8 pass, 0 fail
  - `app`: `lanes.test.ts` + `threads.test.ts` + `verify-app.test.ts` — 18 pass, 0 fail
- Repository checks (`bun run check`):
  - `check:generated`: pass
  - `typecheck`: pass (18/18 packages)
  - `lint`: pass (0 errors)
  - `format:check`: pass
  - `test`: pass
  - `build`: pass
- Engine tests (`bun run test:engine`):
  - `@tenon/core`: 1682 pass, 2 pre-existing Windows ACL SID failures (`harness-setup.test.ts`, `device-file`), all ACP/delegation tests pass
  - `tenon`: 3072 pass, 57 skip, 2 pre-existing Windows PowerShell quoting failures (`test/tool/shell.test.ts`)
- Manual visual check (live dev Electron app via computer use + Playwright on `codex` in Command Centre):
  - Verified live delegated subagent lane: `[OpenAI logo] Quick visual check` under `Subagents` with logo before name and animated progress bar while running.
  - Verified Tenon tool prefix: `Calling Tenon · list_agents` in ticker and `Called Tenon · list_agents` in expanded rows.
  - Verified expanded delegated row: `[OpenAI logo] Quick visual check` with logo before name and duration (`5s`).
  - Verified Command Centre thread card: `Started thread · Testing lead · Failed` rendered directly below the turn summary bar on error (AC-11).
