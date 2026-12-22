export type ProjectCard = {
  readonly name: string
  readonly status: string
  readonly outcome: string
  readonly progressPercent: number
  readonly nextMilestone?: string | null
}

export type Translate = (key: string, params: Record<string, string>) => string

export interface ProjectCardDetails {
  update(card: ProjectCard, translate: Translate): void
  unmount(): void
  free(): void
}

export type VaultRow =
  | {
      readonly kind: "project"
      readonly id: string
      readonly name: string
      readonly paused: boolean
      readonly progressPercent: number
    }
  | { readonly kind: "page"; readonly id: string; readonly name: string; readonly project?: string }

export interface VaultRows {
  update(rows: ReadonlyArray<VaultRow>, translate: Translate): void
  unmount(): void
  free(): void
}

export type Backlink = { readonly path: string; readonly title: string; readonly snippet: string }

export interface BacklinkRows {
  update(rows: ReadonlyArray<Backlink>): void
  unmount(): void
  free(): void
}

export type Version = { readonly revision: string; readonly label: string }

export interface VersionRows {
  update(rows: ReadonlyArray<Version>, selected: string): void
  unmount(): void
  free(): void
}

export type SessionRow = {
  readonly id: string
  readonly title: string
  readonly project: string
  readonly approvals?: number
  readonly enter?: boolean
  readonly when?: string
}

export interface SessionRows {
  update(rows: ReadonlyArray<SessionRow>, translate: Translate): void
  unmount(): void
  free(): void
}

export type ProjectRow = { readonly id: string; readonly name: string; readonly progressPercent: number }

export interface ProjectRows {
  update(rows: ReadonlyArray<ProjectRow>): void
  unmount(): void
  free(): void
}

export type TodayRow = {
  readonly kind: "event" | "task"
  readonly id: string
  readonly title: string
  readonly start?: string
  readonly overdue?: boolean
  readonly project?: string
}

export interface TodayRows {
  update(rows: ReadonlyArray<TodayRow>, more: number, translate: Translate): void
  unmount(): void
  free(): void
}

export type OverviewRow = { readonly id: string; readonly title: string; readonly date?: string }

export interface OverviewRows {
  update(rows: ReadonlyArray<OverviewRow>): void
  unmount(): void
  free(): void
}

export type Section = { readonly id: string; readonly label: string }

export type GithubTaskRow = {
  readonly key: string
  readonly pull: boolean
  readonly number: number
  readonly url: string
  readonly done: boolean
  readonly title: string
  readonly detail: string
  readonly badge: string
  readonly tone: "issue" | "warn" | "muted"
  readonly thread: { readonly id: string; readonly title: string; readonly label: string } | null
}

export interface GithubTaskRows {
  update(rows: ReadonlyArray<GithubTaskRow>): void
  unmount(): void
  free(): void
}

export type Grants = {
  readonly rows: ReadonlyArray<{ readonly label: string; readonly granted: boolean; readonly settings: string }>
  readonly granted: string
  readonly open: string
}

export interface GrantRows {
  update(view: Grants): void
  unmount(): void
  free(): void
}

export type ReviewRow = {
  readonly key: string
  readonly icon: string
  readonly title: string
  readonly note: string
  readonly detail: string
}

export interface ReviewRows {
  update(rows: ReadonlyArray<ReviewRow>): void
  unmount(): void
  free(): void
}

export type RunRow = {
  readonly id: string
  readonly status: string
  readonly name: string
  readonly state: string
  readonly project: string
}

export type AgentWriteRow = {
  readonly id: string
  readonly kind: string
  readonly writing: boolean
  readonly headline: string
  readonly open?: string
  readonly status?: string
  readonly undo?: string
  readonly pending: boolean
}

export interface AgentWriteRows {
  update(writes: ReadonlyArray<AgentWriteRow>): void
  unmount(): void
  free(): void
}

