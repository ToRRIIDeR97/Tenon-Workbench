# ACP background commands

Branch `codex/acp-background-commands`, base `8e3ce717`.

## Problem

A command an ACP harness runs in the background (Claude Code's Bash with
`run_in_background`) shows as finished in the background-process panel as soon
as it starts. Causes:

1. The tool call completes when the command detaches; Tenon has no signal that
   it still runs.
2. Tenon clears the ACP update queue at the start of every turn
   (`core/src/harness/acp.ts`, `Queue.clear(items)`), so a signal that arrives
   between turns is lost.
3. Session tool events cannot change a tool once it has completed.
4. The panel's `taskStatus` ignores a harness command whose Tenon-hosted
   terminal (`terminal/create`) is still live.

JetBrains AIR `asyncTasks` was rejected: declaring it switches the Claude
adapter into AIR's dialect (no streamed `rawInput`, other permission, plan,
compaction and question shapes).

## Design

- Harness-neutral signals: the upstream (Zed) ACP terminal extension
  (`clientCapabilities._meta.terminal_output`), which reports a command's
  display terminal (`_meta.terminal_info`), output (`terminal_output`) and exit
  (`terminal_exit`); and Tenon-hosted terminals from `terminal/create`.
- A completed tool call whose display terminal has not exited is a background
  command. Its later `terminal_exit`, in or between turns, ends it.
- The end is recorded with a new durable event, `session.next.tool.background`,
  stored as `provider.resultMetadata.background = { state, exit? }`.
- The panel reads that state.

## Parts

| ID | Outcome | Criteria | Files | Depends |
| -- | ------- | -------- | ----- | ------- |
| P1 | Tenon declares the terminal extension; the parser reads display-terminal output and exits and marks background commands running | AC-1, AC-2, AC-3 | `core/src/harness/acp.ts` | – |
| P2 | Session-wide tracker ends background commands from exits seen in or between turns, and stops them when the harness closes | AC-4, AC-6 | `core/src/harness/acp-background.ts`, `acp.ts`, `core/src/harness.ts` | P1 |
| P3 | Durable `session.next.tool.background` event, applied in core and the app in either order with tool success | AC-5 | `schema/src/session-event.ts`, `core/src/session/message-updater.ts`, `app/src/context/server-session-v2-reducer.ts`, generated client | – |
| P4 | Panel shows running, done, failed or stopped with exit code; live Tenon terminals count as running; no Stop for harness-run background commands | AC-7 | `app/src/utils/session-message.ts`, `app/src/components/session/background-tasks.ts` | P3 |
| P5 | Docs and diagrams describe the flow | AC-8 | `docs/architecture/*`, `docs/diagrams/*` | P1–P4 |

## Acceptance criteria

- AC-1: `AcpHarness.clientCapabilities` declares `_meta.terminal_output: true`
  next to `fs`, `terminal` and `elicitation`.
- AC-2: The parser takes a command's output from `_meta.terminal_output` /
  `terminal_output_delta`, does not treat a display terminal as a Tenon PTY,
  and records a foreground exit code as `acp.exit`.
- AC-3: A tool call that completes with a display terminal and no
  `terminal_exit` produces a result with `background: { state: "running" }`.
- AC-4: `AcpBackground.make()` ends a claimed command when its exit arrives
  (exit 0 or unknown → completed, non-zero → failed with `exit`, signal →
  stopped), returns the outcome at claim time when the exit came first, and
  stops claimed commands on close.
- AC-5: `session.next.tool.background` is durable; core's message updater and
  the app reducer store it on the tool, and a later success that still says
  `running` does not overwrite an ended state.
- AC-6: `AcpBackground.owners()` pairs an end with its assistant message
  whichever arrives first.
- AC-7: The panel status is `running` / `done` / `failed` / `stopped` from the
  background state, `commandExit` returns its exit, a harness command with a
  live Tenon terminal is running, and a harness-run background command has no
  stop target.
- AC-8: Architecture docs and diagrams name the flow and the event.

## Tests

Acceptance (written before the code, frozen at the base SHA):

- `tenon/packages/core/test/harness-acp-background.test.ts` (AC-1–AC-4, AC-6)
- `tenon/packages/core/test/session-tool-background.test.ts` (AC-5, core)
- `tenon/packages/app/src/context/server-session-v2-background.test.ts` (AC-5 app, AC-7 metadata)
- `tenon/packages/app/src/components/session/background-tasks-acp.test.ts` (AC-7)

Verification: the package suites (`core`, `app`), `bun run typecheck`,
`bun run lint`, `bun run format:check`, `bun run check:generated`.

One agent wrote the plan, the tests and the code; review is self-review.

## Completion evidence

- Baseline (base `8e3ce717`): every new test failed; the core background test
  file failed to import (`acp-background.ts` did not exist).
- After: the four acceptance files pass (core 14 tests, app 6 tests), together
  with the ACP suites (`harness-acp*.test.ts`, 52 tests), the app background,
  terminal, reducer and session-message suites (34 tests) and schema (18 tests).
- `bun run typecheck` (18/18), `bun run lint`, `bun run format:check` pass.
  `bun run check:generated` reports `generated/types.ts` stale until it is
  committed; the regenerated file only adds `session.next.tool.background`.

### Test changes after the freeze

- `server-session-v2-background.test.ts` (AC-7): read `tool()?.state` once so
  TypeScript can narrow it; the assertion is unchanged. Prettier reformatted
  the file.
- `schema/test/event-manifest.test.ts` (existing, AC-5): the public event
  counts go up by one and the V1 slice moves one place, because the contract
  gains `session.next.tool.background`; it now also asserts the durable entry.
- New `core/test/harness-acp-subagent-output.test.ts`: self-review found that
  declaring `terminal_output` made a Claude subagent's command show
  `Terminal <id>` instead of its output in the subagent transcript
  (`recordChild`). Fixed, with this regression test.
- `tenon/test/event-manifest.test.ts` (existing, AC-5): the latest public
  event count goes from 94 to 95 and it asserts
  `session.next.tool.background` maps to `SessionEvent.Tool.Background`.

### Review

An independent read of the diff against AC-1–AC-8, the tool-success/background
race and the `recordChild` output path found no defect that needed a code
change:

- Ordering is covered in both directions. `claimBackground` folds an exit that
  arrived before the tool result into the result, `AcpBackground.owners` holds
  an exit until its assistant message is registered, and core and the app both
  keep an ended `background` when a later success still says `running`.
- The upstream adapter (`claude-agent-acp`) drops `terminal_exit` from the tool
  result of a backgrounded command and sends it when the command's task ends,
  so `resultMetadata` marks the call `running` and the between-turn
  observation ends it.
- The tracker only reads `terminal_exit` keyed by the update's `toolCallId`.
  Child sessions stay on the `recordChild` path and read the same display
  output.
- No source comments were added, and the new module follows the harness
  directory's self-reexport and naming conventions.

One non-defect observation, left unchanged: after a tool call completes,
further `terminal_output` updates still append to the parser's `AcpTool.output`
(and a child's `childOutput`) even though the tool result was already emitted.
Adapters send a command's output once, so this stays small in practice.

### Known gaps

- A command still running when the server dies without closing the harness
  runtime keeps showing as running (the pairing is in memory).
- Codex (`codex app-server`) is not covered.
- No end-to-end run against a live Claude Code session was done.
