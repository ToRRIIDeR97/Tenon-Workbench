# ADR-018: Keep a small JavaScript host for users' extensions

- Status: proposed. It changes what phase 4 means, so it needs the product
  owner's confirmation before phase 4 starts.
- Date: 2026-12-22
- Extends: [ADR-016](ADR-016-desktop-gateway.md), phases 2 and 4 of the
  [migration roadmap](../records/rust-migration-2026-12-19.md#roadmap)

## Context

Phase 4 of the [Rust migration](../records/rust-migration-2026-12-19.md) says
"remove Bun", and the migration must not change features. Both can't hold as
written, because the server loads JavaScript that users supply and runs it in
its own process:

- **Plugins:** `{plugin,plugins}/*.{ts,js}` in the config folders, and npm
  packages named in the config (`tenon/src/config/plugin.ts`,
  `tenon/src/plugin/loader.ts`).
- **Custom tools:** `{tool,tools}/*.{js,ts}` in the config folders
  (`tenon/src/tool/registry.ts`).
- **Model providers:** any npm package named by a model that isn't built in,
  installed on demand and imported (`tenon/src/provider/provider.ts`).

Rust can't run this code without a JavaScript runtime.

Changes to threads are tied to the same process. Each one is published on the
in-process event bus (`core/src/event.ts`), which writes the event log and the
tables in one transaction and then calls the listeners: the live event stream,
sharing, plugins, Projects and the Command Centre. A gateway that wrote threads
itself would be a second writer to the database and would still have to call
the server for the listeners.

## Decision

- Everything Tenon ships moves to Rust, including the built-in providers, tools
  and authentication plugins.
- Users' plugins, custom tools and npm providers run in a separate JavaScript
  process. It starts only when the config names one, and talks to the Rust
  host over a local pipe. It gets no route or database access of its own.
- Without extensions, no JavaScript runtime runs. Whether the runtime is
  bundled or downloaded on first use is decided in phase 4.
- Threads are written by the server until the event bus, the thread tables and
  the agent runtime move to Rust together. The gateway only reads them.

## Consequences

- Extensions keep working, and most users run no JavaScript on the server side.
- A plugin hook becomes a call between processes. Hooks that change a request
  need their input and output to be plain data, which has to be checked for
  each hook in `@opencode-ai/plugin`.
- Embedding a JavaScript engine in the Rust process was rejected: plugins use
  npm packages and Node and Bun APIs, which an embedded engine doesn't provide.
- Dropping JavaScript extensions would remove Bun completely, but it removes a
  feature.

## Where the runtime lives

`tenon/packages/agent` (crate `tenon-agent`) holds the parts that need the
network, a timer or the database; rules without side effects stay in `tenon/packages/engine`.
The desktop host will depend on it. It uses `reqwest`, `rusqlite`, `tokio` and
`rand`, which the host already ships. The app doesn't use it yet.

`provider.rs` merges defaults, builds the URL and
headers, sends the request, retries twice when a provider is busy, and passes
events to a callback. Dropping the future cancels the request.
`packages/llm/test/fixtures/sent-requests.jsonl` holds 212 requests checked by
the TypeScript and Rust tests (`UPDATE_SENT_REQUESTS=true` with
`test/sent-requests.test.ts` regenerates it), and 40,000 generated ones matched.
Differences from TypeScript:

- Tracing headers (`b3`, `traceparent`) are not sent to providers.
- When three layers of `http.body` settings hold empty objects under the same
  key, that key can end up later in the body.
- OpenAI's WebSocket transport, which is opt-in, is not ported.

`store` is the event log and the thread tables. Appending an event takes the
next number in its thread, updates the thread tables and writes the log in one
immediate transaction, so a failure leaves nothing behind. It also replays
events from another computer with owner checks, admits, queues, steers and
withdraws prompts, and loads the messages a model sees. The event formats and
the rules that turn events into messages are in `engine/src/thread`.
Notifying listeners is not ported yet; it comes with the switch.

- Gate: `core/test/fixtures/thread-events.jsonl` holds 13 runs (about 750
  steps) with each step's result and every row left in the tables, checked by
  `core/test/thread-events.test.ts` and the agent's tests. Regenerate it with
  `UPDATE_THREAD_EVENTS=true bun test test/thread-events.test.ts`. 252,000
  generated steps gave the same rows, byte for byte, and the same errors.
- The fixture carries the table definitions of the TypeScript migrations, which
  still own the schema.
- Differences: token totals above 2^53 can be off by a few, replaying an event
  that contains `-0` is accepted instead of refused, and a stored row nested
  more than 128 levels deep is an error.

`store/context.rs` keeps the system context a thread starts with and tells the
model when it changes. The text and the comparison rules are in
`engine/src/context`: environment, date, chat guidance, instruction files,
skills and project references. `engine/src/context/instructions.rs` finds the
`AGENTS.md` and `DELEGATE.md` files under the same boundaries as
`core/src/instruction-context.ts`.

- Gate: `core/test/fixtures/context-steps.jsonl` holds 45 folders that change
  step by step, checked by `core/test/context-steps.test.ts` and the agent's
  tests. Regenerate it with
  `UPDATE_CONTEXT_STEPS=true bun test test/context-steps.test.ts`, also after
  changing the guidance text in `core/src/chat-display.ts`, which the engine
  keeps in `engine/src/context/chat-display.txt`. 60,000 generated steps gave
  the same text and the same stored state.
- Not ported: listing the skills and references themselves, and the context of
  the older session path (`tenon/src/session/system.ts`), which the agent loop
  needs.
- Difference: TypeScript ignores a compaction that is event number 0 of a
  thread. Threads never start with one.

`permission.rs` decides whether a tool call may run: the rules from the
settings, asking the user, "always" answers and rejections. `question.rs` keeps
the questions a tool is waiting on. `tools` has the tools that change files
(`write`, `edit`, `apply_patch`), the ones that read and search (`read`, `glob`,
`grep`), `todowrite`, `question`, the check for paths outside the project and
shortening long output. A tool reaches the rest of the app through the `Host`
trait: asking, events, formatters, language servers, nearby instruction files,
the to-do list and questions. The diff, file listing and grep code moved from
the addon to `engine/src/diff.rs` and `engine/src/search` so both use it.

- Gate: `agent/tests/fixtures/file-tools.jsonl` holds 422 tool calls on real
  folders and 800 permission steps, checked by
  `tenon/test/tool/file-tools-parity.test.ts` and the agent's tests. Regenerate
  it with `UPDATE_FILE_TOOLS=true bun test
  test/tool/file-tools-parity.test.ts` in `packages/tenon`. That also writes
  `agent/src/tools/definitions.json`, the tool descriptions and argument
  schemas sent to models. 96,000 generated tool calls and 192,000 permission
  steps gave the same results, questions, events and files, and 60,000 more
  calls did after the reading and searching tools were added.
- `glob` and `grep` return results in no fixed order, so the shared cases sort
  them, and compare only the number of files when `glob` stops at 100.
- `read` suggests the first three similar names in sorted order on both sides.
  TypeScript used to show whichever three the disk listed first.
- Kept: `grep` on a single file searches that file's whole folder.

`instructions.rs` finds the instruction files the default session path uses: the
global file, the project's `AGENTS.md`, `CLAUDE.md` or `CONTEXT.md`, the files,
patterns and web addresses in the `instructions` setting, and the files near one
that `read` opens.

- Gate: `agent/tests/fixtures/instruction-steps.jsonl` (140 folders, 440 steps),
  checked by `tenon/test/session/instruction-parity.test.ts` and the agent's
  tests. Regenerate it with `UPDATE_INSTRUCTION_STEPS=true bun test
  test/session/instruction-parity.test.ts` in `packages/tenon`. 20,000 generated
  steps found the same files.
- Differences: files matched by one pattern come in sorted order, and patterns
  support `*`, `?`, `**`, `[...]` and `{a,b}` but not `{1..3}` or `+(a|b)`.
- A patch that moves a file onto its own path is an update. When the new name
  is another name for the same file (through a link, or only a change of case),
  both sides write it again if removing the old name removed it.
- Not checked on Windows, where the shared test is skipped.

`tools/webfetch.rs` and `tools/websearch.rs` are the web tools. `html` turns a
fetched page into Markdown (a port of Turndown's rules over a tree built by
`html5ever`) or into plain text (a port of the looser `htmlparser2` reading).

- Gate: `agent/tests/fixtures/html-cases.jsonl` (475 pages) and
  `web-cases.jsonl` (61 calls against a local server, comparing the requests
  sent as well as the results), checked by `tenon/test/tool/html-parity.test.ts`
  and `web-parity.test.ts` and the agent's tests. Regenerate them with
  `UPDATE_HTML_CASES=true` and `UPDATE_WEB_CASES=true`.
- 60,000 generated pages gave the same plain text. The Markdown differed for
  242 of them when stray `</p>` and `</br>` tags inside SVG or MathML were
  included, and for 6 without those. The remaining differences are also inside
  SVG or MathML, where the old parser doesn't follow the current HTML standard.
- A page nested more than 2,000 levels deep is refused. TypeScript fails with a
  stack error somewhere between 5,000 and 10,000 levels.
- Search keys are read by the caller and passed in. Errors name the service's
  address without the key. No real search service was called in the checks, and
  the requests with a key set aren't in the shared cases.

`tools/shell.rs` runs shell commands. `shell/scan.rs` reads a command with
tree-sitter to find the commands and outside folders to ask about,
`shell/run.rs` starts it and collects its output, `shell/choose.rs` picks the
shell, and `shell/descriptions.json` holds the text sent to models for each
shell. A caller stops a run with a future; dropping the run ends its whole
process group.

- Gate: `agent/tests/fixtures/shell-scans.jsonl` (606 commands for bash,
  PowerShell and cmd) and `shell-runs.jsonl` (47 commands), checked on Linux by
  `tenon/test/tool/shell-parity.test.ts` and the agent's tests. Regenerate them
  with `UPDATE_SHELL_CASES=true`. The scan cases never start a process: the
  TypeScript side has a launcher that refuses, and the Rust side only calls the
  permission check. Commands that do run are a fixed list of harmless ones.
- 40,100 commands gave the same permission questions. The crates are pinned to
  the versions of the web grammars the server uses, and the text is parsed as
  UTF-16 like there, because both affect how broken commands are read.
- Not checked on Windows or macOS: starting PowerShell and cmd, `taskkill`, Git
  Bash paths and the default shell.

`skills` finds skill files, downloads remote ones and builds the skill list in
the system prompt; `tools/skill.rs` loads one. `markdown.rs` reads front matter
the way the server does for skills, commands and agents.

- Gate: `agent/tests/fixtures/skill-cases.jsonl` (80 folders), written by
  `tenon/test/skill/skill-parity.test.ts`; regenerate with
  `UPDATE_SKILL_CASES=true`. 2,500 more folders matched.
- Differences: when two skills share a name the last one found wins, in a fixed
  order (the server reads them at the same time, so its order can vary); a link
  back to a parent folder is skipped; the built-in skill lists no files, where
  the server lists up to ten from its own working folder.
- A remote skill whose name or files would leave its cache folder is skipped, on
  both sides.

`format.rs` picks and runs code formatters after an edit. Formatters that come
from npm (Prettier, oxfmt, Biome) are found through a `Packages` trait, because
installing npm packages stays with the JavaScript extension host. `process.rs`
finds programs and starts them without the server's credentials.

- Gate: `agent/tests/fixtures/format-cases.jsonl` (60 projects with stand-in
  formatter programs), written by `tenon/test/format/format-parity.test.ts`;
  regenerate with `UPDATE_FORMAT_CASES=true`. 1,500 more projects matched.
- Difference: a `package.json` or `composer.json` that isn't valid JSON means
  "no formatter"; on the server it makes the edit report an error.

`lsp` starts and talks to language servers, and `tools/lsp.rs` is the `lsp`
tool. `rpc.rs` carries JSON-RPC over a program's input and output for language
servers. Servers that come from npm, and
downloads, go through the `Toolbox` trait.

- `agent/tests/fixtures/lsp-cases.jsonl` holds 40 generated projects (which
  servers apply, from which folder, and the exact command and settings,
  including installs and downloads) and 48 generated conversations with a
  scripted server. `tenon/test/lsp/lsp-parity.test.ts` writes it;
  `UPDATE_LSP_CASES=true` refreshes it. It is made and checked on 64-bit Intel
  Linux only, because download names depend on the machine.
- Difference: a server that exits while starting is given up on at once; the
  current code waits 45 seconds. A release whose name contains a path separator
  is not unpacked.

`mcp` connects to MCP servers: local programs, remote servers over Streamable
HTTP, and the older event-stream transport as a fallback. `session.rs` is the
protocol, `oauth.rs`, `probe.rs`, `callback.rs` and `store.rs` handle signing in
and `mcp-auth.json`, and `mod.rs` keeps the state of each configured server. A
result from a tool with an output schema is checked by `schema.rs`, which gives
the same messages as Ajv.

- Gate: `agent/tests/fixtures/mcp-cases.jsonl` holds 29 generated cases (tools,
  prompts, resources, lost sessions, output schemas and sign-in) against
  scripted servers. They compare results, events, stored tokens and every request
  sent. `tenon/test/mcp/mcp-parity.test.ts` writes it on Linux;
  `UPDATE_MCP_CASES=true` refreshes it. 620 more
  generated cases, with about 16,000 output-schema checks, differed only in when
  the event stream of a closing or restarting server was reopened, and in the
  points below.
- A server that keeps refusing a token on the older transport gets one more
  sign-in attempt. TypeScript repeats it until the connection times out, about
  5,000 refreshes in 30 seconds in one test.
- An output schema with a bad pattern or an unknown type doesn't stop the
  server's other tools from loading. TypeScript drops the whole server.
- An answer that doesn't fit the protocol gives a one-line error, not the
  validator's JSON.
- `mcp-auth.json` is locked with an operating system lock, where TypeScript uses
  a lock folder. The two must not write it at the same time.
- When a sign-in server gives an error code without a description, the code is
  shown. TypeScript treats that sign-in as finished and connects again.
- Not checked with a real MCP server, or on Windows or macOS.

Code mode (`tenon/src/tool/code-mode.ts`, off unless its experimental flag is
set) runs scripts in a JavaScript interpreter written in TypeScript
(`packages/codemode`). It stays JavaScript and moves to the extension host.

### Agent loop

`engine/src/turn` holds the rules for one turn, as plain functions without I/O:
turning a stored thread into model messages (`messages`), per-provider changes
to them (`transform`), model settings and reasoning variants (`options`,
`variants`), tool schemas (`schema`), system prompts (`system`), request headers
(`request`), compacted history and context limits (`history`), and provider
errors and retries (`failure`, `retry`). `prompts/` copies the prompt files in
`tenon/src/session/prompt` until TypeScript goes.
`engine/tests/fixtures/turn-cases.jsonl` holds the cases checked by both sides
(`tenon/test/session/turn-parity.test.ts`; `UPDATE_TURN_CASES=true` refreshes
them and the prompts). About 62,000 generated cases matched.

- The app sends requests through the AI SDK packages. The Rust request formats
  from step 1 follow Tenon's own `packages/llm`, which is off by default and
  leaves out some settings the AI SDK sends. `engine/src/turn/wire` builds the
  requests and reads the replies the way the AI SDK packages do. It covers
  Anthropic (`anthropic`), OpenAI and Azure (`openai/responses`, and
  `openai/chat` for Azure's completion URLs), Google Gemini and Vertex
  (`google`; Claude on Vertex uses `anthropic`), and the OpenAI-compatible family
  (`compatible`: OpenAI-compatible, Cerebras, DeepInfra, Together AI and
  Vercel). The other providers have to follow before the switch.
  `engine/tests/fixtures/wire-cases.jsonl` holds the cases checked by both sides
  (`tenon/test/session/wire-parity.test.ts`; `UPDATE_WIRE_CASES=true` refreshes
  them).
- Known differences in `wire`: the User-Agent names only Tenon. The detail text
  after a malformed reply is worded differently. When a DeepInfra reply breaks,
  text that already arrived is kept. A Cerebras error shows the provider's
  message instead of a JavaScript crash. So does OpenAI reasoning that never
  started.
- Tools that Anthropic, OpenAI or Google run themselves (web search, code execution and
  so on) are left out, because Tenon never offers them; MCP servers set in the
  Anthropic options do work. If OpenAI or Google runs one anyway, Rust ignores
  it, where the app today shows an invalid tool call.
- For OpenAI, the `textFormat` option (forced JSON replies) is refused. When a
  fixed `conversation` or `previousResponseId` is set and the model makes its
  undeclared `parallel` call, the split results aren't joined again.
- For Vertex, tool arguments can arrive in pieces. Pieces that contradict each
  other fail the reply today; Rust keeps what fits. Claude on Vertex uses the
  same model limits as Anthropic, while today's Vertex package is older and
  doesn't know Claude Fable 5.2.
- Gemini can stop a long reply and ask to be called again. The reader reports
  this through `Reader::continuation`, and the agent layer has to send the
  follow-up request.
- Files given as links are sent as links, so downloading them
  for providers that can't is still to do.
- Text with half of a surrogate pair is repaired by TypeScript in this step. A
  Rust string can't hold one, so it is repaired when the thread is read.

## Order of the remaining server work

1. Model providers: the built-in request and streaming formats.
2. The event bus, the event log and the thread tables.
3. Built-in tools, permissions, MCP and language servers.
4. The agent loop, with compaction, sharing and the harnesses.
5. The extension host, then the remaining routes.

Steps 1 and 3 can be tested on their own. Steps 2 and 4 only pay off once the
server process no longer writes threads, so they switch over together.
