# Security, memory and speed hardening

Source: the audit of the Electron host, renderer, server, SQLite and native code
(2026-12). Paths are relative to `tenon/packages/`. Line numbers in the audit are
approximate, so locate code by name.

## Ground rules

- Every existing feature keeps working. Where a finding's literal fix would remove
  one, the decision table below wins.
- Re-check each finding in source before changing it. If it is already handled, or
  wrong, record that in the status table with the evidence instead of adding code.
- Behaviour changes get the smallest test that fails without the change. A cache or
  leak fix is tested by its bound (count, bytes, or disposed after idle).
- Windows and macOS are both first-class: use `path.win32`/`path.posix` fixtures.
- Speed and memory figures are claimed only when measured. The audit's estimates are
  estimates.
- Database migrations follow the generator and naming already used in
  `core/src/database/migration`. Shipped migrations are never edited.
- Owning docs and diagrams change with the code (`docs/security/threat-model.md`,
  `docs/architecture/README.md`, `docs/architecture/uml.md`, `docs/diagrams/`).
  Anything left out goes in `docs/deferred-work.md`.

## Decisions

| Topic | Decision |
| --- | --- |
| Untrusted repo permissions | Withhold everything that loosens; a project's `deny` rules may stay, since they only tighten. Agents, modes, `default_agent`, `tools` and `experimental` are withheld and reported in `withheld`, so the existing trust prompt still offers them. The V2 path (`core/src/config.ts`, `GATED`) gets the same policy. Trusted folders are unchanged. |
| Remote Access transport | Plain HTTP on a home LAN is a shipped feature and the phone app cannot pin a self-signed certificate without new native plugins on both platforms (the iOS project has never been compiled). So: keep LAN working, require an explicit acknowledgement for an address that is not a VPN interface, preserve already enabled configs, add body-size caps and a per-address pairing rate limit in the listener. TLS with a pinned fingerprint goes in deferred work. |
| `webfetch` | Block private, loopback, link-local, CGNAT, unique-local, multicast and metadata addresses, IPv4-mapped IPv6 included, on every redirect hop, and connect to the address that was checked (no DNS rebinding gap). Localhost dev servers stay reachable through the in-app browser and shell. If proxies are configured, a request through the proxy must still be refused for literal private hosts. |
| Browser agent consent | Local dev servers stay consent-free (a shipped workflow). Block the sidecar, browser bridge and mail endpoint origins. Agent actions run in an isolated world. |
| CORS | Exact origins only: own renderer, the configured dev origin, explicit `cors` options. Check `dev:web`, e2e and the mobile listener before removing the port wildcard. |
| Local server password | `tenon serve` and dev generate one when unset, print it once to the local terminal, never to log files. Clients in the repo that start it must keep working. |
| Shell environment cache | Persist only an allowlist (PATH and tool discovery). Secrets still reach the process from the live login-shell probe. Delete or rewrite an existing cache file that holds more. |
| Shell commands | Aliases and functions from rc files are a user-visible feature. Prefer the cached environment and a non-login shell only when that keeps PATH and tool versions (nvm, asdf, direnv) right; keep a documented way to get the interactive behaviour. |
| Two-letter thread search | Keep results: titles and unpacked rows stay searched, packed blobs are skipped below three characters. |
| MCP bridge binary | A Rust binary must be built, signed and shipped for each platform. Prefer the harness's native HTTP MCP transport where it advertises support; use the Rust bridge only if packaging can be done and verified here, with the current bridge as fallback. |
| Native changes | Rust that compiles on Linux is tested here. Code behind Windows/macOS `cfg` that cannot be compiled here is marked "not compiled" in the status table; do not replace a working path with uncompiled code. |

## Wave 1: security

- **S1 Untrusted config** `core/src/config/trust.ts`, `core/src/config.ts`,
  `tenon/src/config/config.ts`, `tenon/src/agent/agent.ts`. `GATED_V1` omits
  `permission`, `agent`, `mode`, `default_agent`, `tools`, `experimental`; `loosens()`
  only guards `external_directory` and env reads, so a repo can set `bash: allow`.
  `.tenon/agents/*.md` still loads when untrusted. Confirm case folding of
  `ConfigTrust.covers` on Windows (a test already exists).
