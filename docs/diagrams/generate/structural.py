import sys
from svg import SVG

OUT = sys.argv[1]


def component():
    s = SVG(980, 950, "Component view of Tenon Workbench",
            "UML component view: Solid renderer, preload bridge, Electron main, the bundled Tenon server "
            "with HTTP API, Second Brain domains, location services and agent runtime, the dictation engine, plus stores and external services.")
    s.heading("Component view", "UML 2.5.1 component diagram · paths relative to tenon/packages/")
    s.box(20, 70, 250, 160, "Solid renderer", ["app/src", "sidebar: Home, Notes, Calendar,", "Command Centre (+ K3 strip, Routines)",
          "ServerSDK + compat API (v1/v2)", "Second Brain client, drafts"], stereo="component")
    s.box(20, 280, 250, 64, "window.api", ["desktop/src/preload (contextBridge)"], stereo="interface")
    s.box(20, 390, 250, 170, "Electron main", ["desktop/src/main", "IPC registry (ipc.ts)", "windows + URL policy",
          "server launcher (server.ts)", "Google Calendar/Tasks service", "mail accounts + loopback endpoint",
          "drafts, dictation, speech, wake, reach"], stereo="component")
    s.box(20, 590, 200, 60, "userData stores", ["drafts.sqlite, electron-store", "(second-brain.google)"], cls="store")
    s.zone(340, 60, 360, 570, "Tenon server «subsystem» · 127.0.0.1")
    s.box(360, 90, 290, 104, "HTTP API", ["native /api: server + protocol pkgs", "legacy: tenon/src/server",
          "Basic auth, workspace routing", "→ domains and SessionV2"], cls="sub")
    s.box(360, 215, 290, 104, "Second Brain domains", ["tenon/src/knowledge/vault.ts", "tenon/src/project/brain.ts,",
          "planner/calendar.ts, agents/ (Command", "Centre memory, routines), SecondBrainApi"], cls="sub")
    s.box(360, 340, 290, 80, "Location services", ["core: LocationMutation, FileMutation", "path containment, CAS writes"], cls="sub")
    s.box(360, 440, 290, 170, "Agent runtime", ["core/src/session: SessionV2,", "SessionInput, SessionRunner",
          "core/src/harness.ts: HarnessRuntime", "drivers: opencode, codex, acp", "core/src/permission.ts: PermissionV2",
          "EventV2 (durable events), Snapshot", "registry.ts, tenon MCP (ask, delegate)"], cls="sub")
    s.box(760, 335, 200, 76, "Workspace files + vault", ["projects/*, .tenon/ (calendar)", "vault: Documents/Tenon/<ws>/"], cls="store")
    s.box(760, 445, 200, 56, "Profile SQLite", ["sessions, events, permissions"], cls="store")
    s.box(760, 515, 200, 44, "Snapshot git repo", [], cls="store")
    s.box(760, 573, 200, 44, "harnesses.json, keys (0600)", [], cls="store")
    s.box(760, 631, 200, 56, "auth.json (XDG data)", ["provider credentials", "data/tenon-workbench"], cls="store")
    s.box(20, 705, 200, 60, "Google APIs", ["Calendar v3, Tasks v1"], cls="ext", stereo=None)
    s.box(340, 705, 150, 60, "Codex app-server", ["child process"], cls="proc")
    s.box(510, 705, 160, 60, "ACP agents", ["opencode acp (PATH),", "registered commands"], cls="proc")
    s.box(690, 705, 190, 60, "LLM provider APIs", ["opencode driver"], cls="ext")
    s.edge([(145, 230), (145, 280)], "invoke / on", at=(190, 258))
    s.edge([(145, 344), (145, 390)], "IPC", at=(170, 370))
    s.edge([(120, 560), (120, 590)])
    s.edge([(245, 560), (245, 705)], "OAuth PKCE,\nREST", at=(290, 640))
    s.edge([(270, 150), (360, 150)], "HTTP + SSE\nBasic auth", at=(310, 128))
    s.edge([(270, 540), (360, 540)], "fork,\nstart/stop", at=(305, 520))
    s.edge([(505, 194), (505, 215)])
    s.edge([(505, 319), (505, 340)])
    s.edge([(360, 175), (350, 175), (350, 470), (360, 470)])
    s.edge([(650, 380), (760, 373)], "validated\nrelative paths", at=(705, 360))
    s.edge([(650, 473), (760, 473)], "durable events", at=(705, 466))
    s.edge([(650, 537), (760, 537)], "capture/diff", at=(705, 530))
    s.edge([(650, 595), (760, 595)], "registry", at=(705, 588))
    s.edge([(415, 610), (415, 705)], "JSON-RPC stdio\n+ tenon MCP", at=(415, 668))
    s.edge([(590, 610), (590, 705)], "ACP stdio\n+ tenon MCP", at=(590, 668))
    s.edge([(640, 610), (760, 705)], "HTTPS", at=(722, 690))
    s.box(20, 795, 270, 64, "tenon-dictation", ["packages/dictation (Rust): handy-recorder,", "earshot, transcribe-cpp, sherpa-onnx"], cls="proc")
    s.box(20, 873, 270, 64, "ptts (Phonon, Juniper voice)", ["userData/speech, downloaded once,", "text in, WAV out, offline"], cls="proc")
    s.edge([(10, 827), (10, 905), (20, 905)])
    s.box(340, 795, 200, 64, "Hugging Face", ["dictation + voice models,", "SHA-256 checked"], cls="ext")
    s.box(600, 795, 260, 64, "Mail providers", ["Gmail API, Microsoft Graph, IMAP", "search, read, save drafts (no send)"], cls="ext")
    s.edge([(270, 450), (325, 450), (325, 778), (730, 778), (730, 795)], "OAuth PKCE / IMAP", at=(640, 772))
    s.edge([(20, 545), (10, 545), (10, 827), (20, 827)], "spawn, JSON lines\non stdio", at=(150, 784))
    s.edge([(270, 505), (310, 505), (310, 827), (340, 827)], "model download", at=(400, 784))
    s.save(f"{OUT}/component-overview.svg")


