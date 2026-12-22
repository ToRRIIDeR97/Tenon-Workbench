# ADR-015: Move server domain logic into a Rust engine crate before the HTTP layer

- Status: accepted; the calendar store and route later moved too, see
  [ADR-016](ADR-016-desktop-gateway.md)
- Date: 2026-12-20
- Extends: [ADR-014](ADR-014-rust-desktop-host.md), phase 2 of the
  [migration roadmap](../records/rust-migration-2026-12-19.md#roadmap)

## Context

Phase 2 moves the Tenon server into Rust one domain at a time. The first plan
was a Rust HTTP gateway in the desktop host. It would serve migrated routes
itself and proxy the rest to the `tenon-server` sidecar.

The Second Brain domains don't split cleanly at the HTTP boundary:

- Agent tools (`src/agents/app-tools.ts`), knowledge search and Google sync call
  the same domain modules as the HTTP handlers, and they write the same files.
- Saving the calendar also rewrites the Brain project timelines.

A gateway would leave two implementations writing the same files until every
caller had moved. The TypeScript per-directory lock would not cover the Rust
writer.

## Decision

- Domain logic moves first, into `tenon/packages/engine` (crate
  `tenon-engine`). It is plain Rust that depends only on small
  libraries (`serde`, `serde_json`, `sha2`, `memchr`, `regex`,
  `unicode-normalization`), with no Node, Tauri or async runtime.
- The server reaches the engine through the existing N-API addon
  (`tenon/packages/native`, `tenon_native.node`). TypeScript keeps the Effect
  services, file I/O, locks and HTTP handlers for now, and calls the engine for
  the domain rules. There is one implementation, so internal callers and HTTP
  handlers behave the same.
- Records cross the boundary as JSON text. The engine parses straight into
  typed records and writes its output directly, without building a generic JSON
  tree. Text functions take and return JavaScript strings as UTF-16 code units,
  so indices, lone surrogates and lengths match JavaScript exactly.
- The engine part of the addon is required. `Native.engine()` throws
  `EngineUnavailableError` when the addon is missing or out of date. The
  calendar store treats that as a defect, so it never moves a calendar aside
  because of a missing addon.
- Gate for each domain:
  - The existing tests in `packages/tenon/test` pass against both the
    TypeScript and the Rust implementation.
  - A differential run (random documents and inputs, compared output for
    output) shows no mismatches.

  The TypeScript implementation is deleted only after both pass.
- The HTTP routes move to Rust after their domains are in the engine. The host
  can then link `tenon-engine` directly, and no JSON crosses a JavaScript
  boundary. Phase 4 removes Bun once nothing calls into TypeScript.

## Consequences

- `bun run build:native` must have run before the server tests:
  - `test:second-brain` and `test:engine` run it themselves.
  - `bun run dev` builds it in `predev`.
  - `bundle.ts` builds it before packaging.
  - Debug desktop builds point `TENON_NATIVE_ADDON` at the repository copy.

  Rust is now required to run the server tests, not only to build the desktop
  app.
- The planner calendar codec has moved: decode, encode, validation and the
  real-date check. On the same data it produces byte-identical files and
  identical error reasons. Measured with `bun`, median times on this container:

  | Items (events + tasks) | File | Encode TS | Encode Rust | Decode TS | Decode Rust |
  | ---: | ---: | ---: | ---: | ---: | ---: |
  | 200 | 79 KiB | 0.25 ms | 0.45 ms | 0.38–0.61 ms | 0.31–0.50 ms |
  | 2,000 | 791 KiB | 2.4–2.7 ms | 5.4–5.7 ms | 3.3–4.7 ms | 3.2–3.4 ms |
  | 10,000 (limit) | 3.9 MiB | 10.7–12.0 ms | 31–39 ms | 17–19 ms | 16–19 ms |

  Decoding is as fast as JavaScriptCore or slightly faster. Encoding is about
  2–3× slower, because the inputs are serialized to JSON, passed to Rust, and
  the result is parsed again. That cost goes away when the route itself moves
  to Rust. At realistic sizes the difference is under 3 ms per save.
- Known behaviour differences, all on input the app never writes:
  - Task timestamps: JavaScriptCore's `Date.parse` accepts almost any text with
    a number in it, such as `hello 2024`. The engine accepts ISO 8601 and RFC
    3339 forms, RFC 2822, `Date.prototype.toString` output, `Mon D YYYY`, and
    `M/D/YYYY` or `YYYY/M/D` dates. Anything else is rejected with
    `invalid_task_timestamp`.
  - Lone UTF-16 surrogates in a stored string make the file `invalid_json`.
    JavaScript reads them. As with any undecodable calendar, the next save
    moves the file aside as `calendar-v1.json.corrupt-<time>`.
  - A number outside the `f64` range, such as `1e400`, makes the file
    `invalid_json`. JavaScript reads it as `Infinity`.
- Wiki links have moved (`engine/src/knowledge/wiki_links.rs`): finding
  `[[links]]` outside code spans and fences, link keys, page keys, the rewrite
  after a page move, the backlink index entries and search snippets.
  `tenon/src/knowledge/wiki-links.ts` keeps its exports and calls the engine.
  There are no behaviour differences. The scanner follows the old regular
  expression's leftmost-first alternation and backtracking, and lower-casing
  follows JavaScript, including the final sigma. A differential run of 88,000
  random bodies (code fences, backtick runs, escapes, pipes, anchors, every
  JavaScript whitespace character, lone surrogates, emoji) compared all eight
  functions and found no mismatches. The index build makes one call per page,
  which returns each page's unique keys and snippets. Medians on a 5,000-page
  vault (20.9 MB, 116,000 links) with `bun`, both versions alternating in one
  process:

  | Operation | TypeScript | Rust |
  | --- | ---: | ---: |
  | Backlink index build | 229–248 ms | 198–217 ms |
  | Rewrite links after a rename, every page | 92–118 ms | 64–78 ms |
  | Find a link to a page, every page | 87–98 ms | 65–66 ms |
  | 5,000 search snippets | 4.5–6.0 ms | 5.5–6.3 ms |

  The engine alone builds the index in about 126 ms; the rest is copying each
  page body in and creating the result strings. A snippet call costs about
  0.5 µs of boundary overhead, so it passes only the snippet window. Those
  costs went away when the vault index moved to Rust (below).
- Front matter has moved (`engine/src/frontmatter.rs` and
  `engine/src/yaml/`): the gray-matter 4.0.3 parse and stringify paths, a hand
  port of the js-yaml 3.15.2 `safeLoad` loader and `safeDump` dumper with
  their default safe schema, and a `JSON.parse` port for `---json` blocks. It
  adds no dependency, and `gray-matter` (with js-yaml 3) is gone from `core`
  and `tenon`. The 64 KiB and
  25-alias guards and the `---js` refusal run in the engine.
  `Frontmatter.parse` in `core/src/frontmatter.ts` keeps its signature, calls
  `frontmatterParse` and rebuilds the result. The engine returns the data as a
  JSON graph so that shared and cyclic anchors, `Date`s, `Buffer`s, `NaN`,
  `-0` and `undefined` come back as js-yaml built them. It returns the body as
  an offset into the source.

  Errors read the same: a `YAMLException` with js-yaml's message, line,
  column and source snippet; gray-matter's `Error` for an unknown engine; the
  runtime's own `SyntaxError` for bad `---json` (the wrapper re-runs
  `JSON.parse` on the block the engine points at). A differential run of
  360,000 random documents compared data, body and the error's class, name and
  message. The runs covered 12 seeds in three time zones (UTC,
  America/New_York and Asia/Kolkata), and found no mismatches. The documents
  included anchors and merges, every tag and implicit type, `!!binary`,
  `!!omap`, `!!pairs` and `!!set`, complex and date keys, directives, tabs,
  bare carriage returns, byte order marks and lone surrogates. One known
  difference remains. gray-matter looks engines up on a plain object, so
  `---toString`, `---valueOf` and the other `Object.prototype` names run that
  method as a parser and return nonsense such as the string
  `"[object Object]"`. The engine reports them as unregistered engines.
  `---__proto__` throws the same `TypeError` as before.

  `Frontmatter.stringify` keeps its signature. It encodes a shallow copy of
  the data as the same kind of JSON graph (with object identity, so shared
  and cyclic values keep their `&ref_N` and `*ref_N` numbering) and calls
  `frontmatterStringify`. The engine returns only the `---` block, and the
  wrapper appends the body with a trailing newline, as gray-matter does, so
  the body never crosses the boundary. The output is byte-identical: scalar
  styles (plain, quoted, literal and folded with js-yaml's 80-column folding,
  double-quoted escapes), the quoted YAML 1.1 booleans, `.nan`, `.inf` and
  `-0.0`, ISO dates, `!!binary` for `Buffer`s and js-yaml's quirks for boxed
  `Boolean`, `Number` and `String` values. Values js-yaml can't dump throw the
  same `YAMLException`, and an invalid `Date` throws the runtime's own
  `RangeError`. A differential run of 100,000 random data objects (15 seeds,
  UTC and America/Los_Angeles) compared the output and the error's class and
  message, and found no mismatches. Dumping is bounded like parsing, but at
  10,100 levels: js-yaml's own stack ran out between about 9,100 and 10,000
  levels, so anything it could write the engine writes too.

  Nesting is bounded so a hostile note can't crash the server. js-yaml ran
  out of JavaScript stack and threw `RangeError: Maximum call stack size
  exceeded.` somewhere between 5,000 and 8,180 levels, depending on the
  construct. The engine throws the same error past 8,000 levels. A block with
  at most 512 nesting indicators (`-`, `:`, `?`, `[`, `{`) is parsed on the
  calling thread. Anything else is parsed on a scoped thread with a 64 MiB
  stack, so neither depth overflows the caller's stack. `---json` has no
  depth limit, as with `JSON.parse`.

  Medians of 7 runs with `bun`, both versions in one process:

  | Operation | TypeScript | Rust |
  | --- | ---: | ---: |
  | Parse 10,000 vault pages (9 fields, 2 KB body) | 128–142 ms | 92–113 ms |
  | Parse 2,000 Project cards (40 links) | 176–190 ms | 130–148 ms |
  | Stringify 20,000 vault pages (7 fields, 1 KB body) | 236–285 ms | 200–222 ms |
  | Stringify 20,000 Project cards (6 fields, checklist) | 170–236 ms | 168–200 ms |