- **S2 Remote instructions** `trust.ts`, `tenon/src/session/instruction.ts`. Untrusted
  repos can name URLs that are fetched into the system prompt. Refuse remote URLs when
  untrusted; for all, apply the S7 address guard and a 256 KB cap; check `realpath`
  containment for local relative files.
- **S3 CORS and host guard** `server/src/cors.ts`,
  `tenon/src/server/routes/instance/httpapi/middleware/host-guard.ts`,
  `tenon/src/server/network-guard.ts`. Any localhost port is an allowed origin, a
  missing `Host` passes, and the guard is off for non-loopback binds.
- **S4 Renderer CSP** `desktop/src/main/windows.ts`, `app/vite.js`. No `default-src`,
  `script-src`, `connect-src` or `frame-src` is enforced, and `plugins: true` is set.
  Enforce a strict policy: `script-src 'self'` plus only what WASM and workers need
  (`'wasm-unsafe-eval'`, `worker-src`), no `unsafe-inline` scripts. Move the theme
  preload to a file or a hash. Before removing `plugins`, check the PDF preview. Cover
  remote servers, WSL, dev HMR, remote images, media, widgets and design previews.
- **S5 Shell secrets on disk** `desktop/src/main/shell-env.ts`
  (`tenon-env-cache.json` holds the whole environment).
- **S6 Remote Access** `desktop/src/main/remote-access/listener.ts`, `addresses.ts`;
  see decisions. The server already limits pairing to ten a minute for all phones.
- **S7 SSRF and browser** `core/src/tool/webfetch.ts`, `tenon/src/tool/webfetch.ts`,
  `desktop/src/main/browser.ts`, `browser-policy.ts`. One shared address guard in core.
  `browser_snapshot`, `click` and `type` use `executeJavaScript` in the page's main
  world; use `executeJavaScriptInIsolatedWorld`, as `pickElement` does.
- **S8 Command injection** `core/src/pty.ts`, `core/src/shell.ts`. Escape or reject
  metacharacters for `.cmd`/`.bat`, read `ComSpec` only from `process.env`, and pass
  POSIX commands positionally so `eval` does not expand them twice.
- **S9 CodeMode limits** `codemode/src/stdlib/regexp.ts`,
  `codemode/src/interpreter/runtime.ts`. Host `RegExp` can hang the event loop, and `+`,
  `concat` and `join` skip `assertBuiltStringLength`. Run in a worker with resource
  limits and terminate on timeout if tool calls can cross that boundary cleanly;
  otherwise guard regular expressions in a terminable worker and cap every string and
  array allocation. Redact Windows paths in errors.
- **S10 IPC input** `desktop/src/main/device.ts`, `apps.ts`, `ipc.ts`. Validate device
  ids against connected devices or a strict pattern on every `adb`/`simctl`/`idb` call;
  gate `check-app-exists` and `resolve-app-path` with `isOpenWithApp()`; keep
  `device_install` paths inside the workspace or ask the user.
- **S11 Credentials in transit** `server/src/middleware/authorization.ts`,
  `tenon/src/server/routes/instance/httpapi/middleware/proxy.ts`,
  `core/src/harness/mcp-stdio-bridge.ts`, `core/src/filesystem/search.ts`,
  `core/src/database/database.ts`. Replace `?auth_token=` with the existing short-lived
  ticket pattern for every in-repo user, strip query strings from proxy logs, stop
  passing MCP headers in the child environment, call `resolveContained` in `fffLayer`,
  and give `tenon.db` and credential files a user-only ACL on Windows.

## Wave 2: memory

- **M1** `desktop/src/main/browser.ts`: up to eight hidden `WebContentsView`s live
  forever. Keep at most three; hibernate a hidden view after about three idle minutes and
  restore URL, history and scroll. Never evict one that an agent is using, that plays
  audio, downloads, or holds unsaved form input.
