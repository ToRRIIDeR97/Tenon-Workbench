export * as HarnessLeadSetups from "./lead-setups"

import { randomUUID } from "node:crypto"
import { readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

export interface Member {
  readonly agent: string
  readonly model?: string
  readonly effort?: string
}

export interface Setup {
  readonly id: string
  readonly name: string
  readonly lead: Member
  readonly workers: ReadonlyArray<Member>
}

export interface Store {
  readonly active?: string
  readonly setups: ReadonlyArray<Setup>
}

export const FILE = "setups.json"
export const MAX_SETUPS = 20
export const MAX_WORKERS = 6
export const MAX_NAME = 60
const MAX_ID = 200

export class InvalidSetupsError extends Error {
  constructor(reason: string) {
    super(`Setups were not saved: ${reason}.`)
    this.name = "InvalidSetupsError"
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const plain = (value: unknown, limit: number): value is string =>
  typeof value === "string" && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value)

const identifier = (value: unknown, what: string) => {
  if (!plain(value, MAX_ID) || !value.trim()) throw new InvalidSetupsError(`${what} is missing or not valid`)
  return value.trim()
}

const member = (value: unknown, what: string): Member => {
  if (!isRecord(value)) throw new InvalidSetupsError(`${what} is missing`)
  return {
    agent: identifier(value.agent, `${what} agent`),
    ...(value.model === undefined ? {} : { model: identifier(value.model, `${what} model`) }),
    ...(value.effort === undefined ? {} : { effort: identifier(value.effort, `${what} effort`) }),
  }
}

export function parse(value: unknown): Store {
  if (!isRecord(value) || !Array.isArray(value.setups)) throw new InvalidSetupsError("the list is not valid")
  if (value.setups.length > MAX_SETUPS) throw new InvalidSetupsError(`there are more than ${MAX_SETUPS}`)
  const setups = value.setups.map((item: unknown): Setup => {
    if (!isRecord(item)) throw new InvalidSetupsError("an entry is not valid")
    if (!plain(item.name, MAX_NAME)) throw new InvalidSetupsError(`a name is not valid or over ${MAX_NAME} characters`)
    if (!Array.isArray(item.workers) || item.workers.length > MAX_WORKERS)
      throw new InvalidSetupsError(`a setup has up to ${MAX_WORKERS} workers`)
    return {
      id: identifier(item.id, "an id"),
      name: item.name.trim(),
      lead: member(item.lead, "the orchestrator"),
      workers: item.workers.map((worker: unknown) => member(worker, "a worker")),
    }
  })
  if (new Set(setups.map((setup) => setup.id)).size !== setups.length)
    throw new InvalidSetupsError("two setups share an id")
  const chosen = setups.find((setup) => setup.id === value.active)
  return { ...(chosen ? { active: chosen.id } : {}), setups }
}

export const active = (store: Store) => store.setups.find((setup) => setup.id === store.active)

export async function read(folder: string): Promise<Store> {
  try {
    return parse(JSON.parse(await readFile(path.join(folder, FILE), "utf8")))
  } catch {
    return { setups: [] }
  }
}

let writing: Promise<unknown> = Promise.resolve()

export async function write(folder: string, value: Store): Promise<Store> {
  const store = parse(value)
  const save = async () => {
    const target = path.join(folder, FILE)
    const temp = `${target}.${randomUUID()}.tmp`
    try {
      await writeFile(temp, `${JSON.stringify(store, null, 2)}\n`)
      await rename(temp, target)
    } catch (error) {
      await rm(temp, { force: true })
      throw error
    }
    return store
  }
  const saved = writing.then(save, save)
  writing = saved.catch(() => undefined)
  return saved
}

const described = (item: Member) =>
  [
    `agent "${item.agent}"`,
    ...(item.model ? [`model "${item.model}"`] : []),
    ...(item.effort ? [`reasoning_effort "${item.effort}"`] : []),
  ].join(", ")

export function teamBrief(setup: Setup | undefined) {
  if (!setup || setup.workers.length === 0) return ""
  return [
    "Team: the user chose who does the work. Use these exact ids with delegate_task and pick the one that suits each step:",
    ...setup.workers.map((worker) => `- ${described(worker)}`),
    "If one isn't available, use the closest you have and say so in your report.",
  ].join("\n")
}