export type CalendarMonthDay = {
  readonly date: string
  readonly day: string
  readonly today: boolean
  readonly inMonth: boolean
  readonly open: string
  readonly new: string
  readonly items: ReadonlyArray<{
    readonly kind: "event" | "task"
    readonly id: string
    readonly time?: string
    readonly title: string
  }>
  readonly more?: string
  readonly moreLabel: string
}

export type CalendarMonthAction = "day" | "new" | "event" | "task"

export interface CalendarMonth {
  update(days: ReadonlyArray<CalendarMonthDay>): void
  unmount(): void
  free(): void
}

export type RoutineRow = {
  readonly id: string
  readonly name: string
  readonly href: string
  readonly off?: string
  readonly unsupported?: string
  readonly approval?: string
  readonly review: string
  readonly denied?: string
  readonly schedule: string
  readonly last: string
  readonly status?: string
  readonly critical: boolean
  readonly next: string
  readonly toggleLabel: string
  readonly enabled: boolean
  readonly toggling: boolean
  readonly action: string
  readonly variant: string
  readonly busy: boolean
}

export interface RoutineRows {
  update(routines: ReadonlyArray<RoutineRow>): void
  unmount(): void
  free(): void
}

export interface RunRows {
  update(runs: ReadonlyArray<RunRow>, selected: string): void
  unmount(): void
  free(): void
}

export type UsageParts = {
  readonly total: string
  readonly summary: string
  readonly cost: string
  readonly note: string
  readonly parts: ReadonlyArray<{
    readonly kind: string
    readonly label: string
    readonly value: string
    readonly width: string
    readonly fill: string
    readonly shown: boolean
  }>
  readonly revealed: boolean
}

export interface UsageComposition {
  update(view: UsageParts): void
  unmount(): void
  free(): void
}

export type UsageDays = {
  readonly bars: ReadonlyArray<{
    readonly day: string
    readonly label: string
    readonly fresh: string
    readonly cached: string
    readonly empty: boolean
  }>
  readonly revealed: boolean
  readonly hovered: number
  readonly fresh: string
  readonly cached: string
}

export interface UsageDayBars {
  update(view: UsageDays): void
  unmount(): void
  free(): void
}

export type UsageSubRow = {
  readonly label: string
  readonly detail: string
  readonly source: string
  readonly value: string
  readonly session: string
}

export type UsageThreadRow = {
  readonly id: string
  readonly title: string
  readonly tip: string
  readonly badge: string
  readonly meta: string
  readonly total: string
  readonly toggle: string
  readonly open: boolean
  readonly main: UsageSubRow
  readonly subs: ReadonlyArray<UsageSubRow>
  readonly more: string
  readonly unreported: string
}

export interface UsageThreadRows {
  update(rows: ReadonlyArray<UsageThreadRow>): void
  unmount(): void
  free(): void
}

export type AgentWritePreviewView = {
  readonly kind: string
  readonly title?: string
  readonly text: string
  readonly tasks: ReadonlyArray<{ readonly title: string; readonly due?: string }>
  readonly events: ReadonlyArray<{ readonly title: string; readonly meta: string }>
  readonly bars: ReadonlyArray<{
    readonly title: string
    readonly status?: string
    readonly left: string
    readonly width: string
  }>
  readonly to: string
  readonly subject: string
  readonly labels: {
    readonly tasks: string
    readonly to: string
    readonly subject: string
    readonly draft: string
  }
}

export interface AgentWritePreview {
  update(view: AgentWritePreviewView): void
  unmount(): void
  free(): void
}

export type ApprovalQueueView = {
  readonly rows: ReadonlyArray<{
    readonly id: string
    readonly kind: string
    readonly risky: boolean
    readonly title: string
    readonly project: string
    readonly ago: string
    readonly summary: string
    readonly patterns: ReadonlyArray<string>
    readonly more: string
    readonly question?: string
    readonly busy: boolean
    readonly failed: boolean
  }>
  readonly labels: {
    readonly once: string
    readonly always: string
    readonly deny: string
    readonly open: string
    readonly failed: string
  }
}

