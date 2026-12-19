# Development setup

Use the [root setup guide](../../README.md#setup) for prerequisites,
installation, and the Windows long-path fallback. The active app uses Bun,
Node.js and Rust: the desktop host is Tauri 2 on the system webview (WebView2,
WKWebView or WebKitGTK; see [ADR-014](../adr/ADR-014-rust-desktop-host.md)).
pnpm and the root Cargo workspace belonged to the retired Tauri application
and are not this app's setup instructions.

The root [command table](../../README.md#common-commands) is the canonical
entry point for development and checks. See [architecture](../architecture/README.md)
for runtime boundaries and [release operations](../release-operations.md) for
candidate packaging and verification limits.

## Dependency updates

Toolchain versions live in `.node-version` and the root and `tenon/`
package manifests. Workspace dependencies and patches live in
`tenon/package.json`, `tenon/bun.lock`, and `tenon/patches/`.
Update these together and run the relevant checks from the root command table.
The archive's SQL files are reference material, not active migrations.

## Test sharding

`core` and `tenon` run their suites through
`tenon/packages/script/src/run-test-shards.ts`. It starts one shard per CPU
core (`--shards <n>` overrides this) and balances files by the durations of
the last run, which it keeps in `node_modules/.cache/test-timings.json` in each
package. Without that file, for example on a fresh CI runner, it weighs files
by size. Delete the file to reset the balance.

When updating Bun, regenerate any patch in `tenon/patches/` that no longer
applies: newer Bun versions reject patch context lines whose whitespace does not
match the package file exactly.
