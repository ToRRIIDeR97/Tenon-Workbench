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
    `wasm-bindgen --target web` into `pkg/`, dropping the debug name section.
    That folder is generated and not committed.
  - The Vite plugin in `@tenon/app/vite` runs the build at `buildStart`, so
    every app build and dev server has a current `pkg/`.
- Components move bottom-up, as islands. A Solid component keeps its element
  and props and hands a DOM node to a Leptos component exported through
  `wasm-bindgen`:
  - The Rust side exports a class with a constructor (parent element, props,
    translator) plus `update` and `unmount`.
  - The Solid side calls `useIsland` (`app/src/utils/island.ts`). It mounts the
    island on mount and unmounts it on cleanup. It calls `update` when the
    tracked props or the locale change. Props are memos that compare by field
    (`sameFields`), so a refetch that returns the same data sends nothing.
  - The island renders the same elements, attributes and class strings as the
    Solid markup it replaces. Leptos adds comment nodes as placeholders, which
    neither layout nor accessibility sees. It writes `class` before the other
    attributes, so attribute order can differ.
  - A list moves as one island that renders every row, keyed by the row's
    content and its translated text. Unchanged rows keep their DOM nodes, as
    they did under Solid's `For`, and a language switch relabels them. A leaf island whose props rarely change renders a static view and
    remounts on `update`, which avoids setting up a reactive root per instance.
- The island calls the app's `language.t` with the same keys and parameters.
  The dictionaries move to Rust when the language context does.
- The wasm module loads once and is shared by every island:
  - desktop: behind the splash, alongside the window-ID lookup
  - web and mobile: `preloadIslands()` after the first `render`, when the
    browser is idle (at most 2 seconds later)

  `islands()` returns the loaded bindings, or nothing before the load ends. A
  component that mounts before then waits for `loadIslands()` and mounts the
  island when it resolves, unless it has been disposed first. A failed load is
  not cached, and `useIsland` tries once more.
- Gate for each component:
  - A Playwright capture of the component before and after the change, over
    variants that exercise every branch, shows identical DOM (comment nodes
    removed, attributes compared as a set), identical text, identical pixels
    and the same navigation on click.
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
- The second island is the vault row list on the Projects page (`VaultRows`, in
  place of the Solid rows in `pages/projects.tsx`): the search results, which
  mix project and page rows, and the General pages list.
  - The capture covered paused and active projects, progress of −3 to 150,
    pages with and without a known project, an unknown project, long titles
    and non-ASCII titles. DOM, text and screenshots were identical, and
    clicking a project or a page row opened the same URL.
  - The first port dropped `data-project-row` from project rows and wrapped
    the page icon's `<path>` in a `<g>`. The DOM comparison caught both before
    commit.
- The third and fourth islands are a note's backlink list (`BacklinkRows`, in
  `page-links.tsx`) and the version list in the version history dialog
  (`VersionRows`, in `page-versions.tsx`). The dates stay formatted by the
  Solid side with the app's locale, and the selected version comes in as a
  prop, so the island only renders rows and reports clicks.
  - The capture opened a note with three backlinks (a long title, a long
    snippet, a non-ASCII title with an empty snippet), clicked one, then
    opened the version history with three versions and selected the second.
    DOM (attributes and class tokens compared as sets), text, the opened URL,
    the previewed body and all 12 screenshots were identical. Only the order
    of class tokens differs after a selection change: Solid toggles tokens
    in place, the island writes the whole attribute.
  - The module grew from 145 KB to 184 KB (72 KB gzipped) with these two.
- The fifth island is the Brain home's session lists (`SessionRows`, in
  `brain-home.tsx`): one class with a `resume` flag renders either the
  Running work rows (pulse dot, title, approvals badge, project) or the
  Resume rows (title, project, relative time). The approvals count and the
  relative time are computed on the Solid side; the badge text comes from
  the `secondBrain.activity.approvals` key through the shared translate
  function. Rows are keyed by session ID, and the `animate-enter` class is
  read once when a row first appears, as `<For>` did.
  - The capture mocked two busy sessions (one with two approvals waiting, one
    with a long non-ASCII title) and three idle ones (one untitled, so its ID
    shows), then opened a Resume row. DOM (attributes and class tokens as
    sets), text, the opened URL and all 7 screenshots were identical.
  - The module is 211 KB (81 KB gzipped) with five islands.