- The vault index has moved (`engine/src/knowledge/vault_index.rs`, exposed
  as the `VaultIndex` class in `native/src/vault.rs`). The engine walks the
  vault the way the old `**/*.md` glob did (no dot folders, no symlink or
  junction traversal, case-insensitive on macOS and Windows), applies the page
  path, log folder and conflict-copy filters, checks each page's `realpath`
  stays inside the vault, keeps the stat cache (JavaScript milliseconds and
  size), reads changed pages (lossy UTF-8, 5 MiB cap), parses their front
  matter, finds their wiki links and answers listing, search and backlinks.
  A refresh runs on a libuv worker thread and returns only the pages that
  changed. `tenon/src/knowledge/vault.ts` kept what depended on JavaScript
  semantics: `Date.parse`, the NFC Project folder mapping and the
  `localeCompare` order, which it handed back to the index after each change.
  The page description and the order have since moved too (see the vault
  pages and collation entries below).
  Unreadable pages are skipped and logged with the same error tags.
  Search lower-cases as JavaScript does and scans UTF-8 bodies with a
  word-at-a-time search. A differential run over 40 seeds of random vaults,
  with edits between rounds, compared every listing, search and backlink
  answer and found no mismatches. One known difference remains. Two paths
  that `localeCompare` treats as equal, such as an NFC and an NFD spelling of
  the same name, used to come out in the order the glob read the folder; they
  now come out in code-unit order, so the order is stable. Times on a
  2,000-page vault through the HTTP API, both versions in turn in one session:

  | Operation | TypeScript | Rust |
  | --- | ---: | ---: |
  | First listing (cold index) | 263–311 ms | 137–189 ms |
  | Listing after one page changed | 125–162 ms | 33–57 ms |
  | Listing, warm | 6–25 ms | 7–16 ms |
  | 40 searches | 78–166 ms | 85–182 ms |
  | 20 backlink lookups | 36–77 ms | 50–90 ms |

  Every request still checks the vault for changes (a walk and a `stat` per
  page, about 12 ms of the engine's time on 2,000 pages), and that check
  dominates the warm requests in both versions. The query itself is faster in
  the engine: one search over 2,000 pages takes 0.66–0.74 ms against
  0.79–0.92 ms in TypeScript; a cold refresh takes 83–93 ms of engine time.
- The vault's page, history, timeline and log files are read and written in
  the engine (`engine/src/knowledge/vault_files.rs`, the `vaultFile*`
  functions in `native/src/vault.rs`). Each call takes the vault directory
  and a relative path and applies the old containment rule: the nearest
  existing entry (found with `lstat`, so a dangling link counts) must resolve
  with `realpath` inside the vault. Reads keep the `stat`, file-type and
  5 MiB checks. Writes reuse the calendar store's primitives (staged temp
  file with `fsync`, hard-link create without replace, rename with retries,
  mode kept) and are serialised per file inside the engine, which replaces
  `FileMutation`'s per-file lock for these files. `vault.ts` keeps the rules
  and passes bytes: page paths and properties, front matter, revisions,
  timeline validation and log parsing. The calls run on libuv worker threads;
  I/O errors come back as the same `PlatformError` reasons. The writability
  check before a replace now opens the file for writing instead of reading its
  mode bits, as `fs.access` did, so a read-only file is writable for a
  privileged user here too; the calendar store shares the change. A
  differential run of 54,000 random operations over 60 seeds compared every
  result and the whole vault tree after each one against the TypeScript store
  and found no mismatches. Times on a 500-page vault, both versions in turn in
  one process (3 rounds):

  | Operation | TypeScript | Rust |
  | --- | ---: | ---: |
  | 200 page creates | 252–480 ms | 154–203 ms |
  | 200 page updates, each keeping a history version | 557–754 ms | 249–299 ms |
  | 200 page reads | 140–148 ms | 101–122 ms |
  | 100 timeline writes | 153–192 ms | 83–108 ms |
  | 200 log appends | 138–155 ms | 88–109 ms |
  | Move a page linked from 500 pages | 616–718 ms | 234–266 ms |
