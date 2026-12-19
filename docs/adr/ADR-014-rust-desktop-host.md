# ADR-014: Replace the Electron host with a Rust (Tauri 2) host

- Status: accepted
- Date: 2026-12-19
- Supersedes: ADR-010's Electron host. ADR-010 still holds for the OpenCode
  fork, its managed local server and its SolidJS UI.

## Context

The desktop app ran on Electron 45: a Chromium build, a Node main process and
the Tenon server in an Electron utility process. The goal is a Rust desktop app
with the same features and the same UI and UX. Rewriting the 520,000 lines of
TypeScript in one step would change behaviour everywhere at once, so the move
happens in phases.

## Decision

Phase 1, done here:

- Replace Electron main and preload with a Rust host in
  `tenon/packages/desktop/src-tauri`, built on Tauri 2 and the system webview
  (WebView2 on Windows, WKWebView on macOS, WebKitGTK on Linux).
- The host implements the whole preload API, channel by channel, behind the
  same `window.api` surface. `src/bridge` is the renderer-side shim that maps it
  onto Tauri `invoke` and events, so the renderer is unchanged.
- Build the renderer with Vite (same plugins and output as electron-vite).
- Compile the Tenon server with `bun build --compile` into a sidecar binary,
  `tenon-server`, that the host supervises the way Electron supervised the
  utility process: same arguments, environment, health check and restart rules.
- Remove Electron, electron-builder, electron-vite, electron-store, node-pty,
  imapflow and the other main-process Node dependencies.

Later phases are listed in the [migration roadmap](../records/rust-migration-2026-12-19.md#roadmap):
server domains move into the Rust host one at a time behind the same HTTP API,
and then the UI moves to Leptos, reusing the same CSS.

## Consequences

- The app uses the system webview instead of a bundled Chromium. Rendering and
  web-platform features now differ by platform. Most of the measured gain in
  install size and process count comes from this.
- Electron-only behaviour has no direct equivalent. Each gap is listed in the
  [migration record](../records/rust-migration-2026-12-19.md#known-gaps).
- Secrets move from Electron `safeStorage` to a master key in the OS keyring
  that encrypts with AES-256-GCM. Secrets sealed by Electron can't be read, so
  Google, mail and sync accounts need to reconnect once.
- `userData` paths and app IDs are unchanged, so stores, drafts, logs and
  server state carry over. Chromium `localStorage` does not.
- Releases need Rust and the Tauri prerequisites for each platform. On Linux
  they also need WebKitGTK 4.1, which is a system dependency.