- The sixth island is the Brain home's Projects list (`ProjectRows`): name,
  the unlabelled progress meter and the percent. The meter's width follows
  the Solid `Meter` rule (rounded half up, clamped to 2–100 %), and the
  percent text is the number as JavaScript prints it.
  - The capture mocked seven Projects (one paused, progress of −3, 7.25,
    12.5 and 150, a long and a non-ASCII name, more than five active so the
    oldest drops off), then opened one. DOM, text, the opened URL and all 6
    screenshots were identical.
  - The module is 225 KB (85 KB gzipped) with six islands.
- The seventh island is the Brain home's Today list (`TodayRows`), with the
  task check (`TaskCheck`) inside it: events show their start time or "All
  day", tasks show the round check, an overdue label, and the Project name.
  The "Nothing scheduled today" and "N more" rows are part of the island.
  The Solid side still sorts and cuts the items, and a check calls back with
  the task ID so the Solid task actions do the toggle. Rows are keyed by kind
  and ID, so the island resets each check's `checked` property on every
  update; the Solid `<For>` re-created rows and got the same effect.
  - The capture covered the empty day, then five events and six tasks (an
    empty start, all-day, overdue, a completed task, one for tomorrow, an
    unknown Project), clicked a check and a row. DOM, text, the `PUT` body
    the check sends, the opened URLs and the screenshots matched, apart from
    two edge pixels of a check's circle one colour level apart in some runs.
    That flicker appears in both builds: Solid's own markup pasted into the
    island build shows it too, and one island run matched exactly.
  - The golden markup in `ui-leptos/test/today-rows.golden.json` is the Solid
    capture itself.
  - The module is 255 KB (94 KB gzipped) with seven islands.
- The eighth island is the Project overview's two lists per Project
  (`OverviewRows`, in `project-overview.tsx`): the upcoming items (date and
  title) and the notes (a row button that opens the page). The dates are
  formatted on the Solid side with the app's locale.
  - The capture covered six groups with dated, undated and badly dated
    items, unknown Projects, more than five notes and items, long and
    non-ASCII titles, a filter, and opening a note. DOM, text, the opened URL
    and all 33 screenshots were identical.
  - The module is 265 KB (97 KB gzipped) with eight islands.
- The ninth island is the Project page's section index links
  (`SectionLinks`, in `project-home.tsx`). It mounts inside the Solid
  `<nav>`, which keeps its scroll tracking; the island renders the links,
  moves `aria-current`, and on a click (or Enter) cancels the jump and calls
  back with the section ID so the Solid side scrolls and holds the choice.
  - The capture recorded the links, the `aria-current` states and the URL
    after clicking a link, scrolling to the end and pressing Enter on the
    first link. All five elements matched byte for byte, and the screenshots
    were identical.
  - The module is 280 KB (101 KB gzipped) with nine islands.
- The tenth island is the Project page's pages grid (`PageTiles`, in
  `project-rail.tsx`): one tile per page with its title and short date, and
  the "New page" tile with its plus icon (the same `<use>` sprite reference
  the Solid icon renders). A plain click opens the page through the Solid
  callback; a click with a modifier or another button is left to the link.
  The dates and the label are prepared on the Solid side, and the error
  message under the grid stays in Solid.
  - The capture covered a dated page, a long title, a page with a bad date,
    hover, a modified click and a plain click. DOM, the URLs and both
    screenshots were identical.
  - The module is 299 KB (106 KB gzipped) with ten islands.
