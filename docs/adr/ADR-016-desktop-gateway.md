# ADR-016: Serve migrated routes from a loopback gateway in the desktop host

- Status: accepted
- Date: 2026-12-20
- Extends: [ADR-015](ADR-015-rust-domain-engine.md), phase 2 of the
  [migration roadmap](../records/rust-migration-2026-12-19.md#roadmap)

## Context

ADR-015 moved the planner calendar codec into `tenon-engine`, but the store
around it (file I/O, the lock, the legacy move, moving an undecodable file
aside) stayed in TypeScript. Its objection to an HTTP gateway was that two
writers would share the calendar file and the TypeScript per-directory lock
would not cover the Rust one.

That objection goes away once the whole store is in the engine. The TypeScript
store and a Rust route would then call the same code, and the same OS file lock
would serialize them.

## Decision

- The calendar store moves into the engine (`engine/src/planner/store.rs`):
  - directory resolution, as `FSUtil.resolve` does it
  - location checks (symlink escape, non-directory ancestor)
  - the legacy `.second-brain` move
  - the 16 MiB limit
  - compare-and-swap writes through a temp file, fsync and rename
  - moving an undecodable file aside
  - the set of touched projects

  Writers take an OS file lock in `<temp>/tenon-locks/`, keyed by the hash of
  the calendar's canonical path, so a TypeScript writer and a Rust writer
  exclude each other. The TypeScript `PlannerCalendarStore` keeps its
  interface, calls the engine through the addon, and maps engine error codes
  to its tagged errors.
- The desktop host runs a gateway (`desktop/src-tauri/src/gateway.rs`) on
  `127.0.0.1:0`. The renderer gets its URL from `await-initialization` in
  place of the sidecar's.
  - Remote access, WSL and the host's own clients keep the sidecar URL.
  - If the gateway cannot bind, the host logs it and hands out the sidecar
    URL.
- The gateway serves `GET` and `PUT /second-brain/calendar` itself only on the
  fast path, where it is certain the TypeScript server would answer `200`:
  - the exact desktop Basic credential
  - a loopback `Host`
  - no `Origin`, or one on the server's CORS allowlist
  - `directory` as the only query parameter, or the directory headers, giving
    an absolute path
  - for `PUT`: a JSON body within the server's 32 MiB limit that conforms to
    the request schema, and an engine save that succeeds

  It then answers with the same status, `content-type`,
  `access-control-allow-origin`, `vary` and body as the server.
- Everything else goes to the sidecar unchanged: same `Host`, `Origin`,
  credentials, method and body. That includes:
  - preflights and unauthenticated requests
  - other workspaces
  - schema failures, conflicts, I/O errors and every other route

  The server's own middleware and error responses still decide those. HTTP
  bodies stream in both directions, and WebSocket upgrades are tunnelled byte
  for byte. If the sidecar cannot be reached, the gateway drops the connection
  without a response, so the renderer sees the same network failure as
  before.
- A save still rewrites the Brain project timelines before it answers. Since
  the card scan and the timeline sync moved into the engine
  (`engine/src/planner/timelines.rs`), the gateway runs the sync itself and no
  longer calls the sidecar:
  - The sync takes the calendar's cross-process lock, reads the saved
    calendar and rewrites each touched Project's
    `timeline/calendar.json` whose items changed. The TypeScript save runs
    the same function, so the two processes can't write an older timeline
    over a newer one.
  - It is skipped when no project was touched. Skipped cards and a failed
    sync are logged with the server's messages.
  - The internal `POST /second-brain/calendar/timelines {projectIds?}` route
    stays on the sidecar for older hosts, and now calls the engine too.
- The gateway also serves `GET /second-brain/projects` on the same fast path
  (credential, host, origin and directory checks, no body). It lists the
  Projects with the engine (`engine/src/planner/projects.rs`), cut to the
  server's 1,000, and logs skipped cards with the server's messages. It
  builds a fresh listing for each request instead of keeping a card cache:
  the server forgets a card when it rewrites it, and the gateway can't see
  those writes, so a cache could return a stale card after a same-size
  rewrite in the same millisecond. `POST` (create) and every other Project
  route still go to the sidecar.
- `GET /second-brain/project?id=` is served the same way, with `id` as the
  one extra query parameter (exactly once). The engine
  (`projects::read`) picks the card path as `brain.ts` does (managed card,
  then the legacy folder card, then the legacy file), reads it through the
  location containment with the 1 MiB cap, decodes it and checks that its id
  matches the path. Only a card that passes all of that is answered by the
  gateway; a bad id, a missing or broken card, a mismatched id or any I/O
  error goes to the sidecar, which returns its usual error. 3,745 random
  reads (every layout, a byte order mark, broken YAML, invalid UTF-8, wrong
  ids, symlinks out of the workspace, oversized cards, folders in place of
  cards, odd ids) matched the TypeScript route's result.
- `GET /second-brain/project/cover?id=` and `/icon?id=` follow the same
  rule (`projects::image`): after the card read above, a name that is not
  `cover.` or `icon.` with a known extension answers `{"dataUrl":null}`, a
  missing file or one whose bytes don't match the extension answers `null`
  too (as the server does), and any read error goes to the sidecar. About
  5,800 random reads (each extension, swapped names, wrong signatures,
  missing files, folders and symlinks out of the workspace) matched.
- `GET /second-brain/instructions` (`workspace::read_instructions`, the
  function the server already calls through the addon) answers
  `{"path","content"}` with the resolved directory joined with `AGENTS.md`
  and `content` null when the file is missing. A file outside the workspace,
  one over 256 KiB or an I/O error goes to the sidecar.
- The gateway serves the vault reads (`engine/src/knowledge/vault_read.rs`):
  `GET /second-brain/vault/pages`, `/page`, `/page/history`, `/backlinks`,
  `/timeline`, `/log` and `/conflicts`.
  - Opening a vault can create its folder, and the server first moves a
    workspace's `notes/` into it. Both stay on the server. The gateway asks
    it for `GET /second-brain/vault` with the caller's credential, host and
    origin, and trusts the answer for 10 seconds.
  - It reads only while the folder's `workspace.json` still has that ID and
    no workspace note is waiting to move. Errors, damaged timelines,
    unreadable logs and Projects without a vault folder go to the server.
  - A change to where the vault may live, such as linking a folder that
    contains it, can take up to 10 seconds to affect these reads.
  - Lists and backlinks use the engine's index. The gateway can't see the
    server's writes, so a page modified within 2 seconds of being read is
    read again next time.
  - 33,896 random reads over 10 seeds against the live server, with server
    writes, outside edits, symlinks and invalid UTF-8 between them, matched
    byte for byte.
  - Median times, server against gateway:

    | Read | 150 pages | 1,000 pages |
    | --- | ---: | ---: |
    | One page | 2.5 / 0.6 ms | 2.6 / 0.7 ms |
    | Page list | 2.5 / 1.1 ms | 3.7 / 6.7 ms |
    | Page search | 2.6 / 1.4 ms | 2.7 / 7.2 ms |
    | Backlinks | 2.3 / 1.3 ms | 1.9 / 6.0 ms |
    | Page history | 2.4 / 0.2 ms | 1.8 / 0.2 ms |

    Lists are slower in large vaults because the gateway checks every file
    each time, where the server has a file watcher.
- The gateway saves, removes and moves vault pages and saves Project timelines
  too (`engine/src/knowledge/vault_write.rs`), under the same conditions as the
  vault reads.
  - It forwards a write that the engine rejects, a payload the schema wouldn't
    accept, and a write to a Project without a vault folder, which the server
    creates. Log entries stay on the server, because the machine name in the
    file name comes from its data folder.
  - The engine's per-file lock now also takes an OS lock on one of 256 files in
    `tenon-locks` in the temp folder, so the two processes can't overwrite each
    other's changes. In a test with four processes making 6,000
    compare-and-write increments, all 6,000 survived; without the shared lock
    1,699 did. If the lock file can't be opened, the write continues with the
    in-process lock only.
  - If a move fails after the new page is created, the forwarded retry can
    report that the page exists instead of the file error.
  - 5,939 random writes over 12 seeds, run against twin workspaces, gave the
    same responses and files as the server apart from IDs, times and
    revisions. The gateway served 952 of them; most of the rest were invalid
    on purpose.
  - Saving a page takes 2.0 ms against 5.7 ms (median).
- The gateway serves the Project and instructions writes
  (`engine/src/planner/project_write.rs`): `POST /second-brain/projects`,
  `PATCH /second-brain/project`, `PUT` and `DELETE` of its `cover` and `icon`,
  and `PUT` and `DELETE /second-brain/instructions`.
  - Anything the engine rejects goes to the server, which decides the error.
  - Creating and renaming hold an OS lock per workspace, so two requests can't
    take the same name. The server doesn't take that lock: an agent creating a
    Project at the same moment could still pick the same name.
  - Folder scans, linked folders and workspace Projects stay on the server.
  - 4,800 random writes over 10 seeds on twin workspaces gave the same
    responses and files as the server apart from IDs, times and paths. The
    gateway served 1,360; most of the rest were invalid on purpose. 104,016
    Project and instructions reads between them matched byte for byte.
  - That run also found that the gateway's Project list and single Project
    reads had left out unset fields (`templateId`, `nextMilestone`, `blocker`,
    `location`, `cover`, `icon` and the frames) that the server returns as
    `null`. They now return `null` too.
  - Median times, server against gateway: update 1.7 / 0.6 ms, rename
    2.3 / 1.9 ms, create 2.8 / 1.9 ms, a 500 KB cover 7.0 / 4.2 ms.
- The gateway serves the file tree and editor routes
  (`engine/src/files.rs`): `GET /file`, `GET /file/content` and
  `PUT /file/content`.
  - `engine/src/ignore.rs` follows the `ignore` package's rules, so the tree
    greys out the same entries. It takes patterns made of ASCII without `[` or
    `\`; any other `.gitignore` sends the listing to the server. 2,880,000
    random checks against the package gave no mismatches.
  - A listing also goes to the server when a name isn't ASCII, because the
    order then depends on the system's language, and when the repository isn't
    a plain `.git` folder owned by the user. The gateway doesn't check that
    `git` is installed; without it the server ignores the repository's
    `.gitignore` and the gateway doesn't.
  - Paths outside the folder, also through symlinks, files over 20 MB, unknown
    binary types and every rejected save go to the server.
  - A file that isn't valid UTF-8 is returned as binary, like one with a NUL
    byte. The server used to fail on it, because the decode error escaped.
  - 12,126 random reads and 5,000 saves over 20 seeds matched the server.
    The gateway served 4,330 and 1,426 of them; most of the rest were for
    missing or outside paths, wrong hashes and non-ASCII folders.
  - Median times, server against gateway: list 28 entries 2.1 / 0.4 ms, list
    1,000 entries 9.2 / 6.7 ms, read 5 KB 1.7 / 0.2 ms, read 1 MB of text
    7.7 / 3.6 ms, read a 1 MB image 6.8 / 6.7 ms, save 2.9 / 1.2 ms.
  - File search, text search and reverting changes stay on the server.
- The gateway serves reading a thread: `GET /session/:id`, `/todo`,
  `/message` (with paging) and `/message/:messageID`.
  - `desktop/src-tauri/src/sessions.rs` opens the server's SQLite database
    read-only, so the server stays its only writer. Each request reads in one
    transaction, and sees everything the server committed before it.
  - The host works out the database path from `TENON_DB` and `XDG_DATA_HOME`,
    which it passes to the server. Development builds don't set `TENON_DB`,
    so there every thread request goes to the server.
  - When older messages remain, the server sends rows as stored, and so does
    the gateway. Otherwise the server applies the message schema, whose shapes
    and field order are in `engine/src/sessions.rs`. A schema change in
    `schema/src/v1/session.ts` needs the same change there.
  - Rows that don't fit, unknown threads, threads in a remote workspace or a
    missing folder, and unusual paging values go to the server. Such a thread
    keeps its error response.
  - Opening a thread no longer loads its folder's project services on the
    server; the app's other requests for that folder still do.
  - 16,973 random requests over 12 seeds, with malformed rows, gave the same
    responses; the gateway served 7,137. A title changed on the server was
    read back at once 400 times out of 400, during 5,010 concurrent reads.
  - Median times, server against gateway: thread details 1.1 / 0.2 ms, 20
    messages (193 KB) 3.2 / 1.0 ms, 80 messages (775 KB) 6.9 / 2.8 ms, 200
    messages (1.9 MB) 14.5 / 5.8 ms, a whole 400-message thread 47 / 33 ms.
  - Every change to a thread stays on the server.
- The gateway also serves the thread lists: `GET /api/session` (sidebar and
  home), `GET /experimental/session` (search and archived threads) and
  `GET /session` (one folder).
  - `GET /session` needs the folder's project ID. The gateway asks the server
    for `/project/current` and trusts the answer for 10 seconds, or until any
    change passes through to the server, such as `git init` from the app.
  - `GET /session` sorts by update time only, so threads updated in the same
    millisecond have no fixed order. Such a list goes to the server, as do
    lists with a malformed row and queries by project, workspace or start time.
  - 7,656 random requests over 8 seeds matched the server; the gateway served
    5,029.
  - Median times, server against gateway, with 1,000 threads: the newest 50
    3.0–4.4 / 1.0–1.5 ms, 500 threads 17–21 / 8–10 ms, search 1.9–2.7 /
    1.7–2.3 ms, one folder's newest 100 8–9 / 6–8 ms. Folder lists gain
    little: they carry every thread's stored diffs, 660 KB here.
  - Compiling the engine, JSON and SQLite packages for speed gained about 10%
    for 1.1 MB more binary, so the build still optimises for size.
- The gateway generates the revision, a ULID, itself. It logs the legacy move
  and the move-aside as the server does, with no calendar content.
- The TypeScript route stays for the standalone server, the CLI and remote
  access until phase 4.

## Consequences

- Verified by a differential run against the TypeScript server:
  - 3,700 random requests over three seeds, with two workspaces driven in
    lockstep.
  - Mixed into the stream:
    - bad credentials and foreign origins
    - `workspace` and `auth_token` queries
    - a symlinked directory and header-supplied directories
    - wrong content types and malformed JSON
    - schema failures, stale revisions and corrupt files on disk
    - project-linked items
  - Compared after every request: status, the CORS and auth headers, the
    body, the calendar file, the moved-aside files and the project timeline
    file.
  - Result: no mismatches.
- Measured on this container: release build, `bun` `fetch` client, medians
  over 25–600 requests.

  | Request | TypeScript server | Gateway |
  | --- | ---: | ---: |
  | `GET` calendar, empty | 0.59 ms | 0.14 ms |
  | `GET` calendar, 3 MB | 37.4 ms | 15.7 ms |
  | `PUT` 1 event, no project | 1.42 ms | 0.52 ms |
  | `PUT` 1 event linked to a project | 1.95 ms | 2.19 ms |
  | `PUT` 4 MB | 105.6 ms | 72.0 ms |
  | Any other route (proxied `GET /global/health`) | 0.15 ms | 0.21 ms |

  A project-linked save is about 0.2 ms slower, because the timeline rewrite
  is a second loopback request into TypeScript. That cost goes away when the
  project domain moves to the engine. Every other route pays about 0.06 ms for
  the extra loopback hop.
- Differences that cannot be seen from the renderer:
  - The gateway answers without `Keep-Alive: timeout=5` and does not compress
    (the server doesn't compress these responses either).
  - A fast-path request does not create the server's per-directory instance.
    The renderer always loads other routes for a workspace before its
    calendar, so the instance exists anyway.
- The next domains follow the same pattern:
  1. Move the domain's store into the engine.
  2. Pass the same contract tests against both implementations.
  3. Add its routes to the gateway's fast path, with a differential run
     against the server.