- Project card listing has moved (`engine/src/planner/cards.rs`, the
  `ProjectCards` class). The engine finds `project.md` and `project_*.md`
  cards in the managed `.tenon/projects` and legacy `projects` layouts the
  way the old glob did (symlinked folders are entered, directories skipped,
  dangling links listed and then reported missing), resolves each path with
  the calendar store's port of `LocationMutation.resolve`, keeps the stat
  cache, enforces the 1 MiB cap and parses the front matter. `brain.ts`
  revives the data, decodes and validates the card with the same schema and
  orders the list, and logs skipped cards with the same error tags. A
  differential run of 4,800 listings over 40 seeds of random card trees
  found no mismatches. Times for 300 cards, both versions in turn in one
  process (5 rounds):

  | Operation | TypeScript | Rust |
  | --- | ---: | ---: |
  | First listing | 38–107 ms | 10–17 ms |
  | 10 listings, cached | 188–259 ms | 32–49 ms |
- Card files have moved to the engine's location file functions
  (`locationFile*` in `native/src/vault.rs`): single card reads, card creates
  and compare-and-swap updates, cover and icon files, `notes/.gitkeep` and
  the derived `timeline/calendar.json`. Paths go through the port of
  `LocationMutation.resolve`, so the same `PathError` reasons and
  `PlatformError` reasons come back. `AGENTS.md` and the workspace manifest
  stay on `FileMutation` because agent tools write them too, and two writers
  must share one lock. The vault's `project.json` and `workspace.json` scans
  and the conflict-copy listing are in the engine as well. Differential runs
  (12,000 card operations over 25 seeds; 30 seeds of the vault store run)
  found no mismatches. Times for 60 cards, both versions in turn:

  | Operation | TypeScript | Rust |
  | --- | ---: | ---: |
  | 60 card creates | 272–328 ms | 177–214 ms |
  | 60 card updates | 121–140 ms | 70–105 ms |
  | 60 card reads | 42–51 ms | 29–40 ms |
- `FileMutation` (`core/src/file-mutation.ts`) now calls the engine
  (`fileMutation*` in `native/src/vault.rs`, `engine/src/knowledge/vault_files.rs`).
  Agent tools (`write`, `edit`, `apply_patch`), the file HTTP handler,
  `AGENTS.md` and the workspace manifest therefore share the vault's
  per-file lock in Rust. The service keeps its interface, its
  `StaleContentError` and `TargetExistsError` and its results. The callers
  still resolve targets with `LocationMutation` and pass the canonical path.
  The engine's `remove` now reports a folder or a path under a file as
  `Unknown`, as Node's `fs.rm` does, on every platform. The tests that
  injected faults into `FSUtil` calls are gone; the concurrency tests now
  run real concurrent writes. A differential run of 18,000 random creates,
  writes, BOM-preserving writes, compare-and-swap writes and removals over
  300 seeds (folders, paths under a file, symlinks, a dangling link, a
  read-only file, missing parents) found no mismatches. Times for 200 files
  of 5 KB, both versions in turn (3 rounds):

  | Operation | TypeScript | Rust |
  | --- | ---: | ---: |
  | 200 creates | 117–213 ms | 59–64 ms |
  | 200 writes | 134–215 ms | 77–99 ms |
  | 200 BOM-preserving writes | 148–212 ms | 68–90 ms |
  | 200 compare-and-swap writes | 152–172 ms | 79–107 ms |
  | 200 removes | 32–40 ms | 24–25 ms |
