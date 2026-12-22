# Tenon Workbench desktop

The Tenon Workbench desktop app: a Rust (Tauri 2) host in `src-tauri`, the
`window.api` bridge in `src/bridge` and the renderer entry in `src/renderer`.
See [ADR-014](../../../docs/adr/ADR-014-rust-desktop-host.md).

## Development

```bash
bun install
bun run dev
```

`bun run dev` builds the server sidecar and starts `tauri dev`, which serves the
renderer from Vite on port 5173.

## Build

```bash
bun run build
TENON_CHANNEL=dev bun run bundle
```

`build` builds the renderer into `out/renderer`; `bundle` compiles the server
sidecar, writes the channel's Tauri config and runs `tauri build`. The bundles
land in `dist/<channel>/`. From the repository root, `bun run desktop:build:dev`
and `desktop:build:prod` run both steps.

## Tests

```bash
bun run test
bun run test:host
```

`test` runs the packaging and bridge tests; `test:host` runs the host's
`cargo test` suite.