- **M2** `dictation/src/main.rs`, `audio.rs`: unload the model after about ten idle
  minutes when the wake word is off, add an `unload` command, cap the recording buffer.
- **M3** `desktop/src/main/widget.ts`, `svg-render.ts`, `app/src/app.tsx`: destroy the
  hidden widget and SVG windows after 60 seconds hidden, keep position and state, and
  reopen without a blank flash.
- **M4** `tenon/src/project/instance-store.ts`, `tenon/src/agents/routines-scheduler.ts`,
  `core/src/location-services.ts`: idle TTL (about 15 minutes) and an LRU cap for
  instances, never disposing one with a running session, pty, MCP call, event subscriber
  or background job. Read routine schedules without booting an instance until one is due.
  `LocationServiceMap` TTL to about 15 minutes under the same rule.
- **M5** `session-ui/src/pierre/worker.ts`, `components/markdown.worker.ts`,
  `components/markdown-cache.tsx`: lazy pools of one, idle diff workers terminated after
  about two minutes, a byte budget (24 MB, 300 entries) for the markdown cache, an LRU
  cap on `projections`.
- **M6** `core/src/harness/mcp-stdio-bridge.ts`: one Node or Bun process per HTTP MCP
  server; see decisions.
- **M7** `app/src/utils/query-client.ts`, `context/global.tsx`,
  `context/global-sync/child-store.ts`: finite `gcTime` (10 minutes) that still honours
  the durable cache, no permanent pin of every sidebar project, remove the unused
  `QueryClient`, `MAX_DIR_STORES` 10 and `SESSION_CACHE_LIMIT` 15.
- **M8** `core/src/database/database.ts`, `thread-pack-codec.ts`: `cache_size = -16000`,
  `mmap_size = 67108864`, `temp_store = DEFAULT`, sequential level-6 zstd, idle-cleared
  pack cache. Level-19 packs stay readable.
- **M9** `app/src/components/terminal.tsx`, `app/src/context/terminal.tsx`,
  `core/src/pty.ts`, `tenon/src/knowledge/vault.ts`,
  `app/src/pages/session/timeline/message-timeline.tsx`, `core/src/event.ts`: byte cap on
  saved scrollback (2 MB in total, about 5,000 lines), bounded pty buffer that keeps UTF-8
  and cursor semantics, vault index dropped on idle, `timelineCache` LRU of 20. Bound the
  event `PubSub` only with a policy that cannot lose events silently or deadlock
  publishers; if none fits, record why.
- **M10** `core/src/harness/computer-proxy.ts` (drain stderr, clear 120-second timers),
  `native/src/process.rs` (`max_output_bytes`, `timeout_ms`, no leaked threads),
  `tenon/src/mcp/index.ts` (TTL for `pendingOAuthTransports`), and keep
  `context-ring-workshop.html` out of the desktop build.

## Wave 3: server and database speed

- **P1** `core/src/location-services.ts`, `core/src/plugin/models-dev.ts`: split a light
  file/pty/watcher tier from the agent tier so a file request does not boot 37 services;
  share one immutable base catalog with per-location deltas. A location must never have
  two instances of a stateful service (`Pty`, `Watcher`).
- **P2** `core/src/event.ts`, `effect-drizzle-sqlite/src/effect-sqlite/session.ts`,
  `core/src/database/thread-pack-codec.ts`, `sqlite.bun.ts`, `thread-search-index.ts`:
  batch `replayAll` in one transaction (same per-event results, all-or-nothing defined
  and tested), native `.get()`, unpack only rows from packed tables, bind `rowid > ?`.
- **P3** `core/src/thread-search.ts`, `core/src/session/sql.ts`,
  `core/src/event/store.ts`: the two-letter search decision, indexes on
  `part (session_id, time_created, id)` and `session_message_item (type, message_id)`,
  incremental pending byte counts. Check each index with `EXPLAIN QUERY PLAN`.