- Project timelines and logs in the vault have moved
  (`engine/src/knowledge/vault_project.rs`, `vaultTimeline*` and `vaultLog*`).
  The engine decodes `timeline.json` as the schema did. A damaged file still
  reads as empty and is moved aside on the next write. The engine also
  validates and cleans written items, writes the file byte for byte as
  `JSON.stringify(…, null, 2)` did, and hashes it with SHA-256 for the
  revision (the `sha2` crate, the engine's first dependency beyond serde).
  It lists and parses the log files as the old regular expression did, and
  removes a log entry under the per-file lock that appends use. `vault.ts`
  still finds the Project folder and sorts log entries, because the order
  uses `localeCompare`. Lone surrogates in a timeline make it damaged, as in
  the calendar. A differential run of 16,000 random timeline reads and
  writes, log reads, appends and removals over 400 seeds found no
  mismatches. The timeline file was valid, damaged, a folder, non-UTF-8 or
  had duplicate keys. The log files had CRLF, a stray carriage return,
  U+2028, a byte order mark, upper-case `.MD` names, symlinks, folders and an
  oversized file. Times through the server, both versions in turn
  (3 rounds):

  | Operation | TypeScript | Rust |
  | --- | ---: | ---: |
  | 200 timeline writes, 50 items | 175–300 ms | 223–246 ms |
  | 200 timeline reads | 52–75 ms | 62–77 ms |
  | 100 log reads, 900 lines | 79–109 ms | 120–128 ms |
  | 100 log appends and removals | 53–96 ms | 44–59 ms |

  Log reads are slower through the server: the parsed lines cross to
  JavaScript as JSON to be sorted. They get faster once the host serves the
  route itself.
- Vault pages have moved (`engine/src/knowledge/vault_pages.rs`,
  `vaultPage*` and `vaultFolderPages`). The engine decodes a page from the
  front matter graph: title, id, properties and `updated_at`, with the same
  defaults, the same 200-character title cut and the same `page_` id taken
  from the path's SHA-256. It encodes a page as the old object spread and
  `Object.assign` did: integer keys first, then `id`, `title`, the other
  keys and `updated_at`, with a root `__proto__` key dropped and the byte
  order mark kept. It also validates new properties, works out new page
  paths (NFC names, the Project folder), keeps and prunes history versions,
  and moves pages with their history and the link rewrite in other pages.
  `vault.ts` still checks the page path, finds or creates the Project folder
  before the call, makes the ULID for a new page and logs the warnings the
  engine returns with the old messages and error tags. The engine adds the
  `unicode-normalization` crate for NFC. With the user's agreement, a few
  results differ on unusual input:
  - A front matter key that YAML reads as a date (`2026-01-01: x`) is now
    named by its ISO time (`2026-01-01T00:00:00.000Z`), not by the
    JavaScript `Date` text (`Thu Jan 01 2026 00:00:00 GMT+0000 (…)`).
  - `updated_at` is accepted as a date by the calendar's date rules, and a
    time without an offset counts as UTC when it names a history version;
    `Date.parse` accepted more forms and used local time.
  - Front matter whose aliases form a cycle is now `invalid_page`. Before, the
    page read but the response could not be written as JSON.
  - A history version whose front matter is broken now gives `invalid_page`;
    it used to crash the request.
  - Moving a page to a Project creates the Project folder before the page's
    revision and title are checked.
- The vault index describes pages and keeps its own order, and the log and
  backlinks are sorted in the engine, so `localeCompare` is gone from the
  vault (`engine/src/collate.rs`). The engine's collation follows the root
  collation that `localeCompare` uses: control and format characters are
  ignored; whitespace, punctuation and symbols in ICU's order, currency,
  digits and letters come in that order; letters compare by base letter
  first (with the compatibility decomposition, and æ, œ, ß, ø, đ, ł, ħ and ŧ
  expanded as ICU does, katakana with hiragana), then accents in ICU's order,
  then lower case before upper case. On 199,300 random pairs of titles and
  paths (ASCII, Latin accents, Greek, Cyrillic, CJK, kana, Hangul, emoji and
  symbols) it agreed with `localeCompare` every time; on all 27,075 pairs of
  single characters from that set plus suffixes it disagreed twice, on the
  tie between a superscript and a circled digit. ASCII text is compared
  without allocating. The index computes each page's keys once when the page
  is read. A page whose properties hold an invalid date or an alias cycle is
  now skipped with a warning, where it used to break the whole index build or
  the listing response. A differential run of 24,000 random operations over
  800 seeds, now including 2,600 listings (with Project and search filters),
  1,500 searches, 1,400 log reads with clashing times and machine names that
  differ only in case, and backlinks, found no mismatches against the
  TypeScript index, counting pages written in the same millisecond as
  unordered. Times on a 2,000-page vault, both versions in turn (3 rounds):

  | Operation | TypeScript | Rust |
  | --- | ---: | ---: |
  | First listing | 95–107 ms | 85–110 ms |
  | 50 listings (Project or search filter) | 8–29 ms | 11–19 ms |
  | 20 edits, each followed by a listing | 456–513 ms | 414–516 ms |
  | 50 backlink queries | 11–40 ms | 11–22 ms |
  | 100 log reads, 900 lines | 143–162 ms | 141–179 ms |

  A differential run of 24,000 random reads, writes, creates, removals,
  moves, history and version reads, backlinks and folder listings over 800
  seeds found no other mismatches in results, warnings or the files left on
  disk. Times on a 300-page vault (pages of about 2 KB with 30 links), both
  versions in turn (3 rounds):

  | Operation | TypeScript | Rust |
  | --- | ---: | ---: |
  | 200 page reads | 59–136 ms | 41–62 ms |
  | 200 page writes with history | 350–432 ms | 261–355 ms |
  | 100 page creates | 82–96 ms | 62–84 ms |
  | 100 history listings | 11–13 ms | 10–12 ms |
  | 50 folder listings, 100 pages | 247–319 ms | 162–176 ms |
  | 10 renames with link rewrites | 599–674 ms | 395–434 ms |
- The Project card rules are in the engine (`engine/src/planner/card.rs`):
  decoding a card (version 1 fields, the legacy folder, the outcome taken from
  the body's first paragraph, image names and frames, dates), validation with
  the same reasons, and encoding the card over its previous front matter
  (unknown keys kept, the version 1 keys dropped, integer keys first,
  `__proto__` left out) with the body appended unparsed. The `ProjectCards`
  scan returns each card's decoded info, so listing parses nothing in
  TypeScript. `brain.ts` builds the new info and calls `projectCardEncode`,
  which validates before the duplicate-name check as before. The list order
  uses the engine's collation: `collateKeys` returns byte-comparable sort keys
  for the updated time and the name once per card, in place of
  `localeCompare`. Calling `BrainProject.decode` directly on a broken or
  `---js` block now throws `InvalidError("invalid_card")` instead of the YAML
  or front matter error; every route already reported `invalid_card`. A
  differential run of 40,000 random cards (version 1 and 2 fields, wrong
  types, long and empty texts, duplicate tags, bad locations, images and
  frames, YAML dates, a byte order mark, integer and `__proto__` keys, broken
  and `---js` blocks) over three paths found no mismatches in 13,967 decodes
  and 41,901 encodes with mutated infos; 8,000 random creates, updates, gets
  and listings over 320 seeds of card trees (both layouts, invalid and
  mismatched cards, non-ASCII names) gave the same results and the same files.
  Times on 500 cards, both versions in turn (4 rounds):

  | Operation | TypeScript | Rust |
  | --- | ---: | ---: |
  | First listing | 21–43 ms | 23–26 ms |
  | 50 listings | 284–312 ms | 286–310 ms |
  | 50 updates | 53–104 ms | 59–82 ms |
  | 20 creates | 151–221 ms | 157–176 ms |
  | 100 reads | 45–78 ms | 51–59 ms |
  | 2,000 decodes and encodes, no I/O | 75–92 ms | 140–156 ms |

  Encoding reads the previous front matter again in the engine, about 25 µs
  more per card than reusing the parsed data; it doesn't show in updates.
- The workspace's project folder scan and manifest read are in the engine
  (`engine/src/workspace.rs`, `workspaceProjectFolders` and
  `workspaceManifestRead`). The scan lists the folders under any `projects`
  folder (any case), skipping hidden folders, `project_*` ids, symlinks and
  working copies (a `.git` file, or only subfolders that each have one), and
  sorts them with the engine's collation in place of `localeCompare`. The
  manifest read keeps the 1 MiB cap, the `manifest_unreadable` and
  `invalid_manifest` reasons and the schema's rules (version 1, string
  arrays, unknown keys dropped). `brain.ts` still checks linked folders,
  writes the manifest through `FileMutation` and writes the link index. A
  manifest string holding a lone surrogate escape now reads as
  `invalid_manifest`; Tenon never writes one, since such a path can't be a
  folder. A differential run of 4,800 random scans, adopts, ignores, links,
  unlinks and listings over 400 seeds (folders in `Projects`, `projects` and
  `PROJECTS`, worktrees, nested working copies, symlinks, files, and valid,
  damaged, oversized, folder and byte-order-marked manifests) gave the same
  results, cards, manifests and link index. Times on 200 folders, both
  versions in turn (3 rounds):

  | Operation | TypeScript | Rust |
  | --- | ---: | ---: |
  | First scan, adopting 160 folders | 319–401 ms | 268–297 ms |
  | 50 scans | 1,237–1,456 ms | 214–252 ms |
- The vault's `workspace.json` and `project.json` folder scans decode their
  files in the engine (`vaultWorkspaceFolders` and `vaultProjectFolders`,
  `engine/src/knowledge/vault_pages.rs`) with the schema's rules (version 1,
  string fields, an optional string `repository`, `project_*` ids, unknown
  keys dropped, the last folder winning for a repeated Project id), and report
  the same unreadable files. `vault.ts` opens the vault and creates the
  folders as before. A differential run of 3,000 vault opens and Project
  folder lookups over 500 seeds (valid, damaged, oversized, folder and
  byte-order-marked files, mapped, unmapped and repository workspaces, damaged
  machine maps) found no mismatches in results or in the files written.
