export * as Native from "./native"

import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { diffLines, formatPatch, structuredPatch } from "diff"
import { systemError, type SystemErrorTag } from "effect/PlatformError"

export interface NativeDiffItem {
  fileName: string
  oldText: string
  newText: string
  contextLines: number
}

export interface NativeDiffResult {
  patch: string
  additions: number
  deletions: number
}

export interface NativeDiffBatchResult extends NativeDiffResult {
  fileName: string
}

export interface NativeWorkspaceIndex {
  files: string[]
  directories: string[]
}

export interface NativeFuzzyHit {
  text: string
  score: number
}

export interface NativeProcessOptions {
  cwd?: string
  env?: Record<string, string>
  stdin?: Buffer
}

export interface NativeProcessResult {
  code: number
  stdout: Buffer
  stderr: Buffer
}

export interface NativeAddon {
  diffUnified(fileName: string, oldText: string, newText: string, contextLines: number): NativeDiffResult
  diffBatch(items: NativeDiffItem[]): NativeDiffBatchResult[]
  indexWorkspace(basePath: string, limit?: number): Promise<NativeWorkspaceIndex>
  fuzzyFilter(query: string, candidates: string[], limit?: number): NativeFuzzyHit[]
  runProcess?(command: string, args: string[], options?: NativeProcessOptions): Promise<NativeProcessResult>
  plannerCalendarDecode?(source: string): string
  usageSummarize?(input: string): string
  patchParse?(text: string, strict: boolean): string
  editReplace?(content: string, oldString: string, newString: string, replaceAll: boolean): string
  grepSearch?(
    cwd: string,
    pattern: string,
    file: string | undefined,
    include: string | undefined,
    limit: number,
  ): Promise<{ lines: string[]; invalid?: string | null }>
  filesList?(cwd: string, globs: string[], hidden: boolean, follow: boolean, limit: number): Promise<string[]>
  readPage?(
    path: string,
    first: number,
    offset: number,
    limit: number,
  ): Promise<{ content: string; lines: number; next?: number | null; failure?: "binary" | "malformed" | null }>
  readLines?(path: string, offset: number, limit: number): Promise<NativeReadLines>
  truncateCut?(text: string, maxLines: number, maxBytes: number, tail: boolean): NativeTruncateCut | null
  shellTail?(text: string, maxLines: number, maxBytes: number): string | null
  vcsSplitPatch?(stdout: Buffer, truncated: boolean): { files: (string | null | undefined)[]; starts: number[] }
  wildcardMatch?(input: string, pattern: string): boolean
  permissionLastRule?(permission: string, pattern: string, permissions: string[], patterns: string[]): number
  patchDerive?(path: string, chunks: string, original: string, strict: boolean): NativePatchUpdate
  plannerCalendarEncode?(events: string, tasks: string, revision: string): string
  plannerCalendarRealDate?(value: string): boolean
  plannerCalendarRead?(directory: string): NativeCalendarRead
  plannerCalendarSearch?(directory: string, needle: string, limit: number): NativeCalendarSearch
  plannerCalendarSave?(
    directory: string,
    events: string,
    tasks: string,
    expectedRevision: string | undefined,
    revision: string,
  ): NativeCalendarSaved
  wikiLinks?(body: string): NativeWikiLink[]
  wikiBacklinks?(body: string, radius: number): string[]
  wikiLinksTo?(body: string, keys: string[]): number
  wikiRewriteLinks?(body: string, keys: string[], target: string): { body: string; count: number } | null
  wikiSnippet?(window: string, before: boolean, after: boolean): string
  wikiPageKeys?(path: string, title: string): string[]
  wikiTargetKey?(reference: string): string
  wikiNormalize?(value: string): string
  VaultIndex?: new (directory: string) => NativeVaultIndex
  ProjectCards?: new (directory: string) => NativeProjectCards
  locationFileRead?(directory: string, relative: string, limit: number): Promise<Buffer | null>
  locationFileWrite?(directory: string, relative: string, content: Buffer): Promise<NativeVaultWritten>
  locationFileCreate?(directory: string, relative: string, content: Buffer): Promise<NativeVaultWritten>
  locationFileWriteIfUnchanged?(
    directory: string,
    relative: string,
    content: Buffer,
    expected: Buffer,
  ): Promise<NativeVaultWritten>
  locationFileRemove?(directory: string, relative: string): Promise<NativeVaultWritten>
  vaultScanFolders?(
    directory: string,
    name: string,
    limit: number,
  ): Promise<{ folder: string; text?: string; unreadable?: boolean }[] | null>
  vaultConflicts?(directory: string): Promise<string[]>
  vaultFileRead?(base: string, relative: string, limit: number): Promise<Buffer | null>
  vaultFileCreate?(base: string, relative: string, content: Buffer): Promise<NativeVaultWritten>
  vaultFileWriteIfUnchanged?(
    base: string,
    relative: string,
    content: Buffer,
    expected: Buffer,
  ): Promise<NativeVaultWritten>
  vaultFileRemove?(base: string, relative: string): Promise<NativeVaultWritten>
  vaultTimelineItems?(items: string): string | null
  vaultTimelineRead?(base: string, folder: string): Promise<Buffer>
  vaultTimelineWrite?(base: string, folder: string, items: string, expected: string | undefined): Promise<Buffer>
  vaultLogRead?(base: string, folder: string): Promise<Buffer>
  vaultLogRemove?(base: string, relative: string, line: string): Promise<NativeVaultWritten>
  vaultPageRead?(base: string, relative: string, projects: boolean): Promise<Buffer>
  vaultPageWrite?(
    base: string,
    relative: string,
    input: {
      body: string
      title?: string
      properties?: string
      expected?: string
      create: boolean
      folder?: string
      id: string
    },
  ): Promise<Buffer>
  vaultPageRemove?(base: string, relative: string, expected: string): Promise<Buffer>
  vaultPageMove?(
    base: string,
    relative: string,
    expected: string,
    title: string | undefined,
    folder: string | undefined,
    root: boolean,
  ): Promise<Buffer>
  vaultPageHistory?(base: string, relative: string): Promise<Buffer>
  vaultPageVersion?(base: string, relative: string, revision: string): Promise<Buffer>
  vaultFolderPages?(base: string, name: string): Promise<Buffer>
  projectCardDecode?(source: string, path: string): string
  projectCardEncode?(info: string, previous: string | undefined, body: string | undefined): string
  projectImageDecode?(dataUrl: string): { extension?: string; bytes?: Buffer; reason?: string }
  projectImageDataUrl?(name: string, bytes: Uint8Array): string | null
  workspaceProjectFolders?(root: string): Promise<string[]>
  workspaceInstructionsRead?(root: string): Promise<string>
  plannerTimelinesSync?(directory: string, touched: string[] | undefined): Promise<string>
  workspaceManifestRead?(root: string): Promise<string>
  vaultProjectFolders?(directory: string): Promise<string>
  vaultWorkspaceFolders?(root: string): Promise<string>
  vaultMigrate?(location: string, root: string, folder: string, directory: string, stamp: string): Promise<string>
  vaultOpen?(input: {
    root: string
    data: string
    directory: string
    name: string
    repository?: string
    machine: string
    id: string
  }): Promise<string>
  fileMutationCreate?(path: string, content: Buffer): Promise<NativeVaultWritten>
  fileMutationWrite?(path: string, content: Buffer): Promise<NativeVaultWritten>
  fileMutationWritePreservingBom?(path: string, text: string): Promise<NativeVaultWritten>
  fileMutationWriteIfUnchanged?(path: string, content: Buffer, expected: Buffer): Promise<NativeVaultWritten>
  fileMutationRemove?(path: string): Promise<NativeVaultWritten>
  vaultFileAppend?(base: string, relative: string, content: string): Promise<string>
  vaultFileEntries?(
    base: string,
    relative: string,
  ): Promise<{ name: string; type: "file" | "directory" | "symlink" | "other" }[] | null>
  frontmatterStringify?(data: string): string | { failure: "kind" | "date" | "range" | "input"; message: string }
  frontmatterParse?(
    source: string,
  ):
    | { data: string; content: number }
    | { failure: "rejected" | "yaml" | "engine" | "shape" | "json" | "range"; message: string }
}

