# Command Centre assistant

## Problem

The Command Centre can send Projects to orchestrators, but it behaves like a thread, not an
assistant. Its model can only be changed inside the full thread view, a team ("Neon runs it,
Sonnet 5.6 does the work") must be retyped each time, Tenon's internal notices show as if the
user wrote them, replies use the Windows voice, answering needs a click on the mic, and nothing
reaches the user properly when Tenon is minimised or a game is running.

Example, before: an orchestrator asks "dash or slide first?" while the user plays a game. The
user hears a generic ping, later finds a grey `[Tenon] Your delegated task "Player" asks: …`
bubble in the thread, and types a reply. After: the Command Centre answers it when the user has
already said what they want. Otherwise Juniper asks one sentence over the game, the mic opens,
the user says "dash", and the work carries on. Nothing is drawn over the game.

## Views

![Current: notices, voice and nudges all end in the thread or the strip](diagrams/current.svg)

![Proposed: setups choose the team, quiet rules filter the thread, reach decides how to contact the user](diagrams/proposed.svg)

![Implementation detail: a nudge from the tool call to a spoken answer](diagrams/implementation.svg)

## Parts and criteria

### P1 Composer: master model and setups (depends on nothing)

- **AC-1** The Ctrl+J bar shows the live model pill for the current conversation. Choosing a model
  there switches that conversation, and becomes the default for new ones. The harness is locked
  while a turn runs; the model isn't.
- **AC-2** A setup is a name, an orchestrator (agent, model, effort) and up to six workers. Setups
  are created, edited, deleted and chosen from a pill in the Command Centre composer (thread and
  Ctrl+J bar). An empty name reads as the models, for example "Neon + Sonnet 5.6". "Same as
  Command Centre" means no setup.
- **AC-3** `project_lead` without an agent or model uses the chosen setup's orchestrator, and the
  brief names its workers with exact ids. An explicit agent or model still wins. An existing lead
  on another model is switched before the next goal; if it is busy and can't switch, it keeps its
  model and still gets the goal. With no setup, behaviour is unchanged.
- **AC-4** Setups live in `<vault>/.command-centre/setups.json`, written atomically. A missing or
  malformed file reads as none. Input is bounded and validated on the server.

### P2 Quiet conversation (depends on nothing)

- **AC-5** In a Command Centre thread, messages starting `[Tenon] ` are not shown, nor the tool
  steps and thinking of the turns they start. What she then says to the user is shown. Other
  threads are unchanged.
- **AC-6** A reply that is only `[quiet]` is never shown, spoken or used as the latest reply, also
  while it is still streaming.
- **AC-7** After 30 minutes away, a conversation with new messages from the user is tidied once:
  she updates three vault pages (`Command Centre/You.md`, `Projects.md`, `Decisions.md`), then the
  thread is compacted. Nothing runs while she is working.
- **AC-8** `recent_messages` gives her the user's own messages word for word, newest first within
  12,000 characters, without notices. Threads outside the Command Centre can't write the three
  pages.

### P3 Judgement (depends on P2)

- **AC-9** Her instructions say when she answers an agent herself (she can point to something the
  user said, an earlier decision or Project precedent) and what always goes to the user (hard to
  undo, costly, public, scope), and that she tells the user afterwards.
- **AC-10** Every answer she gives a waiting agent through `message_task` is logged with the
  question, the answer and her reason, unless she marks it as the user's own answer. The evening
  wrap-up lists that day's logged answers.

### P4 Voice and hands-free answers (depends on nothing)

- **AC-11** Turning voice on downloads the engine, model and Juniper once, each checked against a
  pinned size and SHA-256; an interrupted or wrong file is never used. The installer doesn't grow.
- **AC-12** Speech is made on this computer. Only main names the program, model and voice; the
  renderer passes text (bounded). Audio files are deleted after reading. Where Juniper can't run,
  Settings says so and the system voice is used.
- **AC-13** After a spoken question the mic opens by itself, with a tick on open and close. It
  closes after the user stops talking, or after 8 seconds without speech. It asks once. She says
  back what she heard and the text is sent to that conversation. No model for dictation means no
  mic, and the question stays on screen.

### P5 Reaching the user (depends on P2, P4)

- **AC-14** How a message is delivered follows this table, first match wins.

| Situation                         | Sound                             | Spoken            | Mic                 | Shown           |
| --------------------------------- | --------------------------------- | ----------------- | ------------------- | --------------- |
| 21:00–08:00, or six already today | no                                | no                | no                  | in the app only |
| Away from the computer (5 min)    | held until the user is back       |                   |                     |                 |
| On a call                         | held until it ends, then one card |                   |                     |                 |
| Game with voice chat              | ping                              | no                | with Ctrl+Alt+Space | in the app only |
| Full screen, or unknown           | ping                              | yes               | after a question    | in the app only |
| Tenon in front                    | only for a question or failure    | question or brief | after a question    | in the app      |
| Otherwise                         | ping                              | question or brief | after a question    | corner card     |

- **AC-15** Nothing is ever drawn over a full-screen app by itself, and a card never takes focus.
- **AC-16** Held messages arrive as one message, the most important first, with the count of the rest.
- **AC-17** The morning brief is asked for once, at the first sit-down between 08:00 and 17:00; the
  evening wrap-up once between 18:00 and 21:00. Neither runs if the Command Centre has no
  conversation used in the last 14 days.
- **AC-18** With several Tenon windows open, one message is delivered once.

## Scope

- Core: `harness/lead-setups.ts` (new), `harness/delegation.ts`, `harness/delegation-tasks.ts`,
  `harness/app-tools.ts`, `remote-access/scope.ts`.
- Server: `agents/app-tools.ts`, `agents/command-actions.ts`, `agents/command-agent.md`, the
  `second-brain` HTTP group.
- App: `features/command-centre/*`, `pages/session.tsx`, `timeline/projection.ts`,
  `features/desktop-widget`, `settings-v2/command-centre.tsx`, `context/platform.tsx`.
- Desktop: `speech*.ts`, `presence.ts`, `reach.ts` (new), `widget.ts`, IPC and preload.
- Native: `presence.rs` (Windows foreground window and notification state).

## Invariants

- No message is approved, sent by email or answered with the user's permissions by this work.
- Renderer calls never carry a program, path or URL. No transcript or spoken text is logged.
- Agents' question text stays data. Files stay canonical and readable by hand.
- Other threads, the phone companion and the browser app keep working without the desktop parts.

## Platforms

Windows reads full screen through `tenon_native` and mic use and known games from the registry.
macOS reads them through `osascript` (AppKit, CoreGraphics, AVFoundation), never through a permission prompt;
known games don't exist there, so a full-screen call counts as a call. When a check fails, the
situation is "unknown" and nothing is drawn. macOS can't be run on this machine.

## Overlap with work in progress

The user's checkout has uncommitted edits to `delegation-tasks.ts`, `session.ts`, `submit.ts`,
`prompt-input-v2.tsx` and `en.ts`. This branch starts from `origin/main` and doesn't include them.

## Commands

```sh
cd tenon/packages/core && bun test test/lead-setups.acceptance.test.ts test/lead-setups.verify.test.ts
cd tenon/packages/tenon && bun test test/agents/command-assistant.acceptance.test.ts
cd tenon/packages/app && bun test --conditions=solid src/features/command-centre/assistant.acceptance.test.ts src/features/command-centre/assistant.verify.test.ts
cd tenon/packages/desktop && bun test src/main/speech.acceptance.test.ts src/main/presence.acceptance.test.ts
cd tenon/packages/app && bunx playwright test e2e/acceptance/command-assistant.spec.ts
bun run check && bun run test:engine
```

## Completion evidence

Base `0cc41e93`. The work is uncommitted on `codex/command-centre-assistant`. One agent wrote the
plan, the tests and the code.

| Criteria                 | Evidence                                                                                                                                                                                                                                     |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1, AC-2, AC-5         | `e2e/acceptance/command-assistant.spec.ts`, 4 of 4; notices were visible in the thread on the base                                                                                                                                           |
| AC-2, AC-3, AC-4         | `core/test/lead-setups.acceptance.test.ts`, `lead-setups.verify.test.ts`                                                                                                                                                                     |
| AC-6, AC-7, AC-16, AC-17 | `assistant.acceptance.test.ts`, `assistant.verify.test.ts`, `rhythm.test.ts`                                                                                                                                                                 |
| AC-8, AC-9, AC-10        | `tenon/test/agents/command-assistant.acceptance.test.ts`                                                                                                                                                                                     |
| AC-11, AC-12             | `desktop/src/main/speech.acceptance.test.ts`; in the real app 73,141,323 bytes downloaded, checked, unpacked, and a 2.48 s WAV made                                                                                                          |
| AC-13                    | endpointer tests; in the real app with a stand-in microphone: spoken question, mic opened, closed after speech, "I heard: dash first", `(spoken) dash first` sent to that conversation; without speech it closed and waited for the shortcut |
| AC-14, AC-15, AC-18      | `presence.acceptance.test.ts` and the policy tests; in the real app the card used `showInactive`, sat bottom right, went when a full-screen game started and wasn't drawn during one; a second claim was refused                             |

The real-app runs used the isolated onboarding test mode, a stand-in for the foreground window and
dictation, and muted audio. The Windows check itself was run separately against the live desktop.

**Test changes after the freeze.** None in the thirteen frozen files. One older test,
`command-strip-target.verify.test.ts`, asserted the "Runs on" label that AC-1 replaces with the live
model pill; it now asserts that the pill is bound to the conversation. `rhythm.test.ts`, `presence.test.ts` and
`e2e/regression/command-built-in-model.spec.ts` were added.

**Checks.** `test:engine`, desktop speech and presence tests, app feature, component, context and i18n
tests, typecheck, lint and format check pass on the final code. The full `bun run test`, `test:routes`
and `build` passed before the review fixes and were not repeated after them.

**Review.** Three Sonnet reviewers scored the first complete version 7, 7 and 8.5 out of 10. Every
deduction was fixed: the built-in model in the Ctrl+J bar, notices in the queue, the wrap-up's newest
answers, failed microphone checks, a long first message, the news card's timer, the macOS card check
and the security notes. The user ended the review there, so the fixes were not scored again.

**Not verified.** Everything on macOS. A real voice through a real microphone. The brief, wrap-up and
tidy-up with a live model (their timing and prompts are tested, not what a model writes). The full
Windows installer.

**Known on the base too.** Five tests in `command-centre.spec.ts` (lines 50, 63, 112, 165, 634) fail
on `0cc41e93` in the same way.
