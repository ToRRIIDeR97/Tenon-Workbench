# ADR-017: Move the UI to Leptos as islands inside the Solid app

- Status: accepted
- Date: 2026-12-20
- Extends: [ADR-014](ADR-014-rust-desktop-host.md), phase 3 of the
  [migration roadmap](../records/rust-migration-2026-12-19.md#roadmap)

## Context

Phase 3 moves the renderer from SolidJS to Leptos (Rust compiled to
WebAssembly) without visible change. The app is about 190,000 TypeScript lines
across `app`, `session-ui` and `ui`. Rewriting it in one step would leave
nothing to ship or measure for months, and nothing to compare against.

Two constraints make a mixed app workable:

- The styling is Tailwind utility classes. Tailwind already scans every file
  under `tenon/packages`, so a class string in a `.rs` file produces the same
  CSS as one in a `.tsx` file.
- The UI text comes from i18n keys. A Rust component can use the same keys if
  it asks the app's translator for them.

## Decision

- Leptos components live in `tenon/packages/ui-leptos` (crate
  `tenon-ui-leptos`, Leptos 0.8 client-side rendering, `wasm-bindgen`
  0.2.130, pinned).
  - `scripts/build.ts` compiles them to `wasm32-unknown-unknown` and runs
    `wasm-bindgen --target web` into `pkg/`. That folder is generated and not
    committed.
  - The Vite plugin in `@tenon/app/vite` runs the build at `buildStart`, so
    every app build and dev server has a current `pkg/`.
- Components move bottom-up, as islands. A Solid component keeps its element
  and props and hands a DOM node to a Leptos component exported through
  `wasm-bindgen`:
  - The Rust side exports a class with a constructor (parent element, props,
    translator) plus `update` and `unmount`.
  - The Solid side mounts it in `onMount`, calls `update` from an effect that
    tracks the props and the locale, and unmounts it on cleanup.
  - The island renders the same elements, attributes and class strings as the
    Solid markup it replaces. Leptos adds comment nodes as placeholders, which
    neither layout nor accessibility sees.
- The island calls the app's `language.t` with the same keys and parameters.
  The dictionaries move to Rust when the language context does.
- The wasm module loads once and is shared by every island:
  - desktop: behind the splash, alongside the window-ID lookup
  - web and mobile: right after the first `render`, so it never delays first
    paint

  `islands()` returns the loaded bindings, or nothing before the load ends. A
  component that mounts before then waits for `loadIslands()` and mounts the
  island when it resolves, unless it has been disposed first.
- Gate for each component:
  - A Playwright capture of the component before and after the change, over
    variants that exercise every branch, shows identical DOM (comment nodes
    removed), identical text and identical pixels.
  - The component's golden markup becomes a unit test in
    `ui-leptos/test`, run under happy-dom.
  - The app's `e2e` suites pass unchanged.
- When every child of a Solid component is an island, the component itself
  moves. When a route has no Solid left, the router moves. Phase 4 removes
  Solid, Vite and Bun from the renderer once nothing imports them.

## Consequences

- Building the app now needs the `wasm32-unknown-unknown` target and
  `wasm-bindgen-cli` 0.2.130:

  ```sh
  rustup target add wasm32-unknown-unknown
  cargo install wasm-bindgen-cli --version 0.2.130 --locked
  ```

  The build script refuses any other version with that command in the error.
- The first island is the details block of the project card on the Projects
  page (`ProjectCardDetails`, in place of the Solid markup in
  `project-cover-card.tsx`): name, status, outcome, progress bar and next
  milestone.
  - The before and after Playwright capture over six variants matched exactly:
    - status active, paused and archived
    - an outcome equal to the name after trimming
    - whitespace and ideographic-space milestones
    - progress of −3, 0, 7.25, 42.5, 100 and 150
    - non-ASCII names

    DOM, text and screenshots were identical (0 differing pixels).
  - `acceptance/notes-f` and `regression/functional-audit-fixes`, which open
    project cards, pass.
- Cost: the module is 235 KB (66 KB gzipped).
  - Loading it after the first render keeps web startup level with the Solid
    build. An earlier version loaded it alongside the locale, before render.
    That added about 40 ms to startup and made two Command Centre end-to-end
    tests, which press a shortcut straight after load, fail.
  - Rendering 120 project cards takes about 11 ms longer: 45 ms, against 33 ms
    for Solid. Each island mount builds its elements one call at a time and
    sets up its own reactive root. Solid clones a template.
  - Building the crate with `opt-level = 3` instead of `"z"` changed neither
    figure and made the module 12 KB larger.

  Timings are in the
  [migration record](../records/rust-migration-2026-12-19.md#phase-3-progress).
- Each island crosses the JavaScript–WebAssembly boundary on mount, on every
  props update, and once per translated string. That is cheap for leaf
  components but would not be for large lists of small islands. Lists should
  move as one island, not one island per row.
- happy-dom's global object fails web-sys's `instanceof Window` check, so the
  unit test gives the global the `Window` prototype before it loads the module.
  The Playwright checks run in Chromium and need no shim.
