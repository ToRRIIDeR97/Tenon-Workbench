# Six improvements, 28 Nov: auto-compact, page cache, new folders, two builds, agent scopes, project images

Base: `main` at `09c0a066`. Branch: `claude/multi-feature-improvements-aedd66`. One agent wrote the plan, the tests
and the code (TOR-1); the verification tests aren't independent.

## Requests

1. An auto-compact number per harness, with a per-model override that wins over the harness default.
2. Page information feels lost over time; fix the cause, not one page.
3. Folders added to a workspace raise a notification to add or ignore them; the sidebar keeps only the Add project
   button (no refresh button).
4. Two builds: a dev build that is rebuilt often and a non-dev build for daily use, installable side by side.
5. Clearer agent scopes: the Command Centre agent is the user's personal agent (Google services, updates); workflow
   agents orchestrate but may write code; Project thread agents work in their Project. Delegated agents can ask the
   agent that delegated them when they are stuck.
6. Crop, resize and zoom a Project banner; give a Project a picture instead of its letter.

## Map (causal paths, observed in source)

| #   | Path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Finding                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `core/src/session/runner/llm.ts` `compactIfNeeded` → only `usesHostModel` (Default agent) at the window edge; harness threads compact only on `/compact` (`app/src/pages/session/use-session-commands.tsx` `compact` → `POST /api/session/:id/compact`). `session.next.step.started` carries `harnessInstanceID`, `harnessModel`, `model`; `session.next.step.ended` carries `tokens`, `contextWindow`, `contextUsed` (`schema/src/session-event.ts`). App settings keep per-harness `compaction` (cold model) in `context/settings.tsx`.               | No threshold exists; the app already sees every turn's usage on the event stream and has a compact call for every driver.       |
| 2   | `app/src/app.tsx` `QueryProvider` uses TanStack defaults → `gcTime` 5 min: any query with no observer for 5 minutes is dropped. `context/global-sync/eviction.ts` `pickDirectoriesToEvict` disposes a directory store idle for `DIR_IDLE_TTL_MS` (20 min) even under the 30-store cap. Pages load with `createResource` (Projects timeline/log/conflicts, Command Centre vault/threads, hub actions, Routines, Usage, Home usage, GitHub tasks), which keeps nothing between mounts; Routines and Usage grew one-off `lastRoutines`/`lastSummary` maps. | Three independent time- or mount-based drops. That is why fixes to single pages never held.                                     |
| 3   | `components/second-brain-sidebar.tsx` header: Add project + refresh (`scanFolders`). `sidebar-controller.ts` scans once per workspace on load; `tenon/src/project/brain.ts` `scan` creates a card for every new `projects/<folder>` silently.                                                                                                                                                                                                                                                                                                           | No prompt; the refresh button is the only way to pick up a new folder later.                                                    |
| 4   | `desktop/electron-builder.config.ts` and `src/main/index.ts` already split dev/beta/prod app IDs, names, `userData` and database (`database-name.ts`). `bun run desktop:build` never sets `TENON_CHANNEL`, so every build is dev; both channels share artifact names, the `dist/` folder, the icon and the `tenon://` scheme.                                                                                                                                                                                                                           | The split exists but there is no command for the daily build and the two would overwrite each other's installer and deep links. |
| 5   | `tenon/src/agents/command-agent.md` (Command Centre AGENTS.md) covers everything incl. Project tasks; `tasks_create`/`calendar_list` reach the planner and Google Tasks. `app/src/features/command-centre/workflows.ts` director "never edits files". `core/src/harness/delegation.ts` tools + `delegation-tasks.ts` handler: children can't reach their parent except by finishing.                                                                                                                                                                    | "My to-do list" is ambiguous between Google Tasks and a repo's timeline; no channel from a delegate up to its orchestrator.     |
| 6   | `features/second-brain/project-view.tsx` cover menu → `coverDataUrl` → `PUT /second-brain/project/cover`; `project-home.tsx` `ProjectCover` renders `object-cover` at three aspect ratios (bleed ~8:1, band ~8:1, card ~2.3:1); `ProjectTile` renders the first letter. `tenon/src/project/brain.ts` stores `cover.<ext>` beside the card.                                                                                                                                                                                                              | No framing; any destructive crop is wrong at one of the three aspects. No picture field.                                        |

![Current system](diagrams/current.svg)
![Proposed system](diagrams/proposed.svg)
![Implementation detail](diagrams/implementation.svg)

