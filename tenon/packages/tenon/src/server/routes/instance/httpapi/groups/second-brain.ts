import { Schema } from "effect"
import { KnowledgeVault } from "@/knowledge/vault"
import { KnowledgeSearch } from "@/knowledge/search"
import { PlannerCalendar } from "@/planner/calendar"
import { BrainProject } from "@/project/brain"
import { CommandActions } from "@/agents/command-actions"
import { CommandMemory } from "@/agents/command-memory"
import { CommandThreads } from "@/agents/command-threads"
import { Routines } from "@/agents/routines"
import { TokenUsage } from "@/agents/token-usage"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/http-api"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQueryFields } from "../middleware/workspace-routing"
import { described } from "./metadata"

const VaultPageQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  path: Schema.String,
})

const VaultProjectQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  project: Schema.String,
})

const ProjectQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  id: Schema.String,
})

export class SecondBrainConflictError extends Schema.Error<SecondBrainConflictError>("SecondBrainConflictError")(
  {
    name: Schema.Literal("SecondBrainConflictError"),
    data: Schema.Struct({ message: Schema.String }),
  },
  { httpApiStatus: 409 },
) {}

export class SecondBrainInvalidError extends Schema.Error<SecondBrainInvalidError>("SecondBrainInvalidError")(
  {
    name: Schema.Literal("SecondBrainInvalidError"),
    data: Schema.Struct({ message: Schema.String }),
  },
  { httpApiStatus: 400 },
) {}

const errors = [
  SecondBrainInvalidError,
  HttpApiError.NotFound,
  SecondBrainConflictError,
  HttpApiError.InternalServerError,
]

const CommandSetupMember = Schema.Struct({
  agent: Schema.String,
  model: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.String),
})
const CommandSetups = Schema.Struct({
  active: Schema.optional(Schema.String),
  setups: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      lead: CommandSetupMember,
      workers: Schema.Array(CommandSetupMember),
    }),
  ),
})

export const SecondBrainPaths = {
  calendar: "/second-brain/calendar",
  projects: "/second-brain/projects",
  project: "/second-brain/project",
  projectCover: "/second-brain/project/cover",
  projectIcon: "/second-brain/project/icon",
  projectThreads: "/second-brain/project-threads",
  projectWorkspace: "/second-brain/projects/workspace",
  projectScan: "/second-brain/projects/scan",
  projectLink: "/second-brain/projects/link",
  projectAdopt: "/second-brain/projects/adopt",
  projectIgnore: "/second-brain/projects/ignore",
  projectUnlink: "/second-brain/projects/unlink",
  instructions: "/second-brain/instructions",
  vault: "/second-brain/vault",
  vaultPages: "/second-brain/vault/pages",
  vaultPage: "/second-brain/vault/page",
  vaultPageHistory: "/second-brain/vault/page/history",
  vaultPageMove: "/second-brain/vault/page/move",
  vaultBacklinks: "/second-brain/vault/backlinks",
  search: "/second-brain/search",
  vaultTimeline: "/second-brain/vault/timeline",
  vaultLog: "/second-brain/vault/log",
  vaultConflicts: "/second-brain/vault/conflicts",
  vaultMigrate: "/second-brain/vault/migrate",
  undoWrite: "/second-brain/writes/:undo/undo",
  routines: "/second-brain/routines",
  routineRun: "/second-brain/routines/:id/run",
  routineApprove: "/second-brain/routines/:id/approve",
  commandDirectory: "/command-centre/directory",
  commandFolders: "/command-centre/folders",
  commandMemory: "/command-centre/memory",
  commandMemoryCompact: "/command-centre/memory/compact",
  commandActions: "/command-centre/actions",
  commandSetups: "/command-centre/setups",
  usage: "/second-brain/usage",
} as const