export interface NativeVaultRefresh {
  changed: boolean
  live: number[]
  fresh: { stamp: number; info: string }[]
  skipped: { path: string; error: string }[]
}

export interface NativeVaultHit {
  stamp: number
  snippet: string
}

export interface NativeProjectCards {
  forget(canonical: string): void
  list(): Promise<string>
}

export interface NativeVaultWritten {
  done: boolean
  path: string
}

export interface NativeVaultIndex {
  folders(): string[]
  refresh(owners: string[]): Promise<NativeVaultRefresh>
  list(project: string | undefined, query: string): number[]
  search(needle: string, limit: number): NativeVaultHit[]
  backlinks(keys: string[], exclude: string): NativeVaultHit[]
  forget(path: string): void
}

export interface NativeWikiLink {
  index: number
  length: number
  reference: string
  key: string
}

export interface NativeCalendarRead {
  snapshot: string
  migrated: boolean
  movedAside?: string | null
}

export interface NativeCalendarSearch {
  result: string
  migrated: boolean
  movedAside?: string | null
}

export interface NativeReadLines {
  raw: string[]
  count: number
  cut: boolean
  more: boolean
}

export interface NativeTruncateCut {
  preview: string
  removed: number
  bytes: boolean
}

export interface NativePatchUpdate {
  content: string
  bom: boolean
  unifiedDiff: string
}