- The eleventh island is the Project page's GitHub task list
  (`GithubTaskRows`, in `project-github-tasks.tsx`): one row per issue or
  pull request with the done check, the title, the detail line, the status
  or "Issue" badge, and the button that opens the pull request's thread
  (the `ButtonV2` markup, written out). The Solid side builds every string
  (detail, badge, thread label) with the app's language and keeps the
  header, refresh button and empty states.
  - The capture covered open and all rows: issues with and without an
    author, a long title, failing checks, changes requested, draft, in
    review, a merged and a closed row, and a row with a thread, then opened
    that thread. DOM, the URL and all three screenshots were identical.
  - The module is 334 KB (117 KB gzipped) with eleven islands.
- The twelfth island is the macOS permission rows of the Project computer
  use card (`GrantRows`, in `project-computer-use.tsx`): each row's label
  and either "Granted" or the button that opens that privacy pane. The
  labels come from the Solid side; the rest of the card stays in Solid.
  - The capture covered a granted and a missing permission and hover. DOM
    and both screenshots were identical.
  - The module is 361 KB (125 KB gzipped) with twelve islands.
- The thirteenth island is the weekly review's row lists (`ReviewRows`, in
  `review.tsx`): one island per list, used for "Needs attention", each
  "Coming up" day, and the done, threads and pages tabs. Each row is the
  icon (a sprite `<use>` by name), the title, an optional note and an
  optional detail. The Solid side builds the strings and keeps a click
  handler per row key; repeated keys get a suffix so each row stays keyed.
  - The capture covered all eight lists, hover, the three tabs, a narrow
    width that hides the notes, and opening a page, a Project and an event.
    DOM, the URLs and all seven screenshots were identical; the weekly
    review acceptance tests pass.
  - The module is 380 KB (128 KB gzipped) with thirteen islands.
- The fourteenth island is the Command Centre's workflow run list
  (`RunRows`, in `workflow-run-view.tsx`): each run's workflow name, short
  status and Project, with `aria-current` and the pressed style on the
  selected run. The names and labels come from the Solid side. The island
  lives in its own component inside the `<Show>`, so a list that appears
  later or is recreated gets its own island.
  - The capture covered four runs (running, done, over budget, paused), a
    deleted workflow, an unknown Project, hover and selecting a run. DOM, the
    URL and all three screenshots were identical. The Command Centre
    acceptance spec gives the same result with and without the island (29
    pass; the same three tests fail on the branch either way).
- The fifteenth island is the Usage page's heaviest threads list
  (`UsageThreadRows`, in `pages/usage.tsx`): each thread's title, subagent
  count, folder, harness and model, the token total, the expand button and
  the subagent rows (main thread, each subagent with its source, the hidden
  and unreported counts), with links to delegated threads. The Solid side
  formats the numbers and words and keeps which row is open. Two details
  keep the markup and pixels the same: the chevron's `<use>` is set as inner
  HTML (built in a reactive closure, Leptos wraps SVG children in `<g>`),
  and the space before a subagent's description is its own text node, as in
  Solid (one joined text node shifted the glyphs by a pixel).
  - The capture covered four threads (subagents of every source, hidden and
    unreported counts, no title, no folder, a long title), expanding,
    switching and closing rows, hover, and opening a delegated thread and a
    thread. DOM, the URLs and all three screenshots were identical.
  - The module is 452 KB (148 KB gzipped) with fifteen islands.
- The sixteenth island is the desktop widget's Status face
  (`WidgetStatusRows`, in `desktop-widget.tsx`): running threads with their
  Project, threads waiting for approval with the Review button, recently
  finished threads, and the empty message. The Solid side still works out
  which threads run, ask or finished; the island draws them.
  - The capture ran the widget surface with four busy threads, an approval
    arriving as an event, two threads finishing, hover, and a reload with
    nothing running. DOM and all four screenshots were identical.
  - The module is 488 KB (158 KB gzipped) with sixteen islands.