export interface ApprovalQueueRows {
  update(view: ApprovalQueueView): void
  unmount(): void
  free(): void
}

export type CalendarAgendaDay = {
  readonly key: string
  readonly weekday: string
  readonly day: string
  readonly today: boolean
  readonly items: ReadonlyArray<{
    readonly key: string
    readonly task: boolean
    readonly title: string
    readonly time: string
    readonly project: string
    readonly source: string
    readonly selected: boolean
    readonly label: string
    readonly checked: boolean
  }>
}

export interface CalendarAgenda {
  update(days: ReadonlyArray<CalendarAgendaDay>): void
  unmount(): void
  free(): void
}

export type CalendarTaskRow = {
  readonly id: string
  readonly title: string
  readonly meta: ReadonlyArray<string>
  readonly overdue: string
  readonly source: string
  readonly selected: boolean
  readonly done: boolean
  readonly label: string
}

export interface CalendarTaskRows {
  update(rows: ReadonlyArray<CalendarTaskRow>): void
  unmount(): void
  free(): void
}

export type HubActivityRow = {
  readonly id: string
  readonly title: string
  readonly text: string
  readonly ago: string
}

export interface HubActivityRows {
  update(rows: ReadonlyArray<HubActivityRow>): void
  unmount(): void
  free(): void
}

export type HubNeedView = {
  readonly rows: ReadonlyArray<{
    readonly id: string
    readonly session: string
    readonly project: string
    readonly title: string
    readonly asks: string
    readonly permission: boolean
    readonly busy: boolean
    readonly failed: boolean
  }>
  readonly labels: { readonly allow: string; readonly deny: string; readonly open: string; readonly failed: string }
}

export interface HubNeedRows {
  update(view: HubNeedView): void
  unmount(): void
  free(): void
}

export type HarnessLogoView = {
  readonly kind: "tenon" | "provider" | "brand" | "letter"
  readonly href: string
  readonly letter: string
  readonly color: string
}

export type HubAgentView = {
  readonly rows: ReadonlyArray<{
    readonly id: string
    readonly logo: HarnessLogoView
    readonly name: string
    readonly meta: string
    readonly title: string
    readonly needs: boolean
    readonly status: string
    readonly progress: string
    readonly delay: string
  }>
  readonly running: string
}

export type HubProjectView = {
  readonly rows: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly outcome: string
    readonly next: string
    readonly harnesses: ReadonlyArray<{ readonly logo: HarnessLogoView; readonly name: string }>
    readonly label: string
    readonly state: "needs" | "running" | "paused" | "idle"
    readonly status: string
    readonly progress: string
    readonly delay: string
  }>
  readonly running: string
}

export type HubCrewView = {
  readonly cards: ReadonlyArray<{
    readonly id: string
    readonly logo: HarnessLogoView
    readonly name: string
    readonly sub: string
    readonly title: string
    readonly state: "needs" | "running" | "done"
    readonly status: string
    readonly step: string
    readonly ago: string
    readonly progress: string
    readonly delay: string
    readonly selected: boolean
    readonly started: string
  }>
  readonly running: string
}

export interface HubCrewCards {
  update(view: HubCrewView): void
  unmount(): void
  free(): void
}

export type PlanRow = { readonly text: string; readonly status: string }

export interface PlanRows {
  update(rows: ReadonlyArray<PlanRow>): void
  unmount(): void
  free(): void
}

export interface HubAgentRows {
  update(view: HubAgentView): void
  unmount(): void
  free(): void
}

export interface HubProjectRows {
  update(view: HubProjectView): void
  unmount(): void
  free(): void
}

export type CommandActionView = {
  readonly rows: ReadonlyArray<{
    readonly id: string
    readonly time: string
    readonly verb: string
    readonly title: string
    readonly text: string
    readonly session: string
  }>
  readonly open: string
}

