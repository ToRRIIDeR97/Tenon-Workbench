# Tenon Workbench

A local-first, agent-powered second brain for files, notes, projects, and
planning. The desktop app, a Rust (Tauri 2) host around the system webview,
builds on OpenCode's agent, session, terminal, and
file workflows. Brain home is the starting point; workspace management is
available through its Open workspace actions.

## Prerequisites

- Bun 1.4.4
- Node.js 24 for desktop tests and release tooling
- Stable Rust (`rustup`) for the desktop host, with the WebAssembly target and
  a matching `wasm-bindgen` for the Leptos UI components:
  `rustup target add wasm32-unknown-unknown` and
  `cargo install wasm-bindgen-cli --version 0.2.130 --locked`
- Windows: the WebView2 runtime (included in Windows 11) and the Visual Studio
  C++ Build Tools
- Linux: WebKitGTK 4.1 and its build packages (on Debian and Ubuntu:
  `libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libdbus-1-dev`)

On macOS, install Xcode Command Line Tools with `xcode-select --install`.

## Setup

```sh
cd tenon
bun install --frozen-lockfile
cd ..
bun run dev
```

Keep the checkout outside OneDrive, iCloud and other synced folders if you can.
Each build rewrites hundreds of megabytes under `tenon/packages/*/dist`,
`tenon/packages/desktop/out` and `node_modules`, and a sync client has to follow
all of it.

On Windows, native package installation can exceed the legacy 260-character
limit when this repository lives under a long OneDrive path. Prefer a shorter
checkout path. For this checkout, the verified fallback is:

```powershell
cd tenon
bun install --ignore-scripts
cd ..
bun run dev
```

The previous React/Tauri application is retired. Its schemas, recovery source
revision, and migration gaps are recorded in [the archive](docs/archive/tauri/README.md).

## Common commands

| Command                     | Purpose                                                    |
| --------------------------- | ---------------------------------------------------------- |
| `bun run dev`               | Start the Tenon Workbench desktop app                      |
| `bun run build`             | Build the desktop renderer with Vite                       |
| `bun run desktop:build:dev` | Build and package the dev build (Tenon Workbench Dev)      |
| `bun run desktop:build:prod`| Build and package the daily build (Tenon Workbench)        |
| `bun run typecheck`         | Typecheck every package and the app e2e specs via turbo    |
| `bun run lint`              | Run the linter (oxlint)                                    |
| `bun run test`              | Run package tests (engine suites excluded) via turbo       |
| `bun run check:generated`   | Fail if the generated client in `packages/client` is stale |
| `bun run check`             | Run typecheck, lint, format, generated, test, and build    |
| `bun run test:engine`       | Run the full core and server suites                        |
| `bun run test:routes`       | Check Brain home and workspace navigation in Chromium      |
| `bun run test:second-brain` | Run the notes, planner and Project card server tests       |
| `bun run test:desktop`      | Run the desktop packaging and bridge tests                 |
| `bun run test:host`         | Run the Rust desktop host's `cargo test` suite             |
| `bun run test:app`          | Run the renderer unit tests                                |
| `bun run desktop:dev`       | Same as `bun run dev`                                      |
| `bun run format:check`      | Check Prettier formatting of every `tenon/` package        |

The fork is pinned and documented in
[docs/opencode-upstream.md](docs/opencode-upstream.md).
Release artifacts and verification limits are documented in
[release operations](docs/release-operations.md).