- The seventeenth island is the Usage page's By day chart (`UsageDayBars`,
  in `pages/usage.tsx`): one column per day or group of days, its two bars,
  the dimming of the other columns on hover, and the grow-in on entry. The
  Solid side keeps the hovered day, the tooltip and the date pick, and
  passes the heights and labels. The island starts with the bars at
  `scaleY(0)` and the wrapper reveals them two frames after the island
  mounts, so the grow-in still plays. Style values sit behind memos so an
  update sets only the properties that changed.
  - The capture recorded the first styles each bar got (the same
    `scaleY(0)` and delays), the chart at rest, hovering, the tooltip,
    focusing a day and picking one. DOM, text and the rest screenshot were
    identical. Half a second after hovering, one bar differed by one colour
    level while the browser still held its animation layer; two and a half
    seconds after, the screenshots were identical too.
  - The module is 523 KB (167 KB gzipped) with seventeen islands.
- The eighteenth island is the Usage page's composition section
  (`UsageComposition`): the total, the range summary, the reported cost and
  its note, the token bar and the legend. It grows in the same way as the By
  day chart (`scaleX(0)` first, revealed two frames after mount).
  - The capture recorded the first styles of each bar segment, then the
    section for 30 days and for 7 days with only cache reads. DOM, those
    styles and both screenshots were identical.
  - happy-dom drops `max()` widths and `color-mix()` backgrounds, so its
    golden test leaves those declarations out on both sides; the browser
    capture checks them.
  - The module is 554 KB (175 KB gzipped) with eighteen islands.
- The nineteenth island is the Command Centre's "Done for you" action log
  (`CommandActionRows`): each row's time, verb, thread title, the steer text
  clamped to two lines, and Open. Solid still owns the `<ul>`, the heading,
  the error and the empty state; it formats the time with the locale's
  short time style and passes the words in.
  - The capture fixed the clock, then recorded three actions (one with a
    two-line steer text, one with a title that truncates), hovering Open and
    clicking it. DOM, both screenshots and the thread URL were identical.
  - The module is 564 KB (179 KB gzipped) with nineteen islands.
- The twentieth island is the Command Centre's "Waiting on you" queue
  (`ApprovalQueueRows`): each request's card with its title, Project and age,
  the permission summary, the patterns with Show more, the question text,
  Allow once, Always allow (not for risky requests), Deny, Open thread and the
  failure message. Solid keeps the reply, the busy and failed state and the
  expanded cards, and passes them in; disabled buttons carry Kobalte's
  `disabled` and `data-disabled` attributes.
  - The capture held one reply to show the busy card, then failed it, and
    recorded four requests (a risky one, one with seven patterns) before and
    after Show more, busy and failed, then opened a question's thread. DOM,
    all four screenshots and the thread URL were identical.
  - The module is 612 KB (196 KB gzipped) with twenty islands.
- The twenty-first island is the agent write preview (`AgentWritePreview`),
  shown in the inline write card and the write pill: the note, task list,
  calendar events, timeline bars and email draft. Solid keeps the typing
  animation (`useTyped`) and the timeline bar positions and passes the typed
  text and the `left` and `width` values in; the island switches on a memo of
  the kind, so typing updates only the text node.
  - The capture recorded each of the five kinds with reduced motion (a long
    note, a task without a due date, events with and without times, timeline
    items without dates). DOM and all five screenshots were identical. The
    agent write suites, typing and reduced motion included, pass unchanged.
  - The module is 656 KB (209 KB gzipped) with twenty-one islands.
- The twenty-second island is the Calendar page's agenda (`CalendarAgenda`):
  one island for every day and its rows, keyed by date and by event or task.
  Solid keeps the schedule, the peek state and the task toggle, and passes
  each day's rows in with their text already translated; the island calls
  back with the row key to open it or toggle its task, and keeps the same
  elements when a row is selected or completed.
  - The capture showed three events and four tasks across four days at a
    fixed clock, selected an event, then completed an overdue task. DOM, all
    three screenshots, the checkbox states and the saved request were
    identical, apart from an empty `style` attribute that Playwright's
    screenshot leaves on elements the island keeps.
  - The module is 709 KB (220 KB gzipped) with twenty-two islands.