- Opening the vault is in the engine (`engine/src/knowledge/vault_open.rs`,
  `vaultOpen`): reading and checking `vault-machine.json` (a damaged map is
  moved aside as before), choosing the workspace folder by the machine map,
  an id mapped on another root or the repository, refusing with
  `vault_unavailable` when a folder that should exist can't be read,
  creating the folder (`folderName` and the folded `uniqueFolder` ported) and
  recording the mapping. `vault.ts` still resolves the root, refuses a vault
  inside a workspace or linked folder, holds the per-root lock and supplies
  the machine name and a new workspace id. A machine map whose keys look like
  array indexes keeps the file's key order where JavaScript put those keys
  first; Tenon only writes absolute paths there. A differential run of 3,000
  opens and Project folder lookups over 500 seeds (damaged, byte-order-marked
  and invalid machine maps, ids mapped on other roots, repository matches,
  reserved, hidden, blank and 250-character workspace names) found no
  mismatches in results or files. 200 opens against 100 workspace folders
  took 210–348 ms before and 158–188 ms after (3 rounds).
- Moving workspace notes into the vault is in the engine
  (`engine/src/knowledge/vault_migrate.rs`, `vaultMigrate`): finding notes in
  `notes`, `.tenon/projects/project_*/notes` and `projects/project_*/notes`
  (the glob's rules: hidden names skipped, case per platform), the location
  containment and 5 MiB cap, the Project taken from the path or from
  `project_ids` with a readable card, creating the Project folder, copying
  with `(migrated)` names, the timestamped backup, removing the originals
  and their empty folders. Warnings come back with the same error tags for
  `vault.ts` to log. Notes are now processed in sorted order; the old glob
  returned them in walk order, so when two notes (or two Projects) want the
  same name, which one keeps the plain name can differ. A differential run
  of 400 random workspaces (cards in both layouts, wrong ids, front matter
  ids, broken YAML, a byte order mark, oversized notes, folders named
  `.md`, symlinks out of the location, reserved and trailing-dot names,
  existing vault pages and Project folders, damaged `project.json`) gave the
  same results, warnings and files in every run except 5, all of them that
  naming order.
- The Project timeline sync is in the engine
  (`engine/src/planner/timelines.rs`, `plannerTimelinesSync`). It takes the
  calendar's cross-process lock, reads the calendar (with the legacy move),
  lists the Project cards as `brain.ts` does (unreadable and mismatched cards
  skipped and reported, the managed card winning over a legacy one) and
  rewrites each touched Project's `timeline/calendar.json` unless only the
  revision differs. A failed write no longer stops the other Projects: the
  rest are written and the first failure is reported. The desktop gateway
  now runs the sync in-process after a save instead of calling the server.
  About 2,400 random syncs over 6 seeds gave the same files as the TypeScript
  code apart from that failure case; times are even.
- Listing the Projects is in the engine (`engine/src/planner/projects.rs`,
  `ProjectCards.list`). It scans the cards with the same per-file cache as
  before, keeps each card's parsed fields by cache stamp, drops unreadable
  and mismatched cards (reported in scan order), lets the managed card win
  over a legacy one, and sorts by status, newest `updatedAt` and name with
  the engine's collation keys. It returns the cards' Info JSON as one array,
  so `brain.ts` parses one string instead of sorting in TypeScript, and the
  `collateKeys` binding is gone. 600 comparisons over 200 random workspaces
  (every layout, duplicate and mismatched ids, broken cards, equal names and
  dates in different case and accents, unknown statuses, cache reuse after
  edits) gave the same list as the TypeScript code. With 300 Projects a warm
  list takes 5.8 ms against 5.5 ms, and a cold one 11.6 ms against 17.3 ms.
- Reading the workspace's `AGENTS.md` is in the engine
  (`engine/src/workspace.rs`, `workspaceInstructionsRead`): the real path
  must stay in the workspace's real path, files over 256 KiB are refused, a
  missing or unreadable file reads as none, and the text is decoded as
  `TextDecoder` does (byte order mark dropped, invalid bytes replaced).
  Writing and removing still go through `FileMutation`. 600 random
  workspaces (missing, plain, empty, byte-order-marked, invalid UTF-8,
  oversized, symlinked inside, outside and dangling, a folder and a link loop
  named `AGENTS.md`, a missing workspace) gave the same results and errors.
- The calendar half of search everywhere is in the engine
  (`Parsed::search` in `engine/src/planner/calendar.rs`,
  `plannerCalendarSearch`): it reads the calendar as the store does (with the
  legacy and damaged-file moves), skips items waiting to be deleted, matches
  the lowercased query in the title, then the details or notes, as
  JavaScript's `toLowerCase` and `indexOf` do, and cuts the same snippet. The
  route no longer parses the whole calendar into JavaScript to search it.
  6,000 random calendars over 4 seeds (Turkish, German, Greek, titlecase and
  ligature letters, emoji, long text, items waiting to be created, updated
  or deleted) gave the same results. Median times for a search, calendar read
  included: 200 events and tasks 0.27 to 0.33 ms (was 0.60 to 0.91), 2,000
  2.7 to 3.6 ms (was 5.6 to 8.3), 5,000 6.9 to 8.9 ms (was 14 to 22).
- Summing the token usage is in the engine (`engine/src/usage.rs`,
  `usageSummarize`): totals, cost, the days in the given time zone offset
  (with JavaScript's `Date` range and its `Invalid time value` error), the
  per-harness totals, each thread's root through the parent chain, its
  subagents and thread children, the heaviest harness and model (the first
  of equal counts winning) and the three sort orders. `TokenUsage.read` still
  runs the SQL and the subagent traces in TypeScript and passes the rows as
  JSON. The engine's `serde_json` now keeps key order and round-trips floats
  exactly, so costs read back as the same numbers. 4,000 random inputs
  (cycles in the parent chain, missing parents, empty and repeated names,
  ties, fractional and out-of-range times) gave the same summary as the
  TypeScript code, or the same error. Times, JSON both ways included: 1,000
  rows 2.4 ms (was 4.3 to 4.8), 20,000 rows 20 to 33 ms (was 23 to 34),
  100,000 rows 136 to 148 ms (was 108 to 120); at that size the JSON
  crossing is most of the time, and moving the SQL read into the engine
  would remove it.
- Patch parsing and applying are in the engine (`engine/src/patch.rs`,
  `patchParse`, `patchDerive`) for both `apply_patch` tools. The core tool's
  strict dialect rejects stray lines and marks `*** End of File`. The
  server tool's lenient dialect skips stray lines, never marks the end of
  file and inserts before a trailing empty line; it also returns its line
  diff. Both share the heredoc unwrap (the same regular expression, written
  by hand), the four line-matching passes (exact, trailing space, both ends,
  typographic quotes, dashes, ellipsis and no-break space folded) with
  JavaScript's whitespace set, and the byte order mark rules. Each dialect
  keeps its own key names, so callers are unchanged. Patch text with a lone
  surrogate reaches the engine with U+FFFD in its place. 13,000 random
  patches over 4 seeds, each parsed in both dialects, and about 14,000
  applies to random files with typographic characters, trailing space and
  byte order marks gave the same hunks,
  results and error messages. A strict patch whose match falls through to the
  folded pass: 200 lines 0.08 ms (was 0.22), 5,000 lines 1.7 ms (was 5.0),
  50,000 lines 21 ms (was 41).
- The `edit` tool's text replacement is in the engine (`engine/src/edit.rs`,
  `editReplace`): the nine passes in order (exact, trimmed lines, block
  anchors scored by Levenshtein distance over UTF-16 code units, collapsed
  whitespace with the word pattern, flexible indentation, unescaped text,
  trimmed boundaries, context lines and repeated matches), the guard against
  a span much larger than `oldString`, the uniqueness check and the error
  messages. With `replaceAll` the replacement text keeps JavaScript's `$$`,
  `$&`, `` $` `` and `$'` patterns. The content is split and trimmed once for
  all passes, and searches use `memchr`'s `memmem` (already built in through
  `serde_json`), since `str::find` was slower than V8 on long needles. One
  difference: when a pass matches the empty string and `replaceAll` is set,
  JavaScript inserts between UTF-16 code units and splits surrogate pairs;
  the engine inserts between characters. 20,000 random edits over 4 seeds
  gave the same result or error in all others. A 31-line block anchor match:
  200 lines 0.17 ms (was 0.45), 2,000 lines 0.31 ms (was 0.48), 20,000
  lines 2.5 ms (was 3.0); a miss that runs every pass, 20,000 lines 37 ms
  (was 57).