export interface CommandActionRows {
  update(view: CommandActionView): void
  unmount(): void
  free(): void
}

export type WidgetStatus = {
  readonly runs: ReadonlyArray<{
    readonly id: string
    readonly title: string
    readonly project: string
    readonly approval: boolean
  }>
  readonly done: ReadonlyArray<{ readonly id: string; readonly title: string }>
  readonly empty: string
  readonly review: string
  readonly finished: string
}

export interface WidgetStatusRows {
  update(view: WidgetStatus): void
  unmount(): void
  free(): void
}

export type PageTile = {
  readonly path: string
  readonly title: string
  readonly href: string
  readonly date: string
}

export interface PageTiles {
  update(tiles: ReadonlyArray<PageTile>, label: string, creating: boolean): void
  unmount(): void
  free(): void
}

export interface SectionLinks {
  update(sections: ReadonlyArray<Section>, active: string): void
  unmount(): void
  free(): void
}

export interface Islands {
  readonly BacklinkRows: new (
    parent: HTMLElement,
    rows: ReadonlyArray<Backlink>,
    open: (path: string) => void,
  ) => BacklinkRows
  readonly GithubTaskRows: new (
    parent: HTMLElement,
    rows: ReadonlyArray<GithubTaskRow>,
    open: (url: string) => void,
    thread: (id: string) => void,
  ) => GithubTaskRows
  readonly GrantRows: new (parent: HTMLElement, view: Grants, open: (settings: string) => void) => GrantRows
  readonly OverviewRows: new (
    parent: HTMLElement,
    notes: boolean,
    rows: ReadonlyArray<OverviewRow>,
    open: (id: string) => void,
  ) => OverviewRows
  readonly ProjectCardDetails: new (parent: HTMLElement, card: ProjectCard, translate: Translate) => ProjectCardDetails
  readonly ProjectRows: new (
    parent: HTMLElement,
    rows: ReadonlyArray<ProjectRow>,
    open: (id: string) => void,
  ) => ProjectRows
  readonly PageTiles: new (
    parent: HTMLElement,
    tiles: ReadonlyArray<PageTile>,
    label: string,
    creating: boolean,
    open: (path: string) => void,
    create: () => void,
  ) => PageTiles
  readonly ReviewRows: new (
    parent: HTMLElement,
    rows: ReadonlyArray<ReviewRow>,
    open: (key: string) => void,
  ) => ReviewRows
  readonly AgentWriteRows: new (
    parent: HTMLElement,
    writes: ReadonlyArray<AgentWriteRow>,
    open: (id: string) => void,
    undo: (id: string) => void,
  ) => AgentWriteRows
  readonly CalendarMonth: new (
    parent: HTMLElement,
    days: ReadonlyArray<CalendarMonthDay>,
    act: (action: CalendarMonthAction, date: string, id: string) => void,
  ) => CalendarMonth
  readonly RoutineRows: new (
    parent: HTMLElement,
    routines: ReadonlyArray<RoutineRow>,
    toggle: (id: string, enabled: boolean) => void,
    act: (id: string) => void,
  ) => RoutineRows
  readonly RunRows: new (
    parent: HTMLElement,
    runs: ReadonlyArray<RunRow>,
    selected: string,
    select: (id: string) => void,
  ) => RunRows
  readonly SectionLinks: new (
    parent: HTMLElement,
    sections: ReadonlyArray<Section>,
    active: string,
    select: (id: string) => void,
  ) => SectionLinks
  readonly SessionRows: new (
    parent: HTMLElement,
    resume: boolean,
    rows: ReadonlyArray<SessionRow>,
    translate: Translate,
    open: (id: string) => void,
  ) => SessionRows
  readonly TodayRows: new (
    parent: HTMLElement,
    rows: ReadonlyArray<TodayRow>,
    more: number,
    translate: Translate,
    open: (kind: TodayRow["kind"] | "", id: string) => void,
    toggle: (kind: "task", id: string) => void,
  ) => TodayRows
  readonly UsageComposition: new (parent: HTMLElement, view: UsageParts) => UsageComposition
  readonly UsageDayBars: new (
    parent: HTMLElement,
    view: UsageDays,
    hover: (index: number) => void,
    pick: (index: number) => void,
  ) => UsageDayBars
  readonly UsageThreadRows: new (
    parent: HTMLElement,
    rows: ReadonlyArray<UsageThreadRow>,
    open: (id: string) => void,
    toggle: (id: string) => void,
  ) => UsageThreadRows
  readonly VaultRows: new (
    parent: HTMLElement,
    rows: ReadonlyArray<VaultRow>,
    translate: Translate,
    open: (kind: VaultRow["kind"], id: string) => void,
  ) => VaultRows
  readonly VersionRows: new (
    parent: HTMLElement,
    rows: ReadonlyArray<Version>,
    selected: string,
    select: (revision: string) => void,
  ) => VersionRows
  readonly AgentWritePreview: new (parent: HTMLElement, view: AgentWritePreviewView) => AgentWritePreview
  readonly ApprovalQueueRows: new (
    parent: HTMLElement,
    view: ApprovalQueueView,
    answer: (id: string, reply: "once" | "always" | "reject") => void,
    open: (id: string) => void,
    more: (id: string) => void,
  ) => ApprovalQueueRows
  readonly CalendarAgenda: new (
    parent: HTMLElement,
    days: ReadonlyArray<CalendarAgendaDay>,
    open: (key: string) => void,
    toggle: (key: string) => void,
  ) => CalendarAgenda
  readonly CalendarTaskRows: new (
    parent: HTMLElement,
    rows: ReadonlyArray<CalendarTaskRow>,
    open: (id: string) => void,
    toggle: (id: string) => void,
  ) => CalendarTaskRows
  readonly HubActivityRows: new (parent: HTMLElement, rows: ReadonlyArray<HubActivityRow>) => HubActivityRows
  readonly HubAgentRows: new (parent: HTMLElement, view: HubAgentView, open: (id: string) => void) => HubAgentRows
  readonly HubProjectRows: new (parent: HTMLElement, view: HubProjectView, select: (id: string) => void) => HubProjectRows
  readonly PlanRows: new (parent: HTMLElement, rows: ReadonlyArray<PlanRow>) => PlanRows
  readonly HubCrewCards: new (parent: HTMLElement, view: HubCrewView, select: (id: string) => void) => HubCrewCards
  readonly HubNeedRows: new (
    parent: HTMLElement,
    view: HubNeedView,
    answer: (id: string, reply: "once" | "reject") => void,
    open: (session: string) => void,
  ) => HubNeedRows
  readonly CommandActionRows: new (
    parent: HTMLElement,
    view: CommandActionView,
    open: (session: string) => void,
  ) => CommandActionRows
  readonly WidgetStatusRows: new (parent: HTMLElement, view: WidgetStatus, open: (id: string) => void) => WidgetStatusRows
}

const state: { loaded?: Islands; loading?: Promise<Islands> } = {}

export function loadIslands(source?: BufferSource | URL | string) {
  state.loading ??= import("@tenon/ui-leptos/pkg")
    .then(async (bindings) => {
      await bindings.default(source === undefined ? undefined : { module_or_path: source })
      state.loaded = bindings
      return bindings
    })
    .catch((error: unknown) => {
      state.loading = undefined
      throw error
    })
  return state.loading
}

export function preloadIslands() {
  const start = () => void loadIslands().catch(() => undefined)
  if (typeof requestIdleCallback === "function") requestIdleCallback(start, { timeout: 2000 })
  else setTimeout(start, 0)
}

export function islands() {
  return state.loaded
}