- The twenty-third island is the Calendar page's task list
  (`CalendarTaskRows`), keyed by task. Solid keeps the filter, sort, peek and
  editor and passes each row's translated text in. The date line goes in as
  its parts, one text node each as Solid rendered them: as a single node the
  browser kerned "21 11:00" differently, a visible change of a few pixels.
  - The capture showed seven tasks (overdue, Google pending and synced, timed
    with an unknown project, unscheduled, completed) on each of the four
    filters, selected one and completed another. DOM, all six screenshots,
    the checkbox states and the saved request were identical, apart from the
    empty `style` attribute Playwright's screenshot leaves on kept elements.
  - The module is 735 KB (225 KB gzipped) with twenty-three islands.
- The twenty-fourth island is the Command Centre hub's Activity list for a
  Project (`HubActivityRows`): each action's title, its text after a colon,
  and how long ago it happened. Solid keeps the filter to the Project's
  threads and the relative time.
  - The capture used four actions at a fixed clock, one of them on a thread
    outside the Project and one with text. DOM, text and the screenshot were
    identical; the Command Centre suite passes unchanged.
  - The module is 753 KB (229 KB gzipped) with twenty-four islands.
- The twenty-fifth island is the hub's Needs you list (`HubNeedRows`): the
  first three waiting requests with Allow, Deny and Open. Solid keeps the
  queue, the permission summary and the reply; the island calls back with the
  request ID and reply, or the thread to open.
  - The capture showed three permissions, allowed one whose reply was held
    and then failed, and denied another so the question moved up. DOM, all
    four screenshots, the replies and the opened thread were identical; the
    Command Centre suite passes unchanged.
  - The module is 782 KB (236 KB gzipped) with twenty-five islands.
- The twenty-sixth and twenty-seventh islands are the hub's At work list
  (`HubAgentRows`) and Projects list (`HubProjectRows`). They share a Leptos
  harness logo (`harness.rs`) that draws the Tenon mark, a provider sprite
  icon, a brand image or a letter as `HarnessIcon` does; Solid resolves the
  logo with `harnessLogoView`, so sprite and image URLs stay Vite's, and
  `@tenon/ui` exports `providerIconHref` for it. Progress is passed as its
  number and the island adds the `%` as its own text node, as Solid did:
  one node kerned "0%" differently.
  - The capture showed both lists with running and with waiting threads,
    opened an agent and selected a Project. DOM, screenshots and both URLs
    were identical; the logo kinds the board fixture lacks are covered by
    markup tests written from `HarnessIcon`. The Command Centre suite passes.
  - The module is 861 KB (256 KB gzipped) with twenty-seven islands.
- The twenty-eighth island is a Project's crew cards (`HubCrewCards`),
  mounted once for working agents and once for finished ones. Each card
  shows the harness logo, title, status (waiting, the current step with its
  count, or finished with how long ago) and progress; Solid keeps the
  grouping and the selected agent, and the island calls back to toggle it.
  - The capture showed a running agent with a three-step plan and two
    finished agents, selected one in each list and deselected it. DOM, all
    eight screenshots but the first and the opened panel were identical; the
    first screenshot differed in three pixels by one colour level at the
    logo tile's edge while the entry animation finished, and the same list's
    later screenshots matched. Waiting and Command Centre-started cards are
    covered by markup tests written from `AgentCard`.
  - The module is 901 KB (266 KB gzipped) with twenty-eight islands.
- The twenty-ninth island is an agent's plan (`PlanRows`), in the lead card
  and the agent panel: a done tick, the `LoaderV2` spinner for the current
  step, or a dashed circle, then the step. Rows are keyed by position, as
  Solid's list of plain todos was.
  - The capture opened a running agent with a four-step plan (done, current,
    pending with a long text, cancelled). DOM, text and the screenshot were
    identical; the Command Centre suite, whose crew test checks the spinner's
    animation, passes.
  - The module is 919 KB (270 KB gzipped) with twenty-nine islands.