- **P4** `core/src/filesystem/search.ts`, `watcher.ts`, `native/src/lib.rs`: watcher
  invalidation with a longer TTL (short TTL stays where no watcher runs), async native
  filter from 1,000 items with matching ranking, watcher events batched in 50–100 ms
  windows.
- **P5** `core/src/database/database.ts`,
  `tenon/src/server/routes/instance/httpapi/server.ts`: run `VACUUM` and the FTS backfill
  in the background after the server listens; search must be correct, or say it is still
  indexing, meanwhile. Build routes lazily.
- **P6** `core/src/shell.ts`, `core/src/cross-spawn-spawner.ts`,
  `desktop/src/main/reach.ts`: see decisions for shells; `execFile` for `taskkill`; fewer
  `reg.exe`/`osascript` spawns (cache or back off if native code cannot be compiled here).

## Wave 4: startup and rendering

- **R1** `app/src/app.tsx`: replace `prefetchPages()` with prefetch on hover or focus,
  plus `session` when idle.
- **R2** `desktop/src/renderer/index.tsx`: one initial-state IPC call; skip the health
  loop when the sidecar has just reported ready.
- **R3** `desktop/electron.vite.config.ts`, `desktop/src/main/server-script.ts`, main
  process: lazy-load mail (`imapflow`), calendar, dictation, wake, speech and harness
  sync; split heavy optional server chunks if the sidecar's loading method allows it;
  avoid the double allocation when reading the server script.
- **R4** `session-ui/src/components/markdown.tsx`: one delegated copy handler and tooltip
  in place of a Solid root per code block, with the same look, label and keyboard use.
- **R5** `tenon/src/server/routes/instance/httpapi/handlers/event.ts`: memoise the V1 SSE
  payload like V2 does.
- **R6** `app/src/context/server-session.ts`, `context/global-sync/event-reducer.ts`:
  stop storing each message twice and normalising again on page updates; write each part
  delta once.
- **R7** `desktop/src/main/harness-sync/service.ts`: no five-second disk poll when no
  sync file is set.
- **R8** `dictation/src/audio.rs`: spectrum work outside the audio mutex, with
  precomputed tables.

## Checks

Each wave: typecheck, lint, `format:check`, and the tests of the touched packages. At
the end: `bun run check`, `bun run test:engine`, `bun run test:routes`, `cargo test` in
the Rust crates that build here, and a launch of the built app where possible.
Failures are compared with the untouched baseline.

## Status

One row per ID, filled in as work lands: `done`, `partly`, `already handled`, or
`not done`, with evidence or the reason.