## Parts

| Part | Outcome                                                                                                          | Criteria          | Files                                                                                                                                                                                                                                                                                                    | Depends |
| ---- | ---------------------------------------------------------------------------------------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| P1   | Auto-compact limits per harness with per-model overrides, applied after every turn                               | AC-1–AC-6         | `app/src/context/auto-compact.ts` (new), `context/settings.tsx`, `components/auto-compact-watcher.tsx` (new), `app.tsx`, `components/settings-v2/harnesses.tsx`, `i18n/en.ts`                                                                                                                            | —       |
| P2   | Loaded page data stays until replaced, also across restarts; revisiting shows it at once and refreshes behind it | AC-7–AC-10, AC-28 | `utils/query-client.ts` (new), `app.tsx`, `context/global-sync/eviction.ts`, `child-store.ts`, `types.ts`, `utils/page-cache.ts` (new), `utils/durable-cache.ts` (new, AC-28), `utils/query-persist.ts` (new, AC-28), the page loaders listed in the map                                                 | —       |
| P3   | New `projects/` folders are offered (Add / Ignore); no scan button                                               | AC-11–AC-15       | `tenon/src/project/brain.ts`, second-brain HttpApi group + handler, app `features/second-brain/client.ts`, `components/sidebar/sidebar-controller.ts`, `components/sidebar/new-folders.ts` (new), `second-brain-sidebar.tsx`, `dialog-project-folder.tsx`, `i18n/en.ts`, `command-agent.md`              | —       |
| P4   | `desktop:build:dev` and `desktop:build:prod`, installable side by side                                           | AC-16–AC-19       | `desktop/scripts/channel.ts` (new), `desktop/scripts/package.ts` (new), `electron-builder.config.ts`, `src/main/constants.ts`, `src/main/index.ts`, `icons/dev`, root `package.json`, `docs/release-operations.md`                                                                                       | —       |
| P5   | Scoped instructions per agent kind; `ask_orchestrator` for delegates                                             | AC-20–AC-24       | `tenon/src/agents/command-agent.md`, `app/src/features/command-centre/workflows.ts`, `core/src/harness/delegation.ts`, `delegation-tasks.ts`                                                                                                                                                             | —       |
| P6   | Banner framing (pan, zoom) and a Project picture                                                                 | AC-25–AC-27       | `app/src/features/second-brain/image-frame.ts` (new), `project-image-editor.tsx` (new), `project-home.tsx`, `project-view.tsx`, `project-cover-card.tsx`, `project-cover-cache.ts`, `project-details.tsx`, `client.ts`, `tenon/src/project/brain.ts`, second-brain HttpApi group + handler, `i18n/en.ts` | —       |

UI layouts for P1 (settings), P3 (notification), P4 (dev icon) and P6 (editor) follow the user's pick from a design
workshop; the criteria below don't depend on the layout.

## Acceptance criteria

### P1 Auto-compact

- **AC-1** `parseAutoCompactLimit(text)`: `"80%"`/`"80 %"` → `{ percent: 80 }`; `"150k"` → `{ tokens: 150000 }`;
  `"1.5m"` → `{ tokens: 1500000 }`; `"200000"`/`"200,000"` → `{ tokens: 200000 }`; `"off"` → `{ off: true }`;
  blank → `undefined` (inherit). Percent must be 1–99 and tokens at least 1,000; anything else → `null` (invalid).
  `formatAutoCompactLimit` gives `"80%"`, `"150k"`, `"1.5m"`, `"off"`, `""` (undefined), and plain digits otherwise;
  parse ∘ format is the identity on valid limits.
- **AC-2** `effectiveAutoCompactLimit(setting, modelID)`: a model override wins over the harness default; a model
  set to off disables it even with a harness default; with no override the harness default applies; with neither,
  `undefined` (the harness keeps its own behaviour).
- **AC-3** `autoCompactDue(limit, { used, window })`: percent compares `used / window`; tokens compares `used`;
  percent with no window, off, and `used <= 0` are never due.
- **AC-4** `createAutoCompactTracker({ limitFor, compact })` fed the event stream: after a session's
  `session.next.step.started` (harness from `harnessInstanceID`, else the Default agent; model from `harnessModel.id`,
  else `providerID/modelID`), a `session.next.step.ended` whose finish isn't `tool-calls` and whose usage
  (`contextUsed`, else the token sum; window `contextWindow`) is due calls `compact(sessionID)` once. While that
  call runs, and until a step starts after it settles, the session isn't compacted again. A failed compact is
  passed to `onError` and later turns still compact. A session whose harness has no limit never compacts.
