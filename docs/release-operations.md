# Desktop release operations

The active application lives in `tenon/`. Required checks run locally (see
`AGENTS.md`); the GitHub Actions workflows in `.github/workflows/` are disabled
in the repository settings to avoid Actions charges, and `ci.yml` runs only on
manual dispatch. The desktop app is a Rust (Tauri 2) host with the system
webview ([ADR-014](adr/ADR-014-rust-desktop-host.md)); the retired React/Tauri
app's procedure is kept in [the archive](archive/tauri/release-operations.md).

Supported systems: macOS 13 (Ventura) or later, Windows 10 or later with the
WebView2 runtime (preinstalled on Windows 11; the installer bootstraps it on
Windows 10), and Linux with WebKitGTK 4.1, 64-bit (x64/arm64) only.

![Deployment view: Rust host, renderer webview and server sidecar on the user machine, optional harness processes and CLI daemon, profile and workspace stores, external services and the build host](diagrams/deployment.svg)

## Local checks

Use Bun 1.4.4, Node.js 24 and stable Rust with the `wasm32-unknown-unknown`
target and `wasm-bindgen-cli` 0.2.130 (`cargo install wasm-bindgen-cli --version
0.2.130 --locked`); the app build compiles the Leptos components in
`tenon/packages/ui-leptos` to WebAssembly ([ADR-017](adr/ADR-017-leptos-islands.md)).
Linux also needs the WebKitGTK 4.1,
AppIndicator, librsvg and D-Bus development packages (on Debian and Ubuntu:
`libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev
libdbus-1-dev`). Install with `bun install --frozen-lockfile` inside `tenon/`,
then run these commands from the repository root:

```sh
bun run typecheck
bun run lint
bun run format:check
bun run check:generated
bun run test
bun run test:engine
bun run build
bun run --cwd tenon/packages/desktop test:host
```

`test:host` runs the Rust host's `cargo test` suite.

The engine suites include operating-system and subprocess tests. Report their
actual result for each platform; a successful renderer build is not equivalent
to passing those tests. The inherited linter currently allows warnings.

## Unsigned Windows candidate

The **Unsigned desktop release candidate** workflow is disabled. Re-enable it
in the repository's Actions settings before running it manually. It builds
the development channel, packages the Windows app, writes SHA-256 checksums,
and retains the installer and checksum file as workflow artifacts for 14 days.
It does not publish a GitHub release or configure an update feed.

## Dev and daily builds

Two builds install side by side, each with its own identity
(`tenon/packages/desktop/scripts/channel.ts`):

| | Dev build | Daily build |
| --- | --- | --- |
| Command (repository root) | `bun run desktop:build:dev` (also `desktop:build`) | `bun run desktop:build:prod` |
| Name, app ID | Tenon Workbench Dev, `io.github.torriider97.tenonworkbench.dev` | Tenon Workbench, `io.github.torriider97.tenonworkbench` |
| Settings and threads | `%APPDATA%/…tenonworkbench.dev`, `tenon-dev.db` | `%APPDATA%/…tenonworkbench`, `tenon.db` |
| Deep links | `tenon-dev://` | `tenon://` |
| Installer | `dist/dev/<format>/Tenon Workbench Dev_<version>_<arch>.<ext>` | `dist/prod/<format>/Tenon Workbench_<version>_<arch>.<ext>` |
| Icon | `icons/dev`: dark tile (`#1c1d22`) with the blue mark | `icons/prod`: blue tile (`#3b5cf6`) with the white mark |