export const SecondBrainApi = HttpApi.make("secondBrain").add(
  HttpApiGroup.make("secondBrain")
    .add(
      HttpApiEndpoint.get("readCalendar", SecondBrainPaths.calendar, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        success: described(PlannerCalendar.Snapshot, "Calendar"),
        error: errors,
      }),
      HttpApiEndpoint.put("writeCalendar", SecondBrainPaths.calendar, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        payload: PlannerCalendar.WriteInput,
        success: described(PlannerCalendar.Snapshot, "Calendar saved"),
        error: errors,
      }),
      HttpApiEndpoint.get("listProjects", SecondBrainPaths.projects, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        success: described(Schema.Array(BrainProject.Info), "Projects"),
        error: errors,
      }),
      HttpApiEndpoint.post("createProject", SecondBrainPaths.projects, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        payload: BrainProject.CreateInput,
        success: described(BrainProject.Info, "Project created"),
        error: errors,
      }),
      HttpApiEndpoint.get("listProjectThreads", SecondBrainPaths.projectThreads, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        success: described(Schema.Array(BrainProject.ThreadSummary), "Projects with thread directories"),
        error: errors,
      }),
      HttpApiEndpoint.post("ensureWorkspaceProject", SecondBrainPaths.projectWorkspace, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        payload: BrainProject.EnsureWorkspaceInput,
        success: described(BrainProject.Info, "Project linked to the Workspace"),
        error: errors,
      }),
      HttpApiEndpoint.post("scanProjects", SecondBrainPaths.projectScan, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        success: described(BrainProject.ScanResult, "Project folders scanned"),
        error: errors,
      }),
      HttpApiEndpoint.post("adoptProjectFolders", SecondBrainPaths.projectAdopt, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        payload: BrainProject.FoldersInput,
        success: described(BrainProject.ScanResult, "Pending folders added as Projects"),
        error: errors,
      }),
      HttpApiEndpoint.post("ignoreProjectFolders", SecondBrainPaths.projectIgnore, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        payload: BrainProject.FoldersInput,
        success: described(BrainProject.ScanResult, "Pending folders no longer offered"),
        error: errors,
      }),
      HttpApiEndpoint.post("linkProjectFolder", SecondBrainPaths.projectLink, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        payload: BrainProject.LinkInput,
        success: described(BrainProject.ScanResult, "Folder linked as a Project"),
        error: errors,
      }),
      HttpApiEndpoint.post("unlinkProjectFolder", SecondBrainPaths.projectUnlink, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        payload: BrainProject.LinkInput,
        success: described(BrainProject.ScanResult, "Linked folder removed"),
        error: errors,
      }),
      HttpApiEndpoint.get("readInstructions", SecondBrainPaths.instructions, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        success: described(BrainProject.Instructions, "AGENTS.md in this folder"),
        error: errors,
      }),
      HttpApiEndpoint.put("writeInstructions", SecondBrainPaths.instructions, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        payload: BrainProject.InstructionsInput,
        success: described(BrainProject.Instructions, "AGENTS.md saved"),
        error: errors,
      }),
      HttpApiEndpoint.delete("removeInstructions", SecondBrainPaths.instructions, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        success: described(BrainProject.Instructions, "AGENTS.md removed"),
        error: errors,
      }),
      HttpApiEndpoint.get("readProject", SecondBrainPaths.project, {
        query: ProjectQuery,
        success: described(BrainProject.Info, "Project"),
        error: errors,
      }),
      HttpApiEndpoint.patch("updateProject", SecondBrainPaths.project, {
        query: ProjectQuery,
        payload: BrainProject.UpdateInput,
        success: described(BrainProject.Info, "Project updated"),
        error: errors,
      }),
      HttpApiEndpoint.delete("removeProject", SecondBrainPaths.project, {
        query: Schema.Struct({ ...ProjectQuery.fields, files: Schema.optional(Schema.Literals(["true", "false"])) }),
        success: described(
          BrainProject.Removed,
          "The Project's card, and its folder when files is true, were moved to the system trash",
        ),
        error: errors,
      }),
      HttpApiEndpoint.get("readProjectCover", SecondBrainPaths.projectCover, {
        query: ProjectQuery,
        success: described(BrainProject.Cover, "The Project's cover image as a data URL, or null"),
        error: errors,
      }),
      HttpApiEndpoint.put("writeProjectCover", SecondBrainPaths.projectCover, {
        query: ProjectQuery,
        payload: BrainProject.CoverInput,
        success: described(BrainProject.Info, "Cover image saved"),
        error: errors,
      }),
      HttpApiEndpoint.delete("removeProjectCover", SecondBrainPaths.projectCover, {
        query: ProjectQuery,
        success: described(BrainProject.Info, "Cover image removed"),
        error: errors,
      }),
      HttpApiEndpoint.get("readProjectIcon", SecondBrainPaths.projectIcon, {
        query: ProjectQuery,
        success: described(BrainProject.Cover, "The Project's picture as a data URL, or null"),
        error: errors,
      }),
      HttpApiEndpoint.put("writeProjectIcon", SecondBrainPaths.projectIcon, {
        query: ProjectQuery,
        payload: BrainProject.CoverInput,
        success: described(BrainProject.Info, "Project picture saved"),
        error: errors,
      }),
      HttpApiEndpoint.delete("removeProjectIcon", SecondBrainPaths.projectIcon, {
        query: ProjectQuery,
        success: described(BrainProject.Info, "Project picture removed"),
        error: errors,
      }),
      HttpApiEndpoint.get("readVault", SecondBrainPaths.vault, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        success: described(KnowledgeVault.Info, "The vault root and this workspace's folder"),
        error: errors,
      }),
      HttpApiEndpoint.get("listVaultPages", SecondBrainPaths.vaultPages, {
        query: Schema.Struct({
          ...WorkspaceRoutingQueryFields,
          project: Schema.optional(Schema.String),
          search: Schema.optional(Schema.String),
        }),
        success: described(Schema.Array(KnowledgeVault.PageInfo), "Vault pages"),
        error: errors,
      }),
      HttpApiEndpoint.get("readVaultPage", SecondBrainPaths.vaultPage, {
        query: VaultPageQuery,
        success: described(KnowledgeVault.Page, "Vault page"),
        error: errors,
      }),
      HttpApiEndpoint.put("writeVaultPage", SecondBrainPaths.vaultPage, {
        query: VaultPageQuery,
        payload: KnowledgeVault.PageWriteInput,
        success: described(KnowledgeVault.Page, "Vault page saved"),
        error: errors,
      }),
      HttpApiEndpoint.delete("removeVaultPage", SecondBrainPaths.vaultPage, {
        query: Schema.Struct({ ...VaultPageQuery.fields, expectedRevision: Schema.String }),
        success: described(Schema.Struct({ removed: Schema.Literal(true) }), "Vault page removed"),
        error: errors,
      }),
      HttpApiEndpoint.post("moveVaultPage", SecondBrainPaths.vaultPageMove, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        payload: KnowledgeVault.PageMoveInput,
        success: described(
          KnowledgeVault.PageMoveResult,
          "The page at its new path or title, and how many links in other pages were updated",
        ),
        error: errors,
      }),
      HttpApiEndpoint.get("readVaultBacklinks", SecondBrainPaths.vaultBacklinks, {
        query: VaultPageQuery,
        success: described(Schema.Array(KnowledgeVault.Backlink), "Pages that link to this page"),
        error: errors,
      }),
      HttpApiEndpoint.get("searchEverywhere", SecondBrainPaths.search, {
        query: Schema.Struct({
          ...WorkspaceRoutingQueryFields,
          q: Schema.String,
          limit: Schema.optional(Schema.String),
        }),
        success: described(
          KnowledgeSearch.Result,
          "Pages, tasks and events of this workspace, and threads, that mention the query",
        ),
        error: errors,
      }),
      HttpApiEndpoint.get("readVaultPageHistory", SecondBrainPaths.vaultPageHistory, {
        query: Schema.Struct({ ...VaultPageQuery.fields, revision: Schema.optional(Schema.String) }),
        success: described(
          Schema.Union([Schema.Array(KnowledgeVault.PageVersion), KnowledgeVault.PageVersionBody]),
          "Earlier versions of a page, or one version's body when a revision is given",
        ),
        error: errors,
      }),
      HttpApiEndpoint.get("readVaultTimeline", SecondBrainPaths.vaultTimeline, {
        query: VaultProjectQuery,
        success: described(KnowledgeVault.Timeline, "Project timeline"),
        error: errors,
      }),
      HttpApiEndpoint.put("writeVaultTimeline", SecondBrainPaths.vaultTimeline, {
        query: VaultProjectQuery,
        payload: KnowledgeVault.TimelineWriteInput,
        success: described(KnowledgeVault.Timeline, "Project timeline saved"),
        error: errors,
      }),
      HttpApiEndpoint.get("readVaultLog", SecondBrainPaths.vaultLog, {
        query: VaultProjectQuery,
        success: described(Schema.Array(KnowledgeVault.LogEntry), "Project log, newest first"),
        error: errors,
      }),
      HttpApiEndpoint.post("appendVaultLog", SecondBrainPaths.vaultLog, {
        query: VaultProjectQuery,
        payload: KnowledgeVault.LogInput,
        success: described(KnowledgeVault.LogEntry, "Log entry appended"),
        error: errors,
      }),
      HttpApiEndpoint.get("listVaultConflicts", SecondBrainPaths.vaultConflicts, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        success: described(Schema.Array(KnowledgeVault.Conflict), "Sync conflict copies"),
        error: errors,
      }),
      HttpApiEndpoint.post("migrateVault", SecondBrainPaths.vaultMigrate, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        success: described(KnowledgeVault.MigrateResult, "Workspace notes moved into the vault"),
        error: errors,
      }),
      HttpApiEndpoint.post("undoWrite", SecondBrainPaths.undoWrite, {
        params: { undo: Schema.String },
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        success: described(
          Schema.Struct({ undone: Schema.Literal(true) }),
          "The agent write was reverted; 409 when it was already undone or changed since",
        ),
        error: errors,
      }),
      HttpApiEndpoint.get("listRoutines", SecondBrainPaths.routines, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        success: described(Schema.Array(Routines.Info), "The workspace's routines with their next and last runs"),
        error: errors,
      }),
      HttpApiEndpoint.post("runRoutine", SecondBrainPaths.routineRun, {
        params: { id: Schema.String },
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        payload: Schema.Struct({ model: Schema.optional(CommandThreads.ModelChoice) }),
        success: described(Routines.RunResult, "The Command Centre thread the run started"),
        error: errors,
      }),
      HttpApiEndpoint.post("approveRoutine", SecondBrainPaths.routineApprove, {
        params: { id: Schema.String },
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        payload: Schema.Struct({ hash: Schema.String }),
        success: described(
          Schema.Struct({ approved: Schema.Literal(true) }),
          "The routine may run; 409 when the page changed since it was listed",
        ),
        error: errors,
      }),
      HttpApiEndpoint.post("commandDirectory", SecondBrainPaths.commandDirectory, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        success: described(Schema.Struct({ directory: Schema.String }), "Where Command Centre threads run"),
        error: errors,
      }),
      HttpApiEndpoint.get("commandFolders", SecondBrainPaths.commandFolders, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        success: described(
          Schema.Struct({ folders: Schema.Array(Schema.String) }),
          "Every Command Centre folder on this machine, the current root's first",
        ),
        error: errors,
      }),
      HttpApiEndpoint.get("searchCommandMemory", SecondBrainPaths.commandMemory, {
        query: Schema.Struct({ ...WorkspaceRoutingQueryFields, search: Schema.optional(Schema.String) }),
        success: described(Schema.Array(CommandMemory.Hit), "Command Centre threads and summaries that match"),
        error: errors,
      }),
      HttpApiEndpoint.get("listCommandActions", SecondBrainPaths.commandActions, {
        query: Schema.Struct({ ...WorkspaceRoutingQueryFields, since: Schema.optional(Schema.NumberFromString) }),
        success: described(
          Schema.Array(CommandActions.Action),
          "What the Command Centre agent did to other threads (messages, stops, answers), newest first; since keeps those at or after that time in epoch milliseconds",
        ),
        error: errors,
      }),
      HttpApiEndpoint.get("readCommandSetups", SecondBrainPaths.commandSetups, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        success: described(CommandSetups, "Saved orchestrator setups and the one in use"),
        error: errors,
      }),
      HttpApiEndpoint.put("writeCommandSetups", SecondBrainPaths.commandSetups, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        payload: CommandSetups,
        success: described(CommandSetups, "The setups as saved; 400 when one isn't valid"),
        error: errors,
      }),
      HttpApiEndpoint.get("readUsage", SecondBrainPaths.usage, {
        query: Schema.Struct({
          ...WorkspaceRoutingQueryFields,
          since: Schema.optional(Schema.NumberFromString),
          until: Schema.optional(Schema.NumberFromString),
          offset: Schema.optional(Schema.NumberFromString),
          harness: Schema.optional(Schema.String),
          model: Schema.optional(Schema.String),
          sort: Schema.optional(TokenUsage.Sort),
        }),
        success: described(
          TokenUsage.Summary,
          "Token usage across every thread from since up to (not including) until in epoch milliseconds, including subagents, optionally for one harness and model; offset is the viewer's timezone offset in minutes for day buckets; sort orders the heaviest threads by tokens, cost or most recent; available lists every harness and its models in the window",
        ),
        error: errors,
      }),
      HttpApiEndpoint.post("compactCommandMemory", SecondBrainPaths.commandMemoryCompact, {
        query: Schema.Struct(WorkspaceRoutingQueryFields),
        payload: Schema.Struct({
          days: Schema.Number,
          model: Schema.optional(CommandThreads.ModelChoice),
        }),
        success: described(CommandMemory.CompactResult, "Old Command Centre threads summarised and deleted"),
        error: errors,
      }),
    )
    .annotateMerge(
      OpenApi.annotations({
        title: "second brain",
        description: "Workspace-scoped notes, the Tenon vault and local calendar data.",
      }),
    )
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