- **AC-5** Settings keep `harnesses.autoCompact[harnessID] = { default?, models? }`; `withAutoCompactLimit(setting,
modelID | undefined, limit | undefined)` sets or clears one entry and returns `undefined` when nothing is left.
- **AC-6** Settings › Harnesses shows the harness default and per-model overrides for every enabled harness
  (Default agent included), and the watcher runs app-wide (manual check plus a source check).

### P2 Page cache

- **AC-7** The app's QueryClient never garbage-collects by time (`gcTime: Infinity`) and still doesn't refetch on
  mount, focus or reconnect.
- **AC-8** Directory stores are disposed only when more than `MAX_DIR_STORES` exist, least recently used first and
  never a pinned one; idle time alone disposes nothing.
- **AC-9** `createCachedResource(name, source, fetcher)`: the first load fetches; a later resource for the same name
  and source (a remount) is ready at once with the cached value, revalidates in the background and then shows the
  fresh value; `mutate` writes through; `refetch` fetches; a revalidation that finishes after the source changed
  never overwrites the new key; a failed revalidation keeps the cached value. The cache is bounded (least recently
  used entries go first).
- **AC-10** The page loaders in the map read through `createCachedResource` (source check); revisiting a page shows
  its last data without a loading state (manual check).

- **AC-28** (plan amendment, 28 Nov, user request "I don't like to wait for things") The page cache survives
  an app restart: entries written by `createCachedResource` are also saved to renderer storage, and after a restart a
  resource for the same name and source is ready at once with the stored value and revalidates like an in-memory hit.
  The shell's queries come back too: successful data for the allowlisted key roots `second-brain/project-threads`,
  `second-brain/vault-pages` and `home/session-index` is saved with the query cache's `dehydrate`, restored with
  `hydrate` before the first render and fetched again once something watches it. Bounded (entry cap, about 3 MB per
  cache, least recently used first, 30-day expiry on load), writes throttled, failure-safe (no storage, quota errors,
  corrupt data → memory only, nothing thrown), versioned, scoped per server, no secrets, no note bodies.

### P3 New folders

- **AC-11** `BrainProject.scan()`: a workspace's first scan (no manifest yet) still adopts every `projects/`
  subfolder; later scans create no card for a new local folder and list it in `pending` (workspace-relative,
  sorted); linked folders still adopt. The result always has `pending`.
- **AC-12** `BrainProject.adopt(folders)` creates cards only for folders that are pending or ignored, removes them
  from the ignored list and returns the scan result; any other folder fails with `InvalidError("not_pending")` and
  creates nothing.
- **AC-13** `BrainProject.ignore(folders)` records pending folders in the manifest's `ignoredFolders`; they never
  appear in `pending` again; a manifest without `ignoredFolders` still reads.
- **AC-14** `POST /second-brain/projects/adopt` and `POST /second-brain/projects/ignore` take `{ folders }` and
  answer with the scan result.
- **AC-15** `newFolderPrompts(pending, offered)` returns pending folders not yet offered in this app session; the
  sidebar checks on load, every 60 s while visible and when the window becomes visible, shows one notification with
  Add and Ignore, and the sidebar has no scan/refresh button or "Scan for projects" item (source check + manual).

### P4 Two builds

- **AC-16** `channelIdentity(channel)` gives dev and prod different app IDs, product names, deep-link schemes
  (`tenon-dev`, `tenon`), artifact names (`tenon-workbench-dev-…`, `tenon-workbench-…`) and output folders
  (`dist/dev`, `dist/prod`); beta keeps its own (`tenon-beta`, `dist/beta`); a missing or unknown channel is dev
  (`parseChannel`); the builder config and the main process read it.
- **AC-17** `packageSteps(channel, platform)` builds with `TENON_CHANNEL=<channel>` and packages with
  `electron-builder --win|--mac|--linux --publish never`; root `desktop:build:dev` and `desktop:build:prod` run it,
  and `desktop:build` stays the dev build.
- **AC-18** The main process registers the channel's scheme and accepts only its links.
- **AC-19** The dev icon set differs from prod's (file check) and `docs/release-operations.md` documents both
  builds.

### P5 Agent scopes

