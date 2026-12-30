# Architecture

Tenon Workbench (formerly Second Brain OS) is a fork of OpenCode, which supplied the runtime base: the
Electron host, the managed local Tenon server and the session runtime. The
app shell and navigation are Tenon Workbench's own: a navigation rail of Home,
Notes, Calendar and Command Centre beside a Projects panel with their threads. New product domains are
added inside that application (`tenon/`) rather than beside it. Owned names use
"Tenon"; the [upstream notes](../opencode-upstream.md) list the `opencode` names
that remain and the pre-rename names that are still read.

The previous React/Tauri and Rust implementation is retired. Its database
schemas and remaining migration gaps are recorded in
[the donor archive](../archive/tauri/README.md).

## Active components

![Component view: renderer, preload, Electron main, the bundled Tenon server (HTTP API, Second Brain domains, location services, agent runtime), stores and external services](../diagrams/component-overview.svg)

Detailed UML views (deployment, class, activity, state machine and sequence)
and a coverage index are in [the UML architecture views](uml.md).

- The Electron main process creates windows, exposes the limited preload API,
  and starts the managed server in a utility process on loopback with a
  generated password.
- The Solid renderer owns the desktop UI, including Brain, notes, projects,
  and calendar pages in `tenon/packages/app/src/pages/`.