export interface NativeCalendarSaved extends NativeCalendarRead {
  touched?: string[] | null
}

const engineFunctions = [
  "plannerCalendarDecode",
  "usageSummarize",
  "patchParse",
  "editReplace",
  "truncateCut",
  "shellTail",
  "vcsSplitPatch",
  "wildcardMatch",
  "permissionLastRule",
  "readLines",
  "readPage",
  "filesList",
  "grepSearch",
  "patchDerive",
  "plannerCalendarEncode",
  "plannerCalendarRealDate",
  "plannerCalendarRead",
  "plannerCalendarSearch",
  "plannerCalendarSave",
  "wikiLinks",
  "wikiBacklinks",
  "wikiLinksTo",
  "wikiRewriteLinks",
  "wikiSnippet",
  "wikiPageKeys",
  "wikiTargetKey",
  "wikiNormalize",
  "frontmatterParse",
  "frontmatterStringify",
  "VaultIndex",
  "ProjectCards",
  "locationFileRead",
  "locationFileWrite",
  "locationFileCreate",
  "locationFileWriteIfUnchanged",
  "locationFileRemove",
  "vaultScanFolders",
  "vaultConflicts",
  "vaultFileRead",
  "vaultFileCreate",
  "vaultFileWriteIfUnchanged",
  "vaultFileRemove",
  "vaultTimelineItems",
  "vaultTimelineRead",
  "vaultTimelineWrite",
  "vaultLogRead",
  "vaultLogRemove",
  "vaultPageRead",
  "vaultPageWrite",
  "vaultPageRemove",
  "vaultPageMove",
  "vaultPageHistory",
  "vaultPageVersion",
  "vaultFolderPages",
  "projectCardDecode",
  "projectCardEncode",
  "projectImageDecode",
  "projectImageDataUrl",
  "workspaceProjectFolders",
  "workspaceInstructionsRead",
  "plannerTimelinesSync",
  "workspaceManifestRead",
  "vaultProjectFolders",
  "vaultWorkspaceFolders",
  "vaultOpen",
  "vaultMigrate",
  "fileMutationCreate",
  "fileMutationWrite",
  "fileMutationWritePreservingBom",
  "fileMutationWriteIfUnchanged",
  "fileMutationRemove",
  "vaultFileAppend",
  "vaultFileEntries",
] as const

export type NativeEngine = Required<Pick<NativeAddon, (typeof engineFunctions)[number]>>

export class EngineUnavailableError extends Error {
  constructor() {
    super("The Tenon native engine is not built. Run `bun run build:native` from the repository root.")
    this.name = "EngineUnavailableError"
  }
}

const require = createRequire(import.meta.url)
const DEFAULT_CONTEXT_LINES = 4

const candidatePaths = () => {
  const candidates: string[] = []
  const explicit = process.env.TENON_NATIVE_ADDON
  if (explicit) candidates.push(explicit)
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resources) candidates.push(path.join(resources, "native", "tenon_native.node"))
  candidates.push(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../native/tenon_native.node"))
  return candidates
}