- **AC-20** The Command Centre instructions say it is the user's personal agent; Google Calendar, Tasks and Gmail
  come first; "to-do", "tasks" and "reminders" mean the user's own planner/Google Tasks unless a Project or code is
  named; it gives updates; it doesn't write code and hands Project work to the Project's lead.
- **AC-21** The workflow director brief lets the director edit files itself when that's quicker than handing off,
  and tells it to answer a role's question with `message_task`.
- **AC-22** `ask_orchestrator` is a delegation tool with `question` (required) and `wait_seconds`.
- **AC-23** A running delegate's `ask_orchestrator` reaches its orchestrator: a `task_result` already waiting
  returns `status: "running"` with `question`; otherwise the orchestrator gets a `[Tenon]` notice naming the task.
  The orchestrator's `message_task` answers the question (returns `answered: true`) and the delegate's call
  returns that text. With no answer in `wait_seconds` the call says so and the question is cleared. A thread that
  isn't a running delegate gets an error that points to `ask_user`.
- **AC-24** The delegate brief (`framedTask`), the lead brief and the workflow rules tell agents to use
  `ask_orchestrator` when stuck instead of guessing.

### P6 Project images

- **AC-25** `image-frame.ts`: `clampFrame` keeps x/y in 0–100 and zoom in 1–4 (default `{ x: 50, y: 50, zoom: 1 }`);
  `panFrame(frame, { dx, dy }, box, natural)` moves the image with the pointer (dx/dy in box pixels) and changes
  nothing on an axis without overflow; `zoomFrame` clamps; `frameStyle` gives `object-position`,
  `transform: scale(zoom)` and a matching `transform-origin`, so the image always covers its box.
- **AC-26** Server: `writeIcon`/`readIcon`/`removeIcon` mirror the cover (`icon.<ext>` beside the card, replaced and
  removed cleanly); the card stores `icon`, `coverFrame` and `iconFrame`; `update` accepts frames; an invalid
  frame is rejected; a new cover or icon without a frame resets that frame. HTTP: `GET/PUT/DELETE
/second-brain/project/icon`.
- **AC-27** UI: a banner editor to drag, zoom and save or cancel; a Project picture with the same editor in a
  square; `ProjectTile` shows the picture when set; the page and the cover card apply the frames (manual check plus
  source check).

## Tests (frozen after the baseline run)

| Criteria                  | Acceptance                                                                                                                                               | Verification                                                                                                 |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| AC-1–5                    | `app/src/context/auto-compact.test.ts`                                                                                                                   | `app/src/context/auto-compact.verify.test.ts`                                                                |
| AC-6, AC-10, AC-15, AC-27 | —                                                                                                                                                        | `app/src/multi-feature-nov28.verify.test.ts` (source wiring)                                                 |
| AC-7–8                    | `app/src/utils/query-client.test.ts`                                                                                                                     | (AC-8 also: the existing `context/server-sync.test.ts` eviction case)                                        |
| AC-9                      | `app/test-browser/page-cache.test.ts`                                                                                                                    | `app/test-browser/page-cache.verify.test.ts`                                                                 |
| AC-11–14                  | `tenon/test/project/brain-folders.test.ts`                                                                                                               | `tenon/test/project/brain-folders.verify.test.ts`                                                            |
| AC-15                     | `app/src/components/sidebar/new-folders.test.ts`                                                                                                         | (source check above)                                                                                         |
| AC-16–19                  | `desktop/scripts/channel.test.ts`                                                                                                                        | `desktop/scripts/channel.verify.test.ts`                                                                     |
| AC-20–24                  | `core/test/harness-ask-orchestrator.test.ts`, `app/src/features/command-centre/workflows-scope.test.ts`, `tenon/test/agents/command-agent-scope.test.ts` | `core/test/harness-ask-orchestrator.verify.test.ts`                                                          |
| AC-28                     | `app/test-browser/durable-cache.test.ts`                                                                                                                 | `app/test-browser/durable-cache.verify.test.ts`                                                              |
| AC-25–26                  | `app/src/features/second-brain/image-frame.test.ts`, `tenon/test/project/brain-images.test.ts`                                                           | `app/src/features/second-brain/image-frame.verify.test.ts`, `tenon/test/project/brain-images.verify.test.ts` |

Commands (from `tenon/packages/<package>`): `bun test <file>`. Standard checks from the repository root:
`bun run check`, and `bun run test:engine` (P5 changes `core`).

