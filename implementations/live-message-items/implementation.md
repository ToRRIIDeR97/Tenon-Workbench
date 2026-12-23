# Live message items

## Problem

`core/src/session/projector.ts` projects each durable `session.next.*` event of an
assistant step by reading the whole `session_message` row, decoding it, changing one
content item, encoding it and writing the whole row back. The usage trigger
(`database/search-usage-ddl.ts`) and the search trigger
(`database/thread-search-index.ts`) then parse the whole JSON again. A harness step can
hold hundreds of tool calls in one message, so the cost of a turn is quadratic and it
blocks the server's main thread.

Baseline, `bun test/session-live-items.bench.ts` in `tenon/packages/core`:

| Open message | Median per event | Step end |
| --- | --- | --- |
| 0.05 MB | 1.91 ms | 2.5 ms |
| 1 MB | 13.87 ms | 13.0 ms |
| 4 MB | 50.09 ms | 53.2 ms |
| 16 MB | 207.29 ms | 209.3 ms |

Example: a read tool finishing inside a 16 MB step costs five events, about one second
of blocked server. After this change it costs a few milliseconds.

## Views

![Current: every event reads and rewrites the whole message row](diagrams/current.svg)

![Proposed: each event touches one item row and the step folds once at its end](diagrams/proposed.svg)

![Implementation detail: the live flag selects the item path or the existing path](diagrams/implementation.svg)

## Contract

- `session_message` gains `live integer NOT NULL DEFAULT 0`.
- New table `session_message_item`: `message_id text NOT NULL` referencing
  `session_message(id)` with `ON DELETE CASCADE`, `ordinal integer NOT NULL`,
  `type text NOT NULL`, `item_id text NOT NULL`, `data text NOT NULL` (JSON of the whole
  encoded content item, including `type` and `id`). Primary key `(message_id, ordinal)`,
  plus an index on `(message_id, item_id, ordinal)`.
- `session.next.step.started` inserts the assistant row with `live = 1` and empty
  content. A `live = 1` row always has `content: []` in `data`; its content is its item
  rows ordered by `ordinal`.
- When an update sets `time.completed` on a live row (step ended, step failed, or the
  next step starting), the items are folded into `data.content` in ordinal order,
  `live` becomes 0 and the item rows are deleted, in the event's own transaction and
  with one `UPDATE` of the row.
- A `live = 0` row uses the existing whole-row path. That covers settled rows and open
  rows written by older builds. Do not convert them.

## Acceptance criteria

- **AC-1** After every event, `SessionStore.context`, `SessionStore.message`,
  `SessionHistory.*` and `V2Session.messages` return exactly what
  `SessionMessageUpdater.memory` produces for the same events. An item is matched by
  type and id, the latest one winning; events for unknown ids change nothing.
- **AC-2** While a step is live, item events do not `UPDATE` `session_message`.
- **AC-3** Settling folds as described above, survives a restart mid-step, and rolls
  back completely if the event's transaction fails.
- **AC-4** Events after settlement (`tool.background`, late tool events) still apply.
- **AC-5** Rows with `live = 0` and inline content keep working when still open.
- **AC-6** Thread search finds assistant text in a live step, for 2-character queries
  and for 3+ characters, matching the decoded text (quotes, newlines, `%`, `_` taken
  literally) and never reasoning or tool output. `GithubThreads.mentions` finds links
  in live items of any type and returns one mention per message, with the message's
  full data as `text`. Existing limits and ordering stay.
- **AC-7** Deleting a session or committing a revert leaves no item rows.
- **AC-8** The migration only adds the column, table and index. Existing rows keep
  their data and get `live = 0`. `bun script/migration.ts --check` passes.
- **AC-9** Bench: median per event at 16 MB is at most 5 ms and at most 3 times the
  0.05 MB figure. Step end may stay near its baseline.
- **AC-10** Docs describe the result (see below).

## Scope and suggested design

Paths are under `tenon/packages/core`.

1. `src/session/sql.ts`: add the column and table. Run
   `bun script/migration.ts --name session_message_items` from `packages/core` to
   generate the migration, `schema.gen.ts`, `migration.gen.ts` and `schema.json`. Never
   hand-edit generated files.
2. New `src/session/message-items.ts`: `hydrate(db, rows)` returns the rows with the
   content of live ones filled from the item table. It makes no query when no row is
   live, and one query for all live rows otherwise.
3. `src/session/message-updater.ts`: pass the item an event concerns to
   `getAssistant(messageID, focus?)`, where `focus` is `{ type, id }`. The `memory`
   adapter ignores it. `update` stays the single definition of how events change a
   message; do not copy its rules into the projector.