- Tool output truncation is cut in the engine (`engine/src/truncate.rs`,
  `truncateCut`): split on line feeds, keep lines from the head or the tail
  until the line or UTF-8 byte limit, and report what was removed in lines or
  bytes. Limits stay numbers, so fractional and negative config values
  compare as before. Writing the full output and the hint stay in
  `Truncate`. 100,000 random texts and limits over 4 seeds gave the same
  result; with lone surrogates the counts match and the preview has U+FFFD in
  their place, as the addon's strings do. 200 KB 0.10 ms (was 0.13), 5 MB
  1.5 ms (was 1.5).
- The read tool's lines are read in the engine (`engine/src/read.rs`,
  `readLines` on a worker thread): a UTF-8 BOM is stripped, lines split on
  `\n`, `\r\n` and a lone `\r` as Effect's `splitLines` does, each line is
  clipped to 2,000 UTF-16 units, reading stops past 50 KB and lines after the
  limit are only counted. A trailing incomplete UTF-8 sequence is dropped, as
  the stream's decoder did. 23,000 random files read in random chunk sizes
  over 5 seeds gave the same result; lone surrogates become U+FFFD. A
  400,000-line file 0.3 ms (was 60 ms), a 3,000,000-line 26 MB file 25 ms
  (was 270). The test that counted streamed bytes became an engine test.