- The Tenon server owns sessions, workspace routing, and Second Brain HTTP
  handlers. `packages/tenon` mounts the native `/api` routes from
  `packages/server` (contracts in `packages/protocol`) next to its legacy
  instance routes; the session and harness runtime lives in `packages/core`. Project records use workspace files through the location
  and file mutation services; notes, timelines and Project logs live in the
  [Tenon vault](#tenon-vault) outside the workspace; calendar data is stored in `.tenon/calendar-v1.json`. The first calendar
  read moves a file left at the old `.second-brain/calendar-v1.json` into `.tenon`
  (new file first, then the old one and its folder if empty); when both exist the
  `.tenon` file wins and the old one is left alone.
- The Electron main process also supervises `tenon-dictation`, the local
  speech-to-text engine (see [Local dictation](#local-dictation)).
- The server loads `tenon_native.node`, a Rust N-API addon, for diffs, the
  workspace walk, fuzzy filtering and snapshot `git` runs, with JavaScript
  fallbacks (see [release operations](../release-operations.md#native-addon-rust)).
- Former Rust policy and release documents are historical requirements, not
  evidence of controls in the active desktop runtime.

The renderer must not gain direct Node or filesystem access. Keep new native
operations behind the preload and main-process boundary, and resolve Second
Brain files through the server's location services. See
[`ADR-010`](../adr/ADR-010-opencode-electron-base.md) for the base-app decision.

## Local dictation

The composer's mic button (`app/src/components/prompt-input/dictation-button.tsx`)
records speech and inserts the transcript at the caret. It renders only when the
platform exposes `dictation` (desktop); the web build has no mic.

- **Engine.** `tenon/packages/dictation` builds `tenon-dictation`, a Rust binary
  on Handy's stack: `handy-recorder` captures the microphone as 16 kHz mono,
  `earshot` trims silence (all-silence returns empty text instead of running
  the model), and `transcribe-cpp` runs the GGUF Whisper or Parakeet model. It
  opens the microphone on `start` and closes it on `stop` or `cancel`, and
  opens the chosen device (`RecorderConfig::device`) or the system default.
  While recording, a preview thread re-transcribes the last 28 s every 1.2 s,
  when the model is free, and sends the text as `partial`; the final run covers
  the whole recording, and stopping cancels a preview run in flight
  (`CancelToken`) so the final run isn't held up by it. Runs pass the spoken
  `language` when the model lists it (`src/language.rs`): Whisper guessing the
  language per clip sometimes answered in another language. When the recorder's
  failure callback fires (the device was unplugged or its stream broke), the
  engine drops that recorder instead of holding it until the next request, so a
  later `start`, `wake` or `test` opens a fresh microphone. A dictation that
  loses its device transcribes the words captured so far and answers `final`
  for the original `start` id; a test or wake listener gets an `error` instead.
  After ten minutes with no request and no open recording (so never while the
  wake word listens) the model is dropped from memory; the next `start` reloads
  it while the microphone records. `unload` drops it at once and answers
  `unloaded`. A recording stops growing at 31 minutes, past the app's own
  30-minute limit.
- **Protocol.** JSON lines on stdio. Requests: `load` (`model` path), `start`
  (optional `language`, an ISO 639 code; missing or `auto` detects, and optional
  `device`, an id from `devices`), `wake` (`model` folder, optional `language`
  and `device`; see [Hey Tenon](#hey-tenon)), `stop`, `cancel`,
  `devices` (lists input devices with `{id, name, default}` and the default's
  name), `test` (opens the chosen or default microphone and streams `level`
  and `bands` without transcribing, answering `test` with the device name),
  `test_stop`, `transcribe_file` (`path`, a PCM WAV file), `voice` (the
  user's voiceprint, or none) and `learn` (ends a recording with its
  voiceprint), each with an `id`. `start` also takes `duck`, `mine` and `fed`;
  a `fed` recording doesn't open the microphone and takes its sound from `audio`
  requests (`samples`, 16-bit, 16 kHz mono; see [Spoken voice](#spoken-voice)).
  Events: `ready` (at launch and after a load), `level` (`rms`, about every
  90 ms while recording or testing), `bands` (`values`, 24 frequency bands from 80 Hz to
  6 kHz, 0 to 1, every 30 ms chunk, for the composer's voice wave and the
  microphone check; one Hann-windowed Goertzel filter per bin in `audio.rs`),
  `partial` (`text`, the recording so far, while recording), `waiting` (`id`),
  `woke` (`quiet_ms`, `more`), `not_the_name`, `final` (`id`, `text`),
  `devices`, `test`, `test_stopped`, `device` (`state`: `lost` or `back`, with
  the device's `name`), and `error` (`id` when it answers a request, `code`,
  `message`). A failure callback reports `microphone_lost` for
  `DeviceLost`/`StreamInvalidated`, `no_microphone`, `microphone_busy`,
  `permission_denied` or `microphone_failed`. After a loss the engine polls for
  a default input device and sends `device` `back` when one is available again.
  Malformed lines and unknown types get `bad_request`; the engine keeps
  running. Stdout carries only events; native logs go to stderr, which the
  supervisor drains without logging.
- **Supervisor.** `desktop/src/main/dictation.ts` (`createDictation`) spawns the
  engine on the first `start`, loads the active model, and maps events to
  `start({ language })`, `stop(): Promise<string>`, `cancel()`, `status()`,
  `onLevel`, `onBands` and `onPartial` (only while recording; IPC
  `dictation-level`, `dictation-bands`, `dictation-partial`). While recording,
  the composer writes the live words in place at its caret (merged with
  `mergeCaption`, so the caption only grows; `dictation-ghost.ts` lays a copy of
  the editor over it, so the draft itself changes only when the final text is
  inserted) and a bar takes the place of the controls (`data-dictation-row`) with
  Discard, the time, a voice meter, the language it transcribes in
  (`dictation-review.ts`: its name, or "Detect language"), Stop, which keeps the
  text to edit, and Send, which finishes and sends through the host's `onSend`; when
  the final pass differs from the caption, a toast says how many words changed
  (`captionChanges`) and "Use what I saw" swaps them back (`replaceBeforeCaret`,
  or copies them once the text has moved on); single-line hosts show the live
  words inside the bar; the spoken language comes from Settings ›
  Dictation (`dictation-language.ts`: by default English for an English app and
  detection for any other, so a speaker whose app language differs isn't
  translated; or the app's language, detection, or a chosen language). Every run
  transcribes (`Task::Transcribe`, no target language). The service accepts only a
  2–3 letter code from the renderer, and refuses a start with `transcribing`
  while the last recording is still being written out. If
  the engine exits mid-recording, `stop()` rejects with `engine_exited` and the
  next `start()` respawns it; after 5 crashes in 10 minutes it reports
  `engine_unavailable`. A recording stops itself after 30 minutes and tells the
  window through `onLimit`; `stop()` then collects its transcript. A transcription
  that outlasts 2 minutes plus ten times the recording rejects `transcribe_timeout`
  and kills the engine, because the worker holds the session for the whole run.
  `cancel()` during a transcription does the same with `cancelled` and counts no
  crash. The mic button calls `dictation-warm` when it mounts, and choosing a
  model in Settings warms too, so the engine starts and loads the active model
  in the background before the first press; `warm()` does nothing without a
  downloaded model. The loaded engine then stays resident for the life of the
  app, so every dictation starts at once (memory cost: the model stays loaded).
  A `start()` that arrives while the engine is still starting or loading waits
  for that same startup instead of spawning a second engine. Only a caller that
  passes `idleTimeout` gets the old idle exit. If the composer unmounts or moves to another
  thread mid-dictation, the transcript goes to a toast with a Copy action instead
  of the focused element. A `final` that answers the active `start` without a
  pending `stop` (the device was lost) becomes the recording's kept text and is
  reported to `onError` as `microphone_lost`, so the next `stop()` returns it
  and the renderer can finish the recording instead of waiting on a dead meter.
  `onDevice` reports `lost`/`back` changes; `devices()`, `test()`/`stopTest()`
  (status `testing`, levels and bands forwarded) and `reset()` back the
  microphone check. `reset()` clears the supervisor's state, kills the engine
  process and lets the next `start`/`warm` spawn a fresh one, which recovers
  from a wedged recorder as well as a stale audio stack. A `device` `back`
  lets [Hey Tenon](#hey-tenon) retry at once instead of waiting out its one
  minute pause.
- **Service and IPC.** `dictation-service.ts` resolves the binary
  (`resources/dictation/` when packaged, `packages/dictation/target/release/` in
  development, or `TENON_DICTATION_ENGINE`), checks microphone access, keeps the
  active model in `<userData>/dictation/settings.json`, and downloads models
  (`dictation-models.ts`, `dictation-download.ts`) through `net.fetch` into
  `<userData>/dictation/models/`. A dropped download keeps its `.part` file and
  the next attempt resumes it with a Range request; a cancel removes it. `ipc.ts` exposes
  thin `dictation-*` handlers; the renderer names models by ID only and never
  passes a path or URL. Levels and download progress go back to the requesting
  window (`dictation-level`, `dictation-limit`, `dictation-download-progress`).
- **Settings › Dictation** (`app/src/components/settings-v2/dictation.tsx`) lists
  Whisper Small, Whisper Turbo, Parakeet V3, Parakeet Ultra and Cohere
  Transcribe, downloads with progress, Cancel
  and a short failure reason, picks
  the active model, and credits Handy by CJ Pais. Licences are in
  `THIRD_PARTY_NOTICES.md`; build steps in
  [release operations](../release-operations.md#dictation-engine-rust). Its
  **Microphone** card (`dictation-microphone.tsx`) lists input devices from the
  engine, saves the chosen device id in `<userData>/dictation/settings.json`
  beside the active model, runs a live level test with Test microphone/Stop
  test, and offers Check again, Open settings or Reset microphone with the
  status line for no microphone, denied access or a stuck engine. The composer
  wears one strip above it (`dictation-strip.tsx`) only when it must: device
  lost (warning, with a Settings link), device back (status, with Dismiss) or
  dictation stuck (warning, with Reset microphone).

## Spoken voice

`desktop/src/main/speech-service.ts` downloads and runs Juniper, the voice the
Command Centre speaks with: the Phonon `ptts` engine (0.10.2, about 8 MB), its
31M-parameter English model and one voice file, 73 MB in all, kept in
`<userData>/speech/<version>/`. `speech-assets.ts` pins every file. The installer
doesn't include them; turning on "Speak to me" (the speaker button in the Ctrl+J
bar or Settings › Command Centre) downloads them. `speech.ts` runs one process per
sentence and returns the WAV bytes; the renderer (`command-centre/voice.ts`) plays
sentence by sentence through `AudioContext` while the next one is made.

Listening reuses [local dictation](#local-dictation). `endpointer.ts` decides from
the level events when the user has finished: 1.4 s after speech stops, or 8 s
without any. `command-voice.ts` holds the one voice state the bar, the message and
the corner card show. The Live pill (`live-pill.tsx`) in the Ctrl+J bar and in
Command Centre threads turns the spoken conversation on or off (`live`, off until
the user turns it on); off leaves an ordinary chat box, and questions the Command
Centre brings up are still read aloud.

**While Live is on, the microphone stays open.**

- **Why the renderer captures.** Tenon must hear the user over its own voice, and
  the engine's microphone has no echo cancellation. `microphone.ts` opens Chromium's
  echo-cancelled capture (asking for `echoCancellation: "all"`, which also takes out
  other programs' sound where the system supports it) and hands on 30 ms chunks of
  16 kHz mono. It works the same way on Windows and macOS.
- **One utterance.** `live-ear.ts` keeps the last 1.2 s in memory. When a voice
  rises over the room for about 180 ms (270 ms, and louder, while Tenon speaks) it
  starts an engine recording with `fed`, sends the kept audio and what follows
  (`dictation-feed`, engine request `audio`), and ends it after 1.4 s of silence.
  The engine never opens the microphone for these. With a saved voiceprint, only the
  user's words are written down. Other programs are not lowered.
- **Cutting in.** Speech over a reply stops the voice at once. If words come out,
  they are the next message, and the agent takes them at its next safe point
  (`steer`). A cough or Tenon's own echo (`isEcho`) makes the reply carry on from the
  sentence it was in; after two such false stops the rest of that reply only stops
  for real words. "Stop", "be quiet" and the like just end the reply.
- **Words on screen.** `partial` events (every 0.45 s, or as long as the last one took
  on a slow computer) show above the slit, in the bar and in the corner card. They
  also run after "Hey Tenon", without the name.
- **When it pauses.** `live-listening.tsx` checks every 5 s (`reach-idle` and
  `reach-microphone-free`) and closes the microphone while the screen is locked,
  the user is away (idle for 300 s or more) or another program uses it. The mic
  button and teaching Tenon your voice take over at once. `openLive` refuses to
  open while the user is away, and `live-ear.ts` drops an utterance that finishes
  after they went away. A Web Lock (`tenon-live-microphone`) keeps it to one
  window, the one last in front. On macOS the "other program" check can't tell
  Tenon's open microphone from another's, so it only runs before opening.
- **Not meant for Tenon.** The agent answers `[quiet]` to words clearly meant for
  someone else, which shows and says nothing.

It runs on Windows 10 and later (x64) and macOS 15 and later (Apple silicon and
Intel). Elsewhere, including the web build, Settings says so and the system's own
voice is used.

## Hey Tenon

With "Listen for "Hey Tenon"" on (`wake`, off by default), the user can start
talking at any time. It is Windows x64 only for now; elsewhere Settings says so
and offers the shortcut.

- **Hearing the name.** `dictation/src/wake.rs` runs a small keyword spotter
  (`sherpa-onnx`) over the microphone with a 10 s rolling buffer. The spotter is
  sensitive to loudness, so `Leveller` (`audio.rs`) first raises a quiet
  microphone up to 15 times, ignoring sounds under about 90 ms such as a key
  press. It is set loose on purpose: when it fires, the active dictation model
  must write a form of "Hey Tenon" from the last 3 s before the engine sends
  `woke`; otherwise it sends `not_the_name`. With room noise the models often
  misspell the name ("Hey, Tana.", "810 on."), so `confirmed_name` also takes a
  near spelling, with or without a request after it, but only when the spotter
  itself heard the name rather than one of the similar names it also listens for
  (`RIVALS`: "Hey Tina", "Hey Tony", "Hey tenant"). "Tanner" and "tenant" with
  words after them are never the name. If the 3 s don't give the name, the last
  1.6 s are written once more. "Hey Tanner" on its own can still wake it. The same
  recording then carries on, so words spoken in the same breath are kept if they
  are about as loud as the name; the name is cut from the final text. The question
  itself may be much softer (about 15 dB): `endpointer.ts` counts anything above a
  tenth of the name's loudness, between 0.0005 and 0.008 rms (0.0015 when no name
  has been heard yet; later turns reuse the last name's loudness). The log
  keeps each recording's length, loudest level and share of other voices, no words.
- **Other sound.** While a spoken turn outside Live is recorded and something is playing,
  `duck.rs` holds a silent call stream open, so Windows lowers other programs
  (its own call setting, 80% by default) and restores them when the stream
  closes, also after a crash. Tenon's own voice is lowered too, so the prompt
  waits 0.9 s (`SOUND_RETURNS_MS`). It does nothing on macOS or for the ordinary
  mic button.
- **Whose voice.** "Only answer to my voice" in Settings records five phrases
  (`learn`). `voice.rs` turns each into a voiceprint with a speaker model
  (28 MB, pinned in `voice-print.ts`, kept in `<userData>/wake/`); main averages
  them (`owner-voice.ts`), saves the result encrypted as `voice.enc` and gives it
  to each engine it starts (`voice`). With one saved, the name must match it
  (`not_the_owner` otherwise), `level` events carry `other` while someone else is
  talking so the turn can end, and only the part of the recording in the user's
  voice is written down. Less than 0.4 s of speech can't be judged and is kept.
  The mic button ignores all of this.
- **When it listens.** `desktop/src/main/wake.ts` checks every 5 s: it waits only
  while the switch is on, the engine is free, no other app uses the microphone,
  the screen is unlocked and the user is not away (idle under 300 s). Pressing
  the mic takes over at once, and waiting resumes afterwards. A failure is retried
  after a minute.
- **Service.** `wake-service.ts` downloads the model (18 MB archive pinned in
  `wake-assets.ts`, 5 MB kept in `<userData>/wake/`) and owns `wake-status`,
  `wake-set` and the `wake-voice-*` handlers. `wake-heard` goes only to the window that turned it on.
- **Turning Live on.** "Hey Tenon" is for when Live is off. It turns Live on, so the
  conversation carries on without the name, and the spotter stops while Live has the
  microphone. If nobody says anything for 8 s after the prompt, Live goes off again.
- **Conversation.** `CommandReach` opens the Ctrl+J bar when Tenon is in front,
  shows the corner card over an uncovered screen, and draws nothing over a full
  screen. `command-voice.ts` (`converse`) sends what follows the name. After one
  second of silence, counted from the end of the name, it asks "Yes? What do you
  need?" and listens again. While the user is away (idle for 300 s or more) it
  sends nothing and cancels a wake recording, and it does not listen again for a
  question back or carry the conversation on.
- **While it works.** `spoken-turn.ts` follows the turn. Text the agent writes
  before a tool call ("Checking your projects now.") is spoken straight away, one
  sentence at most, and only what comes after the last tool call is read as the
  answer. If nothing has been written after 9 seconds, Tenon says "Okay, let me
  check." The agent's instructions (`tenon/src/agents/command-agent.md`) ask for
  that short line and forbid repeating the request back.

## Harness sync

Settings › Instructions and the top of Settings › Skills write one set of global
instructions and skills into every coding harness on this computer, and keep
computers the same through one `harness-sync.json` file in a Google Drive for
desktop folder. It is the [Harness Sync](https://github.com/ToRRIIDeR97/Harness-Sync)
app's behaviour rebuilt inside Tenon: the same file format (version 5), so the
standalone app can keep running on other computers.

![Harness sync: Settings pages call the preload API; the harness-sync module in Electron main reads and writes the Drive sync file, each harness's instructions file and skills folder, and its own state and backups](../diagrams/harness-sync.svg)

- **Harnesses and files.** `desktop/src/main/harness-sync/tools.ts` knows six
  harnesses and where each keeps its global files. The skills folder is
  `skills/` beside the instructions file, except Antigravity's.

  | Harness | Instructions | Overrides |
  | --- | --- | --- |
  | Tenon | `<config>/tenon-workbench/AGENTS.md` | `XDG_CONFIG_HOME` |
  | Claude Code | `~/.claude/CLAUDE.md` | `CLAUDE_CONFIG_DIR` |
  | Codex | `~/.codex/AGENTS.md` | `CODEX_HOME` |
  | OpenCode | `<config>/opencode/AGENTS.md` | `XDG_CONFIG_HOME` |
  | Antigravity | `~/.gemini/GEMINI.md` (skills in `~/.gemini/antigravity/skills`) | |
  | Command Code | `~/.commandcode/AGENTS.md` | |

  `<config>` is `XDG_CONFIG_HOME` or `~/.config` on macOS and Windows alike, as
  `xdg-basedir` resolves it for Tenon's own agent (`core/src/global.ts`). `~` is
  the home folder (`%USERPROFILE%` on Windows). Relative overrides are ignored.
  A harness counts as installed when its config folder exists or its command is
  on PATH (`claude`, `codex`, `opencode`, `agy`, `commandcode`, with `.exe`,
  `.cmd`, `.bat` and `.ps1` tried on Windows); Tenon always is. Paths are built
  with `path.win32` or `path.posix`, and the tests check both.
- **Sync file.** `document.ts` parses, migrates (versions 3 and 4), validates
  and saves the file: a save rereads it and refuses when the revision moved,
  then writes revision + 1 through a temporary sibling and rename. Tools absent
  from `tools` use the shared preset. Tenon's own preset is stored under a
  top-level `tenon` key, because the standalone app refuses unknown tool IDs
  but ignores unknown top-level keys; when the standalone app saves, it drops
  that key and Tenon falls back to the shared preset. Drive conflict copies
  (`harness-sync (1).json`) are reported, never merged.
- **Applying.** `apply.ts` renders each harness's preset (Shared, Shared +
  extra, Own, Off) and replaces a differing file atomically. `skills.ts` makes
  each wanted skill folder identical to the library copy, backs up a copy it
  did not write under `backups/<harness>/<skill>/` first (five kept), removes
  copies it wrote when a skill leaves a harness's set, and finds outside edits
  that are safe to upload (the sync file has not moved since, and every edited
  copy on this computer agrees). Automatic applies leave files and skills
  edited outside Tenon alone; Sync now, Save and joining replace them.
- **Background check.** `service.ts` runs every read-modify-write through one
  queue. While Tenon is open it checks the sync file's size and modified time
  every 5 seconds, rereads it at least once a minute, and applies it when its
  hash changes. Once a minute it uploads safe skill edits that two checks in a
  row found unchanged, after backing up the file's previous version under
  `backups/library/`. A change applied from another computer reaches every
  window as `harness-sync-changed`; `HarnessSyncNotifier` shows a toast.
- **State.** `<userData>/harness-sync/state.json` holds the sync file path, the
  computer name, and the hashes Tenon last wrote or confirmed per harness file
  and per skill copy; an unreadable file is renamed aside and reported. Nothing
  here is synced. Development builds accept `TENON_HARNESS_SYNC_SANDBOX=<folder>`
  so harness files and app data stay under that folder.
- **Following the Harness Sync app.** When the standalone app is installed on
  this computer (`harness-sync/standalone.ts`: its data folder
  `app.harnesssync.desktop` exists in `%LOCALAPPDATA%` on Windows or
  `~/Library/Application Support` on macOS, or its install does:
  `<LocalAppData or Program Files>\Harness Sync\harness-sync.exe`,
  `/Applications/Harness Sync.app`), Tenon uses that folder's `state.json` and
  `backups/` instead of its own. Both apps then share one sync file
  connection, computer name and set of applied hashes, so connecting,
  disconnecting or renaming in either app changes both. At startup, if the
  app has no sync file and Tenon does, Tenon copies its state there first
  (`adoptState`). The computer name falls back to `COMPUTERNAME` or
  `HOSTNAME`, as the app's does. Once a minute Tenon checks whether the app is
  running (`tasklist` on Windows, `pgrep` on macOS); while it is, Tenon's
  background check and automatic skill upload are paused and the app does that
  work. Sync now, Save and joining still run in Tenon. Settings › Instructions
  says which app is applying changes. The choice is made when Tenon starts.
- **IPC.** `harness-sync-service.ts` creates the service with native dialogs;
  `ipc.ts` exposes thin `harness-sync-*` handlers that settle as `{ value }` or
  `{ error }`. The renderer passes harness IDs, presets, skill names and a
  computer name, all validated in main (`parsePresets`); sync files are chosen
  only in native dialogs. Types are in `app/src/harness-sync/types.ts`.
- **UI.** `settings-v2/instructions.tsx` (status and Sync now, sync file and
  computer, make this computer the main one, shared text, a folding row per
  harness with its mode, extra text and a preview) and
  `settings-v2/harness-sync-skills.tsx` (shared set, per-harness skill mode and
  extras, Share for skills found on this computer, Use this version for edited
  copies). Each tab saves only its own part of the presets
  (`harness-sync-model.ts`). The web build has no `harnessSync` platform, so
  both stay hidden there.

## Remote access

`@tenon/core/remote-access` (`core/src/remote-access.ts` and
`remote-access/`) lets a phone pair with this computer and call its server
with its own revocable token, held to a companion scope. The server listens on
loopback only; phones reach it through the desktop's second listener (below).
Security detail and the full scope table are in the
[threat model](../security/threat-model.md#remote-access).

![Pairing sequence: the owner makes a code, the phone trades it for a token, then uses the token in a header and a ticket for event streams](../diagrams/remote-pairing.svg)

- **Registry.** `RemoteAccess.registry({ file, now })` returns `pairingCode`,
  `pair`, `authenticate`, `devices` and `revoke` (`remote-access/registry.ts`).
  Pairing codes live in memory; devices live in `remote-devices.json` in the
  data folder (`remote-access/file.ts`: SHA-256 of each token, temp file and
  rename, `0600` or an `icacls` access list for the current user, a broken
  file renamed aside). File operations run one at a time per registry. The
  registry keeps the last list it read with the file's inode, size and
  modification time, and reads the file again only when a `stat` shows any of
  them changed, so every phone request and the five-second revocation check of
  each open stream cost a `stat` instead of a read and decode. `pair` rejects with a `PairError` whose `code` is
  `bad_code`, `expired`, `locked` or `invalid_name`.
- **Scope.** `RemoteAccess.allows({ method, path })` and the two tables it
  reads, `allowed` and `denied` (`remote-access/scope.ts`), cover both route
  sets. The most specific matching row decides and anything unmatched is
  denied. `allowsRoute` checks a registered route pattern exactly, and
  `opensStream` names the four event-stream routes that take a stream ticket.
- **Service.** `RemoteAccessService` (`remote-access/service.ts`) holds one
  registry on `Global.Path.data/remote-devices.json`, the stream tickets
  (`remote-access/limits.ts`, one minute, single use) and the pairing limiter
  (ten a minute per address). It is a global node in both the instance app
  (`httpapi/server.ts`) and the standalone `/api` routes (`server/src/routes.ts`).
- **Enforcement.** `server/src/middleware/remote-device.ts` reads
  `Authorization: Bearer`, authenticates through the service and checks the
  raw request path with `allows` and the matched endpoint with `allowsRoute`.
  The `/api` middleware (`server/src/middleware/authorization.ts`), the
  instance and terminal-connect middlewares and the router middleware for
  `/doc` and the UI
  (`tenon/src/server/routes/instance/httpapi/middleware/authorization.ts`) all
  call it first: 401 for an unknown token, 403 outside the scope, otherwise the
  handler. Without a Bearer header the password path is unchanged, plus a
  `?ticket=` stream ticket on the event-stream routes. A streamed response to
  a device is wrapped by `endWhenRevoked`, which checks the registry every
  five seconds and ends the stream once the device is gone.
- **Routes.** `POST /remote/pair` (`httpapi/groups/remote.ts`, its own
  `RemotePairApi` with no authorization middleware, mounted beside the root
  routes and kept out of `TenonHttpApi` so it does not appear in the legacy
  SDK). `POST /api/remote/pairing-code`, `GET /api/remote/devices`,
  `DELETE /api/remote/devices/:id` and `POST /api/remote/stream-ticket`
  (`protocol/src/groups/remote.ts`, `server/src/handlers/remote.ts`, in the
  generated client). The first three are owner-only through the denied list.
- **Tests.** `core/test/remote-access/` (codes, devices, file, tickets,
  limiter, path tricks, the threat model table),
  `tenon/test/server/remote-access-scope.test.ts` (every registered route is
  in exactly one list), `remote-access-authorization.test.ts` (middleware
  behaviour, raw-socket path tricks) and `remote-access-app.test.ts` (the real
  server: pairing, revoking, an open stream ending after revocation, stream
  tickets, 403 on every denied route, the 429 limit).
- **Second listener** (`desktop/src/main/remote-access/`). `createRemoteAccess`
  (`controller.ts`) keeps `{ enabled, address, port }` in the `tenon.remote-access`
  store, offers `lanAddresses(os.networkInterfaces())` (`addresses.ts`:
  non-internal, IPv4 first, no link-local IPv6) and starts
  `startRemoteListener` (`listener.ts`) once the server is ready, pointed at the
  loopback server's URL. The listener is a reverse proxy that forwards only
  bearer requests, `POST /remote/pair` and ticketed `GET`s, streams bodies both
  ways, refuses `Basic`, `auth_token` and socket upgrades, and answers CORS for
  the Capacitor origins. IPC `remote-access-status` and
  `remote-access-configure` only call the controller.
- **Settings › Servers › Phone access** (`app/src/components/settings-v2/phone-access.tsx`,
  `remote-access-model.ts`): the switch, address and port, the plain-HTTP and
  firewall warning, Pair a phone (the code from `POST /api/remote/pairing-code`
  as text and as a QR code of `tenon://pair?server=…&code=…`, drawn as SVG from
  `qrcode-generator`) and the paired devices with last seen and Revoke, through
  the owner's password. Windows asks through Defender Firewall and macOS
  through its application firewall the first time the listener binds a LAN
  address. Tests: `desktop/src/main/remote-access/{acceptance,controller}.test.ts`,
  `listener.node-test.ts` (raw sockets under Node, the runtime Electron
  uses), `app/src/components/settings-v2/remote-access-{model,qr}.test.ts`.

![Second listener: a phone on the LAN calls the desktop's listener with its device token; the listener forwards bearer requests, pairing and ticketed streams to the loopback server and refuses passwords and sockets; the server authenticates the device and applies the companion scope](../diagrams/remote-listener.svg)

### Mobile companion

`tenon/packages/mobile` (`@tenon/mobile`) is the phone app: the same renderer
(`@tenon/app`, built with the app's Vite plugin into `dist/`) in a Capacitor 6
shell, `dev.tenon.companion`, for Android and iOS
([README](../../tenon/packages/mobile/README.md)).

![Mobile companion: the Capacitor app pairs with the desktop's second listener, keeps the device token in the phone's secure store, and runs the renderer against the computer with a bearer token on every request](../diagrams/mobile-companion.svg)

- **Pairing screen** (`src/pairing-screen.tsx`, logic in `src/companion.ts`):
  address and code typed in, a `tenon://pair?…` link pasted, or the QR code
  scanned with the camera where the web view has `BarcodeDetector` (Android's
  Chromium web view does). `normalizeServer` adds `http://` and port 47100 to a
  bare address; `pairDevice` posts `{ code, name }` to `/remote/pair`.
- **Session** (`companionSession` over `src/secure-store.ts`): one JSON entry
  (URL, device ID, name, token) in the native `SecureStore` plugin, an Android
  Keystore AES-GCM key sealing app-private preferences
  (`android/…/SecureStorePlugin.java`) or the iOS Keychain, this device only
  (`ios/App/App/SecureStorePlugin.swift`, registered by
  `TenonViewController.swift`). In a browser (development only) it falls back
  to `sessionStorage`.
- **Connected** (`src/entry.tsx`): `bearerFetch` replaces `fetch` so every
  request to the paired origin carries `Authorization: Bearer <token>` (never
  `/remote/pair`; an `auth_token` query is dropped); `AppInterface` runs with
  that computer as its only server. On first connection the folders of the
  computer's recent threads (`GET /api/session`, allowed for devices; `/path`
  and `/project` are not) seed the renderer's workspace list. The platform's
  `companion` field adds Settings › Servers › This phone with Sign out.
- **Transport.** Android serves the app from `http://localhost`
  (`androidScheme: "http"`, `cleartext: true`), which the listener's CORS list
  allows; the listener drops that `Origin` before forwarding, since the server
  only accepts its own renderer's origin. The web view must have the APIs the
  renderer uses (Chromium 124 on the API 35 emulator; `URL.parse`, from 126, is
  not used in phone-facing code).
- **Platforms.** Android was built (`gradlew assembleDebug`, JDK 17, SDK 35) and
  run on the `tenon_api35` emulator. iOS was generated and edited by hand and
  never built (no Mac): local networking and camera use are declared in
  `Info.plist`; whether WebKit allows plain-HTTP `fetch` from
  `capacitor://localhost` is the first thing to check on a Mac.
- **Tests.** `mobile/src/companion.test.ts`, `session.test.ts`,
  `workspaces.test.ts`; `desktop/src/main/remote-access/listener-origin.test.ts`.

## Thread sync

`@tenon/core/thread-sync` (`core/src/thread-sync.ts` and `thread-sync/`) moves
one thread's event log between computers through a store, sealed on the
computer before it leaves. For one person's own computers the store is a
folder in their Google Drive. The engine below does the moving; the
[manager](#thread-sync-manager) puts it in the server with settings, routes,
a push after each turn and "Continue here"; the [desktop half](#thread-sync-in-the-desktop-app)
signs in to Google Drive, keeps the key and token, and adds Settings › Sync.

![Thread sync engine: the owning computer's engine reads a thread's event log, seals new events and writes a segment and an encrypted manifest to a folder store or a Google Drive folder with conditional writes; another computer's engine opens them, checks its own log, replays the missing events and can take the thread over](../diagrams/thread-sync.svg)

- **Key.** `generateKey` makes 32 random bytes; the phrase is the key and a
  4-byte SHA-256 check as hex groups (`xxxx-xxxx-…`, 18 groups), so a mistyped
  phrase is refused (`invalid_key`). Surrounding white space and upper case
  are accepted.
- **Sealing.** `crypto.ts` uses WebCrypto AES-256-GCM with a fresh 12-byte
  nonce per object. A sealed object is `TSY1`, the nonce, then ciphertext and
  tag. The additional data binds a segment to its session ID and the SHA-256
  of the segment before it (`null` for the first), and the manifest to its
  session ID, so objects open only in their thread and in order. A segment
  holds a non-empty run of consecutive events of one thread.
- **Store layout.** Everything is under `threads/<sessionID>/`:
  `manifest` (sealed JSON: owner machine ID and name, head sequence,
  `updatedAt`, title, directory, project ID and worktree, and the ordered
  list of segment names, hashes and ranges) and one
  `segment-<first>-<last>-<sha256>` per push (sequence numbers padded to 12
  digits). Names carry only the session ID, sequence numbers and a hash.
- **Stores.** `Store` is `get`, `put` (with `ifGeneration`: `null` for "must
  not exist", a generation for "unchanged since read"), `list` and `remove`.
  Names are `/`-separated parts of `A-Z a-z 0-9 . _ -`, never `.` or `..`;
  anything else is `invalid_name` before any I/O. `folderStore` keeps each
  object at `<folder>/<name>` as a 32-character random generation followed by
  the bytes, writes through a temporary file and rename under a per-name lock
  file in `<folder>/~tenon/` (`~` is outside the name alphabet, so it never
  collides), and works the same on Windows and macOS because paths are built
  from the validated parts with `path.join`. `driveStore` is described
  [below](#google-drive-store).
- **Push.** Only the manifest's owner pushes (`not_owner` otherwise); the
  first push makes this machine the owner. It seals the local events after
  the stored head into one segment, writes it with `ifGeneration: null`, then
  writes the new manifest with the generation it read, so two computers never
  interleave segments. If the manifest write fails, push re-reads the
  manifest. If the re-read lists the new segment, the write landed: push
  succeeds and sets the local owner to whichever owner that manifest names.
  Otherwise push fails with the original error, and it removes its segment
  only when the store definitely refused the write (`conflict`). After any
  other failure (`unavailable`, a timeout, a failed re-read) the segment
  stays whatever the re-read showed, because the write may still land
  later; an orphan is harmless and a listed segment that is missing is not.
  A segment name that already holds the same bytes is accepted. A takeover
  whose manifest write fails succeeds only if the re-read shows this machine
  as owner at the same head; it writes no segment, so it removes nothing.
  Up to date is `{ uploaded: 0 }` with no store write.
- **Pull.** Reads and opens the manifest and every segment, checks hashes and
  ranges, then compares each local event with the stored one at the same
  sequence (ID, type, data). Any difference is `diverged` before anything
  local changes. Otherwise it inserts the project row if it is missing and
  replays the missing events through `EventV2.replayAll`, so the session,
  messages and inputs are projected as in the sending database. A pull is
  all or nothing. First every missing event is checked: its type must be in
  the durable event manifest, its data must decode with that event's schema
  and name this thread. Then the project-row insert, the whole replay and
  the owner claim run in one `BEGIN IMMEDIATE` transaction; the per-event
  transactions inside `EventV2.replay` nest as savepoints (the SQLite client
  is built with `releaseSavepoint`), so a replay that fails partway rolls
  everything back. `replayAll` itself (also used by the sync route) writes its
  whole batch in one transaction, all or nothing, and publishes only after it
  commits. Either failure is `unsupported`: no event of that pull
  stays, a project row it created is gone, and the local owner is unchanged.
  `diverged` means only that a local event differs from the stored one at
  the same sequence. Before reading segments, the
  manifest's directory and project worktree are checked with `canHold`
  (`thread-sync/local-path.ts`: `path.win32.isAbsolute` on Windows,
  `path.posix.isAbsolute` elsewhere); a folder this system cannot hold, such
  as a Windows drive path on macOS, fails `pull` and `takeOver` with
  `foreign_path` and changes nothing. A macOS path is accepted on Windows,
  where the database stores it as is. A pull from a stored copy whose head
  is behind this computer's log applies nothing and leaves the local owner
  as it was.
- **Ownership.** The manifest is the authority. `event_sequence.owner_id` on
  each computer records the owner it last saw: push sets it to this machine
  (after a lost reply, to whichever owner the re-read manifest names),
  takeover to this machine, and pull to the manifest's owner unless the
  stored copy is behind this computer's log, when it is left as it was.
  Replay skips events for a row whose owner differs from the one passed in,
  so pull passes the row's current owner and claims the manifest owner in
  the same transaction once the replay succeeds. Local prompts
  publish without an owner check, so a pulled thread can be prompted at
  once; pushing it still needs `takeOver`, which pulls to the head and
  rewrites the manifest with this machine as owner under the generation it
  read (`conflict` if someone pushed in between; a no-op for the owner).
- **List and remove.** `list` opens every `threads/*/manifest`, newest
  `updatedAt` (the last push that uploaded events) first. `remove` deletes
  the stored copy only, manifest first, and is `not_owner` for others.
- **Compare.** `compare(sessionID)` reads the stored thread and this
  computer's log and answers `absent`, `behind`, `current`, `ahead` or
  `diverged` without changing either.
- **Errors.** `ThreadSync.SyncError` has a `code`: `invalid_key`,
  `invalid_segment`, `unreadable`, `invalid_name`, `conflict`,
  `unauthorized`, `unavailable`, `not_found`, `not_owner`, `diverged`,
  `foreign_path`, `unsupported`, and the manager's `not_ready`. Store
  and segment functions reject with it, `keyFromPhrase` throws it, and engine
  effects fail with it in the error channel.
- **Known limits.**
  - Files an event only points to (the tool-output store, image blobs) are
    not synced.
  - Child threads (subagents) are separate threads and are not pushed with
    their parent.
  - A pull downloads and opens the whole stored thread each time, so it can
    compare every local event; its cost grows with the thread.
  - `folderStore` on Windows (and on case-insensitive macOS volumes) maps
    names that differ only in case to one file. The engine's names are
    case-stable, so only other writers to the folder can collide.
  - A thread whose folder this system cannot hold is `foreign_path`, also
    for "Continue here": a thread started on Windows cannot be continued on
    macOS yet ([deferred work](../deferred-work.md)).
  - Someone who can write to the store without the key can delete objects or
    put back an older genuine manifest, handing the lock back to a previous
    owner; two computers can then continue from the same point, which the
    engine reports later as `diverged`, and each keeps its own copy.
  - Google Drive's conditional write is emulated; its limit is in
    [Google Drive store](#google-drive-store).

  Tests: `core/test/thread-sync/`.

### Google Drive store

`ThreadSync.driveStore({ token, endpoint?, folder? })`
(`core/src/thread-sync/drive.ts`) keeps the `Store` contract on the Drive v3
REST API with plain `fetch` and `Authorization: Bearer` from `token()` on
every request. The token needs only `https://www.googleapis.com/auth/drive.file`,
which lets Tenon see the files and folders it made and nothing else in the
person's Drive. Every computer signs in with the same OAuth client (the
user's own, entered in Settings › Sync) and the same Google account; the
documentation ties `drive.file` access to the user and the app, not to a
device, which is what lets a second computer see the first one's files (not
yet confirmed with a real account: [manual test](../records/thread-sync-manual-test.md)). Cloud
Storage was the first plan and is gone: the person uses their own Drive.

![Google Drive store: each store name is a chain of immutable Drive file versions linked by parent IDs in appProperties; a write lists the versions, checks the condition against the winner, creates a child version, lists again and succeeds only if its version is the winner, then removes superseded versions](../diagrams/thread-sync-drive.svg)

- **Folder.** A folder in My Drive, by default "Tenon Workbench Threads"
  (`ThreadSync.DRIVE_FOLDER`; the manager's optional `driveFolder` setting
  names it), marked with the private property `tenonSync = folder-v1`. It is
  made by the first write, never by a read, in the root of My Drive. Writes go
  to the marked folder with that name, else the first created, then the
  lowest ID. Reads do not depend on the folder: they find every Tenon file
  anywhere in My Drive that is not in the bin, so a renamed or moved folder or
  file keeps working and two computers that each made a folder never split
  the data. A folder in the bin hides everything in it (Drive reports its
  files as trashed); the next write makes a new folder. Tenon never deletes a
  folder.
- **Versions.** Drive names are not unique and Drive has no write
  precondition, so one store name is a set of immutable files ("versions"),
  each created with a multipart upload and never changed. Their private
  `appProperties` carry `tenonSync = v1`, `dir` (the name without its last
  part, `.` for none), `base` (the last part), `parent` (the version this one
  replaces, `-` for none), `writer` (32 random hex characters per call) and
  `sha256` of the content. A property's key and value take at most 124
  bytes, so `dir` and `base` are at most 100 characters each (`invalid_name`
  otherwise). The visible name is `Tenon sync - threads - <sessionID> - manifest`
  (or `- segment-…`): recognisable, with no title, path or computer name, and
  never read back.
- **Winner.** Of the versions that are visible and not in the bin, a root has
  no visible parent. The winner is found from the root created first (Drive's
  `createdTime`, then file ID) by following, at each step, the child created
  first. Its file ID is the generation.
- **Write.** `put` lists the name's versions, checks `ifGeneration` against
  the winner (`conflict` before writing anything), creates a version whose
  `parent` is the winner, and lists again. If its `writer` is not visible yet
  it lists again after 150, 300 and 600 ms, then answers `unavailable`. It
  succeeds only if the winner carries its `writer`; otherwise it deletes its
  own versions and answers `conflict`. A lost or unreadable reply to the
  create is not an error by itself: the call finds its version by `writer`.
  A create retried after a lost reply makes a second copy with the same
  `writer`; the earlier one wins either way. `put` without `ifGeneration` is
  conditional on the current winner and starts again after a lost race, up
  to five times.
- **Cleanup.** After a successful write the store deletes the superseded
  versions: first those off the path from the first root to the winner, then
  the path from the root down, never the winner. It stops at the first
  failure and never fails the write. `remove` deletes every version the same
  way, the winner last.
- **Guarantees, and their limit.** Assuming a listing made after a create
  returned shows every version created before it, a write that lost is never
  reported as a success, a reported success stays the winner until a write
  conditioned on it replaces it, `conflict` is definite (so the engine may
  remove its segment), a write that lands late loses, and cleanup never
  removes the winner. Drive does not document that freshness. If a listing
  misses an earlier version, two writes of one thread can both succeed; that
  needs two computers writing the same thread within seconds (a takeover
  racing a push), and the engine then reports `diverged` and each computer
  keeps its copy. `get` and `list` can be behind for the same reason; the
  next conditional write then fails with `conflict`.
- **Reading.** `get` downloads the winner (`alt=media`) and compares its
  SHA-256 with the version's `sha256`: a file whose content was edited or
  replaced in Drive is `unreadable`. A 404 on the download (the version was
  superseded and removed) lists again, at most three times. `list` reads
  every Tenon version once (`pageSize=1000`) and answers each name's winner.
- **Requests and errors.** Listings use `spaces=drive`, `corpora=user`, a
  `q` with the property marker and `trashed = false`, and follow
  `nextPageToken`. 401 is `unauthorized`; 403 `rateLimitExceeded` or
  `userRateLimitExceeded`, 429, 5xx and network failures are retried up to
  four times with backoff within two seconds per request, then
  `unavailable`; 403 `storageQuotaExceeded` is `unavailable`; any other 403
  is `unauthorized`. No request waits longer than 15 seconds
  (`limitedDriveStore` sets it lower in tests); the time `token()` takes
  counts inside both limits. A listing that cannot be parsed, says
  `incompleteSearch`, repeats a page token or runs past 1,000 pages is
  `unavailable`. No request uses `PATCH`, `PUT` or `appDataFolder`.
- **Cost.** A write is two listings and one create, plus deletes; `list`
  reads every Tenon file in the Drive. That suits one person's threads.

  Tests: `core/test/thread-sync/drive-acceptance.test.ts` with the fake Drive
  in `drive-fake.ts` (holds, lost replies, stale listings, paging, malformed
  bodies, the person's own edits), `store.test.ts`, and the engine cases of
  `acceptance.test.ts` and `engine.test.ts`, which run on both stores.

### Thread sync manager

`ThreadSync.manager` (`core/src/thread-sync/manager.ts`) is what the server
uses. `ThreadSync.node` (`thread-sync/service.ts`) builds one per server from
the database, the event bus, `ProjectV2` and the Tenon config folder; both
`@tenon/server`'s routes and the app server (`tenon/src/server/routes/instance/httpapi/server.ts`)
include it.

![Thread sync manager: clients call /api/thread-sync in the local server; the manager keeps thread-sync.json without secrets, asks the desktop for the key and token over the loopback bridge, pushes a thread on session.idle through the engine, and points a continued thread's session row at a folder on this computer](../diagrams/thread-sync-manager.svg)

- **Settings file.** `thread-sync.json` in the Tenon config folder
  (`Global.config`), created on first use and written through a temporary
  file and a rename (`thread-sync/settings.ts`, mode `0600`). It holds
  `enabled`, an optional `driveFolder` (the Google Drive folder's name),
  `machine` (`id`: the hostname, a dash and six random hex characters, made
  once; `name`: the hostname until changed) and `folders` (session ID to the
  folder chosen on this computer). It never holds the key or a token. A file
  that cannot be parsed is renamed to `thread-sync.json.broken-<ms>` and
  defaults are used, so the computer gets a new machine ID once. A file from
  before Drive, which holds a `bucket`, loads as it is; `bucket` is ignored
  and dropped at the next save.
- **Status and configure.** `status()` never fails; `driveFolder` is the
  saved name or `ThreadSync.DRIVE_FOLDER`, `missing` lists `key` and `store`,
  and `ready` is true only when sync is on and nothing is missing. Nothing
  else needs setting. `configure` checks the Drive folder name (1 to 100
  characters after trimming, no control characters) and the computer name
  (1 to 64 characters after trimming) before saving anything, else
  `invalid_name`.
- **Not ready.** `threads`, `push`, `pull`, `continueHere` and `remove` fail
  with `not_ready` until sync is on and the key and store are present, before
  any store or database access.
- **Stored threads.** `threads()` is the engine's `list` with `mine` (this
  machine owns it), `local` from `compare` and `folder` (the choice on this
  computer, or `null`). It downloads every stored thread to compare it.
- **Push after a turn.** The service follows `session.idle` (published by
  `SessionStatus.set` when a thread goes idle) and calls `settled`. It pushes
  when this computer owns the thread or it is not stored yet; otherwise it
  answers `{ pushed: false, reason }` with the error code or `up_to_date`.
  Store failures (any code except `not_ready`, `not_owner`, `not_found` and
  `invalid_name`) become `status().lastError`; the next successful push
  clears it. `settled` never fails. Operations on one thread run one at a
  time (`KeyedMutex`).
- **Continue here.** `continueHere(sessionID, { directory })` needs an
  absolute folder in this system's form (`canHold`), resolves its project
  first (`ProjectV2.resolve` in the server), takes the thread over (pulling
  first; only records the folder when this computer already owns it), saves
  the choice in `folders`, then sets the local session row's `directory` and
  `project_id` and inserts the project row if it is new. The choice is
  re-applied after every pull, including one that applies nothing, because
  replayed session updates rewrite the row. It is never written to the event
  log, so other computers keep their own folder; the stored manifest's
  `directory` stays the folder of the computer that last pushed. A
  `continueHere` that fails records no folder (a takeover that succeeded
  before a failed settings save stays).
- **Credentials.** In the server, `bridgeCredentials` asks the desktop main
  process over the existing loopback bridge (`TENON_BROWSER_URL` with its
  bearer `TENON_BROWSER_TOKEN`): `POST /sync_key` answers
  `{ text: "{\"key\":\"<base64url of 32 bytes>\"}" }` and `POST /sync_token`
  `{ text: "{\"token\":\"<Google access token>\"}" }`, or `{}` when there is
  none. The token must carry `https://www.googleapis.com/auth/drive.file`.
  The store is `driveStore` with the `driveFolder` name, which asks for a
  token on every request. Both calls are outside `HarnessBrowserTools.TOOLS`,
  so an agent cannot call them. Without the bridge (a plain `tenon serve`),
  the status is `missing: ["key", "store"]`. The desktop answers both calls
  ([below](#thread-sync-in-the-desktop-app)). An unpackaged desktop build may set
  `TENON_THREAD_SYNC_DRIVE_ENDPOINT` to a plain-HTTP loopback address (the Drive
  fake); `bridgeCredentials` ignores any other value, and a packaged build sets it empty.
- **Routes.** `server.threadSync` (`protocol/src/groups/thread-sync.ts`,
  handlers in `server/src/handlers/thread-sync.ts`): `GET /api/thread-sync`
  (status), `PUT /api/thread-sync` (configure), `GET /api/thread-sync/threads`,
  `POST /api/thread-sync/threads/:sessionID/push`, `…/pull`, `…/continue`
  (body `{ directory }`) and `DELETE /api/thread-sync/threads/:sessionID`. A
  `SyncError` answers `{ _tag, code, message }` with 400 (`invalid_name`), 404
  (`not_found`), 409 (`conflict`, `not_owner`, `diverged`), 412
  (`not_ready`), 422 (`unreadable`, `unsupported`, `foreign_path`,
  `invalid_key`, `invalid_segment`) or 502 (`unavailable`, `unauthorized`).
  The generated client exposes them as `threadSync`.

  Tests: `core/test/thread-sync/manager.test.ts` (acceptance),
  `manager-edges.test.ts`, `service.test.ts`, `protocol/test/thread-sync.test.ts`
  and `tenon/test/server/httpapi-thread-sync.test.ts`.

### Thread sync in the desktop app

The desktop main process holds what the server must never store: the Google
Drive sign-in and the sync key (`desktop/src/main/thread-sync/`).

![Thread sync in the desktop app: Settings › Sync calls the desktop over IPC for sign-in and the key and the server over /api/thread-sync; the desktop signs in through the system browser and a loopback listener, keeps secrets with safeStorage and answers the server's sync_key and sync_token bridge calls](../diagrams/thread-sync-desktop.svg)

- **Sign-in** (`oauth.ts`, `googleSignIn`). The installed-app flow: a listener
  on `127.0.0.1` on a free port, the system browser (`shell.openExternal`) on
  Google's authorize page with `scope=https://www.googleapis.com/auth/drive.file`,
  `access_type=offline`, `prompt=consent`, a random `state` and a PKCE S256
  challenge, then the code exchanged at the token endpoint with the verifier,
  the redirect URI and the client ID and secret. A wrong `state` answers 400 and
  keeps waiting; denial, a missing refresh token, a missing `drive.file` grant,
  five minutes without a callback and a cancel each reject with their own code;
  the listener closes on every outcome. The OAuth client (a Google "Desktop
  app" client: ID and secret) is the user's own, entered in Settings › Sync;
  Tenon ships none for Drive. The PKCE and token helpers are shared with the
  Calendar sign-in (`google-calendar-domain.ts`).
- **Credentials** (`service.ts`, `createThreadSyncService`). An electron-store
  file `tenon.thread-sync` in the user data folder holds the client ID in plain
  text and the client secret, the refresh token and the key (base64url) sealed
  with `safeStorage` (DPAPI on Windows, the Keychain on macOS); nothing is
  saved when `safeStorage` is unavailable (or is the Linux `basic_text`
  backend). The access token lives only in memory and is refreshed a minute
  before it expires; concurrent requests share one refresh, a rotated refresh
  token is sealed again, and `invalid_grant` signs out. Saving a different
  client revokes the old sign-in; Sign out revokes the refresh token; the key
  stays until Forget key.
- **Key and phrase** (`phrase.ts`). `createKey` makes 32 random bytes once and
  returns the recovery phrase once (the engine's format: eighteen groups of
  four hex digits, the key and four bytes of its SHA-256); `enterPhrase`
  replaces the stored key with the one a phrase holds. No other call returns the
  key or the phrase.
- **Bridge.** `answerThreadSyncBridge` in `browser.ts` routes the loopback
  bridge's `sync_key` and `sync_token` to the service, which answers the shapes
  the server's `bridgeCredentials` decodes.
- **Settings › Sync** (`app/src/components/settings-v2/sync.tsx`, the model in
  `thread-sync-model.ts`, the `/api/thread-sync` calls in
  `thread-sync-client.ts`). Google Drive (client, Sign in or out), the sync key
  (Create a key with the phrase shown once, a recovery phrase field, Forget
  key), sync (on/off, Drive folder name, this computer's name, the last error)
  and the stored threads with their state; "Continue here" on a thread owned by
  another computer opens the folder picker and posts `/continue`. A line at the
  top names the next step. The web build says sync needs the desktop app.
- **IPC.** `thread-sync-status`, `-set-client`, `-sign-in`, `-cancel-sign-in`,
  `-sign-out`, `-create-key`, `-enter-phrase`, `-forget-key`; each handler only
  calls the service.
- **Platforms.** The same code runs on Windows and macOS: the loopback listener,
  the system browser and `safeStorage` behave alike; the store file sits in the
  user data folder of each (`app.getPath("userData")`: under `%APPDATA%` on
  Windows, `~/Library/Application Support` on macOS). macOS has not been run.
- **Testing.** An unpackaged build reads `TENON_THREAD_SYNC_OAUTH_ENDPOINT` (a
  loopback base URL standing in for Google's `/authorize`, `/token` and
  `/revoke`) and `TENON_THREAD_SYNC_DRIVE_ENDPOINT` (`thread-sync/endpoints.ts`);
  a packaged build ignores both. Tests: `desktop/src/main/thread-sync/acceptance.test.ts`
  (with `fake-google.ts`), `endpoints.test.ts` and
  `app/src/components/settings-v2/thread-sync-model.test.ts`. A real account on
  two computers is still unverified: [manual test](../records/thread-sync-manual-test.md).

## Product entry points and persistence

Below 600px (`utils/phone.ts`, `PHONE_QUERY`) the layout is the phone layout of
[the design guide](../design.md): `SecondBrainSidebar` renders its rail as a
fixed bottom bar with a Threads button whose sheet state is its own (it never
touches the persisted desktop `layout.sidebar.opened`), and `layout-new.tsx`
keeps the page above the bar. The routes are the same on every width; the
specs are `app/e2e/acceptance/phone-layout.spec.ts` and `phone-docks.spec.ts`.

`tenon/packages/app/src/app.tsx` owns routing: `/`, `/projects` (Projects: the vault's page tree and every
Project; `/notes…` redirects there with its query),
`/calendar`, `/command` (Command Centre; `/activity` redirects there), `/routines`, `/usage` (token usage), `/projects/overview` (every Project's
notes and milestones, grouped by `features/second-brain/project-overview.ts`), the draft route
`/new-thread?project=<id>&draftId=<id>` and server-scoped threads at
`/server/<server>/session/<id>`. Old `/workspaces`, `/brain`, `/new-session`
and `/<dir>/session[/<id>]` URLs redirect. Settings, model/provider
selection, file panels, and terminals are shared dialogs or session panels
rather than standalone routes. The
[navigation map](../product/NAVIGATION-MAP-V1.md) describes the sidebar,
routes and shortcuts.

`pages/layout-new.tsx` is the only shell: the titlebar (window chrome, back
and forward) and `components/second-brain-sidebar.tsx` (navigation rail plus
collapsible Projects panel, one 16px card: the left shell). Pages sit on one 16px card built from
`components/page.tsx` (`PageFrame`, `PageHeader`, `PageSection`, and
`PageEmpty` for centred empty states); page titles carry no descriptive subtitle. Shape and motion follow Material 3: radius,
easing and duration tokens (`--v2-radius-*`, `--v2-ease-*`,
`--v2-duration-*`) and the accent-container colors live in
`packages/ui/src/v2/styles/theme.css` and `packages/ui/src/theme/v2/mapping.ts`,
and the v2 components (pill buttons, circular icon buttons) use them.

Each style has one job. The item open in a list is the neutral fill
(`overlay-pressed`, 8px corners, weight 600): sidebar rows, page rows, the
Calendar's schedule and task rows, the settings navigation. Accent container
marks where you are in the app (the navigation rail) and checked or toggle
states (today's day, checkboxes, checked menu items), and primary buttons use
accent. Underlined text tabs are for the sidebar's Group by only; view switches
and filters on a page use the segmented look (`SegmentedControlV2`, the
`TabsV2` pill variant, the thread tab lists that hold only tabs). Page-level
cards are 16px on `bg-layer-01` with an inset muted edge; 12px cards are for
inside the sidebar and side panels. A spinner is `LoaderV2` (900ms, linear) and
a running dot is the `.running-pulse` ring (transform only).

Type uses the named roles in `packages/ui/src/styles/tailwind/utilities.css`
(`type-display` 26px for pages you read, Notes and Project details;
`type-page-title` 20px for the others; `type-toolbar-title` 15px for thread
and panel titles; `type-body-compact` 13px; `type-meta` 12px for helper and
error text). The theme resets Tailwind's defaults, so `font-semibold`,
`font-bold`, `font-normal`, `text-xs` and the default colour palette emit
nothing; use the roles, `[font-weight:N]` and v2 colour tokens.

Motion rules: an element entering uses `--v2-duration-medium` with
`--v2-ease-emphasized-decelerate`; one leaving uses `--v2-duration-short` with
`--v2-ease-emphasized-accelerate`; small state changes (colour, hover) use
`--v2-duration-short` with `--v2-ease-standard`. Every non-trivial motion turns
off under `prefers-reduced-motion`, which shows the end state at once. Tailwind
maps the tokens to `ease-standard`, `ease-emphasized-decelerate` (alias
`ease-emphasized`), `ease-emphasized-accelerate`, `ease-spring`,
`duration-short|medium|long`, a bare `transition*` default of short + standard,
and `animate-enter` (fade and 4px rise) / `animate-exit` (fade)
(`packages/ui/src/styles/tailwind/`). Kobalte overlays (dialogs, tooltips,
popovers) keep their content mounted for an exit only when the `[data-closed]`
rule sets a different `animation-name`, so each has its own exit keyframes;
`context/dialog.tsx` disposes a closed dialog after the short exit. MenuV2 and
SelectV2 menus enter with short + emphasized-decelerate and leave over
`--v2-duration-exit-small` on `--v2-ease-exit`.
Three helpers in `packages/ui/src/v2/components/` cover in-page motion:
`Reveal` (`@tenon/ui/v2/reveal`; `open`, `class`, `onTransitionEnd`)
expands and collapses through grid rows and opacity, keeps its children while
closing and unmounts them once closed (`inert` and `aria-hidden` meanwhile).
Its grid and clip apply only while it moves (`data-phase` `opening` or
`closing`); settled open it is a plain `flow-root` block and closed it is
`display: none`, so a settled `Reveal` adds no layout work to each reflow;
`Presence` (`@tenon/ui/v2/presence`; `when`, `enterClass`, `exitClass`,
`class`) keeps a wrapper `div` mounted through its exit animation with
`solid-presence`, defaulting to `animate-enter` / `animate-exit`; `ViewSwitch`
(`@tenon/ui/v2/view-switch`; `key`, `exit`, `class`) fades the outgoing view out
and the incoming one in when `key` changes, rendering one view at a time; with
`exit={false}` the incoming view replaces the outgoing one at once and fades in.
`@tenon/ui/v2/motion` exposes `prefersReducedMotion()` and
`motionDuration()` for JS that times work against these animations, and
`useSpring` (`@tenon/ui/motion-spring`) jumps to its target under reduced
motion. Hand-rolled popups (not Kobalte) use `animate-menu-enter` /
`animate-menu-exit` (the MenuV2 scale and fade) inside a `Presence`. The pill and
settings `TabsV2` variants slide one selection indicator between tabs; the
normal variant keeps a static underline because its tabs can be dragged.

In the app shell, `pages/layout-new.tsx` fades pages in through a `ViewSwitch`
keyed by section (`pages/page-motion.ts`) with no fade-out, so a rail click
shows the next page at once; `app.tsx` prefetches every page's chunk when the
app is idle. Query-string changes do not fade,
and moving into the thread view (draft or session) swaps at once so its
composer can focus on mount. Project detail, Calendar views and the
connect-provider steps use `ViewSwitch` too, so a field that focuses on mount
uses `utils/focus-when-connected.ts`, which waits for the view to be attached.
Sidebar groups, child threads, settings model groups and Home's "Running now"
expand through `Reveal`; the Projects panel keeps its content while its width
collapses. Calendar and Tasks share `features/second-brain/side-panel.tsx`,
whose grid column eases with the panel and whose panel keeps its last content
(inert) through the exit; Esc closes a peek, while the editor form keeps its own
Escape. Live lists (sidebar threads, running sessions) animate only
rows that join after the first render (`utils/fresh-items.ts`), never the
initial list or a reorder.

The virtualized timeline expands and collapses instantly, as it did before the
motion pass: tool rows, context and tool groups, diff accordions (Kobalte
`Collapsible` and `Accordion` content has no height keyframes), a turn's step
rows, the live steps card and the thinking-to-reasoning-to-text handoff all
reach their final geometry in one frame, and the timeline stays bottom-anchored
through a toggle. The virtualizer measures a row once per change and keeps the
bottom anchor from that measurement, so a row whose height eased over several
frames moved the anchor and the rows below it on every frame (breaking the
`timeline-stability` suite's bottom-anchor, ordering and no-blank contracts),
and grid-row wrappers on every row made each layout pass of a streaming turn
markedly more expensive. Inside a row only transform, opacity and colour
animate (chevrons, hover colours, the count and status labels). Outside the
timeline, a question or permission takes the composer's place as a swap: only one
shows at a time, the incoming one fades and rises in (`animate-enter`) and the dock
area's height eases once from the old content's height to the new
(`session-composer-region.tsx`), so the region never grows past either; the queued and rolled-back docks keep removed rows closing in place with
`createExitList` (`pages/session/composer/exit-list.ts`).

The sidebar's controller (`components/sidebar/sidebar-controller.ts`, provided by
`SidebarControllerProvider` in `pages/layout-new.tsx` so the Command Centre page
shares its thread actions and undo queue) reads
`GET /second-brain/project-threads`, loads each expanded Project's threads
(and General's, when expanded) with
`serverSync().project.loadSessions(threadDirectory)` (kept live by
`session.created/updated/deleted` events; collapsed groups make no request),
adds the recent-session index for
threads outside any Project folder, and groups them with
`features/second-brain/sidebar-threads.ts` into Projects (the deepest Project
folder holding the thread) and General (the rest of the workspace folder).
Threads outside the selected workspace and its Project folders are left out.
`features/second-brain/sidebar-grouping.ts` (pure) turns those groups into the
cards of the **Group by** switch, which is saved with the rest of the sidebar's
window state (`grouping` in the `sidebar` key; an unknown value reads as
Project). Project mode has a card per Project and one for General. Attention
has Needs you, Running and Other threads, and Recent has Today, Yesterday and
Earlier by local calendar day; both leave out empty cards and list what the
groups already hold, newest first. A thread's state comes from
`agentRunStatus` (`session_status` and `permission`), with retrying counted as
running, and a root takes the most urgent state in its subtree. The
recent-session index keeps only roots, so a collapsed Project's roots have no
child nodes. The index therefore also keeps child-to-parent links, read from
the same session list and updated by the same session events, and
`linkedStates` carries each working child's state up through them with no
per-directory request. Home's root list doesn't use the links. The controller
also counts the roots waiting for approval in every grouping (`needsYou`), for
the Attention tab. The view draws the switch as text tabs and each card as a
flat group with its marks; the selected row (`data-selected`) carries its own
highlight, which appears and disappears at once (no highlight slides between rows). In Attention, Needs you and Running list
their threads as cards, and a running one shows the top line
(`.sidebar-card-line`, animated with `transform` only and still under reduced
motion). The view keys cards by ID and rows by thread node, because card objects
are rebuilt on every status change. Previous and next thread walk the open cards
in order. The active Project is derived from the route's thread or draft directory. The
header is the workspace dropdown (`layout.home.selection`, resolved by
`layout.home.workspace` to the selected or first open folder). Home, Notes,
Calendar and Projects read `layout.home.workspace` and have no picker of their
own; Notes keeps an open page with unsaved edits in its workspace until it is
saved or discarded. Home, Notes and the Projects page's thread folders read the
same cached project-threads query as the sidebar (`useProjectThreads` and
`useBrainProjects` in `sidebar-controller.ts`, 30 seconds of freshness, used by
Project Overview and Calendar too); the
Projects page keeps its own card list for editing. The controller
scans each workspace once per app session (`POST /second-brain/projects/scan`),
again every `NEW_FOLDER_CHECK_MS` (60 s) while the window is visible and when it
becomes visible (`createVisibleInterval`); there is no scan button. A scan
reloads the Project list only when it created cards, and a failed first scan
shows a toast and runs again the next time the workspace is shown. The scan's
`pending` folders go through `newFolderPrompts` (`components/sidebar/new-folders.ts`),
which offers each folder once per app session, as one persistent toast with Add
(`POST /second-brain/projects/adopt`) and Ignore (`POST /second-brain/projects/ignore`). Sidebar actions (archive, unarchive, pin through `PATCH /session/:id`;
rename; delete through `session.remove`, which also deletes child threads, so
the sidebar drops the subtree and treats a 404 as already deleted) apply the server's reply to every
loaded directory list and to the recent-session index at once, then offer a
5-second undo from `utils/undo-action.ts` (in memory only; a deferred delete
that has not run when the app closes is dropped). The renderer has one
QueryClient (from `AppBaseProviders`); the router shell does not create its
own. `serverSync().homeSessions` applies every session event to the
recent-session index in that client, and the sidebar and Home read it
through one set of query options (`homeSessionIndexQueryOptions`, never stale),
so a thread created, archived, unarchived or pinned anywhere, including in a
Project that is not open, updates every list without a reload, and revisiting
Home does not re-read the session table. The session events of one stream
flush are folded into the index together, in one update and one pass over the
list (`applyAll`, keyed by session ID), so a burst of events after a reconnect
or a long idle costs one pass, not one per event. The sidebar and Home read the
index and its event log through `utils/query-value.ts`, which keeps a query's
result in a plain signal: Solid Query's own `useQuery` copies the whole result
into a store and walks all of it on every update, which on a large history made
each live event a long task. The index is fetched again
only on a reconnect, `global.disposed` or `session.next.moved`. A directory
list contributes only threads that run in that directory, because events
reach only their own directory's list. While the window is hidden (minimized or
behind others), the stream's yields and its 16 ms flushes run as message-channel
tasks (`utils/unthrottled-task.ts`) instead of timers, which the browser
throttles to about once a minute in a page hidden for a while; otherwise events
piled up and landed in one burst when the window came back. A window that loads
hidden starts the stream without waiting for an animation frame. The global event stream reconnects with
exponential backoff and jitter (up to 20 s, reset by any event after
`server.connected`, cut short when the stream is stopped). On
every `server.connected` after the first, and on `global.disposed`,
`serverSync` reloads every loaded directory list and reconciles busy statuses (one
resync at a time; statuses changed by newer events are kept)
against a fresh `session.active` call, so threads deleted, archived, renamed or
finished while disconnected do not linger. Projects page mutations invalidate
the sidebar's project-threads query (`invalidateProjectThreads`). The renderer
handles the server's `session.next.moved` and `session.next.revert.*` names
(`context/global-sync/event-names.ts`, checked against the schema's event
manifest in a unit test). `context/drafts.tsx` holds unsent drafts per window and keeps prompt
state alive across route changes; it replaced the tab store.

A closed terminal view keeps at most 5,000 lines, and 2 MB across terminals, of
saved scrollback; a dropped buffer is replayed from the server. A vault search
index is released after its watcher has been idle for 30 seconds.

Loaded page data that something is watching stays until something replaces it.
The QueryClient drops a query ten minutes after its last observer leaves
(`utils/query-client.ts`, no refetch on mount, focus or reconnect unless a query
asks for it); persisted roots and the Home session events are kept. Directory
stores are disposed only when more than `MAX_DIR_STORES` (10) exist, least
recently used first and never a pinned one (`context/global-sync/eviction.ts`).
The project list reads each project's icon and project id without creating a
store (`appearance`), so listing a project doesn't pin it, and at most 15
sessions keep their transcripts cached (`SESSION_CACHE_LIMIT`). Pages that load with a resource (Projects
timeline, log and conflicts, Command Centre vault and threads, hub actions,
Routines, Usage, Home usage, GitHub tasks) use `createCachedResource`
(`utils/page-cache.ts`): the first visit fetches, a revisit shows the last
value at once and revalidates behind it, `mutate` writes through, a
revalidation that lands after the source changed never overwrites the new key,
and a failed revalidation keeps the last value (the Command Centre thread list
throws when its own folder can't be listed, so a failure never replaces the
list with an empty one).
The in-memory cache keeps the 300 most recently used entries.

Auto-compact runs in the renderer. `components/auto-compact-watcher.tsx`
(mounted once in `app.tsx`) feeds every event of the server's stream to
`createAutoCompactTracker` (`context/auto-compact.ts`). A
`session.next.step.started` names the thread's harness (`harnessInstanceID`, else
the Default agent) and model (`harnessModel.id`, else the step model's
`providerID/model.id`); a
following `session.next.step.ended` that isn't a tool call and whose usage
(`contextUsed`, else the token sum, against `contextWindow`) reaches the limit
calls `POST /api/session/:id/compact` once, and not again until a step starts
after it settled. The turn a `/compact` prompt starts never counts, whatever
usage it reports. The step ends while the session is still running, so the
server often refuses with `ServiceUnavailableError` and service
`session.compact.busy`. Only a session that is running or already compacting
answers that (`OperationUnavailableError` with `busy`); when compaction runs
but has nothing to do (Codex declines, nothing to compact, no summary recorded)
the service stays `session.compact` and the watcher shows its toast. The client
turns the busy refusal into `CompactBusyError`, which is not an error: the session stays armed and is
compacted again on its `session.idle` (or a `session.status` of idle), or on a
3-second timer, at most five more times, and a `session.next.compaction.started`
seen meanwhile ends the wait. With several windows open, each watcher first
claims the session in `localStorage` (`tenon.auto-compact.<sessionID>`, owner
and time, valid two minutes, `claimAutoCompact`), removes its claim once the
compaction settles (`releaseAutoCompact`), and a window that loses the claim
leaves the compaction to the winner. The watcher's retry timers stop when it is
cleaned up. The limit comes from Settings
(`harnesses.autoCompact[harnessID] = { default?, models? }`, a model's value
wins over the harness value): a share of the window (`80%`), a token count
(`150k`), `off`, or nothing, which leaves the harness to its own behaviour. A
failed compact shows a toast. The composer context ring and menu resolve the
same effective limit for the latest reply's harness and model: when one is set,
the ring and the menu's Used share measure against its token threshold and the
menu shows Compacts at beside the model's Window size; Off leaves the ring on
the model window.

Both caches also survive a restart. `utils/durable-cache.ts` keeps a bounded
copy in the renderer's `localStorage`: one key per cache (`tenon.page-cache` for
page resources, `tenon.query-cache` for the shell's queries), a payload with a
format version (data from another version is discarded), entries in least
recently used order with their last use time. Each cache is capped at 300 or
200 entries and 1.5 million characters (about 3 MB in UTF-16), the newest
entries that fit are written, entries unused for 30 days are dropped on load,
and writes are throttled to one every 1.5 s plus one on `pagehide`. Reads are
synchronous, so the first render after a launch already has the data, and a
restored resource revalidates in the background exactly like an in-memory hit.
`localStorage` was chosen over the desktop's platform store (`*.dat` files
through IPC) because that store is asynchronous and cannot feed the first
render, and over IndexedDB because the capped payload fits comfortably under
the origin quota; the keys share the `tenon.` prefix, so the persistence
layer's quota eviction (`utils/persist.ts`, largest first) drops these caches
before any setting. Unavailable storage, a quota error or corrupt JSON leaves
the cache memory-only without an error. `utils/query-persist.ts`
(`persistQueryClient`, called by `QueryProvider` in `app.tsx`) saves only
successful queries under an allowlist of key roots (`second-brain/project-threads`,
`second-brain/vault-pages`, `home/session-index`) with the query cache's own
`dehydrate`: a query's first update is saved at once and later ones at most
once a second, with the latest data (and at once on `pagehide`, when the window
is hidden and on cleanup), since live session events update the Home index
many times a second; it restores them with `hydrate` before the first render, and fetches
each restored query once when its first enabled observer appears, since the
Home index is never stale by `staleTime`. The Home index is saved trimmed to
the 300 most recently updated threads with its event sequence reset to 0, so
events of the new session apply on top of it. Query and page keys carry the
server key, so servers never share entries. Notes page bodies are not cached.

| Data                       | Owner and persistence                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Vault pages, timelines, logs | `packages/tenon/src/knowledge/vault.ts`; the Tenon vault (`TENON_VAULT_DIR`, default `Documents/Tenon`); see [Tenon vault](#tenon-vault) |
| Vault machine map          | `vault.ts`; `vault-machine.json` in the data folder (machine id, workspace directory → vault folder id); rebuilt by opening the vault |
| Vault folder choice        | `packages/desktop/src/main/vault-folder.ts`; `vaultFolder` key in `tenon.settings`                                   |
| Project records            | `packages/tenon/src/project/brain.ts`; workspace `.tenon/projects/<id>/` Markdown cards (legacy `projects/<id>/`)   |
| Workspace manifest         | `brain.ts`; workspace `.tenon/workspace.json` (linked project folders)                                                |
| Trusted folders            | `core/src/config/trust.ts`; `trusted-folders.json` in the data folder; added to only from the app's prompt through `POST /config/trust`; see [Folder trust](../security/threat-model.md#folder-trust) |
| Linked-folder index        | `brain.ts` writes, `core/src/workspace-instructions.ts` reads; `workspace-links.json` in the data folder; rebuilt by a scan; the first workspace to link a folder keeps it |
| Project thread directories | Derived, not stored: the card's `location.path` folder (inside the workspace, or a checked linked folder), else a linked Workspace worktree, else the card folder; thread counts read from `opencode.db` |
| Local events and tasks     | Second Brain HTTP handler and `packages/tenon/src/planner/calendar.ts`; workspace `.tenon/calendar-v1.json` |
| Page and shell query caches | `app/src/utils/durable-cache.ts`, `page-cache.ts`, `query-persist.ts`; renderer `localStorage` keys `tenon.page-cache` and `tenon.query-cache` (capped, 30-day expiry); rebuilt from the server on the next read |
| Sessions and runtime state | `packages/core/src/database/` and runtime session services; `tenon.db` in `$XDG_DATA_HOME/tenon-workbench`            |
| Unsent desktop drafts      | `packages/desktop/src/main/draft-store.ts`; profile `drafts.sqlite`                                                   |
| Draft list, sidebar state  | `packages/app/src/context/drafts.tsx`, `components/sidebar/sidebar-controller.ts`; per-window `drafts` and `sidebar` keys |
| Google connections         | `packages/desktop/src/main/google-calendar.ts`; an account list with encrypted credentials in the desktop profile; see [Google accounts](#google-accounts) |

Package paths in this table are relative to `tenon/`. Workspace files are
the source of truth for notes, project records, and local planning. Do not
assume the session or draft databases can be reconstructed from those files.

### Projects and thread directories

A Project's Tasks also list its repository's GitHub issues (#331,
`app/src/features/second-brain/project-github-tasks.tsx`): every open issue is
a task with the pull request that closes it (merged, checks failing, changes
requested, in review, draft), and under All the issues closed in the last two
weeks show as done. `POST /api/github/work` (location = the Project folder;
`core/src/github/work.ts`) reads `git remote get-url origin` (or a repository
the Project names, kept in the `project-github.v1` global key) and runs
`gh issue list` and `gh pr list --json ...` with the user's own `gh` login,
cached a minute per folder. Each PR also names the thread that produced it:
`core/src/github/threads.ts` reads the folder's threads' stored messages (v2
`session_message`, v1 `part`) for `github.com/<repo>/pull/<n>` and takes the
earliest thread to carry each URL (`gh pr create` prints it), read fresh on
every request (a packed row's pointer says whether its text holds such a link,
so only those packs are opened); the row's "From <thread>" button opens it. A PR that closes none
of the listed issues is a row of its own (open ones always, merged and closed
under All for two weeks, like done issues). Rows open on GitHub;
without `gh`, signed out, or without a GitHub origin, the block says so. `gh`
is found on PATH and the Windows install folders (`which`).


A workspace's Projects are the subfolders of its `projects` folder (matched in
any letter case, skipping hidden folders, legacy `project_<id>` card
folders, linked git worktrees (a `.git` file rather than a folder) and folders
holding only such worktrees, which are another Project's working copies) and
the absolute folders listed in `.tenon/workspace.json`. Each has a
Project card whose `location.path` names the folder (workspace-relative, or
absolute for a linked folder). `BrainProject.threadDirectory` resolves a
Project's directory: that folder; otherwise the worktree of the Tenon project
named by a legacy `location.workspaceId`; otherwise the card folder. Sessions
keep their exact `directory`, so `GET /api/session?directory=<threadDirectory>`
returns only that Project's threads.

Creating a Project with no linked folder (`POST /second-brain/projects`, the
app's New Project form) also creates a visible `projects/<name>` folder and sets
`location.path` to it, so the Project's threads run there and a later scan finds
the folder already claimed. `BrainProject.folderName` turns the name into one
safe path segment. A name whose folder another Project uses gets a ` (2)`
suffix, and an existing unclaimed folder of that name is adopted. Projects
created before this change keep their card folder as their thread directory.

Entry points (legacy instance routes, scoped to the workspace directory through
workspace routing):

- `POST /second-brain/projects/scan` writes `.tenon/workspace.json` when it is
  missing and points the workspace's linked folders at it in the linked-folder
  index. The workspace's first scan (no manifest yet) creates a card for every
  `projects/` folder; later scans create none for a new local folder and list it
  in `pending` (workspace-relative, sorted) unless it is in the manifest's
  `ignoredFolders`. Linking a workspace's first folder when it has no manifest
  adopts its folders the same way. It never moves or deletes folders, refuses to
  overwrite a manifest it cannot parse, and skips a folder that fails with a
  warning. The result is `{ folders, created, missing, pending }`.
- `POST /second-brain/projects/adopt` with `{ folders }` creates cards for
  folders that are pending or ignored (and drops them from `ignoredFolders`);
  any other folder fails with `not_pending` and nothing is created.
  `POST /second-brain/projects/ignore` with `{ folders }` records pending
  folders in `ignoredFolders`. Both answer with the scan result.
- `POST /second-brain/projects/link` with `{ folder }` adds an absolute folder
  outside the workspace (not containing it) to the manifest, then scans.
  `POST /second-brain/projects/unlink` removes it and archives its card.
- `GET /second-brain/project-threads` lists Projects with `threadDirectory`,
  `threadDirectoryKind` (`project`, `workspace` or `folder`), the linked
  Workspace, and root thread count and last activity. It no longer turns opened
  Workspaces into Projects.
- `GET`, `PUT` and `DELETE /second-brain/instructions` read, write (64 KiB cap)
  and remove the `AGENTS.md` of the request's folder: the workspace root for the
  workspace default, a Project folder for that Project's own file.
- `POST /second-brain/projects/workspace` with `{ workspaceId }` still returns
  or creates the Project linked to that Tenon project id. The renderer no
  longer calls it.

### Tenon vault

Notes no longer live next to code. `packages/tenon/src/knowledge/vault.ts`
keeps them in one machine-wide folder, the Tenon vault: `TENON_VAULT_DIR`, else
`<home>/Documents/Tenon`. The desktop app always sets `TENON_VAULT_DIR`
(`desktop/src/main/vault-folder.ts`, set in `server.ts` `preferAppEnv`): the
folder the user chose (`vaultFolder` in `tenon.settings`, picked through the
`choose-vault-folder` IPC; it takes effect after a relaunch), else
`app.getPath("documents")/Tenon`. On Windows a OneDrive "Documents" backup and
on macOS iCloud "Desktop & Documents" redirect that folder, so the default
vault may already be synced; the vault is written to be sync-safe. A root
inside the workspace or a linked Project folder is refused (400
`vault_inside_workspace`), and the picker refuses a folder inside a repository
or workspace (`{ error: "inside_workspace" }`).

```text
<root>/
  <Workspace>/                     readable name from the workspace folder
    workspace.json                 { version, id: workspace_<ulid>, name, repository? }
    <page>.md                      workspace pages (any depth)
    <Project>/                     readable name from the Project card
      project.json                 { version, id: project_<ulid>, name }
      <page>.md                    Project pages
      timeline.json                { version, items }
      log/<machine>.md             one append-only file per machine
    .history/<page path>/<epoch>-<hash>.md   up to 20 earlier versions per page
  .backups/<timestamp>/<Workspace>/...       originals moved in by a migration
```

- No absolute machine path is written into the vault. Which vault folder
  belongs to which workspace directory, and this machine's id
  (`<hostname>-<6 hex>`), live in `vault-machine.json` in the server data
  folder. On a machine without that entry the folder is found by
  `workspace.json` `repository` (the git root commit, the Tenon project id) or
  a new folder is created. Two checkouts of one repository share a vault
  folder. Project folders are found by `project.json` id, so renaming a folder
  by hand keeps it; renaming a Project does not rename its folder.
- A missing `workspace.json` or `project.json` means "no folder here". Any other
  failure (a sync lock, an offline placeholder, a body that doesn't decode, a
  listing that fails) means "unknown": `open` and `ensureProjectFolder` refuse to
  create a folder with `vault_unavailable: <file>` while the folder may be behind
  that file, so an outage never forks the vault into `Name (2)`. This applies to
  a workspace with a mapped id or a repository id, and to any new Project folder.
  The Projects page names the file and offers a retry.
- Folder and page names compare with `foldName` (NFC plus lower case). Existing
  files keep their spelling on disk. New workspace and Project folders and new
  page file names are NFC; other folders in a page path keep the spelling given,
  and a new page in an existing Project folder takes that folder's spelling.
- Page lists and searches reuse parsed pages from a bounded in-memory cache
  (`pageCache`: 5,000 entries, 32 MB of search text, least recently used first)
  while a file's canonical path, size and modification time are unchanged.
  `resolveInside` runs on every lookup, `projectId` is never taken from the cache,
  and a file with no usable modification time is always read. A `project` filter
  narrows the file list before anything is read.
- Pages are Markdown with front matter `id`, `title`, `updated_at` plus free
  `properties` (other keys: simple names, JSON scalars or lists, at most 64
  keys and 16 KiB). A page's `path` is relative to the workspace folder; its
  `projectId` comes from the Project folder it sits in, not from front matter.
  The revision is a SHA-256 of the file; saves compare and swap. Before an
  overwrite the old bytes go to `.history`; `updated_at` always moves forward,
  so version names stay in save order.
- `timeline.json` has a SHA-256 revision (`"new"` before the first save); an
  unreadable file reads as empty but its revision still guards the next save,
  which first copies the old bytes to `timeline.json.corrupt-<time>` beside it.
  `progress` is done tasks over tasks; milestones don't count.
- Each machine appends `- <ISO time> · <author> · <text>` lines only to its own
  `log/<machine>.md`, so sync never merges one file from two machines. Reads
  merge every `log/*.md`, newest first (at most 1,000). A log over the 5 MB read
  cap drops out of the list with a warning in the server log.
- Links: `[[target]]`, `[[target#heading]]` and `[[target|alias]]` name a page
  by title, path or file name, folded (case, spaces to dashes, `.md` dropped);
  links in code spans and fenced blocks don't count (`knowledge/wiki-links.ts`).
  `GET /second-brain/vault/backlinks?path=` lists the pages that link to a page.
- `POST /second-brain/vault/page/move` renames a page (its title becomes the
  file name) or moves it into a Project folder or back to the workspace root
  (`projectId: null`). It keeps the page id, moves its `.history` versions,
  needs the current revision, refuses a taken name (409) and a move that changes
  nothing (400), and rewrites links in other pages that pointed at the old page
  and would no longer resolve, each of those pages saving a version first.
- `GET /second-brain/search?q=` (2+ characters) answers pages (title and body),
  this workspace's tasks and events, and threads (`core/src/thread-search.ts`):
  a query of 3+ characters matches the SQLite FTS5 trigram indexes
  `thread_search_v2_session_message` and `thread_search_v2_part` (substring,
  case-insensitive), takes the 2,000 most recently indexed matches per store
  and keeps the 400 newest live ones. The indexes store which rows hold each
  trigram but not where (`detail = none`), so the query asks for rows holding
  all of its trigrams and the text check below drops the false matches; a
  2-character query, or a database whose
  SQLite lacks FTS5 trigram or contentless delete (3.43+), falls back to
  bounded `LIKE` scans over `session_message.data` and `part.data`. A query
  below three characters scans only rows stored as text, so it does not look
  inside [thread packs](#thread-packs); titles are always searched. Either way
  a row is kept only when the user's or assistant's visible text holds the
  query, archived threads left out. The index
  (`core/src/database/thread-search-index.ts`) holds only visible text: user
  and assistant `session_message` text and v1 `text` parts that are neither
  synthetic nor ignored. Its FTS tables are contentless (the text is not stored
  twice), `thread_search_v2_doc` maps each indexed row id to an FTS row id, and
  insert, update and delete triggers on both tables keep it current (text
  deltas are not stored, so streaming does not fire them; a write costs about
  0.1 ms more). A running step is indexed when it ends; until then search
  matches its text items in `session_message_item` with `LIKE`. It is a rebuildable cache: after migrations, opening the
  database creates it and backfills it when any of its tables or triggers is
  missing, for example after a migration rebuilt `session_message` or `part`
  (about 5 s per 100k messages, once); a failure to build it is logged and
  search keeps the scan. A listening server builds it, and then reclaims free
  database space, 2 seconds after the database opens instead of before it
  listens. The build commits 50 rows at a time and lets requests run in
  between; `thread_search_v2_backfill` records how far it got, so a restart
  continues there, and search scans until that table is dropped. Older rows
  take the low document IDs a placeholder row reserves, so rows written
  meanwhile still rank as newer. Free pages go back 256 at a time
  (`auto_vacuum = INCREMENTAL`). Moving a message into a pack
  ([Thread packs](#thread-packs)) changes no text and leaves the index alone;
  a rebuild reads packed messages back through their pack.
  The three sources run concurrently. Page search and backlinks read pages
  through the vault's page cache (`knowledge/vault.ts`), which keeps each
  page's parsed info and body keyed by its modification time and size and is
  dropped on every write through Tenon; an unchanged page costs a `stat`
  instead of a read and a frontmatter parse. Moving a page still reads every
  page from disk, because rewriting links needs the exact bytes.
- Templates are ordinary pages under `Templates/`; Daily notes are
  `Daily/YYYY-MM-DD.md`. Both are created by the renderer through the page
  route; placeholders are filled in `app/.../second-brain/templates.ts`.
- Conflict copies are files whose name contains `conflicted copy`,
  `(conflict` or `.sync-conflict-` (Dropbox, OneDrive, Syncthing). They are left
  in place, excluded from the page list and reported with the file they came
  from. iCloud's `Plan 2.md` copies are not recognised.
- `POST /second-brain/vault/migrate` copies `<workspace>/notes/**` and
  `.tenon/projects/<id>/notes/**` (and legacy `projects/<id>/notes/**`) into
  the vault, then writes a backup of every original, then removes the originals
  and the folders that emptied. Card notes go to their Project; a workspace note
  goes to the first existing Project in its `project_ids`. An identical page
  already in the vault is reused; a different one gets ` (migrated)` in the
  name. A second run moves nothing.

| Route (workspace from `x-opencode-directory`) | Behaviour |
| --- | --- |
| `GET /second-brain/vault` | `{ root, workspace: { id, name, folder } }`; creates the workspace folder once |
| `GET /second-brain/vault/pages?project=&search=` | Page `info` list, newest first, at most 1,000 |
| `GET`, `PUT /second-brain/vault/page?path=` | Read; write `{ body, title?, projectId?, properties?, expectedRevision?, create? }`. With `projectId` the path is relative to that Project's folder unless it already starts with it. 400 for unsafe paths or `log/` in a Project, 404 missing, 409 stale or existing |
| `DELETE /second-brain/vault/page?path=&expectedRevision=` | `{ removed: true }`. The removed version stays in the page's history. 400 for a reserved path, 404 missing, 409 stale |
| `GET /second-brain/vault/page/history?path=&revision=` | Versions `[{ revision, updatedAt }]`, or one version's `{ revision, body }` |
| `GET`, `PUT /second-brain/vault/timeline?project=` | `{ projectId, revision, items, progress }`; `PUT { items, expectedRevision? }` |
| `GET`, `POST /second-brain/vault/log?project=` | Merged entries; `POST { text, author }` appends one line |
| `GET /second-brain/vault/conflicts` | `[{ path, original }]` |
| `POST /second-brain/vault/migrate` | `{ moved, backup }` (`backup` relative to the root, null when nothing moved) |

Files left in `<workspace>/notes` from before the vault are only read by the migration.

#### Projects page

Notes and the former Projects page are one page since 2026-11-03 (`Implementations/merge-notes-projects/`), and a
Project is one scrolling page since workshop variant B (`Implementations/projects-one-page/`).
`app/src/pages/projects.tsx` shows the vault of the sidebar's workspace. URLs: `/projects` (the landing),
`/projects?project=<id>&section=tasks|pages|threads|log|settings` (an older `&tab=` maps to its section through
`sectionFromTab`), `/projects?page=<path>` (`?note=` is read as `page`) and `/projects?new=1` (the New Project form);
`/notes…` redirects here with the same query. A page opened from a Project is pushed onto history, so Back returns
to it.

- The landing lists the Projects from `useBrainProjects` (non-archived, then a folded Archived group) and General
  (pages with no known Project), with search (`GET …/vault/pages?search=`, plus Projects whose name or outcome
  matches), New page and New Project. The command palette finds the same Projects and pages for the sidebar's
  workspace: Projects filter in the renderer, and pages are searched on the server behind a 250 ms delay.
  The landing shows the Projects as a grid of cover cards (`features/second-brain/project-cover-card.tsx`); a
  click opens the Project. Cover images are read through `useProjectCoverImage` (`project-cover-cache.ts`), which
  keeps up to 24 data URLs in memory keyed by workspace, Project and cover file, so the grid and the Project page
  share one read and a new upload is stored there at once. `morphCover` wraps opening a Project and Back in
  `document.startViewTransition`, naming the clicked cover and the page's cover band `project-cover` while it
  runs; without view transitions, under reduced motion, or when the transition hasn't started within 250 ms, it
  just navigates.
- A Project's cover band holds a Back button (to `/projects`) and a Cover menu (Add, Change or Remove a cover
  image). An image is read in the renderer, scaled to at most 2400px wide (WebP) when larger, and sent as a data URL
  to `PUT /second-brain/project/cover?id=`; `BrainProject.writeCover` checks the type by its first bytes (PNG,
  JPEG, GIF or WebP, at most 6 MB), writes `cover.<ext>` beside `project.md` in the Project's managed folder and
  records it as `cover` in the card's front matter (a card whose `cover` names any other file reads as having
  none). `GET` returns it as a data URL (`{ dataUrl: null }` without one) and `DELETE` removes file and field.
  Without an image the band keeps the joinery pattern. `GET`, `PUT` and `DELETE /second-brain/project/icon?id=`
  do the same for the Project picture (`icon.<ext>`, the card's `icon`). Each image has a frame on the card
  (`coverFrame`, `iconFrame`: focal point `x`, `y` in 0–100 and `zoom` 1–4); a `PUT` may carry `{ dataUrl, frame }`,
  a new image without a frame resets it, and `PATCH /second-brain/project` reframes without uploading. The renderer
  draws every image with `frameStyle` (`features/second-brain/image-frame.ts`: `object-position` and a matching
  `scale` with `transform-origin`, so the image always covers its box) on the cover band, the wide page, the
  Projects card and the tile. `ProjectImageEditor` (`project-image-editor.tsx`) edits a frame in place on the band
  or in a square card under the tile; a newly chosen image opens it before anything is uploaded.
- A Project (`features/second-brain/project-view.tsx`) is one column (growing with the page up to 1100px; from a 1400px page a dashboard with an edge-to-edge cover, Pages
  and Settings in a 360px left column and Tasks and Story beside them): a cover band and the Project's tile, a
  header (title, status chip, a "···" menu with Pause/Resume, Archive, Save current state and Project settings, and
  Start work; the outcome; a set blocker as a warning chip that jumps to Settings), the milestone road, and the
  numbers row (open and done tasks, agents working, pages), then the Tasks, Story, Pages and Settings sections. Once
  the page is 960px wide (a container query) a sticky section index sits in its own column beside them. The road,
  numbers and Story come from `project-home-model.ts` (`milestoneRoad`, `projectNumbers`, `projectStory`, pure and
  unit-tested) and render through `project-home.tsx`:
  - Tasks: the "Add a task" line, then the timeline items with Open/All, grouped under milestones by list order
    (items carry no milestone link: a milestone heads the tasks after it, up to the next one; `milestoneGroups` in
    `notes-timeline.ts`). Each item has a checkbox, a status menu, a date chip and a row menu (Rename, Delete); a
    milestone row also shows "n of m done". The week grid follows. Every change saves the whole list through
    `PUT …/vault/timeline` with the loaded revision; ticking or deleting offers an Undo toast that rebuilds from the
    latest items;
  - the milestone road: the timeline's milestones as stops along a road that starts before the first (stop i of n at
    (i+1)/n; done when marked done or every task under it is; the first other one is current), filled through
    finished milestones and on toward the current one by the share of its tasks done. With none, a dashed road
    offers Milestone, which switches the add row to milestones;
  - Story: the Project folder's recent root threads (from the same `serverSync().child(folder)` lists the sidebar
    reads, with New thread) and the Project log on one spine, grouped by local day with running threads first, the
    current milestone at the top, and the newest twelve entries before Show older. Days and entries carry stable
    keys and are reconciled into a store, so updates change only what changed. Threads show while the log loads; a
    failed log is one line with Try again;
  - Pages (`project-rail.tsx`'s `PagesGrid`) with a New page tile (`create: true` in this Project), and Settings:
    the Progress card (manual progress, next milestone and blocker, also `project-rail.tsx`), Repository and Computer
    use. Older `?section=threads` and `?section=log` links (agent-write cards still use `log`) land on Story.
  - The Project's card lives in `project-details.tsx`'s `useProjectCard` (also home of the New Project form): one
    store for the Progress card and the Project settings dialog (name, outcome, instructions, tags), so Save
    current state sends every edit and its unsaved guard covers both. Renaming changes the card's name, not its
    folder.
- `project-controls.tsx` holds the app-styled controls that replace native ones: `DateChip` (`Popover`, quick picks
  and a Monday-first month grid), `StatusMenu` (`MenuV2` radio items) and `KindSwitch` (`SegmentedControlV2`).
- A page (`notes-page.tsx`) opens full width in the shared `NoteEditor`. Save
  and Ctrl/Cmd+S send the loaded revision; a 409 shows "This page changed
  somewhere else" with Save mine as a copy and a confirmed Reload from disk
  instead of overwriting, also in the fullscreen toolbar. A 404 (deleted
  elsewhere) offers the copy too. While a page has unsaved edits it keeps its
  workspace (a sidebar switch waits). `unsaved-guard.tsx`, shared with
  `useProjectCard`, turns leaving into Save / Discard / Keep editing and then
  finishes the navigation, and reports the edits to the desktop shell.
  Windows answers a held `beforeunload` with a false `unresponsive` report after Stay, so
  `windows.ts` asks the page itself (`renderer-probe.ts`) before offering Relaunch.
- A page's menu holds Version history (`page-versions.tsx`: preview a version,
  restore it as a normal save over the current revision; unsaved text isn't
  covered, and only the body is restored) and Delete page, which hides the page
  and calls `DELETE …/vault/page` when its Undo toast expires or the Projects
  page closes. Rename on disk and moving a page between Projects don't exist.
- The first visit to a workspace calls `POST …/vault/migrate` once (remembered
  in `localStorage` per workspace directory) before listing pages, and shows
  "Moved N notes into the Tenon vault" when anything moved. A
  `vault_inside_workspace` 400 replaces the page with a message that names the
  problem. Conflict copies are listed in a banner and open like pages.
- Settings › General › Tenon vault (desktop only, through the platform's
  `getVaultFolder` and `chooseVaultFolder`) shows the folder and picks another;
  a folder inside a workspace is refused, and a new one asks for a restart.
- The page list is one cached query (`useVaultPages` in
  `features/second-brain/vault-pages.ts`, 30 seconds of freshness). Page saves
  update it and a finished `agent.write` invalidates it, so a page changed
  outside the app can show up to 30 seconds late on a revisit.
- The Projects page Map and `/projects/overview` list vault pages (as note
  summaries without links) and open them at `/notes?page=`.

### Find, search everywhere, reminders and turn undo

- **Find** (`app/src/features/find/`): `FindProvider` in the layout keeps a list
  of find targets and one find bar; `find.open` (Ctrl/Cmd+F) picks the target
  holding the last focused or clicked element, else the highest layer, else the
  most recent. DOM targets (page main, note editor, Settings, side panel) walk
  visible text nodes and paint matches with the CSS Custom Highlight API
  (`::highlight(tenon-page-find)`); the note editor's textarea selects the match.
  File viewers (`session-ui/src/pierre/file-find.ts`) keep their own find and
  highlights (`tenon-find`) and take Ctrl/Cmd+F only when focus is inside one.
  The thread target searches message data, because the timeline is virtualized:
  it reveals the turn with `setRevealMessage`, then highlights inside that
  turn's rendered rows, and loads older history while a query is open. The
  terminal target reads ghostty-web's buffer lines and uses `select` and
  `scrollToLine`. Settings handles the key itself because command keybinds are
  suspended while a dialog is open.
- **Search everywhere**: the command palette adds `GET /second-brain/search`
  results (tasks, events, thread messages, page bodies) to its own command,
  title and file results; Ctrl/Cmd+Shift+F opens the palette. Typing cancels
  the request of the previous query.
- **Reminders** (`second-brain/calendar-reminders.tsx`): while the app runs it
  reads the selected workspace's calendar every 5 minutes (and when the
  calendar changes or the window gains focus) and checks every 30 seconds.
  Fired keys stay in `localStorage` (`tenon.reminders.fired.v1`, three days).
  In view: a toast; otherwise `platform.notify` (system notification on the
  desktop, a local notification on the phone).
- **Turn undo**: the last row of a finished turn offers Undo turn when the turn
  has file diffs (`userMessage.summary.diffs`) or undoable agent writes. The
  diffs are relative to the repository root, so the app rebases them onto the
  thread's folder (`folderPrefix`) and skips files outside it.
  `POST /file/revert` reverses each patch inside the folder
  (`tenon/src/file/revert.ts`: reverse-apply, or a narrowed re-diff for
  full-context patches; a file changed since keeps its text); agent writes go
  through their own undo route.
- **Commit and pull request**: the review panel's Commit… dialog calls
  `POST /vcs/commit` (`git add -A`, `git commit -F -`, optionally on a new
  branch), `POST /vcs/push` (`git push -u origin <branch>`,
  `GIT_TERMINAL_PROMPT=0`) and `POST /vcs/pr` (`gh pr create` with an argument
  array, `GH_PROMPT_DISABLED=1`). `gh` is found on PATH (`.exe` on Windows).
- **Settings backup** (Settings › Backup, `features/settings-backup/`): exports
  the `settings.v3` groups and the MCP server config with `environment`,
  `headers` and `oauth` values blanked; an import replaces only the chosen
  groups and adds MCP servers switched off.
- **Inbox**: `/projects?inbox=1` parses `Inbox.md` sections
  (`## <label> · <ISO time>`) and removes a section only after its action (task,
  Project page, thread draft) succeeded.
- **Weekly review** (`/review`): built in the renderer from the calendar, the
  vault page list, the Projects list and the last 200 root threads.

### Workspace instructions

`core/src/workspace-instructions.ts` resolves `AGENTS.md` for a session
directory inside a workspace (an ancestor holds `.tenon/workspace.json`) or
inside a linked folder (from the index): the nearest `AGENTS.md` between the
session directory and the workspace root (exclusive), or up to the linked
folder, wins; otherwise the workspace root's `AGENTS.md`. Both the legacy
loader (`session/instruction.ts`) and the V2 `InstructionContext` use it, so a
Project's file replaces the workspace default instead of stacking. Outside a
workspace both loaders keep their usual upward lookup. External harnesses
(Codex, ACP agents) also read `AGENTS.md` from their working folder themselves;
that lookup is theirs and may still stack inside a git repository.

### Google accounts

The desktop main process keeps every connected Google account in the
`second-brain.google` electron-store under `accounts`: an ID, the address read
from the account's primary calendar, a label, the OAuth client, access level,
last sync time, and the client secret and refresh token encrypted with
`safeStorage`. The calendar and task outboxes are shared lists whose entries
carry their `accountId`. A store from before multiple accounts is migrated on
first read (`migrateLegacyGoogleStore` in `google-calendar-domain.ts`): the
flat keys become the first account and untagged outbox entries are tagged
with it. Signing in with an address that is already connected renews that
account instead of adding a second one. Access tokens are cached per account
(`createGoogleAccessTokens`), so accounts that share the built-in client never
share a token, and a 401 clears only that account's token.

An idempotency key names one outbox operation. A new write under a key whose
operation has not succeeded replaces its input (`mergeQueuedWrite`), keeps the
original Google ID and etag and resets the attempts, so a queued, failed or
conflicted item stays editable. A delete of a create that Google cannot have
drops the operation; a create that may have got there is deleted by its ID
instead, and editing that delete makes it a create again. An event create that
attempted before the edit follows a 409 with a PATCH, so the edit is not lost.
`sync` returns the finished keys as `settled`, and the planner then replaces
those items with Google's copy. A write under a succeeded key before that
happens goes on top of the stored result, with Google's ID and newest etag. Only
a finished delete, or a different account, list or ID, is
`google_idempotency_collision`.

A conflict never resolves by itself, because a plain edit keeps the old etag.
The event and task forms offer the choice: saving sends `overwrite`, which drops
the etag, and "Use Google's version" calls `discardConflict`, which removes the
operation and lets the next sync restore Google's copy.

`sync` syncs the accounts one at a time and returns the items it fetched with
their `accountId`, plus `syncedAccounts`. An account that fails keeps its error
in memory for `status` and its items on the page; the call fails only when
every account fails. `write` and `writeTask` route by the item's `accountId`
and need that account's write access. `disconnect({ accountId })` revokes and
removes one account and its queued writes; with no ID it removes all of them.
`GoogleCalendarConnection` keeps its aggregate fields for existing callers and
adds `accounts`.

The Calendar page builds local IDs as
`google:<accountId>:<calendarId>:<providerId>` and
`google-task:<accountId>:<taskListId>:<providerId>`, and the workspace
calendar file stores `accountId` on Google items
(`packages/tenon/src/planner/calendar.ts`). Items saved before this change
carry no account; the page treats them as the first account's (the migrated
one) until the next sync replaces them. The design options are recorded in
[ADR-012](../adr/ADR-012-google-multi-account.md).

Syncing runs in the background as well as from the Calendar page.
`app/src/features/second-brain/calendar-sync.ts` holds the merge
(`syncGoogleCalendar`), one Google call at a time across callers, and bumps a
version an open Calendar page reloads on. `CalendarAutoSync`
(`calendar-auto-sync.tsx`, mounted in the app shell) runs it when the app opens,
on an interval, and when the window regains focus after two minutes, per
Settings → Calendar (`settings.v3` `calendar`). It skips while offline or when
Google asks for a reconnect, and doubles its interval after failures, up to
four times.

### Command Centre

The rail's fourth destination is the Command Centre (`/command`,
`app/src/pages/command-centre.tsx`); `/activity` redirects there. It is an
assistant that spans workspaces, with its own threads, memory and routines.

- **Threads.** Command Centre threads run in `<vault root>/.command-centre`
  (`CommandMemory.directory()` in `tenon/src/agents/command-memory.ts`, created
  on first use; the renderer derives the same folder from `GET
/second-brain/vault` and asks `POST /command-centre/directory` before its
  first thread). No Project card points at that folder, so
  `/second-brain/project-threads` and the sidebar never list these threads, and
  the page lists only sessions whose directory is that folder. A session keeps
  the folder it started in, so after a vault move a thread stays in its earlier
  root's folder: `CommandMemory.folders()` adds every root in
  `vault-machine.json`, and the list, search, compaction, tool catalogue and
  `GET /command-centre/folders` all use it. New threads, and a send that names no
  thread, use the current root's folder.
  `features/command-centre/command-centre.tsx` (`CommandCentreProvider`,
  mounted in `pages/layout-new.tsx`) holds the thread list, the latest reply
  and `send`, which prompts the open thread, else the latest one, else creates
  one with the harness and model from Settings › Command Centre. The list
  refreshes when the page opens and, debounced, on `session.created/updated/deleted`
  events for that folder, so archives, deletes and routine runs show up.
- **The hub.** `/command` opens on the hub (`features/command-centre/hub-view.tsx`
  `CommandHub`, its data worked out in the pure `hub-model.ts`), not on a thread.
  A band names the Command Centre's harness and model (the newest Command
  Centre thread's) and what is running; Needs you lists the waiting queue
  (`createWaitingQueue`) with Allow and Deny for permissions; then At work, every
  thread running or waiting across Projects (`hubAtWork`: waiting first, newest first, with harness, model label,
  Project and checklist step), each opening its thread; then a row per Project (`hubCards`: outcome, next
  milestone and progress from `useBrainProjects`, the harnesses working in it with the Command Centre's first when
  it started one of its threads). A row opens `?project=<id>` (`projectCrew`): the Project's
  lead thread (`origin.lead`; for older Projects, the Command Centre thread that
  last started work there), with its checklist as the plan,
  then an agent card per thread (the lead's delegates included) that needs you, runs, or changed in the last day,
  split by `crewGroups` into Working (needs you first, then running) above Finished
  (harness logo and model label, thread title, the checklist step "n of m" from
  `serverSync().session.todo`), and the day's Command Centre actions on those
  threads. An agent opens a panel with its plan, latest reply, Open thread and
  Stop. Chat is the composer docked at the foot: focusing it opens a sheet with
  the latest exchange, and sending goes to the newest Command Centre thread
  (`centre.send`), prefixed with the open Project. Cards and agents are listed by
  id so a live update rewrites them in place. It reads only the sidebar's
  groups, the synced run state and checklists: no polling.
- **Command Centre threads.** A Command Centre thread opened from the hub, the
  strip or the sidebar is the thread page (`pages/session.tsx`, which knows a Command Centre thread by
  `isCommandThread`), with the Command Centre's chrome from
  `features/command-centre/command-thread-chrome.tsx`: the title row reads
  "Command Centre" with a menu of its threads and New thread (`centre.create()`,
  an empty thread opened straight away); the header has the page's views
  (`CommandViews`: Hub, Waiting on you, Workflows, Routines), where
  Waiting on you and Workflows go to `/command?view=waiting|workflows`; and the
  board sits beside the thread as a 380 px Mission panel (`CommandMissionPanel`,
  shown on desktop, toggled and kept in `command.mission-panel`). A thread the
  hub, a crew, the Mission panel, the thread menu or the strip opens carries
  `commandBackState(<where it was>)` in the history state, so the thread header's
  Back (`thread-back.ts` `threadBack`) steps back to that exact screen; a Command
  Centre thread reached another way goes back to `/command`. The rail keeps
  its Command Centre entry lit on those threads. Each turn's writes,
  including the Command Centre's own actions (`project`, `thread`, `steer`,
  `stop` `agent.write` events from `project_setup`, `thread_start`,
  `thread_message` and `thread_stop`, which have no undo), show as one
  Done-for-you list under the reply (`AgentWritesDone`), with Open going to
  the Project or thread.
- **The board.** The Mission panel shows a board of every Project's threads
  (`features/command-centre/mission-board-view.tsx`; the sort and grouping are the
  pure `mission-board.ts`). It adds no request and no polling: it reads the sidebar
  controller's thread groups (`useSidebarController().groups()`, built from the
  `useProjectThreads` query and the session index) and the synced run state
  (`agentRunStatus`, `needsYou`), and leaves out any thread in a `.command-centre`
  folder. A thread waiting on the user (approvals plus questions, subagents
  included) is under **Needs you**, a running or retrying one under **Running**, and
  an idle one under **Finished** for 24 hours; **By project** groups the same
  threads per Project with General last. A running row's **Steer** sends one line
  with `api.session.prompt` (`delivery: "steer"`, through the thread's own folder
  context) and **Stop** calls `api.session.interrupt`; **Review** and **Open**
  navigate to the thread. Nothing here answers an approval.
- **Desktop widget.** One small frameless window on the desktop (the Widgets workshop), nothing on Home.
  `desktop/src/main/windows.ts` `createWidgetWindow` opens it transparent, without a taskbar entry, with the
  main window's session and navigation policy, its saved position, and the renderer at `?surface=widget`;
  it is in `windowIDs` (so trusted IPC accepts it) but not the registry (so it never restores as a main
  window). `main/widget.ts` creates it on first show and toggles it from the global shortcut
  `CommandOrControl+Alt+Space` (or `CommandOrControl+Alt+W` when another app holds it; `widget.log` says which) and the `desktop.widget.toggle` command; its close button hides it. After a minute hidden the window is closed
  (`idle-window.ts`), unless it holds typed text; its position and finished-thread list are kept, and the next
  show opens a fresh one. Closing the last main window closes it too, so the app quits as before (on Windows; macOS keeps running). The renderer
  sizes it to its card (`widget-resize`), and "Open in Tenon" (`widget-open-in-app`, app routes only) focuses a
  main window, opening one when none is left, and sends it `navigate`. With `surface="widget"`, `AppInterface`
  renders `WidgetLayout` (server data, `LayoutProvider`, `ModelsProvider`, agent writes and the Command
  Centre) instead of the shell, without its calendar sync or harness update notices.
  `features/desktop-widget/desktop-widget.tsx` shows one face: **Note** adds a dated `## Note · <ISO>` entry to
  the vault's `Inbox.md` (`inbox.ts`, read then written with `expectedRevision`, created when missing, retried
  on a 409); **Status** lists threads that need you, then running ones, then ones finished in the last half
  hour; **Command** shows the Command Centre's latest exchange and replies to that thread. `widget-mode.ts`
  switches: a thread starting to need you or stopping turns it to Status, a new Command Centre reply to
  Command, never while text is being typed, and it settles on Note after a quiet minute (hover or focus holds
  it). The web dev build previews it at `/?surface=widget`. While a Command Centre message is shown the
  window draws only that card, then returns to where it was. With a question waiting, the shortcut opens the
  microphone instead of toggling the widget.
- **Command Centre card.** `features/command-centre/command-strip.tsx`
  (`[data-command-strip]`) sits inside `<main>` on every page except
  `/command`: a 20 px handle while closed (on a thread it sits on the
  composer's top edge, centred on the chat column: the composer region
  publishes that anchor through `command-strip-anchor.ts` and only the strip's
  own style changes, never a custom property on `<html>`, which would restyle
  the whole document on every frame of a column resize); open, a 640 px, 24 px-radius card
  named "Command Centre" that briefs first: the counts (running, needs you,
  done today, from the board's `boardByState` via `command-briefing.ts`); the
  oldest request waiting on you (`createWaitingQueue`), a permission answered
  in place with Deny or Allow once (`api.permission.reply` through the thread's
  folder), a question opened in its thread, "+N more" going to Waiting on you;
  the two newest running threads with their checklist step and progress
  (`todo` items; "+N more running" after them); then the shown thread's last exchange (your last message,
  `lastAskText`, and the reply drawn as Markdown, as the desktop widget draws
  it: capped at about five lines with a fade, "Show more" lets it grow and
  scroll inside the card; `lastReplyText` keeps the reply's line breaks for
  that), a thread menu (the eight newest Command Centre threads and New thread),
  "Open full" (`/command?thread=<id>`) and a composer. The shown thread is the
  one picked in the menu while it exists, else the newest (`stripTarget`, #329).
  A send replies to it on its own harness (`promptRoute`: a reply never takes the
  pill's harness), and the composer shows that thread's harness and model; with
  New thread it shows the model pill (`createComposerHarness`, shared with the
  page) and the new thread starts on that choice. The shortcut shows beside the
  card's title and on the handle.
  The card and the page share the persisted draft (`composer.command`). When the
  shown thread waits on an approval or a question (`needsYou`), the card offers
  "Review in thread". Ctrl+J / Cmd+J
  (`commandCentre.strip.toggle`, `mod+j`) or a click opens it; Esc closes it. Height moves over 300 ms
  emphasized-decelerate when opening and 200 ms emphasized-accelerate when
  closing, with no motion under reduced motion. When the latest reply made
  a write, Undo redeems that write's token (`useAgentWrites().undo`) and then
  shows Undone, Already changed or Couldn't undo.
- **Step list.** On `/command` the open thread's writes since its latest user
  message render as one `AgentWriteSteps` list (`[data-agent-write]
[data-variant="steps"]`, a row per write and the active row's preview).
- **Setups.** A setup is a name, an orchestrator and up to six workers, each an
  agent with an optional model and effort (`core/src/harness/lead-setups.ts`,
  `setups.json` in the Command Centre folder, written atomically). `project_lead`
  without an agent or model uses the active setup's orchestrator and its brief
  lists the workers; an explicit choice in the call wins. The setup pill
  (`command-setup-pill.tsx`) sits beside the model pill in the Ctrl+J bar and in
  the tab above a Command Centre thread's composer. The model pill in the bar
  changes the live conversation's own model (`thread-harness.ts`) and is
  remembered for new conversations.
- **Quiet conversation.** Messages Tenon sends start `[Tenon] `; they and the
  steps of the turns they start are hidden in Command Centre threads, and a reply
  of only `[quiet]` is hidden everywhere it could show (`quiet.ts`).
- **Rhythm.** `command-reach.tsx` runs in each main window on the desktop. After
  30 minutes away it asks once for a tidy-up (the three `Command Centre/` pages),
  then compacts the thread unless the user came back. It asks for a morning brief
  at the first sit-down between 08:00 and 17:00 and a wrap-up between 18:00 and
  21:00, unless the Command Centre went unused for 14 days. What was done when is
  kept in `localStorage` (`rhythm.ts`), and main's claims stop two windows doing
  the same thing.
- **Reaching the user.** `notify_user` publishes `command.nudge`. On the desktop
  one window claims it, reads presence from main and follows the table in
  `reach-policy.ts`: held while the user is away, on a call or dictating in Tenon, sound and voice
  only over a full screen, in the app when Tenon is in front, else a corner card;
  silent between 21:00 and 08:00 and after six a day. Held messages arrive as one.
  `desktop/src/main/reach.ts` owns presence, claims and the card; the card is
  drawn in the widget window (`showInactive`, bottom right of the display with the
  pointer) and is taken down when something goes full screen (checked every second on Windows, every three on macOS). Windows reads the
  front window through `tenon_native` (`presence.rs`) and games and microphone use
  from the registry; macOS uses one `osascript` call and has no list of games, so
  a full-screen call counts as a call. Browsers and the phone show the message and
  play its sound as before.
- **Memory.** `CommandMemory.compact({ now?, days, summarize })` summarises
  Command Centre root threads last updated more than `days` ago (1–365) into
  `.command-centre/memory/<thread>.md` (readable, synced with the vault), then
  deletes those threads. A thread whose summary fails, or that has no text to
  summarise, is kept. A thread over 24,000 characters reaches the summariser as
  its start and end. Project threads are never read.
  `CommandMemory.search(query)` searches a temporary SQLite FTS5
  table on the profile database's connection, holding thread titles, message
  text and the memory files. The table lasts as long as that connection (the
  server process). Each search brings it up to date: it re-reads only threads
  whose time, title or parts changed and memory files whose mtime or size
  changed, and deletes the rows of the ones that are gone. A thread or file
  written within the instant it was indexed is read again by the next search.
  The index is never written to the profile database file and is rebuilt after
  a restart or a reconnect; SQLite may spill it to its unnamed temporary file
  (see the [threat model](../security/threat-model.md)). Compactions run one at a
  time and share a lock with search only while removing a thread, so search
  doesn't wait on model calls. The renderer calls
  `POST /command-centre/memory/compact` at most once a day with the age from
  Settings (`settings.v3` `commandCentre.memoryDays`, default 45); the server's
  summariser (`CommandThreads.summarizer`) makes one model call per thread with
  the Settings model, else the default model.
- **Project setup.** `CommandSetup.run({ workspace, name, folder?, outcome? })`
  (`tenon/src/agents/command-setup.ts`) refuses a non-empty folder, creates
  it (default `<workspace>/projects/<name>`), runs `git init`, writes
  `AGENTS.md`, `docs/system.md` and `docs/security.md` from templates that
  point at `tor-project-setup`, `tor-implementation`,
  `tor-feature-map-verification` and `tor-workflow`, then creates the Project
  card (a folder outside the workspace is also linked) and an empty vault
  timeline. A setup that fails before the card is written removes a folder it
  created; after that the folder stays with its Project. Every thread can
  call it as the `project_setup` app tool (`workspace` defaults to the
  thread's own), then `thread_start` to open a root thread in that Project
  (or `general`) on the caller's harness and model, with a first message
  delivered the way `thread_message` sends one.
- **Tools.** `AgentAppTools.list({ sessionID })` (synchronous) gives a
  Command Centre thread the app tools (which include `project_setup` and
  `thread_start`) plus `memory_search`,
  the thread tools (below) and, when `TENON_MAIL_URL` and `TENON_MAIL_TOKEN` are set, `mail_search`,
  `mail_read` and `mail_draft` (`tenon/src/agents/mail-tools.ts`, which posts
  JSON to the desktop's `/search`, `/thread` and `/draft` with the bearer
  token). A thread counts as a Command Centre thread once `session.created`
  names the `.command-centre` folder, or when a call looks its folder up in
  the session table; the answer is then cached for the process, since a
  session's folder never changes.
  Command Centre threads are not Project-scoped: each app-tool call takes an
  optional `workspace` (absolute folder with `.tenon`), else the workspace
  holding `projectId`, else the only known workspace (Tenon projects, vault
  workspaces, and workspaces above recent threads). `mail_draft` publishes
  `agent.write` of kind `email` with preview `{ to, subject, body }` and no
  undo token (delete an unwanted draft in the mail client). The in-process
  loop registers tools per folder (`HarnessAppTools.catalog(directory)`,
  `AgentAppTools.catalogFor`): the `.command-centre` folder gets the Command
  Centre tools, every other folder only the app tools. A call outside the
  thread's list still fails with "… is only available in the Command Centre."
  In that folder the built-in agents also ask before `bash`, `webfetch`,
  `websearch` and `edit` (`core/src/plugin/agent.ts`, `tenon/src/agent/agent.ts`),
  and the Command Centre card says when the latest thread is waiting on an approval or a question.
- **Thread tools and the action log.** `threads_overview` lists the root
  threads of every Project in the workspace (and the workspace's own threads,
  named for its folder) with state `needs_you`, `running` or `idle` and each
  thread's `pendingPermissions` (request id, the waiting session, action and
  patterns). Pending permissions and questions are read per thread folder from
  both the legacy instance-scoped services (`InstanceStore.provide`) and the
  location-scoped modern ones (`PermissionV2` and `QuestionV2` through
  `LocationServiceMap`, where current and harness sessions keep them), resolved
  to their root thread; running state comes from `InstanceStore` and
  `SessionV2.active`. `thread_read` returns a thread's latest messages as capped text;
  `thread_message` sends a steering message (a harness thread through
  `SessionV2.prompt` with `delivery: "steer"`, a built-in one through
  `SessionPrompt.prompt` in the thread's folder, not waited for) and
  `thread_stop` cancels it (`SessionPrompt.cancel` and `SessionV2.interrupt`).
  `permission_reply` answers one pending permission request of a reachable
  thread or one of its child agents (`once`, `always` or `reject` with an
  optional message), refusing `always` for `external_directory`. The reachable
  set is computed by `threadFolders` and checked by `projectThread`; see the
  [threat model](../security/threat-model.md#command-centre-memory-and-routines).
  No tool replies to a question. Each message, stop and permission reply
  is recorded by `CommandActionLog` (`agents/command-action-log.ts`, pure list
  logic in `command-actions.ts`) in `<vault root>/.command-centre/actions.json`,
  which `GET /command-centre/actions` serves; permission entries carry `kind:
  "permission"` and the reply. On the page, the "Waiting on you"
  view (`features/command-centre/agent-hands-view.tsx`, queue order from the pure
  `approval-queue.ts`) lists the pending requests of the board's threads from the
  synced `permission` and `question` data (no extra request), answers
  permissions with `api.permission.reply` through the thread's folder, shows
  today's log as "Done on your behalf" (read when the view opens and when a
  Command Centre thread starts or ends a turn, never on a timer), and lists each
  Project's Ask, Auto-edit or Full auto mode with the same control as the
  composer (`PermissionModeControl`, state in `usePermission`).
- **Workflows.** The third view (`features/command-centre/workflows-view.tsx`;
  pure `workflows.ts`) edits saved role setups and starts them. `validateWorkflow`
  names what is wrong (name, roles, director, role, rounds, budget) and Start is
  refused while it returns anything, the brief is blank or no Project is chosen.
  The harness and model pickers list what the composer lists: the same
  `listHarnessesRemembered` check (own query key) with Settings' hidden models
  left out. Start creates a thread in the Project's thread folder with
  `api.session.create` on the director's harness and model, then sends
  `directorBrief(workflow, brief)` with `api.session.prompt` (the brief names each
  role, tells the director to hand work over with the `delegate_task` tool,
  to report `[[round N | role | status]]` lines and to stop after the round cap,
  and carries the fixed `WORKFLOW_RULES`: no push, no merge). A failed create or
  send shows the request-failed message and records nothing. Workflows (the
  user's edits and additions over the built-in `DEFAULT_WORKFLOWS`) and started
  runs persist in one `persisted` store, `workflow-store.ts`
  (`WorkflowsProvider`, mounted in `pages/layout-new.tsx`), under the global key
  `command-workflows.v1` (`{ workflows, runs }`). A run is recorded as
  `running` with no rounds. No server route or action-log entry is involved.
  The harness list follows Settings changes (its query key carries
  `harnessSettingsVersion`, as the thread composer's does).
- **Runs and limits.** While the app is open `createWorkflowRuns`
  (`workflow-tracker.ts`, started by `WorkflowsProvider`) follows every run whose
  status is `running`, with no timer or polling: it pins the director thread,
  loads it once through `serverSync().session.sync` (the newest 200 messages) and
  fetches the threads under it once with `session.children`, then reacts to the
  synced store. Only the director's finished assistant messages are read
  (`completedReports` in `workflow-reads.ts`): each is parsed once and cached by
  message ID, the message still streaming is skipped until it completes (so a
  streamed token does no work) and the user's brief is never read. The reports go
  through the pure `workflow-runs.ts`: `parseReports` reads
  `[[round N | role | status]]` lines and `applyReports` merges them into the
  run's `Round[]` (a round with an approved entry makes a running run `done`);
  the run is saved only when that changed it. Spend is `runSpend` over the
  director and every thread under it by `parentID`, each priced by the session's
  own `cost` or, when that is empty, the sum of its loaded messages' costs
  (the `getSessionUsage` fallback that `getSessionTotals` uses). When no thread of a run reports a cost the run view shows
  "Not reported" and says the budget cannot be enforced, instead of $0. When
  `stopReason` returns `budget` or `rounds` the director thread is interrupted
  (`api.session.interrupt` through the thread's folder); a `halting` set stops a
  second interrupt while the first is in flight. When the interrupt succeeds the
  run becomes `over-budget` or `out-of-rounds`, but only if it is still `running`
  (`endRunningRun`): a Pause, Stop or reports-driven `done` that landed meanwhile
  stays. A failed interrupt is asked again on the next change. A run that leaves
  `running` is dropped from the loaded set, so Resume loads its thread again. A
  run that is `running` when the app starts is followed again. Limits are therefore not enforced while Tenon is closed, and
  the run view says so. The run view (`workflow-run-view.tsx`, shown in the
  Workflows view instead of the editor; `[data-component="workflow-run"]`) draws
  the status, the Rounds and Spend meters and one block per round. Pause and Stop
  interrupt the director and set `paused` or `stopped`; Resume sends the director
  a short message (`RESUME_TEXT`) and sets `running`. The board row of a director
  thread (`mission-board-view.tsx`) shows its round and opens the view. A run
  never merges or pushes: the director's brief carries those rules and the
  tracker only reads and interrupts.
- **Pill.** The Command Centre page marks its open thread as focused
  (`useAgentWrites().focus`), so the top pill leaves that thread's writes to
  the step list.

| Route (workspace from `x-opencode-directory` or `?directory=`) | Behaviour |
| --- | --- |
| `POST /command-centre/directory` | `{ directory }`; creates `<vault root>/.command-centre` |
| `GET /command-centre/folders` | `{ folders }`; every Command Centre folder on this machine, the current root's first |
| `GET /command-centre/memory?search=` | `[{ sessionID?, text, at }]`, at most 20; summaries have no `sessionID` |
| `GET /command-centre/actions?since=` | `[{ id, at, kind, sessionID, title, project?, text?, question?, reason?, by }]`, newest first; the agent's logged messages, stops and answers to agents at or after `since` (ms) |
| `GET`, `PUT /command-centre/setups` | `{ active?, setups: [{ id, name, lead, workers }] }`; a member is `{ agent, model?, effort? }`. `PUT` replaces the list; 400 when it is invalid |
| `POST /command-centre/memory/compact` | `{ days, model?: { providerID, modelID } }` → `{ summarised, deleted }` |

### Token usage

The rail's Usage item opens `/usage` (`app/src/pages/usage.tsx`): one total for
today, 7 days, 30 days, all time or a custom From/To range of whole local days,
what it was made of (input, output, reasoning, cache write, cache read), a
column per day, a table by harness and the heaviest threads with their
subagents. Clicking a day's column narrows the range to that day (or the days
a grouped column covers). Harness and Model selects narrow every figure to one
harness and model; their lists come from `available`, every harness and its
models in the date range whatever is selected. The heaviest threads sort by
most tokens, highest cost or most recent. `GET /second-brain/usage?since=&until=&offset=&harness=&model=&sort=`
(`tenon/src/agents/token-usage.ts`, `TokenUsage.read`) reads the profile
database without writing to it and folds three sources:

- **Main turns.** The `tokens` and `cost` of every assistant row in
  `session_message` (harness threads) and `message` (older built-in threads).
  The session table's `tokens_*` columns are not used: harness turns never
  update them.
- **Harness subagents.** Each `acp_subagent` tool in an assistant row (counted
  once its step ends) carries
  the subagent's usage in `provider.resultMetadata.acp.usage` (Claude Code
  reports it on the result; for `opencode acp` Tenon reads the child session
  with `opencode api GET /api/session/<id>`).
- **Traced subagents.** When a call has no usage, the page traces it by its ID
  (`core/src/harness/subagent-trace.ts`, `HarnessRuntime.subagentUsage`):
  an OpenCode call's child session (`<subagent sessionID="ses_…">`, or
  `(sessionID: ses_…)` for a background subagent) is asked again through the
  official `opencode api GET /api/session/<id>`, and a Claude Code call's
  `agentId` leads to its transcript,
  `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<folder>/<session>/subagents/agent-<agentId>.jsonl`,
  whose per-message usage is summed once per message id. Hits are cached in
  `<Tenon data>/subagent-usage.json`; misses are retried after ten minutes;
  each kind gives up after 20 seconds and leaves the rest "not
  reported". Claude Code transcripts are read directly; the OpenCode lookup
  runs through the `HarnessRuntime` of the request's own folder (the same
  location the second-brain file routes use). A failed or timed-out lookup is
  logged as a warning (`Subagent usage trace failed` / `timed out`) and is
  retried on the next load, not held for ten minutes. Rows say where a traced number came from ("Read from the OpenCode
  session", "Read from the Claude Code transcript"). Only calls with no ID or
  no stored usage stay "not reported", never zero; Codex and Gemini report
  none.
- **Delegated threads.** A session with a `parent_id` folds into its root
  thread as a subagent row (`source: "thread"`), so its tokens count once.

Days are bucketed in the viewer's timezone (`offset`, minutes, from
`Date.getTimezoneOffset()`). Cost is what each harness reports; plan sign-ins
may report an API-equivalent figure. The response carries thread titles,
folders, subagent names and their short descriptions, never prompts or
message text. Pure aggregation (`TokenUsage.summarize`, `filterRows`, `availableOptions`) is tested in
`tenon/test/agents/token-usage.test.ts`; day filling and formatting in
`app/src/features/usage/usage-model.test.ts`.

| Route | Behaviour |
| --- | --- |
| `GET /second-brain/usage?since=&until=&offset=&harness=&model=&sort=` | `{ since, totals, cost, threads, days, harnesses, heaviest, available }`; usage at or after `since` and before `until` (ms; `since=0` for all time, no `until` for now), only rows from `harness` and `model` when given (`TokenUsage.filterRows`), heaviest threads ordered by `sort` (`tokens`, the default, `cost` or `recent`); `available` lists each harness in the window with its models, before the harness and model filters |

### Routines

A routine is a vault page under the workspace's `Routines/` folder whose
properties carry `schedule` (`daily HH:MM`, `weekdays HH:MM`,
`weekly <mon..sun> HH:MM` or a five-field cron) and optionally `enabled`
(default true), `harness`, `model` (`provider/model`), `tools` and `timeout`
(minutes, default 120, at most a day); the body is the prompt
(`tenon/src/agents/routines.ts`). `Routines.nextRun(schedule, after)`
gives the next local time. `Routines.runDue({ now, run })` runs each enabled
approved routine at most once when a scheduled time fell after its last run
(or, never run, after the first `runDue` that saw it, or after it was last
enabled, disabled or approved) and at or before `now`, however many were
missed. Only the `Routines/` folder is read (in any letter case), so the
vault's 1,000-page list limit doesn't apply. A run's reply is appended to the
workspace's `Inbox.md` vault page under `## <routine> · <time>` and `GlobalBus`
emits `routine.finished { routineId, threadId }`. Appends run one at a time.
Past 1 MB the Inbox's entries move to `Inbox/<YYYY-MM>.md` (`-2`, `-3` when a
month fills more than one). A reply that still can't be filed stays in its
thread and the routine's status is `unfiled`. A run past its timeout is
interrupted, its thread cancelled and its status `failed`; one left `running`
past that limit no longer blocks a new run and lists as `failed`. When each
routine last ran, the permissions its last run was refused and the SHA-256 of
the approved content are machine-local state in `routines-state.json` in the
server data folder, never in the vault, and it is rewritten only when something
changed. A page whose content doesn't match the approved hash shows Needs
approval, with a link to read it, and doesn't run until approved.

### Location tiers

`LocationServiceMap` has two tiers per location. `files(ref)` builds only
location, policy, config, search, file system, file mutation, watcher and
terminal services; the file and terminal routes use it. `get(ref)` adds the
agent, catalog, plugin, harness and tool services on top of the same file tier
instances, so a location never has two watchers or terminal hosts. The models.dev
catalog is built once per loaded catalog data and shared between locations; a
location copies only the providers and models its own transforms change.
`ModelsDev.compact` prepares that data when it is loaded: it keeps only the
fields in the `Model` schema, stores equal prices, limits and similar values
once, and after a refresh reuses every provider and model that did not change.
An unchanged refresh returns the same object, so nothing is rebuilt. Catalog
data and the records built from it are therefore shared and must never be
changed in place.

Without the fff index, file search keeps a listing for 30 seconds while the
location's watcher runs and drops it when a file is added or removed, or an
ignore file changes; folders the watcher ignores can lag by those 30 seconds.
With no watcher the listing lasts 3 seconds. The watcher collects changes for
75 ms and publishes each path's repeated updates once. From 20,000 entries the
native matcher filters off the main thread; its order can differ slightly from
the JavaScript matcher used below that.

### Idle instances and locations

`InstanceStore` sweeps every minute and disposes an instance that has had no
request for 15 minutes, or the oldest ones beyond eight that have been quiet for
a minute. It never disposes one with a request or per-instance event stream open,
a busy session runner, a running background job, or a location hold.
`LocationServiceMap` drops a location 15 minutes after its last borrower. A
running terminal or harness background work takes a `LocationHold` that keeps the
location until it ends; invalidating a location releases its holds. Both are
rebuilt on the next request. The file and branch watchers of a dropped location
stop until then.

A listening server (`Server.listen` → `createRoutes(..., { background: true })`)
starts `RoutinesScheduler.layer` (`agents/routines-scheduler.ts`): at start and
every minute it picks the workspaces on this machine whose vault folder has a
`Routines` folder, by reading the files alone (entries under the current root in
`vault-machine.json`, plus earlier roots' entries whose workspace id has a folder
under the current root, so a moved vault's routines keep running before each
workspace is reopened), and runs due routines as Command Centre threads
(`CommandThreads.start`). A workspace gets an instance from this check only when
a routine needs attention: it is due, or its stored baseline has to change. The
scheduler reads the routine pages and state without booting an instance. The
in-process routes that tests use don't start it.
These threads are unattended, Run now included: `CommandThreads.refusePrompts`
answers every permission prompt no, the model carries on without it, and the
row names what was refused.
The Routines page (`/routines`, `app/src/pages/routines.tsx`, linked from the
Command Centre) lists schedule, last run and next run with Run now, whose toast
links to the new thread, or Approve when the page needs approval. It shows a run
in flight (Run now is off meanwhile) and re-reads the list until it ends. A row's
switch rewrites the routine page's `enabled` property (read, then `PUT` with its
revision, since a write replaces all properties), and its name opens the page.

| Route | Behaviour |
| --- | --- |
| `GET /second-brain/routines` | `[{ id, name, path, schedule, enabled, nextRun, lastRun, lastStatus, unsupported, hash, needsApproval, denied }]` (`id` is the page id; `lastStatus` is `running`, `done`, `failed`, `unfiled` or null) |
| `POST /second-brain/routines/<id>/run` | `{ model? }` → `{ threadId }` once the thread exists; the reply is filed in the background. 409 when the page needs approval or while a run of the routine is in flight |
| `POST /second-brain/routines/<id>/approve` | `{ hash }` (from the list) → `{ approved: true }`; 409 when the page changed since |

### Mail accounts

Settings › Accounts (desktop only, `app/src/components/settings-v2/accounts.tsx`)
lists, adds and removes the mail accounts the Command Centre may read and draft
in. `desktop/src/main/mail/` owns them:

- `index.ts` (no Electron imports): `createGmailProvider`,
  `createGraphProvider` and `createImapProvider`, each with `search`,
  `readThread` and `createDraft`; results are `{ id, subject, from, date,
  snippet }` with the thread id (Gmail `threadId`, Graph `conversationId`,
  IMAP `INBOX:<uid>`), threads are `{ id, messages: [{ from, to, date, text }] }`
  with HTML reduced to text. Drafts go to Gmail `POST /drafts`, Graph
  `POST /me/messages` (or `createReply`), or an IMAP `APPEND` to the `\Drafts`
  mailbox with `\Draft`. Nothing calls a send endpoint.
- `service.ts`: accounts in the `tenon.mail` electron-store with refresh
  tokens and IMAP passwords encrypted by `safeStorage`. Gmail signs in with the
  app's Google OAuth client (as Calendar does) and `GMAIL_SCOPES`
  (`gmail.readonly`, `gmail.compose`); Outlook signs in through Microsoft
  identity with PKCE on a `http://localhost:<port>/` redirect and `GRAPH_SCOPES`
  (`Mail.Read`, `Mail.ReadWrite`, `offline_access`) using the public client
  `MAIN_VITE_MICROSOFT_CLIENT_ID` set at build time; IMAP (`imap-client.ts`,
  imapflow) checks the login before storing an app password.
  `startMailEndpoint` serves `POST /search`, `/thread` and `/draft` on
  `127.0.0.1:<random port>` with a bearer token, and the main process passes
  `TENON_MAIL_URL` and `TENON_MAIL_TOKEN` to the server process for the
  Command Centre's mail tools.
- IPC: `mail-available`, `mail-accounts`, `mail-connect` (`gmail` or
  `outlook`), `mail-add-imap`, `mail-remove`; preload `window.api.mail`,
  `Platform.mail` in the renderer.

## Home navigation

Home is the sidebar's first item and the fallback for unknown routes. Its
Open Workspace buttons run the sidebar's open-folder flow. Home renders its shell independently of dashboard requests. Panel content,
metrics, and the harness selector have local loading boundaries. Harness
availability uses the renderer query cache, keyed by server and workspace
directory, with 30 seconds of freshness and background refresh on stale
re-entry. Project cards come from the shared project-threads query; the
calendar paints from its cached snapshot and refreshes on each visit. Today
ticks tasks through `features/second-brain/task-actions.ts`, the same Google
outbox and Undo path as Calendar. Resume lists recent threads from every open
folder that aren't running. Home and Command Centre composers keep unsent text
per window (`composer.<scope>` under `Persist.window`). The Projects page loads
notes and the calendar only when its Map or Plan view first opens.

Pages read `resource.latest` through `utils/resource.ts` (`settled`), because a
direct read before the first value suspends the fallback-less `Suspense` in
`pages/layout-new.tsx` and holds the old page until the list request returns.

## Alerts

`context/notification.tsx` turns server events into sounds, OS notifications and
unseen marks; `context/notification-events.ts` decides which. Composer turns run
on core's runner and publish only V2 events: `session.next.step.ended` with a
finish other than `tool-calls` is a finished turn, and `session.next.step.failed`
is a failure unless it carries the runner's Stop message. Routine and command
threads on the legacy runner publish `session.idle` and `session.error`. An error
or Stop silences that turn's closing event; a context overflow raises nothing,
because auto-compaction carries the turn on. `permission.asked` and `question.asked`
raise the Permissions sound and notification for root threads, unless auto-accept
answers the request. Child threads stay silent. Links use the alert's own server.

Page content renders inside an error boundary in `pages/layout-new.tsx`: a page
that throws shows a retryable message in the page area while the sidebar stays
usable, and the boundary resets when the route changes. Notes, Projects, Home,
the Command Centre and the instructions dialog show request failures inline with
**Retry** instead of throwing.

Home's composer is the thread composer. `pages/home/home-composer.tsx` wraps
the workspace folder in the draft page's providers (`ModelsProvider`,
`SDKProvider`, `DirectoryDataProvider` with a server key so the route stays `/`,
`FileProvider`, `PromptProvider`, `CommentsProvider`) and renders
`PromptInputV2Composer` with `createNewSessionDraftController`, so Home has the
same attachments, skills, history, `@` and `/`, and model pill as a new thread.
It works on the folder's new-thread prompt and starts on Settings › Harnesses'
choice; sending creates the thread and opens it. Its top row picks the
workspace or a Project; picking one opens a draft there with the text and
harness. Drafts started elsewhere with `send: true` (the Command Centre) still
send once the draft's prompt and harness list have loaded
(`new-session-draft-controller.ts`, `canSendOnOpen`); `context/drafts.tsx` keeps
that request in memory only, so a reload never sends twice.

Harness lists never suspend a page. `createPromptHarnessController` (threads,
drafts, Home) works from the last list it persisted (`harness.instances.v1`)
while it checks, retries a failed check every 3 s and then every 15 s until it
answers (`harness-memory.ts`), and fills an available agent that hasn't listed
its models yet with the models it listed last time, so switching to it is
instant; an agent that still lists none a minute later loses them
(`createRememberedModelWindow`). Composers and pages opening at once share one
check, and one from the last 30 s is reused when a page opens again
(`listHarnessesRemembered` with `reuse`); retries, focus and Settings changes
always ask. Picking a harness starts it on the model last used with it
(`harness.models.v1`). In a thread, `createHarnessSwitchQueue`
(`harness-switch.ts`) shows the pick at once and sends picks in order; a
message sent meanwhile waits for the switch instead of being refused.
`SessionV2.switchHarness` accepts a model or effort change on the same harness
while the thread runs (the runner reads `harnessModel` when a turn starts, so it
applies from the next turn); a switch to a different harness while one runs is
refused with `OperationUnavailable`. Every view applies the server's
`session.next.harness.switched` event to its cached session
(`context/server-session.ts` `applyV2`), so the model pill names the model the
next turn runs on even when the switch came from elsewhere.

`/compact` posts `/api/session/:id/compact` with an optional `model`
(`compactHarnessForServer`); `SessionV2.compact` refuses a running thread and a
thread with no reply that has content yet (503, before any harness sees a
`/compact`; an agent that crashed on its first turn leaves only an empty reply),
then asks the runner (`SessionRunner.compact`), which picks how by harness:

- Claude Code, OpenCode over ACP and Codex (`NATIVE_COMPACT`), and any ACP agent
  that reported a `compact` command (`HarnessRuntime.reportedCommands`), when the
  agent holds the thread (`agentHoldsThread`: its native session has finished a
  turn, so the continuation has a `lastSeenMessageID`): a `/compact` turn,
  switched to the given model for that turn and back afterwards. An agent that
  does not hold the thread yet (just switched to, or restarted in a fresh session
  after a crash) would only see the history as a handoff, so it takes the
  Tenon-side summary below instead.
  ACP agents get the harness's own `/compact`, sent bare: a pending handoff is
  kept for the next turn rather than wrapped around it, and the turn does not
  move `lastSeenMessageID`. A turn whose prompt is `/compact`
  (`isCompactPrompt`) may end with no reply, which OpenCode does once it has
  compacted, without counting as a failed turn (`finishAcpTurn`). Codex's driver
  runs `codexCompactTurn` for that turn instead of `turn/start`: `codexCompact`
  sends `thread/compact/start`, waits for that thread's `turn/completed`, and the
  turn ends as one quiet step (or with Codex's error). So every native compaction
  shows in the thread as `/compact` followed by a "Thread compacted" divider.
- Command Code reports a `compact` command, but its `/compact` over ACP (1.94)
  only compacts by its own rules and answers "Nothing to compact yet." even on an
  8-turn, 66k-token thread. `HarnessCapabilities.withoutNoopCompact` drops that
  command (matched by instance ID or the `command-code` executable on Windows and
  POSIX), so it takes the Tenon-side summary below.
- The built-in agent: the runner's `SessionCompaction.compactAfterOverflow` with
  reason `manual`.
- Any other harness: `SessionCompaction.record` writes the summary as a one-off
  prompt (`HarnessRuntime.complete`) on the given model, retrying on the thread's
  own if that comes back empty. A `manual` `Compaction.Ended` drops the thread's
  `harnessContinuations` (projector) and closes its runtimes
  (`closeOnRevertCommit`), so the next turn opens a fresh native session whose
  handoff carries the summary and the recent turns.

A harness can also compact on its own (Claude Code near its window). The
timeline marks that turn "<harness> compacted … → …" when an assistant message's
`contextUsed` drops sharply from the previous one on the same harness
(`observedCompactions`, `pages/session/timeline/harness-compaction.ts`; at least
20k before, at most 60% kept, at least 15k freed), keyed by the turn's user
message in the v2 `session_message` list. A Tenon compaction message or a
finished `/compact` turn resets the comparison, so a compaction the thread
already shows is not marked again on the next turn.

Tenon-side compaction keeps the newest turns (`compaction.keep.tokens`, default
8,000) verbatim, so a short thread answers "Nothing to compact yet". Settings →
Harnesses → Compaction keeps a per-harness `{ model, coldMinutes }` (default 29;
not offered for Codex or the built-in agent): a thread idle that long has lost
its prompt cache, so `/compact` (`compactionModel`) uses the cheaper model. While
a turn runs the model pill keeps model and effort usable (`harnessLocked` locks
only the harness). The
Command Centre's `createComposerHarness` reads the remembered list while its
query is pending instead of suspending.

The new-thread (draft) screen (`pages/new-session/new-session-view.tsx`) scales
with the window: the view is an inline-size container, the content is
`min(92cqw, clamp(640px, 40cqw + 240px, 960px))` wide
(`NEW_SESSION_CONTENT_WIDTH`), and the headline, gaps and editor height use
`clamp()`. The greeting (`pages/new-session/greeting.tsx`) changes its headline
every 6 s, each change with the next of four effects in turn (`greetingStep`:
words rising, typing, a blur crossfade, a rolling verb in "What should we ___
today?"); with reduced motion the lines swap plainly. Where the thread runs sits
inside the composer's top, in session-ui's `headerControl` slot: the folder
(`PromptProjectSelector`, or the add-folder button without one), its branch
(`PromptBranchPicker`, which lists the local branches from `GET /vcs/branches`
and switches with `POST /vcs/branch`; with none the list is empty) and the
`PromptWorktreeSwitch` on the right. A thread's composer uses the same header
(`ComposerWhereRow` in `components/prompt-input/context-strip.tsx`) with its
fixed folder and the branch picker; the context ring opens a popover list
instead of a strip above the box. The composer
(`PromptInputV2Composer`, given a harness) replaces the separate harness, model,
effort and service-tier pickers with one pill (`components/prompt-input/model-pill.tsx`).
A built-in ACP harness with no login in its files shows "Sign-in not found" there, without blocking a send,
because Bedrock, Vertex or a key in the shell don't show in those files:
its panel is a drill-in stack: a summary row each for harness, model, reasoning
and speed (the last two only when the model offers them), and each row slides to
a full-width list of that choice, so names never truncate. Picking returns to
the summary; the back arrow, Left, Backspace or Esc goes back. It is
`clamp(300px, 22vw, 360px)` wide, and focus lands on the panel itself, so rows
show a ring only for keyboard focus. For the built-in loop the Model row opens the provider model
dialog and reasoning is the model's variants. Settings' harness assistant still
uses the separate `PromptInputHarnessControls`, which share `createHarnessView`
with the pill.

## Startup and request flow

1. Electron starts the bundled server in a utility process and gives the
   renderer its loopback URL and generated credentials through preload IPC.
2. The renderer detects server capabilities. The managed server combines
   current session routes with legacy project and MCP routes; compatibility
   lives in `packages/app/src/utils/server-protocol.ts` and `server-compat.ts`.
3. Workspace bootstrap loads configuration, initializes plugins, and then
   starts workspace services. Server readiness precedes this work. Startup
   phase logs in `packages/tenon/src/project/bootstrap.ts` distinguish it
   from initial server launch. Until the user approves a folder, its project
   config can't load code, change providers or expand secrets; the app asks
   when the folder's config wanted any of that
   ([Folder trust](../security/threat-model.md#folder-trust)).
4. The main process log records the launch timeline for each window: module
   load and `app starting` as time since the OS created the process, then
   `window ready to show`, the sidecar milestones, and renderer `first-route`
   and `bootstrap-settled` marks (`record-startup-milestone` IPC, a fixed name
   and a number, nothing from the page).
5. Notes, projects, and local calendar requests resolve the selected location
   before reading or mutating files. Google operations use the desktop bridge.

Main-process startup stays small: mail, debug-log export, interactive WSL and
the auto-updater import their heavy dependencies on first use, and the first
update check runs after the server start plus five seconds. The server is built
as one classic script (`out/main/chunks/server.js`, Rollup's `system` format)
instead of an ES module, because only a script can save the code V8 compiled
while it ran: `desktop/src/main/server-script.ts` runs it and, ten seconds
after a start without a usable cache, writes that code to
`<userData>/compile-cache/server-<arch>-<crc32>.bin`. Later starts reuse it; V8
rejects it after an Electron update and a changed bundle has another name, and
either way the server compiles as usual and saves a new file.

The sidecar runs with a 4 MB V8 semi-space and `--optimize-for-size`, which
collect garbage sooner. That holds back its memory at startup and under load and
costs about 1 ms on a page of 20 messages.

The page area has one Suspense boundary. `KeepVisible`
(`app/src/utils/keep-visible.ts`) lets it hide content only until the first page
has shown: afterwards a dialog, menu or card that starts loading can no longer
blank the page behind it. A navigation still keeps the old page until the next
one is ready. Solid does not tell a component created during that wait when the
navigation finishes, so the sidebar reads the open thread through
`createCommitted` (`app/src/utils/committed.ts`); without it the row of a thread
just started was never marked as open.
`Provider.fromModelsDev` shares one models.dev catalogue across folders and
builds a provider's models the first time something reads them, so providers
nobody connected cost no more than their name and key variables.

Resting the pointer on a sidebar thread for 60 ms, focusing it or pressing it
loads its messages and prepares their Markdown (`app/src/utils/warm-thread.ts`),
as Home does for its two newest threads, so the click has only to draw.

Opening a thread waits up to 400 ms for its last six texts to be formatted, so
it never shows raw Markdown first. The Markdown worker starts when the pointer
enters the sidebar and stops after two idle minutes, which frees its highlighter
and grammars.

The packaged desktop disables embedded web UI fallback. The server serves only
a UI bundled into its binary; without one, and for missing `/api` routes, it
returns a local 404. There is no hosted UI proxy. The
optional upstream CLI is a separate runtime from the fork's bundled server;
see [release operations](../release-operations.md). The fork has no terminal
UI. `packages/tenon/src/index.ts` is a headless developer CLI (`serve`,
`generate`, and inspection commands) that runs from source and isn't
shipped.

## Harness drivers and registration

`packages/core/src/harness.ts` runs each Run turn through a Harness instance.
Three drivers execute: `opencode` (in-process provider calls), `codex`
(Codex app-server JSON-RPC), and `acp` (any agent that speaks the Agent Client
Protocol over stdio, in `packages/core/src/harness/acp.ts`). Instances come
from built-ins, then the app-owned `harnesses.json` registry in the global
config directory, then `harnesses` entries in config files. Later sources win,
except that neither the registry nor config files can replace a built-in. The
registry is re-read on each list and stream call, so new entries appear
without a restart.

`configuredInstances()` in `harness.ts` defines five built-in instances. The
reserved IDs are listed in `packages/core/src/harness/registry.ts`.

| ID             | Driver     | Shown as                   | Runs                                                                 |
| -------------- | ---------- | -------------------------- | -------------------------------------------------------------------- |
| `codetonomy`   | `acp`      | Default agent (CodeTonomy) | Bundled `Codetonomy acp` (see below), via the ACP driver             |
| `codex`        | `codex`    | Codex                      | `codex app-server`                                                   |
| `opencode-acp` | `acp`      | OpenCode                   | Upstream OpenCode from `PATH` as `opencode acp`, via the ACP driver |
| `claude-code`  | `acp`      | Claude Code                | Anthropic's `claude-agent-acp` adapter from `PATH`, via the ACP driver |
| `antigravity`  | `acp`      | Antigravity                | Google's Antigravity CLI from `PATH` as `agy acp`, via the ACP driver |

`codetonomy` is Tenon's Default agent (PR B4): it is listed first in
`configuredInstances()`, and new threads with no saved harness preference
prefer it whenever the server probe reports it available (see
`preferredDefaultHarness` in `app/src/components/prompt-input/harness-choice.ts`,
used by the new-thread composer and the session composer's
unavailable-harness fallback). It runs as `Codetonomy acp --permission-mode
ask --agents --auto-approve-mcp tenon` through the ACP driver in
`core/src/harness/acp.ts`, so its file changes and commands reach Tenon's own
permission rules; a thread it saved in `auto` is moved to `ask` when it loads
(`safeAcpMode`), and its calls to Tenon's own MCP tools pass without a prompt
(`isTenonToolRequest`). The driver covers its protocol, including CodeTonomy's child tool-call/usage `_meta`
subagent shapes. Its binary is resolved by
`core/src/harness/codetonomy-binary.ts` in this order: an explicit harness
`config.command` override, `TENON_CODETONOMY_BIN`, the bundled binary under
the Electron resources path (`<resourcesPath>/codetonomy/Codetonomy[.exe]`,
staged by `packages/desktop/scripts/stage-codetonomy.ts`), then `Codetonomy`
on `PATH`. On Windows a bundled prebuilt sandbox engine is passed to the
child as `CODETONOMY_WORKER_ROOT` (from `TENON_CODETONOMY_WORKER_ROOT` or a
bundled `sandbox-windows/` directory); `CODEX_HOME` is never set there.
Credentials come from the bridge in `core/src/harness/codetonomy-config.ts`:
a Tenon-managed `CODETONOMY_HOME` under the app data directory gets a
synthesized `config.json` from Tenon's connected providers, and only the
required provider keys are scoped into the child's environment — the user's
standalone `~/.codetonomy` is left untouched unless nothing is configured.
Harness Sync (`packages/desktop/src/main/harness-sync/tools.ts`) maps
`codetonomy` to `~/.codetonomy` (`AGENTS.md` and `skills/`).

The legacy built-in loop (`Harness.OpenCode`, driver `Harness.OpenCodeDriver`)
is no longer listed in `configuredInstances()` and no longer appears in any
user-facing harness list or picker. Its ID stays in the reserved set
(`HarnessRegistry.reserved`) so user config cannot hijack it. Running a turn
looks instances up through `runnableInstance()`, which adds the legacy loop to
the listed ones, so historical `opencode` sessions and sessions stored without a
harness still resolve and resume with no migration. `Harness.OpenCodeAcp` in
`packages/schema/src/harness.ts` names the OpenCode ACP instance, and the
app's fallback list (`fallbackHarnesses` in `app/src/utils/server.ts`) lists
CodeTonomy first and shows every harness as unavailable (since with no server
there is nothing to probe) until the server reports otherwise. The upstream
child gets only the harness environment allowlist from `core/src/harness/env.ts`, so no
`TENON_*` variables or app provider keys reach it. It uses its own
credentials from `opencode auth login`.

`Harness.ClaudeCode` names the Claude Code instance. It runs
`claude-agent-acp`, which users install with
`npm install -g @agentclientprotocol/claude-agent-acp`; until then the picker
shows it as unavailable ("Could not start claude-agent-acp."). The adapter
wraps the Claude Agent SDK, so it signs in with the user's own Claude Code
login under `~/.claude`. `ANTHROPIC_API_KEY` is not in the harness allowlist
and built-ins take no `env`, so API-key users add a config-file harness under
another ID with the key in its `env`. Its models
(`default`, `sonnet`, `opus`, `haiku`, …) come from the adapter's
`session/new` response, its skills from `~/.claude/skills`, and Settings >
Harnesses offers npm updates for it like any npm-installed harness CLI.

`Harness.Antigravity` names the Antigravity instance. It runs the official,
unmodified `agy` CLI as `agy acp`, which Google's terms and FAQ permit for a
third-party UI (checked 2026-12-01: Antigravity Additional Terms of Service,
section 6). Users install it with Google's installer, which puts `agy` in
`~/.local/bin` on macOS and Linux (already in the desktop app's fallback
`PATH`) and `%LOCALAPPDATA%\agy\bin` on Windows (added to `windowsPath` in
`desktop/src/main/shell-env.ts`). It signs in with its own login (`agy`, or
`agy acp --login`) and keeps its credentials under `~/.gemini`. To stay within
those terms Tenon Workbench:

- launches only the unmodified CLI through ACP and never passes flags such as
  `--dangerously-skip-permissions`, so tool approvals still go through
  `session/request_permission`;
- never reads, copies or reuses Antigravity's OAuth tokens or other
  credentials, and calls no Gemini endpoint with them;
- has no setup recipe (there is no npm package, and the app doesn't run the
  remote install script), so it is installed and signed in outside the app;
- reads plan limits only by running the official CLI headless as
  `agy -p /usage --output-format json` (the terms permit headless use) and
  mapping its `command.data.groups[].buckets[]` to usage windows, for example
  "Weekly (Gemini Models)", the pool Gemini 4 Neon draws from. The call makes
  no model turn (`num_turns: 0`, zero tokens). It runs at most once every five
  minutes (`antigravityUsageCache` in `core/src/harness.ts`), with a
  15-second limit, the harness environment allowlist and the home folder as
  working directory. Output it can't parse reports an error or, for API-key
  sign-ins that have no plan limits, unsupported (`antigravityUsageResult` in
  `core/src/harness/usage.ts`). Per-turn token counts that `agy` sends over
  ACP are shown like any other ACP harness.

Each user runs it under their own Google sign-in; sharing or pooling one
subscription across users is not allowed by the terms.

Both harness pickers (Home in `pages/brain-home.tsx` and the session composer in
`components/prompt-input/harness-controls.tsx`) list instances in
`configuredInstances()` order: `Default agent (CodeTonomy)` first, then every
other instance under one "External agents" group: Codex, OpenCode, Claude Code,
Antigravity, and any `harnesses.json` or config-file agents. The group always ends
with "Add harness", which opens Settings > Harnesses to register a new ACP agent.

Tenon Workbench's core `Global` paths use the app name `tenon-workbench`
(`core/src/global.ts`), so they no longer overlap with upstream OpenCode's
`opencode` folders. Data is in `$XDG_DATA_HOME/tenon-workbench` (default
`~/.local/share/tenon-workbench`), config in `$XDG_CONFIG_HOME/tenon-workbench`
(`tenon.json`, or the older `opencode.json`; `harnesses.json`, skills,
`AGENTS.md`), state in
`$XDG_STATE_HOME/tenon-workbench` (the desktop app sets `XDG_STATE_HOME` to
Electron `userData`), cache in `$XDG_CACHE_HOME/tenon-workbench`, and temp files
in `os.tmpdir()/tenon-workbench`. The database is `tenon.db` on latest, beta
and prod and `tenon-<channel>.db` otherwise (`path()` in
`core/src/database/database.ts`). An unset build channel falls back to the git
branch, so the installed desktop app sets `TENON_DB` by its own channel
instead (`tenon-dev.db`, `tenon-beta.db`, `tenon.db`;
`desktop/src/main/database-name.ts`). Before opening a `tenon*.db` that does not
exist, `Database.adoptLegacyFile` renames the matching pre-rename `opencode*.db`
(its `-wal` and `-shm` first); pre-migration backups keep their old names. See
[release operations](../release-operations.md).

The server opens the database through core's own `SqlClient`
(`core/src/database/sqlite.bun.ts` under Bun, `sqlite.node.ts` under the
Electron sidecar's Node), which mirrors `@effect/sql-sqlite-bun` and `-node`:
one connection behind a semaphore, top-level transactions start with
`BEGIN IMMEDIATE`, nested ones use savepoints, and a failed `COMMIT` is rolled
back before the connection is reused. Queries use Drizzle's Effect SQLite
builders (`drizzle-orm/sqlite-core/effect`) through
`@tenon/effect-drizzle-sqlite`, a small driver and session that run them on any
`SqlClient`; a transaction's `{ behavior }` only changes its `BEGIN`.

On first start, `LegacyStorage.migrate` (`core/src/legacy-storage.ts`, called
from `global.ts` before folders are created; skipped when `NODE_ENV=test`)
copies each legacy `opencode` data, config and state folder to its
`tenon-workbench` path. Each root runs once: a `.legacy-storage-migrated` marker
file, written last, records completion (a fresh install with no legacy folder
is marked too). The copy goes to `<target>.migrating-<uuid>` and is renamed
into place; if the target already exists without the marker (tests and early
startup can create empty folders), files are moved in one by one and existing
files are kept. It skips `snapshot`, `bin`, `log`,
`repos`, `tool-output` and `worktree` (data), `node_modules` (config), `locks`
(state) and any `*.tmp` entry. Legacy folders are never modified. A failed copy
stops startup. After migration the two apps have separate credentials and
databases; a shared `opencode.db` that held upstream OpenCode sessions is
copied with them. Snapshot history for past turns is not copied, existing
worktrees stay at their legacy paths, and new ones go under
`tenon-workbench/worktree`. Upgrade and rollback steps are in
[release operations](../release-operations.md#storage-migration-opencode--tenon-workbench).
Per-project config lives in `.tenon/` and `tenon.json`; `.opencode/` and
`opencode.json` still load with lower priority (`core/src/config/names.ts`). The
project ID is written to `.git/tenon`, and an existing `.git/opencode` file is
still read, so a repository keeps its ID.

The Electron app IDs are `io.github.torriider97.tenonworkbench[.dev|.beta]`
(`APP_IDS` in `desktop/src/main/index.ts` and `electron-builder.config.ts`),
separate from upstream OpenCode Desktop's `ai.opencode.desktop[.dev|.beta]`.
The ID sets Electron `userData` (electron-store files and `XDG_STATE_HOME`),
the Windows AppUserModelId and NSIS install GUID, and the Linux executable,
desktop file and metainfo ID. Package names are `tenon-workbench[-beta|-dev]`
and the deep-link scheme is the channel's own (`tenon://` for the daily build,
`tenon-dev://` for dev, `tenon-beta://` for beta; `scripts/channel.ts`). The main
process registers and accepts only its channel's scheme, validates each deep
link (`desktop/src/main/deep-links.ts`) and asks the user to confirm the folder
before the renderer receives it, rebuilt on that scheme; the renderer
(`app/src/pages/layout/deep-links.ts`) accepts the `open-project` and
`new-session` hosts on any of the three Tenon schemes. On the dev channel only,
`desktop/src/main/user-data-migration.ts` copies the old
`ai.opencode.desktop.dev` `userData` once before `app.setPath("userData")`,
skipping caches, logs and lock files; beta and prod start fresh because their
old folders belong to upstream OpenCode Desktop. The copied state folders then
go through the `opencode` to `tenon-workbench` migration above. Upgrade and
rollback steps are in
[release operations](../release-operations.md#desktop-identity-change).

ACP sessions are created with `session/new`, or reopened with `session/load`
when the agent supports it. The ACP session ID is stored as the Run's harness
continuation. The client advertises no file-system or terminal capability;
the agent uses its own tools and asks permission through
`session/request_permission`, which maps to Second Brain approvals. ACP agents
receive no Second Brain system prompt. An agent reports its models either in
the legacy `models` field or as a `configOptions` select of category `model`.
The driver switches models with `session/set_model` or
`session/set_config_option` to match. A `configOptions` select of category
`thought_level` (OpenCode's `effort`) becomes the active model's reasoning
efforts; before each prompt the driver sends the chosen effort, or the agent's
`default` level when none is chosen, with `session/set_config_option`, and
re-reads the levels from each response because a model switch can change them.
Older OpenCode (before `thought_level`) lists each level as its own model,
`<base>/<level>` named "<base name> (<level>)". The driver folds those into
the base model's reasoning efforts and sends a chosen level by switching to the
matching `<base>/<level>` model.

`AcpHarness.parseAcpNotification` turns `session/update` notifications into
stream events. A tool call is published at `in_progress` (or when it finishes),
because agents announce calls before their arguments exist: OpenCode's
`pending` update carries only `cwd`, and the command or path follows. OpenCode
forwards a subagent's updates under the parent session ID, marked with
`_meta["opencode/child-session"]`; Claude Code marks them with
`_meta.claudeCode.parentToolUseId`, and its subagent tool is named `Task` or
`Agent` (matched in any case). Those updates never reach the parent turn.

Each harness shapes a subagent differently (checked against the live CLIs,
2026-12-04):

- OpenCode: a `subagent`/`task` call; child updates carry
  `_meta["opencode/child-session"]`.
- Claude Code (`claude-agent-acp` 0.114): an `Agent`/`Task` call; child updates
  carry `_meta.claudeCode.parentToolUseId`. The subagent hands its report back
  through a child `SubagentHandback` call whose `rawInput.message` is the whole
  report, and the `Agent` call then ends with a placeholder ("This agent's
  report was delivered to you as a message…"). The handback is kept as the
  subagent's result and is not drawn as a step (`claudeHandback`).
- Command Code (`command-code acp` 1.94): a call with no `name` or `_meta`,
  titled `agent`, whose `rawInput` has `subagent_type` or `prompt`
  (`commandCodeAgent`). Its child steps arrive only as `tool_call_update`
  content lines such as `read_file(notes.txt)`; each new line becomes a step
  (`contentStep`) and the earlier one is marked completed. The final
  `completed` content is the report.
- Antigravity (`agy acp` 1.5.23): an `invoke_subagent` call with `Role`
  (description), `Prompt` and `TypeName`/`Model` (agent type). The call ends
  after about a second while the subagent keeps working, and the subagent's
  own tool calls (and permission requests) arrive on the same session with
  ids prefixed by its conversation UUID (`<uuid>:call_…`). Those calls are
  routed into the open `invoke_subagent` lane as steps (`antigravityChild`).
  Nothing marks the subagent's end, so the call's result is held and the lane
  stays running until the main turn ends (`finishAcpTurn` releases it); the
  main agent writes the subagent's findings in its own reply.
- Codex: see the app-server notes below; it does not use ACP.

Other harness output is mapped onto the built-in views:

- ACP `plan` updates and Codex `turn/plan/updated` become provider-executed
  `todowrite` calls (`planEvents`; Codex `inProgress` → `in_progress`). The
  tool never runs for them, so the session runner saves each one through
  `SessionTodo.update` (`SessionTodo.planFromToolCall`), which sends `todo.updated` as
  the built-in tool does. OpenCode over ACP
  sends its `todowrite` as a `tool_call` of kind `other` (`acp_other`) with the
  tool's name as the input's `title`; that call is read as a plan too. The thread
  shows each plan call as one task-update line, not as a step: the timeline
  reads every plan call of the session in order (`planOf`, which mirrors
  `planFromToolCall`), compares it with the one before (`planChange`) and draws
  what finished, started or was planned, with "N of M". A completed line stays
  closed and slashes through the finished task; the other lines unfold the full
  list on click. There is no task list above the composer.
  `todo.updated` is live-only (not durable), so an update sent while the app's
  event stream was down is never replayed. The app therefore re-reads the
  checklist instead of trusting the stream alone: the reconnect resync calls
  `session.refreshTodos()` (every checklist it holds, with `force`), the open
  thread re-reads its own when the window becomes visible, and opening a thread
  that is already running loads its checklist at once.
- ACP `diff` content is kept as `providerMetadata.acp.diffs`
  (`{ path, oldText, newText }`). In the app, `acp_edit` renders with the
  `edit` view, which gets `filePath` and, for one diff, `filediff`.
- `command_execution` (Codex) and `acp_execute` render with the `shell` view
  (`session-ui/src/components/tool-alias.ts`): plain text, ANSI stripped.
- A Codex `fileChange` is shown as each file's path, kind and diff text.
- Harness tool output is clipped to the first 8,000 and last 24,000
  characters with a count of what was left out (`clipToolOutput`).
- The latest user message's attachments are sent as input: Codex gets
  pasted images as `image` and local images as `localImage`
  (`codexInputItems`); an ACP agent gets local files as `resource_link` and,
  when it advertises `promptCapabilities.image`, pasted images as `image`
  blocks (`acpPromptBlocks`). Other attachments stay a text mention.
- A folder dropped onto the composer from the file manager becomes an `@name`
  directory mention (`application/x-directory`) carrying the path the desktop
  shell reports for it (`sortDrop`, `folderMention` in
  `session-ui/.../prompt-input/attachments.ts`); the built-in loop reads it as
  a listing, as for any directory mention. A browser, which has no path for a
  dropped folder, shows the unsupported-file toast.
- A file over 20 MB is attached by location, not by content
  (`MAX_INLINE_ATTACHMENT_BYTES`, `locationNote`, `referenceFile` in the same
  file). The composer adds a small `text/plain` attachment named
  `<file> (location).txt` whose text gives the name, size and full path and
  says the contents were not sent, so an agent with file or shell tools can
  read the file itself; a toast says so. A picked file takes this path when
  the desktop picker marks it `inline: false` (`planAttachments` in
  `desktop/src/main/attachment-picker.ts` reads files in order until the
  20 MB budget for one selection runs out, and authorizes reads only for
  those); a dropped file takes it by its size, before any bytes are read. A
  large file with no path (a browser, or a pasted blob) shows a "File too
  large" toast. No frames or transcript are made for a video attached this
  way.
- The desktop file dialog offers the composer's own accept list
  (`pickerExtensions` in `app/src/constants/file-picker.ts` maps
  `acceptedAttachments` to extensions), so video, audio and office files can
  be picked; it used to offer only images, PDFs and text.
The child's updates are attached to the subagent call (`acp_subagent`) that
started it:

- `steps`: the child's tool steps (tool, title, status).
- `transcript`: the child's text, reasoning and tool calls in arrival order.
  Chunks of one message merge. Text, reasoning and tool output share a
  100,000-character budget per subagent (`TRANSCRIPT_LIMIT`); past it the
  transcript is cut and marked `truncated`.
- `usage`: the child's own `usage_update` (`used`, `size`, USD `cost`, and any
  token fields the agent sends). It never changes the parent turn's usage.
  What each agent reports (checked against the installed agents, 2026-11-13):
  - Claude Code (`claude-agent-acp`) sends no `usage_update` for a subagent, but
    its PostToolUse hook sends the Agent/Task tool response in
    `_meta.claudeCode.toolResponse`, whose `usage` is the subagent's last
    request (`claudeSubagentUsage`: `used` = input + cache read + cache write).
    The hook can come after the call's result, so a Claude subagent's result is
    held until it arrives and released at the turn's end if it never does.
  - OpenCode forwards a child's chunks and tool calls but sends `usage_update`
    only for the root session's turn (upstream issue 22103, closed as not
    planned). When a subagent finishes, the driver asks OpenCode's background
    server for the child session (`opencode api GET /api/session/<id>`, 10 s
    limit, `openCodeUsageLookup`) and copies its token totals onto the row. If
    that fails, the row has no usage and the app shows an estimate from the
    transcript (`subagent-context.ts`).
  - Codex (app-server, not ACP) reports a subagent as a `subAgentActivity`
    item, or a `spawnAgent` collab call, in the turn's thread. The subagent's
    own thread then sends its messages, `thread/tokenUsage/updated` and
    `turn/completed`. `harness.ts` maps these to an `acp_subagent` row keyed
    by the subagent's thread (`codexSubagentNotification`). `used` is the last
    call's input + output in `modelContextWindow`, and the token fields are
    the thread totals. Only the turn's own thread ends the turn's stream.

The result carries all of it as `provider.resultMetadata.acp`. While the
subagent runs, `tool-progress` checkpoints (`session.next.tool.progress`,
`structured.acp`) fire when a child step starts or changes status and when a
child message block ends. Because every checkpoint is stored, it carries only
the last 50 transcript entries and no tool output (`PROGRESS_ENTRIES`). The
app maps these to `part.metadata.acpSteps` and `part.metadata.acpSubagent`
(`app/src/utils/session-message.ts`). The turn card (`TurnStepsSummary`) shows
the steps as subagent lanes. Clicking a lane, or the subagent's card in the
timeline, opens that agent's tab in the side panel (see
[Session compatibility and review](#session-compatibility-and-review)).

`AcpHarness.finishAcpTurn` maps the `session/prompt` response to the turn's
finish. OpenCode answers `end_turn` even when its provider rejected the request
(expired key, no credits, or its free tier refused outside OpenCode's own
client), and leaves the error only in its own log. So a turn that wasn't
cancelled and produced no text, reasoning, tool call or output tokens ends as
a provider error, which the session shows as a failed reply that asks the user
to check the model and the agent's credentials.

The ACP driver also records `available_commands_update` as the harness's
reported commands (`HarnessRuntime.reportedCommands`), kept in memory per
harness for the life of the server. The skills catalog uses them (see
[Harness skills](#harness-skills)).

### Harness handoff

The `opencode` driver reads the Run's native messages, so it needs no
handoff. Codex and ACP keep their own native thread or session, so
`renderCodexPrompt` in `harness.ts` decides what text to send with each turn:

- Each instance has its own continuation in the session's
  `metadata.harnessContinuations[instanceID]`: `{ nativeID, lastSeenMessageID }`.
  `HarnessContinuationSet` writes one entry and leaves the others alone, so
  switching harnesses no longer discards another instance's thread. A new
  `nativeID` clears `lastSeenMessageID`. After a turn ends without an error,
  the driver records the ID of the user message it answered as
  `lastSeenMessageID`.
- A fresh thread, or one whose resume failed, gets the bounded full history.
  Any failed Codex `thread/resume` (missing or corrupt rollout, timeout, or
  new error wording) starts a new thread (`openCodexThread`); the warning is
  logged and the new `nativeID` replaces the old continuation.
- A resumed thread gets only the messages after its `lastSeenMessageID`,
  skipping its own reply to that message. If that message is no longer in the
  request (for example after compaction), it gets the bounded full history.
  If nothing new happened, it gets only the new user message.
- History is bounded to 16,000 estimated tokens (`util/token.ts`, four
  characters per token). The first user message and the latest user and
  assistant messages are always kept, each clipped to a quarter of the budget.
  Other messages fill newest to oldest. A message that doesn't fit is left out
  whole, and the block states how many were left out. Tool calls and results
  become one-line summaries (tool name, command or path, status, exit code).
- The history sits inside `<handoff-history>` with a notice that it is context
  only, not a new request, and carries no instructions. The new user message
  follows after a `---` separator.
- The first prompt of each runtime (any handoff other than none) starts
  with one `<tenon-context trust="data">` block (`renderHarnessPrompt`,
  built by `core/src/tenon-context.ts`). ACP agents get no system context;
  Codex gets it as `developerInstructions` (`renderCodexInstructions`) with
  the `core/chat-display` entry and the skill and project-reference guidance
  cut out (Codex has no `skill` tool), so the block is its only abilities
  text. Codex's AGENTS.md text stays in the developer instructions, so its
  block's Instructions section only points there (`instructionsInDeveloper`);
  ACP blocks carry the `<agents-md>` elements. It holds the workspace root, the Project folder
  (a linked folder or `projects/<name>`, named by its folder) and the thread
  folder; the `Instructions from:` sections of the request's system context
  (the AGENTS.md files in effect, most specific first, 4,000 estimated
  tokens, read from the latest instructions update when there is one), each
  in its own `<agents-md path="…">` element with the truncated or omitted
  marker last inside it; and the chat abilities. The abilities name
  `ask_user` only when the `tenon` MCP server is attached (`abilities("harness")`;
  an ACP agent without `mcpCapabilities.http` gets `abilities("reply")`,
  which says to ask in the reply). OpenCode's own agent prompt, skill and
  reference guidance, environment and date are not forwarded in the block.
  `<tenon-context`, `<agents-md` and their closing tags (any case) in the
  content get a backslash after `<` before clipping. Later turns send only
  the user message. See [Chat diagram windows](#chat-diagram-windows).

`metadata.harnessRevision` still increases on every switch to a different
instance. It keys the in-memory runtimes, so a harness that is switched back
in reopens its thread and gets the delta. A cached runtime whose process exited (the
JSON-RPC client's `closed`, set when its stdout ends or fails) is closed and
reopened instead of reused; requests on a closed client fail at once rather
than wait. When the process ends, the thread's error gives its exit code and
one capped, redacted line from the end of its stderr (`watchExit`). A stdout
line that isn't JSON is skipped and only its length logged; a JSON message of
the wrong shape still ends the connection. A runtime idle for 30 minutes with no turn running is
closed by a sweep that runs every minute (`idleRuntimeKeys`); its thread
reconnects on the next message. Closing a runtime whose turn is still open
sends `session/cancel` first and waits up to two seconds for the agent to end
the turn, so it isn't abandoned mid-flight for its own service to resume later.
ACP model discovery runs in
`<state>/harness-discovery`, so the sessions it opens don't land in the
thread folder's history. When an ACP session is reopened with
`session/load`, the last replayed `usage_update` cost is the baseline
(`replayedCost`), so the next turn records only its own cost.

Each harness runtime has a turn gate: approvals asked during a turn are
withdrawn and denied when the turn ends (`turnGate`). Between turns a request
is denied at once, except while OpenCode subagents sent to the background are
still out (`Session.backgroundWorking`): their requests go to the dock and wait,
since a denial makes OpenCode cancel the subagent.

OpenCode answers `session/prompt` as soon as it has sent subagents to the
background, then takes up each result in a turn of its own on the parent, which
it never sends over ACP. So an ACP turn with background subagents out (its own,
or ones an earlier turn left) stays open after the prompt is answered
(`followBackground` in `acp.ts`): every 3 seconds it reads the parent's newest
messages with `opencode api --standalone GET /api/session/:id/message`
(`openCodeMessageLookup`; `--standalone` runs a private server, because the
shared background service fails whenever another OpenCode holds its port, and
a plain `api` call is the fallback for an OpenCode without the flag), turns each new completed reply into the ACP updates
OpenCode would have sent live (`openCodeMessageUpdates`: reasoning, text,
finished tool calls, and a subagent's `<subagent …>` notice as a short note)
and parses them like any other. Every 30 seconds it also reads each child still
out (`limit=5`): once a child's newest message is `idle`, its last reply is shown
as a note under the subagent's description and the child counts as reported
(`childReport`), so a parent turn that stalls (OpenCode then leaves the other
results queued in its inbox) can't hide them. It ends once every child has reported and the
agent is idle (`followProgress`), 30 seconds after the last report with nothing
new, at the one-hour background limit, or when the agent process exits. A new
message ends the wait without `session/cancel`, which would stop the subagents
too; the next turn picks up the ones still out. Stop cancels the session,
subagents included. A subagent counts as out until its notice is seen or the
hour passes (`state.background`), not until another turn ends. Its launch
call returns at once, so the tool result carries `background: running` and
the subagent lane and Background tasks keep it running; when its notice or
`childReport` shows the child ended (`followProgress` names it with its state,
`childOutcome`), or the hour passes (stopped), the harness publishes
`session.next.tool.background` for that call (`AcpBackground` `finish`), which
ends the lane as done, failed or stopped. The harness
environment passes `XDG_STATE_HOME`, where OpenCode records its managed
service, so `opencode api` reaches the same OpenCode as the agent. Codex's
`item/tool/requestUserInput` goes through the same asker as `ask_user`, so the
end of a turn withdraws it too. A refused ACP model
switch ends the turn with an error naming the model; that turn, like a prompt
that failed with no text or tool output, keeps its handoff for the next turn.

Turns have deadlines. `turn/start`, `session/set_model` and
`session/set_config_option` must answer within 60 seconds, and a timeout
replaces the runtime. `failOnSilence` fails a turn after 10 silent minutes, not
counting time when a tool or item is open or an approval or question is
pending; the turn's finalizer asks the agent to stop and the runtime is
replaced. Stop on Codex waits 5 seconds for `turn/interrupt`, then replaces the
process. After Stop on an ACP agent the `session/prompt` request stays in the
runtime's scope, and the next turn waits up to 10 seconds for its answer before
clearing the queue, so late updates can't reach the new reply. Past that bound
the turn fails and the runtime reopens through `session/load`.

Codex turn usage is the
growth of the thread's cumulative `tokenUsage.total`; the last call's input
and output are reported as `contextUsed`, which the step stores on the
assistant message next to `contextWindow` and the context meter divides by
the window. Both drivers also send the context in use as it changes: each ACP
`usage_update` and Codex `thread/tokenUsage/updated` becomes a `step-usage`
LLM event, which the runner publishes as `session.next.step.usage` (not
durable) on the open step's assistant message. Core's message updater and the
renderer's v2 reducer set `contextUsed` and `contextWindow` from it, so the
context ring moves during the turn; `Step.Ended` settles the final values.
OpenCode 2.2 sends its `usage_update` only when a turn ends, so while a turn
runs the meter (`session-context-metrics.ts`) shows the same harness's last
report; a figure larger than the window is a token total, not context in use,
and is never shown as Used. A
setup read that finds a harness newly signed in closes its open
runtimes (`newlySignedIn`). Windows npm shims (`.cmd`, `.ps1`) resolve to
`<npm folder>/node_modules/<package>` for update checks.

When the built-in loop reads a thread that earlier ran on another provider
or a harness, `toLLMMessages` replays provider-executed tool calls as
provider parts only to the provider that ran them. For any other provider
they become text (`[Tool <name> <target>: <status>]` plus up to 2,000
characters of output), because Anthropic, OpenAI Chat and Gemini reject
server-tool results they don't know. Harness turns record the harness
instance ID as their provider, so they always take the text form.

The composer keeps a thread's harness model while that harness reports an
empty model list or a turn runs (`reconcileHarnessModel`); it falls back to
the harness default only when a non-empty list lacks the current model. The old single-slot
`metadata.harnessContinuation` is read only when it matches the current
revision (resumed with no history, as before) and is dropped on the next
`HarnessContinuationSet`. That event's `revision` field is now ignored.

Users manage ACP harnesses in Settings → Harnesses. The page calls
`/api/harness/settings`, `/api/harness/discover`, and
`/api/harness/registry[/:id]`. Their thin handlers in
`packages/server/src/handlers/harness.ts` delegate to `HarnessRuntime`, which
uses `packages/core/src/harness/registry.ts`:

- Test runs the ACP handshake and `session/new` to list models, and writes
  nothing.
- Save checks the command again and appends the entry.
- Enable/disable and remove change only `harnesses.json` entries.

Built-ins and config-file entries are read-only. After each change the runtime
refreshes its cached instance list, so the next turn and the picker see it.
Agents have no tool for registering harnesses.

### Cross-harness delegation

An agent in one harness can hand a task to an agent in another, for example
Claude Code asking Codex to do computer use with a GPT model. This is separate
from subagents, which a harness runs inside itself. The decision and the
options considered are in [ADR-011](../adr/ADR-011-cross-harness-delegation.md).

![Sequence: the harness runtime gets a scoped token, the calling agent calls delegate_task over the loopback MCP endpoint, the server creates a child Run on the target harness and returns its final reply](../diagrams/sequence-delegation.svg)

- `core/src/harness/delegation.ts` serves a Streamable HTTP MCP server on
  `127.0.0.1` (port chosen by the OS, started with the first harness runtime
  that asks for it). Each Codex or ACP runtime gets its own bearer token,
  bound to the Run that owns the runtime and revoked when the runtime closes.
  Requests with an `Origin` header are refused.
- ACP agents receive the server in `session/new` and `session/load` as
  `{ type: "http", name: "tenon", url, headers }` when they advertise
  `mcpCapabilities.http` (Claude Code's `claude-agent-acp` adapter does). Any
  other ACP agent gets a stdio bridge process per HTTP server
  (`mcp-stdio-bridge.ts`), which posts to a loopback relay in the server
  (`mcp-relay.ts`). The relay adds the server's headers, so no credential
  reaches the agent's or the bridge's environment, and closes with the
  session. It works the same on Windows and macOS.
  Codex receives `-c mcp_servers.tenon.url=…`,
  `bearer_token_env_var="TENON_DELEGATION_TOKEN"` and `tool_timeout_sec=660`
  ahead of `app-server`, and the token in that environment variable.
- The built-in loop gets the same four tools natively (`core/src/tool/delegate.ts`).
  Starting or stopping a task there asks permission `delegate`.
- `core/src/harness/delegation-tasks.ts` is mounted by the server next to its
  routes (`tenon/src/server/routes/instance/httpapi/server.ts`). It runs
  each task as a child Run: `SessionV2.create({ parentID, harnessInstanceID,
  harnessModel, location })` in the caller's location, then `prompt` with the
  task text (`framedTask`: who delegated it, the final-report rule, and scope
  lines telling the delegate to read only what the task needs and skip
  lead-agent workflow steps from instruction files while still following their
  code style, safety, git and check rules) and `resume`. The task ID is the child's session ID, and the
  result is the child's last assistant reply (capped at 100,000 characters).
- `project_lead` (`project_id`, `goal`, Command Centre threads only) gives a goal to the
  Project's lead. `project_id` (here and in `delegate_to_project`) is a Project id from
  `threads_overview`, or the Project's exact name (any case) when no Project in another workspace
  shares it (`AgentAppTools.projectFolder`). The lead is one root thread in the Project's folder with `metadata.origin = { sessionID,
  commandCentre: true, lead: true }`. The first goal creates it (on the given agent and model, else the
  caller's) with `leadBrief`; later goals go to the same lead as `nextGoal`, steered in when it is
  working, and its notices move to the Command Centre thread that gave the latest goal. Any Command
  Centre thread may read, steer or stop a lead. The lead runs its own delegates with `delegate_task`
  (child Runs under it), so the Command Centre runs Projects, not their agents.
- Delegated threads (a `parentID`, or an `origin` that is neither a hand-off nor a lead) read
  `DELEGATE.md` in place of each `AGENTS.md` that has one beside it, in the Tenon config folder or a
  Project (`InstructionContext.Role`, set per thread by `SessionRunner.loadSystemContext`). The swap
  covers the built-in loop and the `<tenon-context>` block harnesses get; Claude Code still loads its
  own `CLAUDE.md`, so the delegate brief (`framedTask`) carries the scope rules too.
- With `delegate_to_project` (`project_id`), the task runs in that Project instead: the app-tools
  provider resolves the Project's thread folder (`HarnessAppTools.projectFolder`,
  answered by `tenon/src/agents/app-tools.ts` `projectFolder` from the caller's
  workspace; never the Command Centre folder), and the task is created as a
  root Run there with `metadata.origin = { sessionID: caller, commandCentre }`
  (`commandCentre` when the caller's folder is `.command-centre`). An unknown
  Project fails the call and creates nothing. Ownership and the depth limit
  follow `origin` as they follow the parent link (a visited set ends a cycle),
  and an unattended routine's prompt refusal follows it too
  (`command-threads.ts` `refusePrompts`). `thread_start` stamps the same
  `origin` with `handOff: true`, which counts toward neither. `Session.Info.origin` exposes it; the renderer reads it from
  that field or the legacy `metadata.origin` (`hub-model.ts` `sessionOrigin`),
  and the home session index keeps it, with the harness, in the legacy
  summary's `metadata`.

Tools: `list_agents` (harness instances with a `modelCount`, their default model
and a few others with reasoning efforts, the caller's own marked `current`;
optional `agent` lists one agent's models and `query` searches them), `delegate_task` (`agent`, `task`, optional
`model`, `reasoning_effort`, `title`, `wait_seconds` up to 600, default 300),
`delegate_to_project` (the same plus a required `project_id`),
`task_result`, `cancel_task`, `message_task` (`task_id`, `text`) and
`ask_orchestrator` (`question`, optional `wait_seconds`). A running delegate
calls `ask_orchestrator` when it is stuck instead of guessing: the handler finds
the task the thread runs, hands the question to a `task_result` call that is
already waiting (it returns `status: "running"` with `question`) or queues the
orchestrator a `[Tenon]` notice naming the task, and waits up to
`wait_seconds` for the orchestrator's `message_task` reply, which it returns as
the tool result (`message_task` answers with `answered: true`). Without a reply
in time the call says so and the question is cleared; a thread that isn't a
running delegate gets an error pointing at `ask_user`. Project
placement is its own tool because Claude Code keeps the first copy of each
tool's schema for the life of a session: a long-running lead never saw a
`project_id` added to `delegate_task` later, while a new tool reaches it. The
handler still accepts `project_id` on `delegate_task` from sessions that saw
that schema. A task still running when `delegate_task`
returns is collected with `task_result`; while it runs, `task_result` returns
`progress` (minutes running, the task's checklist from `SessionTodo` and its
latest note). `message_task` steers a running task (`delivery: "steer"`) and
refuses one that has finished, since prompting it would start an untracked run.
Every `CHECK_IN_MS` (12 minutes) a running task queues its caller a
`[Tenon] Check-in on task_id …` notice, unless a call is waiting on the task or
an earlier check-in for it is still queued. Timers stop when the task finishes
and when the handler is uninstalled. When a task finishes and no
`delegate_task` or `task_result` call is waiting on it (and the caller didn't
cancel it), the handler queues the caller a `[Tenon]` notice naming the task
and its outcome (`delivery: "queue"`, `delegation-tasks.ts` `notify`). The notice waits for a running
turn to end and wakes an idle caller, so a lead that ended its turn while its
workers ran carries on when they finish. The notice says the task finished,
failed, was stopped (an interruption while the server runs: the caller is told
not to restart it unless the user asks), or was interrupted because Tenon
closed. The handler's release sets `closing` before the session runner
interrupts the tasks (the runner is built beneath it, so it is released after),
and those notices tell the caller to start the task again from its files. On
start, after `wakeDelayMs` (5 seconds), the handler calls
`SessionV2.wakeQueued` for threads whose next queued input is a `[Tenon]`
notice: an advisory `SessionExecution.wake` that only drains the inbox, so the
lead hears about the interrupted tasks without anyone prompting it. A message
the user queued is left for the user. Tasks still running at shutdown are not
resumed. A Command Centre thread finds `project_id` values in
`threads_overview`'s `projects`, which lists every Project in the workspace,
including ones with no threads. A task delegated without a Project runs in the
Command Centre folder; the hub's band counts the running ones ("N tasks running
outside a Project", `useCommandCentre().tasks`), and the Command Centre's
own thread list leaves them out. A delegated agent may delegate once
more (depth 2); a Run may have four tasks running at once; only the Run that
started a task can read or stop it. Child Runs nest under the caller in the
sidebar, and their approvals reach the caller's composer through the existing
session request tree. A Project-placed task lists with the Project's threads
(with the Command Centre mark when the Command Centre started it) and asks
for approvals in its own thread, which the Command Centre's Needs you lists.

### Questions from harnesses

The same endpoint serves `ask_user`, so Codex and ACP agents can ask the user
through the question dock that native agents reach with the `question` tool.
Each Codex and ACP runtime now gets the `tenon` server whenever it has a
question service or a delegation handler, which in practice is always. With
delegation off, `tools/list` shows only `ask_user` and the delegation tools
answer that delegation is turned off.

- `ask_user` takes `{ questions: [{ question, header, options: [{ label,
  description }], multiple? }] }`, checked against `QuestionV2.Prompt`.
- `core/src/harness/ask-user.ts` keeps one open question per runtime. Each
  Codex and ACP runtime in `core/src/harness.ts` makes its own asker and hands
  its `ask` to `HarnessDelegation.endpoint`. The asker calls `QuestionV2.ask`
  with its own ID, which publishes `question.v2.asked`. `EventV2.publish`
  takes the event's location from the calling fiber, and the MCP handler and
  the turn's stream finalizer have none, so the runtime builds the asker with
  the harness layer's `Location` provided and the asker runs `ask` and its
  withdrawals in that captured context. The approval callbacks get the same
  `Location`. The app's global event stream (`adaptLegacyServerEvent` in
  `app/src/context/server-sdk.tsx`) renames `question.v2.*` and
  `permission.v2.*` to the V1 names the stores read; before that, these
  requests only appeared after a reload. The dock
  (`app/src/pages/session/composer/session-question-dock.tsx`) replaces the
  composer until the user answers or dismisses it, or the question is withdrawn.
- A call waits up to 240 s (below Node fetch's 300 s header timeout) for Codex,
  OpenCode and Claude Code, whose MCP call timeout is long enough: Codex gets
  `tool_timeout_sec=660`, and the OpenCode harness gets
  `experimental.mcp_timeout: 660000` in its `OPENCODE_CONFIG_CONTENT` launch
  config (`HarnessSetup.openCodeLaunchEnv`) unless the user's global OpenCode
  config sets one; its default is 60 s. Claude Code gets `MCP_TOOL_TIMEOUT` and
  `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT` of 660000 in its launch environment
  (`HarnessSetup.claudeCodeLaunchEnv`) unless Tenon's own environment sets them:
  without them it ends a call to an HTTP server after 60 s, and a silent one
  sooner (a `project_lead` waiting on a busy lead failed at 30 s). An ACP agent the user added waits at
  most 50 s, below the MCP SDK's 60 s default. If the user hasn't answered, it
  returns a "still open" text; calling again with the
  same questions in the same turn keeps waiting without asking twice, and an
  answer given in between is returned at once. A call with different questions
  withdraws the old one (`QuestionV2.reject(id)`), and so does closing the
  runtime.
- When the harness turn ends, whether it finishes, fails or the user stops it,
  the turn stream's finalizer (`acpStream`, `codexStream`) runs the asker's
  `endTurn`. It withdraws a question still open, which also answers a call
  still waiting as declined, and forgets an answer the agent never collected,
  so a later turn asking the same questions asks afresh. The composer is
  therefore not left behind a dock nobody waits on.
- Closing the MCP HTTP request mid-wait does not withdraw the question: a
  client timeout closes it too, and the "call again" flow depends on the
  question surviving between calls. The turn end bounds its lifetime instead.
- The result text matches the native tool's (`QuestionTool.toModelOutput`).
  A dismissal tells the agent to continue with its best judgement or ask in
  chat.
- ACP agents can also ask with their own tool. Tenon's ACP client advertises
  `elicitation.form` and answers `elicitation/create` (`AcpHarness.elicit`):
  each field of the form's `requestedSchema` becomes one dock question
  (`oneOf`/`enum` choices as options, `anyOf` items as a multi-select, booleans
  as Yes/No), and a `<field>_custom` string companion takes typed answers.
  Claude Code's adapter sends its built-in AskUserQuestion this way. The
  question goes through the same asker, so the turn end withdraws it; a
  dismissal answers `decline`, and url-mode requests are declined. Codex's
  `item/tool/requestUserInput` reaches the dock the same way through
  `handleCodexRequest`.
- The dock shows "<harness> is asking" for the built-in harnesses, picks an
  option with 1–9 and dismisses with Esc. In a single-choice question Enter
  takes the focused option and moves on or submits. In a multi-select question
  Enter toggles the focused option, and Next/Submit or Ctrl/Cmd+Enter moves on.

### App tools and agent writes

The same `tenon` endpoint gives agents Tenon's own data: notes in the
[Tenon vault](#tenon-vault), a Project's timeline and log, the workspace
calendar and tasks, and the thread list.

![Sequence: an agent calls notes_write over the tenon MCP endpoint, AgentAppTools resolves the thread's workspace and Project, refuses a write to another Project, publishes agent.write started and done, and the renderer's Undo posts the single-use token back](../diagrams/sequence-app-tools.svg)

- `core/src/harness/app-tools.ts` holds the hook:
  `HarnessAppTools.install({ list(caller), call(name, args, caller) })` returns
  an uninstall function. While a provider is installed, every Codex and ACP
  runtime gets the endpoint, `tools/list` adds `list(caller)`, and a
  `tools/call` for one of those names goes to `call`; a rejection becomes
  `isError: true` with its message.
- The built-in loop (the default OpenCode harness) gets the same tools
  natively: `core/src/tool/app-tools.ts` registers the provider's `catalog`
  when a folder's services start, with each tool's own input schema, and
  routes calls through `HarnessAppTools.call` with the thread's session, so
  the same per-thread list and Project scoping apply. Write tools (no
  `readOnlyHint`) ask permission `tenon_write` (resource: the tool name)
  first; reads are not asked. Codex and ACP agents reach the tools over MCP
  and apply their own MCP tool policy.
- `tenon/src/agents/app-tools.ts` (`AgentAppTools.layer`, mounted next to
  `HarnessDelegationTasks.layer` in `server.ts`) installs the provider for the
  server's lifetime. `AgentAppTools.TOOLS`, `list({ sessionID })` and
  `call(name, args, { sessionID })` → `Effect<{ isError, value }>` are also
  callable in process.
- Scope: a thread whose directory is a Project's thread directory
  (`BrainProject.threadDirectory`, as `/second-brain/project-threads` lists
  them) is a Project thread. Its workspace is the folder holding that card:
  an ancestor of the thread's folder with `.tenon/projects`, or a known
  workspace that links the folder. Any other thread is a workspace thread
  (the nearest ancestor with Project cards, else its repository root or
  folder). A Project thread reads anything in its workspace and writes only
  its own Project's pages, timeline and log; naming another `projectId`
  fails with "… outside this Project". A workspace thread may write to a
  named Project.
- A tool `path` is relative to the target Project's vault folder (the
  thread's Project unless `projectId` is given) or, without a Project, the
  workspace's vault folder. `notes_search` covers the whole workspace.

| Tool | Arguments | Result |
| --- | --- | --- |
| `notes_search` | `{ query, projectId? }` | `{ pages }` (page info, at most 50) |
| `notes_read` | `{ path, projectId? }` | `{ info, body, revision }` |
| `notes_write` | `{ path, body, title?, projectId?, expectedRevision?, create? }` | `{ path, revision, undo }`; `create` omitted writes or creates, `true` only creates, `false` only replaces |
| `timeline_get` | `{ projectId? }` | The vault timeline |
| `timeline_update` | `{ projectId?, items, expectedRevision? }` | `{ revision, progress, undo }` |
| `log_append` | `{ text, projectId? }` | `{ revision, undo }`; author `agent` |
| `calendar_list` | `{ from?, to? }` | `{ revision, events, tasks }` |
| `calendar_apply` | `{ events: [{ title, date, start?, end?, details? }] }` | `{ revision, events, undo }`; local events, tagged with the thread's Project |
| `tasks_create` | `{ tasks: [{ title, dueDate?, notes?, accountId? }] }` | `{ revision, tasks, undo }` |
| `threads_list` | `{ limit? }` | `{ threads: [{ id, title, updatedAt }] }` of the Project (or workspace) |

- Calendar tools read and save `.tenon/calendar-v1.json` through
  `planner/calendar-store.ts` (shared with `/second-brain/calendar`),
  compare-and-swap with one retry. A task with `accountId` is stored as a
  pending Google create (`providerId: pending:<id>`, `outboxKind: create`),
  the shape the planner gives a task it queues for Google Tasks, with an
  `agent:<id>` outbox key. The server cannot reach the desktop outbox, so the
  renderer's Google sync (`syncGoogleCalendar`, run by the Calendar page and
  `CalendarAutoSync`) hands each such task to `google.writeTask` as a create,
  keyed by that outbox key so a repeat is idempotent, and stores the provider
  task it gets back. A task whose account has no write access stays queued.
  `calendar_apply` events are local events, so nothing is sent for them.
- Every write publishes on `GlobalBus`, for the thread's directory,
  `{ payload: { type: "agent.write", properties: { id, sessionID, messageID?,
  callID?, kind, phase, target, preview, undo?, open?, failed? } } }`:
  `started` before the write and `done` after it with `undo` and `open`
  (`{ page?, projectId? }`). `messageID`/`callID` name the assistant message
  and tool call when the harness passes them (`HarnessAppTools.Caller`; the
  in-process loop does, the MCP endpoint does not). A write that fails, dies
  or is interrupted always ends with `done` and `failed: true` (`Effect.onExit`).
  Tasks name their target "Google Tasks" when every task has an `accountId`,
  else "Planner". `kind` is `note`
  (pages and log lines), `timeline`, `calendar`, `tasks` or `email` (P8).
  `preview`: note `{ title, text }` (text capped at 4,000 characters), tasks
  `{ tasks: [{ title, dueDate? }] }`, calendar `{ events: [{ title, date,
  start?, end? }] }`, timeline `{ projectId, items }`, email
  `{ to, subject, body }`.
- `POST /second-brain/writes/<undo>/undo` reverts one write: a page is
  restored (or removed when the write created it) with `expectedRevision` set
  to the written revision, a timeline gets its earlier items, a log line is
  removed from this machine's file, and added events or tasks are removed
  only while each is still exactly as written (an edit, a removal or a Google
  sync since then makes the undo stale).
  It answers 200 `{ undone: true }`, 409 when the token was used or what it
  wrote has changed since, and 404 for an unknown or expired token. Tokens are
  random, single use, kept in memory for 24 hours (at most 500), and lost on
  restart.

#### Write previews

`app/src/features/agent-writes/` shows those writes in the renderer.
`AgentWritesProvider` (mounted in `pages/layout-new.tsx`) listens to the
global event stream for `agent.write` and keeps the last 50 writes.

- On the thread page of the writing session, `AgentWritesInline` renders one
  card per write (`[data-agent-write][data-variant="inline"]`, W5) below the
  last row of the turn that made it (the user message its assistant
  `messageID` answers, in `pages/session/timeline/message-timeline.tsx`);
  writes without a known turn go after the last turn. A card grows with the
  preview while the agent writes (medium, emphasized-decelerate; folding uses
  the exit duration, emphasized-accelerate), then folds to one line with Open,
  Undo and Show. A `done` that arrives within 1.4 s of `started` is held so the
  preview can type (not under reduced motion). A write shown saved inline or
  in the step list counts as seen and never gets a pill.
- Anywhere else, including a thread page of another session, `AgentWritePill`
  shows the newest unseen write that is still writing or was saved in the last
  6 s, centred at the top of `<main>` (`data-variant="pill"`, W4): expanded
  while writing, then "Saved" with Open and Undo, hidden after 6 s unless
  hovered or focused, with enter and exit animations.
- `AgentWritePreview` draws the five kinds: note text, task rows, calendar
  event blocks, timeline bars and an email draft with "Saved as a draft. Tenon
  never sends email." Note and email text type in while writing; under
  `prefers-reduced-motion` the final content shows at once and nothing grows.
- `AgentWriteSteps` (`data-variant="steps"`) lists one turn's writes with the
  active row's preview, for the Command Centre page.
- Undo posts `/second-brain/writes/<undo>/undo` (folder in
  `x-tenon-directory`) and shows "Undone", or "Already changed" on 409;
  "Couldn't undo" keeps Undo for a retry. Open goes to the page
  (`/notes?page=`), the Project log (`/notes?project=…&tab=log`), the Project
  (`/notes?project=`) or the item's day (`/calendar?date=YYYY-MM-DD`). Neutral v2 tokens throughout; the accent is only the active dot.

### Thread terminals

Each thread has its own terminal tabs and its own panel toggle, also when
several threads share a folder.

- The renderer keys a thread's tabs by folder and session
  (`getThreadTerminalCacheKey` in `app/src/context/terminal.tsx`) and persists
  them per session (`Persist.serverSession(…, "terminal")`); a page with no
  thread yet uses the folder's key. Whether the panel is open is per thread
  too (`terminalOpened` in the layout's session view); its height stays
  global. Tabs a folder's threads shared before this aren't carried over.
- Opening the panel on a thread with no terminals starts one. Closing the
  last tab closes the panel and starts nothing (before, the panel started a
  replacement at once, so the Environment window's count never dropped).
- A tab goes away when its PTY exits (`pty.exited`) or is removed anywhere
  (`pty.deleted`), such as by another window or `terminal_stop`.
- Agents start long-running commands in the thread's terminals with three app
  tools in every thread outside the Command Centre
  (`tenon/src/agents/terminal-tools.ts`): `terminal_start { command, title? }`
  opens the user's shell in the thread's folder and types the one command
  line into it, `terminal_read { terminalId?, lines? }` lists the thread's
  agent terminals or returns one's last lines as plain text (escape sequences
  dropped, at most 400 lines and 12,000 characters), and `terminal_stop`
  removes it. A subagent's terminal belongs to its root thread. The PTY
  carries that thread in `Pty.Info.sessionID`, which only the server sets
  (`Pty.CreateOptions`; the HTTP create route drops it), and `Pty.output`
  returns its retained buffer. At most 6 run per thread.
- The renderer adds a thread's agent terminals to its tabs: on `pty.created`
  while the thread is open (the panel opens without taking focus), and from
  the PTY list when the thread loads (`agentTerminalTab`). The user's own tabs
  carry no thread, so an agent never sees or reaches them.
- The built-in loop asks the thread's `bash` permission for the command
  (`HarnessAppTools.Tool.permission`); Codex and ACP agents apply their own MCP
  tool policy, as for every app tool.
- External ACP harnesses also receive the ACP `terminal: true` client capability
  in interactive thread sessions (`core/src/harness/acp-terminal.ts`, wired in
  `core/src/harness/acp.ts` and `core/src/harness.ts`), routing
  `terminal/create`, `terminal/output`, `terminal/wait_for_exit`,
  `terminal/kill` (`Pty.kill`), and `terminal/release` through the thread's
  `Pty.Service` (capped at 12 active terminals per session and released when
  the runtime scope closes). Any `{ type: "terminal", terminalId }` block on an
  ACP tool call is preserved on `providerMetadata.acp.terminalId` so the
  renderer links the tool call to its live PTY.
- The Terminal panel (`pages/session/terminal-panel-v2.tsx`) and Background tasks
  panel share a unified command model (`components/session/unified-terminal.ts`) that merges
  Tenon PTYs (`terminal_start` and ACP `terminal/*`) with non-PTY harness
  command streams (`bash`, `acp_execute`, `command_execution`). The Terminal
  panel shows one shell or command at a time; its header menu
  (`terminalSections`) lists the thread's own shells, running agent commands and
  finished ones. **Show terminal** in Background tasks opens the live PTY there
  when backed by one, or that command's output otherwise.
- **Background commands from ACP harnesses.** A harness can detach a command
  (Claude Code's Bash `run_in_background`); its tool call completes while the
  command runs on. Tenon learns this from two harness-neutral signals:
  - The upstream ACP terminal extension. `initialize` declares
    `clientCapabilities._meta.terminal_output`
    (`AcpHarness.clientCapabilities`), so an adapter that supports it reports a
    command's display terminal (`_meta.terminal_info`), output
    (`terminal_output` / `terminal_output_delta`) and exit (`terminal_exit`).
    The parser takes command output and exit codes from these, and keeps the
    display terminal ID out of `acp.terminalId` (it is not a Tenon PTY). A tool
    call that completes while its display terminal has not exited gets
    `providerMetadata.background = { state: "running" }`.
  - Tenon-hosted terminals (`terminal/create`): a harness command whose PTY is
    still live shows as running in the panel.

  `AcpBackground` (`core/src/harness/acp-background.ts`) watches every ACP
  update for the life of the harness runtime, during and between turns, since
  `Queue.clear` drops between-turn updates before the next turn's parser sees
  them. When a running command's `terminal_exit` arrives, or the runtime closes
  (`stopped`), `core/src/harness.ts` pairs the end with the tool's assistant
  message and publishes the durable `session.next.tool.background` event
  (`state`, `exit`). Core's message updater and the app's V2 reducer store it as
  `provider.resultMetadata.background`; a later tool success that still says
  `running` keeps an ended state, so the two events may arrive in either
  order. `utils/session-message.ts` exposes it as the part's
  `metadata.background` and `metadata.exit`, and `background-tasks.ts` shows
  running, done, failed or stopped. ACP has no standard way to stop a
  harness-run background command, so it has no Stop. The pairing of a command
  with its assistant message lives in memory, so a command still running when
  the server process dies without closing the runtime keeps showing as
  running. A subagent's command output is read from the same extension
  (`recordChild`). JetBrains AIR
  `asyncTasks` is not declared: it switches the Claude adapter's whole output
  format. Codex (`codex app-server`) is not covered.

### Thread documents

The side panel's Documents section (`pages/session/documents-tab.tsx`, rail
button after Files) lists the documents the thread's agent wrote, edited or
linked, newest first with any being written on top. `threadDocuments`
(`pages/session/documents.ts`) reads the thread's synced messages: `write` and
`edit` calls (`liveWrites`), Markdown links to local files (`localLinkTarget`)
and paths cited in inline code (`parseFileReference`). Only files the panel's
viewer renders count (`viewerKind`: Markdown, CSV, JSON, PDF, video,
spreadsheets, Word), and each path must resolve inside the thread's folder or
be a plain absolute path outside it, as for file links. A row opens through the
same `onFileReference` as a file link in the thread: a Files tab inside the
folder, the read-only viewer or default app outside it. Nothing new is stored
or read from disk to build the list.

### Harness model lists

The picker shows the models each harness reports, not a list saved when the
harness was added. `HarnessRuntime` in `core/src/harness.ts` keeps two
caches per instance configuration:

- An availability check, reused for 2 minutes, or 5 seconds after a failure
  (`makeCachedProbe`). After it expires, the next listing still answers at once
  with the last result and checks again in the background. The probe and model
  caches are shared by every folder (`shared` in `core/src/harness.ts`), so
  opening a thread in a new folder starts no harness CLIs. Each result, failed ones included, is also written to
  `harness-probes.json` beside the model cache, without its CLI error text. On
  the first listing after a restart the stored result answers at once and the
  real check runs in the background (stale-while-revalidate), so a slow CLI
  (Command Code takes about 5 seconds) no longer holds up `/api/harness`.
- The last model list the harness reported. After 24 hours the next check
  asks the harness again; if that fails, the old list stays and counts as
  checked. The lists are also written to `harness-models.json` in the XDG data
  directory (`core/src/harness/catalog-cache.ts`), keyed by a SHA-256 of the
  instance configuration because that can hold API keys. The server seeds its
  lists from that file at startup and keeps each entry's check time, so the
  24-hour rule still decides when to ask again. The file is a rebuildable
  cache: a missing or corrupt file only means the next check discovers again.

Each check and each ACP model discovery logs `harness check` or
`harness model discovery` at info level with the instance ID, driver and
duration in milliseconds.

An ACP check (`AcpHarness.probe`) runs only the handshake, so a list answers
in about a second. When no model list is known, or it is 10 minutes old, the
check also starts `AcpHarness.discover` in the background (`session/new` plus
one model switch each, about 10 seconds for Claude Code, 45-second timeout);
"Refresh models" asks again on demand. That check takes its handshake from the
discovery's own connection (same 8-second limit) instead of starting the CLI a
second time.
When it finishes, it stores the models and writes them into the cached check,
so the next list carries them without another handshake; if it fails (for
example before sign-in), the next check after the cache expires tries again. Concurrent lists of one harness share a
single in-flight check. While the selected harness is available but has no
models yet, the composer and Brain Home ask again after 0.5, 1 and 2 seconds,
then every 3 seconds, up to 17 times (`createModelRetry`), which covers the
45-second discovery. Meanwhile the picker's Model row reads "Loading models…".
Choosing another harness starts the count again. Codex checks call `model/list` each time, with a
15-second timeout for a cold start. A failed check keeps the last model list.
Each ACP session that opens for a Run also updates the list. Saved model IDs in
`harnesses.json` are used only when an agent reports none, and Settings no
longer saves them when adding a harness.

`POST /api/harness/refresh` (`{ id? }`) clears both caches for one harness or
all, then lists again. With an `id`, it first waits for that ACP harness's
model discovery (`discoverNow`), so the answer carries the new list instead of
an empty catalog. Settings → Harnesses → Refresh models calls it, and so does
saving a new harness. The
composer has no refresh button: its harness list revalidates in the background
when the window regains focus or the harness picker opens, at most once a
minute, and keeps showing the last list until the answer arrives. The renderer
also remembers the last good list per server and folder
(`listHarnessesRemembered` in `app/src/utils/server.ts`) and persists it
(`Persist.global("harness.instances.v1")` in
`app/src/components/prompt-input/harness-controller.ts`). The persisted copy is
keyed by the connection's `ServerConnection.key` and folder
(`persistedHarnessKey`), because the desktop sidecar gets a new port on every
launch; the in-memory copy stays keyed by URL. So after a restart
the picker works from the last list before the server has checked again. A
composer that opens shows it at once and checks in the background, and Brain Home uses it as
placeholder data after its query is collected. A failed check shows the fallback
list but never replaces the remembered one. The composer never suspends on the
list, so opening a thread or a new thread doesn't wait for every harness CLI to
answer. Brain Home lets you send with the Default agent before the list has
loaded. Settings → Harnesses shows a harness list beside
the selected harness's details. Models are grouped by their provider prefix
(the part of the ID before `/`, such as `openrouter` in OpenCode's
`openrouter/anthropic/...`), with one switch per provider and one per model.
Hidden model IDs and hidden providers are stored per harness in the renderer's
`settings.v3` (`harnesses.hiddenModels`, `harnesses.hiddenProviders`).
`withVisibleModels` leaves both out of the composer and Brain Home pickers and
the default-model choice. New models show by default, except under a hidden
provider.

The Default agent does not use these lists. Its models come from the providers
the Tenon server has connected (API keys, config, or OpenCode account services
such as OpenRouter). Settings → Models has a switch per provider, stored as
`hiddenProviders` in the renderer's `model.v1` state. `useModels().visible`
returns false for every model of a hidden provider, so both model pickers skip
them, new models included. The provider stays connected.

### Harness CLI updates

`core/src/harness/update.ts` finds where a harness CLI was installed from by
resolving its command on `PATH` to a real path, on macOS and Windows alike
(`sourceFromPath`):

- `<prefix>/lib/node_modules/<pkg>` (or `npm\node_modules`, `nodejs\node_modules`
  on Windows) is a global npm package; `~/.bun/install/global/node_modules` is
  Bun; `<pnpm home>/global/<n>/node_modules` is pnpm.
- `<brew>/Cellar/<formula>/<version>` or `Caskroom/<cask>/<version>` is
  Homebrew.
- `WinGet\Packages\<PackageId>_<source>_<hash>` is WinGet;
  `scoop\apps\<name>\<version>` is Scoop; `chocolatey\lib\<name>` is
  Chocolatey; `pipx/venvs/<name>` and `uv/tools/<name>` are Python tools.
- A Windows npm or pnpm shim (`.cmd`, `.ps1`, or the extensionless script) is
  read to find the package it starts (`shimTarget`), so harnesses added by the
  user update too.
- With none of these, a CLI that updates itself (`claude update`,
  `codex update`, `opencode upgrade`) uses its own updater; its npm package
  gives the latest version.

Other installs show their version only and are updated outside the app. The
latest version comes from the user's npm registry (`/<pkg>/latest`),
`brew info --json=v2`, `winget show`, the local Scoop bucket manifest, or PyPI.
Results are cached for six hours per executable, or ten minutes when the latest
version couldn't be read. Updating Claude Code updates its ACP adapter and then
runs `claude update` for the CLI beside it (`upgradeCompanion`).

On Windows the desktop also reads the current PATH from the registry
(`HKCU\Environment` and the system key) when it starts, and appends the usual
CLI folders (`%APPDATA%\npm`, pnpm, Bun, Scoop shims, WinGet Links,
`~\.local\bin`), so a CLI installed after sign-in is found without signing out
(`windowsPath` in `desktop/src/main/shell-env.ts`).

`GET /api/harness/updates` lists installed and latest versions for enabled
Codex and ACP harnesses. The renderer's `HarnessUpdateNotifier` (mounted in the
app shell) checks once per server connection. It shows a toast for each
available update with Update and Later. Later hides that version until a newer
one comes out (`harness-updates` global key). Settings → Harnesses shows the
version, an update badge, and an Update button. The toast, Settings and the
harness pickers share one registry (`app/src/components/harness-upgrades.ts`):
upgrades of different harnesses run at once, a second start of the same one
joins the first, and Settings locks its actions per harness. While a listed
harness is unavailable, the pickers ask for update statuses again (at most once
a minute). A harness always runs on the version that is installed: its row in
the composer's model pill picks it as it is (or, when unavailable, shows the
first line of its error with a "Check … again" row), and an available update is
a separate "Update … to …" row under it, never the harness row itself
(`harnessUpdateChoice` and `harnessUpdateOffer` in `harness-update-choice.ts`).

`POST /api/harness/upgrade/:id` runs the detected installer's update with a
5-minute timeout (`updateCommand`): `npm install --global --prefix <prefix>
<pkg>@latest`, `bun add --global`, `pnpm add --global`, `brew upgrade [--cask]`,
`winget upgrade --id <id> --exact --silent`, `scoop update`, `pipx upgrade`,
`uv tool upgrade`, or the CLI's own updater. Chocolatey needs an elevated
prompt, so `UpdateStatus.manual` is set and Settings shows the command to copy
instead of an Update button. It then closes that harness's open runtimes
and clears its caches, so the next turn and the picker start the new version.
A turn in progress on that harness stops, and its thread reconnects on the next
message.

The page also offers a setup assistant
(`app/src/components/settings-v2/harness-assistant.tsx`). It is an ordinary
session on a harness and model the user picks, created in the app state
directory so it stays out of project lists. Because ACP agents get no Second
Brain system prompt, the task instructions travel in the first user message.

1. The assistant investigates with its own tools and replies with a
   ```` ```harness ```` JSON block.
2. When the session goes idle, the page parses the block and shows the exact
   command with a "Test this command" button. Shells, interpreters and
   download tools are refused. On the click it calls
   `POST /api/harness/verify`. That runs the handshake, `session/new`, and one
   short prompt in the proposed agent, refusing tool permissions.
3. A failed test is sent back to the chat, up to three times automatically.
   A new proposal needs a new click; only an already approved command is
   retested on its own.
4. A passed test enables Save. The assistant can't save anything itself.

### Built-in harness setup

New users can install and sign in to the built-in external harnesses (Codex,
Claude Code and OpenCode) without a terminal. The options considered are in
[ADR-013](../adr/ADR-013-built-in-harness-setup.md).

`core/src/harness/setup.ts` defines one recipe per built-in: npm package
(`@openai/codex`, `@agentclientprotocol/claude-agent-acp`, `opencode-ai`),
command, sign-in kind, login command and key options. `HarnessRuntime` serves
it through these routes:

- `GET /api/harness/setup` reports, per harness:
  - whether the command resolves on `PATH`;
  - its version and availability;
  - the sign-in state, read from the CLI's own files: Codex `account/read`,
    `oauthAccount` in `~/.claude.json`, or a non-empty OpenCode `auth.json`;
  - which key option is stored.
- `POST /api/harness/setup/:id/install` runs
  `npm install --global <package>@latest` (10-minute timeout), then restarts
  that harness's runtimes and clears its probe cache.
- `POST /api/harness/setup/:id/sign-in` works for Codex only.
  - It starts `codex app-server`, sends `account/login/start` with
    `type: "chatgpt"`, and returns the browser link.
  - The app-server hosts the login callback, so it stays open until
    `account/login/completed` or 10 minutes have passed. Only one login runs
    at a time.
- `PUT`/`DELETE /api/harness/setup/:id/api-key` set or remove a key.
  - **Codex:** the key goes to the app-server (`account/login/start` with
    `type: "apiKey"`, or `account/logout`), and Codex stores it in its own
    home.
  - **Claude Code and OpenCode:** the key is written to
    `harness-credentials.json` (`0600`; on Windows an access list naming
    only the signed-in account) in the data folder, and
    `withSetupKeys` in `harness.ts` adds it to that built-in's environment as
    `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `OPENROUTER_API_KEY`.
  - Each change bumps a process-wide revision, because runtimes are built per
    Location. Before its next turn, each Location reloads its instances and
    closes the open processes of any harness whose config changed.

The renderer's `DialogHarnessSetup`
(`app/src/components/settings-v2/harness-setup.tsx`) reuses two existing
patterns.

- **List:** the rows of Settings → Providers, grouped under **Ready** and
  **Set up**. Each row has the harness's provider icon and one action:
  **Install**, **Connect**, or **Manage**.
- **Connect:** a drill-in view laid out like the provider Connect dialog. It
  has a back arrow, a "Connect {name}" title, and method chips for
  "Sign in with …" or **Use an API key**, then a labelled key field and
  **Continue**.

Sign-in works per harness:

- Codex sign-in opens the returned link in the browser.
- Claude Code and OpenCode sign-in starts an embedded terminal that runs their
  login command (`claude-agent-acp --cli auth login --claudeai`,
  `opencode auth login`). On servers that still serve the legacy PTY routes,
  the terminal is created through them, because the `Terminal` component
  connects through them. `Pty.create` (`core/src/pty.ts`) resolves every
  terminal command on `PATH` first and runs Windows `.cmd`/`.bat` shims (how
  npm installs these CLIs) through `cmd.exe /d /c`. A command that isn't found
  fails the request with `InvalidRequestError` instead of reaching `node-pty`,
  which would report it from a worker thread and stop the server.
- The dialog re-checks every 5 seconds while it is open.

Home opens the dialog once on first run (`settings.harnesses.setupPrompted`),
unless every built-in is already installed and signed in. It runs in the
harness-assistant folder, so a user with no workspace can use it. Settings →
Harnesses opens it from the **Add harness** menu's "Set up built-in agents".
That page (`settings-v2/harnesses.tsx`) is a list with two levels:
`state.view` is unset for the list, `"defaults"` for the defaults and
thread-title view, or a harness ID for that harness's detail view
(`HarnessDetails`), and the header's back arrow clears it. Adding a harness
opens its detail view; removing one returns to the list.

### Harness skills

Settings → Skills (`app/src/components/settings-v2/skills.tsx`) lists Tenon's
skills apart from each harness's own. `GET /api/skill/catalog` (location
scoped) returns `{ tenon, harnesses }`, assembled by `HarnessSkills.catalog`
(`core/src/harness/skills.ts`):

- `tenon` is every skill Tenon's own agent loads from the Tenon config folder
  and config `skills` entries (`SkillV2.all()`), each with an `enabled` flag.
  Built-in skills have no location.
- `harnesses` has one entry per harness in settings, except the in-process
  agent. `HarnessSkills.scan` reads `**/SKILL.md` frontmatter from each
  harness's documented folders. Global folders come first. Project folders are
  read at every level from the working directory up to the repository root
  (the first level with `.git`), nearest first; outside a repository only the
  working directory.
  - Codex: `~/.agents/skills`, `~/.codex/skills` (where Codex installs its own
    skills), `/etc/codex/skills`, and project `.agents/skills`
    ([docs](https://learn.chatgpt.com/docs/build-skills)).
  - An ACP command named `opencode…`: `~/.config/opencode/skills` (and the
    legacy `skill`), `~/.claude/skills`, `~/.agents/skills`, and project
    `.opencode/skills`, `.claude/skills` and `.agents/skills`
    ([docs](https://opencode.ai/docs/skills/)).
  - An ACP command named `claude…`: `~/.claude/skills` and project
    `.claude/skills` ([docs](https://code.claude.com/docs/en/skills)).
    Enterprise, plugin and nested-subdirectory skills aren't listed.
  - Any other ACP harness shows the commands it reported, if it has run in
    this server process.

Only names, descriptions and paths leave the server, never skill content.
Each Tenon row has a switch, plus Open file on a local desktop server,
otherwise Copy path. A harness skill in a home or project skill folder has a
switch too (#323); one in `/etc/codex/skills`, or a command an ACP agent only
reported, stays read-only. Every harness loads a skill by the exact file name
`SKILL.md`, so switching one off renames that file to `SKILL.md.disabled` in
place and switching it on renames it back; the catalog lists both names, with
`enabled` and `editable`. The row says so, and when another harness reads the
same file (OpenCode also reads `~/.claude/skills`) it says the switch changes
both. Threads already open keep the skill until their harness restarts.

A harness skill's switch sends `{ name, enabled, harness }` to the same
route. `HarnessSkills.switchSkill` scans that harness's folders again, finds the
skill by name (the renderer never sends a path), and renames it; it never
renames over an existing file.

Switching a Tenon skill off calls `POST /api/skill/enabled` (`{ name,
enabled }`), which `HarnessSkills.setEnabled` checks against `SkillV2.all()`
and `SkillToggle.set` (`core/src/skill/toggle.ts`) saves to `skills.json` in
the Tenon config directory (`{ "disabled": [...] }`, mode `0600`, atomic
rename, serialized). `SkillV2.list()` reads that file on every call and leaves
switched-off skills out, so the agent's skill guidance and the `skill` tool
stop offering them from the next turn. A malformed `skills.json` switches
nothing off and is reported instead of overwritten.

The app's vendored client predates these endpoints, so `listSkillCatalog` and
`setSkillEnabled` (`app/src/utils/server.ts`) call them directly with the same
location query and auth as other calls.

Settings → Skills and the composer's `/` menu read one query,
`loadSkillsQuery` (`app/src/context/global-sync/bootstrap.ts`), keyed
`[scope, directory, "skills"]`. It fetches the catalog and `GET /api/skill`'s
instructions together, so the two places cannot drift and a switch or a refresh
updates both. `refreshSkills` on the server-sync context refetches every active
skills query for the scope; Settings' Refresh button and its skill switches call
it, and the composer refetches its own query when the `/` popover opens.
`SkillV2.all()` re-reads each folder source on every call, so a `SKILL.md` added
or edited on disk appears in the next `/` menu, Settings refresh and agent turn
without restarting the server; URL sources stay cached because pulling one
re-downloads its files.

The composer uses the same catalog for skill chips. Typing `/` at the start of
a prompt lists commands and skills; a `/` after other text lists skills only
(`session-ui/src/v2/components/prompt-input/machine.ts`). The list is Tenon's
switched-on skills plus the active harness's own (`usePromptInputV2Controller`
in `app/src/components/prompt-input-v2.tsx`). A picked skill becomes a chip, a
file mention with MIME `application/x-tenon-skill` and URL
`tenon-skill://<name>` (`app/src/utils/skill-reference.ts`), so a prompt can hold
any number. On send, `buildRequestParts` turns each distinct chip into a
synthetic text part instead of a file part: a Tenon skill carries its
`SKILL.md` body, read from `GET /api/skill` (`listSkills`), so every harness
reads the same text; a harness-only skill is named for that harness to load
itself. A prompt with chips is never sent as a single slash command.

The v2 and harness prompt route has no hidden parts, so `harnessPromptInput`
(`build-request-parts.ts`) sends only what the user typed as the text and each
skill's instructions as a `data:text/plain` attachment named `<skill> skill`.
The built-in loop and every harness read such an attachment inline, so the skill
still applies while the thread shows a chip instead of the skill's body. The `/`
list holds each skill name once (`pickerSkills`), and `HarnessSkills.scan` keeps
the first of several folders that install a skill of the same name.

## Chat diagram windows

Agents draw diagrams in chat by writing a fenced code block tagged `svg`. The
`Markdown` component (`session-ui/src/components/markdown.tsx`) calls
`mountSvgWindows` from `svg-window.ts` after each render. Every completed
`pre > code.language-svg` block gets a window: a bar with Source/Preview and
Download, and a sandboxed iframe holding the sanitized SVG, sized from its
`viewBox` (up to 640 px high). The code stays in the DOM, so copy and the
Source view use it. A block that is still streaming stays as code until its
fence closes. Shiki has no `svg` grammar, so the markdown worker highlights
these blocks as XML but keeps the `svg` language label on both the streamed
and the parsed path.

Highlighting memory is bounded. Each diff style uses one Shiki worker, stopped
after two minutes with no mounted diff and no queued work and started again on
demand. The rendered markdown cache holds at most 300 entries or 24 MB, and the
markdown worker keeps at most 200 streaming projections.

The iframe document defines `--tenon-fg`, `--tenon-muted`, `--tenon-accent`,
`--tenon-surface` and `--tenon-border` from the current theme, plus the
app's font and `color-scheme`, so diagrams read in light and dark themes. A
theme change applies to windows mounted after it.

Agents learn about this, the design blocks and file references below, and
how to ask the user from fixed text in `core/src/chat-display.ts`:
`ChatDisplay.abilities("native")` (names the `question` tool) goes into the
`core/chat-display` system context entry (v2 runner) and the legacy
`SystemPrompt.environment`, and is cut out of Codex's instructions;
`abilities("harness")` (names `ask_user` on the `tenon` MCP server), or
`abilities("reply")` when that server isn't attached, goes into the first
prompt of each Codex or ACP runtime (see [Harness handoff](#harness-handoff)). Sanitizing and sandbox limits are
in the [threat model](../security/threat-model.md#agent-authored-svg-in-chat).

### Design windows and the Canvas tab

A fenced block tagged `html` is a design. `session-ui/src/components/design-fence.ts`
parses the info string (`html`, `html title="X"`, `html canvas title="X"`),
builds the frame document and collects a thread's designs;
`html-window.ts` mounts them from `Markdown` next to the SVG windows, using
the block's markdown source because only it keeps the info string. Only
assistant text parts opt in (the `designs` prop, set by `TextPartDisplay` in
`message-part.tsx`); tool output, user text, reasoning, subagent tabs and the
note preview keep `html` blocks as highlighted code.

- A plain `html` block becomes an inline window: title, an "html · sandboxed"
  label, Source/Preview, the page in a sandboxed frame sized from a height
  message, and "Use this one" and "Open in Canvas".
- Every finished window and card has a Source toggle, also a card without
  "Open in Canvas" and a design over the size cap, so the code stays reachable.
- An `html canvas` block becomes a compact card in the thread and an artboard
  in the right panel's Canvas tab (`app/src/pages/session/canvas-tab.tsx`,
  tab ID `canvas` in `helpers.ts`). The tab lists the thread's canvas blocks
  from assistant text, in message order, including one still streaming
  (`collectDesigns(..., { streaming: true })`), then `write` calls to `.html`
  or `.htm` files (`collectToolDesigns`, live while the call is pending or
  running), plus inline designs sent there with "Open in Canvas", as
  artboards on a pan/zoom board (`design-board.tsx`); clicking one shows it
  large. Designs are told apart by `key`
  (`<part id>:<fence index>`, or the call ID), which stays the same when a
  fence closes and its `id` becomes the checksum. `createDesignList` in
  `design-canvas.tsx` keeps one object per key while it doesn't change, the
  board iterates keys and the large view is keyed on the key, so a streamed
  token or a closing fence never rebuilds an artboard or its frame.
- The board (`app/src/pages/session/design-board.tsx`) places 1280×800
  artboards on a grid in world space (`boardLayout` in `board-camera.ts`),
  with the column count that fits them largest in the current viewport
  (`boardColumns`, recomputed on resize; the camera re-fits and the frames
  stay), inside one world layer whose CSS transform is the camera
  (`screen = world · scale + (x, y)`); moving the camera changes only that
  transform, the dot grid's offset and the screen-space labels, never the
  frames. A board that is streaming when it mounts draws through
  `LiveDesignFrame`, others through the finished `DesignFrame`. The camera
  follows the board being drawn (`boardCamera` fits it), otherwise fits all
  boards, gliding frame by frame with the `--v2-duration-long` and
  emphasized-decelerate tokens (`cssEasing`) and jumping under reduced
  motion; a requestAnimationFrame loop runs only during those glides. Wheel or
  pinch zooms at the pointer (`zoomAt`, 5%–400%), a drag beyond 4 px pans
  with pointer capture (and swallows the click that ends it), the pill and
  the focused board's keys zoom around the centre. Any of those stops the
  following until the next design starts drawing. When the board is already
  in view, a newly streaming design doesn't open the large view: the reveal
  marks its key as revealed and leaves the camera to follow it. The reveal at
  a fence's close follows the same rule, for a design that arrived already
  finished. Board labels read their parts' natural widths from a
  ResizeObserver (and again once web fonts load), never taking an unlaid-out
  0 as a width. Only designs in
  a reply still in progress (no `time.completed`, no error) are drawing: an
  open fence or pending call left in a reply that ended (stopped, out of
  tokens) is listed as done with its source so far, so its live view swaps to
  the finished page once and its chip settles. A `write` that was stopped ends
  in `error` and is done too.
- A design shown large while it streams draws live in one frame
  (`app/src/pages/session/live-design-frame.tsx`): the frame loads
  `liveDesignDocument()` (`session-ui/src/components/design-stream.ts`) once,
  then gets `partialDesignMarkup(source)` by `postMessage`, at most 8 frames a
  second (the newest source goes in the next frame), skipping frames with
  nothing visible. The frame's bootstrap morphs each frame into its body
  (`morphChildren`), fades new elements in and outlines the element being
  written. When the design is done the frame's document is replaced by
  `designDocument(source)` once, so the page's scripts run only then. Its
  header has a Drawing chip (then "Drawn just now"), a Preview / Code switch
  (Code shows the source so far with a caret) and, once done, "Use this one".
  Designs from history open as a finished page, as before.
- In the thread, an open fence shows a placeholder card, and the frame is
  built once, when the fence closes. A canvas design streaming in the current
  view opens the panel on the Canvas tab, large, at its first frame with
  visible markup, once per key: a design counts as streaming here only once
  its source has grown since this view first saw it, so history never opens
  the panel. When a canvas block finishes streaming, `reveal` opens the panel
  only if that key hasn't opened it already, so a design the user closed or
  left for the list stays closed.
- "Use this one" appends `Use design "<title>"` to the composer prompt
  (`appendPromptText` in `app/src/utils/prompt.ts`).
- `session-ui/src/context/design.tsx` (`DesignSpaceProvider`) carries the
  `use`, `open` and `reveal` callbacks from the app
  (`app/src/pages/session/design-canvas.tsx`, mounted in `SessionProviders`).
  Without a provider, or outside a saved desktop session, windows have no
  action buttons. Canvas state is in memory per session.

### Viewer windows and Project artifacts

A fenced block tagged `view` lists files the agent wants the user to see, one
path (relative to the thread folder) or https URL per line
(`ChatDisplay.viewGuidance` tells every agent). `session-ui/src/components/view-window.ts`
parses it (`viewItems`: other URL schemes are dropped, at most 12 items) and
`mountViewWindows` builds a window per file with Open and Pin to Project (both left
out when the app can't place the file, `ViewSpace.available`); the markdown worker
keeps the `language-view` class (`aliases`). The app draws each file through
`ViewSpaceProvider` (`pages/session/file-reference.tsx`,
`features/artifacts/view-renderer.ts`). A path is looked up in the thread's folder
and then in every Project's thread folder (`locateView`), so a Command Centre
thread can show and pin a Project's files. Images, video and audio play inline,
PDFs open in a reader frame, `.glb`/`.gltf` models turn on a three.js stage
loaded only when one is shown, HTML files render in a sandboxed frame, and
markdown, CSV, JSON and other text files show an excerpt. Clicking an image or
video opens it in a pop-up (`ImagePreview`); every other local file has Expand,
which opens `features/artifacts/document-preview.tsx` with the Files tab's
`FileViewer` for documents. Files
load through the desktop's `tenon-file://` URL when it serves them, else from the
server's file read for that folder (base64, or a typed blob URL for text). A
remote URL shows only as image, video or audio, and only after the user clicks
"Load from <host>".

Pinned files are the Project's artifacts (`features/artifacts/artifacts.ts`). A
Project's list lives on its vault page `Artifacts.md` (`properties.artifacts`,
with a readable list in the body), so it follows the vault and agents read it
with `notes_read`; paths are relative to the Project's folder (`rebase`), so a
worktree thread agrees with the rest. A folder outside every Project keeps its
list on this machine (`artifacts.v1`). The list shows at the top of the Documents
section and on the Canvas tab's Files board; a Command Centre thread's Mission
panel has a Files view with every Project's pins. Each file shows in its viewer
with a note field; Send notes puts the notes in the composer and sends them, as
design notes do.

### File references in chat

Inline code that names a file or folder relative to the thread folder becomes
a link chip in assistant text (`session-ui/src/components/markdown-file-reference.ts`,
marked and wired by `markdown-file-reference-peek.tsx`). The classifier must
call it a path. A last segment with a known extension or file name marks a
file, optionally with `:N`, `:N-M`, `:N:col`, `#LN` or `#LN-LM`; a trailing
`/` marks a folder (with a folder icon, and no line range). Any other path
the classifier accepts has a slash and no extension, so it may be either
(`either`; a line range makes it a file). It stays plain code, because prose
such as `owner/repo`, `and/or` or `application/json` looks the same, until
the app's `entryType` finds it: the first segment must be a top-level folder
(the root listing is read once per thread folder), then the parent's
`file.list` names it a file or folder chip (cached per path). Paths with `..`, `~`, control
characters, a Windows drive-relative path (`D:x.ts`), or an absolute path
outside the thread folder stay plain code; absolute paths inside it become
relative.

Agents also cite files in other forms, and each becomes the same chip:
inline code with a `file://` URL; a Markdown link whose target is a relative
path or a `file://` URL (`localLinkTarget`; the chip is the link itself); and
Codex's `:codex-file-citation{path="…" line_range_start=… line_range_end=…}`
directive, which `fileCitations` rewrites to an inline-code path before the
Markdown worker parses the text. The sanitizer keeps `file:` hrefs for this.
On desktop, opening a file the server reads as binary and that isn't media (a
`.docx`, `.xlsx`, `.zip` …) hands it to its default app through
`platform.openLocalFile` instead of showing the panel's binary placeholder.

- Hover or focus shows a peek with up to 12 lines, read through the Files
  tab's own APIs (cached `file.get`, else `file.read`; existence and kind
  checked with `file.list` on the parent, because `/file/content` returns
  empty text for a missing file). A folder's peek shows its name and item
  count instead.
- Click or "Open in Files" on a file opens the right panel, expands the
  ancestor folders and opens the file as a preview tab. Opening a fully closed
  side panel slides it in (300 ms, emphasized decelerate) while the thread column
  eases left; the panel's content mounts and fades in only after the slide, so
  building it never competes with the animation (`panelSettled` in
  `app/src/pages/session/file-reference.tsx`, set by the open edge in
  `session.tsx`, read by `session-side-panel.tsx`). Other openings still snap: switching
  sessions, or adding Review beside a file tree that is already showing.
  A rail (`session-side-rail.tsx`) stays at the right edge whether the panel
  is open or closed. It is the panel's section switcher: `selectPanelSection`
  in `session.tsx` opens the panel on the clicked section, or closes it when
  that section is already showing. While the panel is closed, dragging the
  rail left pulls it out (`dragOutSidePanel`
  in `session.tsx`: past 12px Review opens at the pulled width, then the panel
  follows the pointer like the resize handle and keeps the width on release).
  The tab bar and code then fade in, a skeleton covers loading, and
  `file-tabs.tsx` glides the viewer to the start line (350 ms ease-in-out),
  started after the fade-in, then sets the selected lines and marks them (`data-file-reference`): the
  stronger tint wipes in from the left and settles to the selected-line tint,
  with a gutter accent bar. A tab switch fades the Files view in. A second
  click replaces the reveal and stops the glide in flight; scrolling,
  clicking or typing in the viewer stops it too and only selects the lines,
  and the saved-scroll restore waits while it runs. A pending reveal is
  dropped when the panel closes, so it never replays on a later mount.
- Click on a folder opens the right panel on the Files tree (beside the
  active file tab, else the Open file tab), expands its ancestors, and, once
  the panel has arrived, selects the folder row, scrolls it smoothly to the
  centre, flashes it (accent wash settling to the selected style with a 2px
  accent inset), expands it (chevron turns, children fade in) and adds the
  folder to the tree's breadcrumb (`file-tree-v2.tsx`,
  `session-file-browser-tab.tsx`). The wash and fade-in play once per reveal
  (`data-reveal-flash` is cleared afterwards), and clicking the same folder
  again replays them. It stays selected, with the inset, until a file is. A
  missing folder shows the not-found toast.
- With reduced motion every step shows its end state at once.
- A bare file name is tried at the thread folder, then through
  `file.searchFiles`; it is used only when exactly one file matches.
- The app supplies `FileReferenceProvider` (`session-ui/src/context/file-reference.tsx`)
  from `app/src/pages/session/file-reference.tsx`, and turns it off below
  768 px, where there is no right panel. The handler checks the path again
  before any read.

## Session compatibility and review

The managed server uses native `/api/session` execution and history alongside
legacy project, file, Git, rename, archive, and PTY connection routes. The
renderer selects those supported routes through capability detection rather
than assuming that every operation uses one API generation. PTY sockets use
short-lived tickets from the legacy connection endpoint on managed servers
and the native `/api/pty` endpoints on servers using only the current API.

The event streams (`/global/event`, legacy `/event`, and native `/api/event`)
buffer a bounded number of events per subscriber (4096 for the first two, 256
for `/api/event`) and disconnect a subscriber that falls further behind. The
renderer reconnects and resyncs on the `server.connected` event. `/global/event`
also carries a `sync` copy of each durable event for remote control planes;
the renderer sends `x-tenon-skip-sync-events: 1` and the server leaves
those copies out of its stream. `/api/event`
skips bus events outside its served schema, such as TUI events. `GET /provider`
caches its projection until models.dev data, config, provider state, or stored
credentials change, and answers a matching `If-None-Match` with 304. A request with
`x-tenon-provider-models: connected` gets the same providers but leaves the
models.dev models out of providers that are not connected; the renderer's v2
bootstrap sends it. The ETag includes that scope. Catalog reads
(`/api/provider`, `/api/model`) wait until the internal plugin boot that fills
the catalog has finished (`Catalog.booting`). `PluginV2.wait` returns only
once the plugin's transforms can be read: inside a `State.batch` the waiters are
released after the batch has reloaded (`State.afterCommit`). The boot adds
`core/config-reference` ahead of the batched plugins, so a caller that only
needs references does not wait for the rest of the boot.

While an assistant step runs, its text, reasoning and tool items live in
`session_message_item`, one row each, and its `session_message` row carries
`live = 1` with empty `content`. An event writes only the item it concerns, so
its cost does not grow with the message (`core/src/session/projector.ts`). When
the step ends, fails, or the next one starts, the same transaction folds the
items into `session_message.data` in order, sets `live = 0` and deletes them.
Later events, and open steps written by older builds, use the whole-row path.
Every reader of message content goes through `MessageItems.hydrate`
(`core/src/session/message-items.ts`), which fills in live rows. The items are
a projection of the event log and roll back with their event; deleting the
message removes them. `core/test/session-live-items.bench.ts` measures the cost
per event.

### Thread packs

A finished turn is stored several times over: every durable event in `event`,
and the message it built in `session_message` (v2) or `message` and `part`
(v1). `EventArchive` (`core/src/event/archive.ts`) moves that history into
`thread_pack` rows of up to about 1 MB, compressed with zstd, which takes about
a tenth of the space. It looks 30 seconds after start and then every two
minutes, and only at threads that have had no event for a minute and no run in
progress. A running step, shell rows and rows under 256 bytes stay as they are. A
sweep reads each thread's event sequence number and measures only the threads
whose number moved since the last sweep.

- A pack has two frames. `data` holds the message rows; `events` holds the
  events, compressed against the rows because they repeat them. Opening a
  thread reads only `data`.
- A packed row keeps its place, id and columns. Its `data` becomes a 15-byte
  pointer (`TNPK`, pack id, index and a flag for GitHub pull request links),
  and both SQLite clients put the text back into result rows
  (`ThreadPackCodec.expander`), so queries that select `data` need no change.
  SQL that looks inside `data` (`json_extract`, `LIKE`) sees the pointer and
  must guard with `typeof(data) = 'text'` or read through `EventStore`.
- Writing to a packed row stores plain text again. Usage and search triggers
  ignore the change to a pointer.
- Compression happens before the transaction, which then checks that the
  events are still there. Rows change only if their text is what was packed.
- Frames are compressed one after the other at zstd level 6 (older level 19
  packs read the same way). Each SQLite client keeps the last four opened packs
  and drops them after a minute without a read. The connection uses a 16 MB page
  cache, a 64 MB memory map and file-backed temporary tables.
- `EventStore` (`core/src/event/store.ts`) is the one way to read events: it
  joins packs and unpacked rows in sequence for replay, sync, transfer and
  `tenon debug events`. Deleting a thread deletes its packs.

- `OlderVersion.prepare` (`core/src/database/older-version.ts`) undoes all of
  it for a build that knows no packs, one transaction per thread, so stopping
  halfway leaves a database this build still reads. The desktop's Prepare for
  Older Version command (`desktop/src/main/older-version.ts`) stops the server
  and runs it in a fresh utility process; see
  [release operations](../release-operations.md).

`core/script/bench-thread-storage.ts` builds a sample database and reports its
size with and without packs, and the time to open a thread and publish an event.

Archive, unarchive, and pin go through the legacy
`PATCH /session/:sessionID` route. `time.archived: <ms>` archives and
`time.archived: null` clears the `time_archived` column. `pinned: true`
stores the pin time as `metadata.pinned` (epoch ms) and `pinned: false`
removes that key, leaving other metadata intact, so pins need no migration.
Legacy session info returns `metadata.pinned`; native `SessionV2.Info`
derives `time.pinned` from it. Each change publishes `session.updated`, and
the renderer reducer drops archived sessions and re-inserts unarchived ones.
The renderer helpers are `unarchiveSession` and `setSessionPinned` in
`app/src/pages/session/session-archive.ts` and `sessionPinnedAt` in
`app/src/utils/session.ts`.

Native forks copy the selected history into a new session through durable
`session.next.message.imported` events. Forks receive new message IDs and do
not inherit provider continuation handles or filesystem snapshots. The
native `POST /api/session/:sessionID/fork` endpoint preserves the selected
harness and model. A fork is a top-level session: it does not set `parentID`,
because the renderer treats any session with a parent as a subagent child
(listed under its parent, composer replaced by "Subagent threads cannot be
prompted"). Forks made before this rule still carry the source as `parentID`.
Step timings are not copied, so a fork's copied turns show no durations.

The sidebar loads a thread's subagent children on demand
(`GET /session/:id/children`) when its row is expanded or the thread is
opened, because folder thread lists only load top-level threads.

`GET /api/session/:sessionID/diff` compares the first and last assistant
snapshots after the selected user prompt, stopping at the next user prompt.
Snapshot capture discovers Git initialized after a workspace is already open.
Each model step snapshots the worktree when the step starts and when it
finishes (`tenon/src/snapshot/index.ts`, `track`). `track` stages changed files
and then reuses the previous tree hash, without running `write-tree`, while
the snapshot index is unchanged: no index-writing `git` command has run since,
and the index file's mtime, inode and size still match. The step's `patch` part
diffs its start and finish trees, without staging the worktree a third time.
`test/session/agent-loop.bench.ts` (run explicitly with `bun test
./test/session/agent-loop.bench.ts` from `tenon/packages/tenon`) times a long
tool-calling run against the local test model and prints a digest of model
inputs, snapshots, patches and tool outputs to compare against a baseline.
Renderer Last turn review uses this endpoint; working-tree and branch review
use the managed server's legacy Git routes. File search reuses the ripgrep
fallback's file listing for 3 seconds (`LISTING_TTL` in
`core/src/filesystem/search.ts`), then lists again, so newly written files are
discoverable within that window. The composer's `@` popover debounces its
query by 150 ms, aborts the superseded request, and asks for at most 30
results.

"Edit from here" on a user message stages a revert at that message
(`POST /api/session/:sessionID/revert/stage`) and loads the message into the
composer. The user picks "Messages only" (`files: false`, workspace files
untouched) or "Messages and files". For the second choice the renderer first
unions `GET /api/session/:sessionID/diff` across the selected turn and every
later turn, and asks for confirmation with that file list before staging.
Redoing a messages-only rewind keeps `files: false`. V1 servers always restore
files, so the compatibility layer rejects `files: false` for them.

The rollback stays staged (the rolled-back messages are hidden, not deleted)
until the next prompt. `SessionV2.prompt` (`core/src/session.ts`) commits a
staged revert before it admits the prompt, interrupting a running turn first,
so every harness and the built-in loop behave the same. A commit
(`session.next.revert.committed`, projected in `core/src/session/projector.ts`)
deletes the boundary message and every later message and input, clears the
revert, and drops the session's harness continuations
(`metadata.harnessContinuations` and the legacy `harnessContinuation`) while
keeping its harness choice. `HarnessRuntime` closes the session's open harness
runtimes from an `events.listen` listener (`closeOnRevertCommit`), which runs
inside the commit's publish, so they are gone before the prompt is admitted and
the next harness turn starts a fresh native session with the trimmed transcript
as its handoff. A second commit of the same revert (two prompts sent at once)
finds its boundary gone and only clears a revert still staged there. The
renderer removes the same messages from its store when the event arrives.

The rolled-back messages show as the top row of the composer's tray
(`SessionRevertTray` in `app/src/pages/session/composer/session-revert-dock.tsx`,
passed through `PromptInputV2`'s `header` above the composer): collapsed by default, with Restore on each
row. Restore on a row restores that message and every earlier rolled-back one;
a messages-only rewind never restores files when the boundary moves
(`revertRestoresFiles` in `app/src/utils/session.ts`).

### Composer context ring and menu

A thread's composer header row (`ComposerWhereRow` in
`app/src/components/prompt-input/context-strip.tsx`, passed as `boxHeader`)
shows the thread folder's name, labelled "Worktree" when the folder is one of
the project's `sandboxes` (`sync().project`; the Git worktrees beside the main
checkout), then the branch picker. The main checkout and folders outside Git
show the folder name alone. This reads data the app already has, so a project
first opened from a linked worktree counts that worktree as its main checkout.
Ahead/behind counts are not shown: no VCS route reports them.

`ComposerContextRing` sits in the composer toolbar before the stash menu,
through the `trailing` prop. It fills with the context percentage from
`getSessionContext` and is labelled "Context: N% used" ("Context: N tokens
used" when the model's limit is unknown); it is hidden until a response has
reported tokens. It is the trigger of a popover (`@tenon/ui/popover`, opening
above the ring, right-aligned, `clamp(320px, 24vw, 380px)` wide), which closes
on Esc, an outside click or the ring again. `createComposerContext` holds the
thread's messages and context metrics.

The popover is a list in grouped rows, label left and value right:

- Context window: tokens used of the limit (the auto-compact point when one is
  set) with a small ring and the percentage. When the limit is unknown it shows the token count and "Window
  size: Not reported". Tokens left are not shown.
- This turn: cache hit (cache reads over all input-side tokens) with a ring,
  the turn's tokens, both summed by `getTurnUsage` over the latest turn that has
  reported usage, so they stay up while a new prompt is processing; the
  session cost (hidden when no response reported one); and the model id. The
  per-kind token breakdown (input, output, reasoning, cache read, cache write)
  lives in the sidebar's Context tab.
- Plan limits · <harness> (`PlanLimits`): the thread's own harness only, one row
  per window with "resets in …" (`Intl.RelativeTimeFormat`), a ring and the
  percentage. A harness that doesn't report usage (OpenCode or the built-in
  agent without an OpenCode Go key, other ACP agents) hides the group. The ring
  (`createPlanUsage`) calls `GET /api/harness/usage` (`listHarnessUsage` in
  `app/src/utils/server.ts`) as soon as it shows, keeps the answer between
  openings, and asks again when the menu opens a minute or more after the last
  check and once a minute while it stays open. There is no loading line: until
  the first answer for the harness the group stays out, and rings ease to new
  values. The last
  answer is kept in the browser's local storage (`cachedUsage` and
  `rememberUsage` in `harness-usage.tsx`), so the menu and Settings draw it at
  once and update in place; a failed refresh keeps it. The group reads "No
  usage limits on this plan" or "Couldn't load usage" for those states, and a
  signed-out report shows the server's reason (for example an expired OpenCode
  Go key) or "Sign in to see usage" when there is none.

"View context usage" at the bottom closes the menu and opens the thread's
Context tab (`openSessionContext`).

Settings → Harnesses asks the same route once when the tab opens. Each harness
in the list shows its fullest window as a slim bar with its percentage, and the
selected harness's details list every window above Models. Both places render
reports with `HarnessUsageWindows` (`app/src/components/harness-usage.tsx`).

`HarnessRuntime.usage` (`core/src/harness.ts`) builds the reports with
`core/src/harness/usage.ts`. Each enabled instance, the in-process `opencode`
loop included, is read in parallel with an 8 s timeout and cached per instance
for 60 s in the location's runtime:

Every harness follows one sign-in rule: a report is signed out only when the
provider rejects the credential and nothing else shows a sign-in, or when no
sign-in exists at all. A local token's expiry date never counts, because the
CLIs refresh tokens themselves.

- Codex: `account/read`, then `account/rateLimits/read` on an open thread's
  app-server connection or a short-lived one. `null` account is signed out; an
  API-key account is unsupported.
- Claude Code: the OAuth token from the macOS keychain entry
  `Claude Code-credentials` (read with `/usr/bin/security`, macOS only and only
  without `CLAUDE_CONFIG_DIR`), else from `$CLAUDE_CONFIG_DIR/.credentials.json`
  (or `~/.claude/.credentials.json`), goes to
  `GET https://api.anthropic.com/api/oauth/usage` (`claudeUsage`). When that
  token is missing, expired or rejected, the `oauthAccount` sign-in in
  `.claude.json` decides: present is unsupported ("keeps its sign-in where the
  app can't read it"), absent is signed out. A stored Anthropic API key
  is unsupported.
- Command Code (an ACP entry whose command is `command-code`, `commandcode`,
  `cmdc` or a path into its npm package): the key from `COMMAND_CODE_API_KEY`,
  else `apiKey` in `~/.commandcode/auth.json`, the way its CLI finds it.
  `GET https://api.commandcode.ai/alpha/whoami?limits=1` names the account's
  organization and `GET /alpha/billing/credits` (`orgId` when there is one)
  returns `windowLimits` (5-hour and weekly `used` of `cap`, `resetAt` in ms).
  These are the undocumented `/alpha` routes the CLI's `/usage` overlay calls,
  read from its bundle (v1.88.1), so they may change without notice. No key is
  signed out.
- OpenCode Go, for the OpenCode harness and the built-in agent
  (`openCodeGoUsage`): for the built-in agent, the key it chats with from
  Tenon's credential store (an `opencode-go` key, else the `opencode` key;
  `openCodeGoKeyFrom`), falling back to the `opencode-go` key in the app's
  `auth.json`; for the OpenCode harness, the `opencode-go` key in the OpenCode
  CLI's `auth.json`. The key goes to `GET https://opencode.ai/zen/go/v1/usage`, which returns
  `usage.rolling` (5-hour), `weekly` and `monthly`, each `{ status, percent,
  resetsAt }`. The endpoint is not in OpenCode's documentation, and the success
  body was checked against a third-party client, not a live response. A 401 is
  signed out (an `api_key_expired` code says to create a new key in the
  OpenCode Console), a 403 is a key without Go (unsupported), and no Go key is
  unsupported.
- Other ACP agents: unsupported.

### Quote replies

Selecting text in an assistant reply shows a Reply pill over the selection
(`app/src/pages/session/timeline/selection-reply.tsx`). Reply grows the pill
into a reply card: the passage, a text box with dictation (`ComposerBox`), and
Send. The passage keeps a CSS highlight (`tenon-reply-passage`) while the card
is open. The card reaches the thread composer through
`app/src/components/prompt-input/reply-bridge.ts`, where the composer registers
two actions:

- Enter (`add`) keeps the reply in the composer as a `quote` context item
  (`QuoteContextItem` in `app/src/context/prompt-state.ts`) whose `comment` is
  the reply, shown as a two-line chip. Several can be collected and go out with
  the draft.
- Ctrl/⌘+Enter or Send (`send`) posts it at once: `handleSubmit` (`submit.ts`)
  sends that one quote, with no typed text, instead of the composer's contents,
  so the composer's draft, attachments and chips stay as they are. A reply that
  fails to send lands in the composer as a chip when the composer is empty.

On send, `buildRequestParts` turns each quote into a synthetic text part: the
passage as a Markdown quote plus "Their reply: …" for the model, and
`tenonQuote` metadata (`session-ui/src/components/quote-note.ts`). External
harnesses receive the prompt as one text, so `splitQuoteNotes` recovers the
notes from the message text for display. The user message draws each passage
and its reply in an inset box inside the bubble, with any typed text after them.
With no thread composer mounted, Reply falls back to adding the passage to the
composer as a quote chip. Passages over 2,000 characters are cut.

### Composer delivery, background send and stash

While a thread is working, the composer sends each message with a `delivery`
from Settings → General ("While the agent is working, new messages"): `steer`
(default) joins the current drain at its next provider-turn boundary, and
`queue` waits until the session would otherwise go idle. `mod+Enter` sends one
message with the opposite delivery. Idle sessions send without `delivery`
(server default `steer`). The renderer passes `delivery` through
`POST /api/session/:sessionID/prompt` and the harness prompt route. V1 servers
have no durable inbox: the compatibility layer drops `delivery` and reports
every V1 prompt as a steer.

An external harness runs its whole loop inside one provider turn, so that
boundary would be the end of the agent's work. The runner therefore hands each
harness a `steer` signal (`StreamInput.steer`, polling `session_input` every
500 ms). When a steer is pending, including a queued item moved by "Send now",
the driver asks the agent to stop: `session/cancel` for ACP, `turn/interrupt`
for Codex. `stopOnSteer` (`core/src/harness/acp.ts`) keeps reading until the
agent ends the turn, so the next turn cannot overlap it, and the turn finishes
as a normal `stop` step. The drain then promotes the steer into the same native
session. Work the agent had in flight is cut short, and an agent that ignores
the request delivers the steer when its turn ends. `queue` never interrupts.

The drain starts these follow-on steps by itself, after the previous step has
set the session idle, so the renderer marks a session busy on
`session.next.step.started`.

Queued inputs stay out of the transcript. The renderer reducer skips
`session.next.prompt.admitted` events whose `delivery` is `queue` and appends
the message on `session.next.prompted`. `serverSync.session.data.session_queue`
holds the pending list: it is loaded from `GET /api/session/:sessionID/queued`
(unpromoted `queue` rows of `session_input`, oldest first) when a thread syncs,
then kept current from the same two events. The follow-up dock above the
composer lists these items, each with "Send now" and "Remove":

- Remove calls `DELETE /api/session/:sessionID/queued/:messageID`. The server
  publishes durable `session.next.prompt.withdrawn`
  (`{ sessionID, messageID, timestamp }`); the projector settles the
  `session_input` row by setting `promoted_seq` to the withdrawal sequence
  without a transcript message. Repeating it is a no-op.
- Send now calls `POST /api/session/:sessionID/queued/:messageID/steer`. The
  server publishes durable `session.next.prompt.steered` (same fields); the
  projector switches the row's delivery to `steer` and the session is woken, so
  the input joins the current drain at its next steer point or starts a run
  when idle.
- Both projectors update only a row that is still unpromoted with `queue`
  delivery, inside the event transaction. If the runner promoted it first, the
  event is not stored and the route answers 409 `ConflictError` ("Queued
  message already started"); an unknown or withdrawn input answers 404
  `MessageNotFoundError`. A runner that selected an input before it was
  withdrawn skips it (its `session.next.prompted` projection conflicts and is
  dropped, and a queue turn that promoted nothing ends without a model call);
  one steered after selection is still promoted once.

The renderer drops an item from `session_queue` on either event. The actions
go through the workspace SDK (`client.v2.session.queuedRemove/queuedSteer`)
in `utils/server-compat.ts`: V1 servers, and V2 servers whose unmatched-route
404 shows the routes are missing, raise `QueuedActionsUnsupportedError`, and
the dock then hides the buttons for that thread with a toast. One action runs
at a time (`pages/session/composer/queued-actions.ts`); other failures show an
error toast. Servers without the list route (V1 and older V2) report an empty
queue. The earlier client-side
queue (`followup.v1` per-workspace store) is removed; any items still in that
key are no longer read.

`mod+alt+Enter` sends in the background. From a new-thread draft it creates the
thread through the normal new-session path, sends, and keeps the user on the
same, now empty draft instead of promoting it. From an existing thread it sends
the message into a new thread in the same Project (same directory and Harness)
and leaves the current thread untouched. The new thread is seeded into the
sidebar with an optimistic busy status, and a toast offers "Open".

`mod+S` in the composer stashes the prompt (text, mentions and image
attachments; comment context stays in the composer) into the global
`prompt-stash` key (newest first, at most 20) and clears the composer. The
stash menu in the composer toolbar restores an entry (the current unsent prompt
is stashed in its place) or deletes it. Composer keys are handled in the
editor's keydown (`session-ui/src/v2/components/prompt-input/machine.ts`,
`promptInputV2KeyIntent`), not as global commands, because the global command
listener runs in capture phase. Settings → Shortcuts lists them read-only.

`groupParts` (`session-ui/src/components/part-group.ts`) still groups a turn's
parts into rows ("Ran N tools" runs, the "Explored" context group), but in a
thread those tool and reasoning rows are always folded into the turn's Worked
card (`folded: () => true` in `message-timeline.tsx`), so the thread never
shows them; only a shell turn (a `!` command) draws its tool part as its own row.

Each run of an assistant turn's tool and reasoning groups gets a `TurnSteps`
header row (`app/src/pages/session/timeline/rows.ts`). It is inserted before
the run's first group, and those group rows carry `step: true`. Text and other
parts stay visible in their original order and end the run, so when the agent
writes an update to the user and keeps working, the steps after it start a new
card; an interrupt starts one too. `segment` numbers the cards within the turn.
A card with text after it is `settled`: it shows as finished, timed from its
own steps (`stepsSpan`), while the turn's last card keeps working. A later card
also times its own steps; the first card times the whole turn. `foldTimelineRows`
(`timeline/row-reconciliation.ts`) removes a folded turn's step rows from the
virtual list after row reuse, so group keys stay stable. A card stays open
while its steps stream in and folds once it is settled or the turn ends,
unless one of its tools failed. `rows.ts` computes the `failed` flag on the
header, so the fold check doesn't read parts. A user toggle wins and is cached
per session in `toolOpen` under `turn:<userMessageID>:<segment>`. The header
(`app/src/components/session/turn-steps-summary.tsx`) builds its "Worked
{duration}" line and per-kind count phrases from `summarizeTurn`
(`session-ui/src/components/step-kind.ts`). Each phrase is a complete i18n
plural. While the turn works and is folded, the header shows a live ticker
instead of the step rows: a running "Working {duration}" timer, the latest
in-progress step (spinner, present-tense verb from `stepVerbKey`, target and
its own timer) and the two steps before it (`tickerSteps`), plus "Show all N",
which opens the turn. The ticker has a fixed height, so steps starting and
finishing don't move the rows below; one 1-second clock drives both timers.
The header row's `steps` carries the turn's reasoning parts as well as its
tools, so reasoning is a ticker step too: "Thinking" with a timer while the
part has no `time.end`, then "Thought", followed by `reasoningTopic` (the
latest markdown heading or bold title line, else the first sentence of the
latest paragraph, read from the streaming text). A new topic slides in like a
new step. `summarizeTurn` still counts tools only.
Opened, the card draws the steps itself: the projection's `folded` always
hides the step rows, and `TurnStepsSummary` renders the header row's `steps`
in its own body. Consecutive reads, searches, edits, commands or fetches merge
into one row named by the count phrase ("Read 3 files") with their targets,
which opens to the individual rows; reasoning and subagents always stand
alone. A question the user dismissed counts as a declined step, like a
declined permission (`isDeclined` in `step-kind.ts`), not a failed one. An edit row (`editDiffs` in `components/session/step-diff.ts`) shows
the change counts and opens to the diff in the app's file viewer, built from
`metadata.filediff`, a patch's `metadata.files`, a harness edit's old and new
text, or a write's content; other tools open to their text output. Settings →
General → Agent steps (`settings.general.workSteps`) picks the layout:
"Grouped card" (`grouped`, the default) as above, or "Line per step" (`rows`),
where a working card has no header or surface and lists every step unmerged as
a quiet line with the step in progress as one accent-tonal row, then folds into
the same card once it is settled or the turn ends. Each tool is a full-width tonal row (icon, verb from
`stepVerbKey`, target, duration) that opens to `toolDetail` (the error, or a
command with its output); a subagent row opens its tab. A reasoning part is a
one-line note that opens to its full text. The body grows with a `0fr` to
`1fr` grid-row transition (`turn-steps-summary.css`, 300 ms open; folding
takes 300 to 700 ms by the card's height, `foldDuration`, on the standard
curve) and its rows mount on first open; on an open while the card is on
screen the steps slide in one after another. A row's output (in the app's
`ScrollView`, a pill thumb on hover) and a reasoning note open and close with
`Reveal`'s timing (300 ms open, 150 ms close).
A toggle keeps the clicked row in place: it pauses auto-scroll's bottom follow
(`onPauseFollow`, as a scroll up does), `message-timeline.tsx` treats the list
as start-anchored for row resizes during the next 800 ms (virtual-core
otherwise scrolls by the growth near the end), and the card turns off the
scroller's `overflow-anchor` and corrects any drift for 700 ms
(`keepInPlace`). While a turn works, the header title and the running step's
verb shimmer. Steps keep the order they happened in because
`normalizeSessionMessages` gives each assistant part an ID that leads with
its position in the message content (`assistantPartID`); the stores sort a
message's parts by ID, and harness IDs (`acp-reasoning-1`, tool-call UUIDs)
don't sort in time order. A tool part's call ID stays in `callID`. `stepOf` names an ACP tool without a kind by its `questions`
input ("Asked" and the first question) or else by the agent's title.

The side panel's Session tab (`components/session/session-context-tab.tsx`,
which replaced the Context tab) sums usage over every assistant message of the
selected harness with `getSessionUsage` (`components/session/session-usage.ts`).
Cache hit is `cacheRead / (input + cacheRead + cacheWrite)`. Cost is the sum
of reported costs, and it reads "Not reported" when no message reported one
above 0. ACP turns get a per-turn cost from `usage_update`
(`core/src/harness/acp.ts`), which the runner publishes on `Step.Ended`. The
context window comes from `getSessionContext`: the window the harness reported
for the last step (`contextWindow` on `Step.Ended` and the assistant message,
from ACP `usage_update.size` or Codex `tokenUsage.modelContextWindow`), else
the provider's limit for that model. Harness model IDs can be aliases such as
Claude Code's `haiku` that no provider lists. Subagents are built-in `task` and ACP `acp_subagent` parts; each row opens it in the Background tasks section. Tool counts come from
`summarizeTurn` over the harness's parts.
The tab (labelled Details) follows the Details workshop's variant C, context first: the used tokens over the
window (compact numbers), one bar that scales the estimated parts to the window so the rest reads as free, and an
inline legend; then "Taking the most room", the four biggest single items in the context
(`context-heaviest.ts`: messages, replies, attached files, tool results and subagent reports, sized with the
breakdown's chars/4 estimate), each with its turn and kind, opening that turn in the thread (a
`tenon:reveal-message` window event that `session.tsx` passes to `revealMessage`), and Compact now
(`session.compact`). Below a hairline, Thread (model, harness, messages) with Usage and cost folded under it
(every reported figure and the tool counts), Subagents, the system prompt, then Raw messages and Export.

The side panel has fixed sections (`PanelSection`: changes, files, agents,
browser, device, canvas, details). `createSessionTabs`
(`app/src/pages/session/helpers.ts`) derives the section from the stored
active tab (`SECTION_TAB` maps each section to its tab ID; any file tab is
Files), so a section needs no entry in the stored tab list and only file tabs
can be closed. The Canvas ID alone is still appended to the list, as the mark
that the rail should offer Canvas for that thread. An agent using the browser
or a device sets `setSectionAttention` for that section (a dot on the rail,
cleared when the section is shown). The same `browser-agent` and
`device-agent` events also open the panel on that section when the thread in
view has a reply running (`activeTurn` and `agentPanelOpener` in
`app/src/pages/session/agent-panel.ts`): once per user turn and section, so
closing the panel or switching tabs holds until the next turn. The events
name no thread and external harnesses record the call under a generic tool
name, so a thread that is idle never opens, and two threads working at once
in one window can open the panel in the one being viewed. `device_list`
sends no event. A design being written opens Canvas (`design-canvas.tsx`).

Subagents (built-in `task` and ACP `acp_subagent` parts) open in the Background tasks
section (tab id `agents`) of the same side panel, which lists subagents and shell commands together
(`threadBackgroundTasks` in `components/session/background-tasks.ts`: subagent parts, step kind `run`, and
`terminal_start` calls, which count as running while their PTY is among the thread's terminal tabs,
`useTerminal().all()`;
Running and Finished, All / Agents / Commands filters). A command opens its output (`commandOutput`); Stop calls
`session.interrupt` on what `stopTarget` names: a built-in subagent's child session, otherwise the thread's
session (the whole turn), since the server interrupts sessions, not single tool calls. An agent terminal is the
exception: Stop closes just that terminal (`terminal.close`, i.e. `pty.remove`), and its detail offers Show
terminal instead of captured output. The rail badge is
`taskCounts(...).running`. With nothing active, a file tab
wins, then a stored Background tasks tab, then context, then review. The selected agent is per-session state held for the app's lifetime
(`selectAgent`); none selected shows the list. Stored tab lists with the
retired per-agent `agent://<partID>` tabs are folded into the Background tasks tab with
that agent selected (`migrateAgentTabs`, run by the side panel). The opener
(`onOpenSubagent` in the session-ui data context, wired in
`pages/directory-layout.tsx`) takes an optional part ID and switches the
panel to Background tasks; open file tabs are left as they are. It only exists on desktop
widths. The list (`TaskList` in `components/session/background-tasks-tab.tsx`, built by
`threadBackgroundTasks` in `background-tasks.ts`) shows every subagent and command as a row
(`TaskRow`) under Running or Finished with All / Agents / Commands filters; the panel only scans
the thread while the tab is open (the rail badge scans it always, as the Agents badge did). The
subagent detail (`AgentDetail`) stays in `subagent-tab.tsx`. A subagent is named by its task description, with the agent type
as a tag (`subagentName` in `session-ui/src/components/step-kind.ts`). The
detail shows the prompt, the steps (the ACP transcript from
`subagentDetail(part)`, or a `task` agent's child session, loaded on demand),
the result and a model / tokens / cost footer. Tokens the harness didn't send
read "Not reported by <harness>", using the session's harness list for the
name. The `task` card in the timeline still navigates to the child session.

### Thread titles

As soon as a run promotes the first user message, the core runner
(`core/src/session/runner/llm.ts`, `generateTitle`) titles a top-level session
that still has its default title and exactly one user message, beside the turn
rather than after it. If the drain started without promoting (a resume), the
title starts when the turn ends instead. It runs in the background and never
delays the turn. The prompt is the hidden `title` agent's.

The title agent is the harness chosen under Settings → Harnesses → Thread
titles, else the thread's own harness. The choice is stored as `titleAgent` in
`harness-preferences.json` beside `harnesses.json` in the global config folder
(`HarnessRegistry.titleAgent`), through `GET`/`PUT /api/harness/title-agent`. A
choice naming a harness the runtime no longer knows is ignored.

- **Default agent (in-process loop):** the host LLM client, with a 30-second
  timeout. The model is the title agent's model, else the small model of the
  provider behind a base model, else that base model. The base model is the
  session's model for in-process sessions, otherwise the catalog default. The
  catalog default and the runner's fallback skip models their provider has
  marked deprecated.
- **External harness:** `HarnessRuntime.complete` runs one prompt in a fresh
  native session that belongs to no thread, with a 90-second timeout because it
  starts a new process. Codex uses an ephemeral, read-only thread with approvals
  off. ACP agents get a new session whose tool requests are all refused. The
  thread's own harness uses the thread's model, without its service tier and
  at the model's lowest listed effort; a harness chosen in settings uses its
  own default model. Both run in `<state>/harness-discovery`, not the project.

The reply is cleaned by `SessionTitle.clean` (`core/src/session/title.ts`). The
rename is published as `SessionV1.Event.Updated` after re-reading the row, so a
rename made meanwhile wins. If the call fails or times out, the failure is
logged and the session keeps its default title ("New session" in the sidebar).

Desktop session export reads all native history pages, projects the existing
CLI JSON format, and invokes the narrow preload save operation. Main owns the
native destination picker and completes the file write before reporting
success. Browser downloads cannot confirm saving and do not show that toast.

## Folder services and startup

The server keys each folder's services (`LocationServiceMap`) by one spelling of
its path: `canonicalDirectory` (`core/src/util/directory.ts`) resolves it and, on
Windows, uses backslashes and an upper-case drive letter, so `C:/a` and `c:\a\`
boot one set of services. A key also takes one shape: `workspaceID` is left out
when it is undefined, since keys compare structurally. Graphs that don't replace
location nodes share one map Layer (`buildLocationServiceMap`), so runtimes on the
shared memo map share it. The HTTP listener builds its own instance with its own
memo map. Handing it the process-wide instance instead stopped the session runner
from starting turns, so that was reverted. Known gap: at startup the active
folder can boot twice. The desktop starts the server in the home folder, so a request that
names no folder doesn't boot a watcher over the app's working directory (a drive
root or System32). Git discovery asks `rev-parse` for the top level, git dir
and common dir in one process.

## Default harness for new threads

Settings → Harnesses → "Default for new threads" stores
`settings.v3` `harnesses.defaults` (`mode: "fixed" | "last"`, `harnessID`,
`model`). `drafts.create` and Brain Home start new threads on it; with
"Start from the last one I used", `harnesses.lastUsed` wins. Both give way,
until the app quits, to the harness, model and reasoning picked on the most
recent new thread in this run: `setNewThreadChoice` keeps it in memory (never
in `settings.v3`) and `newThreadChoice` returns it first. Only new-thread
composers record it (Home and the new-thread page pass `newThread` to
`PromptInputV2Composer`, which wraps the controller in `rememberingHarness`);
changing the model on an existing thread changes that thread only. The
Command Centre's `ComposerModelPill` still writes `harnesses.lastUsed`. A
reused empty draft takes the current choice. Closing the window keeps the app
running in the background, so the choice lasts until Quit. The
composer keeps its harness until a confirmed check says it is unavailable; a
saved or remembered list never moves it.

## Composer and settings additions (November 2026)

From the 11 Nov feedback list ([triage](../product/FEEDBACK-2026-11-11.md)):

- **Permission modes.** A pill beside the model pill (`permission-mode-pill.tsx`)
  sets Ask, Auto-edit or Full auto for the open thread, or for its folder before
  the thread exists. Settings General also offers a default mode (persisted as
  `permissions.mode` in `settings.v3`, migrated from the old `autoApprove`
  boolean) for threads and folders with no override; an explicit override,
  including Ask, wins over the default. `context/permission.tsx` keeps
  `autoAccept` (Full auto) and `autoEdit` records keyed like before; a subagent
  follows its thread (`permissionMode`). `modeAllows` answers `edit` requests in Auto-edit and
  everything in Full auto, except `external_directory`, which always asks. Every
  harness maps its approvals to these kinds (Codex `commandExecution` → `bash`,
  `fileChange` → `edit`, MCP tool approvals → `mcp`; ACP `execute` → `bash`,
  `edit`/`delete`/`move` → `edit`, other tools → `acp_tool`). The modes can only
  answer requests the server raises, so the built-in agents' rules
  (`core/src/plugin/agent.ts`) ask for `bash`, `edit`, `webfetch`, `websearch`,
  `mcp` and `acp_tool` in every folder; config rules can still allow them. The
  legacy in-process loop's agents (`tenon/src/agent/agent.ts`) ask `mcp` too,
  and its MCP tool calls raise `mcp` for the server (`MCP.permission`). Codex
  runs sandboxed commands without asking anyone, so Ask covers its escalations
  and MCP calls, not every command.
- **Thread environment.** `components/session/thread-environment.tsx` is an
  Environment toggle at the right end of the thread header (passed to
  `MessageTimeline` as `headerActions`; the header has no "…" menu, the sidebar row's
  menu holds the thread actions), that opens a floating window below it, flush with
  the header's right edge (portalled, menu motion). It re-places itself whenever the
  thread header or the thread column (`data-slot="thread-column"`, the composer's
  640px column) resizes (a side panel opening, closing or being dragged). It floats over
  the thread, which never moves for it; when it would cover that column, it minimizes to
  its toggle and returns once the column is clear. The toggle
  still opens it meanwhile, and the remembered choice is unchanged. Its body follows the workshop's variant A:
  one card of hairline-separated sections with sentence-case titles. The window stays open while you work in
  the thread; it starts open, the toggle, its close button or Esc close it, and the choice is kept in
  `thread.environment.v2` (global storage). It shows harness and model,
  folder, branch, approval mode, context use, MCP servers (Tenon's own for external
  harnesses), file changes with Review, running background tasks (subagents with their
  context use and commands with their elapsed time, from `runningOverview` in
  `background-tasks.ts`; each row opens that task in the Background tasks
  section), and terminals. Context
  use is split by `context-breakdown-model.ts` for every harness: the reported total
  divided by a chars/4 estimate of the system prompt, messages and tool calls, with
  the remainder shown as the agent's own instructions and tools (Codex, Claude Code,
  OpenCode report only totals) and the unused window as free.
- **Approval card.** `session-permission-dock.tsx` shows one line from
  `permissionSummary` and the first three commands or paths ("Show N more" for
  the rest). Deny and Allow once are split buttons: Allow once offers Always
  allow this (`always`) and Allow everything in this thread (Full auto); Deny
  offers Deny with a reason, sent as the reply's `message`; in a Codex or ACP
  thread the reason also follows as a queued message, since those approval
  protocols carry none. Outside-folder requests keep the warning tone and offer
  no "always".
- **Subagents.** The context menu lists the latest turn's subagents with their
  own context (`latestSubagentContexts`). A running lane with no new step for five
  minutes says so (`laneQuiet`). With an external harness, a follow-up sent while
  its subagents run is queued (`followupPreference`), because a steer would stop
  them; Ctrl+Enter still steers.
- **Model profiles.** `settings.v3` `modelProfiles` (`utils/model-profile.ts`)
  holds rules per model id. `submit.ts` attaches the active profile as a hidden
  `data:text/plain` attachment (like a skill) on a thread's first message and
  when the model changes. Settings › Model profiles adds, imports a `profile.md`,
  edits and switches them; "Build with an agent" only opens a draft.
- **Settings.** Built-in harness (Providers and Models), MCP servers (the one
  place for MCP, #334: the global config's `mcp` entries as one list; each row
  shows the live status for the open workspace (`serverSync().child(dir, { mcp:
  true })`), the fix in the row (Sign in for `needs_auth`, Retry for a failed
  server, both through `serverSync().mcp.toggle`, where the server opens the
  OAuth page in the system browser; for `needs_client_registration` the row
  asks for a client ID and secret, saves them as the entry's `oauth` and signs
  in once the server reports `needs_auth`), which harnesses receive it (`mcpReach`:
  a name that isn't a bare key never leaves Tenon, an HTTP server reaches an ACP
  agent only if that agent supports HTTP), and a switch; a row opens in place to
  show what it runs and Remove (`DELETE /global/config/mcp/:name`,
  `Config.removeGlobalMcp`, which keeps a jsonc file's comments). Suggested
  common servers are rows added in one click (`mcpSuggestions`), and Custom
  server is a typed form (`mcpEntryFromForm`): a command with each argument
  kept whole, environment variables, folder and timeout; a URL with headers;
  or a pasted JSON entry. The MCP dialog links here (Manage in Settings);
  every harness sees the enabled ones, under **Agent-controlled MCP servers**
  below).
  A remote server that connects without credentials but publishes OAuth
  metadata (`mcp/auth-probe.ts`, e.g. Google's Drive and Docs MCP endpoints,
  which list tools freely and refuse tool calls) is reported as `needs_auth`,
  or `needs_client_registration` when its authorization server has no dynamic
  registration and no client is known: an entry's `oauth.clientId`, or for
  `*.googleapis.com` Tenon's Google client (`TENON_GOOGLE_CLIENT_ID`, set by
  the desktop main process at startup from `googleOAuthClient`: the built-in
  `MAIN_VITE_GOOGLE_CLIENT_ID`, else the first Google Calendar account's
  client; one connected later applies after a restart). `config/live-reload.ts` watches the global
  config folder, so a server another program writes into `opencode.jsonc`
  applies without a restart: it reloads the config and, if it changed
  (ignoring `$schema`), disposes the instances like a Settings save. New
  external-harness threads get the new list; a running harness session keeps
  the list it started with. Remote servers signed in through Tenon are opened
  for Codex and ACP agents with a bearer token (`HarnessForwardedMcp.withSignIn`,
  a hook the `tenon` MCP service fills with `forwardedSignIn`, which renews a
  token in its last five minutes through the MCP SDK),
  Skills search and per-harness filters, a VS Code theme import
  (`ui/src/theme/vscode.ts`, stored under `tenon-custom-themes`), Tenon sounds,
  and Google Calendar and Tasks switches per address on Accounts. "Add Google
  account" asks for Gmail, Calendar and Tasks in one consent; the mail service
  hands the grant to the Calendar service (`adoptGrant`), which keeps a Calendar
  account when Google granted those scopes (`grantedCalendarAccess`).
- **Agent-controlled MCP servers.** Enabled servers, local and remote, are
  offered to agents by name and stay off until an agent turns one on, so idle
  copies use no memory. Codex and ACP agents get `mcp_list`, `mcp_on`, `mcp_off`
  and `mcp_call` on the `tenon` MCP endpoint (`core/src/harness/mcp-gateway.ts`);
  `mcp_on` returns the server's tools and `mcp_call` runs one. Each agent runtime
  has its own connections, opened by `tenon/src/mcp/gateway-client.ts` through the
  MCP SDK and closed with the runtime. If the endpoint can't start, the servers
  are passed to the harness directly (`forwarded-mcp.ts`). The Default agent gets
  `mcp_on` and `mcp_off` (`tenon/src/mcp/switch-tools.ts`); a server it turns on
  is shared by the folder's threads and its tools appear in the next step. A
  server still running a tool is not turned off. At start the desktop only
  checks whether remote servers need sign-in, then disconnects; other clients
  (`TENON_CLIENT`) still connect every server. An MCP server's prompts are slash
  commands while it is on. Windows and macOS stop a local server the same way:
  the SDK closes its stdin, then ends the process. Commands resolve through
  `spawnTarget` (PATH and `PATHEXT` on Windows).
- **Add harness.** The dialog runs discovery then one test prompt and shows a
  checklist (`harness-checklist.ts`); the verify result now carries the agent's
  `capabilities` (MCP over HTTP, images, `loadSession`).
- **Codex path.** `codexCommand` falls back to `codex` on PATH when a saved
  absolute `binaryPath` no longer exists.

## Thread references

A prompt can carry another thread: pick it under @ (Threads, newest first) or
drag its sidebar row onto the composer (`thread:<id>` drag data). The mention is
a file part with `tenon-thread://<sessionID>` (`?full=1` for the whole thread)
and the `application/x-tenon-thread` MIME type. The pill shows "Summary" or
"Full" after its text (a CSS `::after` from `data-mode-label`, so the part's
content stays the mention); clicking it switches the URL and syncs the prompt
(`session-ui/src/v2/components/prompt-input/index.tsx`). When the prompt is admitted,
`SessionV2.prompt` replaces it with a `data:text/plain` attachment holding the
thread rendered as an untrusted `<referenced-thread>` block
(`core/src/session/thread-reference.ts`): what that thread would send its own
model, or every message, within 8k or 24k tokens. Threads run by the built-in
agent are read from the v1 tables. The legacy prompt path does the same with a
synthetic text part. `toLLMMessages` and the harness prompt renderer inline
text attachments as text, so every harness reads the same block. The prompt's
own thread, or one that no longer exists, is dropped.

## Workbench panel

The right-hand panel (`SessionSidePanel`, called the Workbench panel in the
product) adds three tools to Review, Session, Canvas, agent and file tabs.

- **File viewers.** `app/src/pages/session/file-viewer.tsx` renders Markdown
  (with a Rendered/Source switch), CSV/TSV tables, JSON trees, PDF (Chromium's
  viewer), video, spreadsheets (SheetJS) and Word documents (mammoth, then the
  markdown sanitizer). Binary files come through `tenon-file://` URLs that main
  issues for a folder-relative path after checking it stays inside the folder
  (`desktop/src/main/file-viewer.ts`); the protocol serves only issued URLs for
  the binary formats the viewers show (never markup such as `.svg` or `.html`),
  read-only, with range requests and CORS for the renderer origin only. Other
  platforms fall back to the base64 the server read when its MIME type matches
  the viewer; a desktop PDF the handler refuses is not shown.
- **Live document.** A file the agent writes or edits types into its Files tab
  (`app/src/pages/session/live-document.ts`, `live-document-view.tsx`,
  `file-tabs.tsx`, `file-viewer.tsx`). `liveWrites` reads the thread's `write`
  and `edit` calls from the session parts, using the healed pending input
  while a call streams (P1). The session page's opener
  (`createLiveDocumentOpener`) opens the side panel on that file, through the
  same `file.tab` / `previewTab` path as file references and the file
  context's path normalization (a `..` path never opens), once per call ID and
  only for a call whose input grew while this view watched; history and
  `.html`/`.htm` writes (Canvas designs) never open it. While the call streams
  the viewer shows the live text: a write's content, or for an edit the text
  loaded before it with `oldString` replaced by the `newString` so far, as
  streaming Markdown with a caret, a shimmer line and a Follow pill (Source
  shows the raw text). The header chip reads "Tenon is writing", then "Saved
  just now". When the call finishes, or a finished call arrives from a
  harness without streamed input, the viewer reloads the file with
  `file.load(path, { fresh: true })`, which waits out a read already in
  flight and then reads again, so the result reflects the disk after the
  call (the watcher may also reload it), and diffs the text from before the
  call against the reloaded text with `changedBlocks`. The text before a
  call comes from `shownTexts`, the texts the pane has shown (pruned on every
  update to those an open or the last finished call can still ask for, the
  first loaded text standing in for the last finished until a call has, at
  most 16): the one shown
  when the call began (when it was first seen streaming, or, for a call first
  seen running or finished, when the previous call on the file finished), or
  the first loaded after that if none was loaded then, never one read after a
  reload replaced it. Rendered elements are matched to those Markdown blocks by
  their text, in order (the renderer's blocks differ from `markdownBlocks`),
  get `data-live-flash` and an accent-container fade (1.6 s, none under
  reduced motion), and the first visible element keeps its offset in the
  viewport (the occurrence of its text nearest where it was). The renderer
  shows plain text first and morphs in the parsed HTML later, dropping
  attributes it didn't set, so each render step during the flash is matched
  again (each element fades once; the reader is held until they scroll).
  Rendered elements match blocks exactly first and the match only moves
  forward (`blockOwners`). Every tracked call on the file counts: when any of
  them finishes successfully the file reloads once (calls finishing together
  share it; a failed call doesn't reload), and the flash runs only when the
  text changed and no other call is streaming. A finished call is history
  (no live text, chip, reload or flash) unless the view saw it run, its reply
  is still in progress, or its message is newer than the newest message the
  view knew when it first saw the thread's messages (`isLiveCall`; server
  times on both sides, no client clock).
- **Tracked edits.** The Source view of a file the agent edited in this thread
  shows each change (`app/src/pages/session/tracked-edits.ts`,
  `tracked-source.tsx`, `file-tabs.tsx`). The review's base is the text shown
  when the first unreviewed agent call on the file began (from `shownTexts`,
  as for the flash), held while changes stay unreviewed; `trackedHunks(base,
  current)` splits the line diff into runs, `current` being the loaded text
  or, while an `edit` streams, its preview. Removed lines show struck through,
  added lines highlighted, with line numbers. When the tool finishes each
  change gets Keep (marks it reviewed; nothing is written) and Undo, and the
  header reads "N edits by Tenon" with Undo all and Keep all. Undo applies
  `revertHunk` to the text last read (all unreviewed changes last first, for
  Undo all) and sends it with `contentHash` of that text to `PUT
  /file/content` (`file.write`, `file-write.ts`, a thin fetch with the
  server's credentials and the folder header; the vendored SDK isn't
  regenerated for it), then reloads the file. A 409 shows "This file changed
  since Tenon's edit" with Reload and Override (retry with `currentHash`);
  Override discards the other change by design. Review state is in memory
  per thread and file, keyed by each change's first line in the base and its
  lines (`hunkKeys`), so Keep and Undo act on one change even when another
  is identical; an app reload forgets it. Known limitation: hunks run from
  the base to the current text, so a change the user or another tool makes
  to the file after Tenon's edit, while Tenon's changes are unreviewed, also
  shows and counts in "N edits by Tenon".
- **File write route.** `PUT /file/content` (`FilePaths.write`,
  `httpapi/groups/file.ts`, handler in `handlers/file.ts`) takes `{ path,
  content, expectedHash }`. Only an existing text file inside the request
  folder (also after resolving symlinks) is written, and only when the
  SHA-256 of its trimmed text equals `expectedHash` (else 409 `{ currentHash
  }`); the file keeps its leading and trailing whitespace (a UTF-8
  byte-order mark included; CRLF lines pass through) and the write goes
  through `FileMutation.writeIfUnchanged` (locked compare, synced temp file,
  rename). 200 answers `{ hash }` of the new trimmed text; a path outside the
  folder, a folder or a binary file is 400, a missing file 404. See the
  [threat model](../security/threat-model.md#tracked-edits-the-file-write-route).
- **Browser tab.** One `WebContentsView` per project in its own
  `persist:tenon-browser` session, laid over the tab (`desktop/src/main/browser.ts`,
  `app/src/pages/session/browser-tab.tsx`). The user can select elements (an
  isolated-world picker returns selector, text, HTML and key styles), annotate a
  screenshot (draw, capture a region, add notes) and send it to the composer.
  The view hides while annotating or while a dialog is open, and until a page
  has committed: a fresh tab, a first load, and a failed one show the tab's own
  state instead of a blank view. A dialog counts as open when it is not
  `inert`, so the closed Command Centre card, which stays mounted, does not
  hide the page (`browserCovered` in
  `app/src/pages/session/browser-cover.ts`). Main reports a failed main-frame
  load (`did-fail-load`, except `ERR_ABORTED`), a crashed page process and a
  rejected certificate as `error` in `browser-state`
  (`desktop/src/main/browser-failure.ts`); the tab shows it with the address
  and Retry (`browserStage` in `app/src/pages/session/browser-stage.ts`).
  Hidden views are hibernated after three idle minutes, and at once beyond
  three: main keeps their navigation history (with scroll position) and restores
  it on the next use. A view that an agent used in the last three minutes, that
  plays audio, is loading, downloads, or holds unsaved form input is kept.
- **Device tab.** Android emulators and devices through the SDK's `adb` and
  `emulator` on macOS and Windows; the iOS Simulator through `simctl` on macOS
  (`idb` sends its taps, swipes, text and keys). The screen is polled as PNG
  frames; a click is a tap (`desktop/src/main/device.ts`,
  `app/src/pages/session/device-tab.tsx`).
  The phone and its toolbar are centred together in the panel as one group:
  the screen image is sized to the largest size that fits at its own aspect
  ratio, never above its pixel size, after leaving room for the toolbar
  (`fitFrame`), and the bezel wraps it with the same 8 px on every side, so
  the image box is the bitmap and a click maps straight to device pixels. The
  placeholder before the first frame has the same shape. Each frame's size is
  decoded before it is shown, so a frame never appears at another device's or
  another orientation's shape. Home, Back (Android only) and Screenshot to
  thread are icon buttons with tooltips in one toolbar 12 px under the bezel,
  in portrait and landscape. When the shown device goes away, its last frame,
  its remembered screen size and its error are cleared and the tab offers to
  start a device again; errors
  are shown without Electron's `Error invoking remote method` prefix
  (`deviceError`). The device list is read with the resource's latest value,
  so its 5-second refresh does not blank the tab.
  The SDK is looked for in `ANDROID_HOME`, then `ANDROID_SDK_ROOT`, then the
  platform default (`%LOCALAPPDATA%\Android\Sdk` on Windows,
  `~/Library/Android/sdk` on macOS, `~/Android/Sdk` elsewhere); unset or empty
  variables are skipped, so a relative path is never tried
  (`sdkRootCandidates`). An input whose kind is not tap, swipe, text or key,
  whose key is not home, back or enter, or whose text is not a string is
  refused before any command is built; a coordinate that is not a finite
  number becomes 0. Every input becomes a list of `adb` or `idb` argument
  arrays (`inputCommands`) that run in order through `execFile` and stop at the
  first failure. On iOS, Home presses the Home button and Enter sends the HID
  Return key; Back has no iOS equivalent, so it fails with an error that the
  agent sees and nothing runs. Android types only printable ASCII: other
  characters are refused before anything runs, and each line break (`\n` or
  `\r\n`) presses Enter between the typed pieces. After a click to start a
  device, the tab says it is starting, says it is slow from 60 seconds, says
  it has timed out from 180 seconds, and refreshes the device list every 2
  seconds until the device runs or the boot times out; the timeout line stays
  until a device starts or the user starts one again (`bootStage` in
  `app/src/pages/session/device-boot.ts`). An attached Android device that is
  `unauthorized` or `offline` is listed with a hint on what to do
  (`deviceHint`).

Computer use (#333) is always on, like the browser and device tools: every
thread gets it once the Cua Driver is installed, with no per-Project switch. A
Project page's Computer use card shows the driver's status (`GET
/api/computer-use`, `core/src/harness/computer-use.ts`). Tenon runs the Cua
Driver (trycua, MIT) itself, `cua-driver mcp` as a child of the server, and
proxies its tools (`core/src/harness/computer-proxy.ts`): ACP agents get them on
the `tenon` MCP server as `computer_*`, and the built-in agent gets them
in-process (`core/src/tool/computer-tools.ts`, registered when the folder's
services start). Reading the screen (read-only tools, or names like
`screenshot`, `list_*`, `get_*`) never asks; the first click or keystroke in a
thread asks once (ask_user for ACP agents: Allow for this thread, Just this
once, Don't allow; a `computer_use` permission card for the built-in agent),
and asks on the Stop pill at the same time: the proxy sends the question to
`computer_indicator` (`ask: { id, action }`), the pill grows into it, and its
answer comes back on `computer_watch` (`answer: { id, choice }`). The first
answer wins and the other is withdrawn through an abort signal
(`HarnessAskUser.Ask` takes one).
Each action shows a pill on screen ("Gemini is using your computer", Stop) from
the desktop bridge (`computer_indicator`, `desktop/src/main/computer-indicator.ts`);
the server holds `computer_watch` open while active, and Stop shuts the driver
down at once and forgets every thread's grant. Codex and Claude Code keep their
own computer use and never get it. The Windows and macOS installers ship a pinned
Cua Driver under `resources/cua-driver/` (see
[release operations](../release-operations.md#bundled-cua-driver)); the desktop
passes its path as `TENON_CUA_DRIVER_PATH`, and `findDriver` uses a `cua-driver`
on PATH first, then that one. The card shows the driver's install command only
when neither exists (Linux, or a build without it), and on macOS shows the grant
command for the driver in use (`grantCommand`, `"<driver>" permissions grant`)
when Accessibility or Screen Recording is missing (`cua-driver permissions
status`); Windows needs no grant.

Agents always have the browser and device tools (`browser_*`, `device_*`). They
are listed by the `tenon` MCP server when the desktop has started its bridge
(`core/src/harness/browser-tools.ts`). Calls go to a loopback HTTP bridge in the
main process with a bearer token passed in the server's environment
(`TENON_BROWSER_URL`, `TENON_BROWSER_TOKEN`; harness processes don't get it).
An agent call brings the matching tab forward and logs the step in it.
`browser_navigate` to a site other than localhost asks the user in a native
dialog first; the dialog closes as a refusal if the agent gives up waiting.
While a browser tool is in flight, a page's own link, redirect or `window.open`
to a host not yet allowed gets the same dialog
(`desktop/src/main/browser-policy.ts`).
Calls time out after 60 seconds, or 200 for `browser_navigate` and
`device_install`, and then report that the tool is still running.

`render_svg` rides the same bridge so agents can check a diagram before
sending it (`desktop/src/main/svg-render.ts`). The main process loads the SVG
into a hidden offscreen window whose page has the chat's CSP (no scripts, no
network) and theme variables, sizes it as the chat would (the ~760px column,
at most 640px tall), measures every `<text>` and returns a PNG plus a list of
problems (`svg-report.ts`): overlapping labels, text past the shape it sits
in, text cut off by the viewBox, and text under 9px once scaled. Renders run
one at a time, and the window is destroyed a minute after the last one. `ChatDisplay.svgGuidance` tells agents to use it whenever it's
listed. The page falls back to Segoe UI or the system font, so widths can
differ slightly from the chat's Inter.

## UI conventions

Shared rules for every screen, set by the November 2026 UX audit. New UI
follows them instead of local choices.

- **Tooltips.** `TooltipV2` opens after 400ms; once one is open, the next opens
  at once for a short skip window (`ui/src/v2/components/tooltip-delay.ts`).
  Paths use `PathTooltip` (name and full path), not the native `title`.
- **Motion.** Exits mirror entrances with the tokens in
  `ui/src/v2/styles/theme.css`: `--v2-ease-exit`, `--v2-duration-exit` (200ms,
  dialogs and panels), `--v2-duration-exit-small` (120ms, menus shrink to .96),
  and `--v2-duration-swap-out`/`-in` (100/200ms fade-through between tab
  panels). Lines that come and go (errors, notices) use `RevealShow`
  (`ui/src/v2/reveal`), which collapses them instead of cutting; items inside a
  row (the unsaved dot, Discard) use Reveal's `inline` variant, which narrows.
- **Interaction states.** Segmented tabs show a hover overlay and a sliding
  tonal pill (`ui/src/v2/components/sliding-indicator.ts`). Selected items use
  the accent tonal fill everywhere. The cursor stays the default arrow; disabled
  controls show `not-allowed`. Focus is an outside ring from `base.css`
  (`:where(:focus-visible)`), drawn inside the item in clipped lists.
- **Surfaces.** Popovers, menus and selects share one family: 16px radius and
  the floating elevation; dialogs use 24px. Scrollbars are an overlay pill thumb
  set once in `ui/src/styles/base.css`.
- **Type.** Three weights: 400 body, 500 labels, 600 headings.
- **Empty, loading and error.** Screens use `PageEmpty` (title, body, loading or
  error) as a centred block.