4. `src/session/projector.ts`: for a live row with a `focus`, load the row's head and
   only the latest matching item, so the recipe sees zero or one content item. On
   update, write the matched item back at its ordinal, or insert a new item at the next
   ordinal. Decode and encode only that item. Without a `focus`, settle or rewrite the
   head as the contract says. The projector keeps no in-memory state between events.
5. Readers call `hydrate` before decoding: `src/session/history.ts`,
   `src/session/store.ts`, `src/session.ts` (`messages`), `src/session/revert.ts`,
   `src/thread-search.ts`, `src/github/threads.ts`. The last two must also match live
   items in their `WHERE`.

Out of scope: the v1 `message`/`part` path, event storage, event payloads, the public
API and SDK, the renderer, trigger definitions, and what tool results contain.

Accepted difference: the `subagents` column of `token_usage_entry` for a running step is
filled when the step ends, as its tokens and cost already are. Document it.

Invariants: events, their order and payloads do not change; projection stays in the
event's transaction; the table is rebuildable from events; Windows and macOS behave the
same (SQLite only, no platform code).

## Rules

- No comments in source code. Follow `AGENTS.md` and `tenon/AGENTS.md`.
- `test/session-live-items.test.ts` and `test/session-live-items.bench.ts` are supplied.
  Do not change them.
- Existing tests that read `SessionMessageTable` directly for a step that is still open
  (for example `test/session-tool-progress.test.ts`) may switch that read to
  `MessageItems.hydrate` or `SessionStore`. Do not change what they assert.
- Add a migration test to `test/database-migration.test.ts` for AC-8.

## Docs (AC-10)

- `docs/architecture/README.md`: in "Session compatibility and review", add a short
  paragraph on live items (table, flag, fold, readers); correct the thread search text
  about triggers and scans; note the subagent usage timing in the usage section.
- `docs/architecture/uml.md`: add the store to the coverage index and to any class or
  store view that lists `session_message`.

## Verification

From `tenon/packages/core`:

```sh
bun test test/session-live-items.test.ts
bun test test/session-projector.test.ts test/session-tool-progress.test.ts test/session-tool-background.test.ts test/session-history.test.ts test/session-prompt.test.ts test/database-migration.test.ts
bun test test/thread-search.test.ts test/thread-search-index.test.ts test/github-threads.test.ts test/session-create.test.ts test/session-runner.test.ts
bun run typecheck
bun script/migration.ts --check
bun test/session-live-items.bench.ts
```

The second set, `test/session-live-items.verify.test.ts`, checks the same criteria with
other cases: shared and repeated ids, a restart mid-step, rollback, rows from older
builds, search wildcards and reverts.

Baseline: in the visible set, AC-6 passes and the other five tests fail because the
table and column do not exist or, for AC-2, because the row is written ten times for two
tool calls.

## Result

The plan's author also implemented it, so the second test set is a separate set of cases,
not independent review.

| Open message | Per event before | Per event after | Step end before | Step end after |
| --- | --- | --- | --- | --- |
| 0.05 MB | 1.91 ms | 1.17 ms | 2.5 ms | 8.6 ms |
| 1 MB | 13.87 ms | 0.70 ms | 13.0 ms | 24.5 ms |
| 4 MB | 50.09 ms | 0.53 ms | 53.2 ms | 78.5 ms |
| 16 MB | 207.29 ms | 0.54 ms | 209.3 ms | 258.5 ms |

Differences from the plan:

- `src/session/revert.ts` does not hydrate: it reads only a message's snapshot, which
  stays in the row.
- `script/migration.ts` now emits the `createSearchAndUsageDDL` call that had been added
  to `schema.gen.ts` by hand; regenerating would have dropped the token usage table from
  new databases. The generated migration also repeated two indexes that an earlier
  migration creates; those statements were removed.

Checks, compared with an unmodified checkout of `main` (4afefb09):

- Pass: typecheck, lint, build, `check:generated`, `migration.ts --check` (this one fails
  on `main`), Second Brain server tests, both live-item sets, and the migration tests.
- Upgrading a copy of an existing database kept its message count and total size.
- `session-runner` tests failed on that `main` with "Unknown harness instance: opencode" since
  dea1a8a6. With that instance restored temporarily in both checkouts, all 96 pass in both.
- Failing equally on `main`: three desktop tests, `Npm.add`, `ThreadSearchIndex` triggers,
  the request body limit test, and the format of `harness-capabilities.test.ts`.
- Other engine tests failed only in the full parallel run and pass when run by file.