- Wildcard patterns and permission rules are matched in the engine
  (`engine/src/wildcard.rs`, `wildcardMatch`, `permissionLastRule`): `*` and
  `?` over UTF-16 units, `[*]` and `[?]` as literals, backslashes read as
  slashes, a trailing ` *` that also matches nothing, and on Windows the
  case-insensitive comparison JavaScript's `i` flag makes. `Permission.evaluate`
  sends a ruleset's patterns once and gets the last matching rule back, in
  place of building two regular expressions per rule. 600,000 random inputs
  and patterns over 3 seeds, lone surrogates and newlines included, gave the
  same answer. One match 0.34 to 0.38 µs (was 0.46 to 0.55); a 40-rule
  evaluation 8 to 11 µs (was 26 to 33).
- The shell tool's output tail is cut in the engine
  (`engine/src/truncate.rs`, `shellTail`): the last lines within the line and
  UTF-8 byte limits, or the end of the last line cut at a character boundary
  when that line alone is over the byte limit. 400,000 random outputs and
  limits over 4 seeds gave the same result. 200 KB 0.10 to 0.12 ms (was 0.33
  to 0.46), 5 MB 2.1 to 3.3 ms (was 3.1 to 3.3).
- A whole-tree `git diff` is split into per-file patches in the engine
  (`engine/src/vcs.rs`, `vcsSplitPatch`): it takes git's output bytes without
  a copy, finds each `diff --git` chunk, names its file from the `+++`, `---`
  or `diff --git` line with git's quoting read as before, and returns the
  names with UTF-16 offsets, so `Vcs` still slices its own decoded text.
  400,000 random patches over 4 seeds gave the same chunks and names.
  0.1 MB 0.02 ms (was 0.04), 0.7 MB 0.18 ms (was 0.32), 7.4 MB 1.5 to 1.8 ms
  (was 2.5 to 2.8).
- The core read tool's paged text read is done in the engine
  (`engine/src/read_page.rs`, `readPage` on a worker thread). It reads in the
  same chunk sizes and checks each line segment for binary bytes. UTF-8 is
  decoded strictly, with a leading BOM dropped. Lines split on `\n` with a
  trailing `\r` removed, a line over 2,000 UTF-16 units is cut with its
  suffix, and the read stops at the line limit or 50 KB and reports the next
  line. The binary and malformed-UTF-8 stops come back as failures that
  `ReadToolFileSystem` turns into its tagged errors. Media, PDFs, whole small
  files and directory listings stay in TypeScript. 12,000 random files over
  4 seeds (binary bytes, broken and cut UTF-8, long lines, BOMs, CRLF and
  offsets past the end) gave the same page or error; lone surrogates become
  U+FFFD. On a 9.6 MB file, including the engine's file read: from line 1
  0.9 ms (was 2.9 without reading), from line 150,000 51 ms (was 149).
- File listing for the glob and find tools runs in the addon
  (`native/src/files.rs`, `filesList` on a worker thread) and no longer
  spawns the bundled `rg --files`. It uses the walker from ripgrep's own
  `ignore` crate with the settings `rg --no-config --files` uses: hidden files
  only on request, `.gitignore` inside a repository, `.ignore`, `.rgignore`,
  the global and repository excludes, ignore files in parent folders, and the
  `--glob` overrides with `!**/.git/**` last. An invalid glob gives an empty
  list, as rg's exit code 2 did. The order is still whatever the parallel walk
  produces, as with rg. Over 3 folders, 10 globs, and hidden and follow on
  and off, all 120 configurations listed the same files as rg 15.1.0. On this
  repository: `*.ts` with a limit of 100 2.0 ms (was 18.7), every `*.ts` 7.4
  ms (was 17.5), every file 187 ms (was 424).
