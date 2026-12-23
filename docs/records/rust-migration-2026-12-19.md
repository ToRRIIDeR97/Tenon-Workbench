# Rust desktop host migration, 2026-12-19

This record covers phase 1 of moving the desktop app from Electron to Rust. The
decision and its consequences are in
[ADR-014](../adr/ADR-014-rust-desktop-host.md).

## What changed

| Before (Electron) | After (Rust) |
| --- | --- |
| `desktop/src/main` (Node, Electron main) | `desktop/src-tauri/src` (Rust, Tauri 2) |
| `desktop/src/preload` (`contextBridge`) | `desktop/src/bridge` (the same `window.api` built on Tauri `invoke` and events) |
| electron-vite renderer build | Vite (`desktop/vite.config.ts`), same plugins and output |
| Tenon server in an Electron utility process | `tenon-server`, a `bun build --compile` sidecar the host supervises |
| electron-builder (`electron-builder.config.ts`) | `tauri build`, configured per channel by `tauriConfig` in `desktop/scripts/channel.ts` |
| electron-store files | `store.rs`: the same JSON files and keys |
| `safeStorage` | `secrets.rs`: a master key in the OS keyring with AES-256-GCM |
| imapflow, `net.fetch`, node-pty | `async-imap`, `reqwest`; no PTY yet (see the WSL gap) |
| Chromium `WebContentsView` browser | A child webview (`browser.rs`) |
| Chromium `capturePage` | `capture.rs`: WebKitGTK, WKWebView and WebView2 snapshot APIs |

Every preload channel has a Rust handler: windows and title bar, deep links,
files and file viewer, drafts, logging and diagnostics, Google accounts and the
calendar and tasks domain, mail with Gmail and IMAP, thread sync, harness sync,
remote access, dictation, the embedded browser and its agent bridge, device
tools, the computer-use indicator, the SVG renderer and the WSL server
controller. The renderer source (`tenon/packages/app`) is unchanged.

## Performance

Measured with `desktop/scripts/bench-startup.ts`: 5 runs after a warm-up run,
medians, a fresh profile for each run, 20 s settle (raw samples in
[rust-migration-2026-12-19-bench.json](rust-migration-2026-12-19-bench.json)). The machine was Linux
6.18 x86_64 with 4 vCPUs under Xvfb, with no GPU. Electron 45 used the
`dist/dev/linux-unpacked` build. Tauri used the release `.deb` build of the
dev channel on WebKitGTK 2.52.6.

| Metric | Electron | Rust (Tauri) | Change |
| --- | ---: | ---: | ---: |
| Installed size | 367.8 MiB | 146.3 MiB¹ | −60 % |
| Installer | — | 68.9 MiB `.deb` | |
| Window ready to show | 1,238 ms | 363 ms | −71 % |
| First route rendered | 1,945 ms | 1,146 ms | −41 % |
| Bootstrap settled | 2,509 ms | 2,654 ms | +6 %³ |
| Server listening | 1,046 ms | 1,349 ms | +29 % |
| Processes | 7 | 4 | −3 |
| Memory (PSS), host and webview | 383.6 MiB | 552.2 MiB² | +44 % |
| Memory (PSS), server | 357.6 MiB | 362.1 MiB | +1 % |
| Memory (PSS), total | 741.2 MiB | 922.0 MiB² | +24 % |

¹ The size does not include WebKitGTK, a system library (about 80 MiB with
JavaScriptCore), because the OS shares it between apps. It also does not
include the 5.2 MiB ripgrep resource that the Electron build had, because that
resource is copied only when it is staged. Renderer source maps are left out
of the package, as electron-builder did.

² Without a GPU, WebKitGTK composites through Mesa's software renderer, which
adds about 200 MiB of anonymous memory to `WebKitWebProcess`. With
`WEBKIT_DISABLE_DMABUF_RENDERER=1` the same build measured:

| Metric | Rust (Tauri), no DMA-BUF renderer | Change against Electron |
| --- | ---: | ---: |
| Window ready to show | 367 ms | −70 % |
| First route rendered | 1,084 ms | −44 % |
| Bootstrap settled | 2,349 ms | −6 %³ |
| Memory (PSS), host and webview | 341.2 MiB | −11 % |
| Memory (PSS), total | 697.1 MiB | −6 % |

³ Bootstrap settled is within run-to-run noise: Electron ranged from 2,327 to
2,623 ms, Tauri from 2,281 to 2,680 ms and Tauri without DMA-BUF from 2,079 to
2,529 ms. Most of it is the server's workspace bootstrap, which is unchanged.

Notes:

- The server starts later because the compiled Bun binary is 124 MiB and is
  read from disk, while Electron's utility process reused its already loaded
  Node runtime. The server's memory is the same.
- These are Linux numbers only. macOS (WKWebView) and Windows (WebView2) were
  type-checked through cross-compilation but not run, so their numbers are
  still unmeasured.

## Known gaps

These behaviours differ from the Electron app, or haven't been ported yet:

- **Windows and focus:** there is no `setForceFocus`, no unresponsive-renderer
  sampler, and no "render process gone" dialog. The system webviews don't expose
  these the same way.
- **Storage:** Chromium `localStorage` and IndexedDB from the Electron profile
  aren't migrated. Secrets sealed with `safeStorage` can't be decrypted, so
  Google, mail and sync accounts must reconnect once.
- **Platform webviews:** WebKitGTK has no inline PDF viewer. On Windows,
  drag-and-drop of files doesn't give file paths to the page. Rendering differs
  by engine.
- **Frames and permissions:** on macOS and Linux the system webview doesn't
  tell the navigation policy which frame navigates. A frame's `http(s)`
  navigation is cancelled and opened in the system browser instead of being
  dropped, and `data:` and `blob:` frame navigations are allowed. Windows keeps
  Electron's rule. Main windows have no permission handler, so each engine's
  default applies. Electron's `disable_non_proxied_udp` WebRTC policy has no
  equivalent.
- **Startup:** the host waits for the sidecar's `ready` message (60 s stall
  limit) and doesn't poll `/global/health` afterwards as Electron did.
- **Updater:** it is disabled, as it was in the Electron candidate builds.
- **Background CLI:** the v2 background-cli sidecar isn't ported.
- **Dictation:** there is no microphone permission preflight and no free-disk
  (`statfs`) check before the model download.
- **IMAP:** an append returns `<drafts>:appended` and not the server's UID.
- **Embedded browser:**
  - There is no permission handler and no subresource blocking. Only
    navigations are blocked, and the Tenon server requires auth anyway.
  - There are no load-failure or certificate events and no network log.
  - The console log covers only the current page.
  - The element picker runs in the page's main world.
  - The consent dialog uses the info style.
  - Subframe navigations can ask for consent.
  - On WebKit, `canGoBack` falls back to the host's own history.
  - On macOS before 14, the browser shares the default data store.
- **WSL:** the distro install runs without a PTY.
- **SVG renderer:** it rasterizes with a canvas in a hidden window, which
  WebView2 may throttle. This is unverified on Windows.
- **Computer-use indicator:** on Linux, its transparent window needs a
  compositor.
- **Linux packaging:** WebKitGTK 4.1 is a package dependency, not bundled.
- **Development builds:** the deep-link scheme isn't registered and Tauri logs
  a warning.

## Roadmap

The remaining TypeScript was about 520,000 lines when phase 1 ended, tests
included. On 2026-12-22 it was about 286,000 lines without tests and the
generated SDK: about 139,000 in the three UI packages and 147,000 elsewhere,
mostly the server. The phases keep the HTTP API
and the UI behaviour fixed, so each step can be shipped and measured on its own.