## Not in scope

- Notes page content keeps its live loader (an editor racing a background revalidation is riskier than a reload).
- Subagents a harness runs inside itself (Claude Code's own Task tool) can't call `ask_orchestrator`; only threads
  Tenon delegated can.

## Test changes after the freeze

None of the frozen assertions changed. Tests outside the frozen set whose contract changed:

- `app/src/context/server-sync.test.ts` eviction case: `ttl`/`now` removed, since idle time no longer disposes a
  store (AC-8).
- `tenon/test/project/brain.test.ts`, `tenon/test/server/httpapi-second-brain.test.ts`: the scan result gains
  `pending: []` (AC-11).
- `desktop/electron-builder.config.test.ts`, `desktop/src/main/deep-links.test.ts`: the deep-link scheme is per
  channel (AC-16, AC-18).
- `core/test/harness-delegation.test.ts`: `ask_orchestrator` is in the tool list and the fake handler gains `ask`
  (AC-22).
- `core/test/location-layer.test.ts`: a Location's tool list now includes `ask_orchestrator` (AC-22), in both
  the blocked and the allowed case.
- The workflow reviewer's `MAY.read` wording changed so the frozen AC-21 check ("never edits files" only for the
  reviewer) holds while the reviewer stays read-only.
- AC-28 is a new criterion added after the freeze at the user's request. Its tests
  (`app/test-browser/durable-cache.test.ts`, `durable-cache.verify.test.ts`) were written and run red before the
  code, then frozen separately (scratchpad `frozen/ac28/`). AC-28 also removes "Persisting the page cache across app
  restarts" from Not in scope.

## Completion evidence

One agent wrote the plan, the tests and the code (TOR-1); the verification tests are not independent.

