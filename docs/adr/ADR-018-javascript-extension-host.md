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
network or a timer; rules without side effects stay in `tenon/packages/engine`.
The desktop host will depend on it. It uses `reqwest`, `tokio` and `rand`, which
the host already ships.

It has one module so far, `provider.rs`: it merges defaults, builds the URL and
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

## Order of the remaining server work

1. Model providers: the built-in request and streaming formats.
2. The event bus, the event log and the thread tables.
3. Built-in tools, permissions, MCP and language servers.
4. The agent loop, with compaction, sharing and the harnesses.
5. The extension host, then the remaining routes.

Steps 1 and 3 can be tested on their own. Steps 2 and 4 only pay off once the
server process no longer writes threads, so they switch over together.