def harness_sync():
    s = SVG(980, 470, "Harness sync in Tenon",
            "Settings pages call window.api.harnessSync; the harness-sync module in Electron main reads and writes the "
            "sync file in a Google Drive folder, each harness's instructions file and skills folder, and its own state "
            "and backups in userData. Google Drive for desktop carries the sync file to other computers.")
    s.heading("Harness sync", "component view · paths relative to tenon/packages/")
    s.zone(20, 60, 250, 310, "Renderer (app/src/components)")
    s.box(35, 90, 220, 64, "Settings › Instructions", ["settings-v2/instructions.tsx"], cls="sub")
    s.box(35, 170, 220, 64, "Settings › Skills (sync part)", ["settings-v2/harness-sync-skills.tsx"], cls="sub")
    s.box(35, 250, 220, 64, "HarnessSyncNotifier", ["toast when another computer saved"], cls="sub")
    s.box(300, 150, 190, 104, "window.api.harnessSync", ["desktop/src/preload", "harness IDs, presets,", "skill names only"], stereo="interface")
    s.zone(520, 60, 250, 310, "Electron main (desktop/src/main)")
    s.box(535, 90, 220, 264, "harness-sync/", ["service.ts: one queue, 5 s check", "document.ts: sync file v5",
          "apply.ts: instruction files", "skills.ts: copies, backups", "tools.ts: paths on macOS/Windows",
          "state.ts: last applied hashes", "standalone.ts: follow the app", "ipc.ts: harness-sync-* handlers",
          "harness-sync-service.ts:", "native file dialogs"], cls="sub")
    s.box(800, 70, 160, 76, "Drive folder", ["harness-sync.json", "+ conflict copies"], cls="store")
    s.box(800, 165, 160, 92, "Harness files", ["CLAUDE.md, AGENTS.md,", "GEMINI.md + skills/", "for six harnesses"], cls="store")
    s.box(800, 276, 160, 92, "App data", ["userData/harness-sync/ or", "app.harnesssync.desktop/", "state.json, backups/"], cls="store")
    s.box(800, 390, 160, 60, "Drive for desktop", ["sign-in, transport"], cls="ext")
    s.box(560, 390, 190, 60, "Other computers", ["Tenon or Harness Sync app"], cls="proc")
    s.edge([(255, 122), (300, 180)], "invoke", at=(282, 140))
    s.edge([(255, 202), (300, 202)])
    s.edge([(300, 236), (255, 282)], "changed", at=(285, 272))
    s.edge([(490, 202), (535, 202)], "IPC", at=(512, 196))
    s.edge([(755, 108), (800, 108)])
    s.edge([(755, 211), (800, 211)], "atomic", at=(778, 205))
    s.edge([(755, 314), (800, 314)])
    s.edge([(960, 108), (972, 108), (972, 420), (960, 420)], tail="a")
    s.edge([(800, 420), (750, 420)], "sync", at=(775, 414), tail="a")
    s.save(f"{OUT}/harness-sync.svg")