| ID | Status | Evidence and notes |
| --- | --- | --- |
| S1 | done | V1 and V2 keep only deny rules from an untrusted folder. The case-folding check in `ConfigTrust.covers` was already there. |
| S2 | done | `core/net` address guard and `PublicWeb` client; `webfetch` and remote instructions use it; 256 KB instruction cap. |
| S3 | done | Exact origins, Host required, `tenon serve` generates a password on loopback. WSL runs the upstream server and is unaffected. |
| S4 | done | Strict CSP and `tenon-preview:` frames; exercised in the built app under xvfb (workers, WASM, audio worklet, PDF viewer, preview script). The later e2e run found design previews broken by it (frames cloned from a template); fixed, `app/src/utils/preview-frame.test.ts`. |
| S5 | done | Only allow-listed variables are cached; startup waits for the live probe when the shell exports others. |
| S6 | done | Acknowledgement for non-VPN addresses, body caps, per-address pairing limit. TLS with pinning is in deferred work. |
| S7 | done | `webfetch` through the guard; agent page actions in an isolated world; bridge and mail origins blocked. |
| S8 | done | `call` with the host `ComSpec`, unsafe batch arguments refused, commands passed positionally. Windows path not run on Windows. |
| S9 | done | One-second `node:vm` timeout on regular expressions (no worker thread needed), size caps, Windows path redaction. |
| S10 | done | Device ID pattern, gated app lookups, confirmation for installs outside the project. |
| S11 | done | API query credentials removed, proxy logs stripped, indexed search contained, Windows ACLs (not run on Windows). MCP headers no longer reach the bridge's environment: a loopback relay in the server adds them (`core/src/harness/mcp-relay.ts`, `core/test/harness-acp-mcp-bridge.test.ts`). |
| M1 | done | Idle hidden browser views hibernate and restore their history; views in use (agent, downloads, unsaved input, audio) are kept. |
| M2 | done | Idle dictation model unloads after ten minutes; recording is capped. Windows and macOS code not compiled. |
| M3 | done | Hidden widget and SVG render windows are destroyed after a minute. |
| M4 | done | Idle instances (15 minutes or beyond eight) and locations (15 minutes) are dropped unless held; routines are read without booting an instance. |
| M5 | done | One diff worker per style, stopped when idle with no mounted diff; 24 MB / 300 entry markdown cache; 200 projections. |
| M6 | already handled | `core/src/harness/acp.ts` already uses native HTTP MCP when the agent advertises it. The bridge stays as the fallback: a Rust bridge needs Windows and macOS packaging that can't be verified here. |
| M7 | done | Ten-minute `gcTime` (persisted roots and Home events kept), no store or pin per listed project, 10 directory stores, 15 session caches. |
| M8 | done | 16 MB cache, 64 MB mmap, default temp store, sequential level 6 packs, idle pack cache. A 2.1 MB sample packed in 13 ms instead of 72 ms and is 7% larger. |
| M9 | done | Scrollback caps and idle vault index release. The core terminal buffer (2 MB) and timeline cache (16 entries) were already bounded. The event PubSubs need no bound: event streams already use bounded queues that end with an error on overflow, `events.all()` has no production subscriber, and the three `events.subscribe` callers listen for rare signals. |
| M10 | done | Driver stderr drained and timers cleared, native runner limits (cargo tests; the addon was not exercised from Node), OAuth transport expiry. `context-ring-workshop.html` is not in the repository. |
| P1 | done | Shared models.dev base catalog with per-location copy on write; `files` and `full` location tiers. `core/test/catalog-shared.test.ts`, `location-idle.test.ts`. First file request in an empty directory: median 24.7 ms before, 4.8 ms after; the full tier is unchanged. The tier split made a latent race more frequent (`PluginV2.wait` returned before the batched boot state could be read, so agents sometimes lacked reference directories); fixed, `core/test/plugin.test.ts`. |
| P2 | done | `replayAll` is one transaction, all or nothing (`core/test/event.test.ts`): 2,000 events 231 ms before, 137 ms after. Row expansion only for packed tables; search backfill cursor bound. `get()` steps one row (`core/test/sqlite-node.test.ts`); in Bun, used by tests and the CLI, only for raw queries, because its driver has no single-row array read. |
| P3 | done | Two indexes checked with `EXPLAIN QUERY PLAN` (migration `20261229021625`); two-letter queries no longer unpack; archive sweep measures only changed threads. |
| P4 | done | Watcher invalidation, 75 ms event batching, async native filter from 20,000 entries instead of 50,000. There the JavaScript filter blocks for 12 ms and the native one for 2 ms; at 1,000 (the audit's figure) both are under 1 ms. Over nine queries on 20,000 paths the native list kept 8 to 10 of the JavaScript top ten. |
| P5 | done | Index rebuild and reclaiming start 2 s after a listening server opens the database and run in small steps. Rebuilding 20,000 messages: longest pause 2,295 ms before, 39 ms after; total 2.3 s before, 4.7 s after. An older database still runs one full `VACUUM` to convert. `core/test/thread-search-index.test.ts`, `database-reclaim.test.ts`. Routes were not made lazier: building them costs 0.4 ms. |
| P6 | done | `taskkill` without `cmd`, presence probes shared for 2 s. The audit's shell finding does not apply: only a command the user types with `!` starts a login shell with the rc file, where aliases are expected; the agents' shell tools never did. Windows and macOS branches are type checked, not run. |
| R1 | done | Pages load on rail hover or focus; the thread page and file viewer when idle (`app/src/pages/page-loaders.ts`). |
| R2 | done | `get-initial-state` replaces the window id, default server and language calls; the first health loop is skipped for a sidecar that just reported ready. |
| R3 | done | The server script's buffer is released before compiling. The mail library was already loaded on demand, and the other desktop services are small (the whole main chunk is 263 KB). The server stays one script: with its saved code it loads in about 280 ms, and provider libraries inside it already run on first use, so splitting it would need a custom module linker for a few MB. |
| R4 | done | One cloned button, one delegated copy handler and one tooltip per page (`session-ui/src/components/markdown-copy.ts`, `app/src/utils/markdown-copy.test.ts`). |
| R5 | done | Each instance event is serialized once (`tenon/test/server/event-serialization.test.ts`). |
| R6 | done | A freshly fetched page is normalised once. Directory stores already ignore message events. Streamed text is written once, to its part. `message` and `session_message` both stay: the second shape adds about 1 MB to a 4.4 MB thread, and a delta costs 0.09 ms at 10 turns and 0.14 ms at 300. |
| R7 | done | No poll without a sync file, unless following the standalone app (`harness-sync/service.test.ts`). |
| R8 | done | Spectrum measured outside the lock with precomputed tables: 243 µs before, 194 µs after. |

Fixed along the way: thread sync subscribed to idle events without waiting, so a
thread that went idle right after startup could be missed. Its test failed in 14
of 36 loaded runs on the original code and in none of 60 after the fix.

## Follow-up

Found by profiling the built app after the audit:

- The model catalog was kept in full twice, before and after its refresh. Two
  versions took 50 MB and now take 11 MB (`core/test/catalog-shared.test.ts`).
  Preparing it adds about 95 ms of server work at startup.
- The project selector asked for an animation frame 120 times a second for as
  long as the app was open. It now does so only while its menu is opening.
- Whole app on a fresh profile under Linux (xvfb), two runs each, after 30 s
  idle: 555 and 532 MB before the audit, 539 and 522 MB after it, 496 and 516 MB
  after this follow-up. The server process went from 167 and 159 MB to 150 and
  148 MB, then to 125 and 128 MB.
- Checked and left alone: a 300-turn thread opens in under 0.2 s, switching
  threads eight times does not grow the renderer heap, startup sends each request
  once per scope, and an idle app starts no processes.

### Page switches and memory, second pass

Measured in the built app under Linux (xvfb):

| | Before | After |
| --- | --- | --- |
| First visit to Home | page blanked for about 220 ms | never blanks |
| Weekly review, return visit with 400 ms request delay | 427 ms | 28 ms |
| First thread after launch, raw Markdown on screen | about 380 ms | none |
| Later threads, raw Markdown on screen | about 50 ms | none |
| Message box when switching threads | faded in again | stays |
| Server process, first 20 s | 206 to 217 MB | 138 to 170 MB |
| Server process after 200 large reads | 252 to 380 MB | 154 to 162 MB |
| 20 messages, median | 5.5 ms | 6.8 ms |

The formatter was prepared with untrimmed text while the timeline drew trimmed
text, so a message ending in a blank line was always formatted twice.

### New threads, harnesses and models

Same setup, with a stand-in harness list (800 ms per check, one harness whose
models arrive 2.5 seconds after it is picked):

| | Before | After |
| --- | --- | --- |
| Sidebar row of a thread just started | not marked as open until clicked | marked in the same frame the thread opens |
| Model row while models load | showed the harness name | "Loading models…" |
| Late models appear after picking the harness | 4.1 s | 3.2 to 3.4 s |
| The app stops asking for models | 30 s, before the 45 s discovery limit | 45 s |

Already smooth, left unchanged: opening a new thread, sending the first message,
opening the picker and the model dialog, and switching harness inside a thread.

Not verified: Windows, macOS, Android and iOS builds.