let addon: NativeAddon | null | undefined

const resolve = (): NativeAddon | undefined => {
  if (addon !== undefined) return addon ?? undefined
  addon =
    candidatePaths().reduce<NativeAddon | undefined>((found, candidate) => {
      if (found) return found
      try {
        const value = require(candidate) as NativeAddon
        return typeof value?.diffUnified === "function" ? value : undefined
      } catch {
        return undefined
      }
    }, undefined) ?? null
  return addon ?? undefined
}

const load = (): NativeAddon | undefined => (process.env.TENON_DISABLE_NATIVE === "true" ? undefined : resolve())

export function engine(): NativeEngine {
  const native = resolve()
  if (!native || engineFunctions.some((name) => typeof native[name] !== "function")) throw new EngineUnavailableError()
  return native as NativeEngine
}

export function engineReason(error: unknown): string | undefined {
  if (!(error instanceof Error) || (error as { code?: unknown }).code !== "GenericFailure") return undefined
  return error.message
}

const systemTags: Record<string, SystemErrorTag> = {
  NotFound: "NotFound",
  PermissionDenied: "PermissionDenied",
  AlreadyExists: "AlreadyExists",
  ResourceBusy: "Busy",
  TimedOut: "TimedOut",
  UnexpectedEof: "UnexpectedEof",
  WouldBlock: "WouldBlock",
  WriteZero: "WriteZero",
  InvalidData: "InvalidData",
  NotADirectory: "BadResource",
  IsADirectory: "BadResource",
  DirectoryNotEmpty: "BadResource",
  FilesystemLoop: "BadResource",
}

export function engineSystemError(code: string) {
  const [, method = "", detail = ""] = code.split(":")
  return systemError({ _tag: systemTags[detail] ?? "Unknown", module: "FileSystem", method })
}

const fallbackDiff = (fileName: string, oldText: string, newText: string, contextLines: number): NativeDiffResult => {
  const counts = diffLines(oldText, newText).reduce(
    (result, item) => ({
      additions: result.additions + (item.added ? (item.count ?? 0) : 0),
      deletions: result.deletions + (item.removed ? (item.count ?? 0) : 0),
    }),
    { additions: 0, deletions: 0 },
  )
  return {
    patch: formatPatch(
      structuredPatch(fileName, fileName, oldText, newText, undefined, undefined, { context: contextLines }),
    ),
    ...counts,
  }
}

export const available = (): boolean => load() !== undefined

export function diffUnified(
  fileName: string,
  oldText: string,
  newText: string,
  contextLines = DEFAULT_CONTEXT_LINES,
): NativeDiffResult {
  const native = load()
  if (native) {
    try {
      return native.diffUnified(fileName, oldText, newText, contextLines)
    } catch {}
  }
  return fallbackDiff(fileName, oldText, newText, contextLines)
}

export function diffBatch(items: NativeDiffItem[]): NativeDiffBatchResult[] {
  const native = load()
  if (native) {
    try {
      return native.diffBatch(items)
    } catch {}
  }
  return items.map((item) => ({
    fileName: item.fileName,
    ...fallbackDiff(item.fileName, item.oldText, item.newText, item.contextLines),
  }))
}

export function indexWorkspace(basePath: string, limit?: number): Promise<NativeWorkspaceIndex | undefined> {
  const native = load()
  if (!native) return Promise.resolve(undefined)
  return Promise.resolve()
    .then(() => native.indexWorkspace(basePath, limit))
    .catch(() => undefined)
}

export function fuzzyFilter(query: string, candidates: string[], limit?: number): NativeFuzzyHit[] | undefined {
  const native = load()
  if (!native) return undefined
  try {
    return native.fuzzyFilter(query, candidates, limit)
  } catch {
    return undefined
  }
}

export const canRunProcess = (): boolean => !process.versions.bun && typeof load()?.runProcess === "function"

export function runProcess(
  command: string,
  args: string[],
  options?: NativeProcessOptions,
): Promise<NativeProcessResult> {
  const run = load()?.runProcess
  if (!run) return Promise.reject(new Error("native process runner unavailable"))
  return Promise.resolve().then(() => run(command, args, options))
}