def trust():
    s = SVG(1000, 842, "Trust boundaries and sensitive-data flow",
            "Trust zones of the desktop app: sandboxed renderer, privileged Electron main, loopback server, workspace "
            "files, harness child processes and external services, with the control at each crossing and known gaps in red.")
    s.heading("Trust boundaries and sensitive data", "dashed = trust zone · orange = sensitive data · red = known gap (see threat model)")
    s.zone(20, 70, 230, 230, "Renderer sandbox (untrusted input)")
    s.box(40, 100, 190, 86, "Solid renderer", ["contextIsolation, sandbox,", "no nodeIntegration",
          "strict CSP; svg, html sandboxed"], cls="sub")
    s.box(40, 198, 190, 90, "Untrusted inputs", ["note bodies, URLs, IPC args,", "provider + agent output,", "workspace content"], cls="sub")
    s.zone(20, 330, 230, 290, "Electron main (privileged)")
    s.box(40, 360, 190, 84, "IPC handlers", ["allowlisted channels", "export ≤32 MiB, dialog", "deep links: confirmed"], cls="sub")
    s.box(40, 456, 190, 66, "Google + mail accounts", ["PKCE loopback OAuth, IMAP app pw", "state-checked, safeStorage"], cls="sub")
    s.box(40, 534, 190, 70, "Profile data", ["drafts.sqlite (plaintext)", "electron-store files"], cls="store")
    s.zone(300, 70, 330, 380, "Loopback server process")
    s.box(320, 100, 290, 74, "Authorization", ["Basic auth opencode:<uuid>", "header · one-time ticket for sockets"], cls="sub")
    s.box(320, 186, 290, 70, "Workspace routing", ["directory → instance, LocationMutation", "project config: trusted folders only"], cls="sub")
    s.box(320, 268, 290, 84, "PermissionV2", ["rules: allow / ask / deny", "harness add: Settings only, no tool", "plan agent denies edits"], cls="sub")
    s.box(320, 364, 220, 70, "Secrets at rest", ["auth.json, harness-credentials.json", "SQLite profile, harnesses.json"], cls="store")
    s.zone(680, 70, 300, 150, "Workspace filesystem + Tenon vault")
    s.box(700, 100, 260, 100, "Canonical files", ["projects/*, .tenon/ (cards, calendar)", "vault: pages, timeline, logs", "no machine paths; may be synced"], cls="store")
    s.zone(680, 250, 300, 180, "Harness child processes (run as user)")
    s.box(700, 280, 260, 64, "Codex / ACP agents", ["incl. upstream OpenCode (opencode acp)", "own tools; ask via request_permission"], cls="proc")
    s.box(700, 354, 260, 60, "Filtered environment", ["allowlist + per-harness env"], cls="proc")
    s.zone(300, 480, 680, 140, "External network")
    s.box(315, 512, 155, 84, "Google APIs", ["oauth2, Calendar, Tasks", "via net.fetch"], cls="ext")
    s.box(485, 512, 155, 84, "LLM providers", ["prompts include", "workspace content"], cls="ext")
    s.box(655, 512, 155, 84, "Package registries", ["npm, pnpm, Bun, Homebrew,", "WinGet, Scoop, PyPI:", "harness CLI updates"], cls="ext")
    s.box(825, 512, 145, 84, "System browser", ["http/https/mailto", "via openExternal"], cls="ext")
    s.edge([(230, 137), (260, 137), (260, 400), (230, 400)], "preload\nIPC", at=(280, 260))
    s.edge([(230, 120), (320, 120)], "HTTP 127.0.0.1", at=(275, 113), cls="sens", head="as")
    s.edge([(610, 221), (700, 160)], "validated\nrelative paths", at=(655, 182), cls="sens", head="as")
    s.edge([(610, 310), (700, 310)], "spawn + stdio", at=(655, 303))
    s.edge([(700, 330), (630, 330)], "", head="a")
    s.edge([(700, 400), (630, 400)], "tenon MCP\nper-runtime token", at=(665, 393))
    s.edge([(230, 489), (300, 540), (320, 540)], "tokens", at=(282, 530), cls="sens", head="as")
    s.edge([(575, 352), (575, 512)], "prompts + context", at=(520, 470), cls="sens", head="as")
    s.edge([(600, 450), (600, 470), (732, 470), (732, 512)], "update: server-chosen\nnpm / brew, user's ID only", at=(690, 456))
    s.edge([(230, 425), (282, 425), (282, 608), (897, 608), (897, 596)], "open-external", at=(560, 612))
    s.zone(20, 636, 960, 108, "Workbench panel tools (Electron main)")
    s.box(40, 664, 220, 66, "Workbench browser", ["WebContentsView, persist:tenon-browser", "permissions denied, app server blocked"], cls="sub")
    s.box(275, 664, 220, 66, "Agent + mail bridges", ["127.0.0.1:0, bearer token in server env", "Origin refused; mail has no send route"], cls="sub")
    s.box(510, 664, 220, 66, "Device tools", ["adb, emulator, simctl, idb", "fixed argument lists, no shell"], cls="sub")
    s.box(745, 664, 215, 66, "tenon-file://", ["read-only, issued URLs only", "path checked inside the folder"], cls="sub")
    s.box(20, 756, 960, 72, "Known gaps (threat model)", ["auth_token on web page links · open-path/reveal-path take absolute paths until the workspace-ID contract · drafts unencrypted", "per-harness env visible to that harness · html design frames: WebRTC TURN over TCP from nested frames"], cls="gapz")
    s.save(f"{OUT}/trust-boundaries.svg")


