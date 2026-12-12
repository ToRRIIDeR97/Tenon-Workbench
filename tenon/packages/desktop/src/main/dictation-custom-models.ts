import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"

export type HfGgufFile = { file: string; size: number; sha256: string }
export type HfLookup = { repository: string; revision: string; files: HfGgufFile[] }

export type CustomHfDictationModel = {
  id: string
  name: string
  source: "huggingface"
  custom: true
  repository: string
  revision: string
  file: string
  size: number
  sha256: string
}
export type CustomLocalDictationModel = {
  id: string
  name: string
  source: "local"
  custom: true
  local: true
  file: string
  size: number
}
export type CustomDictationModel = CustomHfDictationModel | CustomLocalDictationModel

export type AddCustomHfInput = {
  name?: unknown
  repository?: unknown
  revision?: unknown
  file?: unknown
  size?: unknown
  sha256?: unknown
}

const REPOSITORY = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/
const SHA256 = /^[0-9a-f]{64}$/i
const REVISION = /^[A-Za-z0-9._-]+$/

export function normalizeHfRepository(input: unknown): string {
  if (typeof input !== "string") throw new Error("A Hugging Face repository is required")
  let value = input.trim()
  value = value
    .replace(/^https?:\/\/(www\.)?huggingface\.co\//i, "")
    .replace(/^\//, "")
    .replace(/\/+$/, "")
  if (!value || /[?#\s]/.test(value) || !REPOSITORY.test(value)) {
    throw new Error("Enter a Hugging Face repository like owner/repo")
  }
  const [owner, repo] = value.split("/")
  if (owner === "." || owner === ".." || repo === "." || repo === ".." || owner.includes("..") || repo.includes("..")) {
    throw new Error("Enter a Hugging Face repository like owner/repo")
  }
  return value
}

export function isSafeGgufFile(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 5 &&
    !/[\\/]/.test(value) &&
    !value.includes("\0") &&
    value !== "." &&
    value !== ".." &&
    /\.gguf$/i.test(value)
  )
}

function assertGgufFile(value: unknown): string {
  if (!isSafeGgufFile(value)) throw new Error("Choose a single .gguf file")
  return value
}

function assertSha256(value: unknown): string {
  if (typeof value !== "string" || !SHA256.test(value.trim()))
    throw new Error("The model file has no valid SHA-256 checksum")
  return value.trim().toLowerCase()
}

function assertRevision(value: unknown): string {
  if (typeof value !== "string" || !REVISION.test(value.trim()) || value.trim().includes("..")) {
    throw new Error("The model revision is invalid")
  }
  return value.trim()
}

function assertSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error("The model size is invalid")
  return value
}

function assertName(value: unknown, fallback: string): string {
  const name = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : ""
  return (name || fallback).slice(0, 200)
}

function assertID(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 200 ||
    /[\\/]/.test(value) ||
    /\s/.test(value)
  ) {
    throw new Error("A custom model has an invalid id")
  }
  return value
}

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
}

export function customModelID(seed: string, taken: ReadonlySet<string>): string {
  const base = `custom:${slugify(seed).slice(0, 120) || "model"}`
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`
    if (!taken.has(candidate)) return candidate
  }
}

export function sanitizeGgufFilename(input: string): string {
  const base = basename(input.replace(/\\/g, "/")).trim()
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^\.+/, "")
    .replace(/-{2,}/g, "-")
  if (!/\.gguf$/i.test(cleaned) || cleaned.length <= 5) throw new Error("Choose a .gguf file")
  return cleaned
}

export async function uniqueGgufFilename(
  folder: string,
  filename: string,
  taken: ReadonlySet<string>,
): Promise<string> {
  const lowered = new Set([...taken].map((file) => file.toLowerCase()))
  const stem = filename.replace(/\.gguf$/i, "")
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? filename : `${stem}-${n}.gguf`
    if (lowered.has(candidate.toLowerCase())) continue
    const exists = await stat(join(folder, candidate)).then(
      () => true,
      () => false,
    )
    if (!exists) return candidate
  }
}

export function hfLookupURL(repository: string): string {
  return `https://huggingface.co/api/models/${normalizeHfRepository(repository)}?blobs=true`
}

export function parseHfLookup(value: unknown, repositoryInput: unknown): HfLookup {
  const repository = normalizeHfRepository(repositoryInput)
  if (!value || typeof value !== "object") throw new Error("Hugging Face did not return model information")
  const record = value as Record<string, unknown>
  const revision = typeof record.sha === "string" && REVISION.test(record.sha) ? record.sha : "main"
  const siblings = Array.isArray(record.siblings) ? record.siblings : []
  const files: HfGgufFile[] = []
  for (const sibling of siblings) {
    if (!sibling || typeof sibling !== "object") continue
    const entry = sibling as Record<string, unknown>
    const file = entry.rfilename
    if (!isSafeGgufFile(file)) continue
    const lfs = entry.lfs && typeof entry.lfs === "object" ? (entry.lfs as Record<string, unknown>) : undefined
    const sha = lfs?.sha256 ?? entry.sha256
    const size = lfs?.size ?? entry.size
    if (
      typeof sha !== "string" ||
      !SHA256.test(sha) ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size <= 0
    )
      continue
    files.push({ file, size, sha256: sha.toLowerCase() })
  }
  files.sort((a, b) => a.file.localeCompare(b.file))
  return { repository, revision, files }
}