- Grep runs in the addon too (`native/src/grep.rs`, `grepSearch` on a worker
  thread), built from the crates rg is made of (`grep-regex`,
  `grep-searcher`, `grep-printer`) with rg 15.1.0's settings: the Rust regex
  matcher as rg builds it (case sensitive, Unicode, `\n` banned, NUL banned),
  line numbers, BOM sniffing and UTF-16 transcoding, NUL quitting a walked
  file and converting in a named one, a named file searched in memory as rg's
  memory map does (not on macOS, where rg doesn't map either), the same walk
  with hidden files, and rg's JSON match records. `Ripgrep.grep` parses those
  records exactly as before. A pattern rg would reject comes back with rg's
  `rg: regex parse error…` text as `InvalidPatternError`; one it would refuse
  for another reason gives no matches, as rg's exit code 2 did. Each file gets
  a fresh searcher, so a file with a NUL after its first 64 KB always reports
  the matches before it, like a fresh rg search. rg itself varies there,
  depending on which thread's buffer had grown. 188 searches (12 patterns
  including invalid ones, empty matches and NULs, 5 targets, 3 include
  globs, BOM, UTF-16, CRLF, Latin-1, long lines, hidden and ignored files,
  symlinks) gave the same match records as rg, three runs in a row; the late
  NUL file matched a single-threaded rg. On `tenon/packages`: `Effect`,
  first 100, 2.9 ms (was 8.0); every `Effect` 53 ms (was 182); a miss 25 ms
  (was 32).
- With glob, find and grep in the addon, the bundled `rg` binary is gone: no
  prebuild download, no `ripgrep/` resource, no `TENON_RIPGREP_PATH`, no
  runtime download, and `core/src/ripgrep/binary.ts` and `release.ts` are
  removed. The addon grew from 3.80 MB to 4.84 MB in place of the 5.2 MiB
  binary.
- Project cover and icon images are checked in the engine
  (`engine/src/planner/image.rs`, `projectImageDecode`, `projectImageDataUrl`):
  the data URL's format and base64 (decoded as Bun does, stopping at the
  first `=`), the 6 MiB limit and each format's signature, and the data URL
  built for a stored image. 20,000 random data URLs and stored files gave the
  same results as the TypeScript code. Crossing the addon costs a string copy:
  a 300 KB image takes 0.13 to 0.26 ms to encode (was 0.13 to 0.17) and
  0.56 ms to decode (was 0.11); a 5 MB image 6 to 9 ms and 10 ms (was 3.5 and
  2 ms).
- The streaming decoders for model providers are in the engine
  (`engine/src/llm`): Anthropic Messages, OpenAI Chat (also used by
  OpenAI-compatible providers and OpenRouter), OpenAI Responses, Gemini and
  Bedrock Converse. Each takes one event's data and returns typed events for text, reasoning, tool
  calls, usage, finish reasons and errors. **Nothing calls them yet.** They are
  for the Rust agent runtime
  ([ADR-018](ADR-018-javascript-extension-host.md)), and by default the app
  still streams through the AI SDK. The TypeScript protocols in `packages/llm`
  stay until that switch, so a change to either side has to be made in both.
  - Gate: `llm/test/fixtures/decoded-streams.jsonl` holds 221 streams with
    their expected events (48 recorded provider responses, the rest written or
    generated). `llm/test/decoded-streams.test.ts` and the engine's tests both
    check against it. After changing a protocol, regenerate it with
    `UPDATE_DECODED_STREAMS=true bun test test/decoded-streams.test.ts`.
  - Differential runs: 144,000 generated streams, many of them malformed, gave
    the same events and errors as the TypeScript protocols.
  - Speed: 5 to 6 µs an event against 8 to 11 µs in TypeScript, on the
    recorded and written streams. Next to a model's response time neither is
    noticeable.
  - Difference: half of a surrogate pair becomes U+FFFD at once. TypeScript
    keeps it until the text is stored or sent, so it can still join two halves
    that arrive in separate events. Not matched either: numbers too large for a
    double, and JSON nested more than 128 levels deep. Both are errors here.
  - `engine/src/llm/framing.rs` splits the response bytes into those events:
    server-sent events for most providers and the AWS event stream, with its
    checksums, for Bedrock. `llm/test/fixtures/framed-streams.jsonl` holds 161
    byte streams cut at random points (`UPDATE_FRAMED_STREAMS=true` with
    `test/framed-streams.test.ts` regenerates it), and 40,000 generated ones
    gave the same events. Only the detail text of a damaged Bedrock frame's
    error differs. A Bedrock message over 25 MiB is refused at once instead
    of being buffered.
  - `engine/src/llm/failure.rs` turns a provider's HTTP failure into the same
    typed error, with secrets removed from the URL, headers and body, and says
    how long to wait before a retry. `engine/src/llm/aws.rs` signs Bedrock
    requests with `sha2`, which the engine already had. Both are checked by
    `llm/test/fixtures/provider-http.jsonl` (204 cases,
    `UPDATE_PROVIDER_HTTP=true` with `test/provider-http.test.ts`
    regenerates it) and agreed with TypeScript on 80,000 generated cases.
    Difference: a `retry-after` date is read only in the standard HTTP or ISO
    form.
  - Sending the request and the retry loop are in `tenon/packages/agent`
    ([ADR-018](ADR-018-javascript-extension-host.md)).
- The same providers' request bodies are built in the engine too
  (`engine/src/llm/request`): messages, tools and their schemas adapted for
  Gemini, Moonshot and OpenAI, cache breakpoints, media checks and options.
  **Nothing calls this yet either.** The input is the resolved request as JSON,
  with binary media already in base64. OpenRouter's extra fields and
  `http.body` overlays are applied too. `resolve` merges the route, model and request
  defaults into that input.
  - Gate: `llm/test/fixtures/encoded-requests.jsonl`, 278 requests with the
    exact body text or error, checked by `llm/test/encoded-requests.test.ts`
    and the engine's tests. Regenerate it with
    `UPDATE_ENCODED_REQUESTS=true bun test test/encoded-requests.test.ts`.
  - Differential runs: 180,000 generated requests gave the
    same body, byte for byte, or the same error. The key order matters because
    providers cache prompts by prefix.