def deployment():
    s = SVG(1000, 730, "Deployment view of Tenon Workbench",
            "UML deployment view: the user's machine runs the Electron main, renderer and utility-process server, optional "
            "harness processes, CLI daemon, dictation engine and bundled Cua Driver, with userData, XDG data and workspace artifacts, plus external services.")
    s.heading("Deployment view", "UML 2.5.1 deployment diagram · unsigned development candidates; auto-update disabled")
    s.zone(20, 70, 740, 645, "«device» user machine")
    s.zone(40, 100, 450, 300, "«executionEnvironment» Electron app")
    s.box(60, 130, 200, 86, "Main process", ["out/main/index.js", "io.github.torriider97.tenonworkbench"], stereo="process")
    s.box(270, 130, 200, 86, "Renderer process", ["oc://renderer/index.html", "out/preload/index.js"], stereo="process")
    s.box(60, 240, 410, 70, "Utility process “tenon server”", ["virtual:tenon-server = tenon/dist/node/node.js",
          "listens on 127.0.0.1:<ephemeral>"])
    s.box(60, 322, 200, 64, "Loopback listeners", ["OAuth 127.0.0.1:0, ≤5 min", "browser bridge 127.0.0.1:0"], cls="sub")
    s.box(270, 322, 200, 64, "opencode-cli daemon", ["opt-in v2, dev channel only"], cls="sub")
    s.box(510, 100, 230, 76, "Harness and device processes", ["codex app-server, ACP agents (stdio,", "cwd = workspace); adb, emulator,", "simctl (macOS) for the Device tab"], cls="proc")
    s.box(510, 190, 230, 50, "WSL sidecars", ["Windows only, optional"], cls="proc")
    s.box(40, 430, 230, 200, "userData = appData/<appId>", ["tenon.settings, tenon.updater", "second-brain.google",
          "drafts.sqlite (+wal/shm)", "window-state-<id>.json", "logs/<stamp>/, Crashpad/", "tenon-workbench/ server state",
          "(XDG_STATE_HOME default)", "cli/<ver>/opencode-cli (v2)",
          ".user-data-migrated (dev copy)", "dictation/models, speech/, wake/"], cls="store")
    s.box(290, 430, 200, 100, "XDG data/tenon-workbench", ["auth.json, mcp-auth.json,", "harness-credentials.json", "SQLite, snapshots, links, vault map", "copied once from opencode/"], cls="store")
    s.box(290, 545, 200, 64, "Global config dir", ["config/tenon-workbench", "harnesses.json"], cls="store")
    s.box(510, 430, 230, 90, "Workspace directories + vault", ["projects/* (Projects)", ".tenon/ (cards, manifest, calendar)", "Tenon vault: Documents/Tenon", "(TENON_VAULT_DIR)"], cls="store")
    s.box(800, 100, 180, 60, "Google APIs", ["oauth2, calendar v3,", "tasks v1"], cls="ext")
    s.box(800, 180, 180, 60, "LLM provider APIs", ["opencode driver, agents"], cls="ext")
    s.box(800, 260, 180, 50, "System browser", [], cls="ext")
    s.box(800, 480, 180, 60, "Package registries", ["npm, Bun, Homebrew, WinGet,", "Scoop, PyPI: harness CLIs"], cls="ext")
    s.box(290, 630, 450, 70, "tenon-dictation (child of the main process)", ["resources/dictation/tenon-dictation[.exe]; JSON lines on stdio",
          "microphone capture and transcription stay on this machine"], cls="proc")
    s.box(40, 642, 230, 58, "cua-driver (server child)", ["resources/cua-driver/, SHA-256",
          "MCP on stdio, always on"], cls="proc")
    s.box(800, 560, 180, 70, "Hugging Face", ["dictation + voice models,", "fetched by main, SHA-256"], cls="ext")
    s.box(800, 330, 180, 136, "Build host", ["bun run desktop:build", "prebuild: node, rg, cua-driver", "electron-builder,", "publish: null →",
          "installer + SHA-256,", "cargo build: dictation"], cls="sub")
    s.edge([(260, 172), (270, 172)])
    s.edge([(160, 216), (160, 240)], "fork", at=(185, 232))
    s.edge([(370, 216), (370, 240)], "HTTP + SSE", at=(410, 232))
    s.edge([(60, 150), (30, 150), (30, 62), (785, 62), (785, 125), (800, 125)], "HTTPS: OAuth token, Calendar, Tasks", at=(450, 66))
    s.edge([(470, 252), (495, 252), (495, 135), (510, 135)])
    s.edge([(470, 266), (775, 266), (775, 210), (800, 210)], "HTTPS", at=(640, 260))
    s.edge([(740, 150), (765, 150), (765, 195), (800, 195)], "", cls="d")
    s.edge([(800, 285), (790, 285), (790, 415), (160, 415), (160, 386)], "redirect /oauth2/callback", at=(470, 411))
    s.edge([(470, 296), (625, 296), (625, 430)], "file I/O", at=(625, 330))
    s.edge([(60, 300), (30, 300), (30, 671), (40, 671)])
    s.edge([(470, 280), (770, 280), (770, 510), (800, 510)], "version check, npm/brew", at=(775, 472), lanchor="start")
    s.save(f"{OUT}/deployment.svg")


def workflow():
    s = SVG(1080, 150, "Development and merge workflow",
            "Feature branch, change with owning docs, local required checks, pull request, explicit user approval, merge, "
            "then delete the local branch and prune.")
    s.heading("Development workflow")
    steps = [("Feature branch", "from main"), ("Change + docs", "owning doc, diagrams"),
             ("Local checks", "typecheck, lint, test, build"), ("Pull request", "target main"),
             ("User approval", "explicit"), ("Merge, clean up", "branch -d, fetch --prune")]
    x = 20
    for i, (t, sub) in enumerate(steps):
        s.node(x, 64, 160, 56, t, sub)
        if i < len(steps) - 1:
            s.edge([(x + 160, 92), (x + 176, 92)])
        x += 176
    s.text(352, 140, "+ test:engine for core/tenon, test:routes for navigation · no GitHub Actions", "s")
    s.save(f"{OUT}/dev-workflow.svg")


component()
harness_sync()
trust()
deployment()
workflow()