| Phase | Scope | Size (TypeScript lines) | Status |
| --- | --- | ---: | --- |
| 1 | Desktop host: Electron main and preload to Rust | 15,000 Rust lines written | Done |
| 2 | Server domains into the Rust host, one at a time, behind the same HTTP API routes: the Second Brain stores first, then planner, mail and Google, then sessions, then the agent runtime and providers | `tenon` 142k, `core` 101k, `llm` 19k, `codemode` 11k, others 12k | In progress: domain logic moves first into `tenon/packages/engine` ([ADR-015](../adr/ADR-015-rust-domain-engine.md)); the planner calendar codec and store, the wiki links, front matter, the vault index and the vault's page, history, timeline and log files, the Project card listing, reads and writes, `FileMutation`, Project timelines and logs, vault pages, the vault's collation, the Project card rules, the workspace folder scan and manifest read, the vault's folder scans, vault open, note migration, the token usage summary, the calendar search, patch parsing and applying, the edit tool's text replacement, tool output truncation, the read tool's lines, the core read tool's pages, the shell output tail, splitting a tree diff into file patches, file listing for glob and find, grep and wildcard and permission rule matching are done, and the desktop host serves the calendar route itself ([ADR-016](../adr/ADR-016-desktop-gateway.md)) |
| 3 | UI from SolidJS to Leptos with the same CSS and i18n keys, route by route | `app` 157k, `session-ui` 22k, `ui` 14k | In progress: components move as Leptos islands ([ADR-017](../adr/ADR-017-leptos-islands.md)); the build, loading and parity gate are in place; thirty-two islands so far (project card details, vault rows, backlinks, version history, the Brain home's session, Today and Project lists, the Project overview lists, the Project section index, the Project pages grid, the Project GitHub task list, the computer use permission rows, the weekly review lists, the workflow run list, the Usage page's heaviest threads, By day chart and composition, the desktop widget's Status face, the Command Centre's action log, approval queue and Done for you list, the hub's activity, Needs you, At work and Projects lists, crew cards and plans, the agent write preview, the Calendar agenda, month grid and task list, and the Routines table) |
| 4 | Remove Bun and the TypeScript toolchain from the desktop build, except for a small process that runs users' own JavaScript extensions ([ADR-018](../adr/ADR-018-javascript-extension-host.md), proposed) | — | Not started |

Each phase 2 domain needs the existing contract tests in `packages/tenon/test`
to pass against both the TypeScript and the Rust handler before the TypeScript
one is deleted. Phase 3 needs the Playwright suites in `packages/app/e2e` to
pass unchanged.

### Phase 2 progress

[ADR-015](../adr/ADR-015-rust-domain-engine.md) changes the order inside
phase 2. Domain rules move first into the `tenon-engine` crate. The server calls
them through the native addon, so agent tools, search and the HTTP handlers
share one implementation. The HTTP routes move after their domains.

| Domain | Moved to Rust | Gate | Still TypeScript |
| --- | --- | --- | --- |
| Wiki links | Link finding outside code, link and page keys, link rewrite after a page move, backlink index entries, snippets | `test/knowledge` (49 tests) and engine unit tests. Differential run: 88,000 random bodies, all eight functions, no mismatches. | None |
| Vault index | Walk (glob-compatible, no symlinks, case rules per platform), page filters, `realpath` containment, the stat cache, page reads and parsing, wiki backlinks, listing, search and backlink queries, on a worker thread | `test/knowledge`, `test/project`, `test/server/httpapi-second-brain*.test.ts`, `test/agents/second-brain-app-tools.test.ts` (225 tests) and engine unit tests. Differential run: 40 seeds of random vaults (front matter, headings, links, folders, conflict copies, logs, non-ASCII names) with edits between rounds, comparing every listing, search and backlink answer. No mismatches. | The folder to Project id map (the page description and the order moved with the vault pages and the collation) |
| Vault files | Reading and writing pages, history versions, timelines and logs: `lstat`/`realpath` containment, the 5 MiB cap, create without replace, compare-and-swap writes, removal, folder listings and log appends, serialised per file on a worker thread | `test/knowledge`, `test/project`, `test/server/httpapi-second-brain*.test.ts`, `test/agents/second-brain-app-tools.test.ts` (225 tests) and engine unit tests. Differential run: 60 seeds, 54,000 random reads, writes, moves, removals, history, timeline and log operations against the TypeScript store on a vault with symlinks, a dangling link, a read-only page, invalid UTF-8, a byte order mark, an oversized page and damaged timelines, comparing every result and the whole tree after each one. No mismatches. | Creating `project.json`, the machine file and migration (the page, timeline and log rules moved in the rows below) |
| Project card listing | Finding cards in the managed and legacy layouts, location containment, the 1 MiB cap, the stat cache, reading and front matter parsing | `test/project`, `test/knowledge`, `test/planner`, the Second Brain HTTP and app-tool tests (233 tests) and engine unit tests. Differential run: 4,800 listings over 40 seeds of random card trees (both layouts, duplicate ids, id mismatches, invalid fields and YAML, a byte order mark, oversized cards, symlinks in and out, dangling links, a folder named `project.md`) with an edit between passes. No mismatches. | Card decoding, validation and ordering (moved with the card rules) |
| Project card files and vault scans | Reading a single card; creating and updating cards; cover and icon files; `notes/.gitkeep` and the derived Project timeline files; the vault's `project.json` and `workspace.json` scans and conflict-copy listing | `test/project` (one test now blocks the create with a file instead of a mocked `FileMutation`), `test/knowledge`, `test/planner`, the Second Brain HTTP and app-tool tests (233 tests). Differential runs: 12,000 random card creates, updates, reads, listings, image writes and removals and timeline syncs over 25 seeds, with cards deleted, corrupted and replaced by folders between steps and a `.tenon` symlinked outside the location; and 30 seeds of the vault store run with conflict copies, symlinked folders and damaged `project.json` files. Every result and the whole tree after each step compared; no mismatches. | `AGENTS.md`, the workspace manifest, linked folders and the link index (the card rules moved below) |
| File mutation | `FileMutation`: create without replace, writes, BOM-preserving text writes, compare-and-swap writes and removal, under the vault's per-file lock; used by the `write`, `edit` and `apply_patch` tools, the file HTTP handler, `AGENTS.md` and the workspace manifest | `core/test/file-mutation.test.ts` and the `write`, `edit` and `apply_patch` tool tests (tests that injected faults into `FSUtil` replaced by real concurrent writes), `test:engine` and engine unit tests. Differential run: 18,000 random operations over 300 seeds on a tree with folders, paths under a file, symlinks, a dangling link, a read-only file and missing parents; every result and the whole tree after each one compared. No mismatches. | Target resolution (`LocationMutation`) |
| Project timelines and logs | `timeline.json` decode, validation and cleaning, the byte-identical file and its SHA-256 revision, the damaged-file move; listing and parsing the log files and removing an entry under the per-file lock | `test/knowledge`, `test/project`, the Second Brain HTTP and app-tool tests (224 tests; the log-parsing unit test moved to the engine) and engine unit tests. Differential run: 16,000 random timeline reads and writes, log reads, appends and removals over 400 seeds, with damaged, folder, non-UTF-8 and duplicate-key timelines and log files with CRLF, stray carriage returns, U+2028, a byte order mark, `.MD` names, symlinks, folders and an oversized file. No mismatches. | Finding and creating the Project folder, append validation (the log order moved with the collation) |
| Vault pages | Page decode (title, id, properties, `updated_at`) and encode (key order, byte order mark), property validation, page paths for new pages and Project folders, reading, writing, creating, removing, moving and renaming pages with their history and the link rewrite in other pages, history listing and versions, the Routines folder listing; `unicode-normalization` added for NFC names | `test/knowledge`, `test/project`, `test/server/httpapi-second-brain*.test.ts`, `test/agents` (412 tests; the `newPagePath` and `titleFromBody` unit tests moved to the engine) and engine unit tests. Differential run: 24,000 random reads, writes, creates, removals, moves, history and version reads, backlinks and folder listings over 800 seeds, on vaults with Project folders (one duplicate id), log folders, conflict copies, NFD names, invalid UTF-8, an oversized page, a folder named like a page, more than 20 history versions and front matter with arrays, dates, binary, anchors, `__proto__`, integer keys and array, string, number and date roots. Every result, every warning logged and the whole tree after each operation compared. No mismatches, apart from the documented crash fix below. | Finding and creating the Project folder before the call, the machine file and migration |
| Project card rules | Card decoding (version 1 fields, legacy folders, outcome from the body, images, frames, dates), validation reasons, encoding over the previous front matter, the Projects list order with collation keys | `test/project` (157 tests, three updated for the new `decode`/`encode` signatures), the Second Brain HTTP and app-tool tests, engine unit tests. Differential runs: 40,000 random cards over three paths (13,967 decodes, 41,901 encodes with mutated infos) and 8,000 random creates, updates, gets and listings over 320 seeds. No mismatches. | Finding and creating the Project folder name, image files |
| Workspace folders and manifest | The project folder scan (case-insensitive `projects` folders, hidden, id, symlink and working-copy rules, collation order) and the `.tenon/workspace.json` read (1 MiB cap, error reasons, schema rules) | `test/project`, `test/knowledge`, the Second Brain HTTP and app-tool tests (223 tests) and engine unit tests. Differential run: 4,800 random scans, adopts, ignores, links, unlinks and listings over 400 seeds. No mismatches. | Linked-folder checks, the manifest write, the link index, `AGENTS.md` |
| Vault folder scans | Decoding each vault folder's `workspace.json` and `project.json`, the unreadable list | `test/knowledge`, `test/project` (203 tests) and engine tests. Differential run: 3,000 vault opens and Project folder lookups over 500 seeds. No mismatches. | Vault open and note migration (vault open moved below) |
| Vault open | The machine map (decode, damaged-map move, mapping writes), choosing or creating the workspace folder, `vault_unavailable` | `test/knowledge`, `test/project` (203 tests) and engine tests. Differential run: 3,000 opens and Project folder lookups over 500 seeds. No mismatches. | The root and inside-workspace check |
| Project timeline sync | Reading the calendar under its cross-process lock, the Project card list (skipped and mismatched cards, the managed card winning), rewriting each touched timeline whose items changed; the gateway runs it in-process instead of calling the server | `test/project`, `test/planner`, `test/server/httpapi-second-brain*.test.ts`, `test/agents/second-brain-app-tools.test.ts`, `test/knowledge` (229 tests), engine tests and the gateway test. Differential run: about 2,400 syncs over 6 seeds (cards in all three layouts, mismatched and damaged cards, duplicates, missing, damaged, folder and symlinked timelines, a damaged or missing calendar, touched sets with unknown ids). Same files in every run, except where one write failed: the old parallel writes could stop the others part way; the engine writes every other timeline, then reports the failure. Times are even (8 to 10 ms per sync of 50 Projects and 2,000 events). | None |
| Project list | Scanning the cards with the per-file cache, unreadable and mismatched cards reported in scan order, the managed card winning, sorting by status, newest `updatedAt` and name with the engine's collation keys; `GET /second-brain/projects` served by the desktop gateway | `test/project` (155 tests), `test/server/httpapi-second-brain*.test.ts`, engine tests and the gateway test. Differential run: 600 lists over 200 random workspaces (every layout, duplicate and mismatched ids, broken cards, names and dates equal up to case and accents, unknown statuses, cache reuse after edits). No mismatches. With 300 Projects: warm 5.8 ms against 5.5 ms, cold 11.6 ms against 17.3 ms. | The TypeScript route for the standalone server and remote access |
| Project read | Picking the card path by layout, the location containment and 1 MiB cap, decoding, the id check; `GET /second-brain/project` served by the desktop gateway when the card reads cleanly | Engine tests and the gateway test. Differential run: 3,745 reads over 3 seeds (every layout, byte order mark, broken YAML, invalid UTF-8, wrong ids, symlinks out of the workspace, oversized cards, folders in place of cards, odd ids). No mismatches. | Error responses (the gateway forwards those to the server) |
| Project cover and icon read | The card read above, the image name check, the file read and the data URL (signature check); `GET /second-brain/project/cover` and `/icon` served by the desktop gateway | Engine tests and the gateway test. Differential run: about 5,800 reads over 5 seeds (each extension, swapped names, wrong signatures, missing files, folders and symlinks out of the workspace). No mismatches. | Error responses |
| Workspace instructions | Reading `AGENTS.md`: real-path containment, the 256 KiB cap, missing and unreadable files, `TextDecoder` decoding | `test/project`, `test/server/httpapi-second-brain*.test.ts` (169 tests) and an engine test. Differential run: 600 random workspaces covering every outcome. No mismatches. | Writing and removing (`FileMutation`, already in the engine) |
| Workspace instructions read route | `GET /second-brain/instructions` served by the desktop gateway with the engine read above; the path is the resolved directory joined with `AGENTS.md` | The gateway test (missing, found with a byte order mark, over the cap). | Refusals and errors (forwarded to the server). |
| Vault reads | `GET /second-brain/vault/pages`, `/page`, `/page/history`, `/backlinks`, `/timeline`, `/log` and `/conflicts` served by the desktop gateway once the server has opened the vault; the name a conflict copy came from | Engine tests, the gateway test, `test/knowledge`, `test/project`, `test/planner`, the Second Brain HTTP and app-tool tests (229 tests). Differential run: 33,896 live reads over 10 seeds, no mismatches. 150 pages: one page 0.6 ms against 2.5 ms, the list 1.1 ms against 2.5 ms; 1,000 pages: the list 6.7 ms against 3.7 ms | Opening the vault, moving workspace notes, error responses |
| Vault writes | `PUT` and `DELETE /second-brain/vault/page`, `POST /second-brain/vault/page/move` and `PUT /second-brain/vault/timeline` served by the desktop gateway; an OS lock shared by both processes behind every engine file write | Engine tests, the gateway test. Differential run on twin workspaces: 5,939 random writes over 12 seeds, same responses and files. Four processes, 6,000 increments, none lost. Saving a page: 2.0 ms against 5.7 ms | Log entries, creating a Project's vault folder, error responses |
| Project and instructions writes | Creating and updating Projects, their covers and icons, and `AGENTS.md` writes served by the desktop gateway; the gateway's Project reads now return unset fields as `null` like the server | Engine tests, the gateway tests. Differential run on twin workspaces: 4,800 random writes over 10 seeds, same responses and files; 104,016 reads, no mismatches. Update 0.6 ms against 1.7 ms, create 1.9 ms against 2.8 ms | Folder scans, linked folders, workspace Projects, error responses |
| Thread lists | `GET /api/session`, `/experimental/session` and `/session` served by the desktop gateway from the read-only database connection | Host tests. Differential run: 7,656 requests over 8 seeds, no mismatches. Newest 50 threads: 1.0–1.5 ms against 3.0–4.4 ms | Development builds, lists with equal update times or malformed rows, queries by project, workspace or start time |
| Reading a thread | `GET /session/:id`, `/todo`, `/message` and `/message/:messageID` served by the desktop gateway from a read-only database connection | Engine and host tests. Differential run: 16,973 requests over 12 seeds, no mismatches. 80 messages: 2.8 ms against 6.9 ms | Development builds, every change to a thread, malformed rows, error responses |
| File tree and editor | `GET /file`, `GET` and `PUT /file/content` served by the desktop gateway, with the ignore rules in Rust | Engine tests, the gateway tests. 2,880,000 ignore checks against the npm package, no mismatches. Differential run: 12,126 reads and 5,000 saves over 20 seeds, no mismatches. Reading a 5 KB file: 0.2 ms against 1.7 ms; saving 1.2 ms against 2.9 ms | Folders with non-ASCII names, unusual ignore patterns, file and text search, reverting changes, error responses |
| Calendar search | Reading the calendar, skipping items waiting to be deleted, matching titles, details and notes as `toLowerCase` and `indexOf` do, the snippets and the limit | `test/knowledge` and `test/planner` (search unit and route tests) and engine tests. Differential run: 6,000 random calendars over 4 seeds, no differences. 5,000 events and tasks: 6.9 to 8.9 ms against 14 to 22 ms | Page and thread search |
| Token usage summary | Totals, cost, days by time zone offset, per-harness totals, thread roots through the parent chain, subagents and thread children, the heaviest harness and model, the sort orders | `test/agents/token-usage.test.ts` (13 tests) and engine tests. Differential run: 4,000 random inputs, same summary or the same `Invalid time value` error. 1,000 rows 2.4 ms against 4.3 ms; 100,000 rows 136 ms against 108 ms, mostly the JSON crossing | The SQL read and subagent traces in `TokenUsage.read` |
| Patches | Parsing both `apply_patch` dialects (heredoc unwrap, headers, chunks, the strict errors), the four matching passes, applying chunks, the byte order mark and the server dialect's line diff | `core/test/patch.test.ts`, `core/test/tool-apply-patch.test.ts`, `test/patch`, `test/tool/apply_patch.test.ts` (62 tests) and an engine test. Differential run: 13,000 random patches over 4 seeds, parsed in both dialects, and about 14,000 applies, no differences. A 5,000-line file: 1.7 ms against 5.0 ms | Reading and writing the files (`FileMutation` for the core tool) |
| Edit replacement | The edit tool's nine replacement passes, the span guard, the uniqueness check, `replaceAll` with JavaScript's replacement patterns, the error messages | `test/tool/edit.test.ts`, `test/tool/parameters.test.ts` (129 tests with the write and patch tool tests) and an engine test. Differential run: 20,000 random edits over 4 seeds; one difference, an empty match with `replaceAll` next to an emoji (JavaScript splits the surrogate pair). 20,000 lines: 2.5 ms against 3.0 ms; a miss through every pass 37 ms against 57 ms | Reading, writing, the diff and the LSP check |
| Tool output truncation | Splitting the output, keeping head or tail lines within the line and UTF-8 byte limits, the removed count and unit | `test/tool` (348 tests, 19 for truncation) and engine tests. Differential run: 100,000 random texts and limits over 4 seeds, no differences; with lone surrogates the preview has U+FFFD in their place. 200 KB: 0.10 ms against 0.13 ms | Writing the full output file, the hint, the cleanup |
| Read tool lines | BOM strip, line splitting, the 2,000-unit line clip, the 50 KB cap, the line count past the limit | `test/tool` (348 tests, 40 for read) and engine tests. Differential run: 23,000 random files in random chunk sizes over 5 seeds, no differences; lone surrogates become U+FFFD. 400,000 lines: 0.3 ms against 60 ms; 26 MB: 25 ms against 270 ms | Path checks, binary detection, images and PDFs, directory listing, the output text |
| Core read tool pages | Chunked reading, the per-segment binary check, strict UTF-8 decoding, the line clip, the 50 KB cap and the next line | `core` read tool tests (27) and engine tests. Differential run: 12,000 random files over 4 seeds, no differences; lone surrogates become U+FFFD. 9.6 MB from line 150,000: 51 ms against 149 ms | Media, PDFs, whole small files, directory listing |
| Wildcard and permission rules | `Wildcard.match`, the last matching rule in `Permission.evaluate` | `core` wildcard tests, `test/permission`, `test/mcp` and engine tests. Differential run: 600,000 random inputs and patterns over 3 seeds, no differences. 40 rules: 8 to 11 µs against 26 to 33 µs | `Wildcard.literal`, the rest of the permission service |
| Shell output tail | The last lines within the line and byte limits, the end of an over-long last line | `test/tool/shell.test.ts` (25 tests) and engine tests. Differential run: 400,000 random outputs and limits over 4 seeds, no differences. 200 KB: 0.10 to 0.12 ms against 0.33 to 0.46 ms | Streaming the output, the metadata preview, the full output file |
| Tree diff split | The `diff --git` chunks of a whole-tree diff and each chunk's file name | `test/project/vcs*` and `test/git` (39 tests) and engine tests. Differential run: 400,000 random patches over 4 seeds, no differences. 7.4 MB: 1.5 to 1.8 ms against 2.5 to 2.8 ms | Running git, per-file patches, the patch size caps |
| Glob and find file listing | The walk and ignore rules of `rg --files`, the glob overrides, the limit | `core` ripgrep and location tests, `test/tool/glob.test.ts` and `grep.test.ts`. 120 configurations listed the same files as rg 15.1.0. `*.ts`, limit 100: 2.0 ms against 18.7 ms | — |
| Grep | rg's matcher, searcher, binary and encoding handling, walk and JSON match records | `core` ripgrep and location tests, `test/tool` (348 tests). 188 searches gave the same records as rg 15.1.0 three runs in a row. First 100 matches: 2.9 ms against 8.0 ms | Parsing the records, which stays in `Ripgrep.grep` |
| Project images | Cover and icon data URL checks (format, base64, 6 MiB limit, signature) and the data URL for a stored image | `test/project` (156 tests) and engine tests. Differential run: 20,000 random data URLs and stored files. No mismatches. Slower per call because the string crosses the addon (0.56 ms against 0.11 ms to decode a 300 KB image). | Reading and writing the image file stays in `brain.ts` (through `locationFile*`) |
| Note migration | Finding workspace notes, the Project from path or front matter, Project folder creation, copies, backups, removal and empty-folder cleanup | `test/knowledge`, `test/project` (203 tests) and engine tests. Differential run: 400 random workspaces; same results and warnings in all, same files in 395 (the other 5 differ only in which of two same-named notes or Projects keeps the plain name). | None |
| Collation | The order `localeCompare` gave the vault listing, backlinks and the log: the root collation's character classes, base letters with compatibility decomposition and ICU's expansions, accent and case levels; page descriptions and sort keys computed once per page in the index | Engine unit tests (the printable ASCII order, accents, kana, compatibility characters). Agreement with `localeCompare`: 199,300 random title and path pairs, none differing; 27,075 single-character pairs, 2 differing (superscript against circled digit). The vault differential run above with 2,600 listings, 1,500 searches, 1,400 log reads and backlinks: no mismatches. | None in the vault |
| Front matter | Parsing and writing: gray-matter's parse and stringify paths, the js-yaml 3.15.2 safe loader and dumper and `JSON.parse`, with the size, alias, nesting and `---js` guards; `gray-matter` removed | `core/test/frontmatter.test.ts`, `test/knowledge`, `test/skill`, `test/config`, `test/project`, `test/server/httpapi-second-brain*.test.ts` (412 tests) and engine unit tests. Differential runs: 360,000 random documents across 12 seeds and 3 time zones for parsing, 100,000 random data objects across 15 seeds and 2 time zones for writing; output and errors, no mismatches. | None |
| Planner calendar | Document decode and migration, validation, normalisation, encode (byte-identical files), real-date check; the store (file I/O, cross-process lock, CAS writes, legacy move, corrupt-file move); `GET`/`PUT /second-brain/calendar` served by the desktop gateway | `test/planner`, `test/server/httpapi-second-brain.test.ts`, `test/agents/second-brain-app-tools.test.ts`, `test/project/brain.test.ts` and `test/knowledge`: 102 tests pass against both implementations, 110 calendar tests on the engine store. Differential runs: 380,000 random documents and inputs across 10 seeds; 3,700 HTTP requests, gateway against the TypeScript server. No mismatches. | The TypeScript route for the standalone server and remote access (the timeline sync moved to the engine, row below) |
| Permissions and file tools (not used by the app yet) | Permission rules, asking and replying, `write`, `edit`, `apply_patch`, `read`, `glob`, `grep`, `todowrite`, `question`, `webfetch`, `websearch`, `bash`, `skill`, `lsp`, language servers, MCP servers and their sign-in, formatters, instruction files, the outside-folder check and output shortening, in `agent/src/permission.rs`, `agent/src/question.rs`, `agent/src/instructions.rs`, `agent/src/html`, `agent/src/shell`, `agent/src/skills`, `agent/src/format.rs`, `agent/src/lsp`, `agent/src/mcp`, `agent/src/rpc.rs` and `agent/src/tools` | 2,880 shared steps checked by the `packages/tenon` tests and the agent's tests. Differential runs: 156,000 tool calls, 312,000 permission steps and 20,000 instruction steps, no mismatches; 60,000 web pages, where Markdown differs only around SVG and MathML (ADR-018); 40,100 shell commands read for permission, no mismatches. | Plan and task tools, with the agent loop; code mode, with the extension host |
| Agent turn rules (not used by the app yet) | Stored threads to model messages, per-provider changes, model settings and reasoning variants, tool schemas, system prompts, request headers, compacted history, context limits, provider errors and retries, in `engine/src/turn` | Shared cases checked by `packages/tenon` and the engine. Differential run: 62,000 generated cases, no mismatches. | The TypeScript agent loop, which the app runs |
| Provider requests and replies as the AI SDK sends them (not used by the app yet) | Anthropic, OpenAI, Azure, Google Gemini, Vertex (Gemini and Claude) and the OpenAI-compatible family (OpenAI-compatible, Cerebras, DeepInfra, Together AI, Vercel), in `engine/src/turn/wire` | Shared cases checked by `packages/tenon` and the engine. Differential runs: 27,000 Anthropic, 12,000 OpenAI, 8,000 Azure and 22,000 Google cases, and 9,000 across all of them, matched apart from the differences listed in ADR-018. No real provider was called. | The other AI SDK providers and link downloads |
| System context (not used by the app yet) | The environment, date, chat guidance, instruction files, skills and references a model is told about, and the updates when they change, in `engine/src/context` and `agent/src/store/context.rs` | 45 shared cases checked by the `packages/core` tests and the agent's tests. Differential runs: 60,000 generated steps over real folders, no mismatches. | Listing skills and references; the context text of the older session path |
| Event log and thread tables (not used by the app yet) | Appending and replaying events, the thread, message, part and prompt queue tables, and loading a thread's messages, in `engine/src/thread` and `agent/src/store` | 13 shared runs checked by the `packages/core` tests and the agent's tests. Differential runs: 252,000 generated steps; results, errors and every table row, no mismatches. | Notifying listeners and the switch, which happens together with the agent loop |
| Sending requests to model providers (not used by the app yet) | URL, headers, defaults, retries and streaming, in the new crate `tenon/packages/agent` | 212 shared cases, 40,000 generated requests, and tests against a local server | See the next row |
| Model provider formats (not used by the app yet) | Building the request bodies and decoding the streamed responses of Anthropic Messages, OpenAI Chat, OpenRouter, OpenAI Responses, Gemini and Bedrock, including splitting the response bytes into events | 278 requests, 221 streams and 161 byte streams and 204 HTTP failures and signatures checked by both the `packages/llm` tests and the engine's tests. Differential runs: 180,000 generated requests, 144,000 generated streams 40,000 byte streams and 80,000 failures and signatures, no mismatches. | Reading credentials and provider settings, OpenAI's WebSocket transport; the protocols themselves until the Rust agent runtime replaces the AI SDK path |

The ADRs have the timings and the behaviour differences:
[ADR-015](../adr/ADR-015-rust-domain-engine.md) for the codec, the wiki
links and front matter,
[ADR-016](../adr/ADR-016-desktop-gateway.md) for the route.

### Phase 3 progress

[ADR-017](../adr/ADR-017-leptos-islands.md) moves the UI bottom-up. A Solid
component hands its element to a Leptos component compiled to WebAssembly,
which uses the same class strings and i18n keys.

| Component | Gate | Result |
| --- | --- | --- |
| Project card details (Projects page) | Playwright capture before and after, over six variants: every status, trimmed outcomes, whitespace milestones, out-of-range progress, non-ASCII names. Golden-markup unit test. The `app` end-to-end suites. | DOM, text and screenshots identical (0 differing pixels). End-to-end: 237 pass and 6 fail; all 6 also fail on the base branch, which has 8 failures. |
| Backlinks and version history (note page) | Playwright capture before and after: three backlinks (long title, long snippet, non-ASCII title, empty snippet) and the URL a click opens; the version history dialog with three versions before and after selecting one, and the previewed body. Golden-markup, click and keyed-update unit tests. | DOM (attributes and class tokens as sets), text, URL, preview and 12 screenshots identical (0 differing pixels). Module 184 KB (72 KB gzipped), up from 145 KB. |
| Brain home session lists | Playwright capture before and after: two busy sessions (two approvals waiting on one, a long non-ASCII title on the other) and three idle sessions (one untitled), then the URL a Resume row opens. Golden-markup, click and keyed-update unit tests for both variants. | DOM (attributes and class tokens as sets), text, URL and 7 screenshots identical (0 differing pixels). Module 211 KB (81 KB gzipped), up from 184 KB. |
| Brain home Projects list | Playwright capture before and after: seven Projects (one paused; progress −3, 7.25, 12.5 and 150; a long and a non-ASCII name; the oldest past the five-row cut), then the URL a row opens. Golden-markup, click and keyed-update unit tests. | DOM (attributes and class tokens as sets), text, URL and 6 screenshots identical (0 differing pixels). Module 225 KB (85 KB gzipped), up from 211 KB. |
| Brain home Today list | Playwright capture before and after: an empty day, then five events and six tasks (empty start, all-day, overdue, completed, tomorrow, unknown Project), the `PUT` a check sends and the URLs rows open. Golden markup taken from the Solid capture; click, toggle and keyed-update unit tests. | DOM, text, request body and URLs identical. Screenshots identical apart from two edge pixels on a check, one colour level apart, which also flicker with Solid's own markup. Module 255 KB (94 KB gzipped), up from 225 KB. |
| Project overview lists | Playwright capture before and after: six groups with dated, undated and badly dated items, unknown Projects, more than five notes and items, long and non-ASCII titles, a filter, then the URL a note opens. Golden markup from the Solid capture; click and keyed-update unit tests. | DOM, text, URL and 33 screenshots identical (0 differing pixels). Module 265 KB (97 KB gzipped), up from 255 KB. |
| Project section index | Playwright capture before and after: the links and their `aria-current` after a click, after scrolling to the end and after Enter on the first link, and the URL each time. Golden markup from the Solid capture; click and `aria-current` unit tests. | DOM byte for byte, states, URLs and screenshots identical. Module 280 KB (101 KB gzipped), up from 265 KB. |
| Vault rows: search results and General pages (Projects page) | Playwright capture before and after of both lists: paused and active projects, progress −3 to 150, pages with a known, unknown or no project, long and non-ASCII titles, and the URL each click opens. Golden-markup and keyed-update unit tests. The `app` end-to-end suites. | DOM (attributes compared as a set), text, screenshots and click targets identical. End-to-end: 237 pass and 6 fail; all 6 also fail on the base branch. |

Timings come from a production `vite build` served by `vite preview` and
driven by headless Chromium on Linux. The two builds ran alternately, 8 rounds
of 7 runs each. Each figure is the median of the 48 warm runs; the first run of
each round is cold and not counted. Startup is the time from navigation start
to the first interactive Projects button. Render is the time from the Projects
click until every card or row is in the page.

| Measure | Solid | With the islands |
| --- | ---: | ---: |
| Startup, 120 projects | 767 ms | 756 ms |
| Startup, 300 pages | 589 ms | 573 ms |
| Render, 120 project cards | 36.7 ms | 45.7 ms |
| Render, 300 General pages | 56.0 ms | 64.1 ms |
| Module size | — | 145 KB (60 KB gzipped) |

Run-to-run spread is wide. Medians for the same Solid build ranged from 37 to
48 ms on the cards and 56 to 72 ms on the rows across sessions, so compare
figures only within a table.

Rendering is slower because Leptos builds each element a call at a time, where
Solid clones a template. One island per list instead of one per row did not
change that by itself. [ADR-017](../adr/ADR-017-leptos-islands.md#consequences)
lists what narrowed the gap and what did not.
