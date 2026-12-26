import { expect, test } from "bun:test"
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { HarnessLeadSetups } from "@tenon/core/harness/lead-setups"

const setup = (id: string, workers = 1) => ({
  id,
  name: id,
  lead: { agent: "codex" },
  workers: Array.from({ length: workers }, () => ({ agent: "claude-code", model: "sonnet-5.6" })),
})

const withFolder = async (run: (folder: string) => Promise<void>) => {
  const folder = await mkdtemp(path.join(tmpdir(), "lead-setups-verify-"))
  await run(folder).finally(() => rm(folder, { recursive: true, force: true }))
}

test("too many workers, too many setups, duplicate ids and long names are refused", () =>
  withFolder(async (folder) => {
    const refused = (value: unknown) =>
      HarnessLeadSetups.write(folder, value as never).then(
        () => false,
        () => true,
      )
    expect(await refused({ setups: [setup("a", 7)] })).toBe(true)
    expect(await refused({ setups: Array.from({ length: 21 }, (_, index) => setup(`s${index}`)) })).toBe(true)
    expect(await refused({ setups: [setup("a"), setup("a")] })).toBe(true)
    expect(await refused({ setups: [{ ...setup("a"), name: "x".repeat(61) }] })).toBe(true)
    expect(await refused({ setups: [{ ...setup("a"), lead: { agent: "bad\nagent" } }] })).toBe(true)
    expect(await readdir(folder)).toEqual([])
  }))

test("one bad entry in a hand-edited file doesn't become a lead", () =>
  withFolder(async (folder) => {
    await writeFile(
      path.join(folder, "setups.json"),
      JSON.stringify({ active: "a", setups: [{ id: "a", name: "A", lead: { model: "x" }, workers: [] }] }),
    )
    expect(HarnessLeadSetups.active(await HarnessLeadSetups.read(folder))).toBeUndefined()
  }))

test("writes at the same time leave one whole file", () =>
  withFolder(async (folder) => {
    await Promise.all(["a", "b", "c"].map((id) => HarnessLeadSetups.write(folder, { active: id, setups: [setup(id)] })))
    expect(await readdir(folder)).toEqual(["setups.json"])
    expect((await HarnessLeadSetups.read(folder)).setups).toHaveLength(1)
  }))