Design picks (workshops built from the real app's markup): auto-compact 1B (folding model list), new folders 2A
(toast), dev icon 3A (dark tile, blue mark), project images 4A (frame in place, square picture editor).

| Part | Status | Commits                            | Criteria          |
| ---- | ------ | ---------------------------------- | ----------------- |
| P1   | Done   | `887d505c`, `ae1778b9`             | AC-1–AC-6         |
| P2   | Done   | `887d505c`, `956999fb`, `5e2b841c` | AC-7–AC-10, AC-28 |
| P3   | Done   | `88dc3493`, `fbb2c4ca`, `6c987095` | AC-11–AC-15       |
| P4   | Done   | `a043b14c`, `3caf15c7`             | AC-16–AC-19       |
| P5   | Done   | `a043b14c`, `6c987095`             | AC-20–AC-24       |
| P6   | Done   | `88dc3493`, `6a1e0fd3`, `5e2b841c` | AC-25–AC-27       |

Docs: `fcbaf697` (architecture README, threat model, design guide, UML coverage, delegation sequence diagram) and
`956999fb` (page cache persistence). Formatting only: `687121df`.

Commands and results (final tree):

- Frozen tests: every file in the frozen tar and in `frozen/ac28` is byte-identical or, after Prettier, identical
  token for token (whitespace and trailing commas only).
- New tests: app (`--conditions=solid`) 8 files 40 pass; app browser (page cache, durable cache) 4 files 21 pass;
  desktop `scripts/channel` 6 pass; core `test/harness-ask-orchestrator` 9 pass; tenon `brain-folders`,
  `brain-images`, `command-agent-scope` 20 pass.
- `bun run check` from the root on the final tree: exit 0 (typecheck, lint with warnings only, format:check,
  check:generated, test, build). One earlier run failed only on the frozen AC-9 "cache is bounded" test, which
  times out near 5 s on this machine with or without these changes: it awaits 301 `setTimeout(0)` ticks, and
  happy-dom's timers on Windows take about 15.6 ms each (301 ticks measured at 4.7 s). It passed in the final run.
- `bun run test:engine`: tenon 3020 pass, 0 fail; core 1631 pass, 1 fail: `device file > is private to the user`
  (`core/test/remote-access/registry.test.ts`, untouched by this change) reads `USERDOMAIN`, which is unset under
  turbo, so it expects `undefined\unknown:(F)`; it passes when run on its own. The first engine run also found two
  real gaps, fixed in `6c987095`: the phone companion's route table lacked the new project routes, and
  `core/test/location-layer.test.ts` didn't list `ask_orchestrator`.

Live checks in the dev app (backend 4199, app 4445; screenshots in the session scratchpad `live/`):

- AC-15: the sidebar header has only Add project (no Scan button); a new `projects/` folder raises the toast on
  load and when the window becomes visible; Add puts the Project in the sidebar; Ignore keeps it out after a
  reload (`p3-1-header.png`, `p3-2-toast.png`, `p3-3-added.png`).
- AC-6: Settings › Harnesses shows Auto-compact on Claude Code, Codex and the Default agent; 80 % saves as 80%,
  an invalid value shows the error, Per model folds open and a model value saves; both survive a reload
  (`p1-1-opening.png`, `p1-2-open.png`, `p1-3-after-reload.png`).
- AC-27: a new cover opens the in-place editor before upload; zoom and drag change the frame; Save persists it
  across a reload and the Projects card applies it; the tile menu adds a picture through the square editor; the
  menus offer Change/Reposition/Remove once set; Escape cancels (`p6-1` to `p6-6`).
- AC-28: with every request to the backend held for 8 s after a restart, Home and the Projects page show their
  data before the server answers (Projects page 8 ms after the click; `restart-2-home-network-held.png`,
  `restart-3-projects-network-held.png`). The first run of this check found the Projects page held in Suspense by
  a cover image read; fixed in `5e2b841c`.

Review panel round 1 (on `951eb428`), each fix in its own commit:

- AC-18 (`5d0f24e8`): the renderer parsed only `tenon://`, so dev-build links (`tenon-dev://`, rebuilt on that
  scheme by the main process) did nothing. It now accepts the three Tenon schemes for its two hosts;
  `desktop/src/main/deep-links-renderer.test.ts` feeds main-process-rebuilt links for dev, beta and prod into the
  renderer parser. Architecture and release docs no longer say the scheme is always `tenon://`.
- AC-4, AC-6 (`ecb4e3bd`): `step.ended` arrives while the session is still running, so the first compact was
  refused and toasted, and with two windows one always lost. The refusal now carries service
  `session.compact.busy`; the client raises `CompactBusyError`, which keeps the session armed and retries on
  `session.idle`, an idle status or a 3 s timer (at most five times) with no toast; windows claim a session in
  `localStorage` first, and a compaction another window started ends the wait. Tests:
  `app/src/context/auto-compact-busy.test.ts` (busy then idle retry, timer retry bound, status idle and foreign
  compaction, two windows, claim expiry and broken storage).
- AC-10 (`d2d748da`): Command Centre threads now read through `createCachedResource`
  (`command-centre.threads:<server>`), so they persist like the other page entries; a failed listing keeps the
  last list. Source check: `app/src/features/command-centre/command-centre-cache.test.ts`.
- Notes (`04c424e5`): cancelling a task clears an open `ask_orchestrator` question and returns the waiting call
  (`core/test/harness-ask-cancel.test.ts`); a scan result without `pending` counts as none and the e2e mock
  returns `pending`; the Spanish overlapping-folder error is restored with the new meaning.

Review panel round 2 (on `a2d1c2ec`): every `OperationUnavailableError` from compact had been labelled busy, so
"nothing to compact", a Codex decline and a blank summary were retried silently up to five times. Now only a
running or compacting session raises it with `busy: true` and answers `session.compact.busy`; the unavailable
outcome keeps `session.compact` and its toast (`tenon/test/server/compact-unavailable.test.ts`; the
`httpapi-session.test.ts` expectation is back to `session.compact`, as at the base). Also: the deep-link test
uses a real Windows path (`String.raw`), a settled compaction releases its `localStorage` claim
(`releaseAutoCompact`), and the watcher's retry timers stop on cleanup (`dispose`); tests in
`auto-compact-busy.test.ts`.

After round 1: `bun run check` exit 0 (app 1573 + 82 pass, desktop 298 pass, build); `bun run test:engine` tenon
3020 pass, 0 fail, core 1632 pass, 1 fail (the same `device file > is private to the user`, `USERDOMAIN` unset
under turbo). Live: the Command Centre's thread list is in the persisted page cache
(`command-centre.threads:<server>`). Not checked live: the busy-refusal path of auto-compact, which needs a backend
running this branch's server change during a real harness turn (covered by unit tests).

Known: `tenon/test/project/instance-bootstrap.test.ts` has two timeouts that also fail on the base commit.
`docs/architecture/uml.md` was already not Prettier-formatted at the base; new rows follow its style and the file
was not reformatted wholesale.