- The thirtieth island is the Routines table body (`RoutineRows`), keyed by
  routine: the name link, Off, unsupported, needs approval and denied notes,
  schedule, last and next run, the on/off switch and Run now or Approve. Solid
  keeps the data, the polling and the requests, and passes each row's
  translated text in. The island renders the Kobalte switch's markup with its
  own generated IDs and resets the input to the routine's state after a
  change, as the controlled switch did. The name and review links are plain
  anchors with the router's `link` attribute, so the Solid router's document
  click handler navigates in place. The page now imports `switch-v2.css`
  itself, which the Solid switch had brought in.
  - The capture showed five routines (done, off, failed with unsupported
    fields, running and waiting for approval with denied permissions, and
    unfiled) at a fixed clock, switched one on, ran one, approved one and
    followed a link. DOM, both screenshots, the requests in order and the
    in-place navigation were identical; the Routines suite passes.
  - The module is 958 KB (280 KB gzipped) with thirty islands.
- The thirty-first island is a Command Centre thread's Done for you list
  (`AgentWriteRows`, in `agent-writes/cards.tsx`): each write's status dot,
  headline, Open, the undo outcome and Undo. Solid keeps the store, the
  headline text, the link target and marking saved writes as seen; the
  island calls back with the write to open or undo.
  - The capture showed six writes (note, tasks, a Project, one still
    writing, a failed one and a timeline), undid three with success, a
    changed file and a failure, and opened two. DOM, all three screenshots,
    the undo requests and both URLs were identical; the Command Centre suite
    passes.
  - The module is 991 KB (286 KB gzipped) with thirty-one islands.
- The thirty-second island is the Calendar page's month cells
  (`CalendarMonth`): each day's number, New button, events, tasks and "more"
  button. Solid keeps the weekday header, the resize measurement and the
  choice of what fits, and passes the translated text in.
  - It is the first island with tooltips. An island renders the trigger
    element and sets its text as a `tenonTooltip` DOM property, so the markup
    is unchanged. `TooltipV2Host` in `@tenon/ui` listens on the island's root
    and shows the same Kobalte tooltip, with the timing and closing rules
    `TooltipV2` uses; both share `createTooltip`.
  - `IconButtonV2` leaks its `icon` prop as an attribute. The island repeats
    it so the DOM comparison stays exact.
  - The capture showed a day with six items, a three-day event and tasks,
    hovered two items, and clicked an event, a task, "more", a day and New.
    DOM, open tooltips and the grid and tooltip screenshots were identical.
    Two of the five click screenshots differed inside the detail panel, where
    repeated captures of one build also differ.
  - The module is 1032 KB (297 KB gzipped) with thirty-two islands.
- Cost: the module was 145 KB (60 KB gzipped) with the first two islands.
  - Web startup is level with the Solid build. An earlier version loaded the
    module alongside the locale, before render. That added about 40 ms to
    startup and made two Command Centre end-to-end tests fail; they press a
    shortcut straight after load.
  - Rendering is still slower than Solid: about 8 ms more for 300 page rows
    and 9 ms more for 120 project cards. Solid clones one template per row.
    Leptos builds elements a call at a time and crosses the
    JavaScript–WebAssembly boundary for each string.
  - What closed most of the gap:
    - Static SVG goes in as an `InertElement`, cloned from a cached template.
      Before, it was `inner_html` parsed per row, which cost 16% of the list's
      render.
    - Static leaf islands: the card mount went from 5.0 to 3.1 ms per 120
      cards.
    - Field-compared props: they stopped repeat updates while resources
      settle.
    - Dropping the debug name section: 58% of the module's bytes.
  - What did not help:
    - Leptos `template!`: no measurable gain over `view!` across 48 runs.
      Tachys also never applies `style:` values when it hydrates a client
      template.
    - wasm-bindgen string interning: slightly slower overall.
    - `opt-level = 3`: no faster, and larger.

  Timings are in the
  [migration record](../records/rust-migration-2026-12-19.md#phase-3-progress).
- happy-dom's global object fails web-sys's `instanceof Window` check, so the
  unit test gives the global the `Window` prototype before it loads the module.
  The Playwright checks run in Chromium and need no shim.