Rebuild the dev build as often as you like; it never touches the daily build's
settings, threads or installer. Build the daily one when a set of changes is
ready to live with. Both commands run `scripts/package.ts`, which sets
`TENON_CHANNEL`, builds the renderer (`bun run build`) and then runs
`scripts/bundle.ts`. That compiles the server sidecar
(`tenon/packages/tenon/script/desktop-sidecar.ts`, `bun build --compile`) into
`src-tauri/binaries/tenon-server-<target triple>`, writes the channel's Tauri
config to `src-tauri/gen/tauri.<channel>.json` (`tauriConfig` in
`scripts/channel.ts`) and runs `tauri build` for the current system: NSIS on
Windows, `.app` and `.dmg` on macOS, `.deb` and AppImage on Linux. The bundles
are copied to `dist/<channel>/<format>/`. On macOS the output goes to `~/Library/Caches/tenon-workbench/dist/<channel>/` (see below).
Set `CARGO_TARGET_DIR` to the dictation engine's build folder first when it
isn't the default `tenon/packages/dictation/target`, or the installer has no
dictation (see [Dictation engine](#dictation-engine-rust)).

Locally on Windows, `bun run desktop:build:dev` or `desktop:build:prod` builds
and packages the app with publishing disabled. Output is under
`tenon/packages/desktop/dist/<channel>/`.
The packaged app starts its local server in the user's home folder and, on
Windows, reads the current PATH from the registry at launch, so harness CLIs
installed since sign-in are found without signing out.
The build bundles the fork's local server. The pinned upstream CLI for the
optional v2 development sidecar is a separate runtime and is left out unless
the build runs with `TENON_BUNDLE_CLI=1` on the development channel; a matching
`resources/opencode-cli.version` skips copying it again. `bun run dev` also
fetches it when `TENON_SIDECAR_V2=1` is set. When v2 is requested and the binary
is missing, the app logs a warning and starts the normal v1 server.
The sidecar build embeds a models.dev snapshot, read lazily at runtime when
no `models.json` cache exists. `MODELS_DEV_API_JSON` names a
file to use instead; otherwise the build downloads the catalog, saves it to
`tenon/packages/tenon/dist/models-dev-snapshot.json` and, when the download
fails, falls back to that copy with a warning. Only a first build with neither
stops.
The sidecar is minified and has no source maps. Native menus and dialogs use
the host's own strings (`src-tauri/src/translations.rs`, generated from the
desktop i18n keys by `scripts/native-strings.ts`).
The renderer is minified with `keepNames`. The candidate workflow uploads no
source maps, so logged renderer stacks keep function names but not file lines.
The local server comes from `tenon/packages/tenon/script/desktop-sidecar.ts`
(entry `src/desktop-sidecar.ts`). The fork doesn't build or ship its own `opencode` CLI
binary, and the desktop app has no "Install CLI" action.

Locally on macOS, run `bun run desktop:build:dev` or `desktop:build:prod`
(or `bun run build` and then `bun run --cwd tenon/packages/desktop bundle`).
Local macOS output goes to `~/Library/Caches/tenon-workbench/dist/<channel>/`,
and the Cargo build to `~/Library/Caches/tenon-workbench/target` unless
`CARGO_TARGET_DIR` is set, not under the repository: iCloud and other File
Provider syncs keep adding Finder metadata to bundle folders under
`~/Documents`, and `codesign` rejects it. When no Developer ID Application
identity is in the keychain and `APPLE_SIGNING_IDENTITY` is not set, the
config signs the app ad-hoc (`signingIdentity: "-"`) and skips notarization.
Ad-hoc builds use `resources/entitlements.adhoc.plist`, which adds
`com.apple.security.cs.disable-library-validation`, so the separately signed
sidecar, dictation engine and native addon still load under the hardened
runtime. Developer ID builds keep `resources/entitlements.plist` without it;
Tauri reads `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD` and
`APPLE_TEAM_ID` for signing and notarization. An ad-hoc build runs only on the
machine that built it, or after the user opens it through Gatekeeper on another
Mac. The macOS signed build has not been run yet.

The product display name is Tenon Workbench (renamed from Second Brain OS on
2026-10-15). The application IDs are
`io.github.torriider97.tenonworkbench[.dev|.beta]` and the URL scheme is
`tenon:` for the daily build (`tenon-dev:` and `tenon-beta:` for the other
channels; see [Dev and daily builds](#dev-and-daily-builds)); see [Desktop identity change](#desktop-identity-change).
Core data paths moved to `tenon-workbench` folders; see
[Storage migration](#storage-migration-opencode--tenon-workbench).

## Dictation engine (Rust)

The composer's mic runs `tenon-dictation`, a Rust binary in
`tenon/packages/dictation` built on Handy's stack (`transcribe-cpp`,
`handy-recorder`, `earshot`; credits in `THIRD_PARTY_NOTICES.md`). Build it
before packaging; `scripts/bundle.ts` adds
`target/release/tenon-dictation[.exe]` (or `$CARGO_TARGET_DIR/release/...`)
to the app's `dictation/` resources and warns when it is missing, in
which case the packaged app's mic reports that the engine is unavailable.
In development the app runs the same release build from
`tenon/packages/dictation/target/release/`; `TENON_DICTATION_ENGINE` points it
at another binary.

Both platforms need Rust 1.88 or newer and CMake (transcribe-cpp compiles
whisper/ggml from source). Run `bun run --cwd tenon/packages/desktop build:dictation`
(`cargo build --release --manifest-path ../dictation/Cargo.toml`), and
`cargo test` inside `tenon/packages/dictation` for the protocol tests.

- **Windows (MSVC):** install Visual Studio 2022 Build Tools with the C++
  workload, then build from a shell set up by
  `VC\Auxiliary\Build\vcvars64.bat`. The Build Tools' CMake and Ninja live under
  `Common7\IDE\CommonExtensions\Microsoft\CMake\{CMake\bin,Ninja}`; put both on
  `PATH` and set `CMAKE_GENERATOR=Ninja`. Keep the cargo target directory on a
  short path outside OneDrive (for example `CARGO_TARGET_DIR=C:\Users\<you>\.tdc`):
  with long-path support off, the CMake try-compile fails in a deep
  `OUT_DIR`, and it also failed through transcribe-cpp-sys's short
  `%LOCALAPPDATA%\tcs` junction on the 2026-11-02 build machine. Setting
  `LOCALAPPDATA` to an unusable path for the cargo process skips that junction.
  The build links the static CPU backend, so no DLLs ship beside the `.exe`.
- **macOS:** install the Xcode command-line tools and CMake (`brew install cmake`).
  Apple Silicon builds with Metal; Intel Macs build the CPU backend. The binary
  is signed with the app (hardened runtime, `entitlements.plist` grants
  `com.apple.security.device.audio-input`), and `src-tauri/Info.plist` carries
  `NSMicrophoneUsageDescription` for the first microphone prompt.

Speech models are not bundled. Settings › Dictation downloads Whisper Small,
Whisper Turbo, Parakeet V3, Parakeet Ultra or Cohere Transcribe (the GGUF files
Handy uses, from Hugging Face, checked against their SHA-256) into
`<userData>/dictation/models/`. Downloads use the host's HTTP client (`reqwest`), which follows the
`HTTPS_PROXY` and `NO_PROXY` environment variables but not the system proxy
settings. An interrupted download
leaves `<model>.part` there and the next attempt resumes it.

## Native addon (Rust)

`tenon/packages/native` builds `tenon_native.node`, an N-API addon (napi 2) for
the server: unified diffs for the write, edit and apply-patch tools
(`imara-diff`), the parallel, `.gitignore`-aware workspace walk behind file
search (`ignore`, async on a worker thread), fuzzy filtering (`nucleo-matcher`),
and `runProcess`, which runs snapshot `git` commands from a Rust thread so
Node's main thread no longer blocks while a large process forks.
`runProcess` is used only under Node; under Bun, which includes the compiled
desktop sidecar, snapshots keep `Bun.spawn`, which is already cheap there.

The addon also exposes the Rust domain engine, `tenon/packages/engine` (crate
`tenon-engine`, see [ADR-015](adr/ADR-015-rust-domain-engine.md)). It holds
server domain rules that have moved out of TypeScript; today that is the
planner calendar codec (`plannerCalendarDecode`, `plannerCalendarEncode`,
`plannerCalendarRealDate`) and its store (`plannerCalendarRead`,
`plannerCalendarSave`: file I/O, the cross-process lock in
`<temp>/tenon-locks/`, compare-and-swap writes) and the wiki links
(`wikiLinks`, `wikiBacklinks`, `wikiLinksTo`, `wikiRewriteLinks`,
`wikiSnippet`, `wikiPageKeys`, `wikiTargetKey`, `wikiNormalize`) and front
matter parsing and writing (`frontmatterParse`, `frontmatterStringify`),
which work on strings only and touch no files, and the `VaultIndex` class,
which reads vault pages itself (walk, `stat`, `realpath` containment, 5 MiB
cap) on the libuv worker threads and answers listing, search and backlinks,
and the vault file functions (`vaultFileRead`, `vaultFileCreate`,
`vaultFileWriteIfUnchanged`, `vaultFileRemove`, `vaultFileAppend`,
`vaultFileEntries`), which read and write page, history, timeline and log
files on the same threads, and the `ProjectCards` class, which finds, caches
and parses Project cards for `BrainProject.list`, the location file
functions (`locationFileRead`, `locationFileWrite`, `locationFileCreate`,
`locationFileWriteIfUnchanged`, `locationFileRemove`) used for card, image
and Project timeline files, the vault scans (`vaultScanFolders`,
`vaultConflicts`), and the file mutation functions (`fileMutationCreate`,
`fileMutationWrite`, `fileMutationWritePreservingBom`,
`fileMutationWriteIfUnchanged`, `fileMutationRemove`) behind `FileMutation`,
which agent tools and the file HTTP handler use, and the Project timeline and
log functions (`vaultTimelineItems`, `vaultTimelineRead`, `vaultTimelineWrite`,
`vaultLogRead`, `vaultLogRemove`), and the page functions (`vaultPageRead`,
`vaultPageWrite`, `vaultPageRemove`, `vaultPageMove`, `vaultPageHistory`,
`vaultPageVersion`, `vaultFolderPages`).

`bun run build:native` (from the repository root) runs `cargo build --release`
for the host (or `$CARGO_TARGET_DIR`) and copies the library to
`tenon/packages/native/tenon_native.node`. `test:second-brain`, `test:engine`,
`bun run dev` (`predev`) and `scripts/bundle.ts` run it themselves; the first
build takes about half a minute. `scripts/bundle.ts` adds the file to the app's
`native/` resources. Packaged builds set `TENON_NATIVE_ADDON` to it; debug
desktop builds point it at the copy in `packages/native`, and the server tests
load that copy too. Run `cargo test` inside `tenon/packages/engine` and
`tenon/packages/native` for the Rust tests (`test:engine` runs the engine's).

The engine is required: without it the calendar routes and planner tools fail
with `EngineUnavailableError` ("The Tenon native engine is not built") and
leave the calendar file alone. The older helpers keep their JavaScript
fallbacks (`diff`, the ripgrep walk, the fuzzy scorer, `AppProcess`), so for
them a missing addon only costs speed, and `TENON_DISABLE_NATIVE=true` forces
those fallbacks; it does not turn off the engine. The addon is built for the
build machine's architecture; a macOS universal build needs both slices built
and joined with `lipo` (not yet scripted). On macOS it is signed with the app.

## Bundled ripgrep

`desktop/scripts/prebuild.ts` downloads the pinned ripgrep release for the build
target (`RUST_TARGET`, or the host) into `desktop/resources/ripgrep/`, checks it
against the SHA-256 in `core/src/ripgrep/release.ts`, and skips the download when
`.version` there already matches. It runs before `bun run build`, so the first
build needs GitHub, and a failed download or mismatch stops it. `scripts/bundle.ts`
adds `rg[.exe]` to the app's `ripgrep/` resources; on macOS it is signed
with the app, like the dictation engine. Not yet proved on a signed and notarized
macOS candidate: check `resources/ripgrep/rg` runs and passes notarization on the
next one. To move to a new ripgrep, change `VERSION` and all the `sha256` values
together.

At runtime the host (`app.rs`) sets `TENON_RIPGREP_PATH` in packaged builds. The sidecar
looks for `rg` on `PATH`, then at that path, then in its `bin` folder, and only then
downloads the same verified archive. A failed download is retried on the next
search. LSP server auto-install still fetches unpinned releases.

## Bundled Cua Driver

`desktop/scripts/prebuild.ts` (and `predev.ts`, so `bun run dev` has it too)
downloads the pinned Cua Driver release for the build target from
`github.com/trycua/cua` into `desktop/resources/cua-driver/`, checks it against
the SHA-256 in `desktop/scripts/cua-driver-release.ts`, and skips the download
when `.version` there already matches. A failed download or mismatch stops the
build. `scripts/bundle.ts` adds the folder to the app's
`cua-driver/` resources:

- Windows: `cua-driver.exe` with the `cua-driver-uia.exe` and
  `cua-cursor-theme.exe` helpers it starts, already Authenticode-signed by Cua
  AI, Inc.; Tenon does not re-sign them.
- macOS: trycua's signed `CuaDriver.app`, copied as a resource so its identity
  (`com.trycua.driver`) and grants stay its own.
  Not yet proved on a signed and notarized macOS candidate: check the app
  notarizes, then that `CuaDriver.app/Contents/MacOS/cua-driver permissions
  status` runs from the installed app.
- Linux: not bundled; the Project card shows the install command.

Each copy carries trycua's `LICENSE` (MIT) and `THIRD_PARTY_NOTICES.md`. At
runtime the host sets `TENON_CUA_DRIVER_PATH`; a `cua-driver` on `PATH`
still wins. trycua publishes driver releases several times a day as
pre-releases, so move deliberately: change `CUA_DRIVER_VERSION` and every
`sha256` together from that release's `SHA256SUMS`, then check
`cua-driver mcp` lists its tools.

## Desktop identity change

Earlier builds used upstream OpenCode Desktop's identity. Current builds use
their own:

| Item | Before | Now |
| --- | --- | --- |
| App ID (prod, beta, dev) | `ai.opencode.desktop`, `.beta`, `.dev` | `io.github.torriider97.tenonworkbench`, `.beta`, `.dev` |
| Package name (deb, rpm) | `opencode*` (rpm), `@tenon/desktop` | `tenon-workbench`, `tenon-workbench-beta`, `tenon-workbench-dev` |
| Windows install folder | `%LOCALAPPDATA%/Programs/@opencode-aidesktop` | derived from `tenon-workbench*` |
| Deep-link scheme | `opencode://` | `tenon://`, `tenon-dev://` on dev, `tenon-beta://` on beta (same `open-project` and `new-session` hosts) |

The app ID sets the `userData` folder (`%APPDATA%/<appId>` on Windows,
`~/Library/Application Support/<appId>` on macOS, `~/.config/<appId>` on
Linux), the Windows AppUserModelId and installer identity, and the Linux
executable, desktop file, `StartupWMClass` and metainfo ID. The upstream
Tauri `.dat` import and the hidden
`opencode-desktop.desktop` Linux launcher were removed.

Upgrade consequences:

- On Windows the new build installs beside the old "Tenon Workbench Dev",
  because the GUID and folder differ. Uninstall the old one in Settings >
  Apps.
- Taskbar and Start pins must be created again.
- `opencode://` links no longer open Tenon Workbench.
- Automatic updates stay disabled (the Rust host has no updater), so there is
  no update-feed continuity to keep.

`userData` copy (`desktop/src-tauri/src/app.rs`), run once after
the profile path is chosen and the single-instance lock, before logging and the
stores open:

- Only packaged dev builds copy from `%APPDATA%/ai.opencode.desktop.dev`. The
  release workflow only built dev candidates. Beta and prod start fresh
  because their old folders belong to upstream OpenCode Desktop.
- Unpackaged runs (`bun run dev`) use their own ID,
  `io.github.torriider97.tenonworkbench.dev.local`, for `userData`, the
  AppUserModelId and the single-instance lock. They start with fresh settings,
  never change an installed dev build's saved windows, workspaces or theme, and
  can run while it is open.
- Not copied: `Cache`, `Code Cache`, `GPUCache`, `DawnGraphiteCache`,
  `DawnWebGPUCache`, `Crashpad`, `logs`, `cli`, `DevToolsActivePort`,
  `Singleton*`, `lockfile`.
- The copy goes to a temporary sibling folder and is renamed into place. If
  the target already exists (the single-instance lock usually creates it
  first), files are merged and existing ones are kept. If an entry can't be
  moved, the copy stays in `<appId>.migrating-*`, no marker is written, and
  the log names the entries. The old folder is never modified.
- A `.user-data-migrated` marker is written last. Fresh installs are marked
  too.
- On failure the app logs "user data migration failed; retrying on next
  start" and tries again on the next launch.
- On the development machine it copied 351 KB in 50 ms from a 505 MB folder
  that was almost all caches.
- The copied `userData` includes the old core state folders, so the
  [storage migration](#storage-migration-opencode--tenon-workbench) continues
  from there.

Verify after the first launch of a dev build:

1. `%APPDATA%/io.github.torriider97.tenonworkbench.dev` exists and contains
   `.user-data-migrated`.
2. Settings, drafts and Workspaces from the old build appear in the app.

Rollback: uninstall the new build if needed and reinstall the previous one.
Its `userData` folder is unchanged. Anything the new build wrote stays in the
new folder.

## Storage migration (opencode → tenon-workbench)

Builds that include `core/src/legacy-storage.ts` store core data under
`tenon-workbench` instead of `opencode`:

| Root   | Path                                                                                           |
| ------ | ---------------------------------------------------------------------------------------------- |
| Data   | `$XDG_DATA_HOME/tenon-workbench` (default `~/.local/share/tenon-workbench`)                          |
| Config | `$XDG_CONFIG_HOME/tenon-workbench` (default `~/.config/tenon-workbench`)                             |
| State  | `$XDG_STATE_HOME/tenon-workbench` (the desktop app sets `XDG_STATE_HOME` to its `userData` folder)  |
| Cache  | `$XDG_CACHE_HOME/tenon-workbench`                                                                 |

Upstream OpenCode keeps using its `opencode` folders.

The thread database lives in the data folder. Installed builds pin its name
by desktop channel (`desktop/src-tauri/src/identity.rs`): `tenon-dev.db`
for dev, `tenon-beta.db` for beta and `tenon.db` for prod (builds before the
Tenon rename used `opencode-*.db`; see below). Without the
pin, the server names it after the channel it was built with, which falls back
to the git branch (`tenon-<branch>.db`), so each build from another branch
showed an empty thread list. Builds before this change left their threads in
those branch-named files; they stay on disk and are not merged. Unpackaged
`bun run dev` runs keep the per-branch name, so they never write to an
installed build's database. A set `TENON_DB` (environment or login shell)
overrides the pin.

On the first start of such a build, the server copies each legacy `opencode`
data, config and state folder to its `tenon-workbench` path, then starts
normally:

- Each root is done once: completion is recorded by a
  `.legacy-storage-migrated` marker file in the `tenon-workbench` folder, written
  last. A fresh install with no legacy folder is marked too, so a later
  upstream OpenCode install is never imported.
- If the `tenon-workbench` folder already exists without the marker (for example
  empty folders created by a test run), the copy is merged into it. Files
  already there are kept.
- Credentials (`auth.json`, `account.json`, `mcp-auth.json`), databases,
  `storage/` and `plans/` are copied. Afterwards the two apps have separate
  credentials and databases. If the shared `opencode.db` held upstream
  OpenCode sessions, Tenon Workbench's copy holds them too.
- Not copied: `snapshot` (undo and diff for past turns), `bin`, `log`,
  `repos`, `tool-output` and `worktree` from data; `node_modules` from config;
  `locks` from state; any `*.tmp`. Existing worktrees keep working at their
  legacy paths; new ones go under `tenon-workbench/worktree`. ripgrep, LSP
  binaries and the models cache are downloaded again when needed.
- Legacy folders are never modified.
- On the development machine the copy took about 13 s for about 92 MB, mostly
  small files under `config/skill-libraries`. Later starts are unaffected.
  The desktop sidecar stall timeout is 60 s
  (`START_STALL_TIMEOUT` in `desktop/src-tauri/src/sidecar.rs`).
- If the copy fails, startup stops with "Could not copy Tenon Workbench data from
  X to Y. The original folder is unchanged."

Before the first launch, quit every older Tenon Workbench build and upstream
OpenCode. Copying a SQLite database that another process is writing can capture
an inconsistent state.

Verify after the first launch:

1. The `tenon-workbench` data, config and state folders each contain
   `.legacy-storage-migrated`, and no `*.migrating-*` folder is left beside
   them.
2. Existing sessions, projects and provider sign-ins appear in the app.
3. New server logs are written under `tenon-workbench/log`. At each start a
   `tenon.log` over 10 MB becomes `tenon.log.1`, replacing the previous backup,
   and any leftover `opencode.log` in that folder is deleted.

Rollback: quit the app and run the previous build. It reads the unchanged
legacy `opencode` folders. Anything the new build wrote after migration stays
in `tenon-workbench` and is not visible to the previous build.

Re-run the migration: quit the app, then delete `.legacy-storage-migrated` in a
`tenon-workbench` folder to fill in missing files from the legacy folder (existing
files are kept), or rename the whole `tenon-workbench` folder for a clean copy.
Start the app.

## Tenon rename (opencode → tenon file names)

Builds from the Tenon rename on use Tenon names for files they own and move
the old ones once, keeping any file that already has the new name:

- The desktop main process renames `opencode.settings`, `opencode.updater` and
  `opencode.<scope>.dat` in `userData` to `tenon.*` before any store opens
  (`desktop/src-tauri/src/store.rs`).
- The server renames `opencode*.db` (with `-wal` and `-shm`) to the matching
  `tenon*.db` before opening it (`Database.adoptLegacyFile`). Pre-migration
  backups keep their `opencode.db.pre-*.bak` names.
- The renderer moves `opencode.*` and `opencode-theme-*`/`opencode-color-scheme`
  browser storage keys to `tenon.*`/`tenon-*` (`migrateLegacyLocalStorage`,
  `app/public/oc-theme-preload.js`). The browser build's IndexedDB drafts
  database keeps its `opencode-drafts` name.
- The repository's project ID is written to `.git/tenon`; `.git/opencode` is
  still read.
- `OPENCODE_*` variables, `opencode.json`, `.opencode/` and `x-opencode-*`
  headers keep working ([upstream notes](opencode-upstream.md)).

Rollback to a build from before the rename: that build looks for the old
names, so quit the app and rename the files back (`tenon.settings` →
`opencode.settings`, `tenon.*.dat` → `opencode.*.dat`, `tenon*.db` and its
`-wal`/`-shm` → `opencode*.db`) before starting it, or it opens with empty
settings and no threads. Nothing is deleted, so a later upgrade picks the files
up again.

## Desktop startup and quit

`desktop/src-tauri/src/main.rs`, `app.rs`, `sidecar.rs` and `gateway.rs`:

- A second launch hands its channel's deep links (`tenon://`, `tenon-dev://`)
  to the running app through the single-instance plugin and quits. It runs the
  one-time `userData` copy check first, which does nothing once the marker
  exists.
- Windows open as soon as the host is ready and show a splash until the
  sidecar reports `ready`. The server
  start itself can take up to the 60 s stall timeout, for example during the
  first-start storage copy.
- The login-shell environment probe runs in the background with a 5 s timeout.
  It tries `-il`, then `-l` when `-il` fails or times out (a login shell skips
  `.zshrc`), so a slow interactive config can add up to 5 s more. When neither
  loads, the app environment is used and PATH gets `/opt/homebrew/bin`,
  `/usr/local/bin`, `~/.local/bin`, `~/.bun/bin` and `~/.opencode/bin` appended
  (`fallbackPath`), so harness CLIs and npm are still found. The server is
  spawned after the probe finishes.
- Once the sidecar is ready, the host starts the renderer gateway
  (`gateway.rs`, [ADR-016](adr/ADR-016-desktop-gateway.md)) on `127.0.0.1:0`
  and hands its URL to the renderer. The main log records
  `gateway listening` with the URL. If it cannot bind, the log says
  `gateway unavailable, using the sidecar directly` and the renderer talks to
  the sidecar as before. Calendar reads and saves the gateway serves itself
  log under `gateway`; every other request appears only in the server log.
  Remote access and WSL still target the sidecar port.
- If the server exits after it was ready, it is restarted on the same port and
  password after 1, 2, 4, 8 and 16 s, at most 5 times in 10 minutes. Restarts
  are logged in the `utility` log; no IPC event tells the renderer, which
  reconnects through its own health checks. After the limit, restart the app.
- On quit, relaunch or update install, a window reporting unsaved edits first
  gets a native Leave or Stay prompt (`confirm_quit` in `windows.rs`). Stay
  cancels before anything stops, so the server stays up to save. Closing one
  window asks the same (`confirm_leave`). SIGINT, SIGTERM and Windows session end
  never prompt, because nobody can answer; those edits are lost.
- Closing the last visible window hides it instead of quitting
  (`windows.rs`), so threads keep running in the
  background. On Windows a tray icon (`create_tray` in `ui.rs`) reopens the window (click, or
  Open Tenon Workbench) and quits it (Quit Tenon Workbench); the first hide in a
  run shows a notification saying so. On macOS the Dock icon reopens hidden windows
  (`activate`). Quit (tray, menu, Cmd+Q), relaunch, update install and session
  end set the quitting flag first, so they still close every window.
- On quit, the app waits up to 8 s for the server to stop (it is killed after
  6 s), then exits.
- Panics in the host are written to the main log.

## Database migrations and backups

The database (`tenon.db`) cannot be rebuilt. When a build has schema migrations that an
existing database has not applied yet, the server first writes a consistent
snapshot (`VACUUM INTO`) next to it, named
`tenon.db.pre-<first pending migration id>.bak` (mode `0600`). It keeps the
newest three backups and deletes older ones. In-memory and new databases are
not backed up.

Each migration runs in its own `immediate` transaction with foreign keys off.
A migration that fails, including one that adds a foreign key violation, rolls
back alone: earlier migrations from the same start stay committed, and startup
stops. If the database holds migration ids newer than the running build (a
downgrade), the server logs "database was migrated by a newer build" and
continues.

If the backup cannot be written (for example, the disk is full), no migration
runs and startup stops. Free space next to `tenon.db` (old `*.bak` files
can go) and start again. Leftover `*.tmp` files from an interrupted backup are
removed on a later backup once they are an hour old.

Restore a backup: quit the app, move `tenon.db`, `tenon.db-wal` and
`tenon.db-shm` aside, copy the backup to `tenon.db`, and start the build
that matches it. Data written after the backup is lost.

After migrations, startup runs a bounded `PRAGMA optimize` to refresh planner
statistics. If another server process holds the write lock, startup continues
and the next start retries. `journal_size_limit` caps the `-wal` file at 64 MB
once it next resets.

The `event` table only shrinks when a session is deleted. There is no retention
policy, because transfer, sync and replay need contiguous sequence numbers.
`tenon debug events` prints rows and stored bytes per event type, for deciding
whether one is needed.

Migration authors: foreign keys are off while migrations run, so
`ON DELETE CASCADE` does not fire. Delete child rows explicitly, or the foreign
key check fails the migration.

## Phone app (Android debug build)

The companion app in `tenon/packages/mobile` is built locally only and never
published to Google Play or the App Store. An Android debug APK:

```sh
cd tenon/packages/mobile
bun run build
node scripts/cap.cjs sync android
cd android && gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

It needs JDK 17 (`JAVA_HOME`) and the Android SDK with platform 35
(`ANDROID_HOME`, or `android/local.properties`, which is not committed). The
debug APK is signed with the SDK's debug key and allows plain HTTP; it is a
development build, not a release. iOS builds need a Mac; see the package
README. Thread sync's Drive client ID is not bundled: each user enters their
own in Settings › Sync.

## Release limits

Automatic updates are disabled. Before enabling them, configure the fork's
own signed release feed and verify update and rollback behavior. Do not point
this fork at OpenCode's desktop releases.

This workflow produces unsigned development candidates only. macOS and Linux
packaging settings remain in the desktop package but have not been validated
by this Windows candidate workflow. A successful build does not establish
clean-machine installation, platform signing, or Google OAuth readiness.

Never bundle workspace data, local databases, credentials, `.env` files, logs,
or recovery archives. The one exception is the Google Desktop OAuth client: when
`tenon/packages/desktop/.env.local` sets `MAIN_VITE_GOOGLE_CLIENT_ID` and
`MAIN_VITE_GOOGLE_CLIENT_SECRET` (see `.env.example`), the build compiles both
values into the Rust host so the Calendar page offers one-click Google
sign-in. Without them the page asks for the user's own client. The same
Google client signs in Gmail accounts (Settings › Accounts) and Google's MCP
servers (Drive, Docs; its Cloud project needs those APIs turned on); without
it, those MCP servers use the client of a connected Google Calendar account. For Outlook mail,
`MAIN_VITE_MICROSOFT_CLIENT_ID` names a public Microsoft identity client
(no secret; platform "Mobile and desktop applications" with the redirect
`http://localhost`); without it the Outlook button is disabled and IMAP
still works. IMAP uses `async-imap` in the host. `src-tauri/build.rs` reads
`.env`, `.env.local`, `.env.production` and `.env.production.local` from
`tenon/packages/desktop`; a variable already set in the environment wins.

Preserve canonical files and existing application data when upgrading. Donor Tauri databases have no automatic import path; see
[the donor record](archive/tauri/README.md).