export async function lookupHfModel(input: unknown, fetchFn: (url: string) => Promise<Response>): Promise<HfLookup> {
  const repository = normalizeHfRepository(input)
  const response = await fetchFn(hfLookupURL(repository))
  if (!response.ok) throw new Error(`Hugging Face lookup failed (${response.status})`)
  const value: unknown = await response.json().catch(() => {
    throw new Error("Hugging Face did not return model information")
  })
  return parseHfLookup(value, repository)
}

export function buildCustomHfModel(
  input: AddCustomHfInput,
  takenIDs: ReadonlySet<string>,
  takenFiles: ReadonlySet<string>,
): CustomHfDictationModel {
  const repository = normalizeHfRepository(input.repository)
  const file = assertGgufFile(input.file)
  if (takenFiles.has(file)) throw new Error("That model file is already added")
  const fallback = repository.split("/")[1] ?? repository
  return {
    id: customModelID(`${repository}-${file.replace(/\.gguf$/i, "")}`, takenIDs),
    name: assertName(input.name, fallback),
    source: "huggingface",
    custom: true,
    repository,
    revision: assertRevision(input.revision),
    file,
    size: assertSize(input.size),
    sha256: assertSha256(input.sha256),
  }
}

export function parseCustomModels(value: unknown): CustomDictationModel[] {
  if (!Array.isArray(value)) throw new Error("The custom models file is invalid")
  const ids = new Set<string>()
  const files = new Set<string>()
  return value.map((entry) => {
    if (!entry || typeof entry !== "object") throw new Error("A custom model entry is invalid")
    const record = entry as Record<string, unknown>
    if (record.custom !== true) throw new Error("A custom model entry is invalid")
    const id = assertID(record.id)
    const file = assertGgufFile(record.file)
    if (ids.has(id) || files.has(file)) throw new Error("The custom models file has duplicates")
    ids.add(id)
    files.add(file)
    const size = assertSize(record.size)
    const name = assertName(record.name, file.replace(/\.gguf$/i, ""))
    if (record.source === "local" || (record.source === undefined && record.local === true)) {
      return { id, name, source: "local" as const, custom: true as const, local: true as const, file, size }
    }
    if (record.source !== "huggingface") throw new Error("A custom model entry has an unknown source")
    return {
      id,
      name,
      source: "huggingface" as const,
      custom: true as const,
      repository: normalizeHfRepository(record.repository),
      revision: assertRevision(record.revision),
      file,
      size,
      sha256: assertSha256(record.sha256),
    }
  })
}

export function parseCustomModelsText(text: string): CustomDictationModel[] {
  const value: unknown = JSON.parse(text)
  return parseCustomModels(value)
}

export async function loadCustomModels(file: string): Promise<CustomDictationModel[]> {
  return readFile(file, "utf8").then(
    (text) => parseCustomModelsText(text),
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw error
    },
  )
}

export async function persistCustomModels(file: string, models: readonly CustomDictationModel[]): Promise<void> {
  const validated = parseCustomModels(models)
  await mkdir(join(file, ".."), { recursive: true })
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    await writeFile(temporary, JSON.stringify(validated, null, 2) + "\n", "utf8")
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function importLocalModel(
  folder: string,
  sourcePath: unknown,
  takenIDs: ReadonlySet<string>,
  takenFiles: ReadonlySet<string>,
  nameInput?: unknown,
): Promise<CustomLocalDictationModel> {
  if (typeof sourcePath !== "string" || !sourcePath.trim()) throw new Error("Choose a .gguf file to import")
  const source = sourcePath.trim()
  const info = await stat(source).catch(() => {
    throw new Error("The selected file could not be read")
  })
  if (!info.isFile() || info.size <= 0) throw new Error("Choose a .gguf file to import")
  const wanted = sanitizeGgufFilename(source)
  await mkdir(folder, { recursive: true })
  let file = await uniqueGgufFilename(folder, wanted, takenFiles)
  const samePath = (left: string, right: string) =>
    process.platform === "win32"
      ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
      : resolve(left) === resolve(right)
  if (samePath(join(folder, wanted), source)) file = wanted
  const destination = join(folder, file)
  if (!samePath(destination, source)) {
    try {
      await copyFile(source, destination)
    } catch (error) {
      await rm(destination, { force: true }).catch(() => undefined)
      throw error
    }
  }
  const stem = file.replace(/\.gguf$/i, "")
  return {
    id: customModelID(`local-${stem}`, takenIDs),
    name: assertName(nameInput, stem),
    source: "local",
    custom: true,
    local: true,
    file,
    size: info.size,
  }
}
